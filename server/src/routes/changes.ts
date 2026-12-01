import { Router } from 'express';
import { eq, and, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { activeScene, activeStory } from '../db/active.js';
import {
  changeEvents,
  characters,
  locations,
  props,
  scenes,
  stories,
  scripts,
  shootDays,
} from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { callLLM } from '../services/llm.js';
import { sendError, fail } from '../lib/http-errors.js';
import { planChangeEvents } from '../lib/issue-dedupe.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);

// ============================================
// List Change Events
// ============================================

router.get('/projects/:projectId/changes', async (req, res) => {
  try {
    const rows = await db.query.changeEvents.findMany({
      where: eq(changeEvents.projectId, req.params.projectId),
      orderBy: (ce, { desc }) => [desc(ce.createdAt)],
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List change events error:', err);
    sendError(res, err);
  }
});

// ============================================
// Propagate Change (AI Analysis)
// ============================================

const propagateSchema = z.object({
  sourceType: z.enum(['script', 'scene', 'character', 'location', 'prop', 'schedule']),
  sourceId: z.string().uuid(),
  description: z.string().min(1),
});

declareBody('POST', '/projects/:projectId/changes/propagate', propagateSchema);
router.post('/projects/:projectId/changes/propagate', async (req, res) => {
  try {
    const { sourceType, sourceId, description } = propagateSchema.parse(req.body);
    const projectId = req.params.projectId;
    const userId = req.user!.userId;

    // Gather context about the changed entity
    let entityContext = '';

    if (sourceType === 'character') {
      const character = await db.query.characters.findFirst({
        where: and(eq(characters.id, sourceId), eq(characters.projectId, projectId)),
      });
      entityContext = character
        ? `Character "${character.name}": ${character.description || 'No description'}`
        : 'Character not found';
    } else if (sourceType === 'location') {
      const location = await db.query.locations.findFirst({
        where: and(eq(locations.id, sourceId), eq(locations.projectId, projectId)),
      });
      entityContext = location
        ? `Location "${location.name}": ${location.description || 'No description'}`
        : 'Location not found';
    } else if (sourceType === 'prop') {
      const prop = await db.query.props.findFirst({
        where: and(eq(props.id, sourceId), eq(props.projectId, projectId)),
      });
      entityContext = prop
        ? `Prop "${prop.name}": ${prop.description || 'No description'}`
        : 'Prop not found';
    } else if (sourceType === 'scene') {
      const scene = await db.query.scenes.findFirst({
        where: and(eq(scenes.id, sourceId), activeScene),
      });
      entityContext = scene
        ? `Scene "${scene.name}": ${scene.description || 'No description'}, INT/EXT: ${scene.intExt || 'N/A'}, Time: ${scene.timeOfDay || 'N/A'}`
        : 'Scene not found';
    } else if (sourceType === 'script') {
      const script = await db.query.scripts.findFirst({
        where: eq(scripts.id, sourceId),
      });
      entityContext = script
        ? `Script "${script.name}"`
        : 'Script not found';
    } else if (sourceType === 'schedule') {
      const shootDay = await db.query.shootDays.findFirst({
        where: and(eq(shootDays.id, sourceId), eq(shootDays.projectId, projectId)),
      });
      entityContext = shootDay
        ? `Shoot Day #${shootDay.dayNumber}, status: ${shootDay.status}, notes: ${shootDay.notes || 'none'}`
        : 'Shoot day not found';
    }

    // Gather project-wide entity names for the LLM
    const [allChars, allLocs, allProps, allStories] = await Promise.all([
      db.query.characters.findMany({ where: eq(characters.projectId, projectId), columns: { id: true, name: true } }),
      db.query.locations.findMany({ where: eq(locations.projectId, projectId), columns: { id: true, name: true } }),
      db.query.props.findMany({ where: eq(props.projectId, projectId), columns: { id: true, name: true } }),
      db.query.stories.findMany({ where: and(eq(stories.projectId, projectId), activeStory), columns: { id: true } }),
    ]);

    const storyIds = allStories.map((s) => s.id);
    const allScenes = storyIds.length > 0
      ? await db.query.scenes.findMany({
          where: and(inArray(scenes.storyId, storyIds), activeScene),
          columns: { id: true, name: true },
        })
      : [];

    const allSchedule = await db.query.shootDays.findMany({
      where: eq(shootDays.projectId, projectId),
      columns: { id: true, dayNumber: true },
    });

    const systemPrompt = `You are a production assistant analyzing how a change to one element of a film/video production affects other elements.

Given a change description and the current project entities, identify downstream impacts.

Return a JSON array of impact objects:
[
  {
    "changeType": "updated",
    "changeSummary": "Brief description of what needs to change and why",
    "affectedEntities": [
      { "type": "character|location|prop|scene|schedule", "id": "uuid", "name": "entity name" }
    ]
  }
]

Rules:
- Only reference entities that actually exist in the project (listed below).
- Each object represents one logical downstream change.
- changeSummary should be actionable (e.g. "Update costume notes for Sarah in Scene 3 to reflect new hair color").
- If no downstream impacts, return an empty array [].

Project entities:
Characters: ${JSON.stringify(allChars)}
Locations: ${JSON.stringify(allLocs)}
Props: ${JSON.stringify(allProps)}
Scenes: ${JSON.stringify(allScenes)}
Shoot Days: ${JSON.stringify(allSchedule)}`;

    const userMessage = `Source entity (${sourceType}): ${entityContext}

Change description: ${description}`;

    const result = await callLLM(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
      { temperature: 0.3, maxTokens: 4096, jsonMode: true, scope: { projectId } },
    );

    const cleaned = result.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    let impacts: unknown;
    try {
      const parsed = JSON.parse(cleaned);
      impacts = Array.isArray(parsed) ? parsed : parsed.impacts || parsed.changes || [];
    } catch {
      impacts = [];
    }

    // Skip impacts already on record for this source (re-running must not duplicate them).
    const existing = await db.query.changeEvents.findMany({
      where: and(eq(changeEvents.projectId, projectId), eq(changeEvents.sourceId, sourceId)),
    });
    const rows = planChangeEvents(impacts, { sourceType, sourceId }, existing);

    // Only the newly inserted events are returned (clients prepend them to their list).
    const savedEvents = rows.length
      ? await db.insert(changeEvents).values(rows.map((r) => ({
          ...r,
          projectId,
          sourceType,
          sourceId,
          propagationStatus: 'pending' as const,
          createdById: userId,
        }))).returning()
      : [];

    res.json({ data: savedEvents });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Change propagation error:', err);
    sendError(res, err);
  }
});

// ============================================
// Apply Change
// ============================================

declareBody('POST', '/changes/:id/apply', NO_BODY);
router.post('/changes/:id/apply', async (req, res) => {
  try {
    const [updated] = await db.update(changeEvents)
      .set({ propagationStatus: 'applied', updatedAt: new Date() })
      .where(eq(changeEvents.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Change event not found', { what: 'change_event' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Apply change error:', err);
    sendError(res, err);
  }
});

// ============================================
// Dismiss Change
// ============================================

declareBody('POST', '/changes/:id/dismiss', NO_BODY);
router.post('/changes/:id/dismiss', async (req, res) => {
  try {
    const [updated] = await db.update(changeEvents)
      .set({ propagationStatus: 'dismissed', updatedAt: new Date() })
      .where(eq(changeEvents.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Change event not found', { what: 'change_event' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Dismiss change error:', err);
    sendError(res, err);
  }
});

export default router;
