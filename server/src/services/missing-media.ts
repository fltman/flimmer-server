/**
 * MISSING MEDIA IN SERVER MODE: an asset whose own file is not on the server's disk.
 *
 * The standalone helper has had this check since its backups (local/media-check.ts). A server
 * needs it too: the owner's server lost 984 originals while their thumbnails remained, and the
 * app showed grey boxes and played black with no message. This is the server's own check. It
 * READS ONLY: it never deletes or changes a row, never writes a file, asks nothing of the
 * network.
 *
 * WHAT IS CHECKED: every asset that is not in the trash and whose `url` is one of this
 * server's own files by THE one definition (lib/own-address.ts: `/uploads/…`, or an old
 * absolute address on loopback or a configured origin). An asset on another host (a provider's
 * address) or with an address that is not under `/uploads/` is not the server's file and is
 * never reported. An asset in the trash is not reported (restoring it is the user's choice;
 * the purge handles its file). For each missing original: whether its thumbnail still exists.
 *
 * HOW IT IS COMPUTED: on demand, with a short cache. The first request after `CACHE_MS`
 * (30 s) reads the assets (one query, seven columns) and the canvas nodes that have an own
 * address (for the project list's count of canvas files), and looks every own file up on disk
 * (`stat`, 64 at a time, never blocking the event loop); requests in between reuse the answer,
 * and requests that arrive while a check runs share that one check. Nothing runs when nobody
 * asks. COST for 1 100 assets: one query of 1 100 rows and at most 2 200 `stat` calls (the
 * original, and the thumbnail of each one checked): about 10–20 ms on a local disk, at most
 * once every 30 s; in between, a `Set` lookup per asset. (The standalone check measured 40 ms
 * of queries and 10 ms of `stat` for 5 000 files.) WHERE a missing asset is used (canvas
 * nodes, takes, timeline clips) is only looked up for a report, never for the cached set.
 *
 * ONE NUMBER PER PROJECT: `total` = its missing assets + its canvas nodes whose own file is
 * missing and is no missing asset of the project. The project list (`missingMediaCount`), the
 * project's own report, the whole-server report and `npm run media:check` give the same.
 *
 * WHO GETS IT: a server administrator (`SERVER_ADMIN_EMAILS`) everything, through
 * `GET /api/admin/media/missing` and `npm run media:check`; a project member their own
 * project, through `GET /api/projects/:projectId/media/missing`. The asset answers the app
 * already reads carry `fileMissing: true` where it is known (`flagMissing`), and the project
 * list carries `missingMediaCount`, so the app need not ask per file.
 */
import fs from 'node:fs';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { assets, canvasObjects, clips, projects, scenes, shots, takes } from '../db/schema.js';
import { activeAsset, activeScene } from '../db/active.js';
import { configuredOrigins, ownUploadsAddress } from '../lib/own-address.js';
import { uploadsFileForPath } from '../lib/paths.js';

/** How long one check's answer is reused. */
export const CACHE_MS = 30_000;
const STAT_BATCH = 64;

/** One asset whose original is not on disk. */
export interface MissingAsset {
  assetId: string;
  workspaceId: string;
  projectId: string | null;
  /** The file's name as the user knows it. */
  name: string;
  /** image, video, reference… (the asset's type). */
  kind: string;
  /** The stored address of the original (`/uploads/…`, the path only). */
  url: string;
  /** The thumbnail's stored address when the thumbnail file is still on disk, else null. */
  thumbnailUrl: string | null;
  hasThumbnail: boolean;
}

/** `thumbnailOnly`: the original is gone and its thumbnail is left; `gone`: nothing is left. */
export type MissingState = 'thumbnailOnly' | 'gone';
export const stateOf = (hasThumbnail: boolean): MissingState => (hasThumbnail ? 'thumbnailOnly' : 'gone');

/** A canvas node that shows a missing file: what tells it apart to a person. */
export interface MissingNodeUse { nodeId: string; label: string | null; prompt: string | null; sceneId: string | null; sceneName: string | null }

/**
 * A canvas node whose own file is missing and is NOT a missing asset of the project: a film or
 * a picture generated straight onto the canvas (no asset row), a sound, a 3D model, or a file
 * whose asset belongs to another project or to none. Without these a node showed a grey box
 * with no message, because the report only knew assets.
 */
export interface MissingCanvasFile {
  nodeId: string;
  /** image, video, audio or model: what the node shows, by its type and its file's extension. */
  kind: 'image' | 'video' | 'audio' | 'model';
  /** The node's label or file name when it has one, else null. */
  name: string | null;
  /** The start of the node's prompt (200 characters), else null. */
  prompt: string | null;
  url: string;
  thumbnailUrl: string | null;
  hasThumbnail: boolean;
  state: MissingState;
  sceneId: string | null;
  sceneName: string | null;
  createdAt: string | null;
}

/** Where a missing asset is used. */
export interface MissingAssetUse {
  /** Canvas objects that show it (their ids). */
  canvasNodes: string[];
  /** Takes made of it. */
  takes: { takeId: string; shotId: string; shotName: string; selected: boolean; sceneId: string; sceneName: string }[];
  /** Timeline clips whose selected take it is. */
  timelineClips: { clipId: string; shotId: string; shotName: string; sceneId: string; sceneName: string }[];
  /** The same canvas objects as `canvasNodes`, with each one's label, prompt and scene. */
  nodes: MissingNodeUse[];
}

export interface MissingAssetReport extends MissingAsset {
  usedIn: MissingAssetUse;
  state: MissingState;
  /** When the asset was made (ISO), and the start of its prompt (200 characters) if it has one. */
  createdAt: string | null;
  prompt: string | null;
}

export interface ProjectMissingMedia {
  projectId: string | null;
  missing: number;
  /** Of the missing, how many still have their thumbnail. */
  withThumbnail: number;
  files: MissingAssetReport[];
  /** Canvas nodes whose own file is missing and is not one of `files` (only in a project's own report). */
  canvasFiles?: MissingCanvasFile[];
  /**
   * How many canvas nodes of the project have an own file that is missing and is not one of
   * `files`: the length of `canvasFiles` in the project's own report, by the same rule.
   */
  canvasMissing: number;
  /**
   * `missing + canvasMissing`: THE number of missing files of the project. The project list
   * (`missingMediaCount`), the project's own report, the whole-server report and
   * `npm run media:check` all give this number for the same project.
   */
  total: number;
}

export interface MissingMediaReport {
  checkedAt: string;
  /** Own files of assets that were looked up. */
  checked: number;
  missing: number;
  /** Canvas nodes whose own file is missing and is no missing asset of their project, on the whole server. */
  canvasMissing: number;
  /** `missing + canvasMissing`. */
  total: number;
  workspaces: { workspaceId: string; missing: number; canvasMissing: number; total: number; projects: ProjectMissingMedia[] }[];
}

interface Snapshot {
  at: number; checked: number; missing: Map<string, MissingAsset>;
  /** Per project: canvas nodes whose own file is missing and is not a missing asset of the project (`canvasFiles` in its report). */
  canvasFiles: Map<string, number>;
}

let cached: Snapshot | null = null;
let running: Promise<Snapshot> | null = null;

/** The file behind a stored address when it is one of the server's own, else null. */
export function ownFileOf(value: unknown, origins: ReadonlySet<string> = configuredOrigins()): { path: string; file: string } | null {
  const address = ownUploadsAddress(value, origins);
  if (!address) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(address.split(/[?#]/)[0]); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const file = uploadsFileForPath(decoded);
  return file ? { path: decoded, file } : null;
}

async function exists(file: string): Promise<boolean> {
  try { return (await fs.promises.stat(file)).isFile(); } catch { return false; }
}

async function check(): Promise<Snapshot> {
  const origins = configuredOrigins();
  const rows = await db.select({
    id: assets.id, workspaceId: assets.workspaceId, projectId: assets.projectId, type: assets.type,
    url: assets.url, thumbnailUrl: assets.thumbnailUrl, filename: assets.filename,
  }).from(assets).where(isNull(assets.deletedAt));
  const own = rows.flatMap((row) => { const file = ownFileOf(row.url, origins); return file ? [{ row, file }] : []; });
  const missing = new Map<string, MissingAsset>();
  for (let at = 0; at < own.length; at += STAT_BATCH) {
    await Promise.all(own.slice(at, at + STAT_BATCH).map(async ({ row, file }) => {
      if (await exists(file.file)) return;
      const thumb = ownFileOf(row.thumbnailUrl, origins);
      // A thumbnail that is the original itself (a picture without one of its own) is gone with it.
      const hasThumbnail = !!thumb && thumb.file !== file.file && await exists(thumb.file);
      missing.set(row.id, {
        assetId: row.id, workspaceId: row.workspaceId, projectId: row.projectId, name: row.filename, kind: row.type,
        url: file.path, thumbnailUrl: hasThumbnail ? thumb!.path : null, hasThumbnail,
      });
    }));
  }
  return { at: Date.now(), checked: own.length, missing, canvasFiles: await canvasFileCounts(missing, origins, new Map(own.map(({ row, file }) => [file.file, !missing.has(row.id)]))) };
}

/** A project's missing assets as a canvas node is matched against them: by id, and by the file's path. */
interface AssetIndex { ids: ReadonlySet<string>; byPath: ReadonlyMap<string, string[]> }

function assetIndex(list: MissingAsset[]): AssetIndex {
  const byPath = new Map<string, string[]>();
  for (const m of list) byPath.set(m.url, [...(byPath.get(m.url) ?? []), m.assetId]);
  return { ids: new Set(list.map((m) => m.assetId)), byPath };
}

/** The missing assets a canvas node shows: by the asset's id in the node's data, or by the file's address in any field. */
function assetsOfNode(data: Record<string, unknown>, index: AssetIndex, origins: ReadonlySet<string>): Set<string> {
  const hit = new Set<string>();
  if (typeof data.assetId === 'string' && index.ids.has(data.assetId)) hit.add(data.assetId);
  const found: string[] = [];
  strings(data, found);
  for (const value of found) {
    const file = ownFileOf(value, origins);
    for (const id of (file && index.byPath.get(file.path)) || []) hit.add(id);
  }
  return hit;
}

/**
 * For the project list: how many canvas nodes of each project have an own file that is missing
 * and is not a missing asset of the project. The SAME rule as `canvasFiles` in the project's
 * report (`assetsOfNode`, then the node's own `data.url`), so the list's count is the number
 * of rows the project's list of missing files shows. One query of the nodes that have an own
 * address at all, and one `stat` per file not already looked up for an asset.
 */
async function canvasFileCounts(missing: ReadonlyMap<string, MissingAsset>, origins: ReadonlySet<string>, known: Map<string, boolean>): Promise<Map<string, number>> {
  const nodes = await db.select({ data: canvasObjects.data, projectId: canvasObjects.projectId })
    .from(canvasObjects).where(sql`${canvasObjects.data}->>'url' like '%uploads/%'`);
  const perProject = new Map<string, MissingAsset[]>();
  for (const m of missing.values()) if (m.projectId) perProject.set(m.projectId, [...(perProject.get(m.projectId) ?? []), m]);
  const indexes = new Map<string, AssetIndex>();
  const none = assetIndex([]);
  const candidates: { projectId: string; file: string }[] = [];
  for (const node of nodes) {
    if (!node.projectId) continue;
    const data = (node.data ?? {}) as Record<string, unknown>;
    const file = ownFileOf(data.url, origins);
    if (!file) continue;
    const list = perProject.get(node.projectId);
    let index = none;
    if (list) { index = indexes.get(node.projectId) ?? assetIndex(list); indexes.set(node.projectId, index); }
    if (assetsOfNode(data, index, origins).size > 0) continue;
    candidates.push({ projectId: node.projectId, file: file.file });
  }
  const unknown = [...new Set(candidates.map((c) => c.file).filter((file) => !known.has(file)))];
  for (let at = 0; at < unknown.length; at += STAT_BATCH) {
    await Promise.all(unknown.slice(at, at + STAT_BATCH).map(async (file) => { known.set(file, await exists(file)); }));
  }
  const counts = new Map<string, number>();
  for (const c of candidates) if (!known.get(c.file)) counts.set(c.projectId, (counts.get(c.projectId) ?? 0) + 1);
  return counts;
}

async function snapshot(force = false): Promise<Snapshot> {
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached;
  running ??= check().then((s) => { cached = s; return s; }).finally(() => { running = null; });
  return running;
}

/** Forgets the cached answer (tests; after files were put back). */
export function forgetMissingMedia(): void { cached = null; }

/** The ids of the assets whose original is missing, from the cache when it is fresh. */
export async function missingAssetIds(): Promise<ReadonlyMap<string, MissingAsset>> {
  return (await snapshot()).missing;
}

/**
 * `fileMissing: true` on every asset in an answer whose original is known to be missing: an
 * asset row itself, a list of them, and assets embedded at any depth under a key `asset`
 * (takes). Nothing else is changed, and an answer with no missing asset is returned as it is.
 * A failure of the check never fails the answer: it is returned unflagged.
 */
export async function flagMissing<T>(answer: T): Promise<T> {
  let missing: ReadonlyMap<string, MissingAsset>;
  try { missing = await missingAssetIds(); } catch (err) { console.error('missing-media check failed:', err); return answer; }
  if (missing.size === 0) return answer;
  const flag = (row: any) => (row && typeof row === 'object' && typeof row.id === 'string' && missing.has(row.id)
    ? { ...row, fileMissing: true, ...(missing.get(row.id)!.hasThumbnail ? {} : { thumbnailMissing: true }) } : row);
  const walk = (value: any, isAsset: boolean): any => {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((v) => { const w = walk(v, isAsset); if (w !== v) changed = true; return w; });
      return changed ? out : value;
    }
    if (!value || typeof value !== 'object' || value instanceof Date) return value;
    const out: any = isAsset ? flag(value) : value;
    let copy: any = null;
    for (const [key, v] of Object.entries(out)) {
      if (!v || typeof v !== 'object' || v instanceof Date) continue;
      const w = walk(v, key === 'asset');
      if (w !== v) (copy ??= { ...out })[key] = w;
    }
    return copy ?? out;
  };
  return walk(answer, true) as T;
}

/**
 * How many missing files each project has (for the project list): its missing originals of
 * assets AND its canvas nodes whose own file is missing (`canvasFiles`), i.e. the number of
 * rows the project's own report lists.
 */
export async function missingCountsByProject(): Promise<Map<string, number>> {
  const snap = await snapshot();
  const counts = new Map<string, number>(snap.canvasFiles);
  for (const m of snap.missing.values()) {
    if (m.projectId) counts.set(m.projectId, (counts.get(m.projectId) ?? 0) + 1);
  }
  return counts;
}

function strings(value: unknown, into: string[]): void {
  if (typeof value === 'string') { if (value.includes('uploads/')) into.push(value); }
  else if (Array.isArray(value)) for (const v of value) strings(v, into);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, into);
}

/** Where each of `list` is used: canvas objects, takes and timeline clips. */
async function uses(list: MissingAsset[], canvasOf?: { projectId: string; into: MissingCanvasFile[] }): Promise<Map<string, MissingAssetUse>> {
  const out = new Map<string, MissingAssetUse>(list.map((m) => [m.assetId, { canvasNodes: [], takes: [], timelineClips: [], nodes: [] }]));
  if (list.length === 0 && !canvasOf) return out;
  const ids = list.map((m) => m.assetId);
  for (let at = 0; at < ids.length; at += 500) {
    const rows = await db.select({ takeId: takes.id, assetId: takes.assetId, shotId: takes.shotId, clipId: takes.clipId, selected: takes.isSelected, shotName: shots.name, sceneId: scenes.id, sceneName: scenes.name })
      .from(takes).innerJoin(shots, eq(takes.shotId, shots.id)).innerJoin(scenes, eq(shots.sceneId, scenes.id)).leftJoin(clips, eq(takes.clipId, clips.id))
      .where(and(inArray(takes.assetId, ids.slice(at, at + 500)), isNull(shots.deletedAt), isNull(scenes.deletedAt)));
    for (const row of rows) {
      const use = out.get(row.assetId!);
      if (!use) continue;
      use.takes.push({ takeId: row.takeId, shotId: row.shotId, shotName: row.shotName, selected: !!row.selected, sceneId: row.sceneId, sceneName: row.sceneName });
      if (row.clipId && row.selected) use.timelineClips.push({ clipId: row.clipId, shotId: row.shotId, shotName: row.shotName, sceneId: row.sceneId, sceneName: row.sceneName });
    }
  }
  // Canvas objects: by the asset's id in the node's data, or by the file's address in any field.
  const origins = configuredOrigins();
  const index = assetIndex(list);
  const projectIds = [...new Set([...list.map((m) => m.projectId), canvasOf?.projectId].filter((id): id is string => !!id))];
  const sceneNames = new Map<string, string>();
  const unmatched: { node: { id: string; type: string; sceneId: string | null; createdAt: Date | null }; data: Record<string, unknown>; file: { path: string; file: string } }[] = [];
  for (let at = 0; at < projectIds.length; at += 200) {
    const nodes = await db.select({ id: canvasObjects.id, data: canvasObjects.data, type: canvasObjects.type, sceneId: canvasObjects.sceneId, projectId: canvasObjects.projectId, createdAt: canvasObjects.createdAt })
      .from(canvasObjects).where(inArray(canvasObjects.projectId, projectIds.slice(at, at + 200)));
    const sceneIds = [...new Set(nodes.map((n) => n.sceneId).filter((id): id is string => !!id))];
    for (let s = 0; s < sceneIds.length; s += 500) {
      for (const row of await db.select({ id: scenes.id, name: scenes.name }).from(scenes).where(and(inArray(scenes.id, sceneIds.slice(s, s + 500)), activeScene))) sceneNames.set(row.id, row.name);
    }
    for (const node of nodes) {
      const data = (node.data ?? {}) as Record<string, unknown>;
      const hit = assetsOfNode(data, index, origins);
      for (const id of hit) {
        const use = out.get(id)!;
        use.canvasNodes.push(node.id);
        use.nodes.push({ nodeId: node.id, label: nodeLabel(data), prompt: startOf(data.prompt), sceneId: node.sceneId, sceneName: (node.sceneId && sceneNames.get(node.sceneId)) || null });
      }
      // The node's own file (`data.url`: a picture, a film, a sound, a 3D model) when it is not one of the listed assets.
      if (canvasOf && node.projectId === canvasOf.projectId && hit.size === 0) {
        const file = ownFileOf(data.url, origins);
        if (file) unmatched.push({ node, data, file });
      }
    }
  }
  for (const use of out.values()) { use.canvasNodes.sort(); use.nodes.sort((a, b) => a.nodeId.localeCompare(b.nodeId)); }
  if (canvasOf) {
    // ONE STATE PER FILE, whichever way it is found. A node's own file is often an asset of
    // the project that the cached check has not seen missing yet (the check is up to
    // `CACHE_MS` old) and the node itself rarely carries a thumbnail's address: the node was
    // then reported `gone` (a grey plate) for half a minute and `thumbnailOnly` (the picture
    // with a strip) after it, for the same file. The thumbnail is the ASSET's when the node
    // has none of its own, so both ways give the same answer.
    let assetThumbs: Map<string, string | null> | null = null;
    const thumbnailOfAsset = async (filePath: string): Promise<string | null> => {
      if (!assetThumbs) {
        assetThumbs = new Map();
        const rows = await db.select({ url: assets.url, thumbnailUrl: assets.thumbnailUrl }).from(assets)
          .where(and(eq(assets.projectId, canvasOf.projectId), activeAsset));
        for (const row of rows) {
          const own = ownFileOf(row.url, origins);
          if (own && !assetThumbs.has(own.path)) assetThumbs.set(own.path, row.thumbnailUrl);
        }
      }
      return assetThumbs.get(filePath) ?? null;
    };
    for (let at = 0; at < unmatched.length; at += STAT_BATCH) {
      await Promise.all(unmatched.slice(at, at + STAT_BATCH).map(async ({ node, data, file }) => {
        if (await exists(file.file)) return;
        const thumb = ownFileOf(data.thumbnailUrl, origins) ?? ownFileOf(await thumbnailOfAsset(file.path), origins);
        const hasThumbnail = !!thumb && thumb.file !== file.file && await exists(thumb.file);
        canvasOf.into.push({
          nodeId: node.id, kind: nodeKind(node.type, file.path), name: nodeLabel(data), prompt: startOf(data.prompt),
          url: file.path, thumbnailUrl: hasThumbnail ? thumb!.path : null, hasThumbnail, state: stateOf(hasThumbnail),
          sceneId: node.sceneId, sceneName: (node.sceneId && sceneNames.get(node.sceneId)) || null,
          createdAt: node.createdAt ? node.createdAt.toISOString() : null,
        });
      }));
    }
    canvasOf.into.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }
  return out;
}

const FILM = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
const SOUND = /\.(mp3|wav|m4a|aac|ogg|flac|aiff?)$/i;
const MODEL = /\.(glb|gltf)$/i;
/** What a canvas node shows: by its type, and for an `image` node by its file (an uploaded film and a 3D model are `image` nodes). */
function nodeKind(type: string, filePath: string): MissingCanvasFile['kind'] {
  if (type === 'audio' || SOUND.test(filePath)) return 'audio';
  if (type === 'video' || FILM.test(filePath)) return 'video';
  return MODEL.test(filePath) ? 'model' : 'image';
}

/** The first 200 characters of a text, on one line; null when there is none. */
function startOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 200) : null;
}

function nodeLabel(data: Record<string, unknown>): string | null {
  for (const key of ['label', 'title', 'name', 'originalName', 'filename']) { const text = startOf(data[key]); if (text) return text; }
  return null;
}

/** When each asset was made and the start of its prompt (read for a report only, never for the cached set). */
async function details(ids: string[]): Promise<Map<string, { createdAt: string | null; prompt: string | null }>> {
  const out = new Map<string, { createdAt: string | null; prompt: string | null }>();
  for (let at = 0; at < ids.length; at += 500) {
    const rows = await db.select({ id: assets.id, createdAt: assets.createdAt, metadata: assets.metadata }).from(assets).where(and(inArray(assets.id, ids.slice(at, at + 500)), activeAsset));
    for (const row of rows) out.set(row.id, { createdAt: row.createdAt ? row.createdAt.toISOString() : null, prompt: startOf((row.metadata as Record<string, unknown> | null)?.prompt) });
  }
  return out;
}

function byProject(list: MissingAsset[], use: Map<string, MissingAssetUse>, more: Map<string, { createdAt: string | null; prompt: string | null }>): ProjectMissingMedia[] {
  const groups = new Map<string | null, MissingAssetReport[]>();
  for (const m of list) {
    if (!groups.has(m.projectId)) groups.set(m.projectId, []);
    groups.get(m.projectId)!.push({ ...m, state: stateOf(m.hasThumbnail), createdAt: more.get(m.assetId)?.createdAt ?? null, prompt: more.get(m.assetId)?.prompt ?? null, usedIn: use.get(m.assetId)! });
  }
  return [...groups].map(([projectId, files]) => ({
    projectId, missing: files.length, withThumbnail: files.filter((f) => f.hasThumbnail).length, canvasMissing: 0, total: files.length,
    files: files.sort((a, b) => a.name.localeCompare(b.name) || a.assetId.localeCompare(b.assetId)),
  })).sort((a, b) => (a.projectId ?? '').localeCompare(b.projectId ?? ''));
}

/**
 * Everything, per workspace and per project: for a server administrator and the script.
 * A project's canvas files are counted (`canvasMissing`) by the cached check, the same numbers
 * the project list shows, so a project whose only missing files are canvas files is listed too.
 */
export async function missingMediaReport(opts: { force?: boolean } = {}): Promise<MissingMediaReport> {
  const snap = await snapshot(opts.force);
  const list = [...snap.missing.values()];
  const use = await uses(list);
  const more = await details(list.map((m) => m.assetId));
  const workspaces = new Map<string, MissingAsset[]>();
  for (const m of list) {
    if (!workspaces.has(m.workspaceId)) workspaces.set(m.workspaceId, []);
    workspaces.get(m.workspaceId)!.push(m);
  }
  // The workspace of every project that has canvas files (it may have no missing asset at all).
  const canvasProjects = [...snap.canvasFiles].filter(([, count]) => count > 0);
  const workspaceOf = new Map<string, string>();
  for (let at = 0; at < canvasProjects.length; at += 500) {
    const rows = await db.select({ id: projects.id, workspaceId: projects.workspaceId }).from(projects)
      .where(inArray(projects.id, canvasProjects.slice(at, at + 500).map(([id]) => id)));
    for (const row of rows) workspaceOf.set(row.id, row.workspaceId);
  }
  const groups = new Map<string, ProjectMissingMedia[]>([...workspaces].map(([workspaceId, items]) => [workspaceId, byProject(items, use, more)]));
  for (const [projectId, count] of canvasProjects) {
    const workspaceId = workspaceOf.get(projectId);
    if (!workspaceId) continue;
    if (!groups.has(workspaceId)) groups.set(workspaceId, []);
    const of = groups.get(workspaceId)!;
    let project = of.find((p) => p.projectId === projectId);
    if (!project) { project = { projectId, missing: 0, withThumbnail: 0, canvasMissing: 0, total: 0, files: [] }; of.push(project); }
    project.canvasMissing = count;
    project.total = project.missing + count;
  }
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const out = [...groups].map(([workspaceId, of]) => {
    const sorted = of.sort((a, b) => (a.projectId ?? '').localeCompare(b.projectId ?? ''));
    const missing = sum(sorted.map((p) => p.missing)), canvasMissing = sum(sorted.map((p) => p.canvasMissing));
    return { workspaceId, missing, canvasMissing, total: missing + canvasMissing, projects: sorted };
  }).sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  const canvasMissing = sum(out.map((w) => w.canvasMissing));
  return { checkedAt: new Date(snap.at).toISOString(), checked: snap.checked, missing: list.length, canvasMissing, total: list.length + canvasMissing, workspaces: out };
}

/** One project's part: for its members. */
export async function projectMissingMedia(projectId: string, opts: { force?: boolean } = {}): Promise<ProjectMissingMedia & { checkedAt: string }> {
  const snap = await snapshot(opts.force);
  const list = [...snap.missing.values()].filter((m) => m.projectId === projectId);
  const canvasFiles: MissingCanvasFile[] = [];
  const [group] = byProject(list, await uses(list, { projectId, into: canvasFiles }), await details(list.map((m) => m.assetId)));
  const part = group ?? { projectId, missing: 0, withThumbnail: 0, files: [] };
  return { checkedAt: new Date(snap.at).toISOString(), ...part, canvasFiles, canvasMissing: canvasFiles.length, total: part.missing + canvasFiles.length };
}

/**
 * What `npm run media:check` prints: counts per workspace and project, by id. Never a file
 * name, a project's or a person's name, or an address.
 */
export function reportLines(report: MissingMediaReport): string[] {
  const lines = [`Checked ${report.checked} own file(s) of assets (not in the trash). Missing on disk: ${report.missing}. Own files of canvas nodes missing: ${report.canvasMissing}. In all: ${report.total}.`];
  for (const w of report.workspaces) {
    lines.push(`Workspace ${w.workspaceId}: ${w.missing} missing; ${w.canvasMissing} canvas file(s) missing; ${w.total} in all`);
    for (const p of w.projects) {
      const used = p.files.filter((f) => f.usedIn.canvasNodes.length + f.usedIn.takes.length > 0).length;
      lines.push(`  ${p.projectId ? `project ${p.projectId}` : 'no project'}: ${p.missing} missing (${p.withThumbnail} with a thumbnail left, ${used} in use on a canvas or in a take); ${p.canvasMissing} canvas file(s) missing; ${p.total} in all`);
    }
  }
  if (report.total > 0) lines.push('Nothing was changed. A missing original cannot be fetched back by the server: restore the files from a backup of the uploads folder, or generate or upload them again.');
  return lines;
}
