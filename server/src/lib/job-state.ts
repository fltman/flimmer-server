/**
 * State machine for long-running provider jobs (upscale, world3d). Pure: no database, no
 * network — the caller supplies the provider and the store, so it can be tested with fakes.
 *
 * pending -> processing -> completed | failed | canceled. Finished jobs never change again.
 * `canceled` (American spelling, as every job status of the sibling apps):
 * a person stopped it (routes/jobs.ts, lib/generation-cancel.ts).
 */
export type JobStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'canceled';
export type JobKind = 'upscale' | 'world3d';

export interface JobRecord {
  id: string;
  kind: JobKind;
  workspaceId: string;
  projectId: string | null;
  userId: string;
  status: JobStatus;
  progress: number | null;
  provider: string | null;
  providerRequestId: string | null;
  resultUrl: string | null;
  error: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}

export const isFinished = (s: JobStatus) => s === 'completed' || s === 'failed' || s === 'canceled';

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  if (isFinished(from)) return false;
  return to !== 'pending';
}

/** What the provider says about a request. */
export type ProviderState =
  | { state: 'queued' | 'running'; progress?: number }
  | { state: 'completed' }
  | { state: 'failed'; error?: string }
  /** Transient (network, 5xx): try again. */
  | { state: 'unknown' };

export interface JobProvider {
  status(requestId: string): Promise<ProviderState>;
  /** Fetches and stores the result of a completed request. */
  complete(job: JobRecord): Promise<{ resultUrl: string; metadata?: Record<string, unknown> }>;
}

export interface JobPatch {
  status?: JobStatus;
  progress?: number | null;
  resultUrl?: string | null;
  error?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface PollOptions {
  /** Persists a change; returns false when the job was already finished (lost the race). */
  save(id: string, patch: JobPatch): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  intervalMs?: number;
  maxAttempts?: number;
  onProgress?(job: JobRecord): void;
  /**
   * True once the job has been cancelled (lib/generation-cancel.ts): polling stops and nothing
   * more is saved (the cancel writes the job `canceled` itself).
   */
  canceled?(): boolean;
}

export const JOB_TIMEOUT_MESSAGE = 'Upscale job timed out';

/**
 * Polls the provider until the job finishes, fails or times out, and persists each state
 * change. Returns the final record. Never throws.
 */
export async function pollJob(job: JobRecord, provider: JobProvider, opts: PollOptions): Promise<JobRecord> {
  const maxAttempts = opts.maxAttempts ?? 120;
  const intervalMs = opts.intervalMs ?? 2000;
  const current: JobRecord = { ...job };

  const finish = async (patch: JobPatch): Promise<JobRecord> => {
    if (opts.canceled?.()) return current;
    let saved = false;
    try { saved = await opts.save(current.id, patch); } catch { saved = false; }
    if (saved) Object.assign(current, patch, { completedAt: new Date() });
    return current;
  };
  if (isFinished(current.status)) return current;
  if (!current.providerRequestId) {
    return finish({ status: 'failed', error: 'The job was never submitted to the provider' });
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await opts.sleep(intervalMs);
    if (opts.canceled?.()) return current;
    let state: ProviderState;
    try {
      state = await provider.status(current.providerRequestId);
    } catch {
      state = { state: 'unknown' };
    }
    if (state.state === 'unknown') continue;
    if (state.state === 'queued' || state.state === 'running') {
      current.progress = state.progress ?? Math.round((attempt / maxAttempts) * 100);
      if (current.status !== 'processing') {
        current.status = 'processing';
        try { await opts.save(current.id, { status: 'processing' }); } catch { /* retried on the next change */ }
      }
      opts.onProgress?.(current);
      continue;
    }
    if (state.state === 'failed') {
      return finish({ status: 'failed', error: state.error || 'The provider reported that the job failed' });
    }
    try {
      const done = await provider.complete(current);
      return finish({
        status: 'completed', progress: 100, resultUrl: done.resultUrl,
        metadata: { ...(current.metadata ?? {}), ...(done.metadata ?? {}) },
      });
    } catch (err) {
      return finish({ status: 'failed', error: (err as Error).message || 'Failed to fetch the result' });
    }
  }
  return finish({ status: 'failed', error: JOB_TIMEOUT_MESSAGE });
}

/** Jobs older than this are not resumed after a restart. */
export const RESUME_MAX_AGE_MS = 30 * 60 * 1000;

export type RecoveryAction = { action: 'resume' } | { action: 'fail'; error: string } | { action: 'none' };

/** What to do with a job found in the database when the server boots. */
export function recoveryAction(
  job: Pick<JobRecord, 'kind' | 'status' | 'provider' | 'providerRequestId' | 'createdAt'>,
  now: Date = new Date(),
): RecoveryAction {
  if (isFinished(job.status)) return { action: 'none' };
  if (now.getTime() - job.createdAt.getTime() > RESUME_MAX_AGE_MS) {
    return { action: 'fail', error: 'The job did not finish before the server restarted and is too old to resume. Please start it again.' };
  }
  if (job.kind === 'upscale' && job.provider === 'fal') {
    if (job.providerRequestId) return { action: 'resume' };
    return { action: 'fail', error: 'The server restarted before the job reached the provider. Please start it again.' };
  }
  if (job.kind === 'world3d') {
    return { action: 'fail', error: 'The server restarted while the 3D scene was being built. Please start it again.' };
  }
  return { action: 'fail', error: 'The server restarted and this job cannot be resumed. Please start it again.' };
}

/** The job as clients see it. Provider credentials are never stored, so none can leak here. */
export function publicJob(job: JobRecord) {
  return {
    id: job.id,
    kind: job.kind,
    workspaceId: job.workspaceId,
    projectId: job.projectId,
    userId: job.userId,
    status: job.status,
    progress: job.progress,
    resultUrl: job.resultUrl,
    error: job.error,
    metadata: job.metadata,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    completedAt: job.completedAt ? job.completedAt.toISOString() : null,
  };
}
