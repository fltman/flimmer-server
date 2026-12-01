/**
 * The project package's jobs (`POST /api/projects/:id/package`, `POST /api/projects/import-package`).
 *
 * In memory, in the family's shape: `queued`, `running`, `done`,
 * `failed`, `canceled`. A job belongs to the user who started it; nobody else sees it (a 404,
 * as for something that does not exist). A server that restarts forgets its jobs and empties
 * the staging folder (`cleanStaging` at boot): an export is started again, and an import that
 * was cut off left nothing behind, since it writes in one transaction at the end.
 *
 * Files: everything a job writes before it is done goes to the staging folder
 * (`stagingDir()`: `PACKAGE_STAGING_DIR`, or `package-staging` in the data folder), never
 * under `uploads/`, so a half-written package is in no backup and no media check. A finished
 * export's package stays there for `KEEP_MS` (30 minutes) for its download, then it is removed.
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { dataFile } from '../../lib/paths.js';

export type PackageJobKind = 'package_export' | 'package_import';
export type PackageJobStatus = 'queued' | 'running' | 'done' | 'failed' | 'canceled';
export type PackagePhase = 'collecting' | 'writing' | 'uploading' | 'checking' | 'extracting' | 'saving';

export interface PackageJobError { code: string; message: string; [extra: string]: unknown }

export interface PackageJob {
  id: string;
  kind: PackageJobKind;
  userId: string;
  workspaceId: string;
  projectId: string | null;
  status: PackageJobStatus;
  phase: PackagePhase;
  /** 0…1. */
  progress: number;
  error: PackageJobError | null;
  result: Record<string, unknown> | null;
  createdAt: Date;
  finishedAt: Date | null;
  /** Files of this job in the staging folder: removed when the job ends badly or expires. */
  files: string[];
  controller: AbortController;
}

export const KEEP_MS = 30 * 60 * 1000;
const jobs = new Map<string, PackageJob>();

export function stagingDir(): string {
  const dir = process.env.PACKAGE_STAGING_DIR?.trim() ? path.resolve(process.env.PACKAGE_STAGING_DIR.trim()) : dataFile('package-staging');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Removes what an earlier run left in the staging folder (called once at boot). */
export function cleanStaging(): number {
  let removed = 0;
  let dir: string;
  try { dir = stagingDir(); } catch { return 0; }
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('pkg-')) continue;
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); removed++; } catch { /* next start */ }
  }
  return removed;
}

/** A name in the staging folder for this job (`pkg-<job>-<what>`). */
export function stagingPath(job: PackageJob, what: string): string {
  const file = path.join(stagingDir(), `pkg-${job.id}-${what}`);
  job.files.push(file);
  return file;
}

function removeFiles(job: PackageJob): void {
  for (const file of job.files) {
    try { fs.rmSync(file, { recursive: true, force: true }); } catch { /* gone */ }
  }
  job.files = [];
}

function prune(now = Date.now()): void {
  for (const job of jobs.values()) {
    if (job.finishedAt && now - job.finishedAt.getTime() > KEEP_MS) {
      removeFiles(job);
      jobs.delete(job.id);
    }
  }
}

/** The form of a job id (`pkg_` and 32 hex digits): the server's own, or one the app chose (`PACKAGE_JOB_HEADER`). */
export const PACKAGE_JOB_ID = /^pkg_[0-9a-f]{32}$/;

/** Whether a job with this id is known (whoever's it is): an id the app chose must be new. */
export function packageJobIdInUse(id: string): boolean {
  prune();
  return jobs.has(id);
}

/** `id`: one the app chose for an import (routes/project-package.ts); else a new one. */
export function createPackageJob(fields: { kind: PackageJobKind; userId: string; workspaceId: string; projectId: string | null; phase: PackagePhase; id?: string }): PackageJob {
  prune();
  const { id, ...rest } = fields;
  const job: PackageJob = {
    id: id ?? `pkg_${randomUUID().replace(/-/g, '')}`,
    ...rest, status: 'queued', progress: 0, error: null, result: null,
    createdAt: new Date(), finishedAt: null, files: [], controller: new AbortController(),
  };
  jobs.set(job.id, job);
  return job;
}

/** The job, if it is `userId`'s (another user's job is not there for them). */
export function packageJob(id: string, userId: string): PackageJob | null {
  prune();
  const job = jobs.get(id);
  return job && job.userId === userId ? job : null;
}

export const isFinished = (status: PackageJobStatus) => status === 'done' || status === 'failed' || status === 'canceled';

export function progress(job: PackageJob, phase: PackagePhase, fraction: number): void {
  if (isFinished(job.status)) return;
  job.status = 'running';
  job.phase = phase;
  if (Number.isFinite(fraction)) job.progress = Math.max(job.progress, Math.min(1, Math.max(0, fraction)));
}

export function finish(job: PackageJob, outcome: { status: 'done'; result: Record<string, unknown>; keep?: string[] } | { status: 'failed'; error: PackageJobError } | { status: 'canceled' }): void {
  if (isFinished(job.status)) return;
  job.status = outcome.status;
  job.finishedAt = new Date();
  if (outcome.status === 'done') {
    job.progress = 1;
    job.result = outcome.result;
    const keep = new Set(outcome.keep ?? []);
    for (const file of job.files.filter((f) => !keep.has(f))) { try { fs.rmSync(file, { recursive: true, force: true }); } catch { /* gone */ } }
    job.files = job.files.filter((f) => keep.has(f));
  } else {
    if (outcome.status === 'failed') job.error = outcome.error;
    removeFiles(job);
  }
}

/**
 * Cancels a queued or running job: its work stops at the next step, and what it wrote is
 * removed (an import's database writes are one transaction, which is then rolled back). A
 * finished job is discarded instead (its package file removed) and answered as it ended.
 */
export function cancelPackageJob(job: PackageJob): PackageJob {
  if (!isFinished(job.status)) {
    job.controller.abort(new PackageCanceled());
    finish(job, { status: 'canceled' });
  } else {
    removeFiles(job);
    jobs.delete(job.id);
  }
  return job;
}

/** Forgets a job at once: its work stops and its files are removed (a refused upload). */
export function discardPackageJob(job: PackageJob): void {
  job.controller.abort(new PackageCanceled());
  removeFiles(job);
  jobs.delete(job.id);
}

export class PackageCanceled extends Error {
  constructor() { super('The job was canceled'); this.name = 'PackageCanceled'; }
}

export function isCanceled(err: unknown): boolean {
  return err instanceof PackageCanceled || (err instanceof Error && err.name === 'AbortError');
}

/** The job as answered (`{ data: { job } }`). */
export function publicPackageJob(job: PackageJob): Record<string, unknown> {
  return {
    id: job.id, kind: job.kind, status: job.status, phase: job.phase, progress: job.progress,
    projectId: job.projectId, workspaceId: job.workspaceId,
    ...(job.error ? { error: job.error } : {}),
    ...(job.result ? { result: job.result } : {}),
    createdAt: job.createdAt.toISOString(),
    finishedAt: job.finishedAt?.toISOString() ?? null,
  };
}

/** Free bytes on the volume that holds `dir` (null when the system cannot say). */
export function freeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch { return null; }
}

/** Room kept free beside what a package needs: a volume is never filled to the last byte. */
export const SPACE_MARGIN = 256 * 1024 * 1024;

export class NotEnoughSpace extends Error {
  constructor(readonly needed: number, readonly available: number) {
    super(`Not enough free space: ${needed} bytes are needed and ${available} are free`);
    this.name = 'NotEnoughSpace';
  }
}

/** Throws `NotEnoughSpace` when `dir`'s volume has less than `bytes` plus the margin free.
 * `PACKAGE_FREE_BYTES` (tests only) says what the volume has instead of asking it. */
export function requireSpace(dir: string, bytes: number): void {
  const forced = Number(process.env.PACKAGE_FREE_BYTES);
  const free = Number.isFinite(forced) && process.env.PACKAGE_FREE_BYTES ? forced : freeBytes(dir);
  if (free === null) return;
  const needed = bytes + SPACE_MARGIN;
  if (free < needed) throw new NotEnoughSpace(needed, free);
}

/** Places a test can hold a job at, to cancel it there (never set outside the tests). */
export const packageTestHooks: {
  beforeExportWrite?: (job: PackageJob) => Promise<void>;
  beforeImportWrite?: (job: PackageJob) => Promise<void>;
  insideImportTransaction?: (job: PackageJob) => Promise<void>;
} = {};

/** For tests: forget every job (their files too). */
export function resetPackageJobs(): void {
  for (const job of jobs.values()) { job.controller.abort(new PackageCanceled()); removeFiles(job); }
  jobs.clear();
}
