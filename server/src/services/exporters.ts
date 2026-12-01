/**
 * Reads a project's timeline from the database for the render and the editorial exports.
 * The rules live in `lib/timeline-export.ts` (pure); this file only fetches rows, probes the
 * media files and packages an export with its media.
 */
import { mediaBinary, guardedArgs } from './ffmpeg-exec.js';
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { basename } from 'path';
import { pathToFileURL } from 'url';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { stories, scenes, shots } from '../db/schema.js';
import { activeScene, activeShot, activeStory } from '../db/active.js';
import { StoredMediaGate, type MediaCaller } from '../lib/own-media.js';
import { listTracks } from './timeline-tracks.js';
import { getAudioTracks } from '../routes/audio.js';
import { projectFormat } from '../lib/frame-rate.js';
import { STANDALONE } from '../lib/runtime.js';
import {
  buildFcpXml, orderTimelineScenes, planAudio, planPicture,
  type MediaInfo, type PicturePlan, type SceneInput, type ShotInput, type TimelineFormat, type TimelineModel,
} from '../lib/timeline-export.js';
import { stillForFilm } from './still-frame.js';
import type { ZipEntry } from '../lib/zip.js';

export { buildExport, contentDisposition, exportFileName } from '../lib/timeline-export.js';

export interface TimelineScope {
  /** Only these scenes (still in timeline order). */
  sceneIds?: string[];
  /** Only this story. */
  storyId?: string;
}

export interface TimelineRows {
  storyCount: number;
  /** Story by story (sortOrder, ties in creation order), each story's scenes by sortOrder. */
  scenes: Array<SceneInput & { storyId: string }>;
  /** The scenes' shots that are not deleted, with clips, takes and assets. */
  shots: ShotInput[];
}

/** The rows of a project's timeline: the same query for the render and every export. */
export async function loadTimelineRows(projectId: string, scope: TimelineScope = {}): Promise<TimelineRows> {
  const storyRows = await db.select({ id: stories.id, sortOrder: stories.sortOrder, createdAt: stories.createdAt }).from(stories)
    .where(scope.storyId ? and(eq(stories.projectId, projectId), eq(stories.id, scope.storyId), activeStory) : and(eq(stories.projectId, projectId), activeStory));
  if (storyRows.length === 0) return { storyCount: 0, scenes: [], shots: [] };

  // The order is decided in one place, not by the database: `orderTimelineScenes`.
  const sceneRows = orderTimelineScenes(storyRows, await db
    .select({ id: scenes.id, name: scenes.name, sortOrder: scenes.sortOrder, storyId: scenes.storyId, createdAt: scenes.createdAt })
    .from(scenes)
    .where(and(inArray(scenes.storyId, storyRows.map((s) => s.id)), activeScene)), scope.sceneIds);
  if (sceneRows.length === 0) return { storyCount: storyRows.length, scenes: [], shots: [] };

  // No order asked for here either: `planPicture` puts each scene's shots in the one shot
  // order, and picks a take by version when none is selected.
  const shotRows = await db.query.shots.findMany({
    where: and(inArray(shots.sceneId, sceneRows.map((s) => s.id)), activeShot),
    with: {
      clips: { with: { takes: { with: { asset: true } } } },
      takes: { with: { asset: true } },
    },
  });
  return { storyCount: storyRows.length, scenes: sceneRows, shots: shotRows as ShotInput[] };
}

/** The picture of a project's timeline (what the render concatenates). */
export async function loadPicture(projectId: string, scope: TimelineScope, caller: MediaCaller, also: unknown[] = []): Promise<{ rows: TimelineRows; picture: PicturePlan; gate: StoredMediaGate }> {
  const rows = await loadTimelineRows(projectId, scope);
  // The stored pictures and films, for the user who asks: only their own files are read
  // (lib/own-media.ts `StoredMediaGate`); one that is not is left out like a missing one,
  // and counted (`gate.skipped`).
  const gate = await StoredMediaGate.of(caller, rows.shots, also);
  const picture = planPicture(rows.scenes, rows.shots, gate.resolve);
  await useFirstFrames(picture);
  return { rows, picture, gate };
}

/**
 * An animated GIF or PNG as a still: the film shows its first frame (services/still-frame.ts).
 * The segment's file becomes that frame, for the render and for every export alike.
 */
export async function useFirstFrames(picture: PicturePlan): Promise<void> {
  const stills = new Map<string, { path: string; animated: boolean }>();
  for (const seg of picture.segments) {
    if (seg.kind !== 'image') continue;
    if (!stills.has(seg.sourcePath)) stills.set(seg.sourcePath, await stillForFilm(seg.sourcePath));
    const still = stills.get(seg.sourcePath)!;
    seg.sourcePath = still.path;
    if (still.animated) seg.firstFrameOfAnimation = true;
  }
}

/** What ffprobe knows about a file, or null (missing file, not media). */
export function probeMedia(filePath: string): Promise<MediaInfo | null> {
  return new Promise((resolve) => {
    if (!existsSync(filePath)) { resolve(null); return; }
    // Local mode without ffmpeg: nothing to ask. The export then uses the stored lengths.
    let ffprobe: string;
    try { ffprobe = mediaBinary('ffprobe'); } catch { resolve(null); return; }
    const proc = spawn(ffprobe, guardedArgs('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate,channels,sample_rate',
      '-of', 'json', filePath,
    ]));
    let out = '';
    const timer = setTimeout(() => proc.kill(), 15000);
    proc.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) { resolve(null); return; }
      try { resolve(parseProbe(JSON.parse(out))); } catch { resolve(null); }
    });
  });
}

/** ffprobe's JSON as `MediaInfo`. */
export function parseProbe(json: { format?: { duration?: string }; streams?: Array<Record<string, unknown>> }): MediaInfo | null {
  const streams = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  if (!video && !audio) return null;
  const duration = Number(json.format?.duration);
  const info: MediaInfo = { duration: Number.isFinite(duration) && duration > 0 ? duration : 0, hasVideo: !!video, hasAudio: !!audio };
  if (video) {
    if (Number(video.width) > 0) info.width = Number(video.width);
    if (Number(video.height) > 0) info.height = Number(video.height);
    const [n, d] = String(video.r_frame_rate ?? '').split('/').map(Number);
    if (n > 0 && d > 0) info.frameRate = { num: n, den: d };
  }
  if (audio) {
    if (Number(audio.channels) > 0) info.audioChannels = Number(audio.channels);
    if (Number(audio.sample_rate) > 0) info.audioRate = Number(audio.sample_rate);
  }
  return info;
}

/** A local file as a `file://` URL. */
export const fileUrl = (sourcePath: string) => pathToFileURL(sourcePath).href;

/**
 * The names the media files of one export get in a `media/` folder: the file's own name, with
 * `-2`, `-3` … when two files in different folders share one. One namer per export; the plain
 * files and the package use the same one, so they name every file alike.
 */
export function mediaNamer(): { nameFor: (sourcePath: string) => string; names: Map<string, string> } {
  const names = new Map<string, string>();
  const used = new Set<string>();
  const nameFor = (sourcePath: string): string => {
    let name = names.get(sourcePath);
    if (!name) {
      const base = basename(sourcePath);
      name = base;
      for (let i = 2; used.has(name); i++) name = base.replace(/(\.[^.]*)?$/, `-${i}$1`);
      used.add(name);
      names.set(sourcePath, name);
    }
    return name;
  };
  return { nameFor, names };
}

/**
 * How a plain export (FCPXML, DaVinci XML: a file the user saves and may pass on) names its
 * media.
 *
 * A SERVER NEVER WRITES ITS OWN FOLDERS INTO A FILE A USER TAKES AWAY: the path of the uploads
 * folder says how the server is set up, and means nothing on the user's Mac. So in server mode
 * a media file is `media/<name>`, relative to the export, exactly as the package writes it:
 * the file expects its media in a folder `media` beside it, and the package is that file with
 * the folder filled.
 * In local mode (the helper on the user's own Mac) the files ARE on that Mac, in the app's own
 * library, so the plain export keeps `file://` paths and opens in an editor without relinking.
 */
export function plainMediaSrc(standalone: boolean = STANDALONE): (sourcePath: string) => string {
  if (standalone) return fileUrl;
  const { nameFor } = mediaNamer();
  return (sourcePath) => `media/${encodeURIComponent(nameFor(sourcePath))}`;
}

export interface TimelineOptions extends TimelineScope {
  /** What the request overrides; the rest is the project's format. */
  format?: Partial<TimelineFormat>;
}

/** The project as an export needs it: its name and its format columns. */
export interface TimelineProject {
  id: string;
  name: string;
  fpsNum?: number | null;
  fpsDen?: number | null;
  frameWidth?: number | null;
  frameHeight?: number | null;
}

/** The format of a render or an export: the project's, except what the request overrides. */
export function timelineFormat(project: Omit<TimelineProject, 'id' | 'name'>, override: Partial<TimelineFormat> = {}): TimelineFormat {
  const own = projectFormat(project);
  return { rate: override.rate ?? own.rate, width: override.width ?? own.width, height: override.height ?? own.height };
}

/** Everything an export needs: picture, audio, media facts, in the project's format. */
export async function gatherTimeline(project: TimelineProject, options: TimelineOptions, caller: MediaCaller): Promise<TimelineModel> {
  const projectId = project.id;
  const [clips, tracks] = [await getAudioTracks(projectId), await listTracks(projectId)];
  const { rows, picture, gate } = await loadPicture(projectId, options, caller, clips);
  const audio = planAudio({
    clips, tracks,
    shotStarts: picture.shotStarts,
    sceneIds: new Set(rows.scenes.map((s) => s.id)),
    resolvePath: gate.resolve,
  });

  const stills = new Set(picture.segments.filter((s) => s.kind === 'image').map((s) => s.sourcePath));
  const paths = new Set([...picture.segments.filter((s) => s.kind !== 'black').map((s) => s.sourcePath), ...audio.map((a) => a.sourcePath)]);
  const media = new Map<string, MediaInfo>();
  // A few ffprobe processes at a time, however many files the project has.
  const queue = [...paths];
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, async () => {
    for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
      const info = await probeMedia(path);
      if (info) media.set(path, stills.has(path) ? { ...info, duration: 0, hasAudio: false, frameRate: undefined } : info);
    }
  }));
  // A still that could not be probed still has its size in the database.
  for (const seg of picture.segments) {
    if (seg.kind === 'image' && !media.has(seg.sourcePath) && seg.asset?.width && seg.asset.height) {
      media.set(seg.sourcePath, { duration: 0, hasVideo: true, hasAudio: false, width: seg.asset.width, height: seg.asset.height });
    }
  }

  // The one story the export is of: the one asked for, or the one all its scenes are in.
  const stories = new Set(rows.scenes.map((s) => s.storyId));
  const storyId = options.storyId ?? (stories.size === 1 ? [...stories][0] : null);
  return {
    projectName: project.name,
    projectId,
    storyId,
    format: timelineFormat(project, options.format),
    picture, audio, media,
    mediaSrc: plainMediaSrc(),
    skippedMedia: gate.skipped.size,
  };
}

/**
 * The FCPXML with its media: `<name>.fcpxml` next to a `media/` folder, the FCPXML's
 * `src` values relative (`media/<file>`), so the folder opens on another machine.
 * Files that are not on disk are listed in `missing-media.txt` and left out, with the shots
 * they belong to (`affectedShots`: the pre-flight's lines).
 */
export function packageEntries(model: TimelineModel, fcpxmlName: string, affectedShots: string[] = [], subtitles?: string): { entries: ZipEntry[]; missing: string[] } {
  const { nameFor, names } = mediaNamer();
  const xml = buildFcpXml({ ...model, mediaSrc: (p) => `media/${encodeURIComponent(nameFor(p))}` });
  const entries: ZipEntry[] = [{ name: fcpxmlName, data: Buffer.from(xml, 'utf8') }];
  // The story's subtitles beside the FCPXML, by the same name (routes/export.ts checks them).
  if (subtitles && subtitles.trim()) entries.push({ name: fcpxmlName.replace(/\.fcpxml$/i, '') + '.srt', data: Buffer.from(subtitles, 'utf8') });
  const missing: string[] = [];
  for (const [sourcePath, name] of names) {
    if (existsSync(sourcePath)) entries.push({ name: `media/${name}`, path: sourcePath });
    else missing.push(name);
  }
  // The package's own manifest of what it lacks: the files, and (services/export-preflight.ts
  // `manifestLines`) the shots they belong to. Never a package that is silently short.
  if (missing.length > 0 || affectedShots.length > 0) {
    const files = missing.length > 0 ? `Not on the server when the package was made:\n${missing.join('\n')}\n` : '';
    const shots = affectedShots.length > 0 ? `${files ? '\n' : ''}${affectedShots.join('\n')}\n` : '';
    entries.push({ name: 'missing-media.txt', data: Buffer.from(files + shots, 'utf8') });
  }
  return { entries, missing };
}
