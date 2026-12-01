/**
 * One lip-sync job at fal, from the two local files to the downloaded result:
 *
 *   1. the model must be one of the three Flimmer runs (lib/lipsync-models.ts), before anything;
 *   2. the trimmed video and the dialogue sound are uploaded with an expiry and the workspace's
 *      access mode (services/fal-storage.ts); a refused upload ends the job;
 *   3. the job is submitted to `https://queue.fal.run/<model>` with `{video_url, audio_url}`,
 *      asking for the result to expire after a day (lib/fal-lifecycle.ts), and polled;
 *   4. the result is downloaded to this server at once (the caller's `download`);
 *   5. WHATEVER HAPPENED in 2 to 4 (done, failed, refused, timed out, cancelled, a thrown
 *      error of any kind) the uploaded files are deleted at fal, and the outcome of that is
 *      part of what the job returns or throws (`FalCleanup`).
 *
 * NEVER PUBLIC BY FALLBACK. In `restricted` mode a failure is never answered by uploading again
 * with open access. When the model's own words say that it could not get at the files, the
 * error is `fal_private_input_unreadable` and says that nothing was retried publicly and where
 * the mode is changed. fal's documentation does not say whether a hosted model can read a file
 * whose access is `forbid`; only a paid trial can tell.
 *
 * CANCELLING. The job takes an `AbortSignal` and stops at the next step when it is aborted,
 * with the same clean-up. `DELETE /api/jobs/:id` aborts it (lib/generation-cancel.ts); once
 * the job is in fal's queue, `control` is handed fal's own cancel (`PUT` on the answer's
 * `cancel_url`, on fal's own host), so fal is asked to stop too.
 *
 * No database and no ffmpeg here: the route (routes/generation/lipsync.ts) cuts the files
 * before and stores the result after. Every request goes through `deps.fetch`.
 */
import { falResultHeaders, type FalUploadAccess } from '../lib/fal-lifecycle.js';
import { requireLipsyncModel } from '../lib/lipsync-models.js';
import { plog, redact } from '../lib/provider-log.js';
import { checkProviderAddress, providerFetch, ProviderHostRefusedError } from '../lib/provider-hosts.js';
import { falQueueCancel, waitUnlessCanceled, type CallControl } from '../lib/generation-cancel.js';
import {
  deleteFalUploads, uploadToFal, FalUploadRefusedError,
  type FalCleanup, type FalFetch, type FalUploadLedger,
} from './fal-storage.js';

export const FAL_QUEUE_URL = 'https://queue.fal.run';
const POLL_EVERY_MS = 5000;
const MAX_POLLS = 120;

export type LipsyncFailureCode =
  | 'fal_upload_refused'
  | 'fal_private_input_unreadable'
  | 'lipsync_model_failed'
  | 'lipsync_timeout'
  | 'lipsync_result_unavailable'
  | 'provider_host_refused'
  | 'cancelled';

/** A lip-sync job that did not produce a result. `cleanup` says what became of the uploads. */
export class LipsyncJobError extends Error {
  cleanup: FalCleanup = { uploaded: 0, deleted: 0, pending: [] };
  constructor(readonly code: LipsyncFailureCode, message: string) {
    super(message);
    this.name = 'LipsyncJobError';
  }
}

export interface LipsyncJobInput {
  model: string;
  key: string;
  access: FalUploadAccess;
  workspaceId: string;
  generationId: string;
  video: { bytes: Uint8Array; contentType: string };
  audio: { bytes: Uint8Array; contentType: string };
  signal?: AbortSignal;
  /** The job's cancel: told before the paid request is sent, and handed fal's own cancel. */
  control?: CallControl;
  onProgress?(percent: number, message: string): void;
}

export interface LipsyncJobDeps<T> {
  fetch: FalFetch;
  ledger: FalUploadLedger;
  /** The pause between two polls. */
  wait(ms: number): Promise<void>;
  /** Fetches the result to this server's own storage. Given the result's address; returns what the caller needs. */
  download(resultUrl: string): Promise<T>;
  now?: () => Date;
}

export interface LipsyncJobResult<T> {
  downloaded: T;
  inferenceTime?: number;
  cleanup: FalCleanup;
}

/** Words with which a model says that it could not get at an input file. */
const UNREADABLE = /download|fetch|retriev|access|forbidden|unauthori[sz]ed|permission|denied|not found|\b40[134]\b|could not (be )?(read|load|open)|unable to (read|load|open)|unreachable|invalid (url|file)/i;

function modelFailure(access: FalUploadAccess, detail: string): LipsyncJobError {
  const said = redact(detail).slice(0, 600);
  if (access === 'restricted' && UNREADABLE.test(detail)) {
    return new LipsyncJobError('fal_private_input_unreadable',
      `fal's model could not read the privately uploaded video and sound (${said}). Flimmer did not try again with public files. `
      + 'An admin can choose "public with expiry" for lip-sync uploads in the workspace\'s settings.');
  }
  return new LipsyncJobError('lipsync_model_failed',
    `The lip-sync model failed: ${said}${access === 'restricted' ? ' (The uploads were private; nothing was tried again with public files.)' : ''}`);
}

/**
 * An address fal gave for polling or fetching the job: it is sent the key, so it must be one
 * of fal's own hosts by the one rule (lib/provider-hosts.ts; this used to be a rule of its
 * own that took any `*.fal.run` on any port). Null when the answer had none; an address that
 * is there but is not fal's ends the job with `provider_host_refused`.
 */
function falQueueUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    return checkProviderAddress('fal', value).href;
  } catch (err) {
    throw new LipsyncJobError('provider_host_refused', (err as Error).message);
  }
}

function resultVideoUrl(data: any): string | null {
  const url = data?.video?.url ?? data?.output?.video?.url ?? data?.video_url ?? data?.output?.url
    ?? data?.result?.url ?? data?.output_video?.url ?? data?.url;
  return typeof url === 'string' && /^https:\/\//i.test(url) ? url : null;
}

function detailOf(data: any): string {
  const detail = data?.detail ?? data?.error;
  if (!detail) return '';
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) return detail.map((d: any) => (typeof d?.msg === 'string' ? `${d.msg}${d.type ? ` [${d.type}]` : ''}` : JSON.stringify(d))).join('; ');
  return JSON.stringify(detail);
}

export async function runFalLipsync<T>(input: LipsyncJobInput, deps: LipsyncJobDeps<T>): Promise<LipsyncJobResult<T>> {
  // 1. Before anything is sent anywhere.
  const model = requireLipsyncModel(input.model);
  const { key, access, signal } = input;
  const storage = { fetch: deps.fetch, ledger: deps.ledger, now: deps.now };
  /** A request to fal with the key: fal's own hosts only, through the caller's transport. */
  const withKey = (address: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    providerFetch('fal', key, address, init, deps.fetch);
  const stopIfCancelled = () => {
    if (signal?.aborted) throw new LipsyncJobError('cancelled', 'The lip-sync job was cancelled.');
  };

  let outcome: { downloaded: T; inferenceTime?: number } | null = null;
  let failure: unknown = null;
  try {
    stopIfCancelled();
    // 2. Both uploads are started; a refusal of either ends the job after both have settled,
    //    so that whatever did get uploaded is known and deleted below.
    input.onProgress?.(20, 'Uploading files to fal.ai...');
    const upload = (file: LipsyncJobInput['video'], fileName: string) => uploadToFal({
      bytes: file.bytes, fileName, contentType: file.contentType, key, access,
      workspaceId: input.workspaceId, generationId: input.generationId,
    }, storage);
    const [video, audio] = await Promise.allSettled([upload(input.video, 'lipsync-video.mp4'), upload(input.audio, 'lipsync-audio.wav')]);
    if (video.status === 'rejected') throw video.reason;
    if (audio.status === 'rejected') throw audio.reason;
    stopIfCancelled();

    // 3. Submit and poll.
    input.onProgress?.(30, 'Submitting to lipsync model...');
    input.control?.sending();
    const submitted = await withKey(`${FAL_QUEUE_URL}/${model}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...falResultHeaders() },
      body: JSON.stringify({ video_url: video.value.fileUrl, audio_url: audio.value.fileUrl }),
    });
    if (!submitted.ok) throw modelFailure(access, `fal answered ${submitted.status}: ${await submitted.text().catch(() => '')}`);
    const ticket = await submitted.json().catch(() => null) as { status_url?: unknown; response_url?: unknown; cancel_url?: unknown } | null;
    const statusUrl = falQueueUrl(ticket?.status_url);
    const responseUrl = falQueueUrl(ticket?.response_url);
    const cancelUrl = falQueueUrl(ticket?.cancel_url);
    if (cancelUrl) input.control?.providerCancel(() => falQueueCancel(() => withKey(cancelUrl, { method: 'PUT' })));
    if (!statusUrl || !responseUrl) throw new LipsyncJobError('lipsync_model_failed', 'fal accepted the job but gave no address at fal to follow it by.');

    let inferenceTime: number | undefined;
    let completed = false;
    for (let attempt = 1; attempt <= MAX_POLLS && !completed; attempt++) {
      await waitUnlessCanceled(deps.wait(POLL_EVERY_MS), signal).catch(() => undefined);
      stopIfCancelled();
      const polled = await withKey(statusUrl);
      const status = await polled.json().catch(() => null) as { status?: string; error?: unknown; metrics?: { inference_time?: number } } | null;
      if (status?.status === 'COMPLETED') {
        if (typeof status.metrics?.inference_time === 'number') inferenceTime = status.metrics.inference_time;
        completed = true;
      } else if (status?.status === 'FAILED' || status?.status === 'ERROR') {
        throw modelFailure(access, typeof status.error === 'string' ? status.error : JSON.stringify(status.error ?? 'no reason given'));
      } else {
        input.onProgress?.(Math.min(90, 30 + (attempt / MAX_POLLS) * 60), `Processing lipsync... (${String(status?.status ?? polled.status)})`);
      }
    }
    if (!completed) throw new LipsyncJobError('lipsync_timeout', 'The lip-sync job did not finish within ten minutes.');

    const fetched = await withKey(responseUrl);
    const data = await fetched.json().catch(() => null);
    // The names of the answer's fields, never the answer: it holds the result's address.
    plog.log('[Lipsync] result fields:', data && typeof data === 'object' ? Object.keys(data).join(', ') : `none (${fetched.status})`);
    const resultUrl = resultVideoUrl(data);
    if (!resultUrl) throw modelFailure(access, detailOf(data) || `fal answered ${fetched.status} without a video`);
    stopIfCancelled();

    // 4. To this server's own storage, now.
    try {
      outcome = { downloaded: await deps.download(resultUrl), inferenceTime };
    } catch (err) {
      throw new LipsyncJobError('lipsync_result_unavailable', `The result could not be fetched from fal to this server: ${redact((err as Error).message).slice(0, 300)}`);
    }
  } catch (err) {
    failure = err instanceof FalUploadRefusedError ? new LipsyncJobError('fal_upload_refused', err.message)
      : err instanceof ProviderHostRefusedError ? new LipsyncJobError('provider_host_refused', err.message)
        : err;
  }

  // 5. The uploads go, however it ended. Whatever is in the ledger for this job is the truth
  //    about what was uploaded (a record is written before the bytes are sent).
  let cleanup: FalCleanup;
  try {
    const mine = (await deps.ledger.list()).filter((record) => record.generationId === input.generationId);
    cleanup = await deleteFalUploads(mine, key, storage);
  } catch (err) {
    cleanup = { uploaded: 0, deleted: 0, pending: [{ host: '[unknown]', error: `the record of uploads could not be read: ${redact((err as Error).message).slice(0, 200)}` }] };
  }

  if (outcome) return { ...outcome, cleanup };
  const error = failure instanceof LipsyncJobError
    ? failure
    : new LipsyncJobError('lipsync_model_failed', redact(failure instanceof Error ? failure.message : String(failure)).slice(0, 800));
  error.cleanup = cleanup;
  throw error;
}
