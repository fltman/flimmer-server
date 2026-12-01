/**
 * Provider keys: where a key comes from, and what a paid route answers when its provider has
 * none: 400 `{ error, code: "missing_key", provider }`, before a row is written and before
 * anything leaves the process.
 *
 * Every key variable is empty here, and `fetch` to anything but this test's own server is
 * replaced by a function that records the call and throws: nothing can reach a provider. The
 * keys in the unit tests are obviously not keys.
 *
 * The route tests need a SEPARATE test database (never `videoproducer`); see
 * `tracks-db.test.ts`. Without TEST_DATABASE_URL or DB_DRIVER=pglite they are skipped.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { removeDir, tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '', LLM_PROVIDER: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
const cwd = tempDir('provider-keys-test');
process.chdir(cwd);
// A media reference must be one of the server's own uploads (lib/own-media.ts): two stand-ins.
// No route gets as far as reading them: the key is asked for first.
mkdirSync(join(cwd, 'uploads', 'user'), { recursive: true });
writeFileSync(join(cwd, 'uploads', 'user', 'picture.png'), 'a stand-in');
writeFileSync(join(cwd, 'uploads', 'user', 'take.mp4'), 'a stand-in');

// Nothing leaves the process: a request to any host but this test's own server is recorded
// and refused. Installed before any route module is loaded.
const realFetch = globalThis.fetch;
const outbound: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname !== '127.0.0.1') {
    outbound.push(target.host);
    throw new Error(`a test tried to reach ${target.host}`);
  }
  return realFetch(input, init);
}) as typeof fetch;

const { KEY_PROVIDERS, PROVIDER_ENV, envKey, envKeyStatus, keyProvider, mirrorProviderEnv } = await import('../src/lib/provider-keys.js');
const { MissingApiKeyError, errorBody } = await import('../src/lib/http-errors.js');

// MARK: - Units

test('a provider is known by its id, its display name, its setting and its generation provider', () => {
  assert.equal(keyProvider('fal'), 'fal');
  assert.equal(keyProvider('Fal.ai'), 'fal');
  assert.equal(keyProvider('fal-video'), 'fal');
  assert.equal(keyProvider('OpenAI'), 'openai');
  assert.equal(keyProvider('sora'), 'openai');
  assert.equal(keyProvider('Google AI'), 'google');
  assert.equal(keyProvider('google_ai'), 'google');
  assert.equal(keyProvider('veo'), 'google');
  assert.equal(keyProvider('ElevenLabs'), 'elevenlabs');
  assert.equal(keyProvider('Replicate'), undefined, 'Replicate was removed (2026-11-17): a key stored for it is no provider\'s');
  assert.equal(keyProvider('OpenRouter'), 'openrouter');
  assert.equal(keyProvider('custom'), undefined);
  assert.equal(keyProvider('comfyui'), undefined);
  assert.equal(keyProvider('default'), undefined, '"fal" inside another word is not fal');
});

test('a key is read from either of a provider\'s variables, and one variable is enough', () => {
  const env: NodeJS.ProcessEnv = { FAL_API_KEY: ' not-a-key-fal ', GOOGLE_API_KEY: 'not-a-key-google', OPENAI_API_KEY: '   ' };
  assert.equal(envKey('fal', env), 'not-a-key-fal');
  assert.equal(envKey('google', env), 'not-a-key-google');
  assert.equal(envKey('openai', env), '', 'blank is no key');
  mirrorProviderEnv(env);
  assert.equal(env.FAL_KEY, 'not-a-key-fal');
  assert.equal(env.GOOGLE_AI_API_KEY, 'not-a-key-google');
  assert.equal(env.OPENROUTER_API_KEY, undefined, 'nothing is invented');
  assert.equal(env.OPENAI_API_KEY, '   ', 'a blank variable stays as it was');
  // A variable that is set is never overwritten by its twin.
  const both: NodeJS.ProcessEnv = { FAL_KEY: 'not-a-key-one', FAL_API_KEY: 'not-a-key-two' };
  mirrorProviderEnv(both);
  assert.deepEqual(both, { FAL_KEY: 'not-a-key-one', FAL_API_KEY: 'not-a-key-two' });
});

test('the status names every provider with a boolean and never a key', () => {
  const env: NodeJS.ProcessEnv = { FAL_KEY: 'not-a-key-fal', ELEVENLABS_API_KEY: 'not-a-key-eleven' };
  const status = envKeyStatus(env);
  assert.deepEqual(status, { openrouter: false, fal: true, openai: false, elevenlabs: true, google: false, anthropic: false, xai: false, berget: false, grunden: false, hedra: false });
  assert.ok(!JSON.stringify(status).includes('not-a-key'));
  assert.deepEqual(Object.keys(status), [...KEY_PROVIDERS]);
  assert.deepEqual(Object.keys(PROVIDER_ENV).sort(), [...KEY_PROVIDERS].sort());
});

test('the missing-key error is a typed 400 that names the provider and nothing else', () => {
  for (const [name, provider, title] of [['Fal.ai', 'fal', 'Fal.ai'], ['fal-video', 'fal', 'Fal.ai'], ['sora', 'openai', 'OpenAI'],
    ['ElevenLabs', 'elevenlabs', 'ElevenLabs'], ['openrouter', 'openrouter', 'OpenRouter'], ['Google AI', 'google', 'Google AI']] as const) {
    const err = new MissingApiKeyError(name);
    assert.equal(err.status, 400);
    assert.deepEqual(errorBody(err), { error: `${title} API key not configured`, code: 'missing_key', provider });
  }
});

// MARK: - Routes

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { ffmpegStatus } = await import('../src/services/ffmpeg-exec.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js');
const { default: workflowRoutes } = await import('../src/routes/workflows.js');
const { default: upscaleRoutes } = await import('../src/routes/upscale.js');
const { default: voiceoverRoutes } = await import('../src/routes/voiceover.js');
const { default: moodBoardRoutes } = await import('../src/routes/mood-board.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID(), project: randomUUID() };
const token = generateAccessToken({ userId: ids.owner, email: `owner-${run}@keys.test` });

let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@keys.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Keys test', slug: `keys-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Keys', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  // The media the requests name are the workspace's own: a reference pin of the project names each (lib/upload-owners.ts).
  await db.insert(S.referencePins).values([{ shotId: 'media-owner', sceneId: 'media-owner', projectId: ids.project, type: 'image', title: 'source', position: { column: 0, order: 0 }, url: '/uploads/user/picture.png' }, { shotId: 'media-owner', sceneId: 'media-owner', projectId: ids.project, type: 'image', title: 'source', position: { column: 0, order: 0 }, url: '/uploads/user/take.mp4' }]);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());   // as index.ts
  app.use('/api', generationRoutes);
  app.use('/api', workflowRoutes);
  app.use('/api', voiceoverRoutes);
  app.use('/api', upscaleRoutes);
  app.use('/api', moodBoardRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
    await db.delete(S.referencePins).where(eq(S.referencePins.projectId, ids.project));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(eq(S.users.id, ids.owner));
  }
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

/** The answer is the typed error for `provider`, and nothing was written or sent for it. */
async function expectMissingKey(answer: { status: number; json: any }, provider: string, what: string) {
  assert.equal(answer.status, 400, `${what}: ${JSON.stringify(answer.json)}`);
  assert.equal(answer.json.code, 'missing_key', what);
  assert.equal(answer.json.provider, provider, what);
  assert.deepEqual(Object.keys(answer.json).sort(), ['code', 'error', 'provider'], `${what}: nothing else is in the answer`);
  assert.deepEqual(outbound, [], `${what}: nothing was sent anywhere`);
  const rows = await db.select().from(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
  assert.equal(rows.length, 0, `${what}: no generation was recorded`);
}

const image = (model: string) => ({ prompt: 'a test', model, width: 1024, height: 1024, numImages: 1, workspaceId: ids.workspace, projectId: ids.project });
const video = (model: string) => ({ prompt: 'a test', model, width: 1280, height: 720, workspaceId: ids.workspace, projectId: ids.project });

test('an image generation without its provider\'s key is refused with missing_key, per provider', { skip }, async () => {
  await expectMissingKey(await call('POST', '/api/ai/generate', image('fal-ai/flux/dev')), 'fal', 'fal image');
  await expectMissingKey(await call('POST', '/api/ai/generate', image('google/gemini-2.5-flash-image')), 'openrouter', 'OpenRouter image');
});

test('a removed model is an unknown one: refused before anything is recorded or sent', { skip }, async () => {
  // Sora was removed, and OpenAI's two image models were shut down by OpenAI (2026-11-17,
  // lib/model-registry.ts). (Replicate's ids have the "org/model" form, which is OpenRouter's:
  // they are asked of OpenRouter now, whose key this test does not have.)
  for (const [path, model] of [['/api/ai/generate', 'gpt-image-1'], ['/api/ai/generate', 'dall-e-3'],
    ['/api/ai/generate-video', 'sora-2'], ['/api/ai/generate-video', 'sora'], ['/api/ai/generate-video', 'fal-ai/some-discovered/video']] as const) {
    outbound.length = 0;
    const answer = await call('POST', path, path.endsWith('video') ? video(model) : image(model));
    assert.equal(answer.status, 400, model);
    assert.equal(answer.json.code, 'unknown_model', model);
    assert.deepEqual(outbound, [], `${model}: nothing was sent anywhere`);
    const rows = await db.select().from(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
    assert.equal(rows.length, 0, `${model}: no generation was recorded`);
  }
});

test('a video generation without its provider\'s key is refused with missing_key', { skip }, async () => {
  await expectMissingKey(await call('POST', '/api/ai/generate-video', video('fal-ai/kling-video/v2/master/image-to-video')), 'fal', 'fal video');
});

test('upscaling and a quick action without a fal key are refused with missing_key', { skip }, async () => {
  await expectMissingKey(await call('POST', '/api/ai/upscale', { imageUrl: '/uploads/user/picture.png', scale: 2, workspaceId: ids.workspace }), 'fal', 'upscale');
  await expectMissingKey(await call('POST', '/api/workflows/execute', { type: 'scene_coverage', sourcePrompt: 'a test', workspaceId: ids.workspace, projectId: ids.project }),
    'fal', 'quick action');
});

test('voices without an ElevenLabs key are refused with missing_key in local mode (a server offers none: provider_not_offered)', { skip }, async () => {
  process.env.FLIMMER_MODE = 'local';
  try {
    await expectMissingKey(await call('GET', `/api/voiceover/voices?workspaceId=${ids.workspace}`), 'elevenlabs', 'voice list');
    await expectMissingKey(await call('POST', `/api/projects/${ids.project}/voiceover/generate`, { text: 'a test', voiceId: 'native-e2e-no-such-voice', workspaceId: ids.workspace }),
      'elevenlabs', 'voice-over');
  } finally { delete process.env.FLIMMER_MODE; }
  const refused = await call('GET', `/api/voiceover/voices?workspaceId=${ids.workspace}`);
  assert.equal(refused.status, 403);
  assert.equal(refused.json.code, 'provider_not_offered');
});

test('lip sync without a fal key is refused with missing_key (where there is an ffmpeg to get that far)', { skip }, async () => {
  const lipsync = (model: string) => call('POST', '/api/ai/generate-lipsync', { videoUrl: '/uploads/user/take.mp4', audioSource: 'video', shotStartTime: 0, shotDuration: 2,
    model, workspaceId: ids.workspace, projectId: ids.project });
  // A model that is not one of the three the server runs is refused first of all, with or
  // without ffmpeg or a key (lib/lipsync-models.ts).
  const unknown = await lipsync('native-e2e-no-such-model');
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.code, 'unknown_lipsync_model');
  assert.deepEqual(outbound, []);
  const answer = await lipsync('fal-ai/latentsync');
  if (!ffmpegStatus().available) {
    // Without ffmpeg the route stops earlier, as documented; still nothing is sent.
    assert.equal(answer.status, 501);
    assert.equal(answer.json.code, 'needs_ffmpeg');
    assert.deepEqual(outbound, []);
    return;
  }
  if (answer.status === 501) { assert.equal(answer.json.code, 'missing_encoder'); assert.deepEqual(outbound, []); return; }
  await expectMissingKey(answer, 'fal', 'lip sync');
});

test('a text feature without an OpenRouter or OpenAI key is refused with missing_key', { skip }, async () => {
  const { callLLM } = await import('../src/services/llm.js');
  await assert.rejects(callLLM([{ role: 'user', content: 'a test' }]), (err: unknown) => {
    assert.ok(err instanceof MissingApiKeyError);
    assert.deepEqual(errorBody(err), { error: 'OpenRouter API key not configured', code: 'missing_key', provider: 'openrouter' });
    return true;
  });
  assert.deepEqual(outbound, []);
});
