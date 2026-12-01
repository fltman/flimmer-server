/**
 * JSON bridge between native clients and the collaborative screenplay documents.
 *
 * Web clients edit `screenplay-<scriptId>` through Hocuspocus + TipTap (y-prosemirror):
 * `doc.getXmlFragment('default')` holds one Y.XmlElement per block (sceneHeading, action,
 * character, dialogue, parenthetical, transition) containing Y.XmlText. Native clients
 * connect to `/native/screenplay/<scriptId>` with `Authorization: Bearer <token>` and work
 * on a flat list of blocks; the bridge applies their edits to the same document through a
 * Hocuspocus DirectConnection, as minimal text diffs, so concurrent web edits and inline
 * marks are preserved and Hocuspocus persistence runs as usual.
 *
 * Server → client:
 *   { type: "snapshot", blocks: Block[], ack: number, role, fp, replaced? }
 *                                       (on connect, on remote change, on request)
 *   { type: "ack", seq, stored }        (after each applied batch)
 *   { type: "conflict", seq, error, reason? }   (followed by a snapshot)
 *   { type: "gone" }                    (a batch's store wrote no row: the screenplay was deleted)
 *   { type: "deleted", by }             (DELETE /api/scripts/:id while connected)
 * Client → server:
 *   { type: "ops", seq, ifBlocks?, ops: Op[] }   Op = set | insert | delete (see applyOp)
 *   { type: "get" }                   request a fresh snapshot
 *
 * What the app's script journal needs to know:
 *   - `ack.stored` is true when the batch's store reached the database (the bridge's store runs
 *     at once, before the ack), false when it failed: the batch is in the server's memory only,
 *     and the next `stored: true` covers it (a store writes the whole document).
 *   - `gone`, then `deleted`'s close: the screenplay no longer exists. Both close the connection
 *     with 4404 "The screenplay no longer exists"; nothing is applied after them.
 *   - `fp` is the SHA-256 (hex) of the snapshot's `blocks` as JSON; an `ops` frame with
 *     `ifBlocks: fp` is applied only when the document is still exactly that snapshot, else it is
 *     `conflict` with `reason: "ifBlocks"` and a new snapshot (a replay sent twice is refused).
 *   - `replaced` is "restore" or "script-chat" when the change since this connection's last
 *     snapshot replaced the whole document (a version or project snapshot restored, a branch
 *     merged; the script chat's `update_screenplay`, PATCH with `screenplayJson`, an import).
 * Block = { type: string, attrs: object, text: string, marks?: Mark[] }
 * Mark  = { type: "bold" | "italic" | "underline", from: number, to: number }
 *   UTF-16 offsets into `text` (a hard break counts as one character), sorted, merged per type.
 *   Snapshots leave `marks` out when a block has none. In `set`/`insert` ops, `marks` (even
 *   `[]`) states the block's complete inline formatting; without it the formatting is left to
 *   the text splice (old clients). Other inline marks (the web's comment highlights) are
 *   never touched.
 *
 * Presence (see `handlePresence`):
 *   Client → server: { type: "presence", selection: { anchor: Pos, head: Pos } | null }
 *   Server → client: { type: "presence", users: Peer[] }  (on connect and whenever it changes)
 *   Pos = { block: number, offset: number }; Peer = { id, userId, name, avatarUrl, selection }
 */
import http from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, WebSocket } from 'ws';
import * as Y from 'yjs';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { scripts } from '../db/schema.js';
import { verifyAccessToken } from '../middleware/auth.js';
import { projectRole, canWriteProject, watchProjectRole, TRASHED_CLOSE, REMOVED_CLOSE, type ProjectRole } from '../services/access.js';
import { getHocuspocus } from './setup.js';
import type { NativeStoreContext } from './hocuspocus.js';
import { applyOp, blocksOf, relativePosition, absolutePosition, parsePos, type Op } from './screenplay-blocks.js';
import { users } from '../db/schema.js';
import { randomUUID, createHash } from 'crypto';

const PATH_PREFIX = '/native/screenplay/';

/** The close of a live connection whose screenplay was deleted . */
export const SCRIPT_GONE_CLOSE = { code: 4404, reason: 'The screenplay no longer exists' } as const;

/** What the snapshot's `fp` and an `ops` frame's `ifBlocks` are: the blocks' JSON, hashed. */
export function blocksFingerprint(blocks: unknown): string {
  return createHash('sha256').update(JSON.stringify(blocks)).digest('hex');
}

/** The origins of the changes that replace a whole document (yjs/restore-live.ts). */
const REPLACING_ORIGINS = new Set(['restore', 'script-chat']);

export interface Conn {
  ws: Pick<WebSocket, 'readyState' | 'send'>;
  role: ProjectRole;
  /** The project went to the trash while this connection was open: every change is refused. */
  trashed?: boolean;
  /** The caller was taken out of the project while this connection was open. */
  removed?: boolean;
  /** The screenplay was deleted while this connection was open: every change is refused. */
  gone?: boolean;
  /** The whole document was replaced since this connection's last snapshot (its origin). */
  replaced?: string;
  lastSeq: number;
  /** A remote change happened since this connection's last snapshot. */
  stale: boolean;
  isAlive: boolean;
  /** Presence: who this is, and where their caret/selection is (anchored to the text). */
  id: string;
  userId: string;
  name: string;
  avatarUrl: string | null;
  selection: { anchor: Y.RelativePosition; head: Y.RelativePosition } | null;
}

export interface Room {
  direct: any; // Hocuspocus DirectConnection
  doc: Y.Doc;
  fragment: Y.XmlFragment;
  conns: Set<Conn>;
  /** The DirectConnection's context, where the collaboration server writes each store's outcome. */
  context: NativeStoreContext;
  timer?: NodeJS.Timeout;
  presenceTimer?: NodeJS.Timeout;
}

const rooms = new Map<string, Promise<Room>>();

// MARK: - Rooms

function send(conn: Conn, msg: unknown) {
  if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
}

function sendSnapshot(room: Room, conn: Conn) {
  conn.stale = false;
  const blocks = blocksOf(room.fragment);
  const replaced = conn.replaced;
  conn.replaced = undefined;
  send(conn, { type: 'snapshot', blocks, ack: conn.lastSeq, role: conn.role, fp: blocksFingerprint(blocks), ...(replaced ? { replaced } : {}) });
}

/** Tells every connection of a room that its screenplay is gone, and closes them. */
function closeGone(room: Room, frame: Record<string, unknown>) {
  for (const conn of room.conns) {
    if (conn.gone) continue;
    conn.gone = true;
    send(conn, frame);
    (conn.ws as WebSocket).close?.(SCRIPT_GONE_CLOSE.code, SCRIPT_GONE_CLOSE.reason);
  }
}

/**
 * `DELETE /api/scripts/:id` has deleted the row: everyone with the screenplay open over the
 * native bridge gets `{"type":"deleted","by"}` and is closed .
 */
export async function scriptDeleted(scriptId: string, by: { userId: string; name: string }) {
  const room = await rooms.get(scriptId)?.catch(() => undefined);
  if (room) closeGone(room, { type: 'deleted', by });
}

async function openRoom(scriptId: string): Promise<Room> {
  const hp = getHocuspocus();
  if (!hp) throw new Error('Screenplay collaboration is not available');
  const context: NativeStoreContext = { native: true, stores: 0 };
  const direct = await hp.openDirectConnection(`screenplay-${scriptId}`, context);
  const doc: Y.Doc = direct.document;
  const room: Room = { direct, doc, fragment: doc.getXmlFragment('default'), conns: new Set(), context };
  room.fragment.observeDeep((_events, txn) => {
    const replacing = typeof txn.origin === 'string' && REPLACING_ORIGINS.has(txn.origin) ? txn.origin : undefined;
    for (const conn of room.conns) {
      if (txn.origin !== conn) conn.stale = true;
      if (replacing) conn.replaced = replacing;
    }
    // Coalesce bursts of remote typing into one snapshot per ~100 ms.
    if (!room.timer) {
      room.timer = setTimeout(() => {
        room.timer = undefined;
        for (const conn of room.conns) if (conn.stale) sendSnapshot(room, conn);
        // Carets are anchored to characters, so an edit can move their block positions:
        // everyone gets them again, right after the text they refer to.
        if ([...room.conns].some((c) => c.selection)) for (const conn of room.conns) sendPresence(room, conn);
      }, 100);
    }
  });
  return room;
}

function getRoom(scriptId: string): Promise<Room> {
  let room = rooms.get(scriptId);
  if (!room) {
    room = openRoom(scriptId);
    rooms.set(scriptId, room);
    room.catch(() => rooms.delete(scriptId));
  }
  return room;
}

async function leaveRoom(scriptId: string, conn: Conn) {
  const room = await rooms.get(scriptId);
  if (!room) return;
  room.conns.delete(conn);
  if (room.conns.size === 0) {
    rooms.delete(scriptId);
    clearTimeout(room.timer);
    clearTimeout(room.presenceTimer);
    await room.direct.disconnect(); // stores the document
  } else {
    schedulePresence(room);
  }
}

// MARK: - Presence

/** Everyone in the script except `self`, with their selection in block terms right now. */
function peers(room: Room, self: Conn) {
  const out = [];
  for (const c of room.conns) {
    if (c === self) continue;
    let selection: { anchor: unknown; head: unknown } | null = null;
    if (c.selection) {
      const anchor = absolutePosition(room.fragment, room.doc, c.selection.anchor);
      const head = absolutePosition(room.fragment, room.doc, c.selection.head);
      if (anchor && head) selection = { anchor, head };
    }
    out.push({ id: c.id, userId: c.userId, name: c.name, avatarUrl: c.avatarUrl, role: c.role, selection });
  }
  return out;
}

function sendPresence(room: Room, conn: Conn) {
  send(conn, { type: 'presence', users: peers(room, conn) });
}

/** Sends everyone the others' presence, at most every ~50 ms. */
function schedulePresence(room: Room) {
  if (room.presenceTimer) return;
  room.presenceTimer = setTimeout(() => {
    room.presenceTimer = undefined;
    for (const conn of room.conns) sendPresence(room, conn);
  }, 50);
}

function handlePresence(room: Room, conn: Conn, raw: unknown) {
  let selection: Conn['selection'] = null;
  if (raw && typeof raw === 'object') {
    const anchor = parsePos((raw as Record<string, unknown>).anchor);
    const head = parsePos((raw as Record<string, unknown>).head);
    if (!anchor || !head) return;
    const a = relativePosition(room.fragment, anchor);
    const h = relativePosition(room.fragment, head);
    selection = a && h ? { anchor: a, head: h } : null;
  } else if (raw !== null) {
    return;
  }
  conn.selection = selection;
  schedulePresence(room);
}

/** Applies one client frame to the room's document. Exported for tests. */
export async function handleMessage(room: Room, conn: Conn, raw: string) {
  let msg: { type?: string; seq?: number; ops?: Op[]; selection?: unknown; ifBlocks?: unknown };
  try { msg = JSON.parse(raw); } catch { return; }
  if (msg.type === 'get') return sendSnapshot(room, conn);
  if (msg.type === 'presence') return handlePresence(room, conn, msg.selection);
  if (msg.type !== 'ops' || !Array.isArray(msg.ops) || typeof msg.seq !== 'number') return;
  if (conn.trashed) {
    send(conn, { type: 'conflict', seq: msg.seq, error: 'The project is in the trash: nothing in it can be changed' });
    return;
  }
  if (conn.removed) {
    send(conn, { type: 'conflict', seq: msg.seq, error: 'You are no longer a member of this project: nothing in it can be changed' });
    return;
  }
  if (conn.gone) {
    send(conn, { type: 'conflict', seq: msg.seq, error: 'The screenplay no longer exists' });
    return;
  }
  if (!canWriteProject(conn.role)) {
    send(conn, { type: 'conflict', seq: msg.seq, error: 'Read-only access: viewers cannot change the screenplay' });
    return sendSnapshot(room, conn);
  }
  conn.lastSeq = msg.seq;
  // A batch made against a snapshot (the app's journal replay) is applied only to that snapshot.
  if (typeof msg.ifBlocks === 'string' && msg.ifBlocks !== blocksFingerprint(blocksOf(room.fragment))) {
    send(conn, { type: 'conflict', seq: msg.seq, error: 'The screenplay changed since the snapshot this batch was made against', reason: 'ifBlocks' });
    return sendSnapshot(room, conn);
  }
  try {
    // Validate against a copy first so a failing batch leaves the document untouched.
    const probe = new Y.Doc();
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(room.doc));
    probe.transact(() => msg.ops!.forEach((op) => applyOp(probe.getXmlFragment('default'), op)));
    const storesBefore = room.context.stores;
    await room.direct.transact((document: Y.Doc) => {
      document.transact(() => msg.ops!.forEach((op) => applyOp(room.fragment, op)), conn);
    });
    // The store ran before transact returned; the latest store's outcome covers this batch (a
    // store writes the whole document, so a later one has it too). None at all: not stored.
    const outcome = room.context.stores > storesBefore ? room.context.last : 'failed';
    if (outcome === 'gone') return closeGone(room, { type: 'gone' });
    send(conn, { type: 'ack', seq: msg.seq, stored: outcome === 'stored' });
  } catch (err) {
    send(conn, { type: 'conflict', seq: msg.seq, error: (err as Error).message });
    sendSnapshot(room, conn);
  }
}

function reject(socket: Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function setupNativeScreenplayBridge(server: http.Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

  server.on('upgrade', async (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    if (!url.pathname.startsWith(PATH_PREFIX)) return;
    const scriptId = url.pathname.slice(PATH_PREFIX.length);
    if (!/^[0-9a-f-]{36}$/i.test(scriptId)) return reject(socket, 404, 'Not Found');

    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    let userId: string;
    try {
      if (!token) throw new Error();
      userId = verifyAccessToken(token).userId;
    } catch {
      return reject(socket, 401, 'Unauthorized');
    }

    let role: ProjectRole | null = null;
    let projectId: string;
    let room: Room;
    let profile: { name: string; email: string; avatarUrl: string | null } | undefined;
    try {
      const script = await db.query.scripts.findFirst({ where: eq(scripts.id, scriptId), columns: { projectId: true } });
      if (!script) return reject(socket, 404, 'Not Found');
      projectId = script.projectId;
      role = await projectRole(projectId, userId);
      // Another project's screenplay is the same 404 as one that does not exist:
      // its id says nothing.
      if (!role) return reject(socket, 404, 'Not Found');
      profile = await db.query.users.findFirst({ where: eq(users.id, userId), columns: { name: true, email: true, avatarUrl: true } });
      room = await getRoom(scriptId);
    } catch (err) {
      console.error('[native-screenplay] open failed:', err);
      return reject(socket, 500, 'Internal Server Error');
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      const conn: Conn = {
        ws, role: role!, lastSeq: 0, stale: false, isAlive: true,
        id: randomUUID(), userId, name: profile?.name || profile?.email || 'Okänd', avatarUrl: profile?.avatarUrl ?? null,
        selection: null,
      };
      room.conns.add(conn);
      sendSnapshot(room, conn);
      sendPresence(room, conn);
      schedulePresence(room); // the others learn that someone joined
      // Serialize message handling per connection so seq order is preserved.
      let queue = Promise.resolve();
      ws.on('message', (data) => { queue = queue.then(() => handleMessage(room, conn, data.toString())); });
      ws.on('pong', () => { conn.isAlive = true; });
      // Keep the read-only decision current; a removed member is disconnected. The snapshot
      // carries the new role, so the client switches between editing and reading.
      const stopWatch = watchProjectRole(projectId, userId, conn.role, (next, why) => {
        if (!next && why === 'trashed') {
          conn.trashed = true;
          send(conn, { type: 'trashed' });
          ws.close(TRASHED_CLOSE.code, TRASHED_CLOSE.reason);
          return;
        }
        if (!next) {
          // No longer a member: refused from now on, then closed; taken out of the project
          // (`projectMemberRemoved`, at once) says so first.
          conn.removed = true;
          if (why === 'removed') send(conn, { type: 'removed' });
          ws.close(REMOVED_CLOSE.code, REMOVED_CLOSE.reason);
          return;
        }
        conn.role = next;
        sendSnapshot(room, conn);
      });
      ws.on('close', () => { stopWatch(); void leaveRoom(scriptId, conn); });
    });
  });

  const heartbeat = setInterval(async () => {
    for (const roomPromise of rooms.values()) {
      const room = await roomPromise.catch(() => null);
      for (const conn of room?.conns ?? []) {
        const ws = conn.ws as WebSocket;
        if (!conn.isAlive) { ws.terminate(); continue; }
        conn.isAlive = false;
        ws.ping();
      }
    }
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));

  console.log('Native screenplay bridge ready');
  return wss;
}
