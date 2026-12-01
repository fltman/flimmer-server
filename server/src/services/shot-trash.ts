/**
 * Deleting and restoring shots. A delete is soft (`shots.deleted_at`): the shot disappears
 * everywhere (every shots query is scoped, see db/active.ts) and can be restored; nothing is
 * ever purged automatically (`npm run purge:structure` does it on request). Audio linked to the shot becomes free where it is now on the
 * timeline and remembers the shot (`unlinked_from_shot_id`), so a restore links it again.
 * Used by `DELETE /api/shots/:id` and `POST /api/shots/:id/restore`. A shot that went to the trash
 * with its scene or story (`deleted_with`) comes back with it: services/structure-trash.ts.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { audioTracks, scenes, shots } from '../db/schema.js';
import { activeScene, activeShot } from '../db/active.js';
import { shotStarts } from '../lib/audio-lanes.js';
import { broadcastClipsMoved, broadcastShotsChanged, storyTimelines } from './timeline-tracks.js';

type ShotRow = typeof shots.$inferSelect;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Why a restore was refused: what the row sits in is itself in the trash. */
export interface RestoreRefused { refused: { status: 409; body: { error: string; code: 'scene_in_trash' | 'story_in_trash'; sceneId?: string; storyId?: string } } }

/**
 * Frees the audio linked to a shot that is going to the trash: each clip stays where it is now
 * on the timeline (`start` is the shot's start there) and remembers the shot
 * (`unlinked_from_shot_id`). Returns the clips' ids.
 */
export async function unlinkAudioOfShot(tx: Tx, shotId: string, start: number): Promise<string[]> {
  const linked = await tx.select().from(audioTracks).where(eq(audioTracks.linkedShotId, shotId));
  for (const clip of linked) {
    await tx.update(audioTracks).set({
      linkedShotId: null,
      unlinkedFromShotId: shotId,
      timelineOffset: Math.round((start + (clip.clipRelativeOffset ?? 0)) * 1000) / 1000,
    }).where(eq(audioTracks.id, clip.id));
  }
  return linked.map((c) => c.id);
}

/** Links a restored shot's audio to it again (the clips `unlinkAudioOfShot` freed). */
export async function relinkAudioOfShot(tx: Tx, projectId: string, shotId: string, sceneId: string): Promise<string[]> {
  const relinked = await tx.update(audioTracks)
    .set({ linkedShotId: shotId, unlinkedFromShotId: null, sceneId })
    .where(and(eq(audioTracks.unlinkedFromShotId, shotId), eq(audioTracks.projectId, projectId)))
    .returning({ id: audioTracks.id });
  return relinked.map((r) => r.id);
}

/** Soft-deletes an active shot of `projectId`; null when there is none. */
export async function softDeleteShot(projectId: string, shotId: string): Promise<{ shot: ShotRow; unlinked: string[] } | null> {
  const result = await db.transaction(async (tx) => {
    const [shot] = await tx.select().from(shots).where(and(eq(shots.id, shotId), activeShot));
    if (!shot) return null;
    // Where the shot starts on its story's timeline, before it goes.
    const timeline = (await storyTimelines(projectId, tx)).find((t) => t.sceneIds.includes(shot.sceneId));
    if (!timeline) return null; // not a shot of this project
    const unlinked = await unlinkAudioOfShot(tx, shotId, shotStarts(timeline).get(shotId) ?? 0);
    const [deleted] = await tx.update(shots).set({ deletedAt: new Date(), deletedWith: null }).where(eq(shots.id, shotId)).returning();
    return { shot: deleted, unlinked };
  });
  if (result) {
    void broadcastShotsChanged(projectId, [result.shot.sceneId]);
    if (result.unlinked.length > 0) void broadcastClipsMoved(projectId);
  }
  return result;
}

/**
 * Restores a deleted shot and links its audio again; null when there is no deleted shot.
 * Refused (409) while the shot's scene is in the trash: restore the scene (or its story), which
 * brings back the shots that went with it.
 */
export async function restoreShot(projectId: string, shotId: string): Promise<{ shot: ShotRow; relinked: string[] } | RestoreRefused | null> {
  const result = await db.transaction(async (tx) => {
    // shots-scope: restore (reads the deleted shot on purpose)
    const [shot] = await tx.select().from(shots).where(and(eq(shots.id, shotId), isNotNull(shots.deletedAt)));
    if (!shot) return null;
    const [scene] = await tx.select({ id: scenes.id }).from(scenes).where(and(eq(scenes.id, shot.sceneId), activeScene));
    if (!scene) {
      return { refused: { status: 409 as const, body: {
        error: 'The shot\'s scene is in the trash: restore the scene, and the shot comes back with it', code: 'scene_in_trash' as const, sceneId: shot.sceneId,
      } } };
    }
    const [restored] = await tx.update(shots).set({ deletedAt: null, deletedWith: null, updatedAt: new Date() }).where(eq(shots.id, shotId)).returning();
    return { shot: restored, relinked: await relinkAudioOfShot(tx, projectId, shotId, shot.sceneId) };
  });
  if (result && !('refused' in result)) {
    void broadcastShotsChanged(projectId, [result.shot.sceneId]);
    if (result.relinked.length > 0) void broadcastClipsMoved(projectId);
  }
  return result;
}
