import { Router } from 'express';
import { eq, desc, and, lt } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { projectChatMessages, users } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { broadcastToProject } from '../services/ws-broadcast.js';
import { declareBody } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Send chat message
// ============================================

const sendMessageSchema = z.object({
  content: z.string().min(1).max(5000),
  isAlert: z.boolean().optional().default(false),
});

declareBody('POST', '/projects/:projectId/chat', sendMessageSchema);
router.post('/projects/:projectId/chat', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { content, isAlert } = sendMessageSchema.parse(req.body);

    const [message] = await db.insert(projectChatMessages).values({
      projectId,
      userId: req.user!.userId,
      content,
      isAlert,
    }).returning();

    // Get sender info
    const sender = await db.query.users.findFirst({
      where: eq(users.id, req.user!.userId),
      columns: { id: true, name: true, avatarUrl: true },
    });

    const payload = {
      ...message,
      user: sender,
    };

    // Get workspace ID for broadcasting
    const { projects } = await import('../db/schema.js');
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      columns: { workspaceId: true },
    });

    if (project) {
      await broadcastToProject(projectId, project.workspaceId, {
        type: isAlert ? 'chat:alert' : 'chat:message',
        payload,
        timestamp: new Date().toISOString(),
      });
    }

    res.status(201).json({ data: payload });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Send chat message error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Get chat history
// ============================================

router.get('/projects/:projectId/chat', async (req, res) => {
  try {
    const { projectId } = req.params;
    const limit = Math.min(parseInt(req.query.limit as string) || 100, 500);
    const before = req.query.before as string | undefined;

    const conditions = [eq(projectChatMessages.projectId, projectId)];
    if (before) {
      conditions.push(lt(projectChatMessages.createdAt, new Date(before)));
    }

    const messages = await db.select({
      id: projectChatMessages.id,
      projectId: projectChatMessages.projectId,
      userId: projectChatMessages.userId,
      content: projectChatMessages.content,
      isAlert: projectChatMessages.isAlert,
      createdAt: projectChatMessages.createdAt,
      userName: users.name,
      userAvatar: users.avatarUrl,
    })
      .from(projectChatMessages)
      .innerJoin(users, eq(projectChatMessages.userId, users.id))
      .where(and(...conditions))
      .orderBy(desc(projectChatMessages.createdAt))
      .limit(limit);

    // Return in chronological order
    res.json({ data: messages.reverse() });
  } catch (err) {
    console.error('Get chat history error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
