/**
 * Missing media: a file the database refers to that is not on disk.
 *
 * The backups cover a damaged database (backup.ts). This is the other half: the database is
 * fine and a media file is gone (deleted by hand, lost by a sync tool or a disk repair). The
 * helper notices by comparing every file reference in the database (`FILE_REFERENCES`, the
 * same list the purge of the asset trash trusts) with the files under `uploads/`, and can put
 * the missing ones back from the backups' media store.
 *
 * When: once after start, before every backup, and when the app asks (`GET /local/media/missing`).
 * `GET /local/backups` only reports the latest answer, it never runs the check.
 *
 * What it costs (measured, 5 000 referenced files, embedded database, APFS): the queries about
 * 40 ms, the `stat` calls about 10 ms. The store is only read when something is missing.
 *
 * FIRST-FRAME PICTURES (`thumbs/<name>.first-frame.png`, services/still-frame.ts: the still a
 * film uses for an animated GIF or PNG). No row names one; it is its source file's, by name
 * (lib/first-frame.ts). The check knows them in three ways:
 *  - one whose source file some row still refers to (a row in the trash counts) is nothing to
 *    report;
 *  - one whose source no row refers to any more is an ORPHAN, and is reported
 *    (`orphanedFirstFrames`, `orphanedFirstFrameFiles`). The purge of the asset trash removes
 *    the first frame with its source (services/asset-purge.ts); an orphan is what an earlier
 *    purge, or a deletion by hand, left. The check deletes nothing, here as everywhere;
 *  - one that is NOT on disk is not "missing": it is not in a backup's way and needs no
 *    restoring, because it is made again the next time a film needs it (`stillForFilm`).
 * Other files under uploads that no row names are still not the check's business.
 *
 * Restoring (`POST /local/media/restore-missing`) copies a missing file back from the store (a
 * clone where the volume can). It never deletes and never overwrites: the copy is made beside
 * the uploads folder and then linked into place, which fails if a file is there by then.
 */
import { isOwnOrigin } from '../lib/own-address.js';
import fs from 'node:fs';
import path from 'node:path';
import { FILE_REFERENCES } from '../lib/file-references.js';
import { FIRST_FRAME_DIR, firstFrameSource } from '../lib/first-frame.js';
import { locateInStore, MEDIA_STORE, systemCloner, type Cloner } from './backup.js';

/** The part of a database client the check needs (PGlite has it). */
export interface Queryable {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** How many names an answer lists at most. The counts are always complete. */
export const MAX_NAMES = 20;


/**
 * The path under the uploads folder a stored reference names (`user/x.png`), or null when it
 * names something else: an external URL, a data: URL, plain text. Understood: `/uploads/…`,
 * `uploads/…`, `http://localhost:<port>/uploads/…` (what a server-mode library stored), and an
 * absolute file path inside `uploadsRoot` (script chat attachments; the app's folder has a
 * blank in its name). A query string or fragment
 * is not part of the file. A path that leaves the folder (`..`) names nothing.
 */
export function uploadsRelative(value: unknown, uploadsRoot: string): string | null {
  if (typeof value !== 'string') return null;
  let v = value.trim();
  if (!v || v.length > 2000) return null;
  const root = path.resolve(uploadsRoot);
  if (v.startsWith(root + path.sep)) {
    const full = path.resolve(v);
    return full.startsWith(root + path.sep) ? path.relative(root, full) : null;
  }
  // A sentence that mentions uploads/ is not a reference. A blank is only possible in the plain
  // `/uploads/<name>` form (an upload keeps its extension, which can be anything).
  if (/[\n\r\t]/.test(v) || (/\s/.test(v) && !v.startsWith('/uploads/'))) return null;
  if (/^https?:\/\//i.test(v)) {
    try {
      const url = new URL(v);
      // Loopback on any port, or an address the server is configured with (lib/own-address.ts).
      if (!isOwnOrigin(url)) return null;
      v = url.pathname;
    } catch { return null; }
  } else {
    v = v.split(/[?#]/)[0];
    if (v.startsWith('uploads/')) v = `/${v}`;
  }
  if (!v.startsWith('/uploads/')) return null;
  try { v = decodeURIComponent(v); } catch { return null; }
  if (v.includes('\0') || v.includes('\\')) return null;
  const full = path.resolve(root, v.slice('/uploads/'.length));
  if (!full.startsWith(root + path.sep)) return null;
  const rel = path.relative(root, full);
  // Never the purge's own logs or other dot folders: they are not media.
  return rel.split(path.sep).some((segment) => segment.startsWith('.')) ? null : rel;
}

function collect(value: unknown, uploadsRoot: string, into: Set<string>): void {
  if (typeof value === 'string') {
    const rel = uploadsRelative(value, uploadsRoot);
    if (rel) into.add(rel);
  } else if (Array.isArray(value)) {
    for (const v of value) collect(v, uploadsRoot, into);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collect(v, uploadsRoot, into);
  }
}

/**
 * Every file under uploads that some row refers to, as paths relative to it. Rows in the trash
 * count: they can be restored. One query per column; a JSON column is read as text and every
 * string inside it looked at.
 */
export async function referencedFiles(client: Queryable, uploadsRoot: string): Promise<Set<string>> {
  const files = new Set<string>();
  for (const ref of FILE_REFERENCES) {
    for (const column of ref.columns) {
      const json = column.endsWith('::text');
      const { rows } = await client.query<{ v: string | null }>(
        `select ${column} as v from ${ref.table} where ${column} like '%uploads/%'`);
      for (const { v } of rows) {
        if (!v) continue;
        if (!json) { collect(v, uploadsRoot, files); continue; }
        try { collect(JSON.parse(v), uploadsRoot, files); } catch { /* not JSON after all */ }
      }
    }
  }
  return files;
}

/** One missing file: its path under uploads, and whether the backups hold a copy. */
export interface MissingFile { path: string; inBackup: boolean }

export interface MissingMedia {
  checkedAt: string;
  /** Files the database refers to. */
  referenced: number;
  /** Of those, not on disk. */
  missing: number;
  /** Of the missing, in the backups' media store. */
  restorable: number;
  /** At most `MAX_NAMES` of the missing, sorted by path; `truncated` when there are more. */
  files: MissingFile[];
  truncated: boolean;
  /** How long the check took (queries and file lookups). */
  durationMs: number;
  /** First-frame pictures whose source file no row refers to any more (see the top of the file). */
  orphanedFirstFrames: number;
  /** At most `MAX_NAMES` of them, as paths under uploads, sorted. */
  orphanedFirstFrameFiles: string[];
}

/**
 * The first-frame pictures under `uploads/thumbs` that belong to no referenced file: paths
 * under uploads, sorted. One folder listing; nothing is opened.
 */
export function orphanedFirstFrames(referenced: ReadonlySet<string>, uploadsRoot: string): string[] {
  let names: string[];
  try { names = fs.readdirSync(path.join(uploadsRoot, FIRST_FRAME_DIR)); } catch { return []; }
  const frames = names.filter((name) => firstFrameSource(name) !== null);
  if (frames.length === 0) return [];
  // A first frame is named after its source file without the extension, whatever folder that is in.
  const sources = new Set([...referenced].map((rel) => path.basename(rel).replace(/\.[^.]*$/, '')));
  return frames.filter((name) => !sources.has(firstFrameSource(name)!)).map((name) => path.join(FIRST_FRAME_DIR, name)).sort();
}

interface Found { report: MissingMedia; missing: Map<string, string | null> }

/** Compares `referenced` with the disk. `missing`: path → where it is in the store, or null. */
export async function findMissing(referenced: ReadonlySet<string>, uploadsRoot: string, backupDir: string, startedAt = Date.now()): Promise<Found> {
  const gone: string[] = [];
  let n = 0;
  for (const rel of referenced) {
    // lstat: a link someone put there is "something there", and is left alone.
    try { fs.lstatSync(path.join(uploadsRoot, rel)); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') gone.push(rel);
    }
    if (++n % 1000 === 0) await new Promise((r) => setImmediate(r));
  }
  gone.sort();
  const stored = locateInStore(backupDir, gone);
  const missing = new Map<string, string | null>(gone.map((p) => [p, stored.get(p) ?? null]));
  const orphans = orphanedFirstFrames(referenced, uploadsRoot);
  return {
    missing,
    report: {
      checkedAt: new Date().toISOString(),
      referenced: referenced.size,
      missing: gone.length,
      restorable: stored.size,
      files: gone.slice(0, MAX_NAMES).map((p) => ({ path: p, inBackup: stored.has(p) })),
      truncated: gone.length > MAX_NAMES,
      durationMs: Date.now() - startedAt,
      orphanedFirstFrames: orphans.length,
      orphanedFirstFrameFiles: orphans.slice(0, MAX_NAMES),
    },
  };
}

export type NotRestoredReason = 'not_in_backup' | 'failed';

export interface RestoreMissingResult {
  /** Files put back, and at most `MAX_NAMES` of their paths. */
  restored: number;
  restoredFiles: string[];
  /** Files still missing, and at most `MAX_NAMES` of them with the reason. */
  notRestored: number;
  notRestoredFiles: { path: string; reason: NotRestoredReason; message?: string }[];
  /** The check, run again afterwards. */
  missingMedia: MissingMedia;
}

/**
 * Copies each missing file that the store has back to its place. Nothing is deleted, nothing
 * overwritten: a path where something exists by now is left alone. Restored files are files of
 * their own (clones or copies, never links into the store), with the store's modification
 * time, so the next backup sees them as unchanged.
 */
export async function restoreFiles(missing: ReadonlyMap<string, string | null>, uploadsRoot: string, backupDir: string,
                                   cloner: Cloner = systemCloner): Promise<{ restored: string[]; failed: { path: string; reason: NotRestoredReason; message?: string }[] }> {
  const restored: string[] = [];
  const failed: { path: string; reason: NotRestoredReason; message?: string }[] = [];
  const store = path.join(backupDir, MEDIA_STORE);
  const staging = `${uploadsRoot}.restoring-missing-${process.pid}`;
  const within = (root: string, rel: string) => {
    const full = path.resolve(root, rel);
    return full.startsWith(path.resolve(root) + path.sep) ? full : null;
  };
  try {
    for (const [rel, stored] of missing) {
      if (stored === null) { failed.push({ path: rel, reason: 'not_in_backup' }); continue; }
      const from = within(store, stored);
      const to = within(uploadsRoot, rel);
      if (!from || !to) { failed.push({ path: rel, reason: 'failed', message: 'the path leaves the folder' }); continue; }
      try {
        const size = fs.statSync(from).size;
        fs.rmSync(staging, { recursive: true, force: true });
        fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
        await cloner([from], staging);
        const staged = path.join(staging, path.basename(from));
        if (fs.statSync(staged).size !== size) throw new Error('the copy is not whole');
        fs.mkdirSync(path.dirname(to), { recursive: true });
        try {
          fs.linkSync(staged, to); // fails when something is there: never an overwrite
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue; // it is back by other means: left alone
          throw err;
        }
        fs.unlinkSync(staged);
        restored.push(rel);
      } catch (err) {
        failed.push({ path: rel, reason: 'failed', message: err instanceof Error ? err.message.split('\n')[0] : String(err) });
      }
    }
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  return { restored, failed };
}

/**
 * The helper's one checker: remembers the latest answer for `GET /local/backups` and for the
 * backups (which must not forget a missing file), and lets one check run at a time.
 */
export class MediaChecker {
  /** The latest answer, or null before the first check has finished. */
  last: MissingMedia | null = null;
  /** Why the latest check failed, or null. */
  lastError: string | null = null;
  private running: Promise<Found> | null = null;
  private restoring: Promise<RestoreMissingResult> | null = null;
  private logged = -1;
  private loggedOrphans = 0;

  constructor(
    private readonly client: Queryable,
    private readonly uploadsRoot: string,
    private readonly backupDir: string,
    private readonly options: { cloner?: Cloner; log?: (line: string) => void } = {},
  ) {}

  private find(): Promise<Found> {
    this.running ??= (async () => {
      const started = Date.now();
      try {
        const found = await findMissing(await referencedFiles(this.client, this.uploadsRoot), this.uploadsRoot, this.backupDir, started);
        this.last = found.report;
        this.lastError = null;
        if (found.report.missing !== this.logged) {
          this.logged = found.report.missing;
          if (found.report.missing > 0) {
            (this.options.log ?? console.warn)(`[media] ${found.report.missing} of ${found.report.referenced} referenced media file(s) are missing; ${found.report.restorable} can be restored from the backups`);
          }
        }
        if (found.report.orphanedFirstFrames !== this.loggedOrphans) {
          this.loggedOrphans = found.report.orphanedFirstFrames;
          if (found.report.orphanedFirstFrames > 0) {
            (this.options.log ?? console.warn)(`[media] ${found.report.orphanedFirstFrames} first-frame picture(s) in uploads/${FIRST_FRAME_DIR} belong to no file the database refers to any more (nothing is deleted)`);
          }
        }
        return found;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally { this.running = null; }
    })();
    return this.running;
  }

  /** Runs the check now. */
  async check(): Promise<MissingMedia> {
    return (await this.find()).report;
  }

  /** For the backups: the paths that are missing right now; null when the check failed. */
  async missingPaths(): Promise<ReadonlySet<string> | null> {
    try { return new Set((await this.find()).missing.keys()); } catch (err) {
      console.error('[media] the check for missing files failed:', err);
      return null;
    }
  }

  /** Checks, restores what the backups hold, and checks again. One restore at a time. */
  restoreMissing(): Promise<RestoreMissingResult> {
    this.restoring ??= (async () => {
      try {
        const { missing } = await this.find();
        const { restored, failed } = await restoreFiles(missing, this.uploadsRoot, this.backupDir, this.options.cloner);
        if (restored.length) (this.options.log ?? console.warn)(`[media] restored ${restored.length} missing media file(s) from the backups`);
        return {
          restored: restored.length,
          restoredFiles: restored.slice(0, MAX_NAMES),
          notRestored: failed.length,
          notRestoredFiles: failed.slice(0, MAX_NAMES),
          missingMedia: (await this.find()).report,
        };
      } finally { this.restoring = null; }
    })();
    return this.restoring;
  }
}
