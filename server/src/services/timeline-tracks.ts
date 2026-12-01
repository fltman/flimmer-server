/**
 * Timeline tracks: making sure a project's audio clips sit in tracks, and telling the
 * project's other clients when tracks change.
 *
 * `ensureAudioTracks` is rerunnable and safe to call concurrently: it runs in one
 * transaction under an advisory lock keyed on the project, so two clients opening the same
 * project at once never create the tracks twice. It runs from `npm run migrate:audio-tracks`
 * (every project) and lazily the first time a project's tracks or clips are read, and after
 * every upload. Tracks are made lazily: a project without audio has none until its first clip.
 */
import { compareShots } from '../lib/shot-order.js';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { audioTracks, projects, scenes, shots, stories, timelineTracks } from '../db/schema.js';
import { activeScene, activeShot, activeStory } from '../db/active.js';
import { planTracks, type LaneClip, type StoryTimeline } from '../lib/audio-lanes.js';
import { currentTrackName } from '../lib/track-names.js';
import { broadcastToProject } from './ws-broadcast.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;
export type TimelineTrackRow = typeof timelineTracks.$inferSelect;

/** The 423 every edit of a locked track's clips gets. */
export const TRACK_LOCKED = { error: 'track_locked', code: 'track_locked', message: 'The track is locked: unlock it to change its clips' } as const;

/** First key of the two-int advisory lock: this feature's namespace (any fixed number). */
const LOCK_CLASS = 72_617_301;

/** Serializes changes to a project's tracks until the transaction ends. */
export async function lockProjectTracks(tx: Tx, projectId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_CLASS}::int, hashtext(${projectId}))`);
}

/** The project's tracks in order. */
export async function listTracks(projectId: string, x: Executor = db): Promise<TimelineTrackRow[]> {
  return x.select().from(timelineTracks)
    .where(eq(timelineTracks.projectId, projectId))
    .orderBy(asc(timelineTracks.position), asc(timelineTracks.createdAt), asc(timelineTracks.id));
}

/** Each story's timeline as the app builds it: stories and scenes by sortOrder (ties in
 * creation order), the scenes' shots in the one shot order (`lib/shot-order.ts`), deleted
 * shots left out, and stories and scenes in the trash. */
export async function storyTimelines(projectId: string, x: Executor = db): Promise<StoryTimeline[]> {
  const storyRows = await x.select({ id: stories.id }).from(stories)
    .where(and(eq(stories.projectId, projectId), activeStory))
    .orderBy(asc(stories.sortOrder), asc(stories.createdAt), asc(stories.id));
  if (storyRows.length === 0) return [];
  const sceneRows = await x.select({ id: scenes.id, storyId: scenes.storyId }).from(scenes)
    .where(and(inArray(scenes.storyId, storyRows.map((s) => s.id)), activeScene))
    .orderBy(asc(scenes.sortOrder), asc(scenes.createdAt), asc(scenes.id));
  const shotRows = sceneRows.length === 0 ? [] : await x
    .select({ id: shots.id, sceneId: shots.sceneId, duration: shots.duration, sortOrder: shots.sortOrder, name: shots.name })
    .from(shots)
    .where(and(inArray(shots.sceneId, sceneRows.map((s) => s.id)), activeShot));
  const byScene = new Map<string, typeof shotRows>();
  for (const s of shotRows) byScene.set(s.sceneId, [...(byScene.get(s.sceneId) ?? []), s]);
  for (const list of byScene.values()) {
    list.sort(compareShots);
  }
  return storyRows.map((story) => {
    const sceneIds = sceneRows.filter((s) => s.storyId === story.id).map((s) => s.id);
    return {
      sceneIds,
      shots: sceneIds.flatMap((id) => (byScene.get(id) ?? []).map((s) => ({ id: s.id, sceneId: s.sceneId, duration: s.duration }))),
    };
  });
}

/** The project's clips in the form the lane planner reads. */
export async function laneClips(projectId: string, x: Executor = db): Promise<LaneClip[]> {
  const rows = await x.select().from(audioTracks).where(eq(audioTracks.projectId, projectId));
  return rows.map((r) => ({
    id: r.id,
    sceneId: r.sceneId,
    linkedShotId: r.linkedShotId,
    clipRelativeOffset: r.clipRelativeOffset,
    timelineOffset: r.timelineOffset,
    startTime: r.startTime,
    endTime: r.endTime,
    duration: r.duration,
    createdAt: r.createdAt.toISOString(),
    trackId: r.trackId,
  }));
}

/** Whether any clip lacks a track. A project without clips needs nothing: it gets its first
 * track with its first clip (an upload, a sibling take), not before. */
async function needsWork(projectId: string, x: Executor): Promise<boolean> {
  const [c] = await x.select({ n: sql<number>`count(*)::int` }).from(audioTracks)
    .where(and(eq(audioTracks.projectId, projectId), isNull(audioTracks.trackId)));
  return (c?.n ?? 0) > 0;
}

/**
 * Gives the project its tracks and puts every clip without a track in one (see
 * `planTracks`). Clips that already have a track are never touched. Returns whether
 * anything changed. Pass `tx` to run inside a transaction you already hold.
 */
export async function ensureAudioTracks(projectId: string, tx?: Tx): Promise<{ changed: boolean; created: number; assigned: number }> {
  // Most calls find nothing to do: check without the lock first.
  if (!(await needsWork(projectId, tx ?? db))) return { changed: false, created: 0, assigned: 0 };
  const run = async (t: Tx) => {
    await lockProjectTracks(t, projectId);
    if (!(await needsWork(projectId, t))) return { changed: false, created: 0, assigned: 0 };
    const existing = await listTracks(projectId, t);
    const plan = planTracks({
      timelines: await storyTimelines(projectId, t),
      clips: await laneClips(projectId, t),
      tracks: existing.map((r) => ({ id: r.id, position: r.position, locked: r.locked })),
      // New tracks in the language of the app whose request this is (lib/track-names.ts).
      name: currentTrackName(),
    });
    const base = existing.reduce((m, r) => Math.max(m, r.position + 1), 0);
    const created = plan.create.length === 0 ? [] : await t.insert(timelineTracks)
      .values(plan.create.map((name, i) => ({ projectId, name, position: base + i, kind: 'audio' })))
      .returning({ id: timelineTracks.id, position: timelineTracks.position });
    created.sort((a, b) => a.position - b.position);
    // One update per target track.
    const byTrack = new Map<string, string[]>();
    for (const a of plan.assign) {
      const id = 'existing' in a.track ? a.track.existing : created[a.track.created].id;
      byTrack.set(id, [...(byTrack.get(id) ?? []), a.clipId]);
    }
    for (const [trackId, clipIds] of byTrack) {
      await t.update(audioTracks).set({ trackId })
        .where(and(inArray(audioTracks.id, clipIds), isNull(audioTracks.trackId)));
    }
    return { changed: created.length > 0 || plan.assign.length > 0, created: created.length, assigned: plan.assign.length };
  };
  return tx ? run(tx) : db.transaction(run);
}

/** Positions 0…n-1 in the given order. */
export async function renumberTracks(projectId: string, orderedIds: string[], x: Executor) {
  for (let i = 0; i < orderedIds.length; i++) {
    await x.update(timelineTracks).set({ position: i })
      .where(and(eq(timelineTracks.id, orderedIds[i]), eq(timelineTracks.projectId, projectId)));
  }
}

async function broadcast(projectId: string, type: string, payload: Record<string, unknown>) {
  try {
    const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { workspaceId: true } });
    if (project) {
      await broadcastToProject(projectId, project.workspaceId, { type, payload: { projectId, ...payload }, timestamp: new Date().toISOString() });
    }
  } catch (err) {
    console.error(`${type} broadcast failed:`, err);
  }
}

/** The project's tracks changed (added, removed, renamed, reordered, muted, locked, volume). */
export const broadcastTracksChanged = (projectId: string, trackId?: string) => broadcast(projectId, 'tracks:changed', { trackId });
/** Shots moved, were deleted or restored, or scenes were reordered. */
export const broadcastShotsChanged = (projectId: string, sceneIds: string[]) => broadcast(projectId, 'shots:changed', { sceneIds });
/**
 * A story or a scene went to the trash, or came back (`structure:trashed`, `structure:restored`),
 * with who did it. Sent beside `shots:changed`, which makes every client read the structure
 * again; this one is for the client that had the scene open: it can say that the scene was
 * deleted, by whom, and that it is in the trash, instead of the scene silently disappearing.
 * `sceneIds`: the scene itself, or the story's scenes that went (or came back) with it.
 */
export const broadcastStructureTrash = (
  projectId: string, change: 'trashed' | 'restored',
  item: { kind: 'story' | 'scene'; id: string; name: string; sceneIds: string[]; by: { userId: string; name: string } },
) => broadcast(projectId, `structure:${change}`, item);
/**
 * The whole project went to the trash, or came back (`project:trashed`, `project:restored`),
 * with its name and who did it, to every member of the project who is connected. A client
 * that has the project open closes it and says so (nothing in it can be read or changed while
 * it is there); every client reads its project list again. The members are read from the
 * table, which the trash does not change.
 */
export const broadcastProjectTrash = (
  projectId: string, change: 'trashed' | 'restored',
  item: { name: string; by: { userId: string; name: string } },
) => broadcast(projectId, `project:${change}`, item);
/** The project's audio clips changed (several at once, e.g. unlinked from a deleted shot). */
export const broadcastClipsMoved = (projectId: string) => broadcast(projectId, 'audio:changed', {});
