import { and, desc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { asyncJobs } from '../db/schema.js';
import {
  isFinished, recoveryAction,
  type JobKind, type JobPatch, type JobRecord, type JobStatus,
} from '../lib/job-state.js';

/**
 * Long-running provider jobs (upscale, world3d), persisted so they survive a restart.
 * API keys are never stored here: the key is looked up again from the workspace when a job
 * is resumed.
 */

// The table is in schema.ts; create it on startup so existing databases get it without a push.
let ready: Promise<void> | null = null;
export function ensureJobsTable(): Promise<void> {
  ready ??= db.execute(sql`
    create table if not exists async_jobs (
      id text primary key,
      kind text not null,
      workspace_id uuid not null references workspaces(id) on delete cascade,
      project_id uuid references projects(id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      status text not null default 'pending',
      progress real,
      provider text,
      provider_request_id text,
      result_url text,
      error text,
      metadata jsonb,
      created_at timestamp not null default now(),
      updated_at timestamp not null default now(),
      completed_at timestamp
    );
    create index if not exists async_jobs_user_project_idx on async_jobs (user_id, project_id, status);
    create index if not exists async_jobs_status_idx on async_jobs (status);
  `).then(() => undefined);
  ready.catch(() => { ready = null; });
  return ready;
}

function toRecord(row: typeof asyncJobs.$inferSelect): JobRecord {
  return {
    id: row.id,
    kind: row.kind as JobKind,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    userId: row.userId,
    status: row.status as JobStatus,
    progress: row.progress,
    provider: row.provider,
    providerRequestId: row.providerRequestId,
    resultUrl: row.resultUrl,
    error: row.error,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    completedAt: row.completedAt,
  };
}

export async function createJob(job: {
  id: string; kind: JobKind; workspaceId: string; projectId?: string | null; userId: string;
  status?: JobStatus; provider?: string | null; providerRequestId?: string | null;
  metadata?: Record<string, unknown> | null;
}): Promise<JobRecord> {
  await ensureJobsTable();
  const [row] = await db.insert(asyncJobs).values({
    id: job.id,
    kind: job.kind,
    workspaceId: job.workspaceId,
    projectId: job.projectId ?? null,
    userId: job.userId,
    status: job.status ?? 'processing',
    provider: job.provider ?? null,
    providerRequestId: job.providerRequestId ?? null,
    metadata: job.metadata ?? null,
  }).returning();
  return toRecord(row);
}

export async function getJob(id: string): Promise<JobRecord | null> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  await ensureJobsTable();
  const [row] = await db.select().from(asyncJobs).where(eq(asyncJobs.id, id));
  return row ? toRecord(row) : null;
}

/**
 * Applies a change unless the job is already finished (finished jobs never change).
 * Returns false when nothing was updated.
 */
export async function saveJob(id: string, patch: JobPatch): Promise<boolean> {
  await ensureJobsTable();
  const finished = patch.status ? isFinished(patch.status) : false;
  const rows = await db.update(asyncJobs).set({
    ...patch,
    updatedAt: new Date(),
    ...(finished ? { completedAt: new Date() } : {}),
  }).where(and(eq(asyncJobs.id, id), inArray(asyncJobs.status, ['pending', 'processing'])))
    .returning({ id: asyncJobs.id });
  return rows.length > 0;
}

/**
 * The caller's own jobs in a project: those still running and, with `recentMs`, those that
 * finished within that window (so a client that was away can pick up the result).
 */
export async function listUserJobs(userId: string, projectId: string, recentMs = 0): Promise<JobRecord[]> {
  await ensureJobsTable();
  const inFlight = inArray(asyncJobs.status, ['pending', 'processing']);
  const rows = await db.select().from(asyncJobs)
    .where(and(
      eq(asyncJobs.userId, userId),
      eq(asyncJobs.projectId, projectId),
      recentMs > 0 ? or(inFlight, gt(asyncJobs.completedAt, new Date(Date.now() - recentMs))) : inFlight,
    ))
    .orderBy(desc(asyncJobs.createdAt))
    .limit(100);
  return rows.map(toRecord);
}

type Resumer = (job: JobRecord) => void;
const resumers = new Map<string, Resumer>();
/** Registers how to continue an in-flight job of `kind` after a restart. */
export function registerJobResumer(kind: JobKind, resume: Resumer) { resumers.set(kind, resume); }

/**
 * Run once on boot: resumes in-flight jobs whose provider request can still be polled and
 * marks the rest failed with a message that tells the user what happened.
 */
export async function recoverJobs(onFailed?: (job: JobRecord) => void): Promise<{ resumed: number; failed: number }> {
  await ensureJobsTable();
  const rows = await db.select().from(asyncJobs).where(inArray(asyncJobs.status, ['pending', 'processing']));
  let resumed = 0;
  let failed = 0;
  for (const row of rows) {
    const job = toRecord(row);
    const plan = recoveryAction(job);
    const resume = resumers.get(job.kind);
    if (plan.action === 'resume' && resume) {
      resume(job);
      resumed++;
    } else if (plan.action !== 'none') {
      const error = plan.action === 'fail' ? plan.error : 'The server restarted and this job cannot be resumed. Please start it again.';
      if (await saveJob(job.id, { status: 'failed', error })) {
        failed++;
        onFailed?.({ ...job, status: 'failed', error });
      }
    }
  }
  if (resumed || failed) console.log(`[jobs] after restart: resumed ${resumed}, marked ${failed} as failed`);
  return { resumed, failed };
}
