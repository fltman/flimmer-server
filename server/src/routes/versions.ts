import { Router } from 'express';
import { z } from 'zod';
import { and, eq, desc, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { canvasVersions } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { storedOwnAddresses } from '../lib/own-address.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

import { fail, HttpError, sendError } from '../lib/http-errors.js';
import { mediaCaller, requireOwnReference } from '../lib/own-media.js';
import { requireOwnCanvasMedia } from '../lib/canvas-media.js';
const router = Router();
router.use(requireAuth);

/** The project a scene is in (its story's), or null. */
async function projectOfScene(sceneId: string): Promise<string | null> {
  // stories-scope: include-deleted   scenes-scope: include-deleted (whose project a scene is in, for the owner check of what is saved)
  const result: any = await db.execute(sql`select st.project_id::text as project_id from scenes sc join stories st on st.id = sc.story_id where sc.id::text = ${sceneId}`);
  const rows: any[] = Array.isArray(result) ? result : result?.rows ?? [];
  return rows[0]?.project_id ? String(rows[0].project_id) : null;
}

// ============================================
// Validation schemas
// ============================================

const createVersionSchema = z.object({
  name: z.string().max(200).optional(),
  nodes: z.array(z.object({
    id: z.string(),
    type: z.string(),
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
    rotation: z.number(),
    zIndex: z.number(),
    locked: z.boolean(),
    groupId: z.string().optional(),
    data: z.record(z.unknown()),
  })),
  thumbnail: z.string().optional(),
});

// ============================================
// POST /scenes/:sceneId/versions — Create a snapshot
// ============================================

declareBody('POST', '/scenes/:sceneId/versions', createVersionSchema);
router.post('/scenes/:sceneId/versions', async (req, res) => {
  try {
    const { sceneId } = req.params;
    const data = createVersionSchema.parse(req.body);
    const userId = req.user!.userId;
    // The saved canvas names only the caller's files (lib/canvas-media.ts), its picture too.
    const caller = mediaCaller(req);
    await requireOwnCanvasMedia(data.nodes, caller, await projectOfScene(sceneId));
    if (data.thumbnail && !data.thumbnail.startsWith('data:')) await requireOwnReference(data.thumbnail, 'thumbnail', caller);

    const [{ count }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(canvasVersions)
      .where(eq(canvasVersions.sceneId, sceneId));
    const name = data.name?.trim() || `Version ${Number(count) + 1}`;

    const [version] = await db.insert(canvasVersions).values({
      sceneId,
      name,
      // Stored as the canvas route stores a node: own absolute addresses as paths
      // (lib/own-address.ts, `storedOwnAddresses`). An inline (data:) thumbnail is left alone.
      nodes: storedOwnAddresses(data.nodes),
      thumbnail: data.thumbnail == null ? null : data.thumbnail.startsWith('data:') ? data.thumbnail : storedOwnAddresses(data.thumbnail),
      nodeCount: data.nodes.length,
      createdBy: userId,
    }).returning();

    res.status(201).json({
      data: {
        id: version.id,
        name: version.name,
        createdAt: version.createdAt,
        nodeCount: version.nodeCount,
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Create version error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /scenes/:sceneId/versions — List all versions (metadata only)
// ============================================

router.get('/scenes/:sceneId/versions', async (req, res) => {
  try {
    const { sceneId } = req.params;
    const rows = await db.select({
      id: canvasVersions.id,
      name: canvasVersions.name,
      createdAt: canvasVersions.createdAt,
      nodeCount: canvasVersions.nodeCount,
      thumbnail: canvasVersions.thumbnail,
    })
      .from(canvasVersions)
      .where(eq(canvasVersions.sceneId, sceneId))
      .orderBy(desc(canvasVersions.createdAt));

    res.json({ data: rows });
  } catch (err) {
    console.error('List versions error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /scenes/:sceneId/versions/:versionId — Get full version
// ============================================

router.get('/scenes/:sceneId/versions/:versionId', async (req, res) => {
  try {
    const { sceneId, versionId } = req.params;
    const version = await db.query.canvasVersions.findFirst({ where: eq(canvasVersions.id, versionId) });

    if (!version || version.sceneId !== sceneId) {
      fail(res, 404, 'not_found', 'Version not found', { what: 'version' });
      return;
    }

    res.json({ data: version });
  } catch (err) {
    console.error('Get version error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// DELETE /scenes/:sceneId/versions/:versionId — Delete a version
// ============================================

router.delete('/scenes/:sceneId/versions/:versionId', async (req, res) => {
  try {
    const { sceneId, versionId } = req.params;

    const deleted = await db.delete(canvasVersions)
      .where(and(eq(canvasVersions.id, versionId), eq(canvasVersions.sceneId, sceneId)))
      .returning({ id: canvasVersions.id });

    if (deleted.length === 0) {
      fail(res, 404, 'not_found', 'Version not found', { what: 'version' });
      return;
    }

    res.json({ message: 'Version deleted' });
  } catch (err) {
    console.error('Delete version error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /scenes/:sceneId/versions/:versionId/restore — Restore a version
// ============================================

declareBody('POST', '/scenes/:sceneId/versions/:versionId/restore', NO_BODY);
router.post('/scenes/:sceneId/versions/:versionId/restore', async (req, res) => {
  try {
    const { sceneId, versionId } = req.params;
    const version = await db.query.canvasVersions.findFirst({ where: eq(canvasVersions.id, versionId) });

    if (!version || version.sceneId !== sceneId) {
      fail(res, 404, 'not_found', 'Version not found', { what: 'version' });
      return;
    }

    res.json({ data: { nodes: version.nodes } });
  } catch (err) {
    console.error('Restore version error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
