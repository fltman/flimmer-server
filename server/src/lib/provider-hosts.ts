/**
 * Where a provider's API key may be sent, and the ONE place a key becomes a request header.
 *
 * WHY. `FalVideoProvider` polled `status_url` and `response_url`, two addresses taken from
 * fal's ANSWER, and sent the workspace's fal key with them without looking at the host. A key
 * would have followed whatever address an answer named (2026-11-16; not known to have
 * happened). Lip sync did check, with a rule of its own (`*.fal.run`, any port).
 *
 * THE RULE
 *  1. A key is sent only to the provider's own hosts: the fixed list below, taken from each
 *     provider's own public documentation. The address must be `https`, on the default port,
 *     without a user name or password in it, and its host must be on the list EXACTLY (no
 *     suffix match: `fal.run.evil.example` and `queue.fal.run@evil.example` are other hosts,
 *     and so is an address written as a number).
 *  2. This holds for every request that carries a key: submit, status, result and download.
 *     An address from an answer that fails the check is refused with
 *     `ProviderHostRefusedError` (`code: 'provider_host_refused'`) before anything is sent:
 *     the job fails, the key goes nowhere, nothing is fetched.
 *  3. A REQUEST WITH A KEY FOLLOWS NO REDIRECT, to any host, its own included: every such
 *     request is made with `redirect: 'manual'`, and a 301/302/303/307/308 answer is refused
 *     with the same typed error (`reason: 'redirect'`). No provider's documentation read for
 *     the lists below requires following one. Until 2026-11-16 every keyed request used
 *     `fetch`'s default (`follow`): `fetch` drops `Authorization` on its way to another
 *     ORIGIN, but keeps it for the same host, and it keeps `xi-api-key` (ElevenLabs) to any
 *     host at all; Sora's content request said `redirect: 'follow'` outright. A custom
 *     model's endpoint already followed none (lib/pinned-fetch.ts, `redirects: 0`), and a
 *     download that takes a key follows none either (services/file-download.ts).
 *  4. A result on a provider's CDN is downloaded WITHOUT the key (services/file-download.ts,
 *     lib/save-image.ts). No provider here documents a CDN download that takes the API key:
 *     fal's files are "publicly accessible", and a restricted fal file is read with a token
 *     from `rest.fal.ai`, "not with your FAL_KEY directly". The one download that takes a key
 *     is OpenAI's video content, which is on OpenAI's API host itself.
 *  5. A custom model's key goes only to that model's own configured endpoint
 *     (`customKeyHeaders`): same scheme, host and port, and a path under the configured base.
 *     Never to an address in the endpoint's answer.
 *
 * HOW IT IS HELD. `keyHeaders` and `customKeyHeaders` are the only functions in `server/src`
 * that put a key in a header, and `providerFetch` is the only caller of `fetch` with one.
 * test/provider-hosts-guard.test.ts reads the source: a header named `Authorization`,
 * `xi-api-key` or `x-api-key`, or a `Key …`/`Bearer …` value, built anywhere else fails it,
 * and so does a bare `fetch(` in a module that talks to a provider.
 *
 * THE LISTS, and the pages they come from (public documentation, read 2026-11-16):
 *  - fal: `queue.fal.run` (submit; `status_url`, `response_url` and `cancel_url` in the
 *    answer are on it: fal.ai/docs/model-apis/model-endpoints/queue), `fal.run` (the
 *    synchronous form of the same endpoints), `rest.fal.ai` (storage: upload initiate, file
 *    delete: fal.ai/docs/documentation/model-apis/fal-cdn and …/file-access-controls),
 *    `api.fal.ai` (the platform API, models and pricing: fal.ai/docs/platform-apis/v1/models).
 *    NOT on the list: fal's CDN (`v3.fal.media`, `v3b.fal.media`, `fal.media`): "Public by
 *    default -- anyone with the URL can download", so a download there carries no key.
 *  - OpenAI: `api.openai.com` (developers.openai.com/api/reference).
 *  - OpenRouter: `openrouter.ai` (openrouter.ai/docs/api-reference/overview).
 *  - ElevenLabs: `api.elevenlabs.io` (elevenlabs.io/docs/api-reference/text-to-speech/convert;
 *    the page also lists regional hosts, which Flimmer does not use and which are therefore
 *    not listed). The answer is the sound itself; no address is followed.
 *  - The text services of the common text interface (services/llm.ts, 2026-11-17), from the
 *    readings in the providers' published documentation (2026-11-16) and the provider rules:
 *    Anthropic `api.anthropic.com` (Messages API, key in `x-api-key`), xAI `api.x.ai`
 *    (Responses), Google `generativelanguage.googleapis.com` (the Gemini API's
 *    OpenAI-compatible route, `/v1beta/openai/`), Berget `api.berget.ai` and Grunden
 *    `api.grunden.ai` (both OpenAI-compatible). The answers are text; no
 *    address in them is followed.
 *  - The new picture and film services (2026-11-17), from Flimmer's readings of the providers'
 *    own documentation (2026-11-16):
 *    Google's own Gemini API on the same host `generativelanguage.googleapis.com`: its native
 *    routes (`generateContent`, the Interactions API, the Files API) take the key in
 *    `x-goog-api-key` ("Use the header, so the key never lands in a URL"), the OpenAI-compatible
 *    route under `/v1beta/openai/` in `Authorization: Bearer`. A generated film is downloaded
 *    from `/v1beta/files/{id}:download` on that host with the key; Google's own example follows
 *    a redirect from there (`curl -L`), and such a redirect is followed WITHOUT the key
 *    (`providerFetchOrRedirect`). Hedra `api.hedra.com` (v3: `Authorization: Key <key>`); its
 *    results are presigned addresses on its storage, "Download without forwarding the API
 *    credential to the storage host", so they are fetched without the key.
 *  - A LOCAL model server (Ollama) takes no key at all: `localModelFetch` below, to
 *    `127.0.0.1` on Ollama's port only, never with a key, and only in local mode.
 */
import { requireOffered } from './provider-offer.js';
import { privateEndpointsAllowed } from './outbound-address.js';
import { pinnedFetch } from './pinned-fetch.js';

export type KeyedProvider = 'fal' | 'openai' | 'openrouter' | 'elevenlabs' | 'anthropic' | 'xai' | 'google' | 'berget' | 'grunden' | 'hedra';

interface ProviderRule {
  /** Exact host names. Lower case, no port. */
  hosts: readonly string[];
  /** The header that carries the key at this provider (for this address: Google has two). */
  header(key: string, url: URL): Record<string, string>;
}

const RULES: Readonly<Record<KeyedProvider, ProviderRule>> = Object.freeze({
  fal: { hosts: Object.freeze(['queue.fal.run', 'fal.run', 'rest.fal.ai', 'api.fal.ai']), header: (key) => ({ Authorization: `Key ${key}` }) },
  openai: { hosts: Object.freeze(['api.openai.com']), header: (key) => ({ Authorization: `Bearer ${key}` }) },
  openrouter: { hosts: Object.freeze(['openrouter.ai']), header: (key) => ({ Authorization: `Bearer ${key}` }) },
  elevenlabs: { hosts: Object.freeze(['api.elevenlabs.io']), header: (key) => ({ 'xi-api-key': key }) },
  anthropic: { hosts: Object.freeze(['api.anthropic.com']), header: (key) => ({ 'x-api-key': key }) },
  xai: { hosts: Object.freeze(['api.x.ai']), header: (key) => ({ Authorization: `Bearer ${key}` }) },
  // The OpenAI-compatible route takes the key as a bearer token; the Gemini API's own routes in its own header.
  google: {
    hosts: Object.freeze(['generativelanguage.googleapis.com']),
    header: (key, url): Record<string, string> => (url.pathname.startsWith('/v1beta/openai/') ? { Authorization: `Bearer ${key}` } : { 'x-goog-api-key': key }),
  },
  berget: { hosts: Object.freeze(['api.berget.ai']), header: (key) => ({ Authorization: `Bearer ${key}` }) },
  grunden: { hosts: Object.freeze(['api.grunden.ai']), header: (key) => ({ Authorization: `Bearer ${key}` }) },
  hedra: { hosts: Object.freeze(['api.hedra.com']), header: (key) => ({ Authorization: `Key ${key}` }) },
});

/** Whether `name` is one of the providers a key may be sent to. */
export function isKeyedProvider(name: string): name is KeyedProvider {
  return Object.prototype.hasOwnProperty.call(RULES, name);
}

/** The hosts a provider's key may be sent to. */
export function providerKeyHosts(provider: KeyedProvider): readonly string[] {
  return RULES[provider].hosts;
}

export type HostRefusal = 'not_an_address' | 'not_https' | 'credentials_in_address' | 'port' | 'host_not_listed' | 'redirect' | 'outside_endpoint';

const REASON: Record<HostRefusal, string> = {
  not_an_address: 'it is not an address',
  not_https: 'it is not https',
  credentials_in_address: 'it has a user name or a password in it',
  port: 'it names a port of its own',
  host_not_listed: 'its host is not one of the provider\'s own',
  redirect: 'the provider answered with a redirect, and a request that carries a key follows none',
  outside_endpoint: 'it is not the model\'s own configured endpoint',
};

/**
 * A request that would have carried a key was not made, because its address is not the
 * provider's own. Nothing was sent. `code`: `provider_host_refused`. The message names the
 * host at most, never the address (it is stored with the failed job and shown to clients).
 */
export class ProviderHostRefusedError extends Error {
  readonly code = 'provider_host_refused';
  constructor(readonly provider: string, readonly reason: HostRefusal, host: string) {
    super(reason === 'redirect'
      ? `The ${provider} key was not sent on: ${REASON[reason]} (it pointed at ${host}). Nothing was fetched from there.`
      : `The ${provider} key was not sent: the address the request was to go to (${host}) was refused, because ${REASON[reason]}. Nothing was sent or fetched.`);
    this.name = 'ProviderHostRefusedError';
  }
}

function hostForMessage(address: unknown): string {
  try { return new URL(String(address)).host.slice(0, 120) || '[no host]'; } catch { return '[no host]'; }
}

/** The checked address, or the refusal. Never sends anything. */
export function checkProviderAddress(provider: KeyedProvider, address: unknown): URL {
  const refuse = (reason: HostRefusal) => new ProviderHostRefusedError(provider, reason, hostForMessage(address));
  if (typeof address !== 'string' && !(address instanceof URL)) throw refuse('not_an_address');
  let url: URL;
  try { url = new URL(String(address)); } catch { throw refuse('not_an_address'); }
  if (url.protocol !== 'https:') throw refuse('not_https');
  if (url.username || url.password) throw refuse('credentials_in_address');
  if (url.port) throw refuse('port');
  if (!RULES[provider].hosts.includes(url.hostname)) throw refuse('host_not_listed');
  return url;
}

/**
 * THE place a provider's key becomes a header. Throws `ProviderHostRefusedError` unless
 * `address` is one of the provider's own (the rule above); the caller cannot get the header
 * without naming where it is going.
 */
export function keyHeaders(provider: KeyedProvider, key: string, address: string | URL): Record<string, string> {
  const url = checkProviderAddress(provider, address);
  return RULES[provider].header(key, url);
}

/**
 * The same for a workspace's custom model: its key goes to its own configured endpoint only.
 * `address` must have the endpoint's scheme, host and port and a path under its base path.
 */
export function customKeyHeaders(key: string, address: string | URL, endpointBase: string): Record<string, string> {
  const refuse = (reason: HostRefusal) => new ProviderHostRefusedError('custom model', reason, hostForMessage(address));
  let url: URL; let base: URL;
  try { url = new URL(String(address)); base = new URL(endpointBase); } catch { throw refuse('not_an_address'); }
  // (An address with a user name in it is refused by the pinned fetch itself, with its own
  // typed error: lib/outbound-address.ts.)
  const basePath = base.pathname.replace(/\/+$/, '');
  if (url.origin !== base.origin || !(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))) throw refuse('outside_endpoint');
  return { Authorization: `Bearer ${key}` };
}

/** What actually makes the request. `fetch`, unless the caller or a test passes another. */
export type ProviderTransport = (input: string, init?: RequestInit) => Promise<Response>;

/** `fetch`, looked up at call time (a test that replaces `globalThis.fetch` is still seen). */
export const plainTransport: ProviderTransport = (input, init) => globalThis.fetch(input, init);

const seams: { transport: ProviderTransport } = { transport: plainTransport };

/** For tests: every `providerFetch` without a transport of its own goes here. Returns the undo. */
export function replaceProviderTransportForTests(transport: ProviderTransport): () => void {
  const before = seams.transport;
  seams.transport = transport;
  return () => { seams.transport = before; };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * A request to a provider WITH its key. The only way the server makes one.
 * `init.headers` must not contain the key (it is added here, after the address has passed).
 * A redirect is never followed (rule 3 above): its body is not read and the job fails.
 */
export async function providerFetch(
  provider: KeyedProvider,
  key: string,
  address: string | URL,
  init: Omit<RequestInit, 'headers' | 'redirect'> & { headers?: Record<string, string> } = {},
  transport: ProviderTransport = seams.transport,
): Promise<Response> {
  // A provider this server does not offer is never reached, whatever key a caller has
  // (lib/provider-offer.ts: ElevenLabs only in local mode).
  requireOffered(provider);
  const url = checkProviderAddress(provider, address);
  const res = await transport(url.href, { ...init, headers: { ...(init.headers ?? {}), ...keyHeaders(provider, key, url) }, redirect: 'manual' });
  // `redirect: 'manual'` gives the 3xx itself (or, from a browser-like fetch, an opaque answer).
  if (REDIRECTS.has(res.status) || res.type === 'opaqueredirect') {
    const to = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    let toHost = '[no address]';
    if (to) { try { toHost = new URL(to, url).host.slice(0, 120); } catch { /* not an address */ } }
    throw new ProviderHostRefusedError(provider, 'redirect', toHost);
  }
  return res;
}

/**
 * A keyed GET whose provider documents a redirect to its storage (Google's generated films:
 * `files/{id}:download`, which Google's own example fetches with `curl -L`). The request with
 * the key follows no redirect, as every keyed request (rule 3): a redirect is handed back as
 * its address, for the caller to fetch WITHOUT any key (services/file-download.ts: the pinned
 * download, public addresses only). Anything else is the answer itself.
 */
export async function providerFetchOrRedirect(
  provider: KeyedProvider,
  key: string,
  address: string | URL,
  transport: ProviderTransport = seams.transport,
): Promise<{ response: Response } | { location: string }> {
  const url = checkProviderAddress(provider, address);
  const res = await transport(url.href, { headers: keyHeaders(provider, key, url), redirect: 'manual' });
  if (REDIRECTS.has(res.status) || res.type === 'opaqueredirect') {
    const to = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    let location: URL | null = null;
    if (to) { try { location = new URL(to, url); } catch { /* not an address */ } }
    if (!location) throw new ProviderHostRefusedError(provider, 'redirect', '[no address]');
    return { location: location.href };
  }
  return { response: res };
}

/**
 * A request to a workspace's custom model with that model's key: to the configured endpoint
 * only, at the address that was checked (lib/pinned-fetch.ts), and no redirect is followed.
 */
export function customModelFetch(
  key: string, address: string, endpointBase: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  return pinnedFetch(address, {
    ...init,
    headers: { ...(init.headers ?? {}), ...customKeyHeaders(key, address, endpointBase) },
    allowPrivate: privateEndpointsAllowed(),
    redirects: 0,
  });
}

/** Ollama's own port (its documentation's `localhost:11434`). */
export const LOCAL_MODEL_PORT = 11434;

/**
 * A request to a language model server on this Mac (Ollama), WITHOUT any key: to
 * `http://127.0.0.1:11434` only (an address written as a name, another host or another port
 * is refused before anything is sent), no redirect is followed, and only where local models
 * are offered at all (local mode), or in a test.
 */
export async function localModelFetch(
  address: string,
  init: Omit<RequestInit, 'redirect'> = {},
  transport: ProviderTransport = seams.transport,
): Promise<Response> {
  const refuse = (reason: HostRefusal) => new ProviderHostRefusedError('Ollama', reason, hostForMessage(address));
  let url: URL;
  try { url = new URL(address); } catch { throw refuse('not_an_address'); }
  if (url.protocol !== 'http:') throw refuse('not_an_address');
  if (url.username || url.password) throw refuse('credentials_in_address');
  if (url.hostname !== '127.0.0.1') throw refuse('host_not_listed');
  if (url.port !== String(LOCAL_MODEL_PORT)) throw refuse('port');
  const res = await transport(url.href, { ...init, redirect: 'manual' });
  if (REDIRECTS.has(res.status) || res.type === 'opaqueredirect') {
    await res.body?.cancel().catch(() => {});
    throw refuse('redirect');
  }
  return res;
}

/**
 * WHERE A PROVIDER'S RESULT FILES LIE, fetched WITHOUT any key (rule 4 above): the hosts that
 * `npm run fetch-home` (services/fetch-home.ts) may fetch a missing original back from, and
 * nothing else. From the same readings as the lists above:
 *  - fal: its CDN, `v3.fal.media`, `v3b.fal.media` and `fal.media` ("Public by default --
 *    anyone with the URL can download"; fal.ai/docs/documentation/model-apis/fal-cdn).
 * NOT listed, so never fetched from: Hedra's presigned storage (its documentation names no
 * host), Google's films (`files/{id}:download` needs the key, and Google keeps a file 48 hours),
 * OpenAI and OpenRouter (their pictures come as bytes, never as an address), and the removed
 * providers (Replicate, OpenAI's Sora). An address is a result address only when it is `https`,
 * on the default port, without a user name or password, and its host is on the list EXACTLY.
 */
const RESULT_HOSTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  fal: Object.freeze(['v3.fal.media', 'v3b.fal.media', 'fal.media']),
});

/** The provider whose result host `address` is on (and the host), or null for any other address. */
export function resultHostOf(address: unknown): { provider: string; host: string } | null {
  if (typeof address !== 'string') return null;
  let url: URL;
  try { url = new URL(address); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  for (const [provider, hosts] of Object.entries(RESULT_HOSTS)) {
    if (hosts.includes(url.hostname)) return { provider, host: url.hostname };
  }
  return null;
}

/** Every provider's result hosts (for the report and the documentation). */
export function providerResultHosts(): Readonly<Record<string, readonly string[]>> {
  return RESULT_HOSTS;
}
