/**
 * Writes a project package (services/project-package/format.ts) for one project.
 *
 * What is in it: the project with its format, its stories, scenes, shots, clips and takes,
 * the metadata of its assets, the canvas (nodes and how they come from one another), the
 * screenplays (their Yjs documents as stored), the timeline's tracks and audio clips, the
 * workspace's own export presets, and the library (characters, locations and props with their
 * looks), plus every media file all of that refers to, once each.
 *
 * What is never in it: members and every other person (ids, names, e-mail addresses; an
 * account's address in a text is taken out), comments (also their anchors in a screenplay),
 * chat, share links, API keys and every other setting, the trash, the generation history and
 * every provider's ids, absolute paths and server addresses. What was left out is counted in
 * the manifest's `omitted`, so that nothing is lost without a word.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { db } from '../../db/index.js';
import {
  projects, stories, scenes, shots, clips, takes, assets, canvasObjects, scripts, timelineTracks,
  audioTracks, exportPresets, projectMembers, workspaceMembers, users, comments, projectChatMessages, transcripts,
  shareLinks, generationLog, scriptVersions, scriptComments, characters, locations, props, entityStates,
  sceneCharacters, sceneLocations, sceneProps,
} from '../../db/schema.js';
import { activeAsset, activeScene, activeShot, activeStory } from '../../db/active.js';
import { UPLOADS_ROOT, uploadsFileForPath } from '../../lib/paths.js';
import { StoredMediaGate, type MediaCaller } from '../../lib/own-media.js';
import { uploadsRelative } from '../../local/media-check.js';
import { crc32, planZip, writeZip, type ZipEntry } from '../../lib/zip.js';
import { readMigrations } from '../../db/migrate.js';
import { SERVER_VERSION } from '../../lib/server-info.js';
import { flushLiveScript } from '../../yjs/restore-live.js';
import { clonedVoiceOf } from '../../lib/cloned-voice.js';
import { packageScriptName } from '../../lib/script-name.js';
import {
  FORMAT_VERSION, PACKAGE_FORMAT, HEAD_BYTES, LIBRARY_KINDS, MEDIA_TYPES, ZIP_LIMIT, documentCounts, extensionOf, looksLike,
  mediaRef, projectDocumentSchema, type Library, type Manifest, type ManifestMedia, type ProjectDocument,
} from './format.js';
import { packageTestHooks, progress, requireSpace, stagingDir, stagingPath, type PackageJob } from './jobs.js';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const UUID_ALL = new RegExp(UUID.source, 'gi');
/** A whole value that is a UUID (and so can be asked for in a uuid column). */
const UUID_ONLY = new RegExp(`^${UUID.source}$`, 'i');
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Keys of a canvas node's data or an asset's metadata that are never exported: who did it,
 * which generation and which provider's job it came from, and anything secret. */
const PERSONAL_OR_PROVIDER_KEY = [
  /^(created|generated|edited|uploaded|updated|deleted|assigned|requested|owner|author|user)(By|ById|ByName|Id|Name|Email)?$/i,
  /(^|[^a-z])(user|owner|author|member)_?(id|name|email)$/i,
  /request_?id|job_?id|prediction_?id|task_?id|generation_?id|provider|webhook|status_?url|response_?url|cancel_?url/i,
  /e-?mail|token|secret|api_?key|password|session|cookie|credential|authorization/i,
];
const isPrivateKey = (key: string) => PERSONAL_OR_PROVIDER_KEY.some((re) => re.test(key));

/** Keys whose value is the user's own words: kept as they are (only an account's address is taken out). */
const TEXT_KEYS = new Set(['text', 'label', 'description', 'prompt', 'negativePrompt', 'notes', 'name', 'title', 'groupLabel',
  'content', 'caption', 'aiDescription', 'aiKeywords', 'originalName', 'filename', 'dialogue']);

/** What an asset's metadata keeps: content, never history. Anything else is left out. */
const ASSET_METADATA_KEYS = new Set(['prompt', 'negativePrompt', 'model', 'seed', 'width', 'height', 'duration', 'fps',
  'aspectRatio', 'stylePreset', 'aiDescription', 'aiKeywords', 'animated', 'scale', 'upscaleScale', 'upscaled', 'editedIn',
  'name', 'mode', 'resolution', 'strength', 'guidance', 'steps', 'numFrames', 'loop', 'kind', 'format', 'codec', 'hasAudio']);

interface MediaFile { rel: string; file: string; sha256: string; crc: number; size: number; extension: string; contentType: string }

/** Every own file the project refers to, read once, named by its content. */
class MediaCollector {
  private byRel = new Map<string, MediaFile | null>();
  readonly files = new Map<string, MediaFile>();
  missing = 0;
  unsupported = 0;
  /** Files the rows name that are not the packaging user's: never read, counted. */
  notYours = 0;
  /** Whose the stored files are, for the user who packages (set once the rows are read). */
  gate: StoredMediaGate | null = null;

  /** The package reference for `value` when it names one of the server's own files; null when
   * it does but the file cannot travel (missing, of a kind a package does not carry); undefined
   * when it is no own file at all. */
  async ref(value: unknown): Promise<string | null | undefined> {
    const rel = uploadsRelative(value, UPLOADS_ROOT);
    if (!rel) return undefined;
    // A stored path is not trusted because it is stored: only the user's own files travel.
    if (!this.gate?.reaches(value)) { this.notYours++; return null; }
    if (!this.byRel.has(rel)) this.byRel.set(rel, await this.read(rel));
    const media = this.byRel.get(rel);
    return media ? mediaRef(media.sha256, media.extension) : null;
  }

  private async read(rel: string): Promise<MediaFile | null> {
    const file = uploadsFileForPath(`/uploads/${rel.split(path.sep).join('/')}`);
    const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
    if (!file || !stat?.isFile() || stat.size === 0) { this.missing++; return null; }
    const extension = extensionOf(rel);
    const type = MEDIA_TYPES[extension];
    if (!type || stat.size >= ZIP_LIMIT) { this.unsupported++; return null; }
    const hash = createHash('sha256');
    let crc = 0;
    let size = 0;
    const head: Buffer[] = [];
    for await (const piece of fs.createReadStream(file)) {
      const chunk = piece as Buffer;
      if (size < HEAD_BYTES) head.push(chunk.subarray(0, HEAD_BYTES - size));
      size += chunk.length;
      crc = crc32(chunk, crc);
      hash.update(chunk);
    }
    if (!looksLike(extension, Buffer.concat(head))) { this.unsupported++; return null; }
    const media: MediaFile = { rel, file, sha256: hash.digest('hex'), crc: crc >>> 0, size, extension, contentType: type.contentType };
    this.files.set(media.sha256 + '.' + extension, media);
    return media;
  }
}

/** Rows in a stable order: by the given keys, then by when they were made, then by id. An
 * import makes its rows in the package's order (one millisecond apart), so a package exported
 * again from the imported project has the same order and the same local ids. */
function ordered<T extends { id: string; createdAt: Date }>(rows: T[], ...keys: ((row: T) => number | string | null)[]): T[] {
  return [...rows].sort((a, b) => {
    for (const key of keys) {
      const x = key(a) ?? 0, y = key(b) ?? 0;
      if (x < y) return -1;
      if (x > y) return 1;
    }
    return a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

/** Local ids `<kind>-1…` for rows in order. */
function localIds<T extends { id: string }>(kind: string, rows: T[]): Map<string, string> {
  return new Map(rows.map((row, i) => [row.id, `${kind}-${i + 1}`]));
}

/** A screenplay's ProseMirror JSON without comment marks. */
function withoutCommentMarksJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCommentMarksJson);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'marks' && Array.isArray(v)) {
      const kept = v.filter((m) => !(m && typeof m === 'object' && (m as { type?: unknown }).type === 'comment'));
      if (kept.length) out[key] = kept.map(withoutCommentMarksJson);
    } else out[key] = withoutCommentMarksJson(v);
  }
  return out;
}

/** A Yjs document (base64) without the comment marks in its text. Unchanged when it has none:
 * the document is exported as it is stored. */
export function withoutCommentMarks(base64: string | null): string | null {
  if (!base64) return base64;
  const doc = new Y.Doc();
  try { Y.applyUpdate(doc, new Uint8Array(Buffer.from(base64, 'base64'))); } catch { return base64; }
  let changed = false;
  const visit = (node: unknown) => {
    if (node instanceof Y.XmlText) {
      let at = 0;
      for (const op of node.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
        const length = typeof op.insert === 'string' ? op.insert.length : 1;
        if (op.attributes && 'comment' in op.attributes) { node.format(at, length, { comment: null }); changed = true; }
        at += length;
      }
    } else if (node instanceof Y.XmlElement || node instanceof Y.XmlFragment) {
      if (node instanceof Y.XmlElement && node.getAttribute('commentId') !== undefined) { node.removeAttribute('commentId'); changed = true; }
      for (const child of node.toArray()) visit(child);
    }
  };
  doc.transact(() => {
    for (const name of [...doc.share.keys()]) {
      try { visit(doc.getXmlFragment(name)); } catch { /* a shared type of another kind: no text marks */ }
    }
  });
  return changed ? Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64') : base64;
}

/** Takes the accounts' e-mail addresses out of every string, at any depth. */
function withoutAddresses<T>(value: T, addresses: ReadonlySet<string>): T {
  const clean = (s: string) => s.replace(EMAIL, (m) => (addresses.has(m.toLowerCase()) ? '' : m));
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return addresses.size ? clean(v) : v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

interface Remap { assets: Map<string, string>; audio: Map<string, string>; nodes: Map<string, string> }

/**
 * A node's data or an asset's metadata as exported: own media as package references, the ids
 * of other rows as local ids, and nothing personal, no provider's id, no outside address.
 * `counts.externalUrls` and `counts.references` hear what was taken out.
 */
async function exportedValue(value: unknown, media: MediaCollector, remap: Remap, counts: Record<string, number>, key = ''): Promise<unknown> {
  if (typeof value === 'string') {
    const ref = await media.ref(value);
    if (ref !== undefined) return ref ?? undefined;
    if (TEXT_KEYS.has(key)) return value;
    // An address elsewhere (a provider's file, another server) or a path on some disk never travels.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim()) || /^(\/[^/\s]+\/|~\/|[A-Za-z]:\\)/.test(value.trim())) { counts.externalUrls++; return undefined; }
    if (UUID.test(value)) { counts.references++; return undefined; }
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) { const v = await exportedValue(item, media, remap, counts, key); if (v !== undefined) out.push(v); }
    return out;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isPrivateKey(k)) continue;
      if (k === 'assetId' || k === 'audioTrackId') {
        const map = k === 'assetId' ? remap.assets : remap.audio;
        const local = typeof v === 'string' ? map.get(v) : undefined;
        if (local) out[k] = local; else if (v !== null && v !== undefined) counts.references++;
        continue;
      }
      const x = await exportedValue(v, media, remap, counts, k);
      if (x !== undefined) out[k] = x;
    }
    return out;
  }
  return value;
}

/** The newest migration's name: the database schema the package was written from. */
function schemaVersion(): string {
  try { const all = readMigrations(); return all.length ? `${all[all.length - 1].version}:${all[all.length - 1].name}` : 'unknown'; } catch { return 'unknown'; }
}

export interface BuiltDocument { document: ProjectDocument; media: MediaFile[]; omitted: Record<string, number>; skippedMedia: number }

/** The project as a package's project.json, and the media it refers to. Null for no project. */
export async function buildProjectDocument(projectId: string, caller: MediaCaller): Promise<BuiltDocument | null> {
  const [project] = await db.select().from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt)));
  if (!project) return null;
  const media = new MediaCollector();
  const counts: Record<string, number> = { externalUrls: 0, references: 0 };

  const storyRows = ordered(await db.select().from(stories).where(and(eq(stories.projectId, projectId), activeStory)), (s) => s.sortOrder);
  const storyIds = localIds('story', storyRows);
  const sceneAll = storyRows.length ? await db.select().from(scenes).where(and(inArray(scenes.storyId, storyRows.map((s) => s.id)), activeScene)) : [];
  const sceneRows = storyRows.flatMap((story) => ordered(sceneAll.filter((s) => s.storyId === story.id), (s) => s.sortOrder));
  const sceneIds = localIds('scene', sceneRows);
  const shotAll = sceneRows.length ? await db.select().from(shots).where(and(inArray(shots.sceneId, sceneRows.map((s) => s.id)), activeShot)) : [];
  const shotRows = sceneRows.flatMap((scene) => ordered(shotAll.filter((s) => s.sceneId === scene.id), (s) => s.sortOrder));
  const shotIds = localIds('shot', shotRows);
  const clipAll = shotRows.length ? await db.select().from(clips).where(inArray(clips.shotId, shotRows.map((s) => s.id))) : [];
  const clipRows = shotRows.flatMap((shot) => ordered(clipAll.filter((c) => c.shotId === shot.id), (c) => c.sortOrder));
  const clipIds = localIds('clip', clipRows);
  const takeAll = shotRows.length ? await db.select().from(takes).where(inArray(takes.shotId, shotRows.map((s) => s.id))) : [];

  const nodeAll = await db.select().from(canvasObjects).where(eq(canvasObjects.projectId, projectId));
  // Nodes of a scene in the trash are in the trash with it.
  const nodeRows = ordered(nodeAll.filter((n) => !n.sceneId || sceneIds.has(n.sceneId)), (n) => n.zIndex);
  const nodeIds = localIds('node', nodeRows);

  // The library: the project's characters, locations and props, each with its
  // looks (entity states), in a stable order (by name, then as made; looks by their order).
  const libraryRows = await Promise.all(LIBRARY_KINDS.map(async ({ kind }) => {
    const table = kind === 'character' ? characters : kind === 'location' ? locations : props;
    const rows = ordered(await db.select().from(table).where(eq(table.projectId, projectId)) as (typeof characters.$inferSelect | typeof locations.$inferSelect)[], (r) => r.name);
    const states = rows.length ? await db.select().from(entityStates)
      .where(and(eq(entityStates.entityType, kind), inArray(entityStates.entityId, rows.map((r) => r.id)))) : [];
    return { kind, rows: rows.map((row) => ({ row, states: ordered(states.filter((s) => s.entityId === row.id), (s) => s.sortOrder) })) };
  }));
  const libraryReferences = (ids: string[] | null) => (ids ?? []).filter((id) => typeof id === 'string' && UUID_ONLY.test(id));

  // The project's assets, and those its takes, canvas and library name (a workspace asset), in
  // the project's own workspace, never in the trash.
  const named = new Set<string>([...takeAll.map((t) => t.assetId)]);
  for (const n of nodeRows) { const id = (n.data as Record<string, unknown> | null)?.assetId; if (typeof id === 'string' && UUID.test(id)) named.add(id); }
  for (const { rows } of libraryRows) for (const { row, states } of rows) {
    for (const id of libraryReferences(row.referenceAssetIds)) named.add(id);
    for (const s of states) for (const id of libraryReferences(s.referenceAssetIds)) named.add(id);
  }
  const assetAll = await db.select().from(assets).where(and(
    eq(assets.workspaceId, project.workspaceId), activeAsset,
    named.size ? or(eq(assets.projectId, projectId), inArray(assets.id, [...named])) : eq(assets.projectId, projectId),
  ));
  const assetRows = ordered(assetAll, () => 0);
  const assetIds = localIds('asset', assetRows);
  const takeRows = shotRows.flatMap((shot) => ordered(takeAll.filter((t) => t.shotId === shot.id && assetIds.has(t.assetId)), (t) => t.version));
  const takeIds = localIds('take', takeRows);

  // What is typed in an open editor is stored first, so that the package has the text as it is
  // now (the collaboration server stores an open screenplay a couple of seconds after an edit).
  for (const s of await db.select({ id: scripts.id }).from(scripts).where(eq(scripts.projectId, projectId))) {
    await flushLiveScript(s.id).catch((err) => console.error('Package export: an open screenplay could not be stored first:', err));
  }
  const scriptRows = ordered(await db.select().from(scripts).where(eq(scripts.projectId, projectId)), () => 0);
  const scriptIds = localIds('script', scriptRows);
  const trackRows = ordered(await db.select().from(timelineTracks).where(eq(timelineTracks.projectId, projectId)), (t) => t.position);
  const trackIds = localIds('track', trackRows);
  const audioRows = ordered(await db.select().from(audioTracks).where(eq(audioTracks.projectId, projectId)), (a) => a.timelineOffset);
  const audioIds = localIds('audio', audioRows);
  const presetRows = ordered(await db.select().from(exportPresets).where(eq(exportPresets.workspaceId, project.workspaceId)), () => 0);
  const presetIds = localIds('preset', presetRows);
  const remap: Remap = { assets: assetIds, audio: audioIds, nodes: nodeIds };

  // Whose the files the rows name are, for the user who packages: one lookup.
  media.gate = await StoredMediaGate.of(caller, project, shotRows, assetAll, nodeRows, audioRows, trackRows);
  const fileOf = async (value: string | null | undefined) => (value ? (await media.ref(value)) ?? null : null);
  const required = async (value: string) => (await media.ref(value)) ?? null;

  const assetsOut: ProjectDocument['assets'] = [];
  const keptAssets = new Set<string>();
  for (const a of assetRows) {
    const file = await required(a.url);
    if (!file) { counts.references++; continue; }   // an asset without its file cannot travel
    keptAssets.add(a.id);
    const metadata: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(a.metadata ?? {})) {
      if (!ASSET_METADATA_KEYS.has(k)) continue;
      const x = await exportedValue(v, media, remap, counts, k);
      if (x !== undefined) metadata[k] = x;
    }
    const n = assetIds.get(a.id)!;
    const base = path.posix.basename(a.filename.replace(/\\/g, '/'));
    assetsOut.push({
      id: n, type: a.type, file, thumbnail: await fileOf(a.thumbnailUrl),
      filename: base.replace(UUID_ALL, n) || n, mimeType: a.mimeType, fileSize: a.fileSize,
      width: a.width ?? null, height: a.height ?? null, metadata: Object.keys(metadata).length ? metadata : null,
    });
  }

  const nodesOut: ProjectDocument['canvas']['nodes'] = [];
  const edges: ProjectDocument['canvas']['edges'] = [];
  for (const n of nodeRows) {
    const raw = { ...((n.data ?? {}) as Record<string, unknown>) };
    const id = nodeIds.get(n.id)!;
    for (const [key, kind] of [['sourceNodeId', 'derivedFrom'], ['upscaledFrom', 'upscaledFrom']] as const) {
      const other = typeof raw[key] === 'string' ? nodeIds.get(raw[key] as string) : undefined;
      if (other) edges.push({ kind, from: id, to: other });
      else if (raw[key]) counts.references++;
      delete raw[key];
    }
    if (typeof raw.assetId === 'string' && !keptAssets.has(raw.assetId)) { delete raw.assetId; counts.references++; }
    nodesOut.push({
      id, type: n.type, x: n.x, y: n.y, width: n.width, height: n.height, rotation: n.rotation, zIndex: n.zIndex, locked: n.locked,
      group: n.groupId ? nodeIds.get(n.groupId) ?? null : null, scene: n.sceneId ? sceneIds.get(n.sceneId) ?? null : null,
      data: (await exportedValue(raw, media, remap, counts)) as Record<string, unknown>,
    });
  }

  const audioOut: ProjectDocument['audioClips'] = [];
  for (const a of audioRows) {
    const file = await required(a.url);
    if (!file) { counts.references++; continue; }
    const local = (map: Map<string, string>, id: string | null) => (id ? map.get(id) ?? null : null);
    audioOut.push({
      id: audioIds.get(a.id)!, track: local(trackIds, a.trackId), scene: local(sceneIds, a.sceneId),
      linkedShot: local(shotIds, a.linkedShotId), unlinkedFromShot: local(shotIds, a.unlinkedFromShotId),
      sourceClip: local(audioIds, a.sourceTrackId), movedFromScene: local(sceneIds, a.movedFromSceneId),
      file, originalName: path.posix.basename(a.originalName.replace(/\\/g, '/')), duration: a.duration, waveform: a.waveform,
      clipRelativeOffset: a.clipRelativeOffset, startTime: a.startTime, endTime: a.endTime, timelineOffset: a.timelineOffset,
      volume: a.volume, fadeIn: a.fadeIn, fadeOut: a.fadeOut,
      ...(a.muted ? { muted: true } : {}),
      ...(clonedVoiceOf(a.clonedVoice) ? { clonedVoice: clonedVoiceOf(a.clonedVoice)! } : {}),
    });
  }
  // A source clip that did not travel is no source.
  const exportedAudio = new Set(audioOut.map((a) => a.id));
  for (const a of audioOut) if (a.sourceClip && !exportedAudio.has(a.sourceClip)) a.sourceClip = null;
  // Take groups (collapsed takes) by a package-local label, in the order the clips are written: only
  // a group with two or more clips in the package is one (a group of one is no group), and its
  // active take, when it travelled, says so. The sound needs neither: every member that is not
  // active is muted, and `muted` travels.
  const groupOf = new Map<string, string>(); // local clip id → the database's group id
  const activeTakes = new Set<string>();      // local clip ids of active takes
  for (const a of audioRows) {
    const local = audioIds.get(a.id);
    if (!a.takeGroupId || !local || !exportedAudio.has(local)) continue;
    groupOf.set(local, a.takeGroupId);
    if (a.takeActive) activeTakes.add(local);
  }
  const members = new Map<string, number>();
  for (const g of groupOf.values()) members.set(g, (members.get(g) ?? 0) + 1);
  const labels = new Map<string, string>();
  for (const a of audioOut) {
    const g = groupOf.get(a.id);
    if (!g || (members.get(g) ?? 0) < 2) continue;
    if (!labels.has(g)) labels.set(g, `takegroup-${labels.size + 1}`);
    a.takeGroup = labels.get(g)!;
    if (activeTakes.has(a.id)) a.takeActive = true;
  }

  const shotsOut: ProjectDocument['shots'] = [];
  for (const s of shotRows) {
    shotsOut.push({
      id: shotIds.get(s.id)!, scene: sceneIds.get(s.sceneId)!, name: s.name, description: s.description, dialogue: s.dialogue,
      status: s.status, shotType: s.shotType, cameraMovement: s.cameraMovement, thumbnail: await fileOf(s.thumbnailUrl),
      duration: s.duration, sortOrder: s.sortOrder, dueDate: s.dueDate ? s.dueDate.toISOString() : null, priority: s.priority,
    });
  }

  const document: ProjectDocument = {
    project: {
      name: project.name, description: project.description, thumbnail: await fileOf(project.thumbnailUrl),
      frameRate: { num: project.fpsNum, den: project.fpsDen }, frameSize: { width: project.frameWidth, height: project.frameHeight },
    },
    stories: storyRows.map((s) => ({ id: storyIds.get(s.id)!, name: s.name, description: s.description, sortOrder: s.sortOrder, storyClock: s.storyClockData ?? null })),
    scenes: sceneRows.map((s) => ({
      id: sceneIds.get(s.id)!, story: storyIds.get(s.storyId)!, name: s.name, description: s.description, sortOrder: s.sortOrder,
      intExt: s.intExt, timeOfDay: s.timeOfDay, scriptDay: s.scriptDay, estimatedDuration: s.estimatedDuration,
      scriptSceneIndex: s.scriptSceneIndex, actNumber: s.actNumber, clockPosition: s.clockPosition,
      yjsDocument: withoutCommentMarks(s.yjsDocument),
    })),
    shots: shotsOut,
    clips: clipRows.map((c) => ({ id: clipIds.get(c.id)!, shot: shotIds.get(c.shotId)!, name: c.name, duration: c.duration, clipStartOffset: c.clipStartOffset, sortOrder: c.sortOrder })),
    assets: assetsOut,
    takes: takeRows.filter((t) => keptAssets.has(t.assetId)).map((t) => ({
      id: takeIds.get(t.id)!, shot: shotIds.get(t.shotId)!, clip: t.clipId ? clipIds.get(t.clipId) ?? null : null,
      asset: assetIds.get(t.assetId)!, version: t.version, isSelected: t.isSelected, notes: t.notes,
    })),
    canvas: { nodes: nodesOut, edges },
    scripts: scriptRows.map((s) => ({
      id: scriptIds.get(s.id)!, story: s.storyId ? storyIds.get(s.storyId) ?? null : null, name: s.name, content: s.content,
      format: s.format, screenplayJson: withoutCommentMarksJson(s.screenplayJson ?? null), yjsBinary: withoutCommentMarks(s.yjsBinary),
    })),
    timelineTracks: trackRows.map((t) => ({ id: trackIds.get(t.id)!, kind: t.kind, name: t.name, position: t.position, muted: t.muted, locked: t.locked, volume: t.volume })),
    audioClips: audioOut,
    exportPresets: [],
  };
  // The library: written only when the project has one (an optional field). A reference to an
  // asset that did not travel (in the trash, of another workspace, without its file) is left out
  // and counted under `references`; the entry travels without it.
  if (libraryRows.some(({ rows }) => rows.length > 0)) {
    let stateNumber = 0;
    const references = (ids: string[] | null) => {
      const out: string[] = [];
      for (const id of ids ?? []) {
        const local = keptAssets.has(id) ? assetIds.get(id) : undefined;
        if (local && !out.includes(local)) out.push(local); else if (!local) counts.references++;
      }
      return out;
    };
    const entry = (kind: string, n: number, row: typeof characters.$inferSelect | typeof locations.$inferSelect, states: typeof entityStates.$inferSelect[]) => ({
      id: `${kind}-${n + 1}`, name: row.name, ...(row.scriptName?.trim() ? { scriptName: row.scriptName.trim() } : {}),
      description: row.description, references: references(row.referenceAssetIds),
      states: states.map((s) => ({ id: `state-${++stateNumber}`, label: s.label, description: s.description, sortOrder: s.sortOrder, references: references(s.referenceAssetIds) })),
    });
    const [chars, locs, propRows] = libraryRows;
    const library: Library = {
      characters: chars.rows.map(({ row, states }, n) => {
        const c = row as typeof characters.$inferSelect;
        return { ...entry('character', n, c, states), defaultCostume: c.defaultCostume ?? null, notes: c.notes ?? null };
      }),
      locations: locs.rows.map(({ row, states }, n) => entry('location', n, row, states)),
      props: propRows.rows.map(({ row, states }, n) => entry('prop', n, row, states)),
    };
    document.library = library;
  }
  // The clips' transcripts (optional: written only when there is one), for the clips that travel.
  const travelled = new Set(audioOut.map((a) => a.id));
  const transcriptRows = audioRows.length === 0 ? [] : await db.select().from(transcripts).where(inArray(transcripts.audioTrackId, audioRows.map((a) => a.id)));
  const transcriptsOut = transcriptRows
    .map((t) => ({ row: t, audio: audioIds.get(t.audioTrackId!)! }))
    .filter((t) => t.audio && travelled.has(t.audio))
    .sort((a, b) => (a.audio < b.audio ? -1 : 1))
    .map(({ row: t, audio }) => ({
      audio, language: t.language, text: t.text, words: t.words, speakers: t.speakers, source: t.source,
      edited: t.edited, mediaDuration: t.mediaDuration, mediaBytes: t.mediaBytes,
    }));
  if (transcriptsOut.length > 0) document.transcripts = transcriptsOut as ProjectDocument['transcripts'];
  // The films' transcripts (their own sound), for the assets that travel.
  const filmRows = assetRows.length === 0 ? [] : await db.select().from(transcripts).where(inArray(transcripts.assetId, assetRows.map((a) => a.id)));
  const filmOut = filmRows
    .map((t) => ({ row: t, asset: assetIds.get(t.assetId!) }))
    .filter((t): t is { row: typeof t.row; asset: string } => !!t.asset)
    .sort((a, b) => (a.asset < b.asset ? -1 : 1))
    .map(({ row: t, asset }) => ({
      asset, language: t.language, text: t.text, words: t.words, speakers: t.speakers, source: t.source,
      edited: t.edited, mediaDuration: t.mediaDuration, mediaBytes: t.mediaBytes,
    }));
  if (filmOut.length > 0) document.filmTranscripts = filmOut as ProjectDocument['filmTranscripts'];
  for (const p of presetRows) {
    document.exportPresets.push({
      id: presetIds.get(p.id)!, name: p.name, format: p.format, resolution: p.resolution,
      watermark: (await exportedValue(p.watermark ?? null, media, remap, counts, 'watermark')) ?? null,
      settings: (await exportedValue(p.settings ?? {}, media, remap, counts)) as Record<string, unknown>,
    });
  }

  // The accounts' addresses, wherever someone typed them.
  const people = await db.select({ email: users.email }).from(users).where(or(
    inArray(users.id, db.select({ id: workspaceMembers.userId }).from(workspaceMembers).where(eq(workspaceMembers.workspaceId, project.workspaceId))),
    inArray(users.id, db.select({ id: projectMembers.userId }).from(projectMembers).where(eq(projectMembers.projectId, projectId))),
    eq(users.id, project.createdById),
  ));
  const clean = withoutAddresses(document, new Set(people.map((p) => p.email.toLowerCase())));
  // A library entry or look whose name is empty (stored so, or an account's address and nothing
  // else) cannot be one in the package: left out and counted, never the export failed.
  let libraryLeftOut = 0;
  if (clean.library) {
    for (const { list } of LIBRARY_KINDS) {
      const entries = clean.library[list] as { name: string; scriptName?: string; states: { label: string }[] }[];
      const kept = entries.filter((e) => e.name.length > 0 || (libraryLeftOut++, false));
      // A name in the screenplay that was only an account's address is no name, and one the
      // routes would not take (stored by hand) is not written: left out, never the export failed.
      for (const e of kept) if (e.scriptName !== undefined) {
        const t = e.scriptName.trim();
        if (packageScriptName.safeParse(t).success) e.scriptName = t; else delete e.scriptName;
      }
      for (const e of kept) e.states = e.states.filter((s) => s.label.length > 0 || (libraryLeftOut++, false));
      (clean.library as Record<string, unknown>)[list] = kept;
    }
  }

  const omitted = { ...(await omittedCounts(project.id, [...sceneIds.keys()], [...shotIds.keys()], [...assetIds.keys()])),
    assignees: shotRows.filter((s) => s.assigneeId).length,
    externalUrls: counts.externalUrls, references: counts.references, libraryEntries: libraryLeftOut,
    missingMedia: media.missing, unsupportedMedia: media.unsupported };
  return { document: projectDocumentSchema.parse(clean), media: [...media.files.values()], omitted, skippedMedia: media.notYours };
}

/** How much of what a package does not carry the project has. */
async function omittedCounts(projectId: string, sceneIds: string[], shotIds: string[], assetIds: string[]): Promise<Record<string, number>> {
  const n = async (q: Promise<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);
  const total = sql<number>`count(*)::int`;
  const targets = [...sceneIds, ...shotIds, ...assetIds];
  return {
    members: await n(db.select({ n: total }).from(projectMembers).where(eq(projectMembers.projectId, projectId))),
    comments: targets.length ? await n(db.select({ n: total }).from(comments).where(inArray(comments.targetId, targets))) : 0,
    screenplayComments: await n(db.select({ n: total }).from(scriptComments).where(inArray(scriptComments.scriptId, db.select({ id: scripts.id }).from(scripts).where(eq(scripts.projectId, projectId))))),
    chatMessages: await n(db.select({ n: total }).from(projectChatMessages).where(eq(projectChatMessages.projectId, projectId))),
    shareLinks: await n(db.select({ n: total }).from(shareLinks).where(eq(shareLinks.projectId, projectId))),
    generationHistory: await n(db.select({ n: total }).from(generationLog).where(eq(generationLog.projectId, projectId))),
    screenplayVersions: await n(db.select({ n: total }).from(scriptVersions).where(inArray(scriptVersions.scriptId, db.select({ id: scripts.id }).from(scripts).where(eq(scripts.projectId, projectId))))),
    // stories-scope: include-deleted (counting what is in the trash, which a package leaves out)
    trashedStories: await n(db.select({ n: total }).from(stories).where(and(eq(stories.projectId, projectId), isNotNull(stories.deletedAt)))),
    trashedScenes: await trashedScenes(projectId),
    // assets-scope: include-deleted (counting what is in the trash)
    trashedAssets: await n(db.select({ n: total }).from(assets).where(and(eq(assets.projectId, projectId), isNotNull(assets.deletedAt)))),
    // The library travels; which characters, locations and props a scene has (the
    // breakdown's links, with costume and set dressing) does not yet.
    sceneLibraryLinks: sceneIds.length ? await n(db.select({ n: total }).from(sceneCharacters).where(inArray(sceneCharacters.sceneId, sceneIds)))
      + await n(db.select({ n: total }).from(sceneLocations).where(inArray(sceneLocations.sceneId, sceneIds)))
      + await n(db.select({ n: total }).from(sceneProps).where(inArray(sceneProps.sceneId, sceneIds))) : 0,
  };
}

/** Scenes in the trash: on their own, or with their story. */
async function trashedScenes(projectId: string): Promise<number> {
  // stories-scope: include-deleted (every story of the project, those in the trash too, to count their scenes)
  const all = await db.select({ id: stories.id }).from(stories).where(eq(stories.projectId, projectId));
  if (!all.length) return 0;
  // scenes-scope: include-deleted (counting what is in the trash, which a package leaves out)
  const rows = await db.select({ n: sql<number>`count(*)::int` }).from(scenes).where(and(inArray(scenes.storyId, all.map((s) => s.id)), isNotNull(scenes.deletedAt)));
  return Number(rows[0]?.n ?? 0);
}

export interface WrittenPackage { file: string; size: number; fileName: string; media: number; manifest: Manifest; skippedMedia: number }

/** A file name for the package: the project's name, without what a file name cannot have. */
export function packageFileName(projectName: string): string {
  const cleaned = projectName.normalize('NFC').replace(/[\/\\:\u0000-\u001f\u007f]/g, '-').trim().slice(0, 120);
  return `${cleaned || 'Project'}.flimmerproject`;
}

/** Writes the package of `projectId` into the staging folder for `job`. */
export async function writeProjectPackage(projectId: string, job: PackageJob, caller: MediaCaller): Promise<WrittenPackage | null> {
  const signal = job.controller.signal;
  progress(job, 'collecting', 0);
  const built = await buildProjectDocument(projectId, caller);
  if (!built) return null;
  signal.throwIfAborted();
  const projectBytes = Buffer.from(JSON.stringify(built.document, null, 1) + '\n', 'utf8');
  const mediaList: ManifestMedia[] = built.media
    .map((m) => ({ file: mediaRef(m.sha256, m.extension), size: m.size, sha256: m.sha256, contentType: m.contentType }))
    .sort((a, b) => (a.file < b.file ? -1 : 1));
  const manifest: Manifest = {
    format: PACKAGE_FORMAT, formatVersion: FORMAT_VERSION,
    versions: { server: SERVER_VERSION, schema: schemaVersion() },
    projectSha256: createHash('sha256').update(projectBytes).digest('hex'),
    project: { name: built.document.project.name },
    counts: documentCounts(built.document, mediaList.length),
    omitted: built.omitted,
    media: mediaList,
  };
  const byName = new Map(built.media.map((m) => [mediaRef(m.sha256, m.extension), m]));
  const entries: ZipEntry[] = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 1) + '\n', 'utf8') },
    { name: 'project.json', data: projectBytes },
    ...mediaList.map((m) => { const f = byName.get(m.file)!; return { name: m.file, path: f.file, size: f.size, crc: f.crc }; }),
  ];
  const planned = await planZip(entries);
  const total = planned.reduce((n, p) => n + 30 + 46 + 2 * p.name.length + p.size, 22);
  requireSpace(stagingDir(), total);
  await packageTestHooks.beforeExportWrite?.(job);
  signal.throwIfAborted();
  const file = stagingPath(job, 'export.flimmerproject');
  const out = fs.createWriteStream(file, { mode: 0o600 });
  try {
    await writeZip(out, planned, { signal, onBytes: (written) => progress(job, 'writing', written / total) });
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    throw err;
  }
  return { file, size: fs.statSync(file).size, fileName: packageFileName(built.document.project.name), media: mediaList.length, manifest, skippedMedia: built.skippedMedia };
}
