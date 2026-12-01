import { Router } from 'express';
import { z } from 'zod';
import { eq, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import { referencePins, shots } from '../db/schema.js';
import { activeShot } from '../db/active.js';
import { projectIdOf } from '../services/access.js';
import { requireAuth } from '../middleware/auth.js';
import { declareBody } from '../lib/strict-body.js';

import { fail, HttpError, sendError } from '../lib/http-errors.js';
import { mediaCaller, requireOwnReference } from '../lib/own-media.js';
// ============================================
// Types
// ============================================

export interface ReferencePin {
  id: string;
  shotId: string;
  sceneId: string;
  projectId: string;
  type: 'image' | 'url' | 'note';
  url?: string;
  thumbnailUrl?: string;
  title: string;
  description?: string;
  tags: string[];
  color?: string;
  position: { column: number; order: number };
  createdAt: string;
  createdBy?: string;
}

/** Map a DB row to the API shape (nullable -> optional). */
function toPin(row: typeof referencePins.$inferSelect): ReferencePin {
  return {
    id: row.id,
    shotId: row.shotId,
    sceneId: row.sceneId,
    projectId: row.projectId,
    type: row.type as ReferencePin['type'],
    url: row.url ?? undefined,
    thumbnailUrl: row.thumbnailUrl ?? undefined,
    title: row.title,
    description: row.description ?? undefined,
    tags: row.tags ?? [],
    color: row.color ?? undefined,
    position: row.position,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    createdBy: row.createdBy ?? undefined,
  };
}

async function getPinsForShot(shotId: string): Promise<ReferencePin[]> {
  const rows = await db.select().from(referencePins).where(eq(referencePins.shotId, shotId));
  return rows.map(toPin).sort((a, b) => a.position.order - b.position.order);
}

async function getPinsForScene(sceneId: string): Promise<ReferencePin[]> {
  const rows = await db.select().from(referencePins).where(eq(referencePins.sceneId, sceneId));
  return rows.map(toPin).sort((a, b) => a.position.order - b.position.order);
}

// ============================================
// Validation schemas
// ============================================

const createPinSchema = z.object({
  sceneId: z.string().optional(), // ignored: derived from the shot
  projectId: z.string().optional(), // ignored: derived from the shot
  type: z.enum(['image', 'url', 'note']),
  url: z.string().url().optional(),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  tags: z.array(z.string()).optional().default([]),
  color: z.string().optional(),
});

const updatePinSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  // `null` clears the description / mood colour; a missing field leaves it.
  description: z.string().max(2000).nullable().optional(),
  tags: z.array(z.string()).optional(),
  color: z.string().max(32).nullable().optional(),
  url: z.string().url().optional(),
  position: z.object({ column: z.number(), order: z.number() }).optional(),
});

const reorderSchema = z.object({
  pinIds: z.array(z.string()),
});

// ============================================
// Router
// ============================================

const router = Router();
router.use(requireAuth);

// Get all reference pins for a shot
router.get('/shots/:shotId/references', async (req, res) => {
  try {
    const { shotId } = req.params;
    const pins = await getPinsForShot(shotId);
    res.json({ data: pins });
  } catch (err) {
    console.error('Get references error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Add a reference pin to a shot
declareBody('POST', '/shots/:shotId/references', createPinSchema);
router.post('/shots/:shotId/references', async (req, res) => {
  try {
    const { shotId } = req.params;
    const data = createPinSchema.parse(req.body);
    await requireOwnReference(data.url, 'url', mediaCaller(req));
    const userId = req.user!.userId;

    const existingPins = await getPinsForShot(shotId);
    const maxOrder = existingPins.length > 0
      ? Math.max(...existingPins.map((p) => p.position.order))
      : -1;

    // For URL/image type, use the URL itself as thumbnail (client handles display)
    let thumbnailUrl: string | undefined;
    if ((data.type === 'url' || data.type === 'image') && data.url) {
      thumbnailUrl = data.url;
    }

    // Scene and project come from the shot, never from the body (they decide who sees the pin).
    const shot = await db.query.shots.findFirst({ where: and(eq(shots.id, shotId), activeShot), columns: { sceneId: true } });
    const projectId = await projectIdOf('shot', shotId);
    if (!shot || !projectId) {
      fail(res, 404, 'not_found', 'Shot not found', { what: 'shot' });
      return;
    }

    const [row] = await db.insert(referencePins).values({
      shotId,
      sceneId: shot.sceneId,
      projectId,
      type: data.type,
      url: data.url ?? null,
      thumbnailUrl: thumbnailUrl ?? null,
      title: data.title,
      description: data.description ?? null,
      tags: data.tags,
      color: data.color ?? null,
      position: { column: 0, order: maxOrder + 1 },
      createdBy: userId,
    }).returning();

    res.status(201).json({ data: toPin(row) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Create reference error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Update a reference pin
declareBody('PUT', '/shots/:shotId/references/:refId', updatePinSchema);
router.put('/shots/:shotId/references/:refId', async (req, res) => {
  try {
    const { shotId, refId } = req.params;
    const data = updatePinSchema.parse(req.body);
    await requireOwnReference(data.url, 'url', mediaCaller(req));

    const existing = await db.query.referencePins.findFirst({ where: eq(referencePins.id, refId) });
    if (!existing || existing.shotId !== shotId) {
      fail(res, 404, 'not_found', 'Reference pin not found', { what: 'reference_pin' });
      return;
    }

    const updates: Partial<typeof referencePins.$inferInsert> = {};
    if (data.title !== undefined) updates.title = data.title;
    if (data.description !== undefined) updates.description = data.description;
    if (data.tags !== undefined) updates.tags = data.tags;
    if (data.color !== undefined) updates.color = data.color;
    if (data.url !== undefined) { updates.url = data.url; updates.thumbnailUrl = data.url; }
    if (data.position !== undefined) updates.position = data.position;

    const [row] = await db.update(referencePins)
      .set(updates)
      .where(eq(referencePins.id, refId))
      .returning();

    res.json({ data: toPin(row) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Update reference error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Delete a reference pin
router.delete('/shots/:shotId/references/:refId', async (req, res) => {
  try {
    const { shotId, refId } = req.params;

    const existing = await db.query.referencePins.findFirst({ where: eq(referencePins.id, refId) });
    if (!existing || existing.shotId !== shotId) {
      fail(res, 404, 'not_found', 'Reference pin not found', { what: 'reference_pin' });
      return;
    }

    await db.delete(referencePins).where(eq(referencePins.id, refId));

    res.json({ message: 'Reference pin deleted' });
  } catch (err) {
    console.error('Delete reference error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Reorder pins for a shot
declareBody('POST', '/shots/:shotId/references/reorder', reorderSchema);
router.post('/shots/:shotId/references/reorder', async (req, res) => {
  try {
    const { shotId } = req.params;
    const { pinIds } = reorderSchema.parse(req.body);

    for (let index = 0; index < pinIds.length; index++) {
      const pinId = pinIds[index];
      const existing = await db.query.referencePins.findFirst({ where: eq(referencePins.id, pinId) });
      if (existing && existing.shotId === shotId) {
        await db.update(referencePins)
          .set({ position: { ...existing.position, order: index } })
          .where(eq(referencePins.id, pinId));
      }
    }

    const pins = await getPinsForShot(shotId);
    res.json({ data: pins });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    console.error('Reorder references error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Get all references for a scene (all shots)
router.get('/scenes/:sceneId/references', async (req, res) => {
  try {
    const { sceneId } = req.params;
    const pins = await getPinsForScene(sceneId);
    res.json({ data: pins });
  } catch (err) {
    console.error('Get scene references error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
