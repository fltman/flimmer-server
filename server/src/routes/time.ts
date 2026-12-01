import { Router } from 'express';
import { z } from 'zod';
import { and, eq, sql, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { timeEntries, users } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { declareBody } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

function param(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

/** Current server-local date as YYYY-MM-DD. */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ============================================
// POST /projects/:projectId/time/heartbeat
// Accumulate active seconds for the calling user on the current day.
// ============================================
const heartbeatSchema = z.object({
  // Active seconds since the previous heartbeat. Clamped server-side so a
  // misbehaving or backgrounded client can't inflate the total.
  seconds: z.number().min(0).max(300),
});

declareBody('POST', '/projects/:projectId/time/heartbeat', heartbeatSchema);
router.post('/projects/:projectId/time/heartbeat', async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const { seconds } = heartbeatSchema.parse(req.body);
    const userId = req.user!.userId;
    const day = today();
    const delta = Math.round(seconds);

    if (delta <= 0) {
      res.json({ data: { ok: true } });
      return;
    }

    const existing = await db.query.timeEntries.findFirst({
      where: and(
        eq(timeEntries.projectId, projectId),
        eq(timeEntries.userId, userId),
        eq(timeEntries.day, day),
      ),
    });

    if (existing) {
      await db.update(timeEntries)
        .set({ seconds: existing.seconds + delta, updatedAt: new Date() })
        .where(eq(timeEntries.id, existing.id));
    } else {
      await db.insert(timeEntries).values({ projectId, userId, day, seconds: delta });
    }

    res.json({ data: { ok: true } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Time heartbeat error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /projects/:projectId/time
// Per-user active-time totals (all-time + today) for the project.
// ============================================
router.get('/projects/:projectId/time', async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const day = today();

    const rows = await db
      .select({
        userId: timeEntries.userId,
        userName: users.name,
        userAvatar: users.avatarUrl,
        totalSeconds: sql<number>`coalesce(sum(${timeEntries.seconds}), 0)::int`,
        todaySeconds: sql<number>`coalesce(sum(case when ${timeEntries.day} = ${day} then ${timeEntries.seconds} else 0 end), 0)::int`,
      })
      .from(timeEntries)
      .leftJoin(users, eq(timeEntries.userId, users.id))
      .where(eq(timeEntries.projectId, projectId))
      .groupBy(timeEntries.userId, users.name, users.avatarUrl)
      .orderBy(desc(sql`coalesce(sum(${timeEntries.seconds}), 0)`));

    res.json({ data: rows });
  } catch (err) {
    console.error('Time totals error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
