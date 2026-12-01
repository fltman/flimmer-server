import { Router } from 'express';
import { eq, inArray, and } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { projects, stories, scenes, shots } from '../db/schema.js';
import { activeScene, activeScenesWith, activeShotsWith, activeStory } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';
import { callLLM } from '../services/llm.js';
import { sendError, fail } from '../lib/http-errors.js';
import { sortShots } from '../lib/shot-order.js';
import { declareBody } from '../lib/strict-body.js';
import { withRunId, withToolRun } from '../lib/tool-runs.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const router = Router();
router.use(requireAuth);

// ============================================
// Types
// ============================================

interface Suggestion {
  id: string;
  type: 'missing_shot' | 'transition' | 'coverage_gap' | 'pacing' | 'continuity';
  severity: 'high' | 'medium' | 'low';
  title: string;
  description: string;
  sceneId?: string;
  afterShotId?: string;
  suggestedShotType?: string;
  suggestedCameraMovement?: string;
  suggestedDescription?: string;
}

// ============================================
// POST /projects/:projectId/suggestions/analyze
// ============================================

const analyzeSchema = withRunId(z.object({
  sceneIds: z.array(z.string().uuid()).optional(),
}));

/** How long the model may take here; the app waits longer (200 s), so it never gives up first. */
export const SUGGESTIONS_MODEL_TIMEOUT_MS = 180_000;

// With `clientRunId` (lib/tool-runs.ts) the run is saved before it is answered: a
// client that went away (the app's own time limit, a lost network) sends the same id again and
// gets the saved answer, and the model is not called a second time. The model call is never
// stopped when the client goes: it is paid for already.
declareBody('POST', '/projects/:projectId/suggestions/analyze', analyzeSchema);
router.post('/projects/:projectId/suggestions/analyze', asyncHandler(withToolRun('suggestions-analyze', async (req, res) => {
  try {
    const projectId = String(req.params.projectId);
    const { sceneIds } = analyzeSchema.parse(req.body);

    // Verify project exists
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }

    // Fetch all stories and scenes for this project
    const projectStories = await db.query.stories.findMany({
      where: and(eq(stories.projectId, projectId), activeStory),
      with: {
        scenes: {
          where: activeScenesWith,
          with: {
            shots: { where: activeShotsWith, orderBy: (s, { asc }) => [asc(s.sortOrder)] },
          },
        },
      },
    });

    // Build the scene+shot data, optionally filtered by sceneIds
    const allScenes = projectStories.flatMap((story) =>
      story.scenes.map((scene) => ({
        storyName: story.name,
        sceneId: scene.id,
        sceneName: scene.name,
        sceneDescription: scene.description ?? '',
        shots: sortShots(scene.shots).map((shot) => ({
          shotId: shot.id,
          name: shot.name,
          description: shot.description ?? '',
          dialogue: shot.dialogue ?? '',
          shotType: shot.shotType ?? 'custom',
          cameraMovement: shot.cameraMovement ?? '',
          duration: shot.duration ?? 0,
          sortOrder: shot.sortOrder,
          status: shot.status,
        })),
      }))
    );

    const filteredScenes = sceneIds
      ? allScenes.filter((s) => sceneIds.includes(s.sceneId))
      : allScenes;

    if (filteredScenes.length === 0) {
      res.json({ data: [] });
      return;
    }

    const systemPrompt = `You are an experienced film director and director of photography (DP) analyzing a storyboard for a video production. Your job is to identify gaps, missing shots, pacing issues, transition problems, and continuity concerns.

Analyze the provided storyboard scenes and their shots. Look for:

1. **Missing shots**: Essential coverage that is absent (e.g., no establishing shot for a new location, no close-ups for emotional moments, missing reaction shots, no cutaway for dialogue scenes).
2. **Transition issues**: Abrupt jumps between scenes or shots that lack smooth transitions (e.g., jump cuts, missing bridging shots, no transition between locations).
3. **Coverage gaps**: Insufficient camera angle variety within a scene (e.g., all shots are the same type, missing reverse angles, no wide shot to establish geography).
4. **Pacing issues**: Scenes that feel too rushed or too slow based on shot count and duration (e.g., complex action with too few shots, simple dialogue with too many).
5. **Continuity concerns**: Potential continuity problems based on shot order and types (e.g., eyeline mismatches, screen direction issues, missing match cuts).

Return valid JSON with this exact structure:
{
  "suggestions": [
    {
      "id": "string (unique identifier, use format 'sug-1', 'sug-2', etc.)",
      "type": "missing_shot" | "transition" | "coverage_gap" | "pacing" | "continuity",
      "severity": "high" | "medium" | "low",
      "title": "string (short, actionable title)",
      "description": "string (detailed explanation of the issue and why it matters)",
      "sceneId": "string (the scene ID this suggestion relates to, if applicable)",
      "afterShotId": "string or null (the shot ID after which to insert, if this is a missing shot)",
      "suggestedShotType": "string or null (one of: wide, medium, close_up, extreme_close_up, over_shoulder, pov, aerial)",
      "suggestedCameraMovement": "string or null (e.g., 'slow dolly in', 'static', 'pan left')",
      "suggestedDescription": "string or null (detailed description of the suggested shot or fix)"
    }
  ]
}

Be thorough but practical. Prioritize high-severity issues (things that would confuse the audience or break immersion) over low-severity nice-to-haves. Generate between 3-10 suggestions depending on how many issues you find. If the storyboard is well-constructed, it's okay to return fewer suggestions.`;

    const userPrompt = `Here is the storyboard to analyze:

${JSON.stringify(filteredScenes, null, 2)}

Please analyze the storyboard and provide suggestions for improvement.`;

    const content = await callLLM(
      [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
      { jsonMode: true, scope: { projectId }, timeout: SUGGESTIONS_MODEL_TIMEOUT_MS },
    );

    let parsed: { suggestions?: Suggestion[] };
    try {
      parsed = JSON.parse(content) as { suggestions?: Suggestion[] };
    } catch {
      fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response as JSON');
      return;
    }

    res.json({ data: parsed.suggestions ?? [] });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Suggestions analyze error:', err);
    sendError(res, err);
  }
})));

// ============================================
// POST /projects/:projectId/suggestions/apply
// ============================================

const applySuggestionSchema = z.object({
  suggestion: z.object({
    id: z.string(),
    type: z.enum(['missing_shot', 'transition', 'coverage_gap', 'pacing', 'continuity']),
    severity: z.enum(['high', 'medium', 'low']),
    title: z.string(),
    description: z.string(),
    sceneId: z.string().uuid().optional(),
    afterShotId: z.string().uuid().optional().nullable(),
    suggestedShotType: z.string().optional().nullable(),
    suggestedCameraMovement: z.string().optional().nullable(),
    suggestedDescription: z.string().optional().nullable(),
  }),
});

declareBody('POST', '/projects/:projectId/suggestions/apply', applySuggestionSchema);
router.post('/projects/:projectId/suggestions/apply', async (req, res) => {
  try {
    const { suggestion } = applySuggestionSchema.parse(req.body);

    if (!suggestion.sceneId) {
      fail(res, 400, 'invalid_request', 'Suggestion must have a sceneId to apply');
      return;
    }

    // Verify scene exists
    const scene = await db.query.scenes.findFirst({
      where: and(eq(scenes.id, suggestion.sceneId), activeScene),
      with: { shots: { where: activeShotsWith, orderBy: (s, { asc }) => [asc(s.sortOrder)] } },
    });

    if (!scene) {
      fail(res, 404, 'not_found', 'Scene not found', { what: 'scene' });
      return;
    }

    // Determine sort order: after the specified shot, or at the end
    let sortOrder = scene.shots.length;
    if (suggestion.afterShotId) {
      const afterShot = scene.shots.find((s) => s.id === suggestion.afterShotId);
      if (afterShot) {
        sortOrder = afterShot.sortOrder + 1;
        // Shift subsequent shots
        const shotsToShift = scene.shots.filter((s) => s.sortOrder >= sortOrder);
        for (const s of shotsToShift) {
          await db
            .update(shots)
            .set({ sortOrder: s.sortOrder + 1, updatedAt: new Date() })
            .where(eq(shots.id, s.id));
        }
      }
    }

    // Map suggested shot type to enum value
    const validShotTypes = ['wide', 'medium', 'close_up', 'extreme_close_up', 'over_shoulder', 'pov', 'aerial', 'custom'] as const;
    const shotType = suggestion.suggestedShotType && validShotTypes.includes(suggestion.suggestedShotType as typeof validShotTypes[number])
      ? (suggestion.suggestedShotType as typeof validShotTypes[number])
      : undefined;

    const [newShot] = await db
      .insert(shots)
      .values({
        sceneId: suggestion.sceneId,
        name: suggestion.title,
        description: suggestion.suggestedDescription ?? suggestion.description,
        shotType,
        cameraMovement: suggestion.suggestedCameraMovement ?? undefined,
        sortOrder,
      })
      .returning();

    res.status(201).json({ data: newShot });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Suggestions apply error:', err);
    sendError(res, err);
  }
});

export default router;
