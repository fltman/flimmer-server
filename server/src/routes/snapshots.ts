import { Router } from 'express';
import { eq, and, desc } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { projectSnapshots, projects } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { collectProjectSnapshot, restoreProjectSnapshot } from '../services/snapshot-service.js';
import { refreshLiveDocuments } from '../yjs/restore-live.js';
import {
  getAutoSnapshotInterval,
  setAutoSnapshotInterval,
} from '../services/snapshot-scheduler.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Create manual snapshot
// ============================================

const createSnapshotSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
});

declareBody('POST', '/projects/:projectId/snapshots', createSnapshotSchema);
router.post('/projects/:projectId/snapshots', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { name, description } = createSnapshotSchema.parse(req.body);

    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      columns: { id: true },
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }

    const { data, dataSize, tableRowCounts } = await collectProjectSnapshot(projectId);

    const [snapshot] = await db.insert(projectSnapshots).values({
      projectId,
      name,
      description: description || null,
      data,
      dataSize,
      tableRowCounts,
      isAutomatic: false,
      createdById: req.user!.userId,
    }).returning();

    // Return without the data blob
    const { data: _data, ...meta } = snapshot;
    res.status(201).json({ data: meta });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create snapshot error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// List snapshots (without data blob)
// ============================================

router.get('/projects/:projectId/snapshots', async (req, res) => {
  try {
    const { projectId } = req.params;

    const snapshots = await db.select({
      id: projectSnapshots.id,
      projectId: projectSnapshots.projectId,
      name: projectSnapshots.name,
      description: projectSnapshots.description,
      dataSize: projectSnapshots.dataSize,
      tableRowCounts: projectSnapshots.tableRowCounts,
      isAutomatic: projectSnapshots.isAutomatic,
      createdById: projectSnapshots.createdById,
      createdAt: projectSnapshots.createdAt,
    })
      .from(projectSnapshots)
      .where(eq(projectSnapshots.projectId, projectId))
      .orderBy(desc(projectSnapshots.createdAt));

    res.json({ data: snapshots });
  } catch (err) {
    console.error('List snapshots error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Restore from snapshot
// ============================================

declareBody('POST', '/projects/:projectId/snapshots/:snapshotId/restore', NO_BODY);
router.post('/projects/:projectId/snapshots/:snapshotId/restore', async (req, res) => {
  try {
    const { projectId, snapshotId } = req.params;

    const snapshot = await db.query.projectSnapshots.findFirst({
      where: and(
        eq(projectSnapshots.id, snapshotId),
        eq(projectSnapshots.projectId, projectId),
      ),
    });
    if (!snapshot) {
      fail(res, 404, 'not_found', 'Snapshot not found', { what: 'snapshot' });
      return;
    }

    await restoreProjectSnapshot(
      projectId,
      snapshot.data as Record<string, unknown[]>,
      req.user!.userId,
    );
    await refreshLiveDocuments(projectId).catch((err) => console.error('Refresh live docs after restore failed:', err));

    res.json({ data: { restored: true, snapshotName: snapshot.name } });
  } catch (err) {
    console.error('Restore snapshot error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Delete snapshot
// ============================================

router.delete('/projects/:projectId/snapshots/:snapshotId', async (req, res) => {
  try {
    const { projectId, snapshotId } = req.params;

    const snapshot = await db.query.projectSnapshots.findFirst({
      where: and(
        eq(projectSnapshots.id, snapshotId),
        eq(projectSnapshots.projectId, projectId),
      ),
      columns: { id: true },
    });
    if (!snapshot) {
      fail(res, 404, 'not_found', 'Snapshot not found', { what: 'snapshot' });
      return;
    }

    await db.delete(projectSnapshots).where(eq(projectSnapshots.id, snapshotId));
    res.json({ data: { deleted: true } });
  } catch (err) {
    console.error('Delete snapshot error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Auto-snapshot config
// ============================================

router.get('/projects/:projectId/snapshots/config', async (req, res) => {
  try {
    const { projectId } = req.params;
    const intervalMinutes = await getAutoSnapshotInterval(projectId);
    res.json({ data: { intervalMinutes } });
  } catch (err) {
    console.error('Get snapshot config error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const configSchema = z.object({
  intervalMinutes: z.number().int().min(0).refine(
    (v) => [0, 15, 30, 60, 120, 240].includes(v),
    { message: 'Interval must be 0, 15, 30, 60, 120, or 240 minutes' },
  ),
});

declareBody('PUT', '/projects/:projectId/snapshots/config', configSchema);
router.put('/projects/:projectId/snapshots/config', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { intervalMinutes } = configSchema.parse(req.body);

    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      columns: { id: true, workspaceId: true },
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }

    await setAutoSnapshotInterval(projectId, project.workspaceId, intervalMinutes);
    res.json({ data: { intervalMinutes } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Set snapshot config error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
