/**
 * `comment:*` events sent over /ws/events. Pure builders (no database) so the wire format
 * can be tested; services/comment-events.ts decides who receives them.
 */
export type CommentEventType = 'comment:created' | 'comment:updated' | 'comment:deleted' | 'comment:resolved';

export interface CommentRow {
  id: string;
  targetType: string;
  targetId: string;
  userId: string;
  content: string;
  pinX: number | null;
  pinY: number | null;
  parentId: string | null;
  resolved: boolean;
  resolvedById?: string | null;
  resolvedAt?: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface CommentAuthor {
  name: string | null;
  email?: string | null;
  avatarUrl?: string | null;
}

const iso = (d: Date | string | null | undefined) => (d == null ? null : d instanceof Date ? d.toISOString() : d);

/** The comment as `GET /comments` returns it (same field names), with dates as ISO strings. */
export function commentJson(row: CommentRow, user: CommentAuthor | null) {
  return {
    id: row.id,
    targetType: row.targetType,
    targetId: row.targetId,
    userId: row.userId,
    content: row.content,
    pinX: row.pinX ?? null,
    pinY: row.pinY ?? null,
    parentId: row.parentId ?? null,
    resolved: row.resolved,
    resolvedById: row.resolvedById ?? null,
    resolvedAt: iso(row.resolvedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    // Only what clients show; never the author's email.
    user: user?.name ? { name: user.name, avatarUrl: user.avatarUrl ?? null } : null,
  };
}

export interface CommentScope {
  workspaceId: string;
  /** Null for comments on workspace assets that belong to no project. */
  projectId: string | null;
}

/** created / updated / resolved (also sent when a comment is re-opened: see `comment.resolved`). */
export function commentEvent(
  type: Exclude<CommentEventType, 'comment:deleted'>,
  row: CommentRow, user: CommentAuthor | null, scope: CommentScope, now: Date = new Date(),
) {
  return {
    type,
    payload: { comment: commentJson(row, user), projectId: scope.projectId, workspaceId: scope.workspaceId },
    timestamp: now.toISOString(),
  };
}

/** `deletedIds` holds the comment and its replies (deleting a thread root removes them too). */
export function commentDeletedEvent(
  row: Pick<CommentRow, 'id' | 'targetType' | 'targetId' | 'parentId'>,
  deletedIds: string[], scope: CommentScope, now: Date = new Date(),
) {
  return {
    type: 'comment:deleted' as const,
    payload: {
      id: row.id,
      targetType: row.targetType,
      targetId: row.targetId,
      parentId: row.parentId ?? null,
      deletedIds: [...new Set([row.id, ...deletedIds])],
      projectId: scope.projectId,
      workspaceId: scope.workspaceId,
    },
    timestamp: now.toISOString(),
  };
}
