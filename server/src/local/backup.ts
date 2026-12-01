/**
 * Automatic backups of the embedded database and the media it refers to.
 *
 * Why: PGlite never fsyncs. A crash of the app or the helper loses nothing that was
 * committed (PostgreSQL's write-ahead log replays), but a power loss or a kernel panic can
 * leave the data folder unreadable. A backup is the way back.
 *
 * What a backup is, in the backup folder:
 *
 *   flimmer-<time>.tar.gz       PGlite's own dump of the data folder (`dumpDataDir`)
 *   flimmer-<time>.media.json   the manifest: every file under `uploads/` at that instant
 *   flimmer-<time>.sum.json     the dump's length and sha256, written when it is taken
 *   media/                      the media store all backups share: one copy of each file a
 *                               manifest names, under its own path and name (`media/user/x.png`)
 *
 * The dump and the manifest are taken after a CHECKPOINT while this module holds PGlite's
 * transaction lock: no statement runs and no transaction is open from the start of the dump
 * until every file of the manifest is in the store, so the pair is the library exactly as of
 * one instant. The rule the server keeps is "the file first, then the row" when something is
 * added and "the row first, then the file" when something is deleted; with it, every file a row
 * in the copy refers to is in the manifest (`test/backup-media.test.ts` uploads and deletes
 * during backups and checks that).
 *
 * Why a shared store and not a folder of files per backup: per backup, a file that is already
 * in the store costs two `stat` calls (microseconds), where a hard link or a clone per file per
 * backup costs 0.1–0.2 ms on APFS, all of it while the database waits (measured: 5 000 files,
 * 0.55 s per backup with clones, 1.2 s with hard links, 0.02 s with the store).
 *
 * What the store costs: a new or changed file is cloned into it (APFS `clonefile`, see
 * `systemCloner`): the clone shares its blocks with the live file until one of them changes,
 * so on APFS the media take no extra room however many backups there are. Where the volume
 * cannot clone (anything but APFS, or a backup folder on another volume) the clone is an
 * ordinary copy: one extra copy of the media in all, never one per backup. Nothing in the
 * store is ever a link to a live file: a later change of the original never reaches a backup.
 * A file that is changed in place gets a second entry in the store (`name~<time>-<size>`),
 * and the older backups keep the older one.
 *
 * The dump is written to a temporary file, fsynced and renamed into place after the manifest
 * and its sum: a backup that is listed (its `.tar.gz` exists) was complete when it was written.
 *
 * Whether it still is: a backup is listed with `intact` (`checkBackup`). Its whole dump is read
 * and compared with its sum (length, then sha256); a backup from before sums were written is
 * checked by gzip itself (its trailer holds the length and a CRC-32 of the content) and then
 * gets its sum, so that is done once. The verdict is kept in memory while the file's size and
 * time stay the same, so a listing reads each dump once per process. A damaged backup (cut short
 * or changed on disk) is still listed, with `intact: false` and why (`damage`), and is never
 * restored: the app does not offer it, and a restore without a name skips it.
 *
 * When: every five minutes if a write statement ran since the last one, and at graceful
 * shutdown. Nothing written means no backup. (Every upload ends with a row, so new media
 * always count as a change.) The count is in memory; so that a crash does not forget it, the
 * first write after a backup leaves a marker on disk (`BackupOptions.pendingFile`, fsynced), and
 * a successful backup with nothing written meanwhile removes it. A start that finds the marker
 * (the last run ended before its changes were backed up: a crash, a kill, a power cut, or a
 * final backup that failed) counts as changed, so the timer takes a backup without waiting
 * for a new write.
 *
 * Kept: the 10 newest, plus the newest of each of the last 7 days. When rotation removes a
 * backup, the store files that no remaining manifest names are removed with it; a file that an
 * older backup still names stays, also after it was deleted from the library.
 *
 * A live file that has gone missing although the database still refers to it (media-check.ts)
 * is not forgotten: the backup's manifest goes on naming the store's copy (`carryForward`), and
 * rotation never removes a store file that the database refers to and that is missing live.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PGlite } from '@electric-sql/pglite';
import { pidAlive } from './lock.js';

export const BACKUP_INTERVAL_MS = 5 * 60_000;
/** The marker, in the data folder, that the database has changes no backup holds. */
export const PENDING_BACKUP_FILE = 'changes-since-backup';
export const KEEP_RECENT = 10;
export const KEEP_DAYS = 7;

const NAME = /^flimmer-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z(?:-before-\d{4})?\.tar\.gz$/;
/** A backup taken before a migration: `flimmer-<time>-before-0012.tar.gz`. */
const BEFORE_MIGRATION = /-before-\d{4}\.tar\.gz$/;

/** `flimmer-20261115T101500123Z.tar.gz` (UTC, to the millisecond, so names sort by time);
 * with `suffix` (`before-0012`) `flimmer-20261115T101500123Z-before-0012.tar.gz`. */
export function backupName(at: Date, suffix?: string): string {
  return `flimmer-${at.toISOString().replace(/[-:.]/g, '')}${suffix ? `-${suffix}` : ''}.tar.gz`;
}

export function backupTime(name: string): Date | null {
  const m = NAME.exec(name);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The folder, inside the backup folder, that holds the media every manifest refers to. */
export const MEDIA_STORE = 'media';

/** The media manifest that belongs to the backup `flimmer-<time>.tar.gz`: `flimmer-<time>.media.json`. */
export function manifestName(name: string): string {
  return `${name.slice(0, -'.tar.gz'.length)}.media.json`;
}

/** The dump's length and sha256 that belong to the backup `flimmer-<time>.tar.gz`: `flimmer-<time>.sum.json`. */
export function sumName(name: string): string {
  return `${name.slice(0, -'.tar.gz'.length)}.sum.json`;
}

/** Why a backup is not intact: its dump is not the length its sum says (`length`, cut short or
 * grown), has other bytes (`checksum`), or, without a sum, gzip refuses it (`unreadable`: cut
 * short, changed, or not a backup at all). */
export type BackupDamage = 'length' | 'checksum' | 'unreadable';

/** `size`: bytes of the database dump. `media`: whether the backup has a media manifest (backups
 * from before media were covered do not). `intact`: its whole dump was read and is what was
 * written (`checkBackup`); a backup that is not is never restored, and `damage` says why. A
 * listing with `check: false` reads names and sizes only and says `intact: null`. */
export interface BackupInfo { name: string; createdAt: string; size: number; media: boolean; intact: boolean | null; damage: BackupDamage | null }

/**
 * The backups in the folder, newest first. Each one's dump is checked in full (`checkBackup`)
 * unless `check` is false (rotation, and what needs only the names and times).
 */
export function listBackups(dir: string, { check = true }: { check?: boolean } = {}): BackupInfo[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .map((name) => ({ name, at: backupTime(name) }))
    .filter((b): b is { name: string; at: Date } => b.at !== null)
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .map(({ name, at }) => {
      let size = 0;
      try { size = fs.statSync(path.join(dir, name)).size; } catch { /* removed meanwhile */ }
      const damage = check ? checkBackup(dir, name) : null;
      return {
        name, createdAt: at.toISOString(), size, media: fs.existsSync(path.join(dir, manifestName(name))),
        intact: check ? damage === null : null, damage,
      };
    });
}

/** What was read of a dump, while its size, time and inode stay the same, and its sum file's time. */
const verdicts = new Map<string, { size: number; mtimeMs: number; ino: number; sumMtimeMs: number; damage: BackupDamage | null }>();
const mtimeOf = (file: string) => { try { return fs.statSync(file).mtimeMs; } catch { return -1; } };

/** sha256 of a file, read in pieces (a dump is tens of MB; never all of it in memory). */
function sha256Of(file: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      hash.update(buffer.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

interface BackupSum { size: number; sha256: string }

function readSum(file: string): BackupSum | null {
  try {
    const sum = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BackupSum>;
    return typeof sum.size === 'number' && typeof sum.sha256 === 'string' && /^[0-9a-f]{64}$/.test(sum.sha256) ? { size: sum.size, sha256: sum.sha256 } : null;
  } catch { return null; }
}

/** Writes `sum` as `file`, through a temporary file of this process, fsynced. */
function writeSum(file: string, sum: BackupSum): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify(sum)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}

/**
 * Reads the backup's whole dump and says whether it is what was written: null when it is, or
 * why not. With its sum (`flimmer-<time>.sum.json`): the length, then the sha256. Without one
 * (a backup from before sums, or a sum file that cannot be read): gzip unpacks it, which checks
 * its length and CRC-32; one that passes gets its sum, so the next check is the cheap one.
 */
export function checkBackup(dir: string, name: string): BackupDamage | null {
  const file = path.join(dir, name);
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { return 'unreadable'; }
  const sumFile = path.join(dir, sumName(name));
  const known = verdicts.get(file);
  if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs && known.ino === stat.ino && known.sumMtimeMs === mtimeOf(sumFile)) return known.damage;
  let damage: BackupDamage | null;
  const sum = readSum(sumFile);
  if (sum) {
    damage = sum.size !== stat.size ? 'length' : sha256Of(file) !== sum.sha256 ? 'checksum' : null;
  } else {
    try {
      zlib.gunzipSync(fs.readFileSync(file));
      damage = null;
      try { writeSum(sumFile, { size: stat.size, sha256: sha256Of(file) }); } catch { /* checked again next time */ }
    } catch { damage = 'unreadable'; }
  }
  verdicts.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, sumMtimeMs: mtimeOf(sumFile), damage });
  return damage;
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; // local calendar day

/**
 * Which backups rotation keeps: the `recent` newest, plus the newest of each of the last
 * `days` calendar days (today included). Pure: names in, names out.
 */
export function backupsToKeep(names: string[], now: Date, recent = KEEP_RECENT, days = KEEP_DAYS): Set<string> {
  const sorted = names
    .map((name) => ({ name, at: backupTime(name) }))
    .filter((b): b is { name: string; at: Date } => b.at !== null)
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  const keep = new Set(sorted.slice(0, recent).map((b) => b.name));
  // The newest backup from before a migration stays until the next migration's.
  const beforeMigration = sorted.find((b) => BEFORE_MIGRATION.test(b.name));
  if (beforeMigration) keep.add(beforeMigration.name);
  const wanted = new Set<string>();
  for (let i = 0; i < days; i++) {
    wanted.add(dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
  }
  const seen = new Set<string>();
  for (const b of sorted) { // newest first: the first of a day is that day's newest
    const key = dayKey(b.at);
    if (!wanted.has(key) || seen.has(key)) continue;
    seen.add(key);
    keep.add(b.name);
  }
  return keep;
}

const MANIFEST = /^flimmer-\d{8}T\d{9}Z(?:-before-\d{4})?\.media\.json$/;
const SUM = /^flimmer-\d{8}T\d{9}Z(?:-before-\d{4})?\.sum\.json$/;
const TEMPORARY = /^\.flimmer-\d{8}T\d{9}Z(?:-before-\d{4})?\.(?:tar\.gz|media\.json|sum\.json)\.(\d+)\.tmp$/;
const INCOMING = /^\.incoming-(\d+)$/;

/**
 * Deletes the backups rotation does not keep: the dump, its manifest, and then the store files
 * that no remaining manifest names. Also removes what an interrupted backup left behind (a
 * manifest without its dump, temporary files of a helper that no longer runs). Only names of
 * exactly those shapes are touched.
 */
export function rotateBackups(dir: string, now = new Date(), missing?: ReadonlySet<string> | null): string[] {
  const names = listBackups(dir, { check: false }).map((b) => b.name);
  const keep = backupsToKeep(names, now);
  const removed: string[] = [];
  for (const name of names) {
    if (keep.has(name)) continue;
    // The dump first: without it the backup is no longer listed, whatever happens next.
    try { fs.unlinkSync(path.join(dir, name)); removed.push(name); } catch { /* already gone */ }
    fs.rmSync(path.join(dir, manifestName(name)), { force: true });
    fs.rmSync(path.join(dir, sumName(name)), { force: true });
  }
  const gone = (pid: string) => Number(pid) !== process.pid && !pidAlive(Number(pid));
  let orphans = 0;
  for (const entry of readNames(dir)) {
    const orphan = (MANIFEST.test(entry) && !fs.existsSync(path.join(dir, `${entry.slice(0, -'.media.json'.length)}.tar.gz`)))
      || (SUM.test(entry) && !fs.existsSync(path.join(dir, `${entry.slice(0, -'.sum.json'.length)}.tar.gz`)));
    const temporary = TEMPORARY.exec(entry);
    if (orphan || (temporary && gone(temporary[1]))) { fs.rmSync(path.join(dir, entry), { force: true }); orphans++; }
  }
  for (const entry of readNames(path.join(dir, MEDIA_STORE))) {
    const incoming = INCOMING.exec(entry);
    if (incoming && gone(incoming[1])) fs.rmSync(path.join(dir, MEDIA_STORE, entry), { recursive: true, force: true });
  }
  // `missing`: the files the database refers to that are not on disk (paths under uploads). Their
  // store copies stay whatever the manifests say. null: not known this time, so nothing is
  // removed from the store (the next rotation that knows does it).
  if ((removed.length || orphans) && missing !== null) collectStore(dir, missing);
  return removed;
}

function readNames(dir: string): string[] {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function fsyncDir(dir: string): void {
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* not supported */ }
}

/** Runs `work` while no statement and no transaction runs on the client. */
async function exclusively<T>(client: PGlite, work: () => Promise<T>): Promise<T> {
  await client.exec('CHECKPOINT');
  const exclusive = (client as any)._runExclusiveTransaction?.bind(client) as (<R>(fn: () => Promise<R>) => Promise<R>) | undefined;
  return exclusive ? exclusive(work) : work();
}

/** A consistent copy of the database as a gzipped tar. See the file comment for why it is consistent. */
export async function dumpDatabase(client: PGlite): Promise<Buffer> {
  const blob = await exclusively(client, () => client.dumpDataDir('gzip'));
  return Buffer.from(await blob.arrayBuffer());
}

// MARK: - Media

/** "The same file, unchanged": the size, and the modification time to the millisecond (a copied
 * time does not always survive to the nanosecond). */
function unchanged(a: { size: number; mtimeMs: number }, b: { size: number; mtimeMs: number }): boolean {
  return a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 2;
}

const statOf = (file: string) => { try { return fs.statSync(file); } catch { return null; } };

/** What a cloner did: how many of the files it had to copy in full because cloning was refused
 * or not possible, and why (one short sentence, for the log and the app). */
export interface CloneOutcome { copied: number; reason: string | null }

/**
 * Clones `files` (absolute paths) into the folder `targetDir`, under the same names and with the
 * same modification times. A file that no longer exists is skipped. It never fails because
 * cloning did: it copies instead and says so in its answer (nothing returned: all cloned).
 */
export type Cloner = (files: string[], targetDir: string) => Promise<CloneOutcome | void>;

const execFileAsync = promisify(execFile);
const CP = '/bin/cp';
const CHUNK = 100;

/** An ordinary copy (a reflink where Node can make one), with the original's modification time. */
async function copyFiles(files: string[], targetDir: string): Promise<void> {
  for (const from of files) {
    const to = path.join(targetDir, path.basename(from));
    try {
      const stat = await fs.promises.stat(from);
      await fs.promises.rm(to, { force: true });
      await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
      await fs.promises.utimes(to, stat.atime, stat.mtime);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

/** `/bin/cp -c -p`: `clonefile(2)` for every file, into `targetDir`. Rejects when `cp` cannot be
 * run or exits with an error. */
export type CloneStep = (files: string[], targetDir: string) => Promise<void>;

const cpClone: CloneStep = async (files, targetDir) => {
  if (process.platform !== 'darwin') throw Object.assign(new Error('cloning with cp is for macOS'), { code: 'ENOTSUP' });
  await execFileAsync(CP, ['-c', '-p', ...files, targetDir + path.sep]);
};

/** Why a clone step failed, in a few words. */
function refusal(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { stderr?: string };
  if (e?.code === 'ENOENT') return `${CP} is not available`;
  if (e?.code === 'EPERM' || e?.code === 'EACCES') return `${CP} may not be run (${e.code})`;
  if (e?.code === 'ENOTSUP') return 'this system has no cloning cp';
  const said = typeof e?.stderr === 'string' ? e.stderr.trim().split('\n')[0] : '';
  return (said || (e instanceof Error ? e.message.split('\n')[0] : String(e))).slice(0, 200);
}

/**
 * A cloner built on a clone step. Files go to the step in chunks; whatever a chunk did not
 * produce whole is copied by Node instead, and counted. A chunk fails for ordinary reasons too
 * (a file deleted meanwhile): only files that exist and were not produced count as copied.
 * Source and target on different volumes cannot share blocks: `cp -c` then copies by itself
 * without saying so, which is why the devices are compared here.
 */
export function cloningWith(step: CloneStep): Cloner {
  return async (files, targetDir) => {
    const outcome: CloneOutcome = { copied: 0, reason: null };
    const target = statOf(targetDir);
    let first: fs.Stats | null = null;
    for (const f of files) { first = statOf(f); if (first) break; }
    const otherVolume = !!target && !!first && first.dev !== target.dev;
    const rest: string[] = [];
    for (let i = 0; i < files.length; i += CHUNK) {
      const chunk = files.slice(i, i + CHUNK);
      try {
        await step(chunk, targetDir);
        if (otherVolume) {
          outcome.copied += chunk.filter((f) => statOf(path.join(targetDir, path.basename(f)))).length;
          outcome.reason ??= 'the backup folder is on another volume than the media';
        }
      } catch (err) {
        // A file that disappeared, a full disk, cloning refused, or no `cp`: look at each file of the chunk.
        let missed = 0;
        for (const from of chunk) {
          const source = statOf(from);
          const copy = statOf(path.join(targetDir, path.basename(from)));
          if (source && (!copy || copy.size !== source.size)) { rest.push(from); missed++; }
        }
        if (missed) outcome.reason ??= refusal(err);
      }
    }
    await copyFiles(rest, targetDir);
    outcome.copied += rest.length;
    return outcome;
  };
}

/**
 * The real cloner. On macOS it is `/bin/cp -c -p`: `clonefile(2)` on APFS (no data is copied,
 * the blocks are shared until one side changes). Node's own `fs.copyFile(…, COPYFILE_FICLONE)`
 * does NOT clone on macOS (measured with Node 25 and 26: it copies, and `COPYFILE_FICLONE_FORCE`
 * answers ENOSYS), which is why a system tool is used. Whatever `cp` did not produce whole is
 * copied by Node instead, so a Mac without a usable `cp`, and every other system, still gets a
 * correct backup; the answer says how many files that was and why.
 */
export const systemCloner: Cloner = cloningWith(cpClone);

/** One file of a manifest: its path under `uploads/`, and where it is in the store (`stored`,
 * relative to the store; the same as `path` unless the file was changed in place). */
export interface ManifestEntry { path: string; size: number; mtimeMs: number; stored: string }

/** On disk: `{ version: 1, files: [[path, size, mtimeMs, stored | 0], …] }` (0: stored under `path`). */
export function readManifest(file: string): ManifestEntry[] | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: number; files?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.files)) return null;
    return parsed.files.map((row) => {
      const [p, size, mtimeMs, stored] = row as [string, number, number, string | 0];
      if (typeof p !== 'string' || typeof size !== 'number' || typeof mtimeMs !== 'number') throw new Error('bad row');
      return { path: p, size, mtimeMs, stored: typeof stored === 'string' ? stored : p };
    });
  } catch { return null; }
}

/**
 * How a backup got its new media into the store. `method`: `cloned` (no data copied), `copied`
 * (cloning was refused or not possible: the files take their size once more), `unchanged`
 * (nothing was new). `bytes`: the new files' sizes added up; `spaceUsed`: how much the volume's
 * free space fell meanwhile (other activity on the volume moves it too).
 */
export interface MediaCopy {
  method: 'cloned' | 'copied' | 'unchanged';
  cloned: number;
  copied: number;
  reused: number;
  bytes: number;
  spaceUsed: number | null;
  reason: string | null;
}

/** The `media` note of a manifest (how that backup's new files were stored), or null: an older
 * backup, or a manifest that cannot be read. */
export function readMediaCopy(file: string): MediaCopy | null {
  try {
    const m = (JSON.parse(fs.readFileSync(file, 'utf8')) as { media?: Partial<MediaCopy> }).media;
    if (!m || (m.method !== 'cloned' && m.method !== 'copied' && m.method !== 'unchanged')) return null;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return { method: m.method, cloned: n(m.cloned), copied: n(m.copied), reused: n(m.reused), bytes: n(m.bytes),
      spaceUsed: typeof m.spaceUsed === 'number' ? m.spaceUsed : null, reason: typeof m.reason === 'string' ? m.reason : null };
  } catch { return null; }
}

function writeManifest(file: string, entries: ManifestEntry[], media?: MediaCopy): void {
  const body = JSON.stringify({ version: 1, media, files: entries.map((e) => [e.path, e.size, e.mtimeMs, e.stored === e.path ? 0 : e.stored]) });
  const fd = fs.openSync(file, 'w', 0o600);
  try { fs.writeSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Inside the store or the uploads folder, never outside it (a manifest is a file someone could edit). */
function inside(root: string, rel: string): string | null {
  const full = path.resolve(root, rel);
  return full.startsWith(path.resolve(root) + path.sep) ? full : null;
}

/** `cloned`: files added to the store this time (by cloning or copying); `copied`: how many of
 * them had to be copied in full, and `copyReason` why; `bytes`: their sizes added up. */
export interface MediaSnapshot {
  entries: ManifestEntry[]; reused: number; cloned: number;
  copied: number; copyReason: string | null; bytes: number; spaceUsed: number | null;
}

/** Above this much new media, the volume's free space is believed over the copy tool: if it
 * fell by more than half of what was "cloned", the files were copied. */
const SPACE_CHECK_BYTES = 16 * 1024 * 1024;

function freeBytes(dir: string): number | null {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return null; }
}

export function mediaCopyOf(snapshot: MediaSnapshot): MediaCopy {
  return {
    method: snapshot.cloned === 0 ? 'unchanged' : snapshot.copied > 0 ? 'copied' : 'cloned',
    cloned: snapshot.cloned - snapshot.copied, copied: snapshot.copied, reused: snapshot.reused,
    bytes: snapshot.bytes, spaceUsed: snapshot.spaceUsed, reason: snapshot.copyReason,
  };
}

/**
 * Makes sure every regular file under `uploadsDir` is in the store `storeDir`, and returns the
 * manifest of what is there now. A file whose store copy has the same size and modification
 * time is left as it is; a new one is cloned to the same path in the store; one that was
 * changed in place is cloned to `path~<time>-<size>` so the older copy stays for the backups
 * that name it. Symbolic links are not followed, and the store's own folders never read.
 * A file that disappears during the walk is skipped: it was deleted, and by the server's rule
 * its row went first.
 */
export async function snapshotMedia(uploadsDir: string, storeDir: string, cloner: Cloner = systemCloner): Promise<MediaSnapshot> {
  const result: MediaSnapshot = { entries: [], reused: 0, cloned: 0, copied: 0, copyReason: null, bytes: 0, spaceUsed: null };
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const freeBefore = freeBytes(storeDir);
  const clone = async (files: string[], targetDir: string) => {
    const outcome = await cloner(files, targetDir);
    if (outcome && outcome.copied > 0) { result.copied += outcome.copied; result.copyReason ??= outcome.reason ?? 'cloning was not possible'; }
  };
  const incoming = path.join(storeDir, `.incoming-${process.pid}`);
  let sinceYield = 0;
  // Synchronous calls on purpose: a stat is a couple of microseconds this way, against some
  // hundred through the thread pool, and the database waits for the whole snapshot.
  const walk = async (rel: string): Promise<void> => {
    let dirents: fs.Dirent[];
    try { dirents = fs.readdirSync(path.join(uploadsDir, rel), { withFileTypes: true }); } catch { return; }
    const sameName: string[] = [];
    const renamed: { from: string; stored: string }[] = [];
    for (const entry of dirents) {
      const relPath = path.join(rel, entry.name);
      if (entry.isDirectory()) { await walk(relPath); continue; }
      if (!entry.isFile()) continue;
      const from = path.join(uploadsDir, relPath);
      const stat = statOf(from);
      if (!stat) continue;
      const here = statOf(path.join(storeDir, relPath));
      if (here?.isFile() && unchanged(stat, here)) {
        result.entries.push({ path: relPath, size: stat.size, mtimeMs: stat.mtimeMs, stored: relPath });
        result.reused++;
      } else if (!here) {
        sameName.push(from);
      } else {
        const stored = `${relPath}~${Math.floor(stat.mtimeMs)}-${stat.size}`;
        const version = statOf(path.join(storeDir, stored));
        if (version?.isFile() && unchanged(stat, version)) {
          result.entries.push({ path: relPath, size: stat.size, mtimeMs: stat.mtimeMs, stored });
          result.reused++;
        } else {
          renamed.push({ from, stored });
        }
      }
      // Let other work (requests that do not need the database, uploads in flight) have a turn.
      if (++sinceYield >= 1000) { sinceYield = 0; await new Promise((r) => setImmediate(r)); }
    }
    const added = (from: string, stored: string) => {
      const copy = statOf(path.join(storeDir, stored));
      if (!copy) return; // the live file disappeared before it was cloned
      result.entries.push({ path: path.join(rel, path.basename(from)), size: copy.size, mtimeMs: copy.mtimeMs, stored });
      result.cloned++;
      result.bytes += copy.size;
    };
    if (sameName.length) {
      fs.mkdirSync(path.join(storeDir, rel), { recursive: true, mode: 0o700 });
      await clone(sameName, path.join(storeDir, rel));
      for (const from of sameName) added(from, path.join(rel, path.basename(from)));
    }
    if (renamed.length) {
      // Cloned under their own names into a folder of this backup's, then moved to their store names.
      fs.rmSync(incoming, { recursive: true, force: true });
      fs.mkdirSync(incoming, { recursive: true, mode: 0o700 });
      await clone(renamed.map((r) => r.from), incoming);
      for (const { from, stored } of renamed) {
        const cloned = path.join(incoming, path.basename(from));
        if (!fs.existsSync(cloned)) continue;
        fs.rmSync(path.join(storeDir, stored), { force: true });
        fs.renameSync(cloned, path.join(storeDir, stored));
        added(from, stored);
      }
    }
  };
  try { await walk(''); } finally { fs.rmSync(incoming, { recursive: true, force: true }); }
  if (result.cloned > 0) {
    const freeAfter = freeBytes(storeDir);
    if (freeBefore !== null && freeAfter !== null) result.spaceUsed = Math.max(0, freeBefore - freeAfter);
    // `cp -c` copies without a word where the volume cannot clone. Enough new media to stand out
    // from other activity, and the free space fell by it: they were copied.
    if (result.copied === 0 && result.bytes >= SPACE_CHECK_BYTES && result.spaceUsed !== null && result.spaceUsed > result.bytes / 2) {
      result.copied = result.cloned;
      result.copyReason = 'the volume did not clone the files (its free space fell by their size)';
    }
  }
  result.entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return result;
}

/**
 * Removes the store files that no manifest in `dir` names (after rotation). If any manifest
 * cannot be read, nothing is removed: better a file too many than one too few.
 */
export function collectStore(dir: string, missing: ReadonlySet<string> = new Set()): number {
  const named = new Set<string>();
  for (const entry of readNames(dir)) {
    if (!MANIFEST.test(entry)) continue;
    const manifest = readManifest(path.join(dir, entry));
    if (!manifest) return 0;
    for (const file of manifest) named.add(file.stored);
  }
  const store = path.join(dir, MEDIA_STORE);
  let removed = 0;
  const walk = (rel: string): boolean => { // true when the folder is empty afterwards
    let dirents: fs.Dirent[];
    try { dirents = fs.readdirSync(path.join(store, rel), { withFileTypes: true }); } catch { return false; }
    let left = dirents.length;
    for (const entry of dirents) {
      const relPath = path.join(rel, entry.name);
      if (rel === '' && INCOMING.test(entry.name)) continue;
      if (entry.isDirectory()) {
        if (walk(relPath)) { try { fs.rmdirSync(path.join(store, relPath)); left--; } catch { /* not empty after all */ } }
      } else if (entry.isFile() && !named.has(relPath) && !missing.has(livePathOf(relPath))) {
        try { fs.unlinkSync(path.join(store, relPath)); removed++; left--; } catch { /* already gone */ }
      }
    }
    return left === 0;
  };
  walk('');
  return removed;
}

/** The path under uploads a store file belongs to: itself, or without the `~<time>-<size>` of a
 * version of a file that was changed in place. */
export function livePathOf(stored: string): string {
  return stored.replace(/~\d+-\d+$/, '');
}

/**
 * Where in the store each of `paths` (under uploads) is: the entry of the newest backup that
 * names it and whose store file is there, else a store file under the path itself. Paths the
 * backups do not hold are not in the answer.
 */
export function locateInStore(dir: string, paths: Iterable<string>): Map<string, string> {
  const want = new Set(paths);
  const found = new Map<string, string>();
  if (want.size === 0) return found;
  const store = path.join(dir, MEDIA_STORE);
  const there = (stored: string) => { const full = inside(store, stored); return !!full && !!statOf(full)?.isFile(); };
  for (const backup of listBackups(dir, { check: false })) { // newest first
    if (found.size === want.size) break;
    const manifest = backup.media ? readManifest(path.join(dir, manifestName(backup.name))) : null;
    for (const entry of manifest ?? []) {
      if (want.has(entry.path) && !found.has(entry.path) && there(entry.stored)) found.set(entry.path, entry.stored);
    }
  }
  for (const p of want) if (!found.has(p) && there(p)) found.set(p, p);
  return found;
}

/**
 * Files the database refers to that are missing live (`missing`) stay in the manifest, pointing
 * at the store's copy: without this the first backup after a file disappeared would no longer
 * name it, and once the older backups rotated out the store's copy, the only one left, would go.
 */
function carryForward(dir: string, uploadsDir: string, entries: ManifestEntry[], missing: ReadonlySet<string>): number {
  const live = new Set(entries.map((e) => e.path));
  const gone = [...missing].filter((p) => { const full = inside(uploadsDir, p); return !!full && !live.has(p) && !statOf(full); });
  let carried = 0;
  for (const [p, stored] of locateInStore(dir, gone)) {
    const copy = statOf(path.join(dir, MEDIA_STORE, stored));
    if (!copy) continue;
    entries.push({ path: p, size: copy.size, mtimeMs: copy.mtimeMs, stored });
    carried++;
  }
  if (carried) entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return carried;
}

export interface BackupOptions {
  /** The live media folder. Unset: the backup holds the database only. */
  uploadsDir?: string;
  /** For tests: called between the database dump and the media snapshot, inside the lock. */
  betweenDumpAndMedia?: () => Promise<void> | void;
  /** For tests: how files are cloned into the store. */
  cloner?: Cloner;
  /** Asked before every backup: the files the database refers to that are not on disk (paths
   * under uploads), or null when that could not be found out. See `carryForward`. */
  missingMedia?: () => Promise<ReadonlySet<string> | null>;
  /** The answer of `missingMedia` for this backup (BackupManager fills it in). */
  missing?: ReadonlySet<string> | null;
  /** Called with how the new media got into the store. */
  onMedia?: (media: MediaCopy) => void;
  /** BackupManager: the marker that says the database has changes no backup holds (in the data
   * folder; see the file comment). Unset: the count is in memory only. */
  pendingFile?: string;
  /** Where the one line about copying instead of cloning goes. Default: console.warn. */
  log?: (line: string) => void;
  /** Put after the time in the name (`before-0012`: a backup before a migration). */
  suffix?: string;
  /** For tests: called with the written dump's path before `backupBeforeMigration` reads it back. */
  afterWrite?: (file: string) => void;
}

export async function writeBackup(client: PGlite, dir: string, at = new Date(), options: BackupOptions = {}): Promise<string> {
  fs.mkdirSync(dir, { recursive: true });
  const name = backupName(at, options.suffix);
  const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
  const tmpManifest = path.join(dir, `.${manifestName(name)}.${process.pid}.tmp`);
  const noted: { media: MediaCopy | null } = { media: null };
  try {
    const data = await exclusively(client, async () => {
      const blob = await client.dumpDataDir('gzip');
      await options.betweenDumpAndMedia?.();
      if (options.uploadsDir) {
        const snapshot = await snapshotMedia(options.uploadsDir, path.join(dir, MEDIA_STORE), options.cloner);
        if (options.missing?.size) carryForward(dir, options.uploadsDir, snapshot.entries, options.missing);
        noted.media = mediaCopyOf(snapshot);
        writeManifest(tmpManifest, snapshot.entries, noted.media);
      }
      return Buffer.from(await blob.arrayBuffer());
    });
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (options.uploadsDir) fs.renameSync(tmpManifest, path.join(dir, manifestName(name)));
    // Its length and sum, from the bytes in memory, before the dump is listed.
    writeSum(path.join(dir, sumName(name)), { size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
    fs.renameSync(tmp, path.join(dir, name)); // last: only now is the backup listed
    fsyncDir(dir);
    try {
      const stat = fs.statSync(path.join(dir, name));
      if (stat.size === data.length) verdicts.set(path.join(dir, name), { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, sumMtimeMs: mtimeOf(path.join(dir, sumName(name))), damage: null });
    } catch { /* checked when it is listed */ }
    const media = noted.media;
    if (media) {
      // Once per backup, never per file.
      if (media.copied > 0) {
        (options.log ?? console.warn)(`[backup] ${name}: ${media.copied} media file(s) were copied instead of cloned (${media.reason ?? 'cloning was not possible'}); they take their size once more in the backup folder`);
      }
      options.onMedia?.(media);
    }
    return name;
  } catch (err) {
    // The files already cloned into the store stay: the next backup uses them, or rotation removes them.
    fs.rmSync(tmp, { force: true });
    fs.rmSync(tmpManifest, { force: true });
    if (!fs.existsSync(path.join(dir, name))) fs.rmSync(path.join(dir, sumName(name)), { force: true });
    throw err;
  }
}

function sameContent(a: string, b: string): boolean {
  const fa = fs.openSync(a, 'r');
  const fb = fs.openSync(b, 'r');
  try {
    const ba = Buffer.allocUnsafe(1 << 20);
    const bb = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const na = fs.readSync(fa, ba, 0, ba.length, null);
      const nb = fs.readSync(fb, bb, 0, bb.length, null);
      if (na !== nb || ba.compare(bb, 0, nb, 0, na) !== 0) return false;
      if (na === 0) return true;
    }
  } finally { fs.closeSync(fa); fs.closeSync(fb); }
}

export interface MediaRestore {
  /** Files that were missing and are back. */
  restored: number;
  /** Files that differed from the backup: the backup's version is in place, the other one was moved to `movedAside`. */
  replaced: number;
  movedAside: string | null;
  /** Files the manifest names that are no longer in the store (a damaged backup folder). */
  missing: number;
}

/**
 * Puts the media of one backup (its manifest) back under `uploadsDir`: a missing file is
 * restored, a file whose content differs from the backup is moved aside
 * (`uploads.replaced-<time>/…`, never deleted) and replaced. Files the manifest does not name
 * are left alone: nothing is deleted, and nothing that is not in this backup comes back,
 * whatever else the store holds. Restored files are clones or copies, never links, so the
 * store stays as it was.
 */
export async function restoreMedia(manifestFile: string, storeDir: string, uploadsDir: string, stamp: string,
                                   cloner: Cloner = systemCloner): Promise<MediaRestore> {
  const manifest = readManifest(manifestFile);
  if (!manifest) throw new Error(`The media list ${path.basename(manifestFile)} cannot be read`);
  const result: MediaRestore = { restored: 0, replaced: 0, movedAside: null, missing: 0 };
  const aside = `${uploadsDir}.replaced-${stamp}`;
  const sameName = new Map<string, string[]>();
  const renamed: { from: string; to: string }[] = [];
  for (const entry of manifest) {
    const from = inside(storeDir, entry.stored);
    const to = inside(uploadsDir, entry.path);
    if (!from || !to) continue;
    const stored = statOf(from);
    if (!stored?.isFile()) { result.missing++; continue; }
    let live: fs.Stats | null = null;
    try { live = fs.lstatSync(to); } catch { /* missing */ }
    if (live?.isFile() && live.size === stored.size && (unchanged(live, stored) || sameContent(from, to))) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (live) {
      const kept = path.join(aside, entry.path);
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.renameSync(to, kept);
      result.movedAside = aside;
      result.replaced++;
    } else {
      result.restored++;
    }
    if (path.basename(from) === path.basename(to)) sameName.set(path.dirname(to), [...(sameName.get(path.dirname(to)) ?? []), from]);
    else renamed.push({ from, to });
  }
  const check = (from: string, to: string) => {
    if (statOf(to)?.size !== statOf(from)?.size) throw new Error(`Could not restore ${path.relative(uploadsDir, to)}`);
  };
  for (const [folder, files] of sameName) {
    await cloner(files, folder);
    for (const from of files) check(from, path.join(folder, path.basename(from)));
  }
  if (renamed.length) {
    // A version stored under another name: cloned into a folder of its own, then moved to its real name.
    const staging = `${uploadsDir}.restoring-${stamp}`;
    try {
      for (const { from, to } of renamed) {
        fs.rmSync(staging, { recursive: true, force: true });
        fs.mkdirSync(staging, { recursive: true });
        await cloner([from], staging);
        fs.renameSync(path.join(staging, path.basename(from)), to);
        check(from, to);
      }
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }
  return result;
}

// MARK: - How much the backups hold

export interface BackupUsage {
  /** Newest first. `mediaFiles`/`mediaBytes`: the files the backup's manifest names and their sizes added up. */
  backups: (BackupInfo & { mediaFiles: number; mediaBytes: number })[];
  /** The database dumps: bytes on disk. */
  databaseBytes: number;
  /** The media store: the sizes of its files added up, as a file listing shows them. On APFS
   * most of it is shared with the live files and takes no room of its own. */
  mediaBytes: number;
  mediaFiles: number;
  /** The part of `mediaBytes` whose live file is gone or has changed: held by the backups alone. */
  mediaOnlyInBackupsBytes: number;
  /** How the newest backup that added media to the store did it (see `MediaCopy`), and which
   * backup that was. null: no backup has said (none yet, or only older ones). */
  mediaCopy: (MediaCopy & { backup: string }) | null;
}

/** What `GET /local/backups` reports. Reads file metadata and the manifests, never file contents. */
export function backupUsage(dir: string, uploadsDir: string | null): BackupUsage {
  const usage: BackupUsage = { backups: [], databaseBytes: 0, mediaBytes: 0, mediaFiles: 0, mediaOnlyInBackupsBytes: 0, mediaCopy: null };
  for (const backup of listBackups(dir)) {
    usage.databaseBytes += backup.size;
    if (!usage.mediaCopy && backup.media) {
      const copy = readMediaCopy(path.join(dir, manifestName(backup.name)));
      if (copy && copy.method !== 'unchanged') usage.mediaCopy = { ...copy, backup: backup.name };
    }
    const manifest = backup.media ? readManifest(path.join(dir, manifestName(backup.name))) ?? [] : [];
    usage.backups.push({ ...backup, mediaFiles: manifest.length, mediaBytes: manifest.reduce((sum, e) => sum + e.size, 0) });
  }
  const store = path.join(dir, MEDIA_STORE);
  const walk = (rel: string) => {
    let dirents: fs.Dirent[];
    try { dirents = fs.readdirSync(path.join(store, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of dirents) {
      const relPath = path.join(rel, entry.name);
      if (entry.isDirectory()) { if (!(rel === '' && INCOMING.test(entry.name))) walk(relPath); continue; }
      const stat = entry.isFile() ? statOf(path.join(store, relPath)) : null;
      if (!stat) continue;
      usage.mediaFiles++;
      usage.mediaBytes += stat.size;
      const live = uploadsDir ? statOf(path.join(uploadsDir, relPath)) : null;
      if (!live || !unchanged(live, stat)) usage.mediaOnlyInBackupsBytes += stat.size;
    }
  };
  walk('');
  return usage;
}

// Reads, and the idempotent `create … if not exists` some services run at first use.
const READ_ONLY = /^\s*(?:select|show|explain|values|checkpoint|create\s+(?:table|(?:unique\s+)?index)\s+if\s+not\s+exists)\b/i;

/**
 * Counts finished write statements on a PGlite client: anything that is not a plain
 * SELECT/SHOW, and every transaction. The backup timer compares the count with the one at the
 * last backup. Counting when a statement finishes means a write that was still waiting while
 * a backup was taken counts as newer than that backup.
 */
export function trackWrites(client: PGlite, onWrite?: () => void): () => number {
  let writes = 0;
  const counted = <T>(p: Promise<T>): Promise<T> => p.finally(() => { writes++; onWrite?.(); });
  for (const method of ['query', 'exec'] as const) {
    const original = (client as any)[method].bind(client);
    (client as any)[method] = (sql: unknown, ...rest: unknown[]) =>
      typeof sql === 'string' && READ_ONLY.test(sql) ? original(sql, ...rest) : counted(original(sql, ...rest));
  }
  const transaction = client.transaction.bind(client);
  (client as any).transaction = (...args: unknown[]) => counted((transaction as any)(...args));
  return () => writes;
}

export class BackupManager {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<string | null> | null = null;
  private backedUpAt = 0; // write count at the last backup
  lastBackupAt: string | null;
  lastError: string | null = null;
  /** True when this start found the marker: the last run's changes are not in a backup. */
  readonly pendingAtStart: boolean;
  private pendingOnDisk: boolean;

  constructor(
    private readonly client: PGlite,
    private readonly dir: string,
    private readonly writes: () => number,
    private readonly onBackup: (name: string, reason: string) => void = () => {},
    private readonly options: BackupOptions = {},
  ) {
    this.lastBackupAt = listBackups(dir, { check: false })[0]?.createdAt ?? null;
    this.backedUpAt = writes();
    this.pendingAtStart = !!options.pendingFile && fs.existsSync(options.pendingFile);
    this.pendingOnDisk = this.pendingAtStart;
    if (this.pendingAtStart) {
      this.backedUpAt = -1;
      console.warn('[backup] the last run ended before its changes were backed up: a backup is taken at the next interval');
    }
  }

  /** True when a write statement ran since the last backup. */
  get dirty(): boolean { return this.writes() !== this.backedUpAt; }

  /** After startup work (migrations, creating the local owner) that deserves a first backup. */
  markDirty(): void { this.backedUpAt = -1; this.notePending(); }

  /** After every counted write (`trackWrites`' onWrite): the first one after a backup leaves the
   * marker on disk. Cheap afterwards: one comparison. */
  noteWrite(): void { if (!this.pendingOnDisk && this.dirty) this.notePending(); }

  private notePending(): void {
    const file = this.options.pendingFile;
    if (!file || this.pendingOnDisk) return;
    this.pendingOnDisk = true;
    try {
      const fd = fs.openSync(file, 'w', 0o600);
      try { fs.writeSync(fd, `${new Date().toISOString()}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fsyncDir(path.dirname(file));
    } catch (err) {
      console.warn('[backup] could not note that a backup is needed:', err instanceof Error ? err.message : err);
    }
  }

  private clearPending(): void {
    const file = this.options.pendingFile;
    if (!file || !this.pendingOnDisk) return;
    try { fs.rmSync(file, { force: true }); this.pendingOnDisk = false; } catch { /* tried again after the next backup */ }
  }

  start(intervalMs = BACKUP_INTERVAL_MS): void {
    this.stop();
    this.timer = setInterval(() => { void this.backupIfChanged('timer'); }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Takes a backup when something was written since the last one. Returns its name, or null. */
  async backupIfChanged(reason: string): Promise<string | null> {
    if (this.running) await this.running.catch(() => null);
    if (!this.dirty) return null;
    return this.backupNow(reason);
  }

  async backupNow(reason: string): Promise<string | null> {
    if (this.running) await this.running.catch(() => null);
    this.running = (async () => {
      const mark = this.writes();
      try {
        // Before the backup, outside the lock it takes: which referenced files are missing.
        const missing = this.options.missingMedia ? await this.options.missingMedia().catch(() => null) : undefined;
        const name = await writeBackup(this.client, this.dir, new Date(), { ...this.options, missing });
        this.backedUpAt = mark;
        this.lastBackupAt = backupTime(name)!.toISOString();
        this.lastError = null;
        // Written during the backup: still pending, and the marker stays.
        if (!this.dirty) this.clearPending();
        rotateBackups(this.dir, new Date(), missing);
        this.onBackup(name, reason);
        return name;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        console.error('[backup] failed:', err);
        return null;
      }
    })();
    try { return await this.running; } finally { this.running = null; }
  }
}

// MARK: - Before a migration

/**
 * Reads the backup's dump from the disk again and compares it with its sum (length, then
 * sha256): null when it is what was written, else why not. Never from the in-memory verdicts:
 * it is read now.
 */
export function verifyBackupFile(dir: string, name: string): BackupDamage | null {
  const file = path.join(dir, name);
  const sum = readSum(path.join(dir, sumName(name)));
  let size: number;
  try { size = fs.statSync(file).size; } catch { return 'unreadable'; }
  if (!sum) return 'unreadable';
  if (sum.size !== size) return 'length';
  return sha256Of(file) === sum.sha256 ? null : 'checksum';
}

/**
 * THE EMBEDDED DATABASE IS BACKED UP BEFORE A PENDING MIGRATION. Called by
 * db/index.ts in local mode (through `openPglite`'s `beforeMigrate`) when `schema_migrations` is
 * behind the server, before anything is migrated: an ordinary backup (the dump, the media
 * manifest and its sum, as every backup here) named `flimmer-<time>-before-<NNNN>.tar.gz` after
 * the version it is from before, read back from the disk and checked against its sum. Throws
 * when it could not be written or does not read back as written: then nothing is migrated (the
 * helper serves its recovery endpoints, reason `backup_failed`). It is kept by the ordinary
 * rules, and the newest one before a migration at least until the next migration's
 * (`backupsToKeep`). Returns its name.
 */
export async function backupBeforeMigration(client: PGlite, dir: string, pending: { from: number; to: number },
                                            options: BackupOptions = {}, at = new Date()): Promise<string> {
  const name = await writeBackup(client, dir, at, { ...options, suffix: `before-${String(pending.to).padStart(4, '0')}` });
  options.afterWrite?.(path.join(dir, name));
  const damage = verifyBackupFile(dir, name);
  if (damage) throw new Error(`the backup ${name} does not read back as it was written (${damage})`);
  return name;
}

// MARK: - Restore

export interface RestoreResult { name: string; movedAside: string | null; media: MediaRestore | null }

/**
 * Restores a backup into `pgDir`. With `name`, that backup; otherwise the newest that opens.
 * The backup is unpacked into a new folder and opened first; then its media are put back under
 * `uploadsDir` (when given, and when the backup has media; see `restoreMedia`); only then is the
 * current data folder moved aside (`pgdata.broken-<time>`, never deleted) and the new one put in
 * its place. Only the media that backup's manifest names are put back.
 */
export async function restoreBackup(backupDir: string, pgDir: string, name?: string, uploadsDir?: string): Promise<RestoreResult> {
  const { PGlite } = await import('@electric-sql/pglite');
  const candidates = name ? listBackups(backupDir).filter((b) => b.name === name) : listBackups(backupDir);
  if (!candidates.length) throw new Error(name ? `No such backup: ${name}` : 'There is no backup to restore');
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  fs.mkdirSync(path.dirname(pgDir), { recursive: true }); // the whole data folder may be gone
  const failures: string[] = [];
  for (const candidate of candidates) {
    // A damaged backup is never restored, also when it is asked for by name.
    if (candidate.damage) { failures.push(`${candidate.name}: damaged (${candidate.damage}), not restored`); continue; }
    const staging = `${pgDir}.restoring-${stamp}`;
    fs.rmSync(staging, { recursive: true, force: true });
    try {
      // Unpacked here, not by PGlite: gunzip checks the whole file (length and checksum), so a
      // truncated or damaged backup is an ordinary error and the next one is tried.
      const tar = zlib.gunzipSync(fs.readFileSync(path.join(backupDir, candidate.name)));
      const client = await PGlite.create({ dataDir: staging, loadDataDir: new Blob([tar], { type: 'application/x-tar' }) });
      try {
        await client.query('select count(*) from schema_migrations');
        await client.exec('CHECKPOINT');
      } finally { await client.close(); }
    } catch (err) {
      failures.push(`${candidate.name}: ${err instanceof Error ? err.message : String(err)}`);
      fs.rmSync(staging, { recursive: true, force: true });
      continue;
    }
    let media: MediaRestore | null = null;
    if (uploadsDir && candidate.media) {
      try {
        media = await restoreMedia(path.join(backupDir, manifestName(candidate.name)), path.join(backupDir, MEDIA_STORE), uploadsDir, stamp);
      } catch (err) {
        failures.push(`${candidate.name}: media: ${err instanceof Error ? err.message : String(err)}`);
        fs.rmSync(staging, { recursive: true, force: true });
        continue;
      }
    }
    let movedAside: string | null = null;
    if (fs.existsSync(pgDir)) {
      movedAside = `${pgDir}.broken-${stamp}`;
      fs.renameSync(pgDir, movedAside);
    }
    fs.renameSync(staging, pgDir);
    fsyncDir(path.dirname(pgDir));
    return { name: candidate.name, movedAside, media };
  }
  throw new Error(`No backup could be restored:\n${failures.join('\n')}`);
}
