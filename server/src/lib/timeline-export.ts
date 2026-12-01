/**
 * The timeline as the render and every editorial export (FCPXML, FCP7 XML, EDL, CSV, JSON)
 * see it. Pure: no database, no files, so all of it can be tested.
 *
 * - `planPicture` is the ONE place that decides shot order, lengths, takes and in-points.
 *   The render (`POST /projects/:id/render`) turns its segments into ffmpeg inputs; the
 *   exporters turn the same segments into clips. Frames come from `segmentFrames`, so an
 *   export's offsets are the render's cuts.
 * - `planAudio` applies the render's audio rules (`mixClips`): linked clips follow their shot,
 *   gain is clip volume × track volume, fades are fitted to the clip. Unlike the render it
 *   keeps the clips of muted tracks (exported disabled).
 * - `layoutTimeline` puts both on the frame grid; the builders below only write it out.
 *
 * The frame rate is the project's, as an exact rational (`lib/frame-rate.ts`): every frame
 * number here is `seconds × num / den`, every time written is `frames × den / num`.
 */
import { fitFades, segmentFrames } from './render-filters.js';
import {
  DEFAULT_FRAME_RATE, DEFAULT_FRAME_SIZE, frameDuration, frameSeconds, frameTime, framesAt, framesToTC, isNtsc,
  rateLabel, timebase, wholeFrames, type FrameRate,
} from './frame-rate.js';
import { compareShots } from './shot-order.js';
import { clonedVoiceNote, type ClonedVoice } from './cloned-voice.js';

export { frameTime, framesToTC } from './frame-rate.js';

/** The format of a project that has never set one (and of the columns' defaults): 24 fps,
 * 1920×1080. A request may override the project's format; see `routes/export.ts`. */
export const TIMELINE_DEFAULTS: Readonly<TimelineFormat> = Object.freeze({ rate: DEFAULT_FRAME_RATE, ...DEFAULT_FRAME_SIZE });
/** A shot without a length (or with a zero/negative one) is this long, everywhere. */
export const DEFAULT_SHOT_SECONDS = 3;
/** Value of `com.brattoo.flimmer.exportVersion`: bump when the FCPXML shape changes. */
export const EXPORT_VERSION = '2';
export const MD_PREFIX = 'com.brattoo.flimmer.';

export interface TimelineFormat { rate: FrameRate; width: number; height: number }

// MARK: - Picture

export interface AssetInput {
  id?: string;
  url: string;
  filename: string;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
}
export interface TakeInput {
  id?: string;
  isSelected: boolean;
  version?: number | null;
  createdAt?: Date | null;
  asset: AssetInput | null;
}
export interface ClipInput {
  id: string;
  name?: string | null;
  duration?: number | null;
  clipStartOffset?: number | null;
  sortOrder: number;
  takes?: TakeInput[];
}
export interface ShotInput {
  id: string;
  sceneId: string;
  name: string;
  description?: string | null;
  dialogue?: string | null;
  status?: string | null;
  shotType?: string | null;
  cameraMovement?: string | null;
  duration?: number | null;
  sortOrder: number;
  createdAt: Date;
  clips?: ClipInput[];
  takes?: TakeInput[];
}
export interface SceneInput { id: string; name: string; sortOrder: number }

export interface PictureSegment {
  shot: ShotInput;
  scene: SceneInput;
  /** The shot's clip this segment is, or null for a shot without clips. */
  clip: ClipInput | null;
  clipIndex: number;
  /** The first segment of its shot (linked audio hangs on it). */
  firstOfShot: boolean;
  /** `black`: no take, or a take whose file is not under the server's uploads. */
  kind: 'video' | 'image' | 'black';
  /** Seconds on the timeline. */
  duration: number;
  /** Seconds into the source where it starts (video only). */
  sourceStart: number;
  asset: AssetInput | null;
  /** Absolute path of the media, '' for black. */
  sourcePath: string;
  /** A still whose asset is an animated GIF or PNG: `sourcePath` is its first frame (a PNG). */
  firstFrameOfAnimation?: boolean;
}

export interface PicturePlan {
  segments: PictureSegment[];
  /** Each shot's start on the timeline in seconds (unrounded, as the render adds them up). */
  shotStarts: Map<string, number>;
  /** Shots and clips that are black, as the render reports them. */
  skipped: string[];
  /** Seconds, unrounded. */
  duration: number;
}

/** "3 s unless greater than 0": the length rule of the timelines and the render. */
export function shotSeconds(duration: number | null | undefined): number {
  return duration && duration > 0 ? duration : DEFAULT_SHOT_SECONDS;
}

/**
 * The take that is shown: the selected one, else the NEWEST (the highest version; then the
 * greatest id, so the choice never depends on the order of the rows). The same rule as the
 * app's `Take.shown(among:)`; both are tested against `test/fixtures/take-choice.json`.
 */
export function selectedTake<T extends { id?: string; isSelected: boolean; version?: number | null }>(takes: T[] | undefined | null): T | undefined {
  if (!takes || takes.length === 0) return undefined;
  const selected = takes.filter((t) => t.isSelected);
  const newer = (a: T, b: T) => ((b.version ?? 0) - (a.version ?? 0)) || ((a.id ?? '') > (b.id ?? '') ? -1 : (a.id ?? '') < (b.id ?? '') ? 1 : 0);
  return [...(selected.length > 0 ? selected : takes)].sort(newer)[0];
}

/**
 * The takes a clip chooses from: its own; for the only clip of a shot, when it has none, the
 * shot's (takes from before the shot had clips carry no clip id, and the app shows them).
 */
export function clipTakes(shot: ShotInput, clip: ClipInput): TakeInput[] {
  if (clip.takes && clip.takes.length > 0) return clip.takes;
  return (shot.clips?.length ?? 0) === 1 ? shot.takes ?? [] : [];
}

/** Clip order: sortOrder, ties by id (as the app's timeline). The one place clips are sorted. */
export function sortClips<C extends { id: string; sortOrder: number }>(clips: C[]): C[] {
  return [...clips].sort((a, b) => (a.sortOrder - b.sortOrder) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The one picture that stands for a shot (storyboard PDF, share page): what the film shows
 * first in the shot. Without clips that is the shot's shown take; with clips, the first
 * clip's. `takes` are all the shot's takes, each with its `clipId`.
 */
export function posterTake<T extends { id?: string; isSelected: boolean; version?: number | null; clipId?: string | null }>(
  takes: T[] | undefined | null, clips?: { id: string; sortOrder: number }[] | null,
): T | undefined {
  const all = takes ?? [];
  if (!clips || clips.length === 0) return selectedTake(all);
  const first = sortClips(clips)[0];
  const own = all.filter((t) => t.clipId === first.id);
  return selectedTake(own.length > 0 ? own : clips.length === 1 ? all : []);
}

/**
 * The picture of the timeline: `scenes` in the order given (the caller orders them story by
 * story), each scene's shots in the one shot order (`lib/shot-order.ts`: sortOrder, then
 * name, then id), each shot's clips in clip order with
 * their own selected take. Every shot keeps its place: without a picture it is black.
 * Deleted shots must already be left out (`activeShot`).
 */
export function planPicture(scenes: SceneInput[], shots: ShotInput[], resolvePath: (url: string) => string | null): PicturePlan {
  const segments: PictureSegment[] = [];
  const skipped: string[] = [];
  const shotStarts = new Map<string, number>();
  let t = 0;

  for (const scene of scenes) {
    const sceneShots = shots.filter((s) => s.sceneId === scene.id).sort(compareShots);
    for (const shot of sceneShots) {
      const shotDuration = shotSeconds(shot.duration);
      const start = t;
      const base = { shot, scene };

      if (shot.clips && shot.clips.length > 0) {
        const clips = sortClips(shot.clips);
        const durations = clips.map((c) => (c.duration && c.duration > 0 ? c.duration : shotDuration / clips.length));
        const sum = durations.reduce((s, d) => s + d, 0);
        if (Math.abs(sum - shotDuration) > 0.001) {
          // The last clip absorbs the difference (never below 0.05 s, like the timeline).
          durations[durations.length - 1] = Math.max(0.05, durations[durations.length - 1] + shotDuration - sum);
        }
        clips.forEach((clip, ci) => {
          const take = selectedTake(clipTakes(shot, clip));
          const path = take?.asset ? resolvePath(take.asset.url) : null;
          const common = { ...base, clip, clipIndex: ci, firstOfShot: ci === 0, duration: durations[ci] };
          if (!take?.asset || !path) {
            skipped.push(`${shot.name} / clip ${clip.name || clip.sortOrder + 1}${take?.asset ? ' (unresolvable path)' : ''}`);
            segments.push({ ...common, kind: 'black', sourceStart: 0, asset: null, sourcePath: '' });
          } else {
            const kind = take.asset.mimeType?.startsWith('video/') ? 'video' : 'image';
            segments.push({
              ...common, kind, asset: take.asset, sourcePath: path,
              sourceStart: kind === 'video' ? Math.max(0, clip.clipStartOffset ?? 0) : 0,
            });
          }
          t += durations[ci];
        });
      } else {
        const take = selectedTake(shot.takes);
        const path = take?.asset ? resolvePath(take.asset.url) : null;
        const common = { ...base, clip: null, clipIndex: 0, firstOfShot: true, duration: shotDuration, sourceStart: 0 };
        if (!take?.asset || !path) {
          skipped.push(take?.asset ? `${shot.name} (unresolvable path)` : shot.name);
          segments.push({ ...common, kind: 'black', asset: null, sourcePath: '' });
        } else {
          const kind = take.asset.mimeType?.startsWith('video/') ? 'video' : 'image';
          segments.push({ ...common, kind, asset: take.asset, sourcePath: path });
        }
        t += shotDuration;
      }
      if (t > start) shotStarts.set(shot.id, start);
    }
  }
  return { segments, shotStarts, skipped, duration: t };
}

/** A story or a scene as the timeline orders it. */
export interface OrderedRow { id: string; sortOrder: number; createdAt?: Date | null }

const byPlace = (a: OrderedRow, b: OrderedRow) =>
  (a.sortOrder - b.sortOrder) || ((a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The scenes of a timeline in order: story by story (stories by sortOrder, ties in creation
 * order, then id), each story's scenes the same way. `sceneIds` narrows it without changing
 * the order. With one story this is the scenes by sortOrder, which is all the render did
 * before; with several it no longer shuffles the stories' scenes into each other.
 */
export function orderTimelineScenes<S extends OrderedRow, C extends OrderedRow & { storyId: string }>(
  stories: S[], scenes: C[], sceneIds?: string[],
): C[] {
  const storyIndex = new Map([...stories].sort(byPlace).map((s, i) => [s.id, i]));
  const wanted = sceneIds && sceneIds.length > 0 ? new Set(sceneIds) : null;
  return scenes
    .filter((c) => storyIndex.has(c.storyId) && (!wanted || wanted.has(c.id)))
    .sort((a, b) => (storyIndex.get(a.storyId)! - storyIndex.get(b.storyId)!) || byPlace(a, b));
}

/** One input of the render's ffmpeg graph (`RenderSegment` in services/nle-render.ts). */
export interface RenderInput {
  sourcePath: string;
  type: 'image' | 'video' | 'black';
  duration: number;
  sourceStart?: number;
  includeVideoAudio?: boolean;
}

/** The picture plan as the render's content list: one input per segment, in order. */
export function renderInputs(picture: PicturePlan, videoAudioMuted: boolean): RenderInput[] {
  return picture.segments.map((seg) => seg.kind === 'black'
    ? { sourcePath: '', type: 'black', duration: seg.duration }
    : {
      sourcePath: seg.sourcePath,
      type: seg.kind,
      duration: seg.duration,
      ...(seg.clip ? { sourceStart: seg.sourceStart } : {}),
      includeVideoAudio: seg.kind === 'video' && !videoAudioMuted,
    });
}

// MARK: - Audio

export interface AudioClipInput {
  id: string;
  url: string;
  filename?: string;
  originalName?: string;
  sceneId?: string | null;
  duration?: number;
  startTime: number;
  endTime: number;
  timelineOffset: number;
  volume?: number | null;
  linkedShotId?: string | null;
  clipRelativeOffset?: number | null;
  fadeIn?: number | null;
  fadeOut?: number | null;
  sourceTrackId?: string | null;
  trackId?: string | null;
  /** The clip's own shared mute (a sibling take's original). */
  muted?: boolean | null;
  /** The take group it is in (collapsed takes, lib/take-groups.ts), and whether it is the
   * group's active take. Written as metadata only: what is heard is `muted` (every member that
   * is not active is muted, so it is exported disabled). */
  takeGroupId?: string | null;
  takeActive?: boolean | null;
  /** Made with a cloned voice (rule 9, lib/cloned-voice.ts): written as metadata in every format
   * that has room for it. */
  clonedVoice?: ClonedVoice | null;
}
export interface TrackInput { id: string; name: string; position: number; muted: boolean; volume: number }

export interface PlannedAudio {
  clip: AudioClipInput;
  track: TrackInput | null;
  /** 1 for the first track, 2 for the second… (FCPXML lane −n, FCP7 audio track n). */
  lane: number;
  /** Seconds on the timeline where it starts. */
  offset: number;
  linked: boolean;
  clipVolume: number;
  trackVolume: number;
  /** clipVolume × trackVolume, rounded as the render rounds it. */
  gain: number;
  /** Fades as heard (fitted to the clip's length, like the render). */
  fadeIn: number;
  fadeOut: number;
  /** Its track is muted, or the clip itself is: the render leaves it out, an export writes it disabled. */
  muted: boolean;
  /** Its track is muted. */
  trackMuted: boolean;
  /** The clip itself is muted (its own flag; volume, fades and trim are kept). */
  clipMuted: boolean;
  sourcePath: string;
}

const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);

/**
 * The audio of the timeline. `sceneIds` are the exported scenes: a free clip belongs when it
 * has no scene or one of those (the app's rule for a story's clips); a linked clip belongs
 * when its shot is on this timeline. `tracks` in timeline order.
 */
export function planAudio(opts: {
  clips: AudioClipInput[];
  tracks: TrackInput[];
  shotStarts: Map<string, number>;
  sceneIds: Set<string>;
  resolvePath: (url: string) => string | null;
}): PlannedAudio[] {
  const laneOf = new Map(opts.tracks.map((t, i) => [t.id, i + 1]));
  const trackOf = new Map(opts.tracks.map((t) => [t.id, t]));
  const out: PlannedAudio[] = [];
  for (const clip of opts.clips) {
    const sourcePath = opts.resolvePath(clip.url);
    if (!sourcePath) continue;
    let offset = clip.timelineOffset ?? 0;
    const linked = !!clip.linkedShotId;
    if (clip.linkedShotId) {
      const shotStart = opts.shotStarts.get(clip.linkedShotId);
      if (shotStart === undefined) continue; // its shot is not on this timeline
      offset = shotStart + (clip.clipRelativeOffset ?? 0);
    } else if (clip.sceneId && !opts.sceneIds.has(clip.sceneId)) {
      continue; // another story's clip
    }
    const track = clip.trackId ? trackOf.get(clip.trackId) ?? null : null;
    const clipVolume = clamp01(clip.volume ?? 1);
    const trackVolume = clamp01(track?.volume ?? 1);
    const fades = fitFades(clip.fadeIn ?? 0, clip.fadeOut ?? 0, Math.max(0, clip.endTime - clip.startTime));
    out.push({
      clip, track,
      lane: track ? laneOf.get(track.id)! : opts.tracks.length + 1,
      offset: Math.max(0, offset),
      linked,
      clipVolume, trackVolume,
      gain: Math.round(clipVolume * trackVolume * 10000) / 10000,
      fadeIn: fades.fadeIn, fadeOut: fades.fadeOut,
      muted: track?.muted === true || clip.muted === true,
      trackMuted: track?.muted === true,
      clipMuted: clip.muted === true,
      sourcePath,
    });
  }
  return out.sort((a, b) => (a.lane - b.lane) || (a.offset - b.offset) || (a.clip.id < b.clip.id ? -1 : 1));
}

// MARK: - Model and layout

/** What ffprobe says about a media file. */
export interface MediaInfo {
  /** Seconds; 0 for a still. */
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  audioChannels?: number;
  audioRate?: number;
  width?: number;
  height?: number;
  /** A video's own frame rate as a fraction. */
  frameRate?: { num: number; den: number };
}

export interface TimelineModel {
  projectName: string;
  /** The project's id, written on the FCPXML's sequence (exportVersion 2). */
  projectId?: string;
  /** The one story the export is of, or null when it spans several (or none). */
  storyId?: string | null;
  format: TimelineFormat;
  picture: PicturePlan;
  audio: PlannedAudio[];
  /** By source path. A file that could not be probed is absent. */
  media: Map<string, MediaInfo>;
  /** The URL written for a media file: `media/<name>`, relative to the export (a package, and
   * every plain export of a server), or `file://…` in local mode (services/exporters.ts). */
  mediaSrc: (sourcePath: string) => string;
  /** Stored media left out because they are not the requesting user's files: never read. */
  skippedMedia?: number;
}

export interface SpineItem {
  seg: PictureSegment;
  kind: 'video' | 'still' | 'gap';
  /** A gap that fills the rest of a video's place when the file is shorter than its place
   * (the render holds the last frame there). */
  hold: boolean;
  firstOfShot: boolean;
  startFrame: number;
  frames: number;
  /** Frames into the source (the in-point). */
  srcStartFrame: number;
}
export interface AudioItem {
  a: PlannedAudio;
  startFrame: number;
  frames: number;
  srcStartFrame: number;
  fadeInFrames: number;
  fadeOutFrames: number;
}
export interface Layout {
  rate: FrameRate;
  spine: SpineItem[];
  audio: AudioItem[];
  /** The render's frame placement of the picture segments, one per segment. */
  segmentFrames: { startFrame: number; frames: number }[];
  /** Frames of picture (the film's length). */
  pictureFrames: number;
  /** Picture, or the end of the last audio clip if that is later. */
  totalFrames: number;
}

/** Everything on the frame grid of `model.format.rate`. */
export function layoutTimeline(model: TimelineModel): Layout {
  const rate = model.format.rate;
  const placed = segmentFrames(model.picture.segments.map((s) => s.duration), rate);
  const spine: SpineItem[] = [];
  model.picture.segments.forEach((seg, i) => {
    const { startFrame, frames } = placed[i];
    const item = { seg, hold: false, firstOfShot: seg.firstOfShot, startFrame, frames, srcStartFrame: 0 };
    if (seg.kind === 'black') { spine.push({ ...item, kind: 'gap' }); return; }
    if (seg.kind === 'image') { spine.push({ ...item, kind: 'still' }); return; }
    const srcStartFrame = framesAt(seg.sourceStart, rate);
    const info = model.media.get(seg.sourcePath);
    const available = info && info.duration > 0 ? wholeFrames(info.duration, rate) - srcStartFrame : frames;
    if (available <= 0) { spine.push({ ...item, kind: 'gap' }); return; }
    const used = Math.min(frames, available);
    spine.push({ ...item, kind: 'video', frames: used, srcStartFrame });
    if (used < frames) {
      spine.push({ ...item, kind: 'gap', hold: true, firstOfShot: false, startFrame: startFrame + used, frames: frames - used });
    }
  });
  const pictureFrames = placed.length > 0 ? placed[placed.length - 1].startFrame + placed[placed.length - 1].frames : 0;

  const audio: AudioItem[] = [];
  for (const a of model.audio) {
    const info = model.media.get(a.sourcePath);
    const mediaSeconds = info && info.duration > 0 ? info.duration : a.clip.duration && a.clip.duration > 0 ? a.clip.duration : Infinity;
    const mediaFrames = Number.isFinite(mediaSeconds) ? wholeFrames(mediaSeconds, rate) : Infinity;
    let srcStartFrame = framesAt(Math.max(0, a.clip.startTime), rate);
    const srcEndFrame = Math.min(framesAt(a.clip.endTime, rate), mediaFrames);
    if (!(a.clip.endTime > a.clip.startTime)) continue; // nothing to hear
    const frames = Math.max(1, srcEndFrame - srcStartFrame);
    if (srcStartFrame + frames > mediaFrames) srcStartFrame = Math.max(0, mediaFrames - frames);
    const fadeInFrames = Math.min(frames, framesAt(a.fadeIn, rate));
    const fadeOutFrames = Math.min(frames - fadeInFrames, framesAt(a.fadeOut, rate));
    audio.push({ a, startFrame: framesAt(a.offset, rate), frames, srcStartFrame, fadeInFrames, fadeOutFrames });
  }
  const audioEnd = audio.reduce((m, c) => Math.max(m, c.startFrame + c.frames), 0);
  return { rate, spine, audio, segmentFrames: placed, pictureFrames, totalFrames: Math.max(pictureFrames, audioEnd) };
}

// MARK: - Text helpers

export function escapeXml(str: string): string {
  return str
    // Characters XML 1.0 cannot carry at all.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

type Attrs = Record<string, string | number | null | undefined>;
interface XmlNode { tag: string; attrs?: Attrs; children?: Array<XmlNode | null | undefined | false>; text?: string }

const node = (tag: string, attrs?: Attrs, children?: XmlNode['children']): XmlNode => ({ tag, attrs, children });
const leaf = (tag: string, text: string | number): XmlNode => ({ tag, text: String(text) });

function renderXml(n: XmlNode, depth: number): string {
  const pad = '  '.repeat(depth);
  const attrs = Object.entries(n.attrs ?? {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => ` ${k}="${escapeXml(String(v)).replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;')}"`)
    .join('');
  if (n.text !== undefined) return `${pad}<${n.tag}${attrs}>${escapeXml(n.text)}</${n.tag}>`;
  const children = (n.children ?? []).filter((c): c is XmlNode => !!c);
  if (children.length === 0) return `${pad}<${n.tag}${attrs}/>`;
  return `${pad}<${n.tag}${attrs}>\n${children.map((c) => renderXml(c, depth + 1)).join('\n')}\n${pad}</${n.tag}>`;
}

/** A linear gain as FCPXML writes it: `-4.44dB`, `0dB`; silence is `-96dB`. */
export function gainToDb(gain: number): string {
  if (!(gain > 0)) return '-96dB';
  const db = Math.round(20 * Math.log10(gain) * 100) / 100;
  return `${Object.is(db, -0) ? 0 : Math.max(-96, db)}dB`;
}

/** Seconds without float noise (at most microseconds). */
function num(v: number): string {
  return String(Math.round(v * 1e6) / 1e6);
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

/** Line breaks and other control characters become single spaces (EDL lines, titles). */
export function flattenLine(s: string): string {
  return s.replace(/[\u0000-\u001F\u007F\u0085\u2028\u2029]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

// MARK: - File names

/**
 * An export's file name from a project name. `name` keeps letters and digits of any script
 * (everything else becomes `_`); `ascii` is the fallback for clients that cannot read
 * `filename*`: accents are dropped (å → a) and what is still not ASCII becomes `_`.
 */
export function exportFileName(projectName: string, suffix: string): { name: string; ascii: string } {
  const base = projectName.normalize('NFC').replace(/[^\p{L}\p{N}]/gu, '_') || 'export';
  const ascii = base.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9_]/g, '_');
  return { name: base + suffix, ascii: ascii + suffix };
}

/** `Content-Disposition` with an ASCII `filename` and the real name as RFC 5987 `filename*`. */
export function contentDisposition(file: { name: string; ascii: string }): string {
  const encoded = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${file.ascii}"; filename*=UTF-8''${encoded}`;
}

// MARK: - FCPXML 1.11

/** The level of a video's own sound in the film: what `nle-render` uses when a segment has no
 * `videoAudioVolume` of its own. */
export const VIDEO_AUDIO_VOLUME = 1;
const md = (key: string, value: string | number | boolean | null | undefined): XmlNode | null =>
  value === undefined || value === null ? null
    : node('md', { key: MD_PREFIX + key, value: typeof value === 'boolean' ? (value ? '1' : '0') : String(value) });

function gcd(a: number, b: number): number { return b === 0 ? a : gcd(b, a % b); }

/**
 * Final Cut's name for a timeline format, or undefined when it has none for the size (the
 * name is optional: `frameDuration`, `width` and `height` say everything). The rate is in the
 * name as Final Cut writes it: `24`, `25`, `2398`, `2997`.
 */
export function fcpFormatName(format: TimelineFormat): string | undefined {
  const { width, height, rate } = format;
  const size = width === 1920 && height === 1080 ? '1080p'
    : width === 1280 && height === 720 ? '720p'
      : width === 3840 && height === 2160 ? '3840x2160p'
        : null;
  if (!size) return undefined;
  const tb = timebase(rate);
  // 23.976 is "2398" and 29.97 "2997" (59.94 "5994"): the rate to two decimals, no point.
  const name = isNtsc(rate) ? String(Math.round(tb * 100000 / 1001)) : rate.den === 1 ? String(rate.num) : null;
  return name ? `FFVideoFormat${size}${name}` : undefined;
}

/**
 * FCPXML 1.11 (checked against Apple's DTD, see `test/timeline-export.test.ts`).
 *
 * resources: format r1 (the timeline), one format per other media size/rate, one asset per file.
 * spine, in the render's order:
 *   video clip  → <asset-clip ref offset name start duration>
 *   still       → <clip offset name duration><video ref offset="0s" start="0s" duration/></clip>
 *                 (the DTD allows no <metadata> in <video>, so the still is wrapped)
 *   no picture  → <gap offset name duration>
 * audio: connected <asset-clip lane="-n" audioRole> children of those, with <adjust-volume>
 * and <metadata>.
 */
export function buildFcpXml(model: TimelineModel, layout = layoutTimeline(model)): string {
  const { rate: timelineRate } = layout;
  const ft = (frames: number) => frameTime(frames, timelineRate);

  // Resources: formats and assets, ids in order of first use.
  const formats: XmlNode[] = [];
  const formatIds = new Map<string, string>();
  formats.push(node('format', {
    id: 'r1', name: fcpFormatName(model.format),
    frameDuration: frameDuration(timelineRate), width: model.format.width, height: model.format.height,
  }));
  formatIds.set(`${timelineRate.num}/${timelineRate.den}:${model.format.width}x${model.format.height}`, 'r1');
  const formatFor = (key: string, attrs: Attrs): string => {
    let id = formatIds.get(key);
    if (!id) {
      id = `r${formatIds.size + 1}`;
      formatIds.set(key, id);
      formats.push(node('format', { id, ...attrs }));
    }
    return id;
  };

  const assets: XmlNode[] = [];
  const assetIds = new Map<string, string>();
  const assetFor = (sourcePath: string, name: string, still: boolean): string => {
    const known = assetIds.get(sourcePath);
    if (known) return known;
    const id = `a${assetIds.size + 1}`;
    assetIds.set(sourcePath, id);
    const info = model.media.get(sourcePath);
    const attrs: Attrs = { id, name, start: '0s' };
    if (still) {
      attrs.duration = '0s';
      attrs.hasVideo = 1;
      attrs.format = formatFor(`still:${info?.width ?? 0}x${info?.height ?? 0}`,
        { name: 'FFVideoFormatRateUndefined', width: info?.width, height: info?.height });
      attrs.videoSources = 1;
    } else if (info?.hasVideo) {
      const rate = info.frameRate ?? timelineRate;
      const g = gcd(rate.num, rate.den) || 1;
      const numr = rate.num / g, den = rate.den / g;
      const frames = Math.round(info.duration * numr / den);
      attrs.duration = frames === 0 ? '0s' : `${frames * den}/${numr}s`;
      attrs.hasVideo = 1;
      attrs.format = formatFor(`${numr}/${den}:${info.width ?? 0}x${info.height ?? 0}`,
        { frameDuration: `${den}/${numr}s`, width: info.width, height: info.height });
      attrs.videoSources = 1;
    } else if (info) {
      const rate = info.audioRate ?? 48000;
      attrs.duration = `${Math.round(info.duration * rate)}/${rate}s`;
    }
    if (info?.hasAudio && !still) {
      attrs.hasAudio = 1;
      attrs.audioSources = 1;
      attrs.audioChannels = info.audioChannels ?? 2;
      attrs.audioRate = info.audioRate ?? 48000;
    }
    assets.push(node('asset', attrs, [node('media-rep', { kind: 'original-media', src: model.mediaSrc(sourcePath) })]));
    return id;
  };

  // Which spine item each audio clip hangs on.
  const firstOfShot = new Map<string, SpineItem>();
  for (const item of layout.spine) if (item.firstOfShot && !firstOfShot.has(item.seg.shot.id)) firstOfShot.set(item.seg.shot.id, item);
  const children = new Map<SpineItem | 'tail', AudioItem[]>();
  const attach = (parent: SpineItem | 'tail', clip: AudioItem) => children.set(parent, [...(children.get(parent) ?? []), clip]);
  for (const clip of layout.audio) {
    const parent = (clip.a.linked && clip.a.clip.linkedShotId ? firstOfShot.get(clip.a.clip.linkedShotId) : undefined)
      ?? layout.spine.find((s) => clip.startFrame >= s.startFrame && clip.startFrame < s.startFrame + s.frames)
      ?? 'tail';
    attach(parent, clip);
  }

  // Assets in the order the document uses them: picture first, then sound.
  const refs = new Map<SpineItem, string>();
  for (const item of layout.spine) {
    if (item.kind !== 'gap') refs.set(item, assetFor(item.seg.sourcePath, item.seg.asset?.filename ?? item.seg.shot.name, item.kind === 'still'));
  }
  const audioRefs = new Map<AudioItem, string>();
  for (const clip of layout.audio) {
    audioRefs.set(clip, assetFor(clip.a.sourcePath, clip.a.clip.originalName || clip.a.clip.filename || 'audio', false));
  }

  /** A connected audio clip. `parentStart`/`parentLocal`: the parent's place on the timeline
   * and the local time (its `start`) at that place. */
  const audioNode = (clip: AudioItem, parentStart: number, parentLocal: number): XmlNode => {
    const { a } = clip;
    const fades = clip.fadeInFrames > 0 || clip.fadeOutFrames > 0;
    return node('asset-clip', {
      ref: audioRefs.get(clip),
      lane: -a.lane,
      offset: ft(parentLocal + clip.startFrame - parentStart),
      name: a.clip.originalName || a.clip.filename || 'audio',
      start: ft(clip.srcStartFrame),
      duration: ft(clip.frames),
      enabled: a.muted ? 0 : undefined,
      audioRole: a.track?.name || undefined,
    }, [
      node('adjust-volume', { amount: gainToDb(a.gain) }, fades ? [
        node('param', { name: 'amount' }, [
          clip.fadeInFrames > 0 && node('fadeIn', { type: 'linear', duration: ft(clip.fadeInFrames) }),
          clip.fadeOutFrames > 0 && node('fadeOut', { type: 'linear', duration: ft(clip.fadeOutFrames) }),
        ]),
      ] : []),
      node('metadata', {}, [
        md('clipId', a.clip.id),
        md('trackId', a.track?.id),
        md('trackName', a.track?.name),
        md('trackPosition', a.track?.position),
        md('trackVolume', num(a.trackVolume)),
        md('clipVolume', num(a.clipVolume)),
        md('trackMuted', a.trackMuted),
        md('clipMuted', a.clipMuted),
        a.linked ? md('linkedShotId', a.clip.linkedShotId) : null,
        a.linked ? md('clipRelativeOffset', num(a.clip.clipRelativeOffset ?? 0)) : null,
        md('sourceTrackId', a.clip.sourceTrackId || undefined),
        md('takeGroupId', a.clip.takeGroupId || undefined),
        a.clip.takeGroupId ? md('takeActive', a.clip.takeActive === true) : null,
        // Speech made with a cloned voice says so.
        a.clip.clonedVoice ? md('clonedVoice', clonedVoiceNote(a.clip.clonedVoice)) : null,
        // The stored values in seconds: the element's times are rounded to whole frames.
        md('timelineOffset', num(a.offset)),
        md('startTime', num(a.clip.startTime)),
        md('endTime', num(a.clip.endTime)),
        md('fadeIn', num(a.clip.fadeIn ?? 0)),
        md('fadeOut', num(a.clip.fadeOut ?? 0)),
      ]),
    ]);
  };

  const spine: XmlNode[] = layout.spine.map((item) => {
    const { seg } = item;
    const local = item.kind === 'video' ? item.srcStartFrame : 0;
    const connected = (children.get(item) ?? []).map((c) => audioNode(c, item.startFrame, local));
    const note = !item.hold && seg.firstOfShot && seg.shot.description ? leaf('note', seg.shot.description) : null;
    const meta = node('metadata', {}, [
      md('shotId', seg.shot.id),
      md('sceneId', seg.scene.id),
      md('sceneName', seg.scene.name),
      seg.clip ? md('shotClipId', seg.clip.id) : null,
      seg.clip ? md('shotClipIndex', seg.clipIndex) : null,
      seg.clip?.name ? md('shotClipName', seg.clip.name) : null,
      // A video's own sound is part of the film: the render mixes it in at this level under the
      // picture (unless one render is asked to leave it out). Stated here, so an importer need
      // not infer it from the asset's `hasAudio`, and can put it on a track of its own.
      ...(item.kind === 'video' ? [
        md('videoAudio', !!model.media.get(seg.sourcePath)?.hasAudio),
        model.media.get(seg.sourcePath)?.hasAudio ? md('videoAudioVolume', VIDEO_AUDIO_VOLUME) : null,
      ] : []),
    ]);
    const common = { offset: ft(item.startFrame), name: seg.shot.name };
    if (item.kind === 'video') {
      return node('asset-clip', { ref: refs.get(item), ...common, start: ft(item.srcStartFrame), duration: ft(item.frames) },
        [note, ...connected, meta]);
    }
    if (item.kind === 'still') {
      return node('clip', { ...common, start: '0s', duration: ft(item.frames) }, [
        note,
        node('video', { ref: refs.get(item), offset: '0s', start: '0s', duration: ft(item.frames) }),
        ...connected, meta,
      ]);
    }
    return node('gap', { ...common, start: '0s', duration: ft(item.frames) }, [note, ...connected, meta]);
  });
  const tail = children.get('tail') ?? [];
  if (tail.length > 0) {
    // Sound that starts after the last picture hangs on a gap that runs to its end.
    spine.push(node('gap', { offset: ft(layout.pictureFrames), name: 'Audio', start: '0s', duration: ft(Math.max(1, layout.totalFrames - layout.pictureFrames)) },
      tail.map((c) => audioNode(c, layout.pictureFrames, 0))));
  }
  const sequenceFrames = tail.length > 0 ? Math.max(layout.totalFrames, layout.pictureFrames + 1) : layout.pictureFrames;

  const doc = node('fcpxml', { version: '1.11' }, [
    node('resources', {}, [...formats, ...assets]),
    node('library', {}, [
      node('event', { name: model.projectName }, [
        node('project', { name: model.projectName }, [
          node('sequence', { format: 'r1', duration: ft(sequenceFrames), tcStart: '0s', tcFormat: 'NDF', audioLayout: 'stereo', audioRate: '48k' }, [
            { tag: 'spine', children: spine },
            // Which project and story this is, so a sibling app that sends sound back names them.
            // The story only when the export is of one story.
            node('metadata', {}, [
              md('projectId', model.projectId),
              md('storyId', model.storyId ?? undefined),
              md('exportVersion', EXPORT_VERSION),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n${renderXml(doc, 0)}\n`;
}

// MARK: - FCP7 XML (xmeml) for DaVinci Resolve

/**
 * FCP7 XML. One video track with the picture; one audio track per Flimmer track, with the
 * clip's level (clip × track volume) as an Audio Levels filter and the track's mute as
 * `<enabled>FALSE</enabled>`. Every media file is defined once as a `<file>` with its
 * `pathurl`; later uses refer to it by id. Fades are not written. The timecode is non-drop
 * (`displayformat` NDF) at every rate.
 */
export function buildDavinciXml(model: TimelineModel, layout = layoutTimeline(model)): string {
  const { rate: timelineRate } = layout;
  // xmeml has no rationals: 23.976 is timebase 24 with ntsc TRUE (24 × 1000/1001).
  const rate = () => node('rate', {}, [leaf('timebase', timebase(timelineRate)), leaf('ntsc', isNtsc(timelineRate) ? 'TRUE' : 'FALSE')]);
  const mediaFramesOf = (seconds: number) => wholeFrames(seconds, timelineRate);
  const defined = new Map<string, string>();
  const fileNode = (sourcePath: string, name: string, clipFrames: number): XmlNode => {
    const known = defined.get(sourcePath);
    if (known) return node('file', { id: known });
    const id = `file-${defined.size + 1}`;
    defined.set(sourcePath, id);
    const info = model.media.get(sourcePath);
    const frames = info && info.duration > 0 ? mediaFramesOf(info.duration) : clipFrames;
    const media: XmlNode[] = [];
    if (!info || info.hasVideo) {
      media.push(node('video', {}, [
        leaf('duration', frames),
        node('samplecharacteristics', {}, [leaf('width', info?.width ?? model.format.width), leaf('height', info?.height ?? model.format.height)]),
      ]));
    }
    if (info?.hasAudio) {
      media.push(node('audio', {}, [
        node('samplecharacteristics', {}, [leaf('depth', 16), leaf('samplerate', info.audioRate ?? 48000)]),
        leaf('channelcount', info.audioChannels ?? 2),
      ]));
    }
    return node('file', { id }, [
      leaf('name', name), leaf('pathurl', model.mediaSrc(sourcePath)), rate(), leaf('duration', frames),
      { tag: 'media', children: media },
    ]);
  };

  let n = 0;
  const videoItems = layout.spine.filter((item) => item.kind !== 'gap').map((item) => {
    const { seg } = item;
    const info = model.media.get(seg.sourcePath);
    const mediaFrames = item.kind === 'video' && info && info.duration > 0 ? mediaFramesOf(info.duration) : item.frames;
    return node('clipitem', { id: `clipitem-${++n}` }, [
      leaf('name', seg.shot.name), leaf('enabled', 'TRUE'), leaf('duration', mediaFrames), rate(),
      leaf('start', item.startFrame), leaf('end', item.startFrame + item.frames),
      leaf('in', item.srcStartFrame), leaf('out', item.srcStartFrame + item.frames),
      fileNode(seg.sourcePath, seg.asset?.filename ?? seg.shot.name, item.frames),
      node('logginginfo', {}, [leaf('description', seg.shot.description ?? ''), leaf('scene', seg.scene.name)]),
    ]);
  });

  const lanes = [...new Set(layout.audio.map((c) => c.a.lane))].sort((a, b) => a - b);
  const maxLane = lanes.length > 0 ? lanes[lanes.length - 1] : 0;
  const audioTracks: XmlNode[] = [];
  for (let lane = 1; lane <= maxLane; lane++) {
    const clips = layout.audio.filter((c) => c.a.lane === lane).sort((a, b) => a.startFrame - b.startFrame);
    const muted = clips.length > 0 && clips.every((c) => c.a.trackMuted);
    audioTracks.push(node('track', {}, [
      ...clips.map((clip) => {
        const info = model.media.get(clip.a.sourcePath);
        const name = clip.a.clip.originalName || clip.a.clip.filename || 'audio';
        const mediaFrames = info && info.duration > 0 ? mediaFramesOf(info.duration) : clip.srcStartFrame + clip.frames;
        return node('clipitem', { id: `clipitem-${++n}` }, [
          leaf('name', name), leaf('enabled', clip.a.clipMuted ? 'FALSE' : 'TRUE'), leaf('duration', mediaFrames), rate(),
          leaf('start', clip.startFrame), leaf('end', clip.startFrame + clip.frames),
          leaf('in', clip.srcStartFrame), leaf('out', clip.srcStartFrame + clip.frames),
          fileNode(clip.a.sourcePath, name, clip.frames),
          node('sourcetrack', {}, [leaf('mediatype', 'audio'), leaf('trackindex', 1)]),
          // A take group's member (collapsed takes): its group and whether it is the active take,
          // as the clip's comments (xmeml has no metadata of its own). Its sound is `enabled`.
          // Speech made with a cloned voice (rule 9) says so in the first master comment.
          clip.a.clip.takeGroupId || clip.a.clip.clonedVoice ? node('comments', {}, [
            clip.a.clip.clonedVoice ? leaf('mastercomment1', `${MD_PREFIX}clonedVoice=${clonedVoiceNote(clip.a.clip.clonedVoice)}`) : null,
            clip.a.clip.takeGroupId ? leaf('clipcommenta', `${MD_PREFIX}takeGroupId=${clip.a.clip.takeGroupId}`) : null,
            clip.a.clip.takeGroupId ? leaf('clipcommentb', `${MD_PREFIX}takeActive=${clip.a.clip.takeActive === true ? 1 : 0}`) : null,
          ]) : null,
          node('filter', {}, [node('effect', {}, [
            leaf('name', 'Audio Levels'), leaf('effectid', 'audiolevels'), leaf('effectcategory', 'audiolevels'),
            leaf('effecttype', 'audiolevels'), leaf('mediatype', 'audio'),
            node('parameter', {}, [
              leaf('parameterid', 'level'), leaf('name', 'Level'), leaf('valuemin', 0), leaf('valuemax', 3.98109),
              leaf('value', num(clip.a.gain)),
            ]),
          ])]),
        ]);
      }),
      leaf('enabled', muted ? 'FALSE' : 'TRUE'), leaf('locked', 'FALSE'),
    ]));
  }

  const doc = node('xmeml', { version: '5' }, [
    node('sequence', { id: 'sequence-1' }, [
      leaf('name', model.projectName),
      leaf('duration', layout.totalFrames),
      rate(),
      node('timecode', {}, [rate(), leaf('string', '00:00:00:00'), leaf('frame', 0), leaf('displayformat', 'NDF')]),
      node('media', {}, [
        node('video', {}, [
          node('format', {}, [node('samplecharacteristics', {}, [
            rate(), leaf('width', model.format.width), leaf('height', model.format.height), leaf('pixelaspectratio', 'square'),
          ])]),
          node('track', {}, [...videoItems, leaf('enabled', 'TRUE'), leaf('locked', 'FALSE')]),
        ]),
        node('audio', {}, [
          leaf('numOutputChannels', 2),
          node('format', {}, [node('samplecharacteristics', {}, [leaf('depth', 16), leaf('samplerate', 48000)])]),
          ...audioTracks,
        ]),
      ]),
    ]),
  ]);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n${renderXml(doc, 0)}\n`;
}

// MARK: - EDL (CMX3600)

/**
 * A CMX3600 EDL of the picture: one cut per clip on track V, in the render's order. The
 * format carries cuts only, so there is no audio, volume, fade or track here. Reel `AX`
 * (the source is named in `* FROM CLIP NAME` / `* SOURCE FILE`), `BL` for black.
 *
 * Timecode is NON-DROP at every rate, and the header says so: frames are counted 24 to the
 * second at 23.976 and 30 at 29.97, so an hour of timecode is 3.6 s longer than an hour on the
 * clock. Drop-frame timecode is never written. An EDL cannot name its frame rate, so at an
 * NTSC rate a comment line under the header does.
 */
export function buildEdl(model: TimelineModel, layout = layoutTimeline(model)): string {
  const fps = layout.rate;
  const lines: string[] = [`TITLE: ${flattenLine(model.projectName)}`, 'FCM: NON-DROP FRAME'];
  if (isNtsc(fps)) {
    lines.push(`* FRAME RATE: ${rateLabel(fps)} (${fps.num}/${fps.den}). NON-DROP TIMECODE COUNTING ${timebase(fps)} FRAMES PER SECOND`);
  }
  lines.push('');
  layout.spine.forEach((item, i) => {
    const { seg } = item;
    const reel = item.kind === 'gap' ? 'BL' : 'AX';
    const srcIn = item.kind === 'video' ? item.srcStartFrame : 0;
    lines.push(`${pad(i + 1, 3)}  ${reel.padEnd(8)} V     C        ${framesToTC(srcIn, fps)} ${framesToTC(srcIn + item.frames, fps)} ${framesToTC(item.startFrame, fps)} ${framesToTC(item.startFrame + item.frames, fps)}`);
    const clipName = seg.clip?.name && (seg.shot.clips?.length ?? 0) > 1 ? ` / ${seg.clip.name}` : '';
    lines.push(`* FROM CLIP NAME: ${flattenLine(seg.shot.name + clipName)}`);
    if (item.kind !== 'gap' && seg.asset) lines.push(`* SOURCE FILE: ${flattenLine(seg.asset.filename)}`);
    if (item.kind === 'still' && seg.firstFrameOfAnimation) lines.push('* STILL: THE FIRST FRAME OF AN ANIMATED PICTURE');
    const comment = flattenLine(seg.shot.description ?? '');
    if (comment && seg.firstOfShot && !item.hold) lines.push(`* COMMENT: ${comment}`);
    lines.push('');
  });
  return lines.join('\n');
}

// MARK: - CSV and JSON

interface ShotRow { shot: ShotInput; scene: SceneInput; startFrame: number; frames: number; first: PictureSegment }

/** The shots in timeline order with their place on the frame grid. */
function shotRows(layout: Layout, model: TimelineModel): ShotRow[] {
  const rows: ShotRow[] = [];
  const byShot = new Map<string, ShotRow>();
  model.picture.segments.forEach((seg, i) => {
    const placed = layout.segmentFrames[i];
    const row = byShot.get(seg.shot.id);
    if (row) { row.frames += placed.frames; return; }
    const made = { shot: seg.shot, scene: seg.scene, startFrame: placed.startFrame, frames: placed.frames, first: seg };
    byShot.set(seg.shot.id, made);
    rows.push(made);
  });
  return rows;
}

const csvLine = (cells: Array<string | number>) => cells.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',');

/**
 * Two tables in one file: the shot list in timeline order, then (after an empty line and a
 * line `Audio`) the audio clips. Times are seconds on the frame grid.
 */
export function buildCsv(model: TimelineModel, layout = layoutTimeline(model)): string {
  const s = (frames: number) => num(frameSeconds(frames, layout.rate));
  const lines = [csvLine(['Scene', 'Shot#', 'Name', 'Description', 'Dialogue', 'Status', 'Shot Type', 'Camera Movement', 'Duration', 'Start'])];
  shotRows(layout, model).forEach((row, i) => {
    lines.push(csvLine([
      row.scene.name, i + 1, row.shot.name, row.shot.description || '', row.shot.dialogue || '', row.shot.status || '',
      row.shot.shotType || '', row.shot.cameraMovement || '', s(row.frames), s(row.startFrame),
    ]));
  });
  if (layout.audio.length > 0) {
    const shotNames = new Map(model.picture.segments.map((seg) => [seg.shot.id, seg.shot.name]));
    lines.push('', csvLine(['Audio']));
    lines.push(csvLine(['Track', 'Track#', 'Clip', 'Start', 'Duration', 'Source In', 'Source Out', 'Clip Volume', 'Track Volume', 'Muted', 'Fade In', 'Fade Out', 'Linked Shot', 'File', 'Take Group', 'Active Take', 'Cloned Voice']));
    for (const clip of layout.audio) {
      const { a } = clip;
      lines.push(csvLine([
        a.track?.name ?? '', a.lane, a.clip.originalName || a.clip.filename || '', s(clip.startFrame), s(clip.frames),
        s(clip.srcStartFrame), s(clip.srcStartFrame + clip.frames), num(a.clipVolume), num(a.trackVolume), a.muted ? 'yes' : 'no',
        s(clip.fadeInFrames), s(clip.fadeOutFrames), a.linked ? shotNames.get(a.clip.linkedShotId!) ?? '' : '',
        a.sourcePath.split('/').pop() ?? '',
        a.clip.takeGroupId ?? '', a.clip.takeGroupId ? (a.clip.takeActive === true ? 'yes' : 'no') : '',
        a.clip.clonedVoice ? clonedVoiceNote(a.clip.clonedVoice) : '',
      ]));
    }
  }
  return lines.join('\n');
}

/** The shot list as JSON (batch export). `exportedAt` is passed in so the output is testable. */
export function buildJson(model: TimelineModel, exportedAt: string, layout = layoutTimeline(model)): string {
  const { rate } = layout;
  const seconds = (frames: number) => frameSeconds(frames, rate);
  return JSON.stringify({
    project: model.projectName,
    exportedAt,
    // `fps` is for reading (24, 23.976); `frameRate` is the exact rate.
    fps: rate.den === 1 ? rate.num : Number(rateLabel(rate)),
    frameRate: { num: rate.num, den: rate.den },
    shots: shotRows(layout, model).map((row, i) => ({
      index: i + 1,
      scene: row.scene.name,
      name: row.shot.name,
      description: row.shot.description ?? null,
      dialogue: row.shot.dialogue ?? null,
      status: row.shot.status ?? null,
      shotType: row.shot.shotType ?? null,
      cameraMovement: row.shot.cameraMovement ?? null,
      start: seconds(row.startFrame),
      duration: seconds(row.frames),
      thumbnailUrl: row.first.asset?.url ?? null,
    })),
    audio: layout.audio.map((clip) => ({
      track: clip.a.track?.name ?? null,
      name: clip.a.clip.originalName ?? null,
      start: seconds(clip.startFrame),
      duration: seconds(clip.frames),
      sourceIn: seconds(clip.srcStartFrame),
      volume: clip.a.gain,
      muted: clip.a.muted,
      clipMuted: clip.a.clipMuted,
      linkedShotId: clip.a.linked ? clip.a.clip.linkedShotId : null,
      takeGroupId: clip.a.clip.takeGroupId ?? null,
      takeActive: clip.a.clip.takeGroupId ? clip.a.clip.takeActive === true : null,
      clonedVoice: clip.a.clip.clonedVoice ? { ...clip.a.clip.clonedVoice, note: clonedVoiceNote(clip.a.clip.clonedVoice) } : null,
    })),
  }, null, 2);
}

export interface BuiltExport { content: string; extension: string; mimeType: string; suffix: string }

/** One export by format name, or null for a format that is not made here (pdf, png_sequence). */
export function buildExport(format: string, model: TimelineModel): BuiltExport | null {
  switch (format) {
    case 'fcpxml': return { content: buildFcpXml(model), extension: 'fcpxml', mimeType: 'application/xml', suffix: '.fcpxml' };
    case 'edl': return { content: buildEdl(model), extension: 'edl', mimeType: 'text/plain; charset=utf-8', suffix: '.edl' };
    case 'davinci': return { content: buildDavinciXml(model), extension: 'xml', mimeType: 'application/xml', suffix: '_resolve.xml' };
    case 'csv': return { content: buildCsv(model), extension: 'csv', mimeType: 'text/csv; charset=utf-8', suffix: '_shots.csv' };
    case 'json': return { content: buildJson(model, new Date().toISOString()), extension: 'json', mimeType: 'application/json', suffix: '.json' };
    default: return null;
  }
}
