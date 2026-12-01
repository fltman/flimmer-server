/**
 * Hocuspocus collaboration server for screenplay editing.
 *
 * Key design: Y.Doc binary is the primary storage format.
 * JSON content is stored alongside for non-collaborative reads.
 * First-time migration: JSON → Y.Doc via TiptapTransformer.
 */

import { Hocuspocus } from '@hocuspocus/server';
import { TiptapTransformer } from '@hocuspocus/transformer';
import { Database } from '@hocuspocus/extension-database';
import * as Y from 'yjs';
import { verifyAccessToken } from '../middleware/auth.js';
import { projectIdOf, projectRole, canWriteProject, watchProjectRole, TRASHED_CLOSE, type ProjectRole } from '../services/access.js';
import { db } from '../db/index.js';
import { scripts } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { contentOf, jsonOfScreenplayState } from './screenplay-text.js';
import { parseFountain } from '../lib/fountain-parser.js';

// Import our custom TipTap extensions for schema generation
// These must match what the client uses so the Y.Doc structure is correct
import { Node, mergeAttributes } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

// Minimal node/mark definitions matching the client's screenplay schema
// (TiptapTransformer needs these to build the ProseMirror schema)
const SceneHeading = Node.create({
  name: 'sceneHeading', group: 'block', content: 'inline*',
  addAttributes() {
    return { intExt: { default: null }, location: { default: null }, timeOfDay: { default: null } };
  },
});
const Action = Node.create({ name: 'action', group: 'block', content: 'inline*' });
const Character = Node.create({
  name: 'character', group: 'block', content: 'inline*',
  addAttributes() { return { characterName: { default: null } }; },
});
const Dialogue = Node.create({ name: 'dialogue', group: 'block', content: 'inline*' });
const Parenthetical = Node.create({ name: 'parenthetical', group: 'block', content: 'inline*' });
const Transition = Node.create({ name: 'transition', group: 'block', content: 'inline*' });

// Comment mark — must match client's CommentMark
import { Mark } from '@tiptap/core';
const CommentMark = Mark.create({
  name: 'comment',
  addAttributes() {
    return { commentId: { default: null } };
  },
});

const screenplayExtensions = [
  StarterKit.configure({
    paragraph: false, heading: false, blockquote: false,
    bulletList: false, orderedList: false, listItem: false,
    codeBlock: false, horizontalRule: false,
  }),
  SceneHeading, Action, Character, Dialogue, Parenthetical, Transition,
  CommentMark,
];

/** Builds the Y.Doc update for a TipTap screenplay JSON document (used by branch merges). */
export function screenplayJsonToYjs(json: unknown): Uint8Array {
  return Y.encodeStateAsUpdate(TiptapTransformer.toYdoc(json as any, 'default', screenplayExtensions));
}

/**
 * Hocuspocus `onAuthenticate`: clients must send a valid access token (HocuspocusProvider
 * `token`) and be a member of the script's project; viewers get a read-only connection, so
 * Hocuspocus drops their document updates (they still receive everyone else's). The native
 * bridge uses a DirectConnection and authorizes on its own endpoint.
 */
export async function authenticateScreenplay({ token, documentName, connectionConfig }: {
  token: string; documentName: string; connectionConfig: { readOnly: boolean };
}): Promise<{ userId: string; projectId: string; role: ProjectRole }> {
  let userId: string;
  try {
    userId = verifyAccessToken(token).userId;
  } catch {
    throw new Error('Unauthorized');
  }
  if (!documentName.startsWith('screenplay-')) throw new Error('Unknown document');
  const scriptId = documentName.slice('screenplay-'.length);
  const projectId = await projectIdOf('script', scriptId);
  // A screenplay that does not exist and one of a project the caller has no role in: one error,
  // so the id says nothing.
  const role = projectId ? await projectRole(projectId, userId) : null;
  if (!projectId || !role) throw new Error('Not found');
  connectionConfig.readOnly = !canWriteProject(role);
  return { userId, projectId, role };
}

/** Role re-checks for open connections, per socket and document. */
const roleWatches = new Map<string, () => void>();

/**
 * Writes a screenplay document's state to its row: the Yjs binary, and the JSON and plain text
 * made from it (what every reader that is not the collaborative editor uses). This is what the
 * collaboration server does a couple of seconds after an edit; `flushLiveScript`
 * (yjs/restore-live.ts) does it at once when something is about to replace the text.
 * Returns the number of rows written: 0 when the screenplay no longer exists (block script
 * journal: the native bridge then says `gone` instead of `ack`).
 */
export async function storeScreenplayState(scriptId: string, state: Uint8Array): Promise<number> {
  const base64 = Buffer.from(state).toString('base64');
  // Also convert to JSON for non-collaborative reads
  let json: any = null;
  try {
    json = jsonOfScreenplayState(state);
  } catch {
    // JSON conversion failed — just save binary (and leave `content` as it is)
  }
  // A LIVE STORE OF AN EMPTY DOCUMENT WRITES content '': the user emptied the screenplay, and
  // `content` follows the document (screenplay-text.ts, `contentOf`). It used to keep the old text,
  // so an emptied screenplay went on being read (breakdown, AI writer, search) with its old words.
  // (The opposite of scripts:repair-content, which never writes from an empty document: there an
  // empty document says nothing about the text. Two rules on purpose; each has its own test.)
  const rows = await db.update(scripts).set({
    yjsBinary: base64,
    ...(json ? { screenplayJson: json, content: contentOf(json) } : {}),
    updatedAt: new Date(),
  }).where(eq(scripts.id, scriptId)).returning({ id: scripts.id });
  return rows.length;
}

/** What one store of a screenplay document came to . */
export type ScreenplayStoreOutcome = 'stored' | 'failed' | 'gone';

/**
 * The native bridge's DirectConnection context: the collaboration server's store writes the
 * outcome of every store it runs for that connection here (`stores` counts them, `last` is the
 * latest), so the bridge can tell its `ack` whether the batch reached the database. Hocuspocus
 * cannot be told by throwing: an error thrown from the store stays in its debouncer and fails
 * every later store of the document.
 */
export interface NativeStoreContext { native: true; stores: number; last?: ScreenplayStoreOutcome }

function isNativeStoreContext(context: unknown): context is NativeStoreContext {
  return !!context && typeof context === 'object' && (context as { native?: unknown }).native === true
    && typeof (context as { stores?: unknown }).stores === 'number';
}

export function createHocuspocusServer() {
  const server = new Hocuspocus({
    quiet: true,

    onAuthenticate: authenticateScreenplay,

    // Keep the read-only decision current while the connection is open; a removed member
    // is disconnected.
    async connected({ connection, context, socketId, documentName }) {
      if (!context?.userId || !context?.projectId) return; // DirectConnection (native bridge)
      const key = `${socketId}:${documentName}`;
      roleWatches.get(key)?.();
      roleWatches.set(key, watchProjectRole(context.projectId, context.userId, context.role ?? null, (next, why) => {
        // Refuse changes first: a frame already on its way must not be applied after this.
        if (!next) { connection.readOnly = true; connection.close(why === 'trashed' ? { ...TRASHED_CLOSE } : { code: 4403, reason: 'No longer a project member' }); return; }
        connection.readOnly = !canWriteProject(next);
      }));
    },
    async onDisconnect({ socketId, documentName }) {
      const key = `${socketId}:${documentName}`;
      roleWatches.get(key)?.();
      roleWatches.delete(key);
    },

    extensions: [
      new Database({
        // Load Y.Doc from database
        fetch: async ({ documentName }) => {
          console.log(`Hocuspocus fetch: ${documentName}`);
          if (!documentName.startsWith('screenplay-')) return null;
          const scriptId = documentName.replace('screenplay-', '');

          try {
            const script = await db.query.scripts.findFirst({
              where: eq(scripts.id, scriptId),
              columns: { yjsBinary: true, screenplayJson: true, content: true },
            });

            if (!script) return null;

            // 1. If we have stored Y.Doc binary, use it (primary source)
            if (script.yjsBinary) {
              const buffer = Buffer.from(script.yjsBinary, 'base64');
              return new Uint8Array(buffer);
            }

            // 2. First-time migration: convert JSON to Y.Doc
            if (script.screenplayJson) {
              try {
                const ydoc = TiptapTransformer.toYdoc(
                  script.screenplayJson as any,
                  'default',
                  screenplayExtensions,
                );
                const binary = Y.encodeStateAsUpdate(ydoc);
                // Store the binary so we don't convert again
                const base64 = Buffer.from(binary).toString('base64');
                await db.update(scripts).set({ yjsBinary: base64 }).where(eq(scripts.id, scriptId));
                console.log(`Hocuspocus: migrated ${documentName} from JSON to Y.Doc binary`);
                return binary;
              } catch (err) {
                console.error('Hocuspocus: JSON→YDoc migration failed:', err);
              }
            }

            // 3. Only a text (a screenplay written before `content` followed the document, e.g.
            // made with POST and a text): the document is made from it, so the editor opens with
            // the text instead of empty, and a store of that empty document cannot empty `content`.
            if (script.content.trim()) {
              try {
                const json = parseFountain(script.content);
                const binary = screenplayJsonToYjs(json);
                await db.update(scripts).set({ yjsBinary: Buffer.from(binary).toString('base64'), screenplayJson: json }).where(eq(scripts.id, scriptId));
                console.log(`Hocuspocus: made ${documentName} from its text`);
                return binary;
              } catch (err) {
                console.error('Hocuspocus: text→YDoc failed:', err);
              }
            }

            return null;
          } catch (err) {
            console.error('Hocuspocus fetch error:', err);
            return null;
          }
        },

        // Store Y.Doc back to database
        store: async ({ documentName, state, context }) => {
          if (!documentName.startsWith('screenplay-')) return;
          const scriptId = documentName.replace('screenplay-', '');

          // Never thrown (see NativeStoreContext): a failure is logged, and the native bridge is
          // told through its context, so its `ack` says `stored: false` .
          let outcome: ScreenplayStoreOutcome;
          try {
            outcome = (await storeScreenplayState(scriptId, state)) > 0 ? 'stored' : 'gone';
          } catch (err) {
            console.error('Hocuspocus store error:', err);
            outcome = 'failed';
          }
          if (isNativeStoreContext(context)) { context.stores += 1; context.last = outcome; }
        },
      }),
    ],
  });

  return server;
}
