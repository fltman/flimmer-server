import { Router } from 'express';
import { eq, and, desc } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { comments, users, workspaceMembers } from '../db/schema.js';
import { workspaceRole } from '../services/access.js';
import { requireAuth } from '../middleware/auth.js';
import { createNotification } from '../services/notifications.js';
import { broadcastComment, broadcastCommentDeleted } from '../services/comment-events.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Validation schemas
// ============================================

const createCommentSchema = z.object({
  targetType: z.enum(['asset', 'shot', 'scene']),
  targetId: z.string().uuid(),
  content: z.string().min(1).max(5000),
  parentId: z.string().uuid().optional(),
  pinX: z.number().optional(),
  pinY: z.number().optional(),
  workspaceId: z.string().uuid().optional(),
});

const updateCommentSchema = z.object({
  content: z.string().min(1).max(5000),
});

// ============================================
// Create comment
// ============================================

declareBody('POST', '/comments', createCommentSchema);
router.post('/comments', async (req, res) => {
  try {
    const data = createCommentSchema.parse(req.body);
    const userId = req.user!.userId;

    const [comment] = await db.insert(comments).values({
      targetType: data.targetType,
      targetId: data.targetId,
      userId,
      content: data.content,
      parentId: data.parentId ?? null,
      pinX: data.pinX ?? null,
      pinY: data.pinY ?? null,
    }).returning();

    // Fetch author info
    const [user] = await db.select({
      name: users.name,
      email: users.email,
      avatarUrl: users.avatarUrl,
    }).from(users).where(eq(users.id, userId));

    const authorName = user?.name || 'Someone';

    // `workspaceId` comes from the client: only notify within a workspace the author belongs to.
    const notifyWorkspace = data.workspaceId && (await workspaceRole(data.workspaceId, userId)) ? data.workspaceId : null;

    // --- Notification: reply to another user's comment ---
    if (data.parentId && notifyWorkspace) {
      try {
        const parent = await db.query.comments.findFirst({
          where: eq(comments.id, data.parentId),
        });
        if (parent && parent.userId !== userId) {
          createNotification(parent.userId, {
            userId: parent.userId,
            workspaceId: notifyWorkspace,
            type: 'comment',
            title: `${authorName} replied to your comment`,
            message: data.content.length > 120 ? data.content.slice(0, 120) + '...' : data.content,
            metadata: { commentId: comment.id, targetType: data.targetType, targetId: data.targetId },
          });
        }
      } catch {
        // Non-critical — don't fail the request
      }
    }

    // --- Notification: @mentions in content ---
    if (notifyWorkspace) {
      const mentionPattern = /@(\S+)/g;
      let match: RegExpExecArray | null;
      const mentionedEmails = new Set<string>();
      while ((match = mentionPattern.exec(data.content)) !== null) {
        mentionedEmails.add(match[1]);
      }

      if (mentionedEmails.size > 0) {
        try {
          // Only members of the workspace can be mentioned.
          const allUsers = await db.select({ id: users.id, email: users.email, name: users.name })
            .from(users)
            .innerJoin(workspaceMembers, eq(workspaceMembers.userId, users.id))
            .where(eq(workspaceMembers.workspaceId, notifyWorkspace));
          for (const u of allUsers) {
            if (u.id !== userId && (mentionedEmails.has(u.email) || mentionedEmails.has(u.name ?? ''))) {
              createNotification(u.id, {
                userId: u.id,
                workspaceId: notifyWorkspace,
                type: 'mention',
                title: `${authorName} mentioned you in a comment`,
                message: data.content.length > 120 ? data.content.slice(0, 120) + '...' : data.content,
                metadata: { commentId: comment.id, targetType: data.targetType, targetId: data.targetId },
              });
            }
          }
        } catch {
          // Non-critical
        }
      }
    }

    // Live update for everyone who can see the target (project members).
    broadcastComment('comment:created', comment, user ?? null);

    res.status(201).json({
      data: {
        ...comment,
        user: user ?? null,
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    console.error('Create comment error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// List comments for a target
// ============================================

router.get('/comments', async (req, res) => {
  try {
    const { targetType, targetId } = req.query;

    if (!targetType || !targetId) {
      fail(res, 400, 'invalid_request', 'targetType and targetId query params required');
      return;
    }

    const rows = await db
      .select({
        id: comments.id,
        targetType: comments.targetType,
        targetId: comments.targetId,
        userId: comments.userId,
        content: comments.content,
        pinX: comments.pinX,
        pinY: comments.pinY,
        parentId: comments.parentId,
        resolved: comments.resolved,
        resolvedById: comments.resolvedById,
        resolvedAt: comments.resolvedAt,
        createdAt: comments.createdAt,
        updatedAt: comments.updatedAt,
        userName: users.name,
        userEmail: users.email,
        userAvatarUrl: users.avatarUrl,
      })
      .from(comments)
      .leftJoin(users, eq(comments.userId, users.id))
      .where(
        and(
          eq(comments.targetType, targetType as string),
          eq(comments.targetId, targetId as string),
        ),
      )
      .orderBy(desc(comments.createdAt));

    const data = rows.map((r) => ({
      id: r.id,
      targetType: r.targetType,
      targetId: r.targetId,
      userId: r.userId,
      content: r.content,
      pinX: r.pinX,
      pinY: r.pinY,
      parentId: r.parentId,
      resolved: r.resolved,
      resolvedById: r.resolvedById,
      resolvedAt: r.resolvedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      user: r.userName
        ? { name: r.userName, email: r.userEmail, avatarUrl: r.userAvatarUrl }
        : null,
    }));

    res.json({ data });
  } catch (err) {
    console.error('List comments error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Update comment content
// ============================================

declareBody('PATCH', '/comments/:id', updateCommentSchema);
router.patch('/comments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { content } = updateCommentSchema.parse(req.body);
    const userId = req.user!.userId;

    const existing = await db.query.comments.findFirst({
      where: eq(comments.id, id),
    });

    if (!existing) {
      fail(res, 404, 'not_found', 'Comment not found', { what: 'comment' });
      return;
    }
    if (existing.userId !== userId) {
      fail(res, 403, 'own_comments_only', 'Can only edit your own comments');
      return;
    }

    const [updated] = await db
      .update(comments)
      .set({ content, updatedAt: new Date() })
      .where(eq(comments.id, id))
      .returning();

    broadcastComment('comment:updated', updated);

    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    console.error('Update comment error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Delete comment (only by author)
// ============================================

router.delete('/comments/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    const existing = await db.query.comments.findFirst({
      where: eq(comments.id, id),
    });

    if (!existing) {
      fail(res, 404, 'not_found', 'Comment not found', { what: 'comment' });
      return;
    }
    if (existing.userId !== userId) {
      fail(res, 403, 'own_comments_only', 'Can only delete your own comments');
      return;
    }

    // Delete replies first, then the comment itself
    const replies = await db.delete(comments).where(eq(comments.parentId, id)).returning({ id: comments.id });
    await db.delete(comments).where(eq(comments.id, id));

    broadcastCommentDeleted(existing, replies.map((r) => r.id));

    res.json({ message: 'Comment deleted' });
  } catch (err) {
    console.error('Delete comment error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Resolve / unresolve comment (toggle)
// ============================================

declareBody('POST', '/comments/:id/resolve', NO_BODY);
router.post('/comments/:id/resolve', async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    const existing = await db.query.comments.findFirst({
      where: eq(comments.id, id),
    });

    if (!existing) {
      fail(res, 404, 'not_found', 'Comment not found', { what: 'comment' });
      return;
    }

    const nowResolved = !existing.resolved;

    const [updated] = await db
      .update(comments)
      .set({
        resolved: nowResolved,
        resolvedById: nowResolved ? userId : null,
        resolvedAt: nowResolved ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(comments.id, id))
      .returning();

    // Also sent when a comment is re-opened; `comment.resolved` says which.
    broadcastComment('comment:resolved', updated);

    res.json({ data: updated });
  } catch (err) {
    console.error('Resolve comment error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
