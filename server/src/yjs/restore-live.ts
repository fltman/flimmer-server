import * as Y from 'yjs';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { canvasObjects, scripts } from '../db/schema.js';
import { replaceCanvasNodes, getHocuspocus } from './setup.js';

/**
 * After a snapshot restore rewrote Postgres, push the restored canvas and screenplays into the
 * live collaborative documents so open clients update instead of overwriting the restore.
 */
export async function refreshLiveDocuments(projectId: string) {
  const objects = await db.query.canvasObjects.findMany({ where: eq(canvasObjects.projectId, projectId) });
  replaceCanvasNodes(projectId, objects.map((obj) => ({
    id: obj.id, type: obj.type, x: obj.x, y: obj.y, width: obj.width, height: obj.height,
    rotation: obj.rotation, zIndex: obj.zIndex, locked: obj.locked,
    groupId: obj.groupId ?? undefined, data: (obj.data ?? {}) as Record<string, unknown>,
  })));

  const rows = await db.select({ id: scripts.id }).from(scripts).where(eq(scripts.projectId, projectId));
  for (const row of rows) await refreshLiveScript(row.id);
}

/**
 * Replaces an open screenplay document's content with the script's stored document: its Y.Doc
 * state, else its `screenplayJson`, else nothing (an empty document). A restored row without a
 * Yjs state used to leave the open document as it was, and the editor's next store wrote its old
 * text over the restore.
 */
export async function refreshLiveScript(scriptId: string) {
  const hp = getHocuspocus();
  const live: Y.Doc | undefined = hp?.documents?.get(`screenplay-${scriptId}`);
  if (!live) return;
  const row = await db.query.scripts.findFirst({ where: eq(scripts.id, scriptId), columns: { yjsBinary: true, screenplayJson: true, content: true } });
  if (!row) return;
  const restored = new Y.Doc();
  if (row.yjsBinary) {
    Y.applyUpdate(restored, new Uint8Array(Buffer.from(row.yjsBinary, 'base64')));
  } else if (row.screenplayJson != null || row.content.trim()) {
    // No Yjs state: the JSON, else the text (as the collaboration server makes a document of it).
    const { screenplayJsonToYjs } = await import('./hocuspocus.js');
    const { parseFountain } = await import('../lib/fountain-parser.js');
    Y.applyUpdate(restored, screenplayJsonToYjs(row.screenplayJson ?? parseFountain(row.content)));
  }
  const source = restored.getXmlFragment('default');
  const target = live.getXmlFragment('default');
  live.transact(() => {
    target.delete(0, target.length);
    target.insert(0, source.toArray().map((n) => (n as Y.XmlElement | Y.XmlText).clone()));
  }, 'restore');
}

/**
 * WHAT IS TYPED IS STORED BEFORE SOMETHING REPLACES THE TEXT. The collaboration server keeps an
 * open screenplay in memory and writes it to the database a couple of seconds after an edit.
 * Whoever is about to replace a screenplay's text (the script chat's `update_screenplay`) calls
 * this first: the open document's state as it is NOW is written to the row, so that the text
 * read next (and saved as the version "Före AI-skribentens ändring") has what was typed up to
 * this moment. Returns false when nobody has the screenplay open (the row is then already what
 * there is). What it cannot have: keystrokes that have not reached the server yet.
 */
export async function flushLiveScript(scriptId: string): Promise<boolean> {
  const hp = getHocuspocus();
  const live: Y.Doc | undefined = hp?.documents?.get(`screenplay-${scriptId}`);
  if (!live) return false;
  const { storeScreenplayState } = await import('./hocuspocus.js');
  await storeScreenplayState(scriptId, Y.encodeStateAsUpdate(live));
  return true;
}

/**
 * AN OVERWRITE OF AN OPEN SCREENPLAY GOES THROUGH THE OPEN DOCUMENT. The script chat's
 * `update_screenplay` used to replace the row only (and clear its stored document). Whoever had
 * the screenplay open kept the old text in the collaboration server's memory, and their next
 * keystroke stored THAT over the chat's text: the chat said "Ändrade: manuset" and the script
 * was unchanged. Now the new text is applied to the live Y document in-process, as one ordinary
 * change: Hocuspocus sends it to every web editor (the yjs channel) and the bridge sends every
 * app a snapshot (the native screenplay channel, which edits the same document), and what an
 * editor stores next is the chat's text with their keystroke in it.
 *
 * Two steps, so that the part that can fail comes before anything is written:
 *   const live = prepareLiveScriptReplacement(id, json)   // before the row is written
 *   … write the row …
 *   await live?.apply()                                     // after
 * `prepare` returns undefined when nobody has the screenplay open (the row is then all there
 * is), and THROWS when it is open but the new text cannot be made into a document: the caller
 * refuses the overwrite (`LIVE_SCRIPT_OPEN_REFUSAL`).
 */
export const LIVE_SCRIPT_OPEN_REFUSAL =
  'Manuset är öppet i en redigerare, och den nya texten gick inte att föra in i det öppna dokumentet. Inget har ändrats. Stäng manuset i redigeraren och försök igen.';

export function isLiveScriptOpen(scriptId: string): boolean {
  return Boolean(getHocuspocus()?.documents?.get(`screenplay-${scriptId}`));
}

export async function prepareLiveScriptReplacement(scriptId: string, screenplayJson: unknown): Promise<{ apply: () => Promise<void> } | undefined> {
  const hp = getHocuspocus();
  const live: Y.Doc | undefined = hp?.documents?.get(`screenplay-${scriptId}`);
  if (!live) return undefined;
  if (!screenplayJson) throw new Error('no document for the new text');
  const { screenplayJsonToYjs } = await import('./hocuspocus.js');
  const next = new Y.Doc();
  Y.applyUpdate(next, screenplayJsonToYjs(screenplayJson));
  const source = next.getXmlFragment('default');
  return {
    apply: async () => {
      // The document may have been closed in between: the row (already written) is then all there is.
      const open: Y.Doc | undefined = getHocuspocus()?.documents?.get(`screenplay-${scriptId}`);
      if (!open) return;
      const target = open.getXmlFragment('default');
      open.transact(() => {
        target.delete(0, target.length);
        target.insert(0, source.toArray().map((n) => (n as Y.XmlElement | Y.XmlText).clone()));
      }, 'script-chat');
      // A change that does not come from a connection is not stored by the collaboration
      // server: the open document's state is written here, next to the text the chat wrote
      // (the row's text stays exactly the chat's until an editor changes something).
      await db.update(scripts).set({ yjsBinary: Buffer.from(Y.encodeStateAsUpdate(open)).toString('base64') }).where(eq(scripts.id, scriptId));
    },
  };
}
