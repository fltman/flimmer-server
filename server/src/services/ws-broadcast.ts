import { WebSocket, WebSocketServer } from 'ws';
import http from 'http';
import { verifyAccessToken } from '../middleware/auth.js';
import { workspaceRole } from './access.js';
import { withoutServerPaths } from '../lib/client-errors.js';

interface AuthenticatedWS extends WebSocket {
  userId?: string;
  workspaceId?: string;
  isAlive: boolean;
}

let wss: WebSocketServer | null = null;
const clients = new Set<AuthenticatedWS>();

export function setupEventWebSocket(server: http.Server) {
  wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);

    if (url.pathname.startsWith('/ws/events')) {
      wss!.handleUpgrade(request, socket, head, (ws) => {
        wss!.emit('connection', ws, request);
      });
    }
  });

  wss.on('connection', (ws: AuthenticatedWS, request: http.IncomingMessage) => {
    ws.isAlive = true;

    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    const token = url.searchParams.get('token');
    const workspaceId = url.searchParams.get('workspaceId');

    // A valid token is required; workspace events are only delivered to members.
    try {
      if (!token) throw new Error('missing');
      ws.userId = verifyAccessToken(token).userId;
    } catch {
      ws.close(4001, 'Invalid token');
      return;
    }

    const subscribe = async (id: string | null | undefined) => {
      if (!id) { ws.workspaceId = undefined; return; }
      const role = await workspaceRole(id, ws.userId!).catch(() => null);
      if (role) {
        ws.workspaceId = id;
      } else {
        ws.workspaceId = undefined;
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', payload: { error: 'Not a workspace member' } }));
      }
    };
    void subscribe(workspaceId);
    clients.add(ws);

    ws.on('close', () => {
      clients.delete(ws);
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // Handle incoming messages (e.g., subscribe to workspace)
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'subscribe' && typeof msg.workspaceId === 'string') {
          void subscribe(msg.workspaceId);
        }
      } catch {
        // Ignore malformed messages
      }
    });
  });

  // Heartbeat
  const interval = setInterval(() => {
    clients.forEach((ws) => {
      if (!ws.isAlive) {
        clients.delete(ws);
        ws.terminate();
        return;
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);
  // The heartbeat alone never keeps the process alive (the HTTP server does).
  interval.unref();

  wss.on('close', () => clearInterval(interval));

  console.log('Event WebSocket ready');
}

/**
 * An event as it is sent: no absolute path of the server's own folders, whatever a route put
 * in it (lib/client-errors.ts).
 */
function outgoing(event: unknown): string {
  return withoutServerPaths(JSON.stringify(event));
}

export function broadcastToWorkspace(workspaceId: string, event: unknown) {
  const message = outgoing(event);
  clients.forEach((ws) => {
    if (ws.workspaceId === workspaceId && ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}

/**
 * Like `broadcastToWorkspace`, but each client gets the event `build` makes for its user (the
 * presence list as that user may see it). Built once per user.
 */
export function broadcastToWorkspaceEach(workspaceId: string, build: (userId: string) => unknown) {
  const built = new Map<string, string>();
  clients.forEach((ws) => {
    if (ws.workspaceId !== workspaceId || !ws.userId || ws.readyState !== WebSocket.OPEN) return;
    if (!built.has(ws.userId)) built.set(ws.userId, outgoing(build(ws.userId)));
    ws.send(built.get(ws.userId)!);
  });
}

export function broadcastToUser(userId: string, event: unknown) {
  const message = outgoing(event);
  clients.forEach((ws) => {
    if (ws.userId === userId && ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}

/** Like `broadcastToWorkspace`, but only to sockets of users who are members of the project. */
export async function broadcastToProject(projectId: string, workspaceId: string, event: unknown) {
  const { db } = await import('../db/index.js');
  const { projectMembers } = await import('../db/schema.js');
  const { eq } = await import('drizzle-orm');
  const members = await db.select({ userId: projectMembers.userId }).from(projectMembers)
    .where(eq(projectMembers.projectId, projectId));
  const allowed = new Set(members.map((m) => m.userId));
  const message = outgoing(event);
  clients.forEach((ws) => {
    if (ws.workspaceId === workspaceId && ws.userId && allowed.has(ws.userId) && ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}
