import { Router } from 'express';
import { eq, and, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { activeScene, activeStory, inActiveScene } from '../db/active.js';
import {
  shootDays,
  shootDayScenes,
  scenes,
  stories,
  sceneCharacters,
  sceneLocations,
  characters,
} from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { callLLM } from '../services/llm.js';
import { sendError, fail } from '../lib/http-errors.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);

// ============================================
// Shoot Days CRUD
// ============================================

router.get('/projects/:projectId/shoot-days', async (req, res) => {
  try {
    const rows = await db.query.shootDays.findMany({
      where: eq(shootDays.projectId, req.params.projectId),
      with: {
        shootDayScenes: {
          where: (sds) => inActiveScene(sds.sceneId),
          with: { scene: true },
          orderBy: (sds, { asc }) => [asc(sds.sortOrder)],
        },
      },
      orderBy: (sd, { asc }) => [asc(sd.sortOrder), asc(sd.dayNumber)],
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List shoot days error:', err);
    sendError(res, err);
  }
});

const createShootDaySchema = z.object({
  dayNumber: z.number().int().min(1),
  date: z.string().datetime().optional(),
  unit: z.string().optional(),
  callTime: z.string().optional(),
  wrapTime: z.string().optional(),
  locationId: z.string().uuid().optional(),
  locationAddress: z.string().optional(),
  weather: z.string().optional(),
  notes: z.string().optional(),
  status: z.enum(['planned', 'confirmed', 'completed', 'cancelled']).optional(),
  sortOrder: z.number().int().optional(),
});

declareBody('POST', '/projects/:projectId/shoot-days', createShootDaySchema);
router.post('/projects/:projectId/shoot-days', async (req, res) => {
  try {
    const params = createShootDaySchema.parse(req.body);
    const [row] = await db.insert(shootDays).values({
      projectId: req.params.projectId,
      ...params,
      date: params.date ? new Date(params.date) : undefined,
    }).returning();
    res.json({ data: row });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create shoot day error:', err);
    sendError(res, err);
  }
});

const updateShootDaySchema = z.object({
  dayNumber: z.number().int().min(1).optional(),
  date: z.string().datetime().nullable().optional(),
  unit: z.string().optional(),
  callTime: z.string().nullable().optional(),
  wrapTime: z.string().nullable().optional(),
  locationId: z.string().uuid().nullable().optional(),
  locationAddress: z.string().nullable().optional(),
  weather: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  status: z.enum(['planned', 'confirmed', 'completed', 'cancelled']).optional(),
  sortOrder: z.number().int().optional(),
});

declareBody('PATCH', '/shoot-days/:id', updateShootDaySchema);
router.patch('/shoot-days/:id', async (req, res) => {
  try {
    const params = updateShootDaySchema.parse(req.body);
    const updates: any = { ...params, updatedAt: new Date() };
    if (params.date !== undefined) {
      updates.date = params.date ? new Date(params.date) : null;
    }
    const [updated] = await db.update(shootDays)
      .set(updates)
      .where(eq(shootDays.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Shoot day not found', { what: 'shoot_day' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update shoot day error:', err);
    sendError(res, err);
  }
});

router.delete('/shoot-days/:id', async (req, res) => {
  try {
    const [deleted] = await db.delete(shootDays)
      .where(eq(shootDays.id, req.params.id))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Shoot day not found', { what: 'shoot_day' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete shoot day error:', err);
    sendError(res, err);
  }
});

// ============================================
// Shoot Day Scenes
// ============================================

const assignScenesSchema = z.object({
  sceneIds: z.array(z.string().uuid()).min(1),
});

declareBody('POST', '/shoot-days/:id/scenes', assignScenesSchema);
router.post('/shoot-days/:id/scenes', async (req, res) => {
  try {
    const { sceneIds } = assignScenesSchema.parse(req.body);

    // Get current max sortOrder for this shoot day
    const existing = await db.query.shootDayScenes.findMany({
      where: eq(shootDayScenes.shootDayId, req.params.id),
      columns: { sortOrder: true, sceneId: true },
    });
    const existingSceneIds = new Set(existing.map((e) => e.sceneId));
    let sortOrder = existing.length > 0
      ? Math.max(...existing.map((e) => e.sortOrder)) + 1
      : 0;

    const newIds = sceneIds.filter((id) => !existingSceneIds.has(id));
    if (newIds.length === 0) {
      res.json({ data: [] });
      return;
    }

    const rows = [];
    for (const sceneId of newIds) {
      const [row] = await db.insert(shootDayScenes).values({
        shootDayId: req.params.id,
        sceneId,
        sortOrder: sortOrder++,
      }).returning();
      rows.push(row);
    }

    res.json({ data: rows });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Assign scenes to shoot day error:', err);
    sendError(res, err);
  }
});

router.delete('/shoot-days/:id/scenes/:sceneId', async (req, res) => {
  try {
    const [deleted] = await db.delete(shootDayScenes)
      .where(
        and(
          eq(shootDayScenes.shootDayId, req.params.id),
          eq(shootDayScenes.sceneId, req.params.sceneId),
        ),
      )
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Scene not found on this shoot day', { what: 'scene' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Remove scene from shoot day error:', err);
    sendError(res, err);
  }
});

// ============================================
// AI Auto-Schedule
// ============================================

declareBody('POST', '/shoot-days/:id/auto-schedule', NO_BODY);
router.post('/shoot-days/:id/auto-schedule', async (req, res) => {
  try {
    const shootDay = await db.query.shootDays.findFirst({
      where: eq(shootDays.id, req.params.id),
      with: {
        shootDayScenes: {
          where: (sds) => inActiveScene(sds.sceneId),
          with: { scene: true },
        },
      },
    });
    if (!shootDay) {
      fail(res, 404, 'not_found', 'Shoot day not found', { what: 'shoot_day' });
      return;
    }

    // Gather all project scenes with entity data
    const projectStories = await db.query.stories.findMany({
      where: and(eq(stories.projectId, shootDay.projectId), activeStory),
      columns: { id: true },
    });
    const storyIds = projectStories.map((s) => s.id);
    if (storyIds.length === 0) {
      res.json({ data: { suggestedOrder: [] } });
      return;
    }

    const allScenes = await db.query.scenes.findMany({
      where: and(inArray(scenes.storyId, storyIds), activeScene),
      orderBy: (s, { asc }) => [asc(s.sortOrder)],
    });
    const sceneIds = allScenes.map((s) => s.id);
    if (sceneIds.length === 0) {
      res.json({ data: { suggestedOrder: [] } });
      return;
    }

    const allSceneChars = await db.query.sceneCharacters.findMany({
      where: inArray(sceneCharacters.sceneId, sceneIds),
      with: { character: true },
    });

    const allSceneLocs = await db.query.sceneLocations.findMany({
      where: inArray(sceneLocations.sceneId, sceneIds),
      with: { location: true },
    });

    // Build scene data for the assigned scenes on this day
    const assignedSceneIds = shootDay.shootDayScenes.map((sds) => sds.sceneId);
    const scenesForDay = allScenes.filter((s) => assignedSceneIds.includes(s.id));

    const sceneData = scenesForDay.map((scene) => {
      const chars = allSceneChars
        .filter((sc) => sc.sceneId === scene.id)
        .map((sc) => sc.character.name);
      const locs = allSceneLocs
        .filter((sl) => sl.sceneId === scene.id)
        .map((sl) => sl.location.name);

      return {
        sceneId: scene.id,
        sceneName: scene.name,
        intExt: scene.intExt,
        timeOfDay: scene.timeOfDay,
        estimatedDuration: scene.estimatedDuration,
        characters: chars,
        locations: locs,
      };
    });

    if (sceneData.length === 0) {
      res.json({ data: { suggestedOrder: [] } });
      return;
    }

    const systemPrompt = `You are an experienced 1st Assistant Director optimizing a shoot day schedule.
Given the scenes assigned to this shoot day, propose the optimal shooting order.

Consider:
- Group scenes by location to minimize company moves
- Shoot exteriors first (weather dependency), then interiors
- Group scenes by time of day (all DAY exteriors together, all NIGHT scenes together)
- Consider actor availability — cluster scenes with the same cast
- Start with simpler scenes to build momentum
- Schedule emotionally demanding scenes when actors are fresh
- Account for lighting changes (golden hour, etc.)

Return a JSON object:
{
  "suggestedOrder": [
    {
      "sceneId": "uuid",
      "sceneName": "Scene name",
      "reason": "Brief reason for this position in the order"
    }
  ],
  "notes": "Overall scheduling rationale"
}`;

    const result = await callLLM(
      [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `Shoot Day ${shootDay.dayNumber}${shootDay.callTime ? ` (Call: ${shootDay.callTime})` : ''}${shootDay.weather ? ` (Weather: ${shootDay.weather})` : ''}\n\nScenes to schedule:\n${JSON.stringify(sceneData, null, 2)}`,
        },
      ],
      { temperature: 0.3, maxTokens: 4096, jsonMode: true, scope: { projectId: shootDay.projectId } },
    );

    const cleaned = result.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    let suggestion;
    try {
      suggestion = JSON.parse(cleaned);
    } catch {
      suggestion = { suggestedOrder: [], notes: 'Failed to parse AI response' };
    }

    res.json({ data: suggestion });
  } catch (err) {
    console.error('Auto-schedule error:', err);
    sendError(res, err);
  }
});

// ============================================
// Day Out Of Days (DOOD) Report
// ============================================

router.get('/projects/:projectId/dood', async (req, res) => {
  try {
    const projectId = req.params.projectId;

    // Get all shoot days with their scenes
    const allShootDays = await db.query.shootDays.findMany({
      where: eq(shootDays.projectId, projectId),
      with: {
        shootDayScenes: { where: (sds) => inActiveScene(sds.sceneId) },
      },
      orderBy: (sd, { asc }) => [asc(sd.dayNumber)],
    });

    if (allShootDays.length === 0) {
      res.json({ data: { characters: [] } });
      return;
    }

    // Collect all scene IDs across all shoot days
    const allSceneIds = [
      ...new Set(allShootDays.flatMap((sd) => sd.shootDayScenes.map((sds) => sds.sceneId))),
    ];

    if (allSceneIds.length === 0) {
      res.json({ data: { characters: [] } });
      return;
    }

    // Get scene-character links for those scenes
    const allSceneChars = await db.query.sceneCharacters.findMany({
      where: inArray(sceneCharacters.sceneId, allSceneIds),
      with: { character: true },
    });

    // Build a map: characterId -> Set of sceneIds
    const charSceneMap = new Map<string, Set<string>>();
    const charNameMap = new Map<string, string>();
    for (const sc of allSceneChars) {
      if (!charSceneMap.has(sc.characterId)) {
        charSceneMap.set(sc.characterId, new Set());
      }
      charSceneMap.get(sc.characterId)!.add(sc.sceneId);
      charNameMap.set(sc.characterId, sc.character.name);
    }

    // For each character, determine status on each shoot day
    // W = Work, SW = Start/Work, WF = Work/Finish, H = Hold (on a day between first and last work days but not working)
    const characterResults = [];

    for (const [characterId, sceneSet] of charSceneMap) {
      const days: { shootDayId: string; dayNumber: number; status: 'W' | 'SW' | 'WF' | 'H' }[] = [];

      // Determine which shoot days this character works on
      const workDayIndices: number[] = [];
      for (let i = 0; i < allShootDays.length; i++) {
        const sd = allShootDays[i];
        const sdSceneIds = sd.shootDayScenes.map((sds) => sds.sceneId);
        const works = sdSceneIds.some((sid) => sceneSet.has(sid));
        if (works) {
          workDayIndices.push(i);
        }
      }

      if (workDayIndices.length === 0) continue;

      const firstWork = workDayIndices[0];
      const lastWork = workDayIndices[workDayIndices.length - 1];

      // Fill in days from first to last work day
      for (let i = firstWork; i <= lastWork; i++) {
        const sd = allShootDays[i];
        const isWork = workDayIndices.includes(i);

        let status: 'W' | 'SW' | 'WF' | 'H';
        if (!isWork) {
          status = 'H';
        } else if (i === firstWork && i === lastWork) {
          // Single day: mark as SW+WF, but we pick 'W' for single-day characters
          status = 'W';
        } else if (i === firstWork) {
          status = 'SW';
        } else if (i === lastWork) {
          status = 'WF';
        } else {
          status = 'W';
        }

        days.push({
          shootDayId: sd.id,
          dayNumber: sd.dayNumber,
          status,
        });
      }

      characterResults.push({
        id: characterId,
        name: charNameMap.get(characterId) || 'Unknown',
        days,
      });
    }

    // Sort characters by name
    characterResults.sort((a, b) => a.name.localeCompare(b.name));

    res.json({ data: { characters: characterResults } });
  } catch (err) {
    console.error('DOOD report error:', err);
    sendError(res, err);
  }
});

export default router;
