/**
 * Hedra's v3 API, as its documentation describes it (https://www.hedra.com/docs, read
 * 2026-11-16 by two readings of it).
 * Not tried with a real call.
 *
 *  1. Every input is uploaded as BYTES: `POST /v3/files`, multipart with one field `file`; the
 *     answer's `url` is the upload handle ("Keep the URL unchanged, including its query
 *     string"), it "stops being accepted one hour after upload", and the stored object is
 *     deleted by Hedra "about a day after upload". No delete call is documented. Hedra is never
 *     given an address of Flimmer's to fetch.
 *  2. A job: `POST /v3/models/{model}` with `{input, idempotency_key}`; the answer `202` names
 *     `job_id`. Only a plain identifier is accepted: it goes into the path of requests that
 *     carry the key, and those addresses are BUILT here on `api.hedra.com`, never taken from
 *     the answer (`status_url`, `result_url` are not followed).
 *  3. Polled: `GET /v3/jobs/{id}/status` until `COMPLETED` or `FAILED` (the four states:
 *     `IN_QUEUE, IN_PROGRESS, COMPLETED, FAILED`); then `GET /v3/jobs/{id}` → `outputs[]`, each
 *     with its own `status` ("A completed job can contain an output whose status is `FAILED` or
 *     `EXPIRED`") and a presigned `url`.
 *  4. The result is downloaded from that address WITHOUT the key ("Download without forwarding
 *     the API credential to the storage host"): it is returned to the caller, which fetches it
 *     like every provider's result (services/file-download.ts).
 * The key goes in `Authorization: Key <key>` (lib/provider-hosts.ts), to `api.hedra.com` only.
 * Hedra's error answer is `{error: {code, message, …}, trace_id}`; it is passed on in its words.
 */
import { randomUUID } from 'node:crypto';
import { pollWait } from '../../lib/poll-wait.js';
import { ProviderError } from '../../lib/http-errors.js';
import { redact } from '../../lib/provider-log.js';
import { providerFetch } from '../../lib/provider-hosts.js';
import { waitUnlessCanceled, withTimeout, type CallControl } from '../../lib/generation-cancel.js';

export const HEDRA_API = 'https://api.hedra.com/v3';

/** Hedra's own words for a failed request, as its error envelope has them. */
export function hedraErrorText(status: number, body: string): string {
  let said = body;
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; message?: unknown } };
    if (parsed?.error && typeof parsed.error.message === 'string') {
      said = [parsed.error.code, parsed.error.message].filter((v) => typeof v === 'string' && v).join(': ');
    }
  } catch { /* not JSON: the body itself */ }
  return `Hedra error (${status}): ${redact(said).slice(0, 800)}`;
}

/** An id that may stand in a path: letters, digits, `_` and `-` only. */
function pathSafe(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value) ? value : null;
}

/** Uploads bytes; returns Hedra's upload handle for the job's input. */
export async function hedraUpload(key: string, bytes: Buffer, contentType: string, fileName: string, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: contentType }), fileName);
  const res = await providerFetch('hedra', key, `${HEDRA_API}/files`, { method: 'POST', body: form, signal: withTimeout(120_000, signal) });
  if (!res.ok) throw new ProviderError('hedra', hedraErrorText(res.status, await res.text()));
  const answer = await res.json().catch(() => null) as { url?: unknown } | null;
  if (typeof answer?.url !== 'string' || !/^https:\/\//.test(answer.url)) {
    throw new ProviderError('hedra', 'Hedra answered the upload without a handle for the file.');
  }
  return answer.url;
}

export interface HedraOutput {
  /** The presigned address of the result: fetched WITHOUT the key. */
  url: string;
  contentType: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

export interface HedraJobOptions {
  onProgress?: (progress: number, message: string) => void;
  /** Polls before giving up (every 5 s). */
  maxPolls?: number;
  /**
   * The job's cancel (lib/generation-cancel.ts). Hedra documents no call that cancels a job
   * (its v3 reference lists none; "A local timeout stops waiting; it does not cancel the job"),
   * so a cancel only stops waiting here: the job may still run, and be charged, at Hedra.
   */
  control?: CallControl;
}

/**
 * Submits a job to `model` and waits for its first output. Throws `ProviderError` with Hedra's
 * words for a refusal or a failed job, and for an answer of no use (no job, no output, an
 * output that failed or expired, no address).
 */
export async function runHedraJob(key: string, model: string, input: Record<string, unknown>, options: HedraJobOptions = {}): Promise<HedraOutput> {
  if (!pathSafe(model)) throw new ProviderError('hedra', `Not a Hedra model id: ${model}`);
  const signal = options.control?.signal;
  options.control?.sending();
  const submit = await providerFetch('hedra', key, `${HEDRA_API}/models/${model}`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    // One idempotency key per logical job: a retried submit is not a second, paid job.
    body: JSON.stringify({ input, idempotency_key: randomUUID() }),
  });
  if (!submit.ok) throw new ProviderError('hedra', hedraErrorText(submit.status, await submit.text()));
  const ack = await submit.json().catch(() => null) as { job_id?: unknown } | null;
  const job = pathSafe(ack?.job_id);
  if (!job) throw new ProviderError('hedra', 'Hedra accepted the request without a job to wait for.');

  options.onProgress?.(5, 'Waiting at Hedra...');
  const maxPolls = options.maxPolls ?? 240;
  let state = '';
  for (let i = 0; i < maxPolls; i++) {
    await waitUnlessCanceled(pollWait(5000), signal);
    const res = await providerFetch('hedra', key, `${HEDRA_API}/jobs/${job}/status`, { signal });
    if (!res.ok) {
      // A busy or briefly failing status endpoint is asked again; a refusal of the key is not.
      if (res.status === 401 || res.status === 403 || res.status === 404) throw new ProviderError('hedra', hedraErrorText(res.status, await res.text()));
      await res.body?.cancel().catch(() => {});
      continue;
    }
    const status = await res.json().catch(() => null) as { status?: unknown; progress?: unknown } | null;
    state = typeof status?.status === 'string' ? status.status : '';
    if (state === 'COMPLETED' || state === 'FAILED') break;
    const fraction = typeof status?.progress === 'number' && Number.isFinite(status.progress) ? status.progress : null;
    options.onProgress?.(fraction === null ? 10 : Math.min(95, Math.round(10 + fraction * 85)), state === 'IN_QUEUE' ? 'Waiting in Hedra\'s queue...' : 'Hedra is making it...');
  }
  if (state !== 'COMPLETED' && state !== 'FAILED') throw new ProviderError('hedra', 'Hedra\'s job did not finish in time. It is not cancelled at Hedra by this.');

  const res = await providerFetch('hedra', key, `${HEDRA_API}/jobs/${job}`, { signal });
  if (!res.ok) throw new ProviderError('hedra', hedraErrorText(res.status, await res.text()));
  const result = await res.json().catch(() => null) as { error?: unknown; outputs?: unknown } | null;
  const jobError = (result?.error as { message?: unknown } | null)?.message ?? (typeof result?.error === 'string' ? result.error : null);
  if (state === 'FAILED') throw new ProviderError('hedra', `Hedra's job failed${typeof jobError === 'string' && jobError ? `: ${redact(jobError).slice(0, 600)}` : '.'}`);
  const output = Array.isArray(result?.outputs) ? result!.outputs[0] as Record<string, unknown> | undefined : undefined;
  if (!output) throw new ProviderError('hedra', 'Hedra finished the job without a result.');
  if (output.status !== 'COMPLETED') {
    const why = (output.error as { message?: unknown } | null)?.message ?? output.error;
    throw new ProviderError('hedra', `Hedra's result is ${String(output.status ?? 'missing').toLowerCase()}${typeof why === 'string' && why ? `: ${redact(why).slice(0, 600)}` : '.'}`);
  }
  if (typeof output.url !== 'string' || !/^https:\/\//.test(output.url)) throw new ProviderError('hedra', 'Hedra finished the job without an address for the result.');
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    url: output.url,
    contentType: typeof output.content_type === 'string' ? output.content_type : null,
    durationMs: num(output.duration_ms),
    width: num(output.width),
    height: num(output.height),
  };
}
