/**
 * Shot moves (within or across scenes), scene reorders and shot length changes, with the audio
 * linked to the shots.
 *
 * Linked clips follow their shot, so a move changes where they play. Everything a move does
 * happens in ONE transaction under the project's track lock: the shots are renumbered, the
 * shot's other fields are saved, and linked clips that would now overlap another clip in
 * their track go to the first track where they fit (or a new one, see `planLinkedAudio`).
 * Any failure rolls all of it back.
 *
 * - A clip linked to a moving shot in a locked track refuses the move (423 `track_locked`,
 *   with the tracks and clips); nothing changes. A shot length change is refused the same way
 *   when it would shift a linked clip in a locked track (the clips of the shots after it).
 * - `restore` is for undo: instead of choosing tracks, the listed clips go back to the listed
 *   tracks and the listed tracks (made by the move being undone) are removed if empty, so an
 *   undo puts tracks and positions back exactly.
 */
import { compareShots } from '../lib/shot-order.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { audioTracks, scenes, shots, stories, timelineTracks } from '../db/schema.js';
import { activeScene, activeShot, activeStory } from '../db/active.js';
import { planLinkedAudio } from '../lib/audio-lanes.js';
import { currentTrackName } from '../lib/track-names.js';
import {
  ensureAudioTracks, laneClips, listTracks, lockProjectTracks, renumberTracks, storyTimelines, TRACK_LOCKED,
  type TimelineTrackRow,
} from './timeline-tracks.js';

import type { ErrorBody } from '../lib/http-errors.js';
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A refusal that rolls the transaction back and becomes the response. */
export class MoveRefused extends Error {
  constructor(public status: number, public body: ErrorBody) { super(body.error); }
}

/** Undo of an earlier move: where its re-tracked clips go back to, and the tracks it made. */
export interface TrackRestore {
  /** clip id → track id */
  clipTracks?: Record<string, string>;
  /** Removed if they are empty after the move (a track with clips is kept). */
  removeTracks?: string[];
}

export interface LinkedAudioResult {
  retracked: { clipId: string; fromTrackId: string; toTrackId: string }[];
  createdTracks: TimelineTrackRow[];
  removedTracks: string[];
}

/** Test hook: runs inside the transaction just before it commits (a throw rolls it back). */
export const moveHooks: { beforeCommit?: () => Promise<void> } = {};

/** A scene's shots in timeline order: the one shot order (`lib/shot-order.ts`). */
const byTimelineOrder = compareShots;

/**
 * Runs `change` (which moves shots and returns the moving shot ids) between two snapshots of
 * the project's timelines, then fixes the linked audio. Call inside a transaction.
 */
async function withLinkedAudio<T>(tx: Tx, projectId: string, restore: TrackRestore | undefined,
  change: () => Promise<{ value: T; moving: string[] }>,
  options: { refuseShiftedLocked?: boolean; lockedMessage?: string } = {}): Promise<{ value: T; linkedAudio: LinkedAudioResult }> {
  await ensureAudioTracks(projectId, tx);
  await lockProjectTracks(tx, projectId);
  const before = await storyTimelines(projectId, tx);
  const { value, moving } = await change();
  const after = await storyTimelines(projectId, tx);
  const clips = await laneClips(projectId, tx);
  const tracks = await listTracks(projectId, tx);
  const plan = planLinkedAudio({
    before, after, clips, movingShotIds: moving,
    tracks: tracks.map((t) => ({ id: t.id, position: t.position, locked: t.locked, name: t.name })),
    refuseShiftedLocked: options.refuseShiftedLocked,
    name: currentTrackName(),
  });
  if (plan.locked.length > 0) {
    throw new MoveRefused(423, {
      ...TRACK_LOCKED,
      message: options.lockedMessage ?? 'Audio linked to the shot is in a locked track: unlock it to move the shot',
      trackIds: [...new Set(plan.locked.map((l) => l.trackId))],
      clipIds: plan.locked.map((l) => l.clipId),
    });
  }
  const result: LinkedAudioResult = { retracked: [], createdTracks: [], removedTracks: [] };
  const trackOf = new Map(clips.map((c) => [c.id, c.trackId ?? null]));
  const byId = new Map(tracks.map((t) => [t.id, t]));

  if (restore) {
    for (const [clipId, trackId] of Object.entries(restore.clipTracks ?? {})) {
      if (!trackOf.has(clipId)) throw new MoveRefused(400, { error: `restore: no clip ${clipId} in this project`, code: 'invalid_request' });
      const target = byId.get(trackId);
      if (!target) throw new MoveRefused(400, { error: `restore: no track ${trackId} in this project`, code: 'invalid_request' });
      const from = trackOf.get(clipId) ?? null;
      if (from === trackId) continue;
      if (target.locked || (from && byId.get(from)?.locked)) throw new MoveRefused(423, { ...TRACK_LOCKED, trackIds: [target.locked ? trackId : from] });
      await tx.update(audioTracks).set({ trackId }).where(eq(audioTracks.id, clipId));
      trackOf.set(clipId, trackId);
      result.retracked.push({ clipId, fromTrackId: from ?? '', toTrackId: trackId });
    }
    for (const trackId of restore.removeTracks ?? []) {
      if (!byId.has(trackId)) continue; // already gone
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(audioTracks).where(eq(audioTracks.trackId, trackId));
      if (n > 0) continue;
      await tx.delete(timelineTracks).where(eq(timelineTracks.id, trackId));
      result.removedTracks.push(trackId);
    }
    if (result.removedTracks.length > 0) await renumberTracks(projectId, (await listTracks(projectId, tx)).map((t) => t.id), tx);
  } else {
    const base = tracks.reduce((m, t) => Math.max(m, t.position + 1), 0);
    const created = plan.create.length === 0 ? [] : await tx.insert(timelineTracks)
      .values(plan.create.map((name, i) => ({ projectId, name, position: base + i, kind: 'audio' })))
      .returning();
    created.sort((a, b) => a.position - b.position);
    result.createdTracks = created;
    for (const m of plan.moves) {
      const toTrackId = 'existing' in m.track ? m.track.existing : created[m.track.created].id;
      await tx.update(audioTracks).set({ trackId: toTrackId }).where(eq(audioTracks.id, m.clipId));
      result.retracked.push({ clipId: m.clipId, fromTrackId: m.from, toTrackId });
    }
  }
  return { value, linkedAudio: result };
}

/** Runs `work` in one transaction; a `MoveRefused` comes back as `{ refused }`. */
async function inTransaction<T>(work: (tx: Tx) => Promise<T>): Promise<T | { refused: MoveRefused }> {
  try {
    return await db.transaction(async (tx) => {
      const value = await work(tx);
      await moveHooks.beforeCommit?.();
      return value;
    });
  } catch (err) {
    if (err instanceof MoveRefused) return { refused: err };
    throw err;
  }
}

export interface ShotMoveResult {
  shot: typeof shots.$inferSelect;
  from: string;
  to: string;
  linkedAudio: LinkedAudioResult;
}

/**
 * Moves a shot to `position` in `sceneId` (default: its own scene; position default: last),
 * renumbering both scenes' shots 0…n-1, and saves `fields` (the shot's other changes) in the
 * same transaction. The target scene may be empty. Audio linked to the shot follows it.
 */
export async function moveShot(projectId: string, shotId: string, move: { sceneId?: string; position?: number },
  fields: Partial<typeof shots.$inferInsert>, restore?: TrackRestore): Promise<ShotMoveResult | { refused: MoveRefused }> {
  return inTransaction(async (tx) => {
    const { value, linkedAudio } = await withLinkedAudio(tx, projectId, restore, async () => {
      const [shot] = await tx.select().from(shots).where(and(eq(shots.id, shotId), activeShot));
      if (!shot) throw new MoveRefused(404, { error: 'Shot not found', code: 'not_found', what: 'shot' });
      const to = move.sceneId ?? shot.sceneId;
      const [target] = await tx.select({ id: scenes.id }).from(scenes).where(and(eq(scenes.id, to), activeScene));
      if (!target) throw new MoveRefused(404, { error: 'Scene not found', code: 'not_found', what: 'scene' });
      const siblings = async (id: string) => (await tx.select({ id: shots.id, sortOrder: shots.sortOrder, name: shots.name })
        .from(shots).where(and(eq(shots.sceneId, id), activeShot))).sort(byTimelineOrder).map((s) => s.id).filter((s) => s !== shotId);
      const renumber = async (ids: string[]) => {
        for (let i = 0; i < ids.length; i++) await tx.update(shots).set({ sortOrder: i }).where(eq(shots.id, ids[i]));
      };
      const targetIds = await siblings(to);
      targetIds.splice(move.position === undefined ? targetIds.length : Math.min(move.position, targetIds.length), 0, shotId);
      if (to !== shot.sceneId) {
        await renumber(await siblings(shot.sceneId));
        await tx.update(shots).set({ sceneId: to }).where(eq(shots.id, shotId));
        // Linked audio stays with its shot (and so in the story that shows it).
        await tx.update(audioTracks).set({ sceneId: to }).where(eq(audioTracks.linkedShotId, shotId));
      }
      await renumber(targetIds);
      const [saved] = await tx.update(shots).set({ ...fields, updatedAt: new Date() })
        .where(and(eq(shots.id, shotId), activeShot)).returning();
      return { value: { shot: saved, from: shot.sceneId, to }, moving: [shotId] };
    });
    return { ...value, linkedAudio };
  });
}

export interface SceneOrderResult {
  storyId: string;
  sceneIds: string[];
  linkedAudio: LinkedAudioResult;
}

/**
 * Puts a story's scenes in `sceneIds` order (exactly the story's scenes, checked by the
 * caller). The shots of every scene whose place changed are the moving shots.
 */
export async function reorderScenes(projectId: string, storyId: string, sceneIds: string[], restore?: TrackRestore):
  Promise<SceneOrderResult | { refused: MoveRefused }> {
  return inTransaction(async (tx) => {
    const { linkedAudio } = await withLinkedAudio(tx, projectId, restore, async () => {
      const [story] = await tx.select({ id: stories.id }).from(stories).where(and(eq(stories.id, storyId), activeStory));
      if (!story) throw new MoveRefused(404, { error: 'Story not found', code: 'not_found', what: 'story' });
      const current = (await tx.select({ id: scenes.id, sortOrder: scenes.sortOrder, createdAt: scenes.createdAt }).from(scenes)
        .where(and(eq(scenes.storyId, storyId), activeScene)))
        .sort((a, b) => (a.sortOrder - b.sortOrder) || (a.createdAt.getTime() - b.createdAt.getTime()) || (a.id < b.id ? -1 : 1))
        .map((s) => s.id);
      for (let i = 0; i < sceneIds.length; i++) {
        await tx.update(scenes).set({ sortOrder: i, updatedAt: new Date() }).where(eq(scenes.id, sceneIds[i]));
      }
      const changed = sceneIds.filter((id, i) => current[i] !== id);
      const moving = changed.length === 0 ? [] : (await tx.select({ id: shots.id }).from(shots)
        .where(and(inArray(shots.sceneId, changed), activeShot))).map((s) => s.id);
      return { value: undefined, moving };
    });
    return { storyId, sceneIds, linkedAudio };
  });
}

/**
 * Saves a shot's length (with its other `fields`) in one transaction with the audio linked to
 * the shots after it: those shots start earlier or later, their linked clips with them, and a
 * clip that would now overlap another clip in its track goes to the first unlocked track
 * where it fits, or a new one (`planLinkedAudio`). The resized shot stays where it is and its
 * own clips keep their start. A linked clip in a locked track that the new length would shift
 * refuses the change (423 `track_locked`, with the tracks and clips), as a move is refused:
 * a locked track's clips never change. Nothing goes into a locked track. `restore` is an
 * undo's, as for a move.
 */
export async function changeShotLength(projectId: string, shotId: string, fields: Partial<typeof shots.$inferInsert>,
  restore?: TrackRestore): Promise<{ shot: typeof shots.$inferSelect; linkedAudio: LinkedAudioResult } | { refused: MoveRefused }> {
  return inTransaction(async (tx) => {
    const { value, linkedAudio } = await withLinkedAudio(tx, projectId, restore, async () => {
      const [saved] = await tx.update(shots).set({ ...fields, updatedAt: new Date() })
        .where(and(eq(shots.id, shotId), activeShot)).returning();
      if (!saved) throw new MoveRefused(404, { error: 'Shot not found', code: 'not_found', what: 'shot' });
      return { value: saved, moving: [] };
    }, {
      refuseShiftedLocked: true,
      lockedMessage: 'Audio linked to the shots after this one is in a locked track: unlock it to change the length',
    });
    return { shot: value, linkedAudio };
  });
}
