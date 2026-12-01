import { WebSocketServer, WebSocket } from 'ws';
import http from 'http';
import * as Y from 'yjs';
import { encoding, decoding, mutex } from 'lib0';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import { verifyAccessToken } from '../middleware/auth.js';
import { projectRole, canWriteProject, watchProjectRole, TRASHED_CLOSE } from '../services/access.js';

const messageSync = 0;
const messageAwareness = 1;

export interface WSClient extends WebSocket {
  isAlive: boolean;
  docName?: string;
  /** Viewers may read the doc and share presence but not send document updates. */
  readOnly?: boolean;
}

const docs = new Map<string, { doc: Y.Doc; awareness: awarenessProtocol.Awareness; conns: Map<WSClient, Set<number>> }>();

export function getDoc(docName: string) {
  let entry = docs.get(docName);
  if (!entry) {
    const doc = new Y.Doc();
    const awareness = new awarenessProtocol.Awareness(doc);

    awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      const changedClients = [...added, ...updated, ...removed];
      const connEntry = docs.get(docName);
      if (!connEntry) return;
      // Remember which awareness client ids each connection controls (for cleanup on close).
      const owned = connEntry.conns.get(origin as WSClient);
      if (owned) {
        added.forEach((id) => owned.add(id));
        removed.forEach((id) => owned.delete(id));
      }

      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageAwareness);
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients));
      const message = encoding.toUint8Array(encoder);

      connEntry.conns.forEach((_, conn) => {
        if (conn.readyState === WebSocket.OPEN) {
          conn.send(message);
        }
      });
    });

    // Broadcast doc updates to all connected clients
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      const connEntry = docs.get(docName);
      if (!connEntry) return;

      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageSync);
      syncProtocol.writeUpdate(encoder, update);
      const message = encoding.toUint8Array(encoder);

      connEntry.conns.forEach((_, conn) => {
        // Don't echo back to the client that sent the update
        if (conn !== origin && conn.readyState === WebSocket.OPEN) {
          conn.send(message);
        }
      });
    });

    entry = { doc, awareness, conns: new Map() };
    docs.set(docName, entry);
  }
  return entry;
}

function sendSync(conn: WSClient, doc: Y.Doc) {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageSync);
  syncProtocol.writeSyncStep1(encoder, doc);
  conn.send(encoding.toUint8Array(encoder));
}

/**
 * Whether a read-only connection may send this message: awareness (presence) and sync step 1
 * (asking for the document) are fine; sync step 2 and updates would change the document.
 */
export function allowedForReadOnly(message: Uint8Array): boolean {
  try {
    const peek = decoding.createDecoder(message);
    const type = decoding.readVarUint(peek);
    if (type === messageAwareness) return true;
    // y-protocols sync sub-types: 0 = step1 (request state), 1 = step2, 2 = update.
    return type === messageSync && decoding.readVarUint(peek) === 0;
  } catch {
    return false;
  }
}

/** Applies one client message to the shared doc. Exported for tests. */
export function handleMessage(conn: WSClient, docName: string, message: Uint8Array) {
  const entry = docs.get(docName);
  if (!entry) return;
  if (conn.readOnly && !allowedForReadOnly(message)) return;

  const decoder = decoding.createDecoder(message);
  const messageType = decoding.readVarUint(decoder);

  switch (messageType) {
    case messageSync: {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageSync);
      syncProtocol.readSyncMessage(decoder, encoder, entry.doc, conn);
      if (encoding.length(encoder) > 1) {
        conn.send(encoding.toUint8Array(encoder));
      }
      break;
    }
    case messageAwareness: {
      awarenessProtocol.applyAwarenessUpdate(
        entry.awareness,
        decoding.readVarUint8Array(decoder),
        conn,
      );
      break;
    }
  }
}

/**
 * Replaces the nodes of a loaded canvas doc (e.g. after a snapshot restore) so every connected
 * web and native client sees the restored canvas — otherwise their next autosave would undo it.
 * No-op when nobody has the canvas open (the doc is seeded from the database on next open).
 */
export function replaceCanvasNodes(projectId: string, nodes: Array<{ id: string }>) {
  const entry = docs.get(`project-${projectId}`);
  if (!entry) return;
  const yNodes = entry.doc.getMap<string>('nodes');
  const keep = new Set(nodes.map((n) => n.id));
  entry.doc.transact(() => {
    for (const key of [...yNodes.keys()]) if (!keep.has(key)) yNodes.delete(key);
    for (const node of nodes) yNodes.set(node.id, JSON.stringify(node));
  }, 'restore');
}

// The screenplay Hocuspocus instance, shared with the native screenplay bridge.
let sharedHocuspocus: any = null;
export function getHocuspocus(): any {
  return sharedHocuspocus;
}

export function setupYjsWebSocket(server: http.Server) {
  const wss = new WebSocketServer({ noServer: true });

  // Import Hocuspocus for screenplay collaboration
  let hocuspocusServer: any = null;
  import('./hocuspocus.js').then(({ createHocuspocusServer }) => {
    hocuspocusServer = createHocuspocusServer();
    sharedHocuspocus = hocuspocusServer;
    console.log('Hocuspocus screenplay collaboration ready');
  }).catch((err) => {
    console.warn('Hocuspocus not available, screenplay collaboration disabled:', err.message);
  });

  // Dedicated WSS for Hocuspocus screenplay connections (created once, reused)
  const hpWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    const pathname = url.pathname;

    console.log(`[WS upgrade] ${pathname}`);

    // HocuspocusProvider connects to just "/yjs" — document name is in the protocol
    // Route this to Hocuspocus for screenplay collaboration
    if (pathname === '/yjs' && hocuspocusServer) {
      hpWss.handleUpgrade(request, socket, head, (ws) => {
        console.log('[WS] Hocuspocus connection established');
        hocuspocusServer.handleConnection(ws, request);
      });
      return;
    }

    // y-websocket clients connect to "/yjs/{docName}?token=…" — used for canvas collaboration.
    // Only project canvases exist; the caller must be a project member (viewers read-only).
    if (pathname.startsWith('/yjs/')) {
      const docName = pathname.replace('/yjs/', '');
      const match = /^project-([0-9a-f-]{36})$/i.exec(docName);
      const token = url.searchParams.get('token');
      const reject = (status: number, text: string) => {
        socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        socket.destroy();
      };
      if (!match) return reject(404, 'Not Found');
      let userId: string;
      try {
        if (!token) throw new Error();
        userId = verifyAccessToken(token).userId;
      } catch {
        return reject(401, 'Unauthorized');
      }
      const projectId = match[1];
      projectRole(projectId, userId).then((role) => {
        if (!role) return reject(404, 'Not Found'); // no role and no project: one answer
        wss.handleUpgrade(request, socket, head, (ws) => {
          const client = ws as WSClient;
          client.readOnly = !canWriteProject(role);
          // Keep the read-only decision current; a removed member is disconnected.
          const stopWatch = watchProjectRole(projectId, userId, role, (next, why) => {
            if (!next) {
              client.readOnly = true;
              if (why === 'trashed') client.close(TRASHED_CLOSE.code, TRASHED_CLOSE.reason); else client.close(4403, 'No longer a project member');
              return;
            }
            client.readOnly = !canWriteProject(next);
          });
          client.on('close', stopWatch);
          wss.emit('connection', ws, request);
        });
      }).catch(() => reject(500, 'Internal Server Error'));
      return;
    }
  });

  wss.on('connection', (ws: WSClient, request: http.IncomingMessage) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    const docName = url.pathname.replace('/yjs/', '');

    ws.isAlive = true;
    ws.docName = docName;

    const entry = getDoc(docName);
    entry.conns.set(ws, new Set());

    // Send initial sync
    sendSync(ws, entry.doc);

    // Send current awareness state
    const awarenessStates = entry.awareness.getStates();
    if (awarenessStates.size > 0) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageAwareness);
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(
        entry.awareness,
        Array.from(awarenessStates.keys()),
      ));
      ws.send(encoding.toUint8Array(encoder));
    }

    ws.on('message', (data: Buffer) => {
      try {
        handleMessage(ws, docName, new Uint8Array(data));
      } catch (err) {
        console.warn('[yjs] dropped malformed message:', (err as Error).message);
      }
    });

    ws.on('close', () => {
      const e = docs.get(docName);
      if (e) {
        const owned = Array.from(e.conns.get(ws) ?? []);
        e.conns.delete(ws);
        // Remove this client's cursors (previously the server's own id was removed by mistake).
        if (owned.length) awarenessProtocol.removeAwarenessStates(e.awareness, owned, null);
        if (e.conns.size === 0) {
          // Could persist doc to DB here before cleanup
          // For now, keep in memory
        }
      }
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });
  });

  // Heartbeat
  const interval = setInterval(() => {
    wss.clients.forEach((ws) => {
      const client = ws as WSClient;
      if (!client.isAlive) {
        client.terminate();
        return;
      }
      client.isAlive = false;
      client.ping();
    });
  }, 30000);

  wss.on('close', () => {
    clearInterval(interval);
  });

  console.log('Yjs WebSocket server ready');
  return wss;
}
