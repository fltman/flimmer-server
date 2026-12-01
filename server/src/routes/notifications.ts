import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import {
  getUserNotifications,
  getUnreadCount,
  markAsRead,
  markAllRead,
  deleteNotification,
} from '../services/notifications.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Get notifications for current user in workspace
// ============================================

router.get('/workspaces/:workspaceId/notifications', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const { workspaceId } = req.params;
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const unreadOnly = req.query.unreadOnly === 'true';

    let notifications = await getUserNotifications(userId, workspaceId);

    if (unreadOnly) {
      notifications = notifications.filter((n) => !n.read);
    }

    const total = notifications.length;
    const start = (page - 1) * limit;
    const paginated = notifications.slice(start, start + limit);
    const unreadCount = await getUnreadCount(userId, workspaceId);

    res.json({
      data: paginated,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      unreadCount,
    });
  } catch (err) {
    console.error('Get notifications error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Mark notification as read
// ============================================

declareBody('POST', '/notifications/:id/read', NO_BODY);
router.post('/notifications/:id/read', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const notification = await markAsRead(userId, req.params.id);

    if (!notification) {
      fail(res, 404, 'not_found', 'Notification not found', { what: 'notification' });
      return;
    }

    res.json({ data: notification });
  } catch (err) {
    console.error('Mark notification read error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Mark all as read
// ============================================

declareBody('POST', '/notifications/read-all', ['workspaceId']);
router.post('/notifications/read-all', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const workspaceId = req.body.workspaceId as string;

    if (!workspaceId) {
      fail(res, 400, 'invalid_request', 'workspaceId required in body');
      return;
    }

    const count = await markAllRead(userId, workspaceId);
    res.json({ data: { marked: count } });
  } catch (err) {
    console.error('Mark all read error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Delete notification
// ============================================

router.delete('/notifications/:id', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const deleted = await deleteNotification(userId, req.params.id);

    if (!deleted) {
      fail(res, 404, 'not_found', 'Notification not found', { what: 'notification' });
      return;
    }

    res.json({ message: 'Notification deleted' });
  } catch (err) {
    console.error('Delete notification error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
