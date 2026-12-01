import { Router } from 'express';
import { z } from 'zod';
import { eq, and } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { activeScene, activeStory } from '../../db/active.js';
import { scenes, stories, characters, locations } from '../../db/schema.js';
import { asyncHandler, param } from '../../middleware/asyncHandler.js';
import { declareBody } from '../../lib/strict-body.js';

const router = Router();

// Sync scene headings -> project scenes
const syncScenesSchema = z.object({
  sceneHeadings: z.array(z.object({
    index: z.number(),
    text: z.string(),
    intExt: z.string().nullable(),
    location: z.string().nullable(),
    timeOfDay: z.string().nullable(),
  })),
  storyId: z.string().uuid().optional(),
  dryRun: z.boolean().default(false),
});

declareBody('POST', '/projects/:projectId/screenplay/sync-scenes', syncScenesSchema);
router.post('/projects/:projectId/screenplay/sync-scenes', asyncHandler(async (req, res) => {
  const { sceneHeadings, storyId: requestedStoryId, dryRun } = syncScenesSchema.parse(req.body);

  let story = requestedStoryId
    ? await db.query.stories.findFirst({ where: and(eq(stories.id, requestedStoryId), activeStory) })
    : await db.query.stories.findFirst({ where: and(eq(stories.projectId, param(req.params.projectId)), activeStory) });

  if (!story) {
    if (dryRun) {
      res.json({ data: { preview: true, toCreate: sceneHeadings.map(h => h.text), toUpdate: [], toUnlink: [], toReorder: [] } });
      return;
    }
    const [newStory] = await db.insert(stories).values({
      projectId: param(req.params.projectId),
      name: 'Main Story',
      sortOrder: 0,
    }).returning();
    story = newStory;
  }

  const existingScenes = await db.query.scenes.findMany({
    where: and(eq(scenes.storyId, story.id), activeScene),
    orderBy: (s, { asc }) => [asc(s.sortOrder)],
  });

  const toCreate: string[] = [];
  const toUpdate: string[] = [];
  const matchedIds = new Set<string>();

  for (const heading of sceneHeadings) {
    const existing = existingScenes.find(
      (s) => s.name.toUpperCase() === heading.text.toUpperCase()
    );
    if (existing) {
      toUpdate.push(existing.name);
      matchedIds.add(existing.id);
    } else {
      toCreate.push(heading.text);
    }
  }

  const toUnlink = existingScenes
    .filter((s) => s.scriptSceneIndex !== null && !matchedIds.has(s.id))
    .map((s) => s.name);

  const toReorder = existingScenes
    .filter((s) => s.scriptSceneIndex === null && !matchedIds.has(s.id))
    .map((s) => s.name);

  if (dryRun) {
    res.json({ data: { preview: true, toCreate, toUpdate, toUnlink, toReorder } });
    return;
  }

  let created = 0;
  let updated = 0;

  for (const heading of sceneHeadings) {
    const existing = existingScenes.find(
      (s) => s.name.toUpperCase() === heading.text.toUpperCase()
    );

    if (existing) {
      await db.update(scenes).set({
        intExt: heading.intExt,
        timeOfDay: heading.timeOfDay,
        sortOrder: heading.index,
        scriptSceneIndex: heading.index,
        updatedAt: new Date(),
      }).where(eq(scenes.id, existing.id));
      updated++;
    } else {
      await db.insert(scenes).values({
        storyId: story.id,
        name: heading.text,
        description: heading.location || '',
        intExt: heading.intExt,
        timeOfDay: heading.timeOfDay,
        sortOrder: heading.index,
        scriptSceneIndex: heading.index,
      });
      created++;
    }
  }

  const unmatchedScenes = existingScenes.filter((s) => !matchedIds.has(s.id));
  for (let i = 0; i < unmatchedScenes.length; i++) {
    const wasScreenplayScene = unmatchedScenes[i].scriptSceneIndex !== null;
    await db.update(scenes).set({
      sortOrder: sceneHeadings.length + i,
      scriptSceneIndex: wasScreenplayScene ? null : unmatchedScenes[i].scriptSceneIndex,
      updatedAt: new Date(),
    }).where(eq(scenes.id, unmatchedScenes[i].id));
  }

  const unlinked = toUnlink.length;
  res.json({ data: { created, updated, unlinked } });
}));

// Autocomplete: character and location names
router.get('/projects/:projectId/screenplay/autocomplete', asyncHandler(async (req, res) => {
  const projectId = param(req.params.projectId);

  const charRows = await db.query.characters.findMany({
    where: eq(characters.projectId, projectId),
    columns: { name: true },
  });

  const locRows = await db.query.locations.findMany({
    where: eq(locations.projectId, projectId),
    columns: { name: true },
  });

  res.json({
    data: {
      characters: charRows.map((c) => c.name),
      locations: locRows.map((l) => l.name),
    },
  });
}));

export default router;
