/**
 * Purging the asset trash: `npm run purge:assets -- --older-than 30d [--apply] [--log <file>]` (dry without `--apply`)
 * (src/cli/purge-assets.ts). Never automatic.
 *
 * Every asset that has been in the trash longer than the given age is, one at a time:
 *   1. locked and checked again: still in the trash, still old enough, and nothing uses it
 *      (services/asset-usage.ts). One that is now in use is skipped and logged.
 *   2. removed from the database with its versions (and, by cascade, its tags).
 *   3. its files in the uploads folder (its URL, thumbnail, and its versions' URLs and
 *      thumbnails) deleted, but only a file that no other row refers to (`FILE_REFERENCES`:
 *      another asset or version, a canvas node or saved canvas version, a project picture, a
 *      shot thumbnail, a reference pin, audio, a voice-over…). A file outside the uploads
 *      folder, or an external URL, is never touched.
 *      With each file that goes (or that is already gone from the disk), the FIRST-FRAME
 *      PICTURE that was written for it when it was an animated still
 *      (`thumbs/<name>.first-frame.png`, services/still-frame.ts) goes too: no row names that
 *      file, it is the source file's by name (lib/first-frame.ts), so nothing else would ever
 *      remove it. One that belongs to a file that is kept (shared) is kept. Deleting one is
 *      always safe: it is made again the next time a film needs it.
 * Project snapshots (backups) do not keep a file: they may name a purged asset.
 *
 * Every deleted file is logged as one JSON line (path, size, assetId, timestamp) in the log
 * file, by default `<uploads>/.purge-log/purge-<timestamp>.jsonl` (a dot folder, which the
 * server's static /uploads route never serves). `dryRun` changes nothing and writes no log:
 * it reports what would go.
 */
import fs from 'node:fs';
import path from 'node:path';
import { and, eq, isNotNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { assets, assetVersions } from '../db/schema.js';
import { assetUsage, likeNeedle, mediaKey, type Exec, type Usage } from './asset-usage.js';
import { containsPattern } from '../lib/sql-like.js';
import { FILE_REFERENCES } from '../lib/file-references.js';
import { FIRST_FRAME_DIR, firstFrameName } from '../lib/first-frame.js';

export { FILE_REFERENCES };

/** `30d`, `12h`, `45m`, `90s` (or a plain number of days) in milliseconds; null when invalid. */
export function parseAge(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([dhms]?)$/i.exec(text.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || 'd').toLowerCase();
  const ms = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }[unit as 'd' | 'h' | 'm' | 's'];
  return Number.isFinite(n) ? n * ms : null;
}

export interface PurgeOptions {
  /** Only assets in the trash for longer than this. */
  olderThanMs: number;
  dryRun?: boolean;
  /** The folder `/uploads/…` URLs point into (the server's `uploads`). */
  uploadsDir: string;
  /** Where the JSON lines go; default `<uploadsDir>/.purge-log/purge-<timestamp>.jsonl`. */
  logFile?: string;
  now?: Date;
  /** Human-readable progress (console.log in the script). */
  say?: (line: string) => void;
}

export interface PurgedFile {
  path: string; url: string; size: number; assetId: string; timestamp: string;
  /** For a first-frame picture: the URL of the file it was made from. */
  derivedFrom?: string;
}
export interface PurgeReport {
  cutoff: string;
  dryRun: boolean;
  logFile: string | null;
  /** Assets removed (or, in a dry run, that would be). */
  purged: string[];
  /** Assets in use again: left in the trash. */
  skipped: { assetId: string; usedBy: Usage[] }[];
  /** Files deleted (or that would be). */
  files: PurgedFile[];
  /** Files left because another row refers to them, or missing on disk. */
  kept: { path: string; url: string; assetId: string; reason: 'shared' | 'missing' }[];
}

/** The local file an `/uploads/…` URL names, inside `uploadsDir` (never outside it). */
export function localFile(url: string, uploadsDir: string): string | null {
  const key = mediaKey(url);
  if (!key || !key.startsWith('/uploads/')) return null;
  const root = path.resolve(uploadsDir);
  const full = path.resolve(root, key.slice('/uploads/'.length));
  if (!full.startsWith(root + path.sep)) return null;
  // Never the purge's own logs.
  if (full.startsWith(path.join(root, '.purge-log') + path.sep)) return null;
  return full;
}

/** True when a row other than the asset `assetId` (and its versions) refers to `url`'s file. */
export async function fileReferencedElsewhere(url: string, assetId: string, exec: Exec = db): Promise<boolean> {
  const key = mediaKey(url);
  if (!key) return false;
  const pattern = containsPattern(likeNeedle(key));
  for (const ref of FILE_REFERENCES) {
    const where = sql.join(ref.columns.map((c) => sql`${sql.raw(c)} like ${pattern}`), sql` or `);
    const self = ref.self ? sql` and ${sql.raw(ref.self)}::text <> ${assetId}` : sql``;
    const result: any = await exec.execute(sql`select 1 from ${sql.raw(ref.table)} where (${where})${self} limit 1`);
    const rows = Array.isArray(result) ? result : result?.rows ?? [];
    if (rows.length > 0) return true;
  }
  return false;
}

function stamp(d: Date) {
  return d.toISOString().replace(/[:.]/g, '-');
}

/** Purges the trash (see the top of the file). */
export async function purgeAssets(opts: PurgeOptions): Promise<PurgeReport> {
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - opts.olderThanMs);
  const dryRun = !!opts.dryRun;
  const say = opts.say ?? (() => {});
  const logFile = dryRun ? null : opts.logFile ?? path.join(opts.uploadsDir, '.purge-log', `purge-${stamp(now)}.jsonl`);
  const report: PurgeReport = { cutoff: cutoff.toISOString(), dryRun, logFile, purged: [], skipped: [], files: [], kept: [] };
  const log = (entry: Record<string, unknown>) => {
    if (!logFile) return;
    fs.appendFileSync(logFile, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
  };
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    log({ event: 'purge-started', olderThanMs: opts.olderThanMs, cutoff: cutoff.toISOString(), uploadsDir: path.resolve(opts.uploadsDir) });
  }

  // assets-scope: purge (reads the trash on purpose)
  const candidates = await db.select({ id: assets.id }).from(assets)
    .where(and(isNotNull(assets.deletedAt), lt(assets.deletedAt, cutoff)))
    .orderBy(assets.deletedAt);
  say(`${candidates.length} asset(s) in the trash since before ${cutoff.toISOString()}${dryRun ? ' (dry run: nothing is deleted)' : ''}.`);

  for (const { id } of candidates) {
    const outcome = await db.transaction(async (tx) => {
      // assets-scope: purge (locks the trashed row, then checks it again)
      const [asset] = await tx.select().from(assets)
        .where(and(eq(assets.id, id), isNotNull(assets.deletedAt), lt(assets.deletedAt, cutoff))).for('update');
      if (!asset) return { kind: 'gone' as const };   // restored (or removed) meanwhile
      const usedBy = await assetUsage(asset, tx);
      if (usedBy.length > 0) return { kind: 'inUse' as const, asset, usedBy };
      const versions = await tx.select().from(assetVersions).where(eq(assetVersions.assetId, id));
      const urls = [...new Set([asset.url, asset.thumbnailUrl, ...versions.flatMap((v) => [v.url, v.thumbnailUrl])]
        .filter((u): u is string => !!u))];
      // Which files go: on disk, inside uploads, and named by no other row.
      const files: { url: string; file: string; size: number; derivedFrom?: string }[] = [];
      const seen = new Set<string>();
      // The first-frame picture of `file` (an animated still), when there is one on disk.
      const withFirstFrame = (file: string, url: string) => {
        const name = firstFrameName(file);
        const frame = path.join(path.resolve(opts.uploadsDir), FIRST_FRAME_DIR, name);
        if (frame === file || seen.has(frame)) return;
        let size: number;
        try { const stat = fs.lstatSync(frame); if (!stat.isFile()) return; size = stat.size; } catch { return; }
        seen.add(frame);
        files.push({ url: `/uploads/${FIRST_FRAME_DIR}/${name}`, file: frame, size, derivedFrom: url });
      };
      for (const url of urls) {
        const file = localFile(url, opts.uploadsDir);
        if (!file || seen.has(file)) continue;
        seen.add(file);
        if (await fileReferencedElsewhere(url, id, tx)) {
          report.kept.push({ path: file, url, assetId: id, reason: 'shared' });
          continue;
        }
        let size: number;
        try { size = fs.statSync(file).size; } catch {
          report.kept.push({ path: file, url, assetId: id, reason: 'missing' });
          withFirstFrame(file, url);   // the source is gone already; its first frame is nobody's
          continue;
        }
        files.push({ url, file, size });
        withFirstFrame(file, url);
      }
      if (!dryRun) {
        await tx.delete(assetVersions).where(eq(assetVersions.assetId, id));
        await tx.delete(assets).where(eq(assets.id, id));
      }
      return { kind: 'purge' as const, asset, files };
    });

    if (outcome.kind === 'gone') continue;
    if (outcome.kind === 'inUse') {
      report.skipped.push({ assetId: id, usedBy: outcome.usedBy });
      log({ event: 'skipped', reason: 'asset_in_use', assetId: id, usedBy: outcome.usedBy });
      say(`  skipped ${id}: in use again (${outcome.usedBy.map((u) => `${u.kind} ${u.id}`).join(', ')})`);
      continue;
    }
    report.purged.push(id);
    log({ event: 'asset-purged', assetId: id, filename: outcome.asset.filename, url: outcome.asset.url,
      deletedAt: outcome.asset.deletedAt?.toISOString() ?? null });
    say(`  ${dryRun ? 'would purge' : 'purged'} ${id} (${outcome.asset.filename}, in the trash since ${outcome.asset.deletedAt?.toISOString()})`);
    // The rows are gone (committed): now the files.
    for (const f of outcome.files) {
      const timestamp = new Date().toISOString();
      if (!dryRun) {
        try { fs.unlinkSync(f.file); } catch (err) {
          log({ event: 'file-not-deleted', path: f.file, url: f.url, assetId: id, error: String(err) });
          say(`    could not delete ${f.file}: ${err}`);
          continue;
        }
        log({ event: 'file-deleted', path: f.file, url: f.url, size: f.size, assetId: id, timestamp, ...(f.derivedFrom ? { derivedFrom: f.derivedFrom } : {}) });
      }
      report.files.push({ path: f.file, url: f.url, size: f.size, assetId: id, timestamp, ...(f.derivedFrom ? { derivedFrom: f.derivedFrom } : {}) });
      say(`    ${dryRun ? 'would delete' : 'deleted'} ${f.file} (${f.size} bytes)`);
    }
  }
  for (const k of report.kept) {
    log({ event: 'file-kept', path: k.path, url: k.url, assetId: k.assetId, reason: k.reason });
    say(`    kept ${k.path} (${k.reason === 'shared' ? 'another row refers to it' : 'not on disk'})`);
  }
  log({ event: 'purge-finished', purged: report.purged.length, skipped: report.skipped.length, filesDeleted: report.files.length,
    bytes: report.files.reduce((n, f) => n + f.size, 0) });
  return report;
}

/** 1536 → "1536 bytes (1.5 KB)". */
export function bytesText(bytes: number): string {
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes, unit = '';
  for (const u of units) { if (value < 1024) break; value /= 1024; unit = u; }
  return unit ? `${bytes} bytes (${value.toFixed(1)} ${unit})` : `${bytes} bytes`;
}

/**
 * The lines the purge command ends with: rows by kind, files and the space they free (or, in
 * a dry run, would free).
 */
export function assetSummary(report: PurgeReport): string[] {
  const bytes = report.files.reduce((n, f) => n + f.size, 0);
  const lines = [
    `${report.dryRun ? 'Would purge' : 'Purged'} ${report.purged.length} asset(s) (each with its versions); ${report.skipped.length} skipped (in use again).`,
    `  files ${report.dryRun ? 'that would be deleted' : 'deleted'}: ${report.files.length}, ${bytesText(bytes)} ${report.dryRun ? 'would be freed' : 'freed'}`,
    `  files kept: ${report.kept.filter((k) => k.reason === 'shared').length} that another row refers to, ${report.kept.filter((k) => k.reason === 'missing').length} not on disk`,
  ];
  if (report.dryRun) lines.push('Nothing was changed: this was a dry run. To purge, run again with --apply.');
  return lines;
}
