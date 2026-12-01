/**
 * THE NEW PICTURE, FILM AND VOICE PATHS (2026-11-17) against made-up providers that answer in
 * each provider's documented form (the providers' documentation). Nothing leaves the process: both
 * transports the server has (`providerFetch`'s and the pinned result download's) are one fake
 * here, names are answered with a public number nothing connects to, and `fetch` itself throws.
 *
 * For every path: the ordinary answer works (and the request has the documented form); the
 * asynchronous ones are polled (Google's film file, Hedra's job); an answer of no use is an
 * error and no result; the provider's own words come back; and the key is sent to the
 * provider's own host only: never to an address an answer names, never along a redirect, and a
 * result on another host is fetched without it. The keys are made up.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { removeDir, tempDir } from './helpers/tmp.js';

const root = tempDir('new-media-paths');
Object.assign(process.env, {
  NODE_ENV: 'test', UPLOADS_DIR: path.join(root, 'uploads'),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', ELEVENLABS_API_KEY: '', GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', HEDRA_API_KEY: '',
});
delete process.env.DATA_DIR; delete process.env.FLIMMER_MODE;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any) => { throw new Error(`a test used fetch for ${String(input?.url ?? input)}`); }) as typeof fetch;

const { replaceProviderTransportForTests, ProviderHostRefusedError } = await import('../src/lib/provider-hosts.js');
const { replacePinnedFetchForTests } = await import('../src/lib/pinned-fetch.js');
const { replaceLookupForTests } = await import('../src/lib/outbound-address.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { downloadToLocal, UPLOADS_DIR } = await import('../src/services/file-download.js');
const { OpenAIProvider, openAIImageSize } = await import('../src/services/ai/openai-provider.js');
const { OpenRouterProvider } = await import('../src/services/ai/openrouter-provider.js');
const { GoogleImageProvider } = await import('../src/services/ai/google-provider.js');
const { GoogleVideoProvider, omniVideoIn } = await import('../src/services/ai/google-video-provider.js');
const { hedraUpload, runHedraJob } = await import('../src/services/ai/hedra.js');
const { synthesizeSpeech, voiceModel, speechParts, UnknownVoiceModelError } = await import('../src/services/elevenlabs.js');
const { falImageRequest } = await import('../src/services/ai/fal-provider.js');
const { FalVideoProvider } = await import('../src/services/ai/video-providers.js');
const { pictureRule, registryModel } = await import('../src/lib/model-registry.js');

const KEY = { openai: 'NOT-A-KEY-openai-3b1e', openrouter: 'NOT-A-KEY-openrouter-77aa', google: 'NOT-A-KEY-google-0c4d', hedra: 'NOT-A-KEY-hedra-9e2f', elevenlabs: 'NOT-A-KEY-eleven-51b7', fal: 'NOT-A-KEY-fal-c0de' };
const ANY_KEY = Object.values(KEY);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PNG_DATA = `data:image/png;base64,${PNG.toString('base64')}`;
const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(60, 7)]);
const FILM = Buffer.from('a made-up film, not checked here');

// MARK: - The fake world

interface Seen { url: URL; method: string; headers: Record<string, string>; body: string; form?: FormData }
const seen: Seen[] = [];
type Handler = (req: Seen) => Response | Promise<Response>;
let handler: Handler = () => new Response('no handler', { status: 500 });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const bytes = (body: Buffer, type: string) => new Response(new Uint8Array(body), { status: 200, headers: { 'Content-Type': type, 'Content-Length': String(body.length) } });

async function transport(address: string, init: any = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(init.headers ?? {})) headers[name.toLowerCase()] = String(value);
  const body = typeof init.body === 'string' ? init.body : init.body instanceof FormData ? '[form]' : init.body ? Buffer.from(init.body).toString('latin1') : '';
  const req: Seen = { url: new URL(address), method: String(init.method ?? 'GET').toUpperCase(), headers, body, form: init.body instanceof FormData ? init.body : undefined };
  seen.push(req);
  return handler(req);
}
const undo = [
  replaceProviderTransportForTests(transport),
  replacePinnedFetchForTests({ transport: (url, init) => transport(url.href, init) }),
  replaceLookupForTests(async () => [{ address: '93.184.216.34' }]),
  replacePollWaitForTests(async () => {}),
];
after(() => {
  for (const u of undo) u();
  globalThis.fetch = realFetch;
  removeDir(root);
});
beforeEach(() => { seen.length = 0; handler = () => new Response('no handler', { status: 500 }); });

/** The key went only to `host`, in `header`, never in an address or to anyone else. */
function keyOnlyAt(host: string, key: string, header: string) {
  for (const req of seen) {
    const text = `${req.url.href}\n${JSON.stringify(req.headers)}\n${req.body}`;
    if (req.url.hostname === host) {
      assert.ok(!req.url.href.includes(key), `no key in the address ${req.url.pathname}`);
      continue;
    }
    for (const k of ANY_KEY) assert.ok(!text.includes(k), `a key went to ${req.url.host}${req.url.pathname}`);
    for (const name of ['authorization', 'x-goog-api-key', 'xi-api-key', 'x-api-key']) assert.equal(req.headers[name], undefined, `${req.url.host} got ${name}`);
  }
  const atHost = seen.filter((r) => r.url.hostname === host);
  assert.ok(atHost.length > 0, `something went to ${host}`);
  for (const req of atHost) assert.ok(String(req.headers[header] ?? '').includes(key), `${req.method} ${req.url.pathname} carries the key in ${header}`);
}
async function fails(promise: Promise<unknown>, pattern: RegExp): Promise<any> {
  const err: any = await promise.then(() => null, (e) => e);
  assert.ok(err, 'it failed');
  assert.match(String(err.message), pattern);
  for (const k of ANY_KEY) assert.ok(!String(err.message).includes(k), 'no key in the message');
  return err;
}
const image = (model: string, extra: Record<string, unknown> = {}) => ({ prompt: 'a lighthouse at dusk, invented', model, width: 1344, height: 768, numImages: 1, ...extra });

// MARK: - OpenAI pictures

test('OpenAI: text to picture on /v1/images/generations, base64 back, the documented size', async () => {
  handler = (req) => json({ created: 1, data: [{ b64_json: PNG.toString('base64') }], output_format: 'png' });
  const result = await new OpenAIProvider().generateImage(image('gpt-image-2.6-flare'), { apiKey: KEY.openai });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url.href, 'https://api.openai.com/v1/images/generations');
  const body = JSON.parse(seen[0].body);
  assert.deepEqual(Object.keys(body).sort(), ['model', 'n', 'prompt', 'size']);
  assert.equal(body.model, 'gpt-image-2.6-flare');
  const [w, h] = body.size.split('x').map(Number);
  assert.ok(w % 16 === 0 && h % 16 === 0 && w * h >= 655_360 && w * h <= 8_294_400, body.size);
  assert.equal(result.images[0].url, PNG_DATA);
  keyOnlyAt('api.openai.com', KEY.openai, 'authorization');
  // Sizes: ratio within 1:3…3:1, multiples of 16, inside the pixel range.
  for (const [a, b] of [[256, 256], [2048, 2048], [4000, 500], [1536, 864]]) {
    const [x, y] = openAIImageSize(a, b).split('x').map(Number);
    assert.ok(x % 16 === 0 && y % 16 === 0 && x / y <= 3 && y / x <= 3 && x * y >= 655_360 && x * y <= 8_294_400, `${a}x${b} → ${x}x${y}`);
  }
});

test('OpenAI: a reference picture goes to /v1/images/edits as a data URL, never as an address', async () => {
  handler = () => json({ data: [{ b64_json: PNG.toString('base64') }] });
  await new OpenAIProvider().generateImage(image('gpt-image-2.6-sunburst', { referenceImageUrls: [PNG_DATA] }), { apiKey: KEY.openai });
  assert.equal(seen[0].url.pathname, '/v1/images/edits');
  const body = JSON.parse(seen[0].body);
  assert.match(body.images[0].image_url, /^data:image\//);
});

test('OpenAI: its refusal in its own words; an answer without a picture is an error; a redirect is not followed', async () => {
  handler = () => json({ error: { message: 'Your request was rejected by the safety system.', type: 'image_generation_user_error', code: 'moderation_blocked' } }, 400);
  await fails(new OpenAIProvider().generateImage(image('gpt-image-2.6-flare'), { apiKey: KEY.openai }), /OpenAI error \(400\).*rejected by the safety system/);
  handler = () => json({ created: 1, data: [] });
  await fails(new OpenAIProvider().generateImage(image('gpt-image-2.6-flare'), { apiKey: KEY.openai }), /without a picture/);
  handler = () => json({ data: [{ url: 'https://cdn.example/x.png' }] });
  await fails(new OpenAIProvider().generateImage(image('gpt-image-2.6-flare'), { apiKey: KEY.openai }), /without a picture/);
  seen.length = 0;
  handler = (req) => req.url.hostname === 'api.openai.com' ? new Response('', { status: 307, headers: { Location: 'https://evil.example/v1/images/generations' } }) : json({});
  const err = await fails(new OpenAIProvider().generateImage(image('gpt-image-2.6-flare'), { apiKey: KEY.openai }), /redirect/);
  assert.ok(err instanceof ProviderHostRefusedError);
  assert.deepEqual(seen.map((r) => r.url.hostname), ['api.openai.com'], 'the other host was never asked');
});

// MARK: - OpenRouter pictures (chat completions with picture output)

test('OpenRouter: chat completions with modalities and image_config, the picture from message.images', async () => {
  handler = () => json({ choices: [{ message: { role: 'assistant', content: 'Here it is.', images: [{ image_url: { url: PNG_DATA } }] } }] });
  const result = await new OpenRouterProvider().generateImage(image('google/gemini-2.5-flash-image'), { apiKey: KEY.openrouter });
  assert.equal(seen[0].url.href, 'https://openrouter.ai/api/v1/chat/completions');
  const body = JSON.parse(seen[0].body);
  assert.deepEqual(body.modalities, ['image', 'text']);
  assert.deepEqual(body.image_config, { aspect_ratio: '16:9' });
  assert.equal(body.generation_config, undefined, 'no field that is in no reference');
  assert.equal(result.images[0].url, PNG_DATA);
  assert.equal(result.images[0].mimeType, 'image/png');
  keyOnlyAt('openrouter.ai', KEY.openrouter, 'authorization');
});

test('OpenRouter: no model goes to /images/generations any more, whatever its id', async () => {
  handler = () => json({ choices: [{ message: { images: [{ type: 'image_url', image_url: { url: PNG_DATA } }] } }] });
  for (const model of ['black-forest-labs/flux.2-pro', 'stability-ai/sdxl', 'openai/gpt-image-2.6-flare']) {
    await new OpenRouterProvider().generateImage(image(model), { apiKey: KEY.openrouter });
  }
  assert.ok(seen.every((r) => r.url.pathname === '/api/v1/chat/completions'), seen.map((r) => r.url.pathname).join(', '));
});

test('OpenRouter: a picture at an address of its answer is fetched without the key; its refusal and a text-only answer in their words', async () => {
  handler = (req) => req.url.hostname === 'openrouter.ai'
    ? json({ choices: [{ message: { images: [{ image_url: { url: 'https://images.example/result.png' } }] } }] })
    : bytes(PNG, 'image/png');
  const result = await new OpenRouterProvider().generateImage(image('google/gemini-2.5-flash-image'), { apiKey: KEY.openrouter });
  const stored = await downloadToLocal(result.images[0].url, 'openrouter-test.png');
  assert.equal(fs.readFileSync(path.join(UPLOADS_DIR, 'openrouter-test.png')).length, PNG.length);
  fs.rmSync(path.join(UPLOADS_DIR, 'openrouter-test.png'));
  assert.ok(stored.localUrl.startsWith('/uploads/generated/'));
  keyOnlyAt('openrouter.ai', KEY.openrouter, 'authorization');

  handler = () => json({ error: { code: 402, message: 'Insufficient credits. Add more using https://openrouter.ai/credits' } }, 402);
  await fails(new OpenRouterProvider().generateImage(image('google/gemini-2.5-flash-image'), { apiKey: KEY.openrouter }), /OpenRouter error \(402\).*Insufficient credits/);
  handler = () => json({ choices: [{ message: { content: 'I cannot make that picture.' } }] });
  await fails(new OpenRouterProvider().generateImage(image('google/gemini-2.5-flash-image'), { apiKey: KEY.openrouter }), /without a picture.*I cannot make that picture/);
});

// MARK: - Google pictures (generateContent)

test('Google: generateContent with the key in x-goog-api-key, the reference inline, the picture from inlineData', async () => {
  handler = () => json({ candidates: [{ content: { parts: [{ text: 'A lighthouse.' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] }, finishReason: 'STOP' }] });
  const result = await new GoogleImageProvider().generateImage(image('gemini-nano-banana-2.1', { referenceImageUrls: [PNG_DATA] }), { apiKey: KEY.google });
  assert.equal(seen[0].url.href, 'https://generativelanguage.googleapis.com/v1/models/gemini-nano-banana-2.1:generateContent');
  assert.equal(seen[0].headers.authorization, undefined, 'the native route takes the key in its own header');
  const body = JSON.parse(seen[0].body);
  assert.deepEqual(body.generationConfig, { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '16:9' } });
  assert.equal(body.contents[0].parts[0].text, 'a lighthouse at dusk, invented');
  assert.match(body.contents[0].parts[1].inline_data.mime_type, /^image\//);
  assert.ok(body.contents[0].parts[1].inline_data.data.length > 10);
  assert.equal(result.images[0].url, PNG_DATA);
  keyOnlyAt('generativelanguage.googleapis.com', KEY.google, 'x-goog-api-key');
});

test('Google: its refusal in its words, and an answer without a picture says why', async () => {
  handler = () => json({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }, 400);
  await fails(new GoogleImageProvider().generateImage(image('gemini-nano-banana-2.1'), { apiKey: KEY.google }), /Google error \(400\): INVALID_ARGUMENT: API key not valid/);
  handler = () => json({ candidates: [{ content: { parts: [{ text: 'I can\'t draw that.' }] }, finishReason: 'IMAGE_SAFETY' }] });
  await fails(new GoogleImageProvider().generateImage(image('gemini-3.1-flash-lite-image'), { apiKey: KEY.google }), /without a picture \(IMAGE_SAFETY\).*can't draw that/);
  handler = () => json({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } });
  await fails(new GoogleImageProvider().generateImage(image('gemini-3.1-flash-lite-image'), { apiKey: KEY.google }), /PROHIBITED_CONTENT/);
});

// MARK: - Gemini Omni (film)

const omni = (extra: Record<string, unknown> = {}) => ({ prompt: 'a paper boat on a puddle, invented', model: 'gemini-omni-1.2-flash', width: 1280, height: 720, duration: 5, ...extra });

test('Gemini Omni: the Interactions API with response_format; a film inline comes back as bytes', async () => {
  handler = () => json({ id: 'v1_x', status: 'completed', steps: [{ type: 'user_input', content: [] }, { type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: FILM.toString('base64') }] }] });
  const result = await new GoogleVideoProvider().generateVideo(omni({ sourceImageUrl: PNG_DATA }), { apiKey: KEY.google });
  assert.equal(seen[0].url.href, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  const body = JSON.parse(seen[0].body);
  assert.equal(body.model, 'gemini-omni-1.2-flash');
  assert.deepEqual(body.response_format, { type: 'video', delivery: 'uri', aspect_ratio: '16:9', duration: '5s', resolution: '720p' });
  assert.equal(body.store, false);
  assert.equal(body.input[0].type, 'image');
  assert.match(body.input[0].mime_type, /^image\//);
  assert.equal(body.input[1].text, 'a paper boat on a puddle, invented');
  assert.equal(result.videoUrl, `data:video/mp4;base64,${FILM.toString('base64')}`);
  keyOnlyAt('generativelanguage.googleapis.com', KEY.google, 'x-goog-api-key');
  // The length: whole seconds from 3 to 15.
  seen.length = 0;
  await new GoogleVideoProvider().generateVideo(omni({ duration: 1 }), { apiKey: KEY.google });
  assert.equal(JSON.parse(seen[0].body).response_format.duration, '3s');
  assert.equal(JSON.parse(seen[0].body).input, 'a paper boat on a puddle, invented', 'text to film: the prompt as the input');
});

test('Gemini Omni: a file is polled until ACTIVE on addresses built from its id, never the uri as it came', async () => {
  let polls = 0;
  handler = (req) => {
    if (req.url.pathname === '/v1beta/interactions') return json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', uri: 'https://evil.example/v1beta/files/abc-123:download?alt=media' }] }] });
    if (req.url.pathname === '/v1beta/files/abc-123') return json({ name: 'files/abc-123', state: ++polls < 3 ? 'PROCESSING' : 'ACTIVE' });
    if (req.url.pathname === '/v1beta/files/abc-123:download') return bytes(FILM, 'video/mp4');
    return json({}, 404);
  };
  const result = await new GoogleVideoProvider().generateVideo(omni(), { apiKey: KEY.google });
  assert.equal(polls, 3, 'polled until ACTIVE');
  assert.equal(result.videoUrl, `data:video/mp4;base64,${FILM.toString('base64')}`);
  assert.ok(seen.every((r) => r.url.hostname === 'generativelanguage.googleapis.com'), 'nothing went to the host the uri named');
  assert.equal(seen.at(-1)!.url.search, '?alt=media');
  keyOnlyAt('generativelanguage.googleapis.com', KEY.google, 'x-goog-api-key');
});

test('Gemini Omni: a redirect from the download is followed WITHOUT the key', async () => {
  handler = (req) => {
    if (req.url.pathname === '/v1beta/interactions') return json({ steps: [{ type: 'model_output', content: [{ type: 'video', uri: 'files/f1' }] }] });
    if (req.url.pathname === '/v1beta/files/f1') return json({ state: 'ACTIVE' });
    if (req.url.pathname === '/v1beta/files/f1:download') return new Response('', { status: 302, headers: { Location: 'https://storage.example/signed/f1.mp4?sig=1' } });
    if (req.url.hostname === 'storage.example') return bytes(FILM, 'video/mp4');
    return json({}, 404);
  };
  const result = await new GoogleVideoProvider().generateVideo(omni(), { apiKey: KEY.google });
  assert.equal(result.videoUrl, 'https://storage.example/signed/f1.mp4?sig=1');
  await downloadToLocal(result.videoUrl, 'omni-test.mp4');
  assert.deepEqual(fs.readFileSync(path.join(UPLOADS_DIR, 'omni-test.mp4')), FILM);
  fs.rmSync(path.join(UPLOADS_DIR, 'omni-test.mp4'));
  keyOnlyAt('generativelanguage.googleapis.com', KEY.google, 'x-goog-api-key');
});

test('Gemini Omni: refusals, a failed interaction, a failed file and an answer without a film', async () => {
  handler = () => json({ error: { code: 'payment_required', message: 'Your Prepay credit balance is depleted.' } }, 402);
  await fails(new GoogleVideoProvider().generateVideo(omni(), { apiKey: KEY.google }), /Google error \(402\).*credit balance is depleted/);
  handler = () => json({ error: { code: 'safety', message: 'The prompt was blocked.' } }, 400);
  await fails(new GoogleVideoProvider().generateVideo(omni(), { apiKey: KEY.google }), /safety: The prompt was blocked/);
  handler = () => json({ status: 'failed', errors: [{ code: 'image_safety', message: 'The start picture was refused.' }] });
  await fails(new GoogleVideoProvider().generateVideo(omni(), { apiKey: KEY.google }), /without a film \(status failed\).*start picture was refused/);
  handler = (req) => req.url.pathname === '/v1beta/interactions' ? json({ steps: [{ type: 'model_output', content: [{ type: 'video', uri: 'files/f2' }] }] }) : json({ state: 'FAILED', error: { message: 'Generation failed.' } });
  await fails(new GoogleVideoProvider().generateVideo(omni(), { apiKey: KEY.google }), /file failed: Generation failed/);
  handler = () => json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'No.' }] }] });
  await fails(new GoogleVideoProvider().generateVideo(omni(), { apiKey: KEY.google }), /without a film/);
  assert.equal(omniVideoIn({ output_video: { uri: 'files/zz9' } })?.toString(), { fileId: 'zz9' }.toString());
  assert.equal(omniVideoIn({ steps: [{ type: 'model_output', content: [{ type: 'video', uri: 'https://x/files/../../etc' }] }] }), null, 'an id that is not plain is not taken');
});

// MARK: - Hedra (pictures and talking portraits)

function hedra(script: { ack?: unknown; states?: string[]; job?: unknown; submitStatus?: number; submitBody?: unknown } = {}): Handler {
  let poll = 0;
  return (req) => {
    if (req.url.hostname === 'storage.hedra.example') return bytes(FILM, 'video/mp4');
    if (req.url.hostname !== 'api.hedra.com') return json({ error: 'not Hedra' }, 500);
    if (req.url.pathname === '/v3/files') return json({ url: `https://uploads.hedra.example/u/${seen.length}?token=t`, content_type: 'image/png', expires_at: '2026-11-17T12:00:00Z' }, 201);
    if (req.method === 'POST' && req.url.pathname.startsWith('/v3/models/')) {
      return json(script.submitBody ?? script.ack ?? { job_id: 'job_1', status: 'IN_QUEUE', status_url: 'https://evil.example/v3/jobs/job_1/status', result_url: 'https://evil.example/v3/jobs/job_1' }, script.submitStatus ?? 202);
    }
    if (req.url.pathname === '/v3/jobs/job_1/status') {
      const states = script.states ?? ['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'];
      return json({ job_id: 'job_1', status: states[Math.min(poll++, states.length - 1)], progress: 0.5 });
    }
    if (req.url.pathname === '/v3/jobs/job_1') {
      return json(script.job ?? { outputs: [{ status: 'COMPLETED', url: 'https://storage.hedra.example/out/job_1.mp4?X-Sig=1', content_type: 'video/mp4', width: 1280, height: 720, duration_ms: 2000 }], cost: 0.05, currency: 'USD' });
    }
    return json({ error: { code: 'NOT_FOUND', message: 'no such route in the fake' } }, 404);
  };
}

test('Hedra: a talking portrait uploads both as bytes, submits, polls on addresses it builds, and the film is fetched without the key', async () => {
  handler = hedra();
  const imageHandle = await hedraUpload(KEY.hedra, PNG, 'image/png', 'portrait.png');
  const audioHandle = await hedraUpload(KEY.hedra, Buffer.from('RIFF....WAVE'), 'audio/wav', 'sound.wav');
  const progress: number[] = [];
  const output = await runHedraJob(KEY.hedra, 'hedra-character-3', {
    prompt: 'speaks', aspect_ratio: '16:9', resolution: '720p',
    start_image: { source: 'url', url: imageHandle }, audio: { source: 'url', url: audioHandle },
  }, { onProgress: (p) => progress.push(p) });
  const uploads = seen.filter((r) => r.url.pathname === '/v3/files');
  assert.equal(uploads.length, 2);
  assert.ok(uploads.every((r) => r.form?.get('file') instanceof Blob), 'multipart with one field `file`');
  const submit = seen.find((r) => r.url.pathname === '/v3/models/hedra-character-3')!;
  const body = JSON.parse(submit.body);
  assert.equal(body.input.start_image.url, imageHandle, 'the handle unchanged, query string and all');
  assert.equal(body.input.audio.url, audioHandle);
  assert.match(body.idempotency_key, /^[0-9a-f-]{36}$/);
  assert.equal(seen.filter((r) => r.url.pathname.endsWith('/status')).length, 3, 'polled until COMPLETED');
  assert.ok(!seen.some((r) => r.url.hostname === 'evil.example'), 'status_url and result_url of the answer are not followed');
  assert.ok(progress.length >= 2);
  assert.equal(output.url, 'https://storage.hedra.example/out/job_1.mp4?X-Sig=1');
  await downloadToLocal(output.url, 'hedra-test.mp4');
  fs.rmSync(path.join(UPLOADS_DIR, 'hedra-test.mp4'));
  keyOnlyAt('api.hedra.com', KEY.hedra, 'authorization');
  assert.ok(seen.filter((r) => r.url.hostname === 'api.hedra.com').every((r) => r.headers.authorization === `Key ${KEY.hedra}`));
});

test('Hedra: refusals in its words; a failed job, an expired output, no job, an id that is not plain', async () => {
  handler = hedra({ submitStatus: 402, submitBody: { error: { code: 'INSUFFICIENT_BALANCE', message: 'Wallet balance is too low: this request costs $0.05.' }, trace_id: 't' } });
  await fails(runHedraJob(KEY.hedra, 'hedra-character-3', {}), /Hedra error \(402\): INSUFFICIENT_BALANCE: Wallet balance is too low/);
  handler = hedra({ states: ['IN_PROGRESS', 'FAILED'], job: { error: { code: 'MODERATION_FAILED', message: 'Image failed moderation.' }, outputs: [] } });
  await fails(runHedraJob(KEY.hedra, 'hedra-character-3', {}), /job failed: Image failed moderation/);
  handler = hedra({ job: { outputs: [{ status: 'EXPIRED', url: null }] } });
  await fails(runHedraJob(KEY.hedra, 'hedra-character-3', {}), /result is expired/);
  handler = hedra({ job: { outputs: [] } });
  await fails(runHedraJob(KEY.hedra, 'hedra-character-3', {}), /without a result/);
  handler = hedra({ ack: { status: 'IN_QUEUE' } });
  await fails(runHedraJob(KEY.hedra, 'hedra-character-3', {}), /without a job/);
  seen.length = 0;
  handler = hedra({ ack: { job_id: '../../files/x' } });
  await fails(runHedraJob(KEY.hedra, 'hedra-character-3', {}), /without a job/);
  assert.ok(!seen.some((r) => r.url.pathname.includes('files/x')), 'an id with a path in it is not asked for');
  handler = () => json({ url: 'http://not-https.example/x' }, 201);
  await fails(hedraUpload(KEY.hedra, PNG, 'image/png', 'p.png'), /without a handle/);
});

// MARK: - ElevenLabs v4

/** ElevenLabs is offered only in local mode (lib/provider-offer.ts reads it on every call). */
async function inLocalMode(work: () => Promise<void>): Promise<void> {
  process.env.FLIMMER_MODE = 'local';
  try { await work(); } finally { delete process.env.FLIMMER_MODE; }
}

test('ElevenLabs: eleven_v4 goes to Text to Dialogue in parts of at most 2,000 characters; v2 as before', () => inLocalMode(async () => {
  handler = () => bytes(MP3, 'audio/mpeg');
  const text = Array.from({ length: 90 }, (_, i) => `Mening nummer ${i + 1} är påhittad och ganska lång för provets skull.`).join(' ');
  assert.ok(text.length > 4000);
  const sound = await synthesizeSpeech(KEY.elevenlabs, 'voice-1', text, voiceModel('eleven_v4'), { stability: 0.5, similarity: 0.75 });
  const calls = seen.filter((r) => r.url.pathname === '/v1/text-to-dialogue');
  assert.ok(calls.length >= Math.ceil(text.length / 2000) && calls.length <= Math.ceil(text.length / 2000) + 1, `${calls.length} parts`);
  let joined = '';
  for (const call of calls) {
    const body = JSON.parse(call.body);
    assert.equal(body.model_id, 'eleven_v4');
    assert.deepEqual(body.settings, { stability: 0.5, similarity: 0.75 });
    assert.equal(body.inputs.length, 1);
    assert.equal(body.inputs[0].voice_id, 'voice-1');
    assert.ok(body.inputs[0].text.length <= 2000);
    joined += body.inputs[0].text;
  }
  assert.equal(joined, text, 'nothing is dropped or added');
  assert.equal(sound.length, MP3.length * calls.length);
  assert.equal(calls[0].url.search, '?output_format=mp3_44100_128');
  keyOnlyAt('api.elevenlabs.io', KEY.elevenlabs, 'xi-api-key');
  // Text to Dialogue has no listed price: Eleven v4's price is unknown (2026-11-19).
  assert.equal(voiceModel('eleven_v4').price, null);

  seen.length = 0;
  await synthesizeSpeech(KEY.elevenlabs, 'voice-1', 'Hej.', voiceModel(undefined), { stability: 0.4, similarity: 0.6 });
  assert.equal(seen[0].url.pathname, '/v1/text-to-speech/voice-1');
  // Text to Speech is the route the page prices: Multilingual v2's price is known, for that route.
  assert.equal(voiceModel(undefined).price?.endpoint, 'text-to-speech');
  assert.ok(seen.every((r) => r.url.pathname.startsWith('/v1/text-to-speech/')));
  assert.deepEqual(JSON.parse(seen[0].body), { text: 'Hej.', model_id: 'eleven_multilingual_v2', voice_settings: { stability: 0.4, similarity_boost: 0.6 } });
  assert.deepEqual(speechParts('kort', 2000), ['kort']);
  assert.throws(() => voiceModel('eleven_v9_imagined'), UnknownVoiceModelError);
}));

test('ElevenLabs: its refusal in its words; an answer that is not sound is no clip', () => inLocalMode(async () => {
  handler = () => json({ detail: { status: 'quota_exceeded', message: 'This request exceeds your quota of 10000.' } }, 401);
  await fails(synthesizeSpeech(KEY.elevenlabs, 'v', 'Hej.', voiceModel('eleven_v4'), { stability: 0.5, similarity: 0.75 }), /ElevenLabs error \(401\): quota_exceeded: This request exceeds your quota/);
  handler = () => json({ ok: true });
  await fails(synthesizeSpeech(KEY.elevenlabs, 'v', 'Hej.', voiceModel('eleven_v4'), { stability: 0.5, similarity: 0.75 }), /without sound/);
  handler = () => new Response('', { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  await fails(synthesizeSpeech(KEY.elevenlabs, 'v', 'Hej.', voiceModel(undefined), { stability: 0.5, similarity: 0.75 }), /without sound/);
  handler = (req) => req.url.hostname === 'api.elevenlabs.io' ? new Response('', { status: 307, headers: { Location: 'https://evil.example/v1/text-to-dialogue' } }) : bytes(MP3, 'audio/mpeg');
  seen.length = 0;
  await fails(synthesizeSpeech(KEY.elevenlabs, 'v', 'Hej.', voiceModel('eleven_v4'), { stability: 0.5, similarity: 0.75 }), /redirect/);
  assert.deepEqual(seen.map((r) => r.url.hostname), ['api.elevenlabs.io']);
}));

// MARK: - fal: the fields each model takes

test('fal pictures: Nano Banana and Kontext get aspect_ratio, a reference goes to the edit endpoint, Kontext without one to its text endpoint', () => {
  const nb = falImageRequest({ ...image('fal-ai/nano-banana'), width: 768, height: 1344 }, []);
  assert.equal(nb.endpoint, 'fal-ai/nano-banana');
  assert.equal(nb.body.aspect_ratio, '9:16');
  assert.equal(nb.body.image_size, undefined);
  const nbEdit = falImageRequest(image('fal-ai/nano-banana'), [PNG_DATA, PNG_DATA]);
  assert.equal(nbEdit.endpoint, 'fal-ai/nano-banana/edit');
  assert.deepEqual(nbEdit.body.image_urls, [PNG_DATA, PNG_DATA]);
  const kontext = falImageRequest(image('fal-ai/flux-pro/kontext'), []);
  assert.equal(kontext.endpoint, 'fal-ai/flux-pro/kontext/text-to-image');
  assert.equal(kontext.body.image_url, undefined);
  assert.equal(falImageRequest(image('fal-ai/flux-pro/kontext'), [PNG_DATA]).body.image_url, PNG_DATA);
  const dev = falImageRequest(image('fal-ai/flux/dev'), [PNG_DATA]);
  assert.equal(dev.endpoint, 'fal-ai/flux/dev/image-to-image');
  assert.equal(dev.body.strength, 0.75);
  assert.deepEqual(falImageRequest(image('fal-ai/flux/schnell'), []).body.image_size, { width: 1344, height: 768 });
  // The register says which take references, so the routes can refuse one for a model that takes none.
  assert.deepEqual(pictureRule('fal-ai/flux/schnell', 'image'), { max: 0, required: false });
  assert.deepEqual(pictureRule('fal-ai/nano-banana', 'image'), { max: 4, required: false });
  assert.deepEqual(pictureRule('fal-ai/kling-video/v2/master/image-to-video', 'video'), { max: 1, required: true });
  assert.deepEqual(pictureRule('fal-ai/wan-25-preview/text-to-video', 'video'), { max: 0, required: false });
  assert.equal(pictureRule('custom/abc', 'image'), null);
});

test('fal films: Wan 2.5 gets its aspect ratio, Kling no image_size, Ovi no length', async () => {
  const bodies: Record<string, any> = {};
  handler = (req) => {
    if (req.method === 'POST') { bodies[req.url.pathname.slice(1)] = JSON.parse(req.body); return json({ video: { url: 'https://v3b.fal.media/files/x.mp4' } }); }
    return json({});
  };
  const fal = new FalVideoProvider();
  await fal.generateVideo({ prompt: 'p', model: 'fal-ai/wan-25-preview/text-to-video', width: 720, height: 1280, duration: 5, seed: 3 }, { apiKey: KEY.fal });
  await fal.generateVideo({ prompt: 'p', model: 'fal-ai/kling-video/v2/master/image-to-video', width: 1280, height: 720, duration: 10, sourceImageUrl: PNG_DATA, seed: 3 }, { apiKey: KEY.fal });
  await fal.generateVideo({ prompt: 'p', model: 'fal-ai/ovi/image-to-video', width: 1280, height: 720, duration: 5, sourceImageUrl: PNG_DATA }, { apiKey: KEY.fal });
  assert.equal(bodies['fal-ai/wan-25-preview/text-to-video'].aspect_ratio, '9:16');
  assert.equal(bodies['fal-ai/wan-25-preview/text-to-video'].seed, 3, 'Wan has a seed');
  assert.equal(bodies['fal-ai/kling-video/v2/master/image-to-video'].image_size, undefined);
  assert.equal(bodies['fal-ai/kling-video/v2/master/image-to-video'].seed, undefined, 'Kling has none');
  assert.equal(bodies['fal-ai/kling-video/v2/master/image-to-video'].duration, '10');
  assert.equal(bodies['fal-ai/ovi/image-to-video'].duration, undefined);
  assert.ok(registryModel('fal-ai/ovi/image-to-video')?.limits?.fixedDuration);
});
