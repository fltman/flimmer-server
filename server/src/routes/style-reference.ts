import { Router } from 'express';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { styleReferences, generationLog } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError, fail } from '../lib/http-errors.js';
import { declareBody } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);

// List style references for a project
router.get('/projects/:projectId/style-references', async (req, res) => {
  try {
    const refs = await db.query.styleReferences.findMany({
      where: eq(styleReferences.projectId, req.params.projectId),
      orderBy: (sr, { desc }) => [desc(sr.createdAt)],
    });
    res.json({ data: refs });
  } catch (err) {
    console.error('List style references error:', err);
    sendError(res, err);
  }
});

// Update style reference
const updateStyleRefSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  promptFragment: z.string().optional(),
  structured: z.object({
    colorPalette: z.string().optional(),
    lighting: z.string().optional(),
    textures: z.string().optional(),
    composition: z.string().optional(),
    mood: z.string().optional(),
    additionalNotes: z.string().optional(),
  }).optional(),
  isActive: z.boolean().optional(),
});

declareBody('PATCH', '/style-references/:id', updateStyleRefSchema);
router.patch('/style-references/:id', async (req, res) => {
  try {
    const params = updateStyleRefSchema.parse(req.body);

    // If activating this ref, deactivate others in same project
    if (params.isActive) {
      const current = await db.query.styleReferences.findFirst({
        where: eq(styleReferences.id, req.params.id),
        columns: { projectId: true },
      });
      if (current) {
        await db.update(styleReferences)
          .set({ isActive: false, updatedAt: new Date() })
          .where(and(
            eq(styleReferences.projectId, current.projectId),
            eq(styleReferences.isActive, true),
          ));
      }
    }

    const [updated] = await db.update(styleReferences)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(styleReferences.id, req.params.id))
      .returning();

    if (!updated) {
      fail(res, 404, 'not_found', 'Style reference not found', { what: 'style_reference' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update style reference error:', err);
    sendError(res, err);
  }
});

// Delete style reference
router.delete('/style-references/:id', async (req, res) => {
  try {
    // Clear FK references in generation_log first
    await db.update(generationLog)
      .set({ styleReferenceId: null })
      .where(eq(generationLog.styleReferenceId, req.params.id));

    const [deleted] = await db.delete(styleReferences)
      .where(eq(styleReferences.id, req.params.id))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Style reference not found', { what: 'style_reference' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete style reference error:', err);
    sendError(res, err);
  }
});

export default router;
