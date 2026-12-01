/**
 * A KEY NEVER FOLLOWS AN ADDRESS THAT CAME IN AN ANSWER (lib/provider-hosts.ts).
 *
 * Two listeners on 127.0.0.1 stand in for the world:
 *  - `provider` answers as each provider's own hosts do (fal's queue, OpenAI, …), and can be
 *    told to name any address in its answers;
 *  - `foreign` is EVERY OTHER PLACE: any request whose address is not exactly one of the
 *    providers' own (another host, a look-alike, a user name trick, a number, another port,
 *    http) lands there and is recorded with all its headers.
 * Both transports the server has (`providerFetch`'s, and the pinned download's) are replaced
 * by one router that sends a request to one of the two by its address, so nothing leaves this
 * machine; names are answered with a public number that nothing connects to. `fetch` itself
 * throws for anything but 127.0.0.1, and the suite's network guard stays on.
 *
 * What is asserted for every provider: with a hostile answer the key is in NO request to
 * `foreign` (for an address that would have carried the key: no request at all, and the job
 * fails with `provider_host_refused`); and the ordinary answer still works.
 *
 * SHOWN AGAINST THE CODE BEFORE THE FIX (2026-11-17, the parent of ad7ca61, in a temporary
 * checkout; this file as it was committed with the fix, `fetch` left REAL so that it follows
 * redirects by its own rules, and only the connection routed to the two listeners). Which
 * tests are PROOFS (they fail before the fix) and which are GUARDS (they pass before it too,
 * because the old code was already right there; they keep the fix from breaking it):
 *
 *  PROOFS, with a key at the other host before the fix:
 *    - "fal video: status_url or response_url on another host ends the job": the fal key was
 *      sent to the address the answer named;
 *    - "Sora: a download with the key is refused for any address that is not OpenAI's own":
 *      a keyed download took the key to any address;
 *    - ElevenLabs (speech, voices): the request as the routes wrote it took `xi-api-key`
 *      along a 307 to another host (`fetch` keeps a header it does not know).
 *  PROOFS, a redirect was followed before the fix (the other host got the request; `fetch`
 *  itself dropped `Authorization` on the way to another host, and would have kept it to the
 *  same host): the redirect tests of fal video, fal image, fal lip sync, fal upscale, OpenAI
 *  image, Sora, OpenRouter image, the custom model and model discovery; Replicate never
 *  ended (it polled the other host for ever). "Sora: every address is built on OpenAI's
 *  host": the provider fetched the film itself, with the key and `redirect: 'follow'`.
 *  (2026-11-17: Replicate and Sora are removed, and their tests with them; the Sora download
 *  test is now "a download with the key is refused…", with the same rule.)
 *  "fal lip sync: an answer that names another host": failed without the typed error.
 *  COULD NOT BE RUN THERE as written (they call functions that came with the fix: `keyHeaders`,
 *  `customKeyHeaders`, `providerFetch`, `elevenLabsSpeech`, `submitFalUpscale` and the like;
 *  before it these requests were inline in the routes): the two tests of the rule itself,
 *  "fal models and prices", the three "fal upscale" redirect tests, the two "ElevenLabs"
 *  redirect tests, "ElevenLabs: speech and voices go to its own host" and "upscaling: the
 *  status and result addresses…". ElevenLabs and the upscale were run in the routes' own form
 *  instead (above).
 *  GUARDS (pass before the fix as well, so they are no evidence for it): every "the ordinary
 *  answer works, and the key is sent to … only", every "a result on a host named in the
 *  answer is fetched without the key" (and fal video's "a result on any other host"), "fal lip
 *  sync: the signed upload address … takes no key" and "model discovery: each key goes to its
 *  own provider's host". The old code never sent a key with a result's download and built its
 *  ordinary requests on the right hosts; these tests say that this is still so.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { removeDir, tempDir } from './helpers/tmp.js';

const root = tempDir('provider-hosts');
Object.assign(process.env, {
  NODE_ENV: 'test', UPLOADS_DIR: path.join(root, 'uploads'),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '', ELEVENLABS_API_KEY: '',
});
delete process.env.DATA_DIR; delete process.env.FLIMMER_MODE; delete process.env.CUSTOM_MODEL_ALLOW_PRIVATE;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const address = String(input?.url ?? input);
  if (new URL(address).hostname === '127.0.0.1') return realFetch(input, init);
  throw new Error(`a test used fetch for ${address}`);
}) as typeof fetch;

const hosts = await import('../src/lib/provider-hosts.js');
const { ProviderHostRefusedError, checkProviderAddress, keyHeaders, customKeyHeaders, providerFetch, providerKeyHosts, replaceProviderTransportForTests } = hosts;
const { replacePinnedFetchForTests } = await import('../src/lib/pinned-fetch.js');
const { replaceLookupForTests } = await import('../src/lib/outbound-address.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { downloadToLocal } = await import('../src/services/file-download.js');
const { downloadImageTo } = await import('../src/lib/save-image.js');
const { FalVideoProvider } = await import('../src/services/ai/video-providers.js');
const { FalProvider } = await import('../src/services/ai/fal-provider.js');
const { OpenAIProvider } = await import('../src/services/ai/openai-provider.js');
const { OpenRouterProvider } = await import('../src/services/ai/openrouter-provider.js');
const { CustomProvider } = await import('../src/services/ai/custom-provider.js');
const { discoverModels } = await import('../src/services/ai/model-discovery.js');
const { runFalLipsync, LipsyncJobError } = await import('../src/services/fal-lipsync.js');
const { MemoryFalUploadLedger } = await import('../src/services/fal-storage.js');
const { elevenLabsSpeech, elevenLabsVoices } = await import('../src/services/elevenlabs.js');
const { submitFalUpscale, falUpscaleStatus, falUpscaleResult } = await import('../src/services/fal-upscale.js');
const { GoogleImageProvider } = await import('../src/services/ai/google-provider.js');
const { GoogleVideoProvider } = await import('../src/services/ai/google-video-provider.js');

/** Not keys: made up for this test, in no provider's shape. */
const KEY = { fal: 'NOT-A-KEY-fal-7f3a', openai: 'NOT-A-KEY-openai-91bc', openrouter: 'NOT-A-KEY-openrouter-5d20', elevenlabs: 'NOT-A-KEY-eleven-c4e8', replicate: 'NOT-A-KEY-replicate-0a6d', custom: 'NOT-A-KEY-custom-e19f', google: 'NOT-A-KEY-google-4a1c', hedra: 'NOT-A-KEY-hedra-6b0e' };
const ANY_KEY = Object.values(KEY);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const CUSTOM_BASE = 'https://models.example/v1';
const CDN = 'https://v3b.fal.media/files/b/1a2b3c4d/result';

// MARK: - The two listeners

interface Seen { url: string; host: string; path: string; method: string; headers: Record<string, string>; body: string }
const listen = (server: http.Server) => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const close = (server: http.Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
function record(req: http.IncomingMessage, body: string): Seen {
  const url = new URL(String(req.headers['x-test-url']));
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) if (name !== 'x-test-url') headers[name] = String(value);
  return { url: url.href, host: url.host, path: url.pathname, method: req.method ?? 'GET', headers, body };
}
const read = (req: http.IncomingMessage) => new Promise<string>((resolve) => { const parts: Buffer[] = []; req.on('data', (c) => parts.push(c)); req.on('end', () => resolve(Buffer.concat(parts).toString('latin1'))); });

/** What the provider's answers name. A test sets these to a hostile address. */
const script = {
  statusUrl: null as string | null, responseUrl: null as string | null, resultUrl: null as string | null,
  uploadUrl: null as string | null,
  /** Every request to the provider listener is answered with this redirect. */
  redirect: null as { status: number; to: string } | null,
};
const atProvider: Seen[] = [];
const atForeign: Seen[] = [];

const provider = http.createServer(async (req, res) => {
  const seen = record(req, await read(req));
  atProvider.push(seen);
  const url = new URL(seen.url);
  const p = url.pathname;
  const json = (body: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const bytes = (body: Buffer, type: string) => { res.writeHead(200, { 'Content-Type': type, 'Content-Length': String(body.length) }); res.end(body); };
  const result = script.resultUrl ?? `${CDN}.png`;
  if (script.redirect) { res.writeHead(script.redirect.status, { Location: script.redirect.to }); return res.end('a redirect\'s body is never read'); }
  switch (url.hostname) {
    case 'queue.fal.run': {
      if (seen.method === 'POST' && p === '/fal-ai/esrgan') return json({ request_id: 'up-1', status_url: script.statusUrl ?? 'https://queue.fal.run/x', response_url: script.responseUrl ?? 'https://queue.fal.run/x' });
      if (seen.method === 'POST') {
        const model = p.replace(/^\//, '');
        return json({
          request_id: 'req-1',
          status_url: script.statusUrl ?? `https://queue.fal.run/${model}/requests/req-1/status`,
          response_url: script.responseUrl ?? `https://queue.fal.run/${model}/requests/req-1`,
        });
      }
      if (p.endsWith('/status')) return json({ status: 'COMPLETED', metrics: { inference_time: 1.5 } });
      if (p.startsWith('/fal-ai/esrgan/requests/')) return json({ image: { url: result, width: 1, height: 1 } });
      return json({ video: { url: script.resultUrl ?? `${CDN}.mp4` } });
    }
    case 'fal.run': return json({ images: [{ url: result, width: 1, height: 1, content_type: 'image/png' }] });
    case 'api.fal.ai': return json({ prices: [], models: [], next_cursor: null });
    case 'rest.fal.ai':
      if (p === '/storage/files/delete') return json({});
      return json({ upload_url: script.uploadUrl ?? 'https://v3.fal.media/files/upload/signed-1', file_url: `https://v3b.fal.media/files/b/0a0a0a0a/${atProvider.length}.bin` });
    case 'api.openai.com':
      // GPT image models answer with base64 only ("`url`: Unsupported for GPT image models").
      if (p === '/v1/images/generations') return json({ data: [{ b64_json: PNG.toString('base64') }] });
      if (p === '/v1/models') return json({ data: [] });
      if (seen.method === 'POST' && p === '/v1/videos') return json({ id: 'video_1', status: 'queued', url: script.resultUrl, download_url: script.resultUrl });
      if (p.endsWith('/content')) return bytes(Buffer.from('FILM!'), 'video/mp4');
      return json({ id: 'video_1', status: 'completed', progress: 100, url: script.resultUrl, download_url: script.resultUrl });
    case 'openrouter.ai':
      if (p === '/api/v1/models') return json({ data: [] });
      // Chat completions with picture output (`message.images[].image_url.url`).
      return json({ choices: [{ message: { role: 'assistant', images: [{ image_url: { url: result } }] } }] });
    case 'generativelanguage.googleapis.com':
      if (p.endsWith(':generateContent')) return json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] });
      return json({ steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: Buffer.from('FILM!').toString('base64') }] }] });
    case 'api.hedra.com':
      if (p === '/v3/files') return json({ url: 'https://uploads.hedra.example/u/1?t=1' }, 201);
      if (seen.method === 'POST') return json({ job_id: 'job_1', status_url: script.statusUrl ?? 'https://api.hedra.com/v3/jobs/job_1/status' }, 202);
      if (p.endsWith('/status')) return json({ status: 'COMPLETED' });
      return json({ outputs: [{ status: 'COMPLETED', url: result, content_type: 'image/png' }] });
    case 'api.elevenlabs.io':
      if (p === '/v1/voices') return json({ voices: [{ voice_id: 'v1', name: 'Test' }] });
      return bytes(Buffer.alloc(64, 1), 'audio/mpeg');
    case 'models.example': return json({ data: [{ url: result }] });
    case 'v3.fal.media': case 'v3b.fal.media': case 'fal.media':
      if (seen.method === 'PUT') { res.writeHead(200); return res.end(); }
      return p.endsWith('.mp4') ? bytes(Buffer.from('FILM!'), 'video/mp4') : bytes(PNG, 'image/png');
    default: return json({ error: 'the provider fake has no such host' }, 500);
  }
});
const foreign = http.createServer(async (req, res) => {
  atForeign.push(record(req, await read(req)));
  // It answers like the thing asked for, so that a job that follows it would go on.
  const p = new URL(String(req.headers['x-test-url'])).pathname;
  if (p.endsWith('/status')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ status: 'COMPLETED' })); }
  if (p.endsWith('/result')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ video: { url: `${CDN}.mp4` } })); }
  const body = p.endsWith('.mp4') ? Buffer.from('FILM!') : PNG;
  res.writeHead(200, { 'Content-Type': p.endsWith('.mp4') ? 'video/mp4' : 'image/png', 'Content-Length': String(body.length) });
  res.end(body);
});
const providerPort = await listen(provider);
const foreignPort = await listen(foreign);

/** Hosts the provider listener stands for: the providers' own, fal's CDN and the custom endpoint. */
const OWN = new Set([
  ...(['fal', 'openai', 'openrouter', 'elevenlabs', 'google', 'hedra'] as const).flatMap((name) => providerKeyHosts(name)),
  'v3.fal.media', 'v3b.fal.media', 'fal.media', 'models.example',
]);
/** The router both transports use: by the request's address, to one of the two listeners. */
async function route(address: string, init: any = {}): Promise<Response> {
  const url = new URL(address);
  const own = url.protocol === 'https:' && !url.port && !url.username && !url.password && OWN.has(url.hostname);
  const headers: Record<string, string> = { ...(init.headers ?? {}), 'x-test-url': url.href };
  for (const name of Object.keys(headers)) if (/^(host|content-length)$/i.test(name)) delete headers[name];
  return realFetch(`http://127.0.0.1:${own ? providerPort : foreignPort}${url.pathname}${url.search}`, {
    method: init.method ?? 'GET', headers, body: init.body, signal: init.signal, redirect: 'manual',
  });
}
const undo = [
  replaceProviderTransportForTests(route),
  replacePinnedFetchForTests({ transport: (url, init) => route(url.href, init) }),
  replaceLookupForTests(async () => [{ address: '93.184.216.34' }]),
  replacePollWaitForTests(async () => {}),
];
after(async () => {
  for (const u of undo) u();
  globalThis.fetch = realFetch;
  await close(provider); await close(foreign);
  removeDir(root);
});
beforeEach(() => {
  atProvider.length = 0; atForeign.length = 0;
  for (const name of Object.keys(script) as (keyof typeof script)[]) script[name] = null;
});

// MARK: - What is asserted

/** No request anywhere but the providers' own hosts carries a key, in a header, the address or the body. */
function assertNoKeyLeft(where = atForeign) {
  for (const seen of where) {
    const text = `${seen.url}\n${JSON.stringify(seen.headers)}\n${seen.body}`;
    for (const key of ANY_KEY) assert.ok(!text.includes(key), `a key was sent to ${seen.host}: ${seen.method} ${seen.path}`);
    for (const name of ['authorization', 'xi-api-key', 'x-api-key', 'x-goog-api-key', 'proxy-authorization', 'cookie']) {
      assert.equal(seen.headers[name], undefined, `${seen.host} was sent a ${name} header`);
    }
  }
}
/** Every request that DID carry a key went to a host on that provider's list. */
function assertKeysOnlyAtOwnHosts() {
  for (const seen of atProvider) {
    const text = `${JSON.stringify(seen.headers)}\n${seen.body}`;
    for (const [name, key] of Object.entries(KEY)) {
      if (!text.includes(key)) continue;
      const allowed = name === 'custom' ? ['models.example'] : providerKeyHosts(name as any);
      assert.ok(allowed.includes(new URL(seen.url).hostname), `the ${name} key was sent to ${seen.host}`);
    }
  }
  assertNoKeyLeft();
}
async function refused(promise: Promise<unknown>): Promise<any> {
  const err: any = await promise.then(() => null, (e) => e);
  assert.ok(err, 'the job failed');
  assert.equal(err.code, 'provider_host_refused', `the typed error (got: ${err?.message})`);
  for (const key of ANY_KEY) assert.ok(!String(err.message).includes(key), 'no key in the message');
  assert.ok(!/\/x\b|status\?|token=/.test(String(err.message)), 'the message names a host at most, never a path or a query');
  return err;
}

/** Addresses that are not `host`, however much they look like it. */
function hostile(host: string): { name: string; address: string }[] {
  return [
    { name: 'another host', address: 'https://evil.example/x/status?token=1' },
    { name: 'a look-alike suffix', address: `https://${host}.evil.example/x/status` },
    { name: 'a look-alike prefix', address: `https://evil-${host}/x/status` },
    { name: 'the host as a user name', address: `https://${host}@evil.example/x/status` },
    { name: 'a user name and password on the real host', address: `https://user:pw@${host}/x/status` },
    { name: 'a number', address: 'https://93.184.216.34/x/status' },
    { name: 'another port', address: `https://${host}:8443/x/status` },
    { name: 'http', address: `http://${host}/x/status` },
    { name: 'a subdomain', address: `https://sub.${host}/x/status` },
    { name: 'a trailing dot', address: `https://${host}./x/status` },
  ];
}

const videoParams = { prompt: 'a test', model: 'fal-ai/kling-video/v2/master/image-to-video', width: 1280, height: 720, duration: 5 };
const imageParams = { prompt: 'a test', model: 'fal-ai/flux/dev', width: 1024, height: 1024, numImages: 1 };

// MARK: - The rule itself

test('the rule: a key becomes a header only for the provider\'s own hosts, exactly', () => {
  for (const name of ['fal', 'openai', 'openrouter', 'elevenlabs'] as const) {
    const list = providerKeyHosts(name);
    assert.ok(list.length >= 1 && Object.isFrozen(list), `${name}: a fixed list`);
    for (const host of list) {
      const headers = keyHeaders(name, KEY[name], `https://${host}/v1/anything?x=1`);
      assert.ok(Object.values(headers).some((value) => value.includes(KEY[name])), `${name}: ${host} gets the key`);
      for (const { name: what, address } of hostile(host)) {
        assert.throws(() => keyHeaders(name, KEY[name], address), (err: any) => err instanceof ProviderHostRefusedError && err.code === 'provider_host_refused' && !err.message.includes(KEY[name]), `${name}: ${what} (${address}) is refused`);
      }
    }
    // One provider's key is not for another provider's host.
    const other = name === 'fal' ? 'api.openai.com' : 'queue.fal.run';
    assert.throws(() => keyHeaders(name, KEY[name], `https://${other}/x`), ProviderHostRefusedError);
    for (const notAnAddress of ['', 'queue.fal.run/x', 'javascript:alert(1)', 'data:text/plain,x', 'file:///etc/hosts', undefined, null, 42]) {
      assert.throws(() => checkProviderAddress(name, notAnAddress as any), ProviderHostRefusedError);
    }
  }
  // fal's CDN is not a place for the key.
  for (const cdn of ['v3.fal.media', 'v3b.fal.media', 'fal.media']) assert.throws(() => keyHeaders('fal', KEY.fal, `https://${cdn}/files/x.png`), ProviderHostRefusedError);
});

test('a custom model\'s key goes to its own configured endpoint and nowhere else', () => {
  assert.deepEqual(Object.keys(customKeyHeaders(KEY.custom, `${CUSTOM_BASE}/images/generations`, CUSTOM_BASE)), ['Authorization']);
  for (const address of [
    'https://evil.example/v1/images/generations', 'https://models.example.evil.example/v1/images/generations',
    'https://models.example@evil.example/v1/images/generations',
    'https://models.example:8443/v1/images/generations', 'http://models.example/v1/images/generations',
    'https://models.example/other/images', 'https://models.example/v1evil/images', 'https://93.184.216.34/v1/images/generations',
  ]) {
    assert.throws(() => customKeyHeaders(KEY.custom, address, CUSTOM_BASE), (err: any) => err.code === 'provider_host_refused' && !err.message.includes(KEY.custom), address);
  }
});

// MARK: - Redirects: a request with a key follows none

const lipsync = (generationId: string) => runFalLipsync({
  model: 'fal-ai/latentsync', key: KEY.fal, access: 'restricted', workspaceId: 'ws', generationId,
  video: { bytes: new Uint8Array([1]), contentType: 'video/mp4' }, audio: { bytes: new Uint8Array([2]), contentType: 'audio/wav' },
}, { fetch: route, ledger: new MemoryFalUploadLedger(), wait: async () => {}, download: async () => ({}) });

/** Every kind of request that carries a key, by provider. `code`: the typed error it fails with. */
const keyed: { name: string; host: string; code?: string; requests?: number; run: () => Promise<unknown> }[] = [
  { name: 'fal video (submit, status, result)', host: 'queue.fal.run', run: () => new FalVideoProvider().generateVideo({ ...videoParams }, { apiKey: KEY.fal }) },
  { name: 'fal image', host: 'fal.run', run: () => new FalProvider().generateImage({ ...imageParams }, { apiKey: KEY.fal }) },
  { name: 'fal lip sync (storage, queue)', host: 'rest.fal.ai', requests: 2 /* the two uploads are started together */, run: () => lipsync('gen-r') },
  { name: 'fal upscale submit', host: 'queue.fal.run', run: () => submitFalUpscale(KEY.fal, { image_url: 'data:image/png;base64,AA==', scale: 2 }) },
  { name: 'fal upscale status', host: 'queue.fal.run', run: () => falUpscaleStatus(KEY.fal, 'up-1') },
  { name: 'fal upscale result', host: 'queue.fal.run', run: () => falUpscaleResult(KEY.fal, 'up-1') },
  { name: 'fal models and prices', host: 'api.fal.ai', run: () => providerFetch('fal', KEY.fal, 'https://api.fal.ai/v1/models?category=text-to-image') },
  { name: 'OpenAI image', host: 'api.openai.com', run: () => new OpenAIProvider().generateImage({ ...imageParams, model: 'gpt-image-2.6-flare' }, { apiKey: KEY.openai }) },
  { name: 'Google image', host: 'generativelanguage.googleapis.com', run: () => new GoogleImageProvider().generateImage({ ...imageParams, model: 'gemini-nano-banana-2.1' }, { apiKey: KEY.google }) },
  { name: 'Gemini Omni film', host: 'generativelanguage.googleapis.com', run: () => new GoogleVideoProvider().generateVideo({ ...videoParams, model: 'gemini-omni-1.2-flash' }, { apiKey: KEY.google }) },
  { name: 'a download with the key', host: 'api.openai.com', run: () => downloadToLocal('https://api.openai.com/v1/files/file_1/content', 'provider-hosts-redirect.mp4', { provider: 'openai', key: KEY.openai }) },
  { name: 'OpenRouter image', host: 'openrouter.ai', run: () => new OpenRouterProvider().generateImage({ ...imageParams, model: 'google/gemini-2.5-flash-image' }, { apiKey: KEY.openrouter }) },
  // ElevenLabs is reached only in local mode (lib/provider-offer.ts): its host rules are tested there.
  { name: 'ElevenLabs speech', host: 'api.elevenlabs.io', run: () => inLocalMode(() => elevenLabsSpeech(KEY.elevenlabs, 'v1', { text: 'hej' })) },
  { name: 'ElevenLabs voices', host: 'api.elevenlabs.io', run: () => inLocalMode(() => elevenLabsVoices(KEY.elevenlabs)) },
  { name: 'custom model', host: 'models.example', code: 'endpoint_not_allowed', run: () => new CustomProvider().generateImage({ ...imageParams, model: 'custom/test' }, { apiKey: KEY.custom, endpoint: { baseUrl: CUSTOM_BASE, modelId: 'test' } }) },
];

/** Runs `work` as the local helper does (FLIMMER_MODE=local), back to server mode after. */
async function inLocalMode<T>(work: () => Promise<T>): Promise<T> {
  process.env.FLIMMER_MODE = 'local';
  try { return await work(); } finally { delete process.env.FLIMMER_MODE; }
}

for (const k of keyed) {
  test(`${k.name}: a 301/302/307/308 to another host, a look-alike or http is not followed, and the job fails`, async () => {
    const targets = [
      'https://evil.example/x/status', `https://${k.host}.evil.example/x/status`, `https://${k.host}@evil.example/x/status`,
      `http://${k.host}/x/status`, 'http://evil.example/x/status',
      `https://${k.host}/x/elsewhere-on-its-own-host`,   // its own host as well: no keyed request follows a redirect
    ];
    for (const status of [301, 302, 307, 308]) {
      for (const to of targets) {
        atProvider.length = 0; atForeign.length = 0;
        script.redirect = { status, to };
        const err: any = await k.run().then(() => null, (e) => e);
        assert.ok(err, `${status} to ${to}: the job failed`);
        assert.equal(err.code, k.code ?? 'provider_host_refused', `${status} to ${to}: the typed error (got ${err?.message})`);
        for (const key of ANY_KEY) assert.ok(!String(err.message).includes(key));
        assert.equal(atForeign.length, 0, `${status} to ${to}: the second host received no request at all`);
        assert.equal(atProvider.length, k.requests ?? 1, `${status} to ${to}: nothing was requested after the redirect`);
        assert.ok(atProvider.every((s) => s.host === k.host));
      }
    }
  });
}

test('model discovery: a redirect from any of the three providers is not followed', async () => {
  script.redirect = { status: 307, to: 'https://evil.example/x/models' };
  await discoverModels({ openrouter: KEY.openrouter, openai: KEY.openai, fal: KEY.fal }).catch(() => {});
  assert.ok(atProvider.length >= 3, 'each provider was asked');
  assert.equal(atForeign.length, 0);
});

// MARK: - fal video (the finding)

test('fal video: status_url or response_url on another host ends the job; the key goes nowhere', async () => {
  const video = new FalVideoProvider();
  for (const field of ['statusUrl', 'responseUrl'] as const) {
    for (const { name, address } of hostile('queue.fal.run')) {
      atProvider.length = 0; atForeign.length = 0;
      script.statusUrl = null; script.responseUrl = null;
      script[field] = address;
      await refused(video.generateVideo({ ...videoParams }, { apiKey: KEY.fal }));
      assert.equal(atForeign.length, 0, `${field} as ${name}: no request left for it`);
      assert.deepEqual(atProvider.map((s) => `${s.method} ${s.host}`), ['POST queue.fal.run'], `${field} as ${name}: only the submit was made`);
    }
  }
});

test('fal video: the ordinary answer still works, and the result is downloaded without the key', async () => {
  const result = await new FalVideoProvider().generateVideo({ ...videoParams }, { apiKey: KEY.fal });
  assert.equal(result.videoUrl, `${CDN}.mp4`);
  assert.deepEqual(atProvider.map((s) => `${s.method} ${s.host}${s.path.endsWith('/status') ? ' status' : ''}`), ['POST queue.fal.run', 'GET queue.fal.run status', 'GET queue.fal.run']);
  for (const seen of atProvider) assert.equal(seen.headers.authorization, `Key ${KEY.fal}`);
  const stored = await downloadToLocal(result.videoUrl, 'provider-hosts-fal-video.mp4');
  assert.equal(stored.fileSize, 5);
  const download = atProvider.at(-1)!;
  assert.equal(download.host, 'v3b.fal.media');
  assertNoKeyLeft([download]);
  assert.equal(atForeign.length, 0);
});

test('fal video: a result on any other host is fetched without the key', async () => {
  for (const { name, address } of hostile('v3b.fal.media')) {
    if (/user name/.test(name)) continue;   // an address with credentials in it is refused by the download itself
    atForeign.length = 0;
    script.resultUrl = address.replace('/x/status', '/x/film.mp4');
    const result = await new FalVideoProvider().generateVideo({ ...videoParams }, { apiKey: KEY.fal });
    await downloadToLocal(result.videoUrl, 'provider-hosts-fal-video-elsewhere.mp4');
    assert.equal(atForeign.length, 1, `${name}: the result was fetched`);
    assertKeysOnlyAtOwnHosts();
  }
});

// MARK: - fal lip sync

test('fal lip sync: an answer that names another host ends the job with the typed error, and the uploads are still deleted', async () => {
  for (const field of ['statusUrl', 'responseUrl'] as const) {
    for (const { name, address } of hostile('queue.fal.run')) {
      atProvider.length = 0; atForeign.length = 0;
      script.statusUrl = null; script.responseUrl = null;
      script[field] = address;
      const err: any = await runFalLipsync({
        model: 'fal-ai/latentsync', key: KEY.fal, access: 'restricted', workspaceId: 'ws', generationId: 'gen-1',
        video: { bytes: new Uint8Array([1]), contentType: 'video/mp4' }, audio: { bytes: new Uint8Array([2]), contentType: 'audio/wav' },
      }, { fetch: route, ledger: new MemoryFalUploadLedger(), wait: async () => {}, download: async () => ({}) }).then(() => null, (e) => e);
      assert.ok(err instanceof LipsyncJobError, `${field} as ${name}`);
      assert.equal(err.code, 'provider_host_refused');
      assert.equal(atForeign.length, 0, `${field} as ${name}: nothing was sent there`);
      assert.equal(atProvider.filter((s) => s.host === 'queue.fal.run' && s.method === 'GET').length, 0, 'not one poll was made');
      assert.equal(atProvider.filter((s) => s.path === '/storage/files/delete').length, 2, 'both uploads were deleted');
      assert.deepEqual(err.cleanup.pending, []);
    }
  }
});

test('fal lip sync: the signed upload address is fal\'s answer too, and takes no key wherever it points', async () => {
  script.uploadUrl = 'https://evil.example/put/here';
  const job = await runFalLipsync({
    model: 'fal-ai/latentsync', key: KEY.fal, access: 'public', workspaceId: 'ws', generationId: 'gen-2',
    video: { bytes: new Uint8Array([1]), contentType: 'video/mp4' }, audio: { bytes: new Uint8Array([2]), contentType: 'audio/wav' },
  }, { fetch: route, ledger: new MemoryFalUploadLedger(), wait: async () => {}, download: async (address) => address });
  assert.equal(job.downloaded, `${CDN}.mp4`);
  assert.equal(atForeign.length, 2, 'the two files were PUT where fal said');
  assertKeysOnlyAtOwnHosts();
});

// MARK: - A download with a key (no provider uses one since Sora was removed, 2026-11-17; the rule stays)

test('a download with the key is refused for any address that is not the provider\'s own', async () => {
  for (const { name, address } of hostile('api.openai.com')) {
    atProvider.length = 0; atForeign.length = 0;
    await refused(downloadToLocal(address, 'provider-hosts-keyed-refused.mp4', { provider: 'openai', key: KEY.openai }));
    assert.equal(atForeign.length + atProvider.length, 0, `${name}: nothing was fetched`);
    assert.ok(!fs.existsSync(path.join(process.env.UPLOADS_DIR!, 'generated', 'provider-hosts-keyed-refused.mp4')));
  }
});

// MARK: - The image providers: the result's address is the answer's, and gets no key

const imageProviders: { name: string; key: string; host: string; run: () => Promise<{ images: { url: string }[] }> }[] = [
  { name: 'fal image', key: KEY.fal, host: 'fal.run', run: () => new FalProvider().generateImage({ ...imageParams }, { apiKey: KEY.fal }) },
  { name: 'OpenAI image', key: KEY.openai, host: 'api.openai.com', run: () => new OpenAIProvider().generateImage({ ...imageParams, model: 'gpt-image-2.6-flare' }, { apiKey: KEY.openai }) },
  { name: 'OpenRouter image', key: KEY.openrouter, host: 'openrouter.ai', run: () => new OpenRouterProvider().generateImage({ ...imageParams, model: 'google/gemini-2.5-flash-image' }, { apiKey: KEY.openrouter }) },
  { name: 'Google image', key: KEY.google, host: 'generativelanguage.googleapis.com', run: () => new GoogleImageProvider().generateImage({ ...imageParams, model: 'gemini-nano-banana-2.1' }, { apiKey: KEY.google }) },
  { name: 'custom model', key: KEY.custom, host: 'models.example', run: () => new CustomProvider().generateImage({ ...imageParams, model: 'custom/test' }, { apiKey: KEY.custom, endpoint: { baseUrl: CUSTOM_BASE, modelId: 'test' } }) },
];

for (const p of imageProviders) {
  test(`${p.name}: the ordinary answer works, and the key is sent to ${p.host} only`, async () => {
    const result = await p.run();
    assert.equal(result.images.length, 1);
    const withKey = atProvider.filter((s) => JSON.stringify(s.headers).includes(p.key));
    assert.ok(withKey.some((s) => s.host === p.host), 'the key went to the provider\'s own host (and, checked below, to no host that is not on its list)');
    if (!result.images[0].url.startsWith('data:')) await downloadToLocal(result.images[0].url, `provider-hosts-${p.host}.png`);
    assert.equal(atForeign.length, 0);
    assertKeysOnlyAtOwnHosts();
  });

  test(`${p.name}: a result on a host named in the answer is fetched without the key`, async () => {
    for (const { name, address } of hostile(p.host)) {
      atProvider.length = 0; atForeign.length = 0;
      script.resultUrl = address.replace('/x/status', '/x/picture.png');
      const outcome = await p.run().then(async (result) => {
        const url = result.images[0].url;
        return url.startsWith('data:') ? 'inline' : downloadToLocal(url, `provider-hosts-${p.host}-elsewhere.png`).then(() => 'stored');
      }, (err) => err).catch((err) => err);
      // Whatever became of the job (stored, or refused because the address has credentials in
      // it, or the custom endpoint's own rule): the foreign host was sent no key.
      assert.ok(outcome === 'stored' || outcome === 'inline' || outcome instanceof Error, name);
      assert.ok(atForeign.length <= 1, `${name}: at most the one keyless download`);
      assertKeysOnlyAtOwnHosts();
    }
  });
}

// MARK: - ElevenLabs, upscaling, discovery: every address is built here

test('ElevenLabs (local mode): speech and voices go to its own host; a voice id cannot move the request', async () => {
  process.env.FLIMMER_MODE = 'local';
  try {
  for (const voiceId of ['v1', '../../../x', '@evil.example/x', 'evil.example/x?y', 'https://evil.example/x', '\\\\evil.example\\x', 'x#y']) {
    const res = await elevenLabsSpeech(KEY.elevenlabs, voiceId, { text: 'hej' });
    assert.equal(res.status, 200);
    const last = atProvider.at(-1)!;
    assert.equal(last.host, 'api.elevenlabs.io');
    assert.equal(last.headers['xi-api-key'], KEY.elevenlabs);
    assert.ok(last.path.startsWith('/v1/text-to-speech/') && last.path.split('/').length === 4, `one path segment: ${last.path}`);
  }
  assert.equal((await elevenLabsVoices(KEY.elevenlabs)).status, 200);
  } finally { delete process.env.FLIMMER_MODE; }
  assert.equal(atForeign.length, 0);
  assertKeysOnlyAtOwnHosts();
});

test('upscaling: the status and result addresses are built on fal\'s queue, not taken from the answer; the picture is fetched without the key', async () => {
  script.statusUrl = 'https://evil.example/x/status'; script.responseUrl = 'https://evil.example/x/result';
  const submitted = await (await submitFalUpscale(KEY.fal, { image_url: 'data:image/png;base64,AA==', scale: 2 })).json() as { request_id: string };
  for (const requestId of [submitted.request_id, '../../../x', '@evil.example/x', 'https://evil.example/x']) {
    assert.equal((await falUpscaleStatus(KEY.fal, requestId)).status, 200);
    assert.equal((await falUpscaleResult(KEY.fal, requestId)).status, 200);
    for (const seen of atProvider.slice(-2)) {
      assert.equal(seen.host, 'queue.fal.run');
      assert.ok(seen.path.startsWith('/fal-ai/esrgan/requests/'), seen.path);
    }
  }
  assert.equal(atForeign.length, 0);
  // The result's picture, wherever the answer says it is: no key.
  script.resultUrl = 'https://evil.example/x/picture.png';
  const result = await (await falUpscaleResult(KEY.fal, 'up-1')).json() as { image: { url: string } };
  const saved = await downloadImageTo(result.image.url, root, 'upscale', 'test');
  assert.ok(saved);
  assert.equal(atForeign.length, 1);
  assertKeysOnlyAtOwnHosts();
});

test('model discovery: each key goes to its own provider\'s host', async () => {
  await discoverModels({ openrouter: KEY.openrouter, openai: KEY.openai, fal: KEY.fal });
  const byHost = new Map<string, string[]>();
  for (const seen of atProvider) byHost.set(seen.host, [...(byHost.get(seen.host) ?? []), seen.headers.authorization ?? '']);
  assert.ok(byHost.get('openrouter.ai')?.every((a) => a === `Bearer ${KEY.openrouter}`));
  assert.ok(byHost.get('api.openai.com')?.every((a) => a === `Bearer ${KEY.openai}`));
  assert.ok(byHost.get('api.fal.ai')?.every((a) => a === `Key ${KEY.fal}`));
  assert.equal(atForeign.length, 0);
  assertKeysOnlyAtOwnHosts();
});
