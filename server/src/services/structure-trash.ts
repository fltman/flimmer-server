/**
 * The trash for stories and scenes. A delete is soft, as for shots (services/shot-trash.ts):
 * `deleted_at` is set, the row disappears everywhere (every query is scoped, see db/active.ts,
 * and the policy does not resolve its id) and `restore` brings it back. Nothing is purged
 * automatically: `npm run purge:structure` does that, on request (services/structure-purge.ts).
 *
 * The cascade a hard delete had is kept by marking, not by removing:
 *
 *   a story goes  -> its scenes not already in the trash, and their shots not already in the
 *                    trash, get `deleted_at` and `deleted_with = <story id>`
 *   a scene goes  -> its shots not already in the trash get `deleted_with = <scene id>`
 *   a restore     -> clears exactly the rows that carry the restored row's id in `deleted_with`
 *
 * So what was deleted on its own before stays in the trash as it was, and can be restored on
 * its own afterwards. Everything else that hangs on a scene or a shot (clips, takes, canvas
 * objects, the scene's characters, locations and props, shoot-day entries, comments, canvas
 * versions, a script's link to the story) is not touched: the rows stay, unreachable while their
 * scene is in the trash, and are there again after the restore.
 *
 * Audio. Clips linked to a shot that goes are freed where they are on the timeline and remember
 * the shot, as when one shot is deleted; the restore links them again. When a scene goes and
 * its story has another scene, the clips that belonged to the scene move to that one, so that
 * they stay on the story's timeline (what deleting a scene always did), and remember the scene
 * (`moved_from_scene_id`); the restore moves them back. When a whole story goes, or its last
 * scene, the clips stay with the scene and are on no timeline until it is restored.
 *
 * Used by `DELETE /api/scenes/:id`, `DELETE /api/stories/:id`, their `restore` routes and
 * `GET /api/projects/:id/trash`. The script chat deletes nothing (routes/script-chat.ts).
 */
import { and, asc, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import { db } from '../db/index.js';
import { audioTracks, scenes, shots, stories } from '../db/schema.js';
import { activeScene, activeShot, activeStory } from '../db/active.js';
import { shotStarts } from '../lib/audio-lanes.js';
import { broadcastClipsMoved, broadcastShotsChanged, storyTimelines } from './timeline-tracks.js';
import { relinkAudioOfShot, unlinkAudioOfShot, type RestoreRefused } from './shot-trash.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SceneRow = typeof scenes.$inferSelect;
type StoryRow = typeof stories.$inferSelect;

export interface SceneTrashResult {
  scene: SceneRow;
  /** The shots that went (or came back) with the scene. */
  shotIds: string[];
  /** Audio clips whose link or scene changed. */
  audioIds: string[];
}

export interface StoryTrashResult {
  story: StoryRow;
  sceneIds: string[];
  shotIds: string[];
  audioIds: string[];
}

/** Frees the audio of the active shots of `sceneIds` (one story's scenes) and marks the shots. */
async function trashShotsOf(tx: Tx, projectId: string, sceneIds: string[], deletedWith: string, at: Date): Promise<{ shotIds: string[]; audioIds: string[] }> {
  if (sceneIds.length === 0) return { shotIds: [], audioIds: [] };
  const rows = await tx.select({ id: shots.id }).from(shots).where(and(inArray(shots.sceneId, sceneIds), activeShot));
  if (rows.length === 0) return { shotIds: [], audioIds: [] };
  // Where each shot starts on its story's timeline, before it goes.
  const timeline = (await storyTimelines(projectId, tx)).find((t) => t.sceneIds.includes(sceneIds[0]));
  const starts = timeline ? shotStarts(timeline) : new Map<string, number>();
  const audioIds: string[] = [];
  for (const shot of rows) audioIds.push(...await unlinkAudioOfShot(tx, shot.id, starts.get(shot.id) ?? 0));
  const shotIds = rows.map((s) => s.id);
  await tx.update(shots).set({ deletedAt: at, deletedWith }).where(inArray(shots.id, shotIds));
  return { shotIds, audioIds };
}

/** Clears the shots that went with `deletedWith` and links their audio again. */
async function restoreShotsOf(tx: Tx, projectId: string, deletedWith: string): Promise<{ shotIds: string[]; audioIds: string[] }> {
  const restored = await tx.update(shots).set({ deletedAt: null, deletedWith: null, updatedAt: new Date() })
    .where(and(eq(shots.deletedWith, deletedWith), isNotNull(shots.deletedAt)))
    .returning({ id: shots.id, sceneId: shots.sceneId });
  const audioIds: string[] = [];
  for (const shot of restored) audioIds.push(...await relinkAudioOfShot(tx, projectId, shot.id, shot.sceneId));
  return { shotIds: restored.map((s) => s.id), audioIds };
}

/** Puts an active scene of `projectId` in the trash with its shots; null when there is none. */
export async function trashScene(projectId: string, sceneId: string): Promise<SceneTrashResult | null> {
  const result = await db.transaction(async (tx) => {
    const [scene] = await tx.select().from(scenes).where(and(eq(scenes.id, sceneId), activeScene));
    if (!scene) return null;
    const [story] = await tx.select({ id: stories.id }).from(stories)
      .where(and(eq(stories.id, scene.storyId), eq(stories.projectId, projectId), activeStory));
    if (!story) return null; // not a scene of this project
    const at = new Date();
    const { shotIds, audioIds } = await trashShotsOf(tx, projectId, [sceneId], sceneId, at);
    // The scene's clips stay on the story's timeline: with another scene of the story.
    const [sibling] = await tx.select({ id: scenes.id }).from(scenes)
      .where(and(eq(scenes.storyId, scene.storyId), ne(scenes.id, sceneId), activeScene))
      .orderBy(asc(scenes.sortOrder), asc(scenes.createdAt), asc(scenes.id)).limit(1);
    if (sibling) {
      const moved = await tx.update(audioTracks).set({ sceneId: sibling.id, movedFromSceneId: sceneId })
        .where(and(eq(audioTracks.sceneId, sceneId), eq(audioTracks.projectId, projectId))).returning({ id: audioTracks.id });
      audioIds.push(...moved.map((m) => m.id));
    }
    const [trashed] = await tx.update(scenes).set({ deletedAt: at, deletedWith: null }).where(eq(scenes.id, sceneId)).returning();
    return { scene: trashed, shotIds, audioIds: [...new Set(audioIds)] };
  });
  if (result) {
    void broadcastShotsChanged(projectId, [sceneId]);
    if (result.audioIds.length > 0) void broadcastClipsMoved(projectId);
  }
  return result;
}

/**
 * Restores a scene from the trash with the shots that went with it; null when there is no such
 * scene in the trash. Refused (409) while its story is in the trash: restore the story.
 */
export async function restoreScene(projectId: string, sceneId: string): Promise<SceneTrashResult | RestoreRefused | null> {
  const result = await db.transaction(async (tx) => {
    // scenes-scope: restore (reads the scene in the trash on purpose)
    const [scene] = await tx.select().from(scenes).where(and(eq(scenes.id, sceneId), isNotNull(scenes.deletedAt)));
    if (!scene) return null;
    // stories-scope: restore (the story may be in the trash too: that is what is checked)
    const [story] = await tx.select({ id: stories.id, deletedAt: stories.deletedAt }).from(stories)
      .where(and(eq(stories.id, scene.storyId), eq(stories.projectId, projectId)));
    if (!story) return null;
    if (story.deletedAt) {
      return { refused: { status: 409 as const, body: {
        error: 'The scene\'s story is in the trash: restore the story first', code: 'story_in_trash' as const, storyId: story.id,
      } } };
    }
    const [restored] = await tx.update(scenes).set({ deletedAt: null, deletedWith: null, updatedAt: new Date() })
      .where(eq(scenes.id, sceneId)).returning();
    const back = await tx.update(audioTracks).set({ sceneId, movedFromSceneId: null })
      .where(and(eq(audioTracks.movedFromSceneId, sceneId), eq(audioTracks.projectId, projectId))).returning({ id: audioTracks.id });
    const { shotIds, audioIds } = await restoreShotsOf(tx, projectId, sceneId);
    return { scene: restored, shotIds, audioIds: [...new Set([...back.map((b) => b.id), ...audioIds])] };
  });
  if (result && !('refused' in result)) {
    void broadcastShotsChanged(projectId, [sceneId]);
    if (result.audioIds.length > 0) void broadcastClipsMoved(projectId);
  }
  return result;
}

/** Puts an active story of `projectId` in the trash with its scenes and their shots; null when there is none. */
export async function trashStory(projectId: string, storyId: string): Promise<StoryTrashResult | null> {
  const result = await db.transaction(async (tx) => {
    const [story] = await tx.select().from(stories).where(and(eq(stories.id, storyId), eq(stories.projectId, projectId), activeStory));
    if (!story) return null;
    const at = new Date();
    const sceneIds = (await tx.select({ id: scenes.id }).from(scenes).where(and(eq(scenes.storyId, storyId), activeScene))).map((s) => s.id);
    const { shotIds, audioIds } = await trashShotsOf(tx, projectId, sceneIds, storyId, at);
    if (sceneIds.length > 0) await tx.update(scenes).set({ deletedAt: at, deletedWith: storyId }).where(inArray(scenes.id, sceneIds));
    const [trashed] = await tx.update(stories).set({ deletedAt: at }).where(eq(stories.id, storyId)).returning();
    return { story: trashed, sceneIds, shotIds, audioIds };
  });
  if (result) {
    if (result.sceneIds.length > 0) void broadcastShotsChanged(projectId, result.sceneIds);
    if (result.audioIds.length > 0) void broadcastClipsMoved(projectId);
  }
  return result;
}

/** Restores a story from the trash with the scenes and shots that went with it; null when there is none. */
export async function restoreStory(projectId: string, storyId: string): Promise<StoryTrashResult | null> {
  const result = await db.transaction(async (tx) => {
    // stories-scope: restore (reads the story in the trash on purpose)
    const [story] = await tx.select({ id: stories.id }).from(stories)
      .where(and(eq(stories.id, storyId), eq(stories.projectId, projectId), isNotNull(stories.deletedAt)));
    if (!story) return null;
    const [restored] = await tx.update(stories).set({ deletedAt: null, updatedAt: new Date() }).where(eq(stories.id, storyId)).returning();
    const back = await tx.update(scenes).set({ deletedAt: null, deletedWith: null, updatedAt: new Date() })
      .where(and(eq(scenes.deletedWith, storyId), isNotNull(scenes.deletedAt))).returning({ id: scenes.id });
    const { shotIds, audioIds } = await restoreShotsOf(tx, projectId, storyId);
    return { story: restored, sceneIds: back.map((s) => s.id), shotIds, audioIds };
  });
  if (result) {
    if (result.sceneIds.length > 0) void broadcastShotsChanged(projectId, result.sceneIds);
    if (result.audioIds.length > 0) void broadcastClipsMoved(projectId);
  }
  return result;
}

export interface ProjectTrash {
  /** Stories in the trash, with how much went with each. */
  stories: { id: string; name: string; deletedAt: string; sceneCount: number; shotCount: number }[];
  /** Scenes deleted on their own (not the ones that went with a story: those come back with it). */
  scenes: { id: string; name: string; storyId: string; storyName: string; storyInTrash: boolean; deletedAt: string; shotCount: number }[];
  /** Shots deleted on their own. */
  shots: { id: string; name: string; sceneId: string; sceneName: string; sceneInTrash: boolean; deletedAt: string }[];
}

/** What a project has in the trash and can restore, newest first. */
export async function projectTrash(projectId: string): Promise<ProjectTrash> {
  // stories-scope: include-deleted (the trash list reads what is in the trash, and names the story of a trashed scene)
  const storyRows = await db.select().from(stories).where(eq(stories.projectId, projectId));
  if (storyRows.length === 0) return { stories: [], scenes: [], shots: [] };
  const storyOf = new Map(storyRows.map((s) => [s.id, s]));
  // scenes-scope: include-deleted (the trash list)
  const sceneRows = await db.select().from(scenes).where(inArray(scenes.storyId, storyRows.map((s) => s.id)));
  const sceneOf = new Map(sceneRows.map((s) => [s.id, s]));
  // shots-scope: include-deleted (the trash list: only deleted shots)
  const shotRows = sceneRows.length === 0 ? [] : await db.select({ id: shots.id, name: shots.name, sceneId: shots.sceneId, deletedAt: shots.deletedAt, deletedWith: shots.deletedWith })
    .from(shots).where(and(inArray(shots.sceneId, sceneRows.map((s) => s.id)), isNotNull(shots.deletedAt)));
  const went = (id: string) => ({
    sceneCount: sceneRows.filter((s) => s.deletedWith === id).length,
    shotCount: shotRows.filter((s) => s.deletedWith === id).length,
  });
  const newest = <T extends { deletedAt: string }>(rows: T[]) => rows.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : 0));
  return {
    stories: newest(storyRows.filter((s) => s.deletedAt).map((s) => ({ id: s.id, name: s.name, deletedAt: s.deletedAt!.toISOString(), ...went(s.id) }))),
    scenes: newest(sceneRows.filter((s) => s.deletedAt && !s.deletedWith).map((s) => ({
      id: s.id, name: s.name, storyId: s.storyId, storyName: storyOf.get(s.storyId)?.name ?? '', storyInTrash: !!storyOf.get(s.storyId)?.deletedAt,
      deletedAt: s.deletedAt!.toISOString(), shotCount: went(s.id).shotCount,
    }))),
    shots: newest(shotRows.filter((s) => !s.deletedWith).map((s) => ({
      id: s.id, name: s.name, sceneId: s.sceneId, sceneName: sceneOf.get(s.sceneId)?.name ?? '', sceneInTrash: !!sceneOf.get(s.sceneId)?.deletedAt,
      deletedAt: s.deletedAt!.toISOString(),
    }))),
  };
}
