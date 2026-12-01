/**
 * Which timeline track each audio clip sits in. Pure (no I/O), so it can be tested.
 *
 * Before real tracks existed the native app packed clips into "Ljud 1…n" rows itself
 * (`TimelineLayout` in SparkKit's Timeline.swift). `packLanes` is that algorithm, ported
 * exactly, so the first tracks a project gets look the way its timeline did: a story's
 * shots in order, linked clips at their shot's start plus their offset, the others at their
 * own offset, and clips given rows in the order they were added (not by position), each in
 * the first row where it does not overlap. Both repos test it against the same fixture
 * (`test/fixtures/audio-lanes.json` here, `Fixtures/audio-lanes.json` in SparkKit).
 *
 * The tracks a plan creates are named by `name` (lib/track-names.ts: the pattern the app sent
 * in its own language, "Ljud n" or "Audio n"; the server's English "Audio n" when it sent none).
 */
import { defaultTrackName, type TrackNamer } from './track-names.js';

/** Same rule as the timelines and the render: no length (or zero/negative) means 3 s. */
export const DEFAULT_SHOT_DURATION = 3;
/** Clips that merely touch do not overlap. */
const EPSILON = 0.0001;

export interface LaneShot {
  id: string;
  sceneId: string;
  duration: number | null;
}

/** One story's timeline: its scenes and their shots, in order. */
export interface StoryTimeline {
  sceneIds: string[];
  shots: LaneShot[];
}

export interface LaneClip {
  id: string;
  sceneId: string | null;
  linkedShotId: string | null;
  clipRelativeOffset: number;
  timelineOffset: number;
  startTime: number;
  endTime: number;
  duration: number;
  /** ISO 8601, as the API sends it (the app compares these strings). */
  createdAt: string;
  trackId?: string | null;
}

export interface PlacedClip {
  clip: LaneClip;
  start: number;
  end: number;
}

/** Audible length after trimming (`endTime` 0 means untrimmed), as `AudioTrack.playLength`. */
export function playLength(c: Pick<LaneClip, 'startTime' | 'endTime' | 'duration'>): number {
  return Math.max(0, (c.endTime > c.startTime ? c.endTime : c.duration) - c.startTime);
}

export const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end - EPSILON && b.start < a.end - EPSILON;

/** Shot start times on a story's timeline. */
export function shotStarts(timeline: StoryTimeline): Map<string, number> {
  const starts = new Map<string, number>();
  let t = 0;
  for (const shot of timeline.shots) {
    if (!starts.has(shot.id)) starts.set(shot.id, t);
    t += shot.duration && shot.duration > 0 ? shot.duration : DEFAULT_SHOT_DURATION;
  }
  return starts;
}

/**
 * The clips shown on a story's timeline and where: clips of the story's scenes, clips without
 * a scene, and linked clips whose shot is on this timeline. Sorted by start (stable).
 */
export function placeOnTimeline(timeline: StoryTimeline, clips: LaneClip[]): PlacedClip[] {
  const sceneIds = new Set(timeline.sceneIds);
  const starts = shotStarts(timeline);
  const placed: PlacedClip[] = [];
  for (const clip of clips) {
    if (!(clip.sceneId == null || sceneIds.has(clip.sceneId) || clip.linkedShotId != null)) continue;
    let start: number;
    if (clip.linkedShotId != null) {
      const s = starts.get(clip.linkedShotId);
      if (s === undefined) continue; // shot not on this timeline
      start = s + (clip.clipRelativeOffset ?? 0);
    } else {
      start = clip.timelineOffset;
    }
    placed.push({ clip, start, end: start + playLength(clip) });
  }
  return placed
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (a.p.start - b.p.start) || (a.i - b.i))
    .map(({ p }) => p);
}

/** The app's lane packing for one story: clip id → lane (0-based), and how many lanes. */
export function packLanes(timeline: StoryTimeline, clips: LaneClip[]): { lanes: Map<string, number>; count: number } {
  const placed = placeOnTimeline(timeline, clips);
  const order = placed
    .map((p, offset) => ({ p, offset }))
    .sort((a, b) => {
      const x = a.p.clip.createdAt ?? '';
      const y = b.p.clip.createdAt ?? '';
      if (x !== y) return x < y ? -1 : 1;
      return a.offset - b.offset;
    })
    .map(({ p }) => p);
  const taken: { start: number; end: number }[][] = [];
  const lanes = new Map<string, number>();
  for (const p of order) {
    let lane = taken.findIndex((row) => !row.some((r) => overlaps(r, p)));
    if (lane < 0) { lane = taken.length; taken.push([]); }
    taken[lane].push({ start: p.start, end: p.end });
    lanes.set(p.clip.id, lane);
  }
  return { lanes, count: taken.length };
}

export interface ExistingTrack {
  id: string;
  position: number;
  /** A locked track gets no new clips. */
  locked?: boolean;
  /** Its name (a new track gets the first free "Ljud n" / "Audio n"). */
  name?: string;
}

/** A track to place a clip in: an existing one, or the n-th of the tracks this plan creates. */
export type TrackRef = { existing: string } | { created: number };

export interface TrackPlan {
  /** Names of the tracks to create, in position order after the existing ones. */
  create: string[];
  assign: { clipId: string; track: TrackRef }[];
}

/**
 * What `ensureAudioTracks` does to a project:
 * - no tracks yet: create "Ljud 1…n" ("Audio 1…n", `name`) from the app's packing (per story; a clip shown on several
 *   stories takes its row on the first). A project without clips gets no track: the first one
 *   comes with its first clip;
 * - clips without a track (new uploads, or none of the stories show them): each goes to the
 *   first unlocked track where it fits on every timeline it shows on, or a new track;
 * - clips that already have a track are never touched.
 */
export function planTracks(input: { timelines: StoryTimeline[]; clips: LaneClip[]; tracks: ExistingTrack[]; name?: TrackNamer }): TrackPlan {
  const { timelines, clips } = input;
  const name = input.name ?? defaultTrackName;
  const ordered = [...input.tracks].sort((a, b) => a.position - b.position);
  const known = new Set(ordered.map((t) => t.id));
  // A clip whose track id points nowhere (it cannot, with the foreign key) counts as unplaced.
  const isPlaced = (c: LaneClip) => c.trackId != null && known.has(c.trackId);
  const plan: TrackPlan = { create: [], assign: [] };
  /** Track slots: existing tracks then created ones; key used to group clips. */
  const slots: string[] = ordered.map((t) => `e:${t.id}`);
  const slotOf = new Map<string, string>(); // clip id → slot key
  for (const c of clips) if (isPlaced(c)) slotOf.set(c.id, `e:${c.trackId}`);
  const refOf = (slot: string): TrackRef => slot.startsWith('e:') ? { existing: slot.slice(2) } : { created: Number(slot.slice(2)) };
  const newSlot = () => {
    const n = plan.create.length;
    plan.create.push(name(ordered.length + n + 1));
    const key = `c:${n}`;
    slots.push(key);
    return key;
  };

  if (ordered.length === 0) {
    const laneOf = new Map<string, number>();
    let count = 0;
    for (const timeline of timelines) {
      const packed = packLanes(timeline, clips);
      count = Math.max(count, packed.count);
      for (const [id, lane] of packed.lanes) if (!laneOf.has(id)) laneOf.set(id, lane);
    }
    for (let i = 0; i < count; i++) newSlot();
    for (const c of clips) {
      const lane = laneOf.get(c.id);
      if (lane === undefined) continue;
      slotOf.set(c.id, `c:${lane}`);
      plan.assign.push({ clipId: c.id, track: { created: lane } });
    }
  }

  // Where each clip shows, per timeline (for the fit test).
  const placements = timelines.map((t) => new Map(placeOnTimeline(t, clips).map((p) => [p.clip.id, p])));
  const fits = (clip: LaneClip, slot: string) => placements.every((placed) => {
    const mine = placed.get(clip.id);
    if (!mine) return true;
    for (const [otherId, other] of placed) {
      if (otherId !== clip.id && slotOf.get(otherId) === slot && overlaps(mine, other)) return false;
    }
    return true;
  });
  const waiting = clips
    .filter((c) => !slotOf.has(c.id))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
  const locked = new Set(ordered.filter((t) => t.locked).map((t) => `e:${t.id}`));
  for (const clip of waiting) {
    const slot = slots.find((s) => !locked.has(s) && fits(clip, s)) ?? newSlot();
    slotOf.set(clip.id, slot);
    plan.assign.push({ clipId: clip.id, track: refOf(slot) });
  }
  return plan;
}

/** "Ljud n" ("Audio n", `name`) with the first free n from the number of tracks + 1 (as the app names them). */
export function nextTrackName(names: Iterable<string>, count: number, name: TrackNamer = defaultTrackName): string {
  const taken = new Set(names);
  let n = count + 1;
  while (taken.has(name(n))) n++;
  return name(n);
}

export interface LinkedAudioPlan {
  /** Clips linked to a moving shot that sit in a locked track (or, with `refuseShiftedLocked`,
   * any linked clip in a locked track that the change shifts in time): the change is refused. */
  locked: { clipId: string; trackId: string }[];
  /** Names of the tracks to create, in position order after the existing ones. */
  create: string[];
  /** Clips that change track. */
  moves: { clipId: string; from: string; track: TrackRef }[];
}

/**
 * What a shot move (within or across scenes) or a scene reorder does to linked audio.
 * Linked clips follow their shot's start, so after the move a clip can land on top of another
 * clip in its track. Such a clip goes to the first unlocked track where it fits at its new
 * time (on every timeline it shows on), or to a new track at the end. Clips linked to the
 * moving shots are placed first, then other linked clips the move shifted, oldest first. A
 * clip in a locked track is never moved; when a clip linked to a moving shot is in one, the
 * whole move is refused (`locked`). Free clips stay where they are.
 *
 * `refuseShiftedLocked` (a shot length change, which has no moving shot): every linked clip
 * in a locked track that the change shifts in time refuses it, since a locked track's clips
 * must not change.
 *
 * `before` and `after` are the project's story timelines (same stories, same order) before
 * and after the move.
 */
export function planLinkedAudio(input: {
  before: StoryTimeline[]; after: StoryTimeline[]; clips: LaneClip[]; tracks: ExistingTrack[]; movingShotIds: Iterable<string>;
  refuseShiftedLocked?: boolean;
  /** How the tracks the plan creates are named (lib/track-names.ts). */
  name?: TrackNamer;
}): LinkedAudioPlan {
  const moving = new Set(input.movingShotIds);
  const ordered = [...input.tracks].sort((a, b) => a.position - b.position);
  const known = new Set(ordered.map((t) => t.id));
  const lockedIds = new Set(ordered.filter((t) => t.locked).map((t) => t.id));
  const plan: LinkedAudioPlan = { locked: [], create: [], moves: [] };

  const starts = (timelines: StoryTimeline[]) => timelines.map((t) => new Map(placeOnTimeline(t, input.clips).map((p) => [p.clip.id, p])));
  const was = starts(input.before);
  const now = starts(input.after);
  const shifted = (id: string) => now.some((placed, i) => {
    const a = was[i]?.get(id);
    const b = placed.get(id);
    if (!a || !b) return a !== b;
    return Math.abs(a.start - b.start) > EPSILON;
  });

  for (const c of input.clips) {
    if (c.linkedShotId == null || c.trackId == null || !lockedIds.has(c.trackId)) continue;
    if (moving.has(c.linkedShotId) || (input.refuseShiftedLocked && shifted(c.id))) {
      plan.locked.push({ clipId: c.id, trackId: c.trackId });
    }
  }
  if (plan.locked.length > 0) return plan;

  const slotOf = new Map<string, string>();
  for (const c of input.clips) if (c.trackId != null && known.has(c.trackId)) slotOf.set(c.id, `e:${c.trackId}`);
  const slots: string[] = ordered.map((t) => `e:${t.id}`);
  const lockedSlots = new Set([...lockedIds].map((id) => `e:${id}`));
  const names = ordered.map((t) => t.name ?? '');
  const newSlot = () => {
    const n = plan.create.length;
    plan.create.push(nextTrackName([...names, ...plan.create], ordered.length + n, input.name));
    const key = `c:${n}`;
    slots.push(key);
    return key;
  };
  const refOf = (slot: string): TrackRef => slot.startsWith('e:') ? { existing: slot.slice(2) } : { created: Number(slot.slice(2)) };
  const fits = (clip: LaneClip, slot: string) => now.every((placed) => {
    const mine = placed.get(clip.id);
    if (!mine) return true;
    for (const [otherId, other] of placed) {
      if (otherId !== clip.id && slotOf.get(otherId) === slot && overlaps(mine, other)) return false;
    }
    return true;
  });

  const candidates = input.clips
    .filter((c) => c.linkedShotId != null && slotOf.has(c.id) && !lockedSlots.has(slotOf.get(c.id)!) && shifted(c.id))
    .sort((a, b) => {
      const ma = moving.has(a.linkedShotId!) ? 0 : 1;
      const mb = moving.has(b.linkedShotId!) ? 0 : 1;
      if (ma !== mb) return ma - mb;
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  for (const clip of candidates) {
    const current = slotOf.get(clip.id)!;
    if (fits(clip, current)) continue;
    const slot = slots.find((s) => s !== current && !lockedSlots.has(s) && fits(clip, s)) ?? newSlot();
    slotOf.set(clip.id, slot);
    plan.moves.push({ clipId: clip.id, from: current.slice(2), track: refOf(slot) });
  }
  return plan;
}
