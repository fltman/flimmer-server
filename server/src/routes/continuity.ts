import { Router } from 'express';
import { eq, and, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { activeScene, activeStory, inActiveScene } from '../db/active.js';
import {
  sceneCharacters,
  sceneLocations,
  sceneProps,
  continuityIssues,
  characters,
  locations,
  props,
  scenes,
  stories,
  entityStates,
} from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { callLLM, getWorkspaceTextModel } from '../services/llm.js';
import { sendError, fail } from '../lib/http-errors.js';
import { planContinuityIssues } from '../lib/issue-dedupe.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);

// ============================================
// Scene Characters
// ============================================

router.get('/scenes/:sceneId/characters', async (req, res) => {
  try {
    const rows = await db.query.sceneCharacters.findMany({
      where: eq(sceneCharacters.sceneId, req.params.sceneId),
      with: { character: true, entityState: true },
      orderBy: (sc, { asc }) => [asc(sc.sortOrder)],
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List scene characters error:', err);
    sendError(res, err);
  }
});

const linkCharacterSchema = z.object({
  characterId: z.string().uuid(),
  entityStateId: z.string().uuid().nullable().optional(),
  costume: z.string().optional(),
  costumeAssetIds: z.array(z.string()).optional(),
  makeup: z.string().optional(),
  notes: z.string().optional(),
  sortOrder: z.number().optional(),
});

declareBody('POST', '/scenes/:sceneId/characters', linkCharacterSchema);
router.post('/scenes/:sceneId/characters', async (req, res) => {
  try {
    const params = linkCharacterSchema.parse(req.body);
    const [row] = await db.insert(sceneCharacters).values({
      sceneId: req.params.sceneId,
      ...params,
    }).returning();
    const full = await db.query.sceneCharacters.findFirst({
      where: eq(sceneCharacters.id, row.id),
      with: { character: true, entityState: true },
    });
    res.json({ data: full });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Link scene character error:', err);
    sendError(res, err);
  }
});

const updateSceneCharacterSchema = z.object({
  entityStateId: z.string().uuid().nullable().optional(),
  costume: z.string().optional(),
  costumeAssetIds: z.array(z.string()).optional(),
  makeup: z.string().optional(),
  notes: z.string().optional(),
  sortOrder: z.number().optional(),
});

declareBody('PATCH', '/scene-characters/:id', updateSceneCharacterSchema);
router.patch('/scene-characters/:id', async (req, res) => {
  try {
    const params = updateSceneCharacterSchema.parse(req.body);
    const [updated] = await db.update(sceneCharacters)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(sceneCharacters.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Scene character not found', { what: 'scene_character' });
      return;
    }
    const full = await db.query.sceneCharacters.findFirst({
      where: eq(sceneCharacters.id, updated.id),
      with: { character: true, entityState: true },
    });
    res.json({ data: full });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update scene character error:', err);
    sendError(res, err);
  }
});

router.delete('/scene-characters/:id', async (req, res) => {
  try {
    const [deleted] = await db.delete(sceneCharacters)
      .where(eq(sceneCharacters.id, req.params.id))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Scene character not found', { what: 'scene_character' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete scene character error:', err);
    sendError(res, err);
  }
});

// ============================================
// Scene Locations
// ============================================

router.get('/scenes/:sceneId/locations', async (req, res) => {
  try {
    const rows = await db.query.sceneLocations.findMany({
      where: eq(sceneLocations.sceneId, req.params.sceneId),
      with: { location: true, entityState: true },
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List scene locations error:', err);
    sendError(res, err);
  }
});

const linkLocationSchema = z.object({
  locationId: z.string().uuid(),
  entityStateId: z.string().uuid().nullable().optional(),
  setDressing: z.string().optional(),
  notes: z.string().optional(),
});

declareBody('POST', '/scenes/:sceneId/locations', linkLocationSchema);
router.post('/scenes/:sceneId/locations', async (req, res) => {
  try {
    const params = linkLocationSchema.parse(req.body);
    const [row] = await db.insert(sceneLocations).values({
      sceneId: req.params.sceneId,
      ...params,
    }).returning();
    const full = await db.query.sceneLocations.findFirst({
      where: eq(sceneLocations.id, row.id),
      with: { location: true, entityState: true },
    });
    res.json({ data: full });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Link scene location error:', err);
    sendError(res, err);
  }
});

const patchSceneLocationsBody = z.object({
  entityStateId: z.string().uuid().nullable().optional(),
  setDressing: z.string().optional(),
  notes: z.string().optional(),
});
declareBody('PATCH', '/scene-locations/:id', patchSceneLocationsBody);
router.patch('/scene-locations/:id', async (req, res) => {
  try {
    const params = patchSceneLocationsBody.parse(req.body);
    const [updated] = await db.update(sceneLocations)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(sceneLocations.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Scene location not found', { what: 'scene_location' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Update scene location error:', err);
    sendError(res, err);
  }
});

router.delete('/scene-locations/:id', async (req, res) => {
  try {
    const [deleted] = await db.delete(sceneLocations)
      .where(eq(sceneLocations.id, req.params.id))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Scene location not found', { what: 'scene_location' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete scene location error:', err);
    sendError(res, err);
  }
});

// ============================================
// Scene Props
// ============================================

router.get('/scenes/:sceneId/props', async (req, res) => {
  try {
    const rows = await db.query.sceneProps.findMany({
      where: eq(sceneProps.sceneId, req.params.sceneId),
      with: { prop: true, entityState: true },
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List scene props error:', err);
    sendError(res, err);
  }
});

const linkPropSchema = z.object({
  propId: z.string().uuid(),
  entityStateId: z.string().uuid().nullable().optional(),
  quantity: z.number().int().min(1).optional(),
  notes: z.string().optional(),
});

declareBody('POST', '/scenes/:sceneId/props', linkPropSchema);
router.post('/scenes/:sceneId/props', async (req, res) => {
  try {
    const params = linkPropSchema.parse(req.body);
    const [row] = await db.insert(sceneProps).values({
      sceneId: req.params.sceneId,
      ...params,
    }).returning();
    const full = await db.query.sceneProps.findFirst({
      where: eq(sceneProps.id, row.id),
      with: { prop: true, entityState: true },
    });
    res.json({ data: full });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Link scene prop error:', err);
    sendError(res, err);
  }
});

const patchScenePropsBody = z.object({
  entityStateId: z.string().uuid().nullable().optional(),
  quantity: z.number().int().min(1).optional(),
  notes: z.string().optional(),
});
declareBody('PATCH', '/scene-props/:id', patchScenePropsBody);
router.patch('/scene-props/:id', async (req, res) => {
  try {
    const params = patchScenePropsBody.parse(req.body);
    const [updated] = await db.update(sceneProps)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(sceneProps.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Scene prop not found', { what: 'scene_prop' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Update scene prop error:', err);
    sendError(res, err);
  }
});

router.delete('/scene-props/:id', async (req, res) => {
  try {
    const [deleted] = await db.delete(sceneProps)
      .where(eq(sceneProps.id, req.params.id))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Scene prop not found', { what: 'scene_prop' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete scene prop error:', err);
    sendError(res, err);
  }
});

// ============================================
// Continuity Issues
// ============================================

router.get('/projects/:projectId/continuity', async (req, res) => {
  try {
    const rows = await db.query.continuityIssues.findMany({
      where: eq(continuityIssues.projectId, req.params.projectId),
      orderBy: (ci, { desc }) => [desc(ci.createdAt)],
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List continuity issues error:', err);
    sendError(res, err);
  }
});

declareBody('POST', '/projects/:projectId/continuity/check', NO_BODY);
router.post('/projects/:projectId/continuity/check', async (req, res) => {
  try {
    const projectId = req.params.projectId;

    // Gather all scene-entity data for the project
    const projectStories = await db.query.stories.findMany({
      where: and(eq(stories.projectId, projectId), activeStory),
      columns: { id: true },
    });
    const storyIds = projectStories.map((s) => s.id);
    if (storyIds.length === 0) {
      res.json({ data: [] });
      return;
    }

    const allScenes = await db.query.scenes.findMany({
      where: and(inArray(scenes.storyId, storyIds), activeScene),
      orderBy: (s, { asc }) => [asc(s.sortOrder)],
    });
    const sceneIds = allScenes.map((s) => s.id);
    if (sceneIds.length === 0) {
      res.json({ data: [] });
      return;
    }

    const allSceneChars = await db.query.sceneCharacters.findMany({
      where: inArray(sceneCharacters.sceneId, sceneIds),
      with: { character: true, scene: true, entityState: true },
    });

    const allSceneLocs = await db.query.sceneLocations.findMany({
      where: inArray(sceneLocations.sceneId, sceneIds),
      with: { location: true, scene: true, entityState: true },
    });

    const allScenePropsData = await db.query.sceneProps.findMany({
      where: inArray(sceneProps.sceneId, sceneIds),
      with: { prop: true, scene: true, entityState: true },
    });

    // Build summary for AI analysis
    const sceneBreakdown = allScenes.map((scene) => {
      const chars = allSceneChars
        .filter((sc) => sc.sceneId === scene.id)
        .map((sc) => ({
          name: sc.character.name,
          state: sc.entityState?.label || 'default',
          costume: sc.costume || 'unspecified',
          makeup: sc.makeup || 'unspecified',
        }));
      const locs = allSceneLocs
        .filter((sl) => sl.sceneId === scene.id)
        .map((sl) => ({
          name: sl.location.name,
          state: sl.entityState?.label || 'default',
        }));
      const propsInScene = allScenePropsData
        .filter((sp) => sp.sceneId === scene.id)
        .map((sp) => ({
          name: sp.prop.name,
          state: sp.entityState?.label || 'default',
          quantity: sp.quantity,
        }));

      return {
        sceneId: scene.id,
        sceneName: scene.name,
        intExt: scene.intExt,
        timeOfDay: scene.timeOfDay,
        scriptDay: scene.scriptDay,
        characters: chars,
        locations: locs,
        props: propsInScene,
      };
    });

    const systemPrompt = `You are a script supervisor checking for continuity issues across scenes.
Analyze the scene breakdown and identify any continuity problems.

Return a JSON array of issues:
[
  {
    "type": "costume|prop|location|timeline|custom",
    "severity": "error|warning|info",
    "description": "Clear description of the issue",
    "sceneIds": ["scene-id-1", "scene-id-2"],
    "entityType": "character|location|prop",
    "entityName": "Name of the entity"
  }
]

Check for:
- Costume changes between consecutive scenes on the same script day
- Props that appear/disappear inconsistently
- Characters in locations they shouldn't be (if scripts imply they're elsewhere)
- Time-of-day inconsistencies within the same script day
- Entity state inconsistencies — e.g. a prop in 'crashed' state appearing in 'default' state later without explanation, or a character reverting to a previous state without justification
- Any other production continuity concerns

If no issues found, return an empty array [].

IMPORTANT: Return ONLY the JSON array, no markdown fences or extra text.`;

    // Use workspace continuity model, falling back to chat model
    const continuityModel = await getWorkspaceTextModel(projectId, 'continuity', true);
    const chatModel = !continuityModel ? await getWorkspaceTextModel(projectId, 'chat', true) : undefined;

    const result = await callLLM(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Scene breakdown:\n${JSON.stringify(sceneBreakdown, null, 2)}` },
      ],
      { temperature: 0.3, maxTokens: 4096, model: continuityModel || chatModel || undefined, scope: { projectId } },
    );

    const cleaned = result.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    let issues: unknown;
    try {
      const parsed = JSON.parse(cleaned);
      issues = Array.isArray(parsed) ? parsed : parsed.issues || [];
    } catch {
      issues = [];
    }

    // Resolve entity names to ids, drop foreign scene ids and anything already on record.
    const [allChars, allLocs, allProps, existing] = await Promise.all([
      db.query.characters.findMany({ where: eq(characters.projectId, projectId), columns: { id: true, name: true } }),
      db.query.locations.findMany({ where: eq(locations.projectId, projectId), columns: { id: true, name: true } }),
      db.query.props.findMany({ where: eq(props.projectId, projectId), columns: { id: true, name: true } }),
      db.query.continuityIssues.findMany({ where: eq(continuityIssues.projectId, projectId) }),
    ]);
    const byName = (rows: { id: string; name: string }[]) => new Map(rows.map((r) => [r.name.toLowerCase(), r.id]));
    const rows = planContinuityIssues(issues, {
      existing: existing.map((e) => ({ ...e, sceneIds: e.sceneIds ?? [] })),
      entityIds: { character: byName(allChars), location: byName(allLocs), prop: byName(allProps) },
      projectSceneIds: new Set(sceneIds),
    });

    // Only the newly found issues are returned (clients prepend them to their list).
    const savedIssues = rows.length
      ? await db.insert(continuityIssues).values(rows.map((r) => ({ ...r, projectId }))).returning()
      : [];

    res.json({ data: savedIssues });
  } catch (err) {
    console.error('Continuity check error:', err);
    sendError(res, err);
  }
});

const patchContinuityIssuesBody = z.object({
  status: z.enum(['open', 'resolved', 'dismissed']).optional(),
});
declareBody('PATCH', '/continuity-issues/:id', patchContinuityIssuesBody);
router.patch('/continuity-issues/:id', async (req, res) => {
  try {
    const params = patchContinuityIssuesBody.parse(req.body);

    const updates: any = { ...params, updatedAt: new Date() };
    if (params.status === 'resolved') {
      updates.resolvedById = req.user!.userId;
      updates.resolvedAt = new Date();
    }

    const [updated] = await db.update(continuityIssues)
      .set(updates)
      .where(eq(continuityIssues.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Continuity issue not found', { what: 'continuity_issue' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Update continuity issue error:', err);
    sendError(res, err);
  }
});

// ============================================
// Character Appearances (cross-scene view)
// ============================================

router.get('/characters/:id/appearances', async (req, res) => {
  try {
    const rows = await db.query.sceneCharacters.findMany({
      where: and(eq(sceneCharacters.characterId, req.params.id), inActiveScene(sceneCharacters.sceneId)),
      with: { scene: true, entityState: true },
      orderBy: (sc, { asc }) => [asc(sc.sortOrder)],
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('Character appearances error:', err);
    sendError(res, err);
  }
});

// ============================================
// Scene entity counts (bulk for storyboard)
// ============================================

router.get('/projects/:projectId/scene-entity-counts', async (req, res) => {
  try {
    const projectId = req.params.projectId;
    const projectStories = await db.query.stories.findMany({
      where: and(eq(stories.projectId, projectId), activeStory),
      columns: { id: true },
    });
    const storyIds = projectStories.map((s) => s.id);
    if (storyIds.length === 0) {
      res.json({ data: {} });
      return;
    }

    const allScenes = await db.query.scenes.findMany({
      where: and(inArray(scenes.storyId, storyIds), activeScene),
      columns: { id: true },
    });
    const sceneIds = allScenes.map((s) => s.id);
    if (sceneIds.length === 0) {
      res.json({ data: {} });
      return;
    }

    const allSC = await db.query.sceneCharacters.findMany({
      where: inArray(sceneCharacters.sceneId, sceneIds),
      columns: { sceneId: true },
    });
    const allSL = await db.query.sceneLocations.findMany({
      where: inArray(sceneLocations.sceneId, sceneIds),
      columns: { sceneId: true },
    });
    const allSP = await db.query.sceneProps.findMany({
      where: inArray(sceneProps.sceneId, sceneIds),
      columns: { sceneId: true },
    });

    const counts: Record<string, { characters: number; locations: number; props: number }> = {};
    for (const sid of sceneIds) {
      counts[sid] = {
        characters: allSC.filter((r) => r.sceneId === sid).length,
        locations: allSL.filter((r) => r.sceneId === sid).length,
        props: allSP.filter((r) => r.sceneId === sid).length,
      };
    }

    res.json({ data: counts });
  } catch (err) {
    console.error('Scene entity counts error:', err);
    sendError(res, err);
  }
});

export default router;
