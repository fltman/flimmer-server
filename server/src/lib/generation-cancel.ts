/**
 * CANCELLING A RUNNING GENERATION: a picture, a film, an upscale, a lip sync, a talking
 * portrait, a 3D world or a workflow (`DELETE /api/jobs/:jobId`, routes/jobs.ts).
 *
 * Every such job registers here when it starts (`trackGeneration`) and is handed a
 * `GenerationControl`. A cancel then, at once and in this order:
 *   1. marks the job cancelled in memory (synchronously: nothing of the job's own can slip in
 *      between), and aborts its `signal`, which ends the provider request that is open and the
 *      pause between two polls;
 *   2. asks the PROVIDER to stop, where the provider has a way (fal's queue: the `cancel_url`
 *      of its answer, `PUT`, documented in fal's queue page, "Cancel a Request"), and stops
 *      waiting where it has none (fal's synchronous `fal.run`, OpenAI, OpenRouter, Google,
 *      Hedra, a custom model: none documents one);
 *   3. the job's own `record` writes it `canceled` (its row in `generation_log` or `async_jobs`,
 *      with `metadata.canceled`) and tells the clients (`generation:canceled`, `upscale:canceled`,
 *      `world3d:canceled`).
 *
 * NOTHING THAT COMES AFTER IT BECOMES AN ASSET OR A FILE. A job asks `commit()` immediately
 * before it stores anything (the asset row, the take, the file under its own name). `commit()`
 * and `cancel` are synchronous on one thread, so exactly one of them wins: after `commit()`
 * a cancel answers "already finishing" (409 `job_finished`), and after a cancel `commit()`
 * is false and the job removes whatever it had downloaded and stores nothing. A provider that
 * ignores the signal and answers late is the same case: its answer is dropped.
 *
 * WHAT IT COST. Once a request that a provider may charge for has been sent (`sending()`), the
 * cost of a cancelled job is UNKNOWN: "may have been charged". fal's queue says exactly
 * one thing for certain: a request removed while it still waited in the queue "is never
 * processed" (`200 {"status":"OK"}`), so only then is it known that nothing was charged. A 3D
 * world is made on this server and sends nothing anywhere.
 *
 * In memory, per process: a job of a server that has restarted is no longer here; routes/jobs.ts
 * then writes the row `canceled` itself (its provider request, if any, is out of reach).
 */

/** What the provider said to a cancel. */
export type ProviderCancelOutcome =
  /** Removed before it ran: never processed, nothing charged (fal: 200 `OK`). */
  | 'removed'
  /** Asked to stop while running; it may still finish (fal: 202 `CANCELLATION_REQUESTED`). */
  | 'requested'
  /** It had already finished (fal: 400 `ALREADY_COMPLETED`). */
  | 'too_late'
  /** The provider knew no such request (fal: 404). */
  | 'not_found'
  /** The cancel itself could not be sent or was not understood. */
  | 'failed'
  /** The provider has no cancel, or nothing had been sent to it: Flimmer only stopped waiting. */
  | 'none';

export type GenerationKind = 'image' | 'video' | 'upscale' | 'lipsync' | 'portrait' | 'world3d' | 'workflow';

export interface CancelSummary {
  /** Something a provider may charge for had been sent before the cancel. */
  providerSent: boolean;
  providerCancel: ProviderCancelOutcome;
  /** True unless it is known that nothing was charged. */
  mayHaveBeenCharged: boolean;
}

/** What a provider is handed for one call. */
export interface CallControl {
  readonly signal: AbortSignal;
  /** Call immediately before the first request that the provider may charge for. */
  sending(): void;
  /** The provider's own cancel of this request, once it knows the request's id. */
  providerCancel(cancel: () => Promise<ProviderCancelOutcome>): void;
}

export interface GenerationControl extends CallControl {
  readonly id: string;
  readonly canceled: boolean;
  /** Throws `GenerationCanceledError` when the job has been cancelled. */
  throwIfCanceled(): void;
  /**
   * Claims the right to store the result. False when the job has been cancelled: store nothing.
   * After a true answer the job can no longer be cancelled.
   */
  commit(): boolean;
  /**
   * A job of several steps that each store a result (a workflow, routes/workflows.ts, block
   * fix2): claims the right to store ONE step's result. False when the job has been cancelled:
   * store nothing. Unlike `commit()` the job stays cancellable for the steps after it; a step
   * that claimed before a cancel is stored (it was made and paid for), nothing after it is.
   */
  commitStep(): boolean;
  /** The job is over (stored, failed or cancelled): it leaves the registry. */
  end(): void;
}

export class GenerationCanceledError extends Error {
  readonly code = 'generation_canceled';
  constructor(id: string) {
    super(`The job ${id} was cancelled.`);
    this.name = 'GenerationCanceledError';
  }
}

interface Live {
  id: string;
  kind: GenerationKind;
  userId: string;
  workspaceId: string;
  projectId: string | null;
  controller: AbortController;
  sent: boolean;
  cancelAtProvider?: () => Promise<ProviderCancelOutcome>;
  record?: (summary: CancelSummary) => Promise<void>;
  state: 'running' | 'committing' | 'canceled';
}

const live = new Map<string, Live>();

/** Registers a job that is starting. Call it before anything is sent and before its id is answered. */
export function trackGeneration(id: string, info: {
  kind: GenerationKind; userId: string; workspaceId: string; projectId?: string | null;
  /** Writes the job cancelled and tells the clients; called once, by the cancel. */
  record?: (summary: CancelSummary) => Promise<void>;
}): GenerationControl {
  const entry: Live = {
    id, kind: info.kind, userId: info.userId, workspaceId: info.workspaceId, projectId: info.projectId ?? null,
    controller: new AbortController(), sent: false, state: 'running', record: info.record,
  };
  live.set(id, entry);
  return {
    id,
    signal: entry.controller.signal,
    get canceled() { return entry.state === 'canceled'; },
    sending() { entry.sent = true; },
    providerCancel(cancel) { entry.cancelAtProvider = cancel; },
    throwIfCanceled() { if (entry.state === 'canceled') throw new GenerationCanceledError(id); },
    commit() {
      if (entry.state === 'canceled') return false;
      entry.state = 'committing';
      return true;
    },
    commitStep() { return entry.state !== 'canceled'; },
    end() { if (live.get(id) === entry) live.delete(id); },
  };
}

/** A running job this process knows: its kind and whose it is. */
export function liveGeneration(id: string): { kind: GenerationKind; userId: string; workspaceId: string; projectId: string | null; finishing: boolean } | null {
  const entry = live.get(id);
  if (!entry || entry.state === 'canceled') return null;
  return { kind: entry.kind, userId: entry.userId, workspaceId: entry.workspaceId, projectId: entry.projectId, finishing: entry.state === 'committing' };
}

export type CancelAnswer =
  | { outcome: 'canceled'; kind: GenerationKind; summary: CancelSummary }
  /** It is storing its result: too late. */
  | { outcome: 'finishing'; kind: GenerationKind }
  /** Not running in this process. */
  | { outcome: 'unknown' };

/** How long a provider's own cancel is waited for before the job is answered cancelled anyway. */
export const PROVIDER_CANCEL_WAIT_MS = 10_000;

/** Cancels a running job: the steps at the top of this file. */
export async function cancelGeneration(id: string): Promise<CancelAnswer> {
  const entry = live.get(id);
  if (!entry || entry.state === 'canceled') return { outcome: 'unknown' };
  if (entry.state === 'committing') return { outcome: 'finishing', kind: entry.kind };
  entry.state = 'canceled';
  entry.controller.abort(new GenerationCanceledError(id));
  let providerCancel: ProviderCancelOutcome = 'none';
  if (entry.sent && entry.cancelAtProvider) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      providerCancel = await Promise.race([
        entry.cancelAtProvider().catch((): ProviderCancelOutcome => 'failed'),
        new Promise<ProviderCancelOutcome>((resolve) => { timer = setTimeout(() => resolve('failed'), PROVIDER_CANCEL_WAIT_MS); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  live.delete(id);
  const summary: CancelSummary = { providerSent: entry.sent, providerCancel, mayHaveBeenCharged: entry.sent && providerCancel !== 'removed' };
  try { await entry.record?.(summary); } catch { /* the cancel stands; the row is written cancelled by the next look (routes/jobs.ts) */ }
  return { outcome: 'canceled', kind: entry.kind, summary };
}

/** The pause between two polls, ended at once by a cancel (then it throws). */
export async function waitUnlessCanceled(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return wait;
  if (signal.aborted) throw signal.reason ?? new Error('canceled');
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      wait,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('canceled'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** A timeout combined with the job's signal, for a provider request that has its own time limit. */
export function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/**
 * fal's queue cancel: `PUT <cancel_url>` with the key (fal's own host only, through the caller's
 * keyed fetch). 200 `OK`: removed; 202 `CANCELLATION_REQUESTED`; 400 `ALREADY_COMPLETED`; 404.
 */
export async function falQueueCancel(put: () => Promise<Response>): Promise<ProviderCancelOutcome> {
  const res = await put();
  const body = await res.json().catch(() => null) as { status?: unknown } | null;
  const status = typeof body?.status === 'string' ? body.status : '';
  if (res.status === 200 || status === 'OK') return 'removed';
  if (res.status === 202 || status === 'CANCELLATION_REQUESTED') return 'requested';
  if (res.status === 400 && status === 'ALREADY_COMPLETED') return 'too_late';
  if (res.status === 404) return 'not_found';
  return 'failed';
}

/** Tests only. */
export function resetGenerationsForTests(): void {
  live.clear();
}
