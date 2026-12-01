/**
 * JSON bridge between native (macOS) clients and the shared canvas Yjs documents.
 *
 * Web clients edit `project-<id>` docs over y-websocket (`/yjs/<doc>`), where
 * `Y.Map("nodes")` maps node id → JSON-encoded CanvasNode. Native clients connect to
 * `/native/canvas/<projectId>` with `Authorization: Bearer <accessToken>` and exchange JSON
 * frames; the bridge applies them to the *same* in-memory Y.Doc and Awareness, so both
 * kinds of clients see each other's edits and cursors.
 *
 * Server → client:
 *   { type: "snapshot", clientId, role, nodes: CanvasNode[] }
 *   { type: "upsert", nodes: CanvasNode[] }
 *   { type: "remove", ids: string[] }
 *   { type: "presence", updated: [{ clientId, state }], removed: number[] }
 *   { type: "role", role }           (the caller's project role changed)
 *   { type: "trashed" }              (the project went to the trash; the socket then closes with 4410)
 *   { type: "removed" }              (the caller is no longer a member: taken out of the project, block
 *                                     403→404; the socket then closes with 4403 and is never opened again)
 *   { type: "error", error: string }
 * Client → server:
 *   { type: "upsert", nodes } | { type: "remove", ids }      (owner/editor only)
 *   { type: "presence", state: { user, cursor, selection, canvasId } }  (send at least every 15 s)
 */
import http from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, WebSocket } from 'ws';
import { encoding } from 'lib0';
import * as awarenessProtocol from 'y-protocols/awareness';
import { verifyAccessToken } from '../middleware/auth.js';
import { projectRole, canWriteProject, watchProjectRole, TRASHED_CLOSE, REMOVED_CLOSE, type ProjectRole } from '../services/access.js';
import { getDoc } from './setup.js';
import { storedOwnAddresses } from '../lib/own-address.js';

const PATH_PREFIX = '/native/canvas/';
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const READ_ONLY = 'Read-only access: viewers cannot change the canvas';
const IN_TRASH = 'The project is in the trash: nothing in it can be changed';
const REMOVED = 'You are no longer a member of this project: nothing in it can be changed';

export interface NativeConn {
  ws: Pick<WebSocket, 'readyState' | 'send'>;
  userId: string;
  role: ProjectRole;
  /** The project went to the trash while this connection was open: every change is refused. */
  trashed?: boolean;
  /** The caller was taken out of the project while this connection was open: every change is refused. */
  removed?: boolean;
  docName: string;
  /** Synthetic awareness client id, distinct from any Y.Doc client id. */
  clientId: number;
  awarenessClock: number;
  isAlive: boolean;
}

const connsByDoc = new Map<string, Set<NativeConn>>();
const bridgedDocs = new Set<string>();

function send(conn: NativeConn, message: unknown) {
  if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(message));
}

function parseNode(json: string): Record<string, unknown> | null {
  try {
    const node = JSON.parse(json);
    return node && typeof node === 'object' && typeof node.id === 'string' ? node : null;
  } catch {
    return null;
  }
}

function isValidNode(n: unknown): n is { id: string; type: string } {
  return !!n && typeof n === 'object'
    && typeof (n as { id?: unknown }).id === 'string' && (n as { id: string }).id.length > 0
    && typeof (n as { type?: unknown }).type === 'string';
}

/** Attaches doc/awareness observers once per document, fanning changes out to native conns. */
function bridgeDoc(docName: string) {
  if (bridgedDocs.has(docName)) return;
  bridgedDocs.add(docName);
  const { doc, awareness } = getDoc(docName);
  const yNodes = doc.getMap<string>('nodes');

  yNodes.observe((event, txn) => {
    const conns = connsByDoc.get(docName);
    if (!conns?.size) return;
    const upserted: Record<string, unknown>[] = [];
    const removed: string[] = [];
    event.changes.keys.forEach((change, key) => {
      if (change.action === 'delete') {
        removed.push(key);
      } else {
        const node = parseNode(yNodes.get(key) ?? '');
        if (node) upserted.push(node);
      }
    });
    for (const conn of conns) {
      if (conn === txn.origin) continue; // don't echo the sender's own edit
      if (upserted.length) send(conn, { type: 'upsert', nodes: upserted });
      if (removed.length) send(conn, { type: 'remove', ids: removed });
    }
  });

  awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
    const conns = connsByDoc.get(docName);
    if (!conns?.size) return;
    const states = awareness.getStates();
    const changed = [...added, ...updated];
    for (const conn of conns) {
      const list = changed
        .filter((id) => id !== conn.clientId && states.has(id))
        .map((id) => ({ clientId: id, state: states.get(id) }));
      const gone = removed.filter((id) => id !== conn.clientId);
      if (list.length || gone.length) send(conn, { type: 'presence', updated: list, removed: gone });
    }
  });
}

function applyPresence(conn: NativeConn, state: Record<string, unknown> | null) {
  const { awareness } = getDoc(conn.docName);
  conn.awarenessClock += 1;
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, conn.clientId);
  encoding.writeVarUint(encoder, conn.awarenessClock);
  encoding.writeVarString(encoder, JSON.stringify(state));
  awarenessProtocol.applyAwarenessUpdate(awareness, encoding.toUint8Array(encoder), conn);
}

/** Applies one client frame to the shared canvas doc. Exported for tests. */
export function handleMessage(conn: NativeConn, raw: string) {
  let msg: { type?: string; nodes?: unknown[]; ids?: unknown[]; state?: Record<string, unknown> };
  try {
    msg = JSON.parse(raw);
  } catch {
    return send(conn, { type: 'error', error: 'Malformed JSON' });
  }
  const { doc } = getDoc(conn.docName);
  const yNodes = doc.getMap<string>('nodes');

  switch (msg.type) {
    case 'upsert': {
      if (conn.trashed) return send(conn, { type: 'error', error: IN_TRASH });
      if (conn.removed) return send(conn, { type: 'error', error: REMOVED });
      if (!canWriteProject(conn.role)) return send(conn, { type: 'error', error: READ_ONLY });
      // As the canvas route stores them: an own absolute address becomes the path before the
      // node is shared with the others (lib/own-address.ts, `storedOwnAddresses`).
      const nodes = storedOwnAddresses((msg.nodes ?? []).filter(isValidNode));
      doc.transact(() => nodes.forEach((n) => yNodes.set(n.id, JSON.stringify(n))), conn);
      break;
    }
    case 'remove': {
      if (conn.trashed) return send(conn, { type: 'error', error: IN_TRASH });
      if (conn.removed) return send(conn, { type: 'error', error: REMOVED });
      if (!canWriteProject(conn.role)) return send(conn, { type: 'error', error: READ_ONLY });
      const ids = (msg.ids ?? []).filter((id): id is string => typeof id === 'string');
      doc.transact(() => ids.forEach((id) => yNodes.delete(id)), conn);
      break;
    }
    case 'presence': {
      const s = msg.state ?? {};
      // Only forward the fields web clients render; never trust arbitrary payloads.
      applyPresence(conn, {
        user: s.user ?? null,
        cursor: s.cursor ?? null,
        selection: Array.isArray(s.selection) ? s.selection.slice(0, 500) : [],
        canvasId: s.canvasId ?? null,
      });
      break;
    }
    default:
      send(conn, { type: 'error', error: `Unknown message type: ${String(msg.type)}` });
  }
}

function reject(socket: Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function setupNativeCanvasBridge(server: http.Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });

  server.on('upgrade', async (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    if (!url.pathname.startsWith(PATH_PREFIX)) return;

    const projectId = url.pathname.slice(PATH_PREFIX.length);
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return reject(socket, 401, 'Unauthorized');

    let userId: string;
    try {
      userId = verifyAccessToken(token).userId;
    } catch {
      return reject(socket, 401, 'Unauthorized');
    }

    let role: ProjectRole | null;
    try {
      role = await projectRole(projectId, userId);
    } catch (err) {
      console.error('[native-bridge] membership lookup failed:', err);
      return reject(socket, 500, 'Internal Server Error');
    }
    // No role, and a project that does not exist (or is in the trash): one answer, byte for byte.
    // 401 is only for the token.
    if (!role) return reject(socket, 404, 'Not Found');

    wss.handleUpgrade(request, socket, head, (ws) => {
      const docName = `project-${projectId}`;
      bridgeDoc(docName);
      const conn: NativeConn = {
        ws, userId, role: role!, docName,
        clientId: Math.floor(Math.random() * 0x7fffffff),
        awarenessClock: 0,
        isAlive: true,
      };
      let conns = connsByDoc.get(docName);
      if (!conns) connsByDoc.set(docName, (conns = new Set()));
      conns.add(conn);

      const { doc, awareness } = getDoc(docName);
      const nodes: Record<string, unknown>[] = [];
      doc.getMap<string>('nodes').forEach((json) => {
        const node = parseNode(json);
        if (node) nodes.push(node);
      });
      send(conn, { type: 'snapshot', clientId: conn.clientId, role: conn.role, nodes });

      const states = [...awareness.getStates()]
        .filter(([id]) => id !== conn.clientId && id !== doc.clientID)
        .map(([clientId, state]) => ({ clientId, state }));
      if (states.length) send(conn, { type: 'presence', updated: states, removed: [] });

      // Keep the read-only decision current; a removed member is disconnected.
      const stopWatch = watchProjectRole(projectId, userId, conn.role, (next, why) => {
        if (!next && why === 'trashed') {
          // Refused from this moment, also for a frame that arrives before the close does.
          conn.trashed = true;
          send(conn, { type: 'trashed' });
          ws.close(TRASHED_CLOSE.code, TRASHED_CLOSE.reason);
          return;
        }
        if (!next) {
          // No longer a member: refused from now on, then closed. Taken out of the project
          // (`projectMemberRemoved`, at once) says so first; a role check that
          // finds no role (every 15 s) closes as before.
          conn.removed = true;
          if (why === 'removed') send(conn, { type: 'removed' });
          ws.close(REMOVED_CLOSE.code, REMOVED_CLOSE.reason);
          return;
        }
        conn.role = next;
        send(conn, { type: 'role', role: next });
      });

      ws.on('message', (data) => handleMessage(conn, data.toString()));
      ws.on('pong', () => { conn.isAlive = true; });
      ws.on('close', () => {
        stopWatch();
        conns!.delete(conn);
        awarenessProtocol.removeAwarenessStates(awareness, [conn.clientId], conn);
      });
    });
  });

  const heartbeat = setInterval(() => {
    for (const conns of connsByDoc.values()) {
      for (const conn of conns) {
        const ws = conn.ws as WebSocket;
        if (!conn.isAlive) { ws.terminate(); continue; }
        conn.isAlive = false;
        ws.ping();
      }
    }
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));

  console.log('Native canvas bridge ready');
  return wss;
}
