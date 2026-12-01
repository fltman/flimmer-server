import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { notifications } from '../db/schema.js';
import { broadcastToUser } from './ws-broadcast.js';
import { aboutTrashedProject } from './project-trash.js';

// ============================================
// Types
// ============================================

export interface Notification {
  id: string;
  userId: string;
  workspaceId: string;
  type: 'comment' | 'mention' | 'generation_complete' | 'generation_failed' | 'share' | 'assignment' | 'system';
  title: string;
  message: string;
  link?: string;
  read: boolean;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

const MAX_NOTIFICATIONS_PER_USER = 200;

// The table is in schema.ts; create it on startup so existing databases get it without a push.
let ready: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  ready ??= db.execute(sql`
    create table if not exists notifications (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references users(id) on delete cascade,
      workspace_id uuid not null references workspaces(id) on delete cascade,
      type text not null,
      title text not null,
      message text not null default '',
      link text,
      read boolean not null default false,
      metadata jsonb,
      created_at timestamp not null default now()
    );
    create index if not exists notifications_user_ws_idx on notifications (user_id, workspace_id, created_at);
  `).then(() => undefined);
  return ready;
}

function toNotification(row: typeof notifications.$inferSelect): Notification {
  return {
    id: row.id,
    userId: row.userId,
    workspaceId: row.workspaceId,
    type: row.type as Notification['type'],
    title: row.title,
    message: row.message,
    link: row.link ?? undefined,
    read: row.read,
    createdAt: row.createdAt.toISOString(),
    metadata: (row.metadata as Record<string, unknown> | null) ?? undefined,
  };
}

// ============================================
// Public API (persisted in Postgres, pushed live over the event socket)
// ============================================

export function createNotification(
  userId: string,
  data: Omit<Notification, 'id' | 'read' | 'createdAt'>,
): void {
  (async () => {
    await ensureTable();
    const [row] = await db.insert(notifications).values({
      userId,
      workspaceId: data.workspaceId,
      type: data.type,
      title: data.title,
      message: data.message ?? '',
      link: data.link ?? null,
      metadata: data.metadata ?? null,
    }).returning();
    const notification = toNotification(row);
    broadcastToUser(userId, { type: 'notification:new', payload: notification, timestamp: notification.createdAt });

    // Keep at most MAX_NOTIFICATIONS_PER_USER per user.
    const old = await db.select({ id: notifications.id }).from(notifications)
      .where(eq(notifications.userId, userId))
      .orderBy(desc(notifications.createdAt))
      .offset(MAX_NOTIFICATIONS_PER_USER);
    if (old.length) await db.delete(notifications).where(inArray(notifications.id, old.map((o) => o.id)));
  })().catch((err) => console.error('Create notification failed:', err));
}

export async function getUserNotifications(userId: string, workspaceId: string): Promise<Notification[]> {
  await ensureTable();
  const rows = await db.select().from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.workspaceId, workspaceId)))
    .orderBy(desc(notifications.createdAt))
    .limit(MAX_NOTIFICATIONS_PER_USER);
  // A notification about a project in the trash (or a generation, a shot, a scene or an asset
  // of one) is left out while the project is there, and is back after a restore.
  const all = rows.map(toNotification);
  const hidden = await aboutTrashedProject(all);
  return all.filter((_, index) => !hidden.has(index));
}

/** Counted over what `getUserNotifications` shows, so the badge never counts a hidden one. */
export async function getUnreadCount(userId: string, workspaceId: string): Promise<number> {
  return (await getUserNotifications(userId, workspaceId)).filter((n) => !n.read).length;
}

export async function markAsRead(userId: string, notificationId: string): Promise<Notification | null> {
  await ensureTable();
  if (!/^[0-9a-f-]{36}$/i.test(notificationId)) return null;
  const [row] = await db.update(notifications).set({ read: true })
    .where(and(eq(notifications.id, notificationId), eq(notifications.userId, userId)))
    .returning();
  return row ? toNotification(row) : null;
}

export async function markAllRead(userId: string, workspaceId: string): Promise<number> {
  await ensureTable();
  const rows = await db.update(notifications).set({ read: true })
    .where(and(eq(notifications.userId, userId), eq(notifications.workspaceId, workspaceId), eq(notifications.read, false)))
    .returning({ id: notifications.id });
  return rows.length;
}

export async function deleteNotification(userId: string, notificationId: string): Promise<boolean> {
  await ensureTable();
  if (!/^[0-9a-f-]{36}$/i.test(notificationId)) return false;
  const rows = await db.delete(notifications)
    .where(and(eq(notifications.id, notificationId), eq(notifications.userId, userId)))
    .returning({ id: notifications.id });
  return rows.length > 0;
}
