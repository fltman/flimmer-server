import { Router } from 'express';
import { promptOfLiveProject } from '../services/project-trash.js';
import { z } from 'zod';
import { eq, and, ilike, gte, desc, sql } from 'drizzle-orm';
import { requireAuth } from '../middleware/auth.js';
import { db } from '../db/index.js';
import { promptHistory } from '../db/schema.js';
import { containsPattern } from '../lib/sql-like.js';

import { clientMessage } from '../lib/client-errors.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';
import { failUnexpected, fail, HttpError, sendError } from '../lib/http-errors.js';
import { mediaCaller, requireOwnReference } from '../lib/own-media.js';
import { projectScopeOf, inVisibleProject } from '../services/project-visibility.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Built-in prompt templates
// ============================================

interface PromptTemplate {
  id: string;
  name: string;
  template: string;
  category: string;
}

const PROMPT_TEMPLATES: PromptTemplate[] = [
  { id: 'cinematic-wide', name: 'Cinematic wide shot', template: 'Cinematic wide shot of [subject], dramatic lighting, film grain, anamorphic lens flare', category: 'cinematography' },
  { id: 'character-portrait', name: 'Character portrait', template: 'Professional portrait of [character], studio lighting, shallow depth of field, 85mm lens', category: 'portrait' },
  { id: 'product-hero', name: 'Product hero', template: 'Product photography of [product], clean white background, professional studio lighting, 4K', category: 'product' },
  { id: 'environment-concept', name: 'Environment concept', template: 'Concept art of [environment], matte painting style, volumetric lighting, highly detailed', category: 'concept' },
  { id: 'action-scene', name: 'Action scene', template: 'Dynamic action scene of [subject], motion blur, intense lighting, cinematic composition', category: 'action' },
  { id: 'mood-board', name: 'Mood board', template: 'Abstract mood board composition, [mood/color] tones, artistic, editorial style', category: 'abstract' },
];

// ============================================
// Validation schemas
// ============================================

const saveSchema = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  prompt: z.string().min(1),
  negativePrompt: z.string().optional(),
  model: z.string(),
  provider: z.string(),
  dimensions: z.object({ width: z.number(), height: z.number() }),
  resultUrl: z.string().optional(),
  resultThumbnail: z.string().optional(),
  tags: z.array(z.string()).default([]),
});

const rateSchema = z.object({
  rating: z.number().int().min(1).max(5),
});

// ============================================
// Routes
// ============================================

// List prompt history for a workspace
router.get('/workspaces/:workspaceId/prompt-history', async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string;
    const { q, model, favorited, rating, page = '1', limit = '20', sort = 'recent' } = req.query;

    // The prompts of a project in the trash are left out (services/project-trash.ts), and an
    // editor or viewer of the workspace sees only the projects they are a member of
    // (services/project-visibility.ts).
    const scope = await projectScopeOf(workspaceId, req.user!.userId);
    const conditions = [eq(promptHistory.workspaceId, workspaceId), promptOfLiveProject, inVisibleProject(promptHistory.projectId, scope, promptHistory.userId)];

    if (q && typeof q === 'string') {
      conditions.push(ilike(promptHistory.prompt, containsPattern(q)));
    }
    if (model && typeof model === 'string') {
      conditions.push(eq(promptHistory.model, model));
    }
    if (favorited === 'true') {
      conditions.push(eq(promptHistory.favorited, true));
    }
    if (rating && typeof rating === 'string') {
      const minRating = parseInt(rating, 10);
      if (!isNaN(minRating)) {
        conditions.push(gte(promptHistory.rating, minRating));
      }
    }

    const where = and(...conditions);

    const orderBy = sort === 'popular'
      ? desc(promptHistory.usageCount)
      : sort === 'rated'
        ? desc(promptHistory.rating)
        : desc(promptHistory.createdAt);

    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit as string, 10) || 20));

    const [entries, countResult] = await Promise.all([
      db.select().from(promptHistory).where(where).orderBy(orderBy).limit(limitNum).offset((pageNum - 1) * limitNum),
      db.select({ count: sql<number>`count(*)` }).from(promptHistory).where(where),
    ]);

    const total = Number(countResult[0]?.count ?? 0);

    res.json({
      data: entries.map((e) => ({
        ...e,
        dimensions: e.dimensions as { width: number; height: number },
        tags: (e.tags || []) as string[],
        createdAt: e.createdAt.toISOString(),
      })),
      pagination: { page: pageNum, total, totalPages: Math.ceil(total / limitNum), limit: limitNum },
    });
  } catch (err) {
    console.error('Get prompt history error:', err);
    failUnexpected(res, err);
  }
});

// Save a prompt entry
declareBody('POST', '/prompt-history', saveSchema);
router.post('/prompt-history', async (req, res) => {
  try {
    const body = saveSchema.parse(req.body);
    const caller = mediaCaller(req);
    await requireOwnReference(body.resultUrl, 'resultUrl', caller);
    await requireOwnReference(body.resultThumbnail, 'resultThumbnail', caller);
    const userId = req.user!.userId;

    // Check for existing same prompt+model combo
    const existing = await db.query.promptHistory.findFirst({
      where: and(
        eq(promptHistory.workspaceId, body.workspaceId),
        eq(promptHistory.prompt, body.prompt),
        eq(promptHistory.model, body.model),
      ),
    });

    if (existing) {
      const [updated] = await db.update(promptHistory)
        .set({
          usageCount: existing.usageCount + 1,
          ...(body.resultUrl ? { resultUrl: body.resultUrl } : {}),
          ...(body.resultThumbnail ? { resultThumbnail: body.resultThumbnail } : {}),
        })
        .where(eq(promptHistory.id, existing.id))
        .returning();
      res.json({ data: { ...updated, createdAt: updated.createdAt.toISOString() } });
      return;
    }

    const [entry] = await db.insert(promptHistory).values({
      workspaceId: body.workspaceId,
      projectId: body.projectId,
      userId,
      prompt: body.prompt,
      negativePrompt: body.negativePrompt,
      model: body.model,
      provider: body.provider,
      dimensions: body.dimensions,
      resultUrl: body.resultUrl,
      resultThumbnail: body.resultThumbnail,
      tags: body.tags,
    }).returning();

    res.status(201).json({ data: { ...entry, createdAt: entry.createdAt.toISOString() } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Save prompt error:', err);
    failUnexpected(res, err);
  }
});

// Toggle favorite
declareBody('POST', '/prompt-history/:id/favorite', NO_BODY);
router.post('/prompt-history/:id/favorite', async (req, res) => {
  try {
    const entry = await db.query.promptHistory.findFirst({
      where: and(eq(promptHistory.id, String(req.params.id)), eq(promptHistory.userId, req.user!.userId)),
    });
    if (!entry) { fail(res, 404, 'not_found', 'Not found'); return; }

    const [updated] = await db.update(promptHistory)
      .set({ favorited: !entry.favorited })
      .where(eq(promptHistory.id, entry.id))
      .returning();
    res.json({ data: { ...updated, createdAt: updated.createdAt.toISOString() } });
  } catch (err) {
    failUnexpected(res, err);
  }
});

// Rate a prompt result
declareBody('POST', '/prompt-history/:id/rate', rateSchema);
router.post('/prompt-history/:id/rate', async (req, res) => {
  try {
    const { rating } = rateSchema.parse(req.body);
    const [updated] = await db.update(promptHistory)
      .set({ rating })
      .where(and(eq(promptHistory.id, String(req.params.id)), eq(promptHistory.userId, req.user!.userId)))
      .returning();
    if (!updated) { fail(res, 404, 'not_found', 'Not found'); return; }
    res.json({ data: { ...updated, createdAt: updated.createdAt.toISOString() } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    failUnexpected(res, err);
  }
});

// Reuse a prompt
declareBody('POST', '/prompt-history/:id/reuse', NO_BODY);
router.post('/prompt-history/:id/reuse', async (req, res) => {
  try {
    const entry = await db.query.promptHistory.findFirst({
      where: and(eq(promptHistory.id, String(req.params.id)), eq(promptHistory.userId, req.user!.userId)),
    });
    if (!entry) { fail(res, 404, 'not_found', 'Not found'); return; }

    const [updated] = await db.update(promptHistory)
      .set({ usageCount: entry.usageCount + 1 })
      .where(eq(promptHistory.id, entry.id))
      .returning();
    res.json({ data: { ...updated, createdAt: updated.createdAt.toISOString() } });
  } catch (err) {
    failUnexpected(res, err);
  }
});

// Delete a single prompt
router.delete('/prompt-history/:id', async (req, res) => {
  try {
    const [deleted] = await db.delete(promptHistory)
      .where(and(eq(promptHistory.id, String(req.params.id)), eq(promptHistory.userId, req.user!.userId)))
      .returning();
    if (!deleted) { fail(res, 404, 'not_found', 'Not found'); return; }
    res.json({ data: { success: true } });
  } catch (err) {
    failUnexpected(res, err);
  }
});

// Delete all unfavorited prompts in a workspace
router.delete('/workspaces/:workspaceId/prompt-history/unfavorited', async (req, res) => {
  try {
    const result = await db.delete(promptHistory)
      .where(and(
        eq(promptHistory.workspaceId, req.params.workspaceId as string),
        eq(promptHistory.userId, req.user!.userId),
        eq(promptHistory.favorited, false),
      ));
    res.json({ data: { success: true } });
  } catch (err) {
    failUnexpected(res, err);
  }
});

// Get prompt templates
router.get('/workspaces/:workspaceId/prompt-templates', (_req, res) => {
  res.json({ data: PROMPT_TEMPLATES });
});

export default router;
