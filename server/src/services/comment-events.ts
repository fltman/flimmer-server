import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { assets, projects, users } from '../db/schema.js';
import { projectIdOf } from './access.js';
import { broadcastToProject, broadcastToWorkspace } from './ws-broadcast.js';
import {
  commentDeletedEvent, commentEvent,
  type CommentAuthor, type CommentEventType, type CommentRow, type CommentScope,
} from '../lib/comment-events.js';

/**
 * Who may hear about a comment: the members of the project its target belongs to. Comments
 * on a workspace asset without a project go to the workspace's members (the same people who
 * can read them over REST).
 */
export async function commentScope(targetType: string, targetId: string): Promise<CommentScope | null> {
  let projectId: string | null = null;
  if (targetType === 'shot' || targetType === 'scene') {
    projectId = await projectIdOf(targetType, targetId);
    if (!projectId) return null;
  } else if (targetType === 'asset') {
    // assets-scope: access (whom a comment on an asset concerns, also one in the trash)
    const [asset] = await db.select({ workspaceId: assets.workspaceId, projectId: assets.projectId })
      .from(assets).where(eq(assets.id, targetId));
    if (!asset) return null;
    if (!asset.projectId) return { workspaceId: asset.workspaceId, projectId: null };
    projectId = asset.projectId;
  } else {
    return null;
  }
  const [project] = await db.select({ workspaceId: projects.workspaceId }).from(projects).where(eq(projects.id, projectId));
  return project ? { workspaceId: project.workspaceId, projectId } : null;
}

async function send(scope: CommentScope, event: unknown) {
  if (scope.projectId) await broadcastToProject(scope.projectId, scope.workspaceId, event);
  else broadcastToWorkspace(scope.workspaceId, event);
}

/** Fire-and-forget: a failed broadcast never fails the request (clients also refresh slowly). */
export function broadcastComment(
  type: Exclude<CommentEventType, 'comment:deleted'>, row: CommentRow, author?: CommentAuthor | null,
): void {
  (async () => {
    const scope = await commentScope(row.targetType, row.targetId);
    if (!scope) return;
    let user = author;
    if (user === undefined) {
      const [u] = await db.select({ name: users.name, avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, row.userId));
      user = u ?? null;
    }
    await send(scope, commentEvent(type, row, user ?? null, scope));
  })().catch((err) => console.error('Comment broadcast failed:', err));
}

export function broadcastCommentDeleted(
  row: Pick<CommentRow, 'id' | 'targetType' | 'targetId' | 'parentId'>, deletedIds: string[],
): void {
  (async () => {
    const scope = await commentScope(row.targetType, row.targetId);
    if (!scope) return;
    await send(scope, commentDeletedEvent(row, deletedIds, scope));
  })().catch((err) => console.error('Comment broadcast failed:', err));
}
