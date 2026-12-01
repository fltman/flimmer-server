import { createWriteStream, mkdirSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import { uploadsDir } from '../lib/paths.js';
import { plog, hostOf, redact } from '../lib/provider-log.js';
import { pollWait } from '../lib/poll-wait.js';
import { pinnedFetch } from '../lib/pinned-fetch.js';
import { EndpointNotAllowedError } from '../lib/outbound-address.js';
import { keyHeaders, ProviderHostRefusedError, type KeyedProvider } from '../lib/provider-hosts.js';

/** A download that takes the provider's key: only OpenAI's video content does (lib/provider-hosts.ts). */
export interface DownloadKey { provider: KeyedProvider; key: string }

const UPLOADS_DIR = uploadsDir('generated');
mkdirSync(UPLOADS_DIR, { recursive: true });


export { UPLOADS_DIR };

/** How many times a result is asked for before the job is failed, and the pause between. */
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_RETRY_MS = 2000;
/** How many redirects a result's address may make; every hop is checked like the first. */
export const RESULT_REDIRECTS = 3;

/**
 * Download a file from a URL and save it locally.
 * Returns the stored address, which is the PATH ONLY (`/uploads/generated/xxx.mp4`, never with
 * an origin: lib/own-address.ts), and the file size.
 *
 * THE RULE THIS SERVES: a provider's result is fetched to this server's own storage as soon as
 * the job is done, and the provider's address is never stored or shown instead. So this tries
 * three times, and when it still fails it throws and the caller fails the job. There is no
 * falling back to the provider's address: it is public to whoever has it, Flimmer asks fal to
 * expire it after a day (lib/fal-lifecycle.ts), and a take that points at it would break then.
 *
 * THE ADDRESS IS THE PROVIDER'S WORD, AND THAT IS INPUT TOO (lib/outbound-address.ts): it must
 * be http(s) and public. The name is looked up once and that address is the one connected to;
 * at most three redirects are followed, each hop checked the same way; a hop on this machine,
 * a private network or a link-local address (the cloud metadata address) is refused without
 * a connection, and is not tried again. This holds in local mode and with
 * `CUSTOM_MODEL_ALLOW_PRIVATE` as well: that switch is about a custom model's endpoint, and a
 * provider's CDN is never on a private address.
 *
 * NO KEY, unless `withKey` says whose: a result on a provider's CDN is fetched without one.
 * With `withKey` the address must be on that provider's own hosts (lib/provider-hosts.ts) or
 * nothing is fetched and `ProviderHostRefusedError` is thrown as it is; and a download with a
 * key follows NO redirect (the one such download, OpenAI's video content, "streams" the film
 * from the API host itself): a redirect ends the job with the same typed error.
 */
export async function downloadToLocal(
  remoteUrl: string,
  filename: string,
  withKey?: DownloadKey,
): Promise<{ localUrl: string; fileSize: number }> {
  // Asked before the first try: a refusal is not retried, and is thrown as the typed error it is.
  const headers = withKey && !/^data:/i.test(remoteUrl) ? keyHeaders(withKey.provider, withKey.key, remoteUrl) : undefined;
  let lastError: unknown;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      return await downloadOnce(remoteUrl, filename, headers, withKey);
    } catch (err) {
      lastError = err;
      try { unlinkSync(join(UPLOADS_DIR, filename)); } catch { /* nothing was written */ }
      if (err instanceof ProviderHostRefusedError) throw err;
      if (err instanceof EndpointNotAllowedError) break;   // a refusal is not a failure to try again
      if (attempt < DOWNLOAD_ATTEMPTS) await pollWait(DOWNLOAD_RETRY_MS);
    }
  }
  throw new ResultNotStoredError(redact((lastError as Error)?.message ?? String(lastError)).slice(0, 300));
}

/**
 * A provider's result could not be fetched to this server, so nothing was stored. The job has
 * been paid for; the message says so. `code`: `result_not_stored`.
 */
export class ResultNotStoredError extends Error {
  readonly code = 'result_not_stored';
  constructor(detail: string) {
    super(`The provider finished, but the result could not be fetched to this server (${detail}), so nothing was stored. The provider may have charged for it.`);
    this.name = 'ResultNotStoredError';
  }
}

async function downloadOnce(
  remoteUrl: string,
  filename: string,
  headers?: Record<string, string>,
  withKey?: DownloadKey,
): Promise<{ localUrl: string; fileSize: number }> {
  const filepath = join(UPLOADS_DIR, filename);
  // A result that came as bytes (`data:`; a provider that answers with base64, a custom
  // endpoint's result) is already here: it is written, and nothing is fetched.
  const inline = /^data:[^,]*;base64,([A-Za-z0-9+/=]*)$/i.exec(remoteUrl);
  if (inline) {
    const bytes = Buffer.from(inline[1], 'base64');
    if (bytes.length === 0) throw new Error('The result was empty');
    writeFileSync(filepath, bytes);
    return { localUrl: `/uploads/generated/${filename}`, fileSize: bytes.length };
  }
  let res: Response;
  try {
    res = await pinnedFetch(remoteUrl, { headers, allowPrivate: false, redirects: withKey ? 0 : RESULT_REDIRECTS, subject: 'result' });
  } catch (err) {
    if (withKey && err instanceof EndpointNotAllowedError && err.reason === 'redirect') {
      throw new ProviderHostRefusedError(withKey.provider, 'redirect', hostOf(remoteUrl));
    }
    throw err;
  }
  // The host, never the address: the message is stored with the failed job and shown to clients.
  if (!res.ok) throw new Error(`Download failed (${res.status}) from ${hostOf(remoteUrl)}`);

  const body = res.body;
  if (!body) throw new Error('No response body');

  const nodeStream = Readable.fromWeb(body as any);
  const writeStream = createWriteStream(filepath);
  await pipeline(nodeStream, writeStream);

  const fileSize = statSync(filepath).size;
  const localUrl = `/uploads/generated/${filename}`;
  plog.log(`[Download] Saved ${filename} (${(fileSize / 1024 / 1024).toFixed(1)}MB) -> ${localUrl}`);
  return { localUrl, fileSize };
}
