import { Router } from 'express';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { moodBoards, styleReferences, assets } from '../db/schema.js';
import { activeAsset } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';
import { analyzeMoodBoardImages, createStyleReferenceFromDescription } from '../services/mood-analyze.js';
import { mediaCaller, StoredMediaGate, uploadsReferenceOf } from '../lib/own-media.js';
import { callLLM, getWorkspaceTextModel } from '../services/llm.js';
import { sendError, fail } from '../lib/http-errors.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);

// ============================================
// Mood Boards CRUD
// ============================================

// List mood boards for a project
router.get('/projects/:projectId/mood-boards', async (req, res) => {
  try {
    const boards = await db.query.moodBoards.findMany({
      where: eq(moodBoards.projectId, req.params.projectId),
      orderBy: (mb, { desc }) => [desc(mb.createdAt)],
    });
    res.json({ data: boards });
  } catch (err) {
    console.error('List mood boards error:', err);
    sendError(res, err);
  }
});

// Create mood board
const createMoodBoardSchema = z.object({
  name: z.string().min(1).max(200),
  imageAssetIds: z.array(z.string().uuid()).max(4).default([]),
});

declareBody('POST', '/projects/:projectId/mood-boards', createMoodBoardSchema);
router.post('/projects/:projectId/mood-boards', async (req, res) => {
  try {
    const params = createMoodBoardSchema.parse(req.body);
    const [board] = await db.insert(moodBoards).values({
      projectId: req.params.projectId,
      name: params.name,
      imageAssetIds: params.imageAssetIds,
      createdById: req.user!.userId,
    }).returning();
    res.json({ data: board });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create mood board error:', err);
    sendError(res, err);
  }
});

// Update mood board
const updateMoodBoardSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  imageAssetIds: z.array(z.string().uuid()).max(4).optional(),
  editedDescription: z.string().optional(),
});

declareBody('PATCH', '/mood-boards/:id', updateMoodBoardSchema);
router.patch('/mood-boards/:id', async (req, res) => {
  try {
    const params = updateMoodBoardSchema.parse(req.body);
    const [updated] = await db.update(moodBoards)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(moodBoards.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Mood board not found', { what: 'mood_board' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update mood board error:', err);
    sendError(res, err);
  }
});

// Delete mood board
router.delete('/mood-boards/:id', async (req, res) => {
  try {
    const [deleted] = await db.delete(moodBoards)
      .where(eq(moodBoards.id, req.params.id))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Mood board not found', { what: 'mood_board' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete mood board error:', err);
    sendError(res, err);
  }
});

// ============================================
// AI Analysis
// ============================================

// Analyze mood board images (AI visual description)
declareBody('POST', '/mood-boards/:id/analyze', NO_BODY);
router.post('/mood-boards/:id/analyze', async (req, res) => {
  try {
    const board = await db.query.moodBoards.findFirst({
      where: eq(moodBoards.id, req.params.id),
    });
    if (!board) {
      fail(res, 404, 'not_found', 'Mood board not found', { what: 'mood_board' });
      return;
    }

    const imageAssetIds = board.imageAssetIds as string[];
    if (!imageAssetIds || imageAssetIds.length === 0) {
      fail(res, 400, 'no_images', 'No images in mood board');
      return;
    }

    // Mark as analyzing
    await db.update(moodBoards)
      .set({ analysisStatus: 'analyzing', updatedAt: new Date() })
      .where(eq(moodBoards.id, req.params.id));

    // Get image URLs from assets
    const assetRows = await Promise.all(
      imageAssetIds.map((id) =>
        db.query.assets.findFirst({ where: and(eq(assets.id, id), activeAsset), columns: { url: true } })
      )
    );
    // Only the user's own files go to the vision model: a stored path is not trusted.
    const stored = assetRows.filter(Boolean).map((a) => a!.url);
    const gate = await StoredMediaGate.of(mediaCaller(req), stored);
    const imageUrls = stored.filter((u) => !uploadsReferenceOf(u) || gate.reaches(u));
    const skippedImages = stored.length - imageUrls.length;

    if (imageUrls.length === 0) {
      await db.update(moodBoards)
        .set({ analysisStatus: 'failed', updatedAt: new Date() })
        .where(eq(moodBoards.id, req.params.id));
      fail(res, 400, 'no_images', 'No valid image URLs found');
      return;
    }

    // Run analysis
    const result = await analyzeMoodBoardImages(imageUrls, board.projectId);

    // Update mood board with results
    const [updated] = await db.update(moodBoards)
      .set({
        visualDescription: result.combinedDescription,
        editedDescription: null,
        analysisStatus: 'analyzed',
        updatedAt: new Date(),
      })
      .where(eq(moodBoards.id, req.params.id))
      .returning();

    res.json({ data: { moodBoard: updated, analysis: result, ...(skippedImages ? { skippedImages } : {}) } });
  } catch (err) {
    // Mark as failed
    await db.update(moodBoards)
      .set({ analysisStatus: 'failed', updatedAt: new Date() })
      .where(eq(moodBoards.id, req.params.id))
      .catch(() => {});
    console.error('Analyze mood board error:', err);
    sendError(res, err);
  }
});

// Create style reference from mood board
declareBody('POST', '/mood-boards/:id/create-style-ref', NO_BODY);
router.post('/mood-boards/:id/create-style-ref', async (req, res) => {
  try {
    const board = await db.query.moodBoards.findFirst({
      where: eq(moodBoards.id, req.params.id),
    });
    if (!board) {
      fail(res, 404, 'not_found', 'Mood board not found', { what: 'mood_board' });
      return;
    }

    const description = board.editedDescription || board.visualDescription;
    if (!description) {
      fail(res, 400, 'no_visual_description', 'No visual description available. Analyze the mood board first.');
      return;
    }

    const [styleRef] = await db.insert(styleReferences).values({
      projectId: board.projectId,
      moodBoardId: board.id,
      name: `Style from ${board.name}`,
      promptFragment: description,
      structured: null,
      isActive: false,
      chainStartedAt: new Date(),
      createdById: req.user!.userId,
    }).returning();

    res.json({ data: styleRef });
  } catch (err) {
    console.error('Create style ref error:', err);
    sendError(res, err);
  }
});

// ============================================
// Generate mood board prompts from screenplay
// ============================================

const scriptMoodSchema = z.object({
  content: z.string().min(1).max(100000),
  boardName: z.string().optional(),
});

declareBody('POST', '/projects/:projectId/mood-boards/generate-from-script', scriptMoodSchema);
router.post('/projects/:projectId/mood-boards/generate-from-script', async (req, res) => {
  try {
    const { content, boardName } = scriptMoodSchema.parse(req.body);

    const messages = [
      {
        role: 'system' as const,
        content: `You generate visual mood board image prompts from screenplays. You always respond with valid JSON.`,
      },
      {
        role: 'user' as const,
        content: `Read this screenplay and create 4 image generation prompts that capture its overall visual tonality, mood, and atmosphere. Each prompt should describe a distinct visual mood image — NOT a scene from the script, but an abstract/atmospheric image that captures the FEELING of the script.

Focus on: color palette, lighting style, textures, emotional atmosphere, visual metaphors, time of day, weather, spatial qualities.

NEVER reference specific characters, actors, or copyrighted properties.`,
      },
      {
        role: 'assistant' as const,
        content: `I'll create 4 atmospheric image prompts capturing the screenplay's visual soul. Send the script and the JSON format.`,
      },
      {
        role: 'user' as const,
        content: `JSON format:
{"prompts":["prompt 1","prompt 2","prompt 3","prompt 4"],"tonality":"one sentence describing the overall visual tonality","colorPalette":"dominant colors"}

Each prompt should be 1-2 sentences, suitable for an AI image generator. Here is the screenplay:

${content.slice(0, 30000)}`,
      },
    ];

    const model = await getWorkspaceTextModel(req.params.projectId, 'script', true);
    const result = await callLLM(messages, { temperature: 0.5, jsonMode: true, model, scope: { projectId: req.params.projectId } });

    let parsed: { prompts: string[]; tonality?: string; colorPalette?: string };
    try {
      let cleaned = result.trim();
      const jsonMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (jsonMatch) cleaned = jsonMatch[1].trim();
      if (!cleaned.startsWith('{')) {
        const braceMatch = cleaned.match(/\{[\s\S]*\}/);
        if (braceMatch) cleaned = braceMatch[0];
      }
      parsed = JSON.parse(cleaned);
    } catch {
      console.error('[MoodBoard] Failed to parse script mood prompts:', result.slice(0, 500));
      fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response');
      return;
    }

    if (!Array.isArray(parsed.prompts) || parsed.prompts.length === 0) {
      fail(res, 500, 'ai_response_unreadable', 'AI did not return image prompts');
      return;
    }

    // Create a mood board for this
    const name = boardName || 'Script Tonality';
    const [board] = await db.insert(moodBoards).values({
      projectId: req.params.projectId,
      name,
      imageAssetIds: [],
      visualDescription: parsed.tonality || null,
      analysisStatus: 'pending',
      createdById: req.user!.userId,
    }).returning();

    res.json({
      data: {
        moodBoard: board,
        prompts: parsed.prompts.slice(0, 4),
        tonality: parsed.tonality || '',
        colorPalette: parsed.colorPalette || '',
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Generate mood from script error:', err);
    sendError(res, err);
  }
});

export default router;
