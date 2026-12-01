/**
 * What uses an asset. `DELETE /api/assets/:id` refuses (409 `asset_in_use`) while anything
 * here does, and `npm run purge:assets` checks again right before it removes a trashed asset.
 * There is no force option: the user removes the use first (in Flimmer an undo does it in the
 * same step).
 *
 * An asset is used by
 *   canvasNode     a canvas node whose `data.assetId` is the asset, or whose `data.url` or
 *                  `data.thumbnailUrl` is the asset's URL or thumbnail, or one of its
 *                  versions' (the saved canvas, `canvas_objects`, which every client writes)
 *   take           a take of a shot (also of a deleted shot: it can be restored)
 *   shotReference  a reference pin of a shot whose URL or thumbnail is the asset's
 *   projectImage   a project whose picture is the asset's
 *   shot           a shot whose thumbnail is the asset's (also a deleted shot)
 *   character, location, prop
 *                  a library entity with the asset among its reference images
 *   entityState    a state (look) of a library entity with it among its reference images
 *   moodBoard      a mood board with it among its images
 *   sceneCostume   a character's costume in a scene, with it among the costume images
 *   scoutReport    a location scout's report with it among the photos
 *   radioPlay, animatic
 *                  the rendered audio or video of a radio play or an animatic
 *   assetVersion   another asset's version history: a version (of another asset) whose URL
 *                  or thumbnail is this asset's own (a save from a linked editor is uploaded,
 *                  an asset of its own, and recorded as a version of the image's original)
 *
 * URLs are compared as this server's `/uploads/...` path, whatever origin they were stored
 * with (`mediaKey`).
 */
import { and, eq, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  animatics, assets, assetVersions, canvasObjects, characters, entityStates, locations, moodBoards,
  projects, props, radioPlays, referencePins, sceneCharacters, scoutReports, shots, takes,
} from '../db/schema.js';
import { containsPattern } from '../lib/sql-like.js';

/** The database, or a transaction of it. */
export type Exec = Pick<typeof db, 'select' | 'execute'>;

export type UsageKind =
  | 'canvasNode' | 'take' | 'shotReference' | 'projectImage' | 'shot'
  | 'character' | 'location' | 'prop' | 'entityState' | 'moodBoard' | 'sceneCostume' | 'scoutReport'
  | 'radioPlay' | 'animatic' | 'assetVersion';

/** One use, as sent in `usedBy`: the kind, the id of what uses the asset, and where it is. */
export interface Usage {
  kind: UsageKind;
  id: string;
  projectId?: string;
  shotId?: string;
  assetId?: string;
  name?: string;
}

/**
 * The form a media URL is compared in: the path of a file under this server's `/uploads`
 * (`/uploads/user/x.png`, whatever origin or relative form it was stored in, without a query),
 * else the URL as stored. Null for nothing or a data: URL.
 */
export function mediaKey(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const u = url.trim();
  if (!u || u.startsWith('data:')) return null;
  const absolute = /^https?:\/\//i.test(u);
  try {
    const parsed = new URL(absolute ? u : u.startsWith('/') ? u : `/${u}`, 'http://local');
    if (parsed.pathname.startsWith('/uploads/')) return decodeURIComponent(parsed.pathname);
  } catch { /* not a URL: compared as stored */ }
  return u;
}

/** What a LIKE prefilter looks for: an uploads path without its leading slash (it matches
 * `/uploads/…`, `uploads/…` and `http://host/uploads/…`), else the URL itself. */
export function likeNeedle(key: string): string {
  return key.startsWith('/uploads/') ? key.slice(1) : key;
}

function keysOf(...urls: unknown[]): Set<string> {
  const keys = new Set<string>();
  for (const u of urls) {
    const k = mediaKey(u);
    if (k) keys.add(k);
  }
  return keys;
}

/** `col LIKE '%needle%'` for any of `keys` (false when there are none). */
function likeAny(column: unknown, keys: Iterable<string>, cast = false): SQL {
  const parts = [...keys].map((k) => cast
    ? sql`${column}::text like ${containsPattern(likeNeedle(k))}`
    : sql`${column} like ${containsPattern(likeNeedle(k))}`);
  return parts.length > 0 ? or(...parts)! : sql`false`;
}

const hasId = (column: unknown, id: string) => sql`${column} @> ${JSON.stringify([id])}::jsonb`;

type AssetRow = Pick<typeof assets.$inferSelect, 'id' | 'url' | 'thumbnailUrl'>;

/**
 * Everything that uses `asset` (see the top of the file). Empty when nothing does. Reads in
 * `exec`, so a caller in a transaction (trash, purge) sees what it locked.
 */
export async function assetUsage(asset: AssetRow, exec: Exec = db): Promise<Usage[]> {
  const id = asset.id;
  const own = keysOf(asset.url, asset.thumbnailUrl);
  // The asset's own versions are what a node may show of it.
  const versions = await exec.select({ url: assetVersions.url, thumbnailUrl: assetVersions.thumbnailUrl })
    .from(assetVersions).where(eq(assetVersions.assetId, id));
  const shown = keysOf(asset.url, asset.thumbnailUrl, ...versions.flatMap((v) => [v.url, v.thumbnailUrl]));
  const matches = (...urls: unknown[]) => urls.some((u) => { const k = mediaKey(u); return !!k && shown.has(k); });
  const usage: Usage[] = [];

  // Canvas nodes.
  const nodes = await exec.select({ id: canvasObjects.id, projectId: canvasObjects.projectId, data: canvasObjects.data })
    .from(canvasObjects)
    .where(or(sql`${canvasObjects.data}->>'assetId' = ${id}`, likeAny(canvasObjects.data, shown, true)));
  for (const n of nodes) {
    const d = (n.data ?? {}) as Record<string, unknown>;
    if (d.assetId === id || matches(d.url, d.thumbnailUrl)) usage.push({ kind: 'canvasNode', id: n.id, projectId: n.projectId });
  }

  // Takes (of any shot, deleted ones too: they can be restored with their takes).
  for (const t of await exec.select({ id: takes.id, shotId: takes.shotId }).from(takes).where(eq(takes.assetId, id))) {
    usage.push({ kind: 'take', id: t.id, shotId: t.shotId });
  }

  // Shot references (reference pins).
  const pins = await exec.select({ id: referencePins.id, shotId: referencePins.shotId, projectId: referencePins.projectId,
    url: referencePins.url, thumbnailUrl: referencePins.thumbnailUrl })
    .from(referencePins).where(or(likeAny(referencePins.url, shown), likeAny(referencePins.thumbnailUrl, shown)));
  for (const p of pins) if (matches(p.url, p.thumbnailUrl)) usage.push({ kind: 'shotReference', id: p.id, shotId: p.shotId, projectId: p.projectId });

  // The project's picture.
  const pictures = await exec.select({ id: projects.id, name: projects.name, thumbnailUrl: projects.thumbnailUrl })
    .from(projects).where(likeAny(projects.thumbnailUrl, shown));
  for (const p of pictures) if (matches(p.thumbnailUrl)) usage.push({ kind: 'projectImage', id: p.id, projectId: p.id, name: p.name });

  // A shot's thumbnail. shots-scope: include-deleted (a deleted shot comes back with its thumbnail)
  const thumbs = await exec.select({ id: shots.id, name: shots.name, thumbnailUrl: shots.thumbnailUrl })
    .from(shots).where(likeAny(shots.thumbnailUrl, shown));
  for (const s of thumbs) if (matches(s.thumbnailUrl)) usage.push({ kind: 'shot', id: s.id, name: s.name });

  // The library: entities and their states (looks).
  for (const [kind, table] of [['character', characters], ['location', locations], ['prop', props]] as const) {
    const rows = await exec.select({ id: table.id, name: table.name, projectId: table.projectId })
      .from(table).where(hasId(table.referenceAssetIds, id));
    for (const r of rows) usage.push({ kind, id: r.id, name: r.name, projectId: r.projectId });
  }
  for (const s of await exec.select({ id: entityStates.id, name: entityStates.label }).from(entityStates)
    .where(hasId(entityStates.referenceAssetIds, id))) {
    usage.push({ kind: 'entityState', id: s.id, name: s.name });
  }

  for (const m of await exec.select({ id: moodBoards.id, name: moodBoards.name, projectId: moodBoards.projectId })
    .from(moodBoards).where(hasId(moodBoards.imageAssetIds, id))) {
    usage.push({ kind: 'moodBoard', id: m.id, name: m.name, projectId: m.projectId });
  }
  for (const c of await exec.select({ id: sceneCharacters.id }).from(sceneCharacters)
    .where(hasId(sceneCharacters.costumeAssetIds, id))) {
    usage.push({ kind: 'sceneCostume', id: c.id });
  }
  for (const r of await exec.select({ id: scoutReports.id, projectId: scoutReports.projectId }).from(scoutReports)
    .where(hasId(scoutReports.photoAssetIds, id))) {
    usage.push({ kind: 'scoutReport', id: r.id, projectId: r.projectId });
  }
  for (const r of await exec.select({ id: radioPlays.id, name: radioPlays.name, projectId: radioPlays.projectId })
    .from(radioPlays).where(eq(radioPlays.audioAssetId, id))) {
    usage.push({ kind: 'radioPlay', id: r.id, name: r.name, projectId: r.projectId });
  }
  for (const a of await exec.select({ id: animatics.id, name: animatics.name, projectId: animatics.projectId })
    .from(animatics).where(eq(animatics.videoAssetId, id))) {
    usage.push({ kind: 'animatic', id: a.id, name: a.name, projectId: a.projectId });
  }

  // Another asset's version history holding this asset's own file.
  if (own.size > 0) {
    const others = await exec.select({ id: assetVersions.id, assetId: assetVersions.assetId, url: assetVersions.url,
      thumbnailUrl: assetVersions.thumbnailUrl })
      .from(assetVersions)
      .where(and(ne(assetVersions.assetId, id),
        or(likeAny(assetVersions.url, own), likeAny(assetVersions.thumbnailUrl, own))));
    for (const v of others) {
      if ([v.url, v.thumbnailUrl].some((u) => { const k = mediaKey(u); return !!k && own.has(k); })) {
        usage.push({ kind: 'assetVersion', id: v.id, assetId: v.assetId });
      }
    }
  }
  return usage;
}
