import { exportPreflight, missingMediaField } from '../services/export-preflight.js';
import { Router } from 'express';
import { eq, and, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { animatics, radioPlays, scenes, shots } from '../db/schema.js';
import { activeScene, activeShot } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';
import { orderShotsByScene } from '../lib/radio-play.js';

import { clientMessage } from '../lib/client-errors.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';
import { failUnexpected, fail, HttpError, sendError } from '../lib/http-errors.js';
import { mediaCaller, requireOwnReference } from '../lib/own-media.js';
/** True if the radio play exists and belongs to `projectId`. */
async function radioPlayInProject(radioPlayId: string, projectId: string): Promise<boolean> {
  const rp = await db.query.radioPlays.findFirst({ where: eq(radioPlays.id, radioPlayId), columns: { projectId: true } });
  return rp?.projectId === projectId;
}

const router = Router();
router.use(requireAuth);

// ============================================
// Animatics CRUD
// ============================================

// List animatics for a project
router.get('/projects/:projectId/animatics', async (req, res) => {
  try {
    const rows = await db.query.animatics.findMany({
      where: eq(animatics.projectId, req.params.projectId),
      orderBy: (a, { desc }) => [desc(a.createdAt)],
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List animatics error:', err);
    failUnexpected(res, err);
  }
});

// Create animatic from scenes
const createAnimaticSchema = z.object({
  name: z.string().min(1).max(200),
  sceneIds: z.array(z.string().uuid()).min(1),
  radioPlayId: z.string().uuid().optional(),
});

declareBody('POST', '/projects/:projectId/animatic', createAnimaticSchema);
router.post('/projects/:projectId/animatic', async (req, res) => {
  try {
    const params = createAnimaticSchema.parse(req.body);

    // Gather shots from the selected scenes in scene order
    const sceneRows = await db.query.scenes.findMany({
      where: and(inArray(scenes.id, params.sceneIds), activeScene),
      orderBy: (s, { asc }) => [asc(s.sortOrder)],
    });

    const sceneIds = sceneRows.map((s) => s.id);
    if (sceneIds.length === 0) {
      fail(res, 400, 'no_scenes', 'No valid scenes found');
      return;
    }

    if (params.radioPlayId && !(await radioPlayInProject(params.radioPlayId, req.params.projectId))) {
      fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
      return;
    }

    const allShots = await db.query.shots.findMany({
      where: and(inArray(shots.sceneId, sceneIds), activeShot),
    });

    // Maintain scene order, then shot order within each scene
    const timeline: { shotId: string; thumbnailUrl?: string; duration: number; transition?: string }[] =
      orderShotsByScene(sceneRows, allShots, params.sceneIds).map((shot) => ({
        shotId: shot.id,
        thumbnailUrl: shot.thumbnailUrl ?? undefined,
        duration: shot.duration ?? 3, // Default 3 seconds per shot
      }));

    const [animatic] = await db.insert(animatics).values({
      projectId: req.params.projectId,
      name: params.name,
      sceneIds: params.sceneIds,
      status: 'draft',
      timeline,
      radioPlayId: params.radioPlayId ?? null,
      createdById: req.user!.userId,
    }).returning();

    // Shots whose file the server no longer has (services/export-preflight.ts), beside the animatic.
    const missingMedia = missingMediaField(await exportPreflight(req.params.projectId, { sceneIds }));
    res.json({ data: animatic, ...(missingMedia ? { missingMedia } : {}) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create animatic error:', err);
    failUnexpected(res, err);
  }
});

// Get single animatic
router.get('/animatics/:id', async (req, res) => {
  try {
    const animatic = await db.query.animatics.findFirst({
      where: eq(animatics.id, req.params.id),
    });
    if (!animatic) {
      fail(res, 404, 'not_found', 'Animatic not found', { what: 'animatic' });
      return;
    }
    res.json({ data: animatic });
  } catch (err) {
    console.error('Get animatic error:', err);
    failUnexpected(res, err);
  }
});

// Update animatic
const updateAnimaticSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  timeline: z.array(z.object({
    shotId: z.string().uuid(),
    thumbnailUrl: z.string().optional(),
    duration: z.number().positive(),
    transition: z.string().optional(),
  })).optional(),
  fps: z.number().int().min(1).max(120).optional(),
  /** Link a radio play of the same project, or `null` to unlink. */
  radioPlayId: z.string().uuid().nullable().optional(),
});

declareBody('PATCH', '/animatics/:id', updateAnimaticSchema);
router.patch('/animatics/:id', async (req, res) => {
  try {
    const params = updateAnimaticSchema.parse(req.body);
    const caller = mediaCaller(req);
    for (const [i, entry] of (params.timeline ?? []).entries()) await requireOwnReference(entry.thumbnailUrl, `timeline[${i}].thumbnailUrl`, caller);
    if (params.radioPlayId) {
      const animatic = await db.query.animatics.findFirst({ where: eq(animatics.id, req.params.id), columns: { projectId: true } });
      if (!animatic) {
        fail(res, 404, 'not_found', 'Animatic not found', { what: 'animatic' });
        return;
      }
      if (!(await radioPlayInProject(params.radioPlayId, animatic.projectId))) {
        fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
        return;
      }
    }
    const [updated] = await db.update(animatics)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(animatics.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Animatic not found', { what: 'animatic' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Update animatic error:', err);
    failUnexpected(res, err);
  }
});

// Delete animatic
router.delete('/animatics/:id', async (req, res) => {
  try {
    const [deleted] = await db.delete(animatics)
      .where(eq(animatics.id, req.params.id))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Animatic not found', { what: 'animatic' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete animatic error:', err);
    failUnexpected(res, err);
  }
});

// Generate animatic video
declareBody('POST', '/animatics/:id/generate', NO_BODY);
router.post('/animatics/:id/generate', async (req, res) => {
  try {
    const animatic = await db.query.animatics.findFirst({
      where: eq(animatics.id, req.params.id),
    });
    if (!animatic) {
      fail(res, 404, 'not_found', 'Animatic not found', { what: 'animatic' });
      return;
    }

    const timeline = animatic.timeline as { shotId: string; duration: number }[];
    if (!timeline || timeline.length === 0) {
      fail(res, 400, 'nothing_to_render', 'No timeline entries to render');
      return;
    }

    // The animatic timeline (per-shot thumbnails + durations, optionally a linked
    // radio-play audio track) already contains everything needed for previsualization
    // playback, which the client renders as a synchronized slideshow. Marking it
    // "completed" enables that player. Server-side ffmpeg encoding to a downloadable
    // video file is handled separately by the export pipeline.
    const [updated] = await db.update(animatics)
      .set({ status: 'completed', updatedAt: new Date() })
      .where(eq(animatics.id, req.params.id))
      .returning();

    res.json({ data: updated });
  } catch (err) {
    console.error('Generate animatic error:', err);
    failUnexpected(res, err);
  }
});

export default router;
