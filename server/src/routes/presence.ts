import { Router } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { requireAuth } from '../middleware/auth.js';
import {
  setPresence,
  getWorkspacePresence,
  presenceFor,
  projectOfPage,
  type UserPresence,
} from '../services/presence.js';
import { broadcastToWorkspaceEach } from '../services/ws-broadcast.js';
import { declareBody } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

/**
 * The members of each project the list's pages name (not a project in the trash): one query, read
 * at every heartbeat and every GET, never cached, so a member taken out of a project stops seeing
 * where in it the others are at once.
 */
async function presenceMembers(list: UserPresence[]): Promise<Map<string, Set<string>>> {
  const ids = [...new Set(list.map((p) => projectOfPage(p.currentPage)).filter((id): id is string => id !== null))];
  const members = new Map<string, Set<string>>();
  if (ids.length === 0) return members;
  const result: any = await db.execute(sql`select pm.project_id, pm.user_id from project_members pm join projects p on p.id = pm.project_id
    where p.deleted_at is null and pm.project_id::text in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
  for (const row of (Array.isArray(result) ? result : result?.rows ?? []) as { project_id: string; user_id: string }[]) {
    const id = String(row.project_id).toLowerCase();
    if (!members.has(id)) members.set(id, new Set());
    members.get(id)!.add(String(row.user_id));
  }
  return members;
}

// ============================================
// Heartbeat - update presence & get online users
// ============================================

declareBody('POST', '/presence/heartbeat', ['workspaceId', 'currentPage', 'currentPageLabel', 'userName', 'userAvatar']);
router.post('/presence/heartbeat', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const { workspaceId, currentPage, currentPageLabel, userName, userAvatar } =
      req.body as {
        workspaceId: string;
        currentPage: string;
        currentPageLabel?: string;
        userName?: string;
        userAvatar?: string;
      };

    if (!workspaceId || !currentPage) {
      fail(res, 400, 'invalid_request', 'workspaceId and currentPage required');
      return;
    }

    setPresence(userId, {
      workspaceId,
      currentPage,
      currentPageLabel,
      userName,
      userAvatar,
    });

    const presenceList = getWorkspacePresence(workspaceId);
    const members = await presenceMembers(presenceList);

    // To every client of the workspace, each with the list as it may see it.
    broadcastToWorkspaceEach(workspaceId, (viewerId) => ({
      type: 'presence:update',
      payload: { users: presenceFor(presenceList, members, viewerId) },
    }));

    res.json({ data: presenceFor(presenceList, members, userId) });
  } catch (err) {
    console.error('Presence heartbeat error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Get all online users in workspace
// ============================================

router.get('/workspaces/:workspaceId/presence', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const presenceList = getWorkspacePresence(workspaceId);
    res.json({ data: presenceFor(presenceList, await presenceMembers(presenceList), req.user!.userId) });
  } catch (err) {
    console.error('Get presence error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
