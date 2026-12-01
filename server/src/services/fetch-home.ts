/**
 * `npm run fetch-home`: FETCHES BACK, from a provider, an original that is not on the server's
 * disk, when the asset still names where the provider keeps it. DRY UNLESS `--apply` IS GIVEN.
 *
 * WHAT IS LOOKED AT. Every asset that is not in the trash (as `npm run media:check`,
 * services/missing-media.ts). Its original is "not here" when:
 *  - its `url` is one of this server's own files (lib/own-address.ts) and that file is missing
 *    on disk: the same check as media:check; or
 *  - its `url` is a provider's address: the original was never fetched (image, video, upscale
 *    and quick actions fell back to the provider's address when a download failed, until
 *    2026-11-16; that is how a take could come to point at fal's CDN).
 * WHERE THE PROVIDER'S ADDRESS IS: the asset's `url` itself in the second case; in the first,
 * its `metadata`: `providerUrl` (what upscales kept until 2026-11-16), `sourceUrl` and
 * `resultUrl` (the names a provider's result address has had). No other field is read.
 *
 * WHAT CAN BE FETCHED: only an address on a provider's RESULT host (lib/provider-hosts.ts,
 * `resultHostOf`: today fal's CDN), fetched WITHOUT any key, from a public address only, and
 * following NO redirect (a redirect points at something else: it is counted as failed). An
 * address on any other host is never fetched; it is counted per host. No key is read at all.
 *
 * WITH `--apply`, for each one that can be fetched:
 *   1. it is downloaded to a temporary name in the folder it goes to;
 *   2. it must be what the asset is, by the same check as a new generation: a picture (PNG,
 *      JPEG or WebP, read from its own bytes, with a size) for an `image` asset, a film (ffprobe
 *      reads it and finds a picture) for a `video` asset; anything else is removed again;
 *   3. it gets its name with a hard link, which fails if a file of that name exists: A FILE
 *      THAT IS ALREADY THERE IS NEVER WRITTEN OVER. The name is the asset's own missing file
 *      (an own `url`), or `/uploads/generated/fetched-<asset id>.<ext>` (a provider `url`);
 *   4. the asset row is changed only then, and only if it still says what it said when it was
 *      read: `url` to the local path (a provider `url`), `fileSize`, `mimeType`, and
 *      `metadata.fetchedHome` = {host, at}. The provider's address is not written anywhere new.
 * NOTHING IS DELETED: no row, no file (but the temporary file of a failed download).
 * Takes point at assets (`takes.asset_id`), so a take's original comes back with its asset;
 * the report counts the takes per provider.
 *
 * BEFORE `--apply`: take a `pg_dump` of the database (docs/STANDALONE.md, "Fetching originals
 * back"). The report prints counts, ids and hosts, never an address, a file name or a key.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import sharp from 'sharp';
import { db } from '../db/index.js';
import { assets, takes } from '../db/schema.js';
import { activeAsset } from '../db/active.js';
import { configuredOrigins } from '../lib/own-address.js';
import { resultHostOf } from '../lib/provider-hosts.js';
import { pinnedFetch } from '../lib/pinned-fetch.js';
import { uploadsDir } from '../lib/paths.js';
import { ownFileOf } from './missing-media.js';
import { checkUploadedFilm } from './ffmpeg-exec.js';

/** The metadata fields that may hold a provider's result address. */
export const SOURCE_FIELDS = ['providerUrl', 'sourceUrl', 'resultUrl'] as const;

export interface FetchHomeCandidate {
  assetId: string;
  workspaceId: string;
  projectId: string | null;
  type: string;
  provider: string;
  host: string;
  /** Where the address came from: `url` or `metadata.<field>`. */
  from: string;
  /** The file it goes to (an own `url`'s missing file, or a new name under generated/). */
  target: { urlPath: string; file: string };
  takes: number;
  /** Internal: the address and the row's url as read. Never printed. */
  source: string;
  storedUrl: string;
}

export type FetchFailure = 'not_fetched' | 'redirect' | 'not_found' | 'not_a_picture' | 'not_a_film' | 'cannot_check_film' | 'already_there' | 'changed_meanwhile' | 'unsupported_type';

export interface FetchHomeReport {
  applied: boolean;
  checked: number;
  /** Per provider: what could be fetched back (and, with --apply, what was). */
  providers: { provider: string; assets: number; takes: number; fetched: number; failed: number }[];
  total: { assets: number; takes: number; fetched: number; failed: number };
  /** Missing originals whose address is on a host that is not a provider's result host: never fetched. */
  otherHosts: { host: string; assets: number }[];
  /** Own originals missing on disk with no provider address at all. */
  noSource: number;
  /** With --apply: why the ones that failed failed (counts), and which assets (ids). */
  failures: { reason: FetchFailure; assets: string[] }[];
  fetchedAssets: string[];
}

export interface FetchHomeOptions {
  apply?: boolean;
  /** Only this workspace / project. */
  workspaceId?: string;
  projectId?: string;
  /** At most this many fetches (with --apply). */
  limit?: number;
  say?: (line: string) => void;
}

const EXT_BY_TYPE: Record<string, string> = { image: 'png', video: 'mp4' };

function hostOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  try { return new URL(value).hostname || null; } catch { return null; }
}

function exists(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** Reads the assets and decides, per asset, what could be fetched. Changes nothing. */
export async function fetchHomeCandidates(opts: FetchHomeOptions = {}): Promise<{
  checked: number; candidates: FetchHomeCandidate[]; otherHosts: Map<string, number>; noSource: number;
}> {
  const origins = configuredOrigins();
  // Never an asset in the trash (src/db/active.ts).
  const conditions: SQL[] = [];
  if (opts.workspaceId) conditions.push(eq(assets.workspaceId, opts.workspaceId));
  if (opts.projectId) conditions.push(eq(assets.projectId, opts.projectId));
  const rows = await db.select({
    id: assets.id, workspaceId: assets.workspaceId, projectId: assets.projectId, type: assets.type,
    url: assets.url, metadata: assets.metadata,
  }).from(assets).where(and(activeAsset, ...conditions));

  const candidates: FetchHomeCandidate[] = [];
  const otherHosts = new Map<string, number>();
  let noSource = 0;
  let checked = 0;
  for (const row of rows) {
    const own = ownFileOf(row.url, origins);
    let source: string | null = null;
    let from = '';
    if (own) {
      checked++;
      if (exists(own.file)) continue;
      const meta = (row.metadata ?? {}) as Record<string, unknown>;
      for (const field of SOURCE_FIELDS) {
        if (typeof meta[field] === 'string' && hostOrNull(meta[field])) { source = meta[field] as string; from = `metadata.${field}`; break; }
      }
      if (!source) { noSource++; continue; }
    } else {
      // Not one of the server's files: a provider's address (or another site's).
      if (!hostOrNull(row.url)) continue;
      checked++;
      source = row.url;
      from = 'url';
    }
    const at = resultHostOf(source);
    if (!at) {
      const host = hostOrNull(source) ?? '[no host]';
      otherHosts.set(host, (otherHosts.get(host) ?? 0) + 1);
      continue;
    }
    const target = own
      ? { urlPath: own.path, file: own.file }
      : (() => {
        const name = `fetched-${row.id}.${EXT_BY_TYPE[row.type] ?? 'bin'}`;
        return { urlPath: `/uploads/generated/${name}`, file: path.join(uploadsDir('generated'), name) };
      })();
    candidates.push({
      assetId: row.id, workspaceId: row.workspaceId, projectId: row.projectId, type: row.type,
      provider: at.provider, host: at.host, from, target, takes: 0, source, storedUrl: row.url,
    });
  }

  if (candidates.length) {
    const counts = await db.select({ assetId: takes.assetId, n: sql<number>`count(*)::int` }).from(takes)
      .where(inArray(takes.assetId, candidates.map((c) => c.assetId))).groupBy(takes.assetId);
    const byAsset = new Map(counts.map((c) => [c.assetId, Number(c.n)]));
    for (const c of candidates) c.takes = byAsset.get(c.assetId) ?? 0;
  }
  return { checked, candidates, otherHosts, noSource };
}

class FetchRefused extends Error {
  constructor(readonly reason: FetchFailure) { super(reason); }
}

/** Downloads one, checks it, gives it its name. Returns what the row gets. */
async function fetchOne(c: FetchHomeCandidate): Promise<{ fileSize: number; mimeType: string }> {
  if (!EXT_BY_TYPE[c.type]) throw new FetchRefused('unsupported_type');
  if (exists(c.target.file)) throw new FetchRefused('already_there');
  fs.mkdirSync(path.dirname(c.target.file), { recursive: true });
  const temp = path.join(path.dirname(c.target.file), `.fetch-home-${process.pid}-${c.assetId}.part`);
  try {
    let res: Response;
    try {
      // Public addresses only, no key, no redirect.
      res = await pinnedFetch(c.source, { allowPrivate: false, redirects: 0, subject: 'result', signal: AbortSignal.timeout(300_000) });
    } catch (err) {
      throw new FetchRefused((err as { reason?: string }).reason === 'redirect' ? 'redirect' : 'not_fetched');
    }
    if (res.status === 404 || res.status === 410 || res.status === 403) { await res.body?.cancel().catch(() => {}); throw new FetchRefused('not_found'); }
    if (!res.ok || !res.body) { await res.body?.cancel().catch(() => {}); throw new FetchRefused('not_fetched'); }
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(temp, { flags: 'wx' }));

    let mimeType: string;
    if (c.type === 'image') {
      const meta = await sharp(temp).metadata().catch(() => null);
      if (!meta || !['png', 'jpeg', 'webp'].includes(meta.format ?? '') || !meta.width || !meta.height) throw new FetchRefused('not_a_picture');
      mimeType = meta.format === 'jpeg' ? 'image/jpeg' : `image/${meta.format}`;
    } else {
      let film: ReturnType<typeof checkUploadedFilm>;
      try { film = checkUploadedFilm(temp, '', path.basename(c.target.file)); } catch { throw new FetchRefused('not_a_film'); }
      // Without ffprobe a film cannot be told from anything else: it is not taken.
      if (!film) throw new FetchRefused('cannot_check_film');
      mimeType = 'video/mp4';
    }
    // The name, never over a file that is there (a hard link fails if it exists).
    try { fs.linkSync(temp, c.target.file); } catch { throw new FetchRefused('already_there'); }
    return { fileSize: fs.statSync(c.target.file).size, mimeType };
  } finally {
    try { fs.unlinkSync(temp); } catch { /* not made */ }
  }
}

/** The dry run, or with `apply` the fetching. */
export async function fetchHome(opts: FetchHomeOptions = {}): Promise<FetchHomeReport> {
  const say = opts.say ?? (() => {});
  const { checked, candidates, otherHosts, noSource } = await fetchHomeCandidates(opts);
  const perProvider = new Map<string, { provider: string; assets: number; takes: number; fetched: number; failed: number }>();
  for (const c of candidates) {
    const p = perProvider.get(c.provider) ?? { provider: c.provider, assets: 0, takes: 0, fetched: 0, failed: 0 };
    p.assets++; p.takes += c.takes;
    perProvider.set(c.provider, p);
  }
  const failures = new Map<FetchFailure, string[]>();
  const fetchedAssets: string[] = [];
  if (opts.apply) {
    let done = 0;
    for (const c of candidates) {
      if (opts.limit !== undefined && done >= opts.limit) break;
      done++;
      const p = perProvider.get(c.provider)!;
      try {
        const got = await fetchOne(c);
        const meta = sql`coalesce(${assets.metadata}, '{}'::jsonb) || ${JSON.stringify({ fetchedHome: { host: c.host, at: new Date().toISOString() } })}::jsonb`;
        const changed = await db.update(assets)
          .set({ ...(c.from === 'url' ? { url: c.target.urlPath } : {}), fileSize: got.fileSize, mimeType: got.mimeType, metadata: meta, updatedAt: new Date() })
          .where(and(eq(assets.id, c.assetId), eq(assets.url, c.storedUrl), isNull(assets.deletedAt)))
          .returning({ id: assets.id });
        if (changed.length === 0) {
          // The row changed while the file came: the file stays (nothing is deleted), the row is as it is.
          throw new FetchRefused('changed_meanwhile');
        }
        p.fetched++;
        fetchedAssets.push(c.assetId);
        say(`fetched ${c.assetId} (${c.provider}, ${c.type}, from ${c.from})`);
      } catch (err) {
        const reason: FetchFailure = err instanceof FetchRefused ? err.reason : 'not_fetched';
        p.failed++;
        failures.set(reason, [...(failures.get(reason) ?? []), c.assetId]);
        say(`not fetched ${c.assetId} (${c.provider}): ${reason}`);
      }
    }
  }
  const providers = [...perProvider.values()].sort((a, b) => a.provider.localeCompare(b.provider));
  const sum = (k: 'assets' | 'takes' | 'fetched' | 'failed') => providers.reduce((n, p) => n + p[k], 0);
  return {
    applied: !!opts.apply, checked, providers,
    total: { assets: sum('assets'), takes: sum('takes'), fetched: sum('fetched'), failed: sum('failed') },
    otherHosts: [...otherHosts].map(([host, n]) => ({ host, assets: n })).sort((a, b) => b.assets - a.assets || a.host.localeCompare(b.host)),
    noSource,
    failures: [...failures].map(([reason, ids]) => ({ reason, assets: ids })),
    fetchedAssets,
  };
}

/** The report as lines: counts, ids and hosts only. */
export function fetchHomeLines(r: FetchHomeReport): string[] {
  const lines = [
    r.applied ? 'fetch-home --apply: fetched what could be fetched.' : 'fetch-home (dry run): nothing was fetched or changed. Take a pg_dump, then run with --apply.',
    `Originals looked at: ${r.checked}.`,
  ];
  if (r.providers.length === 0) lines.push('Nothing to fetch back from a provider.');
  for (const p of r.providers) {
    lines.push(`  ${p.provider}: ${p.assets} asset(s), used by ${p.takes} take(s)${r.applied ? `; fetched ${p.fetched}, not fetched ${p.failed}` : ''}`);
  }
  lines.push(`Total: ${r.total.assets} asset(s), ${r.total.takes} take(s)${r.applied ? `; fetched ${r.total.fetched}, not fetched ${r.total.failed}` : ''}.`);
  if (r.otherHosts.length) {
    lines.push('Missing, at an address that is not a provider\'s result host (never fetched):');
    for (const h of r.otherHosts) lines.push(`  ${h.host}: ${h.assets}`);
  }
  if (r.noSource) lines.push(`Missing, with no provider address at all: ${r.noSource} (npm run media:check lists them).`);
  for (const f of r.failures) lines.push(`Not fetched, ${f.reason}: ${f.assets.length} (${f.assets.join(', ')})`);
  return lines;
}

/** The script's arguments (scripts/fetch-home.ts). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FETCH_HOME_USAGE = 'Usage: npm run fetch-home -- [--apply] [--json] [--limit N] [--workspace <id>] [--project <id>]';

export function parseFetchHomeArgs(argv: string[]): { apply: boolean; json: boolean; limit?: number; workspaceId?: string; projectId?: string } | { error: string } {
  const out: { apply: boolean; json: boolean; limit?: number; workspaceId?: string; projectId?: string } = { apply: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
    else if (a === '--json') out.json = true;
    else if (a === '--limit') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1) return { error: '--limit needs a whole number of at least 1.' };
      out.limit = n;
    } else if (a === '--workspace' || a === '--project') {
      const id = argv[++i] ?? '';
      if (!UUID.test(id)) return { error: `${a} needs an id.` };
      if (a === '--workspace') out.workspaceId = id; else out.projectId = id;
    } else return { error: `Unknown argument: ${a}` };
  }
  return out;
}
