/**
 * The new paths on the REAL routes and the real database (PGlite), against made-up providers in
 * their documented forms: an answer of no use fails the job as a whole and leaves NOTHING half
 * made (no asset row, no take, the shot's picture as it was, no file of the job in the uploads
 * folder), and the ordinary answer makes one asset (and, for a talking portrait, one take), so
 * the fakes are ones the routes accept. And what cannot work is
 * refused before anything is written or sent: a reference picture for a model that takes none,
 * an image-to-video model without its start picture.
 *
 *  - pictures: OpenAI (base64 that is not a picture; none at all), the route's own check;
 *  - films: Gemini Omni (bytes that are not a film), needs ffprobe;
 *  - talking portraits: Hedra (no result, a "film" that is not one, a download that fails),
 *    needs ffmpeg (the route cuts the sound under the shot);
 *  - voice-over: ElevenLabs v4 answering with something that is not sound: no file, no row.
 *
 * Needs a SEPARATE test database (never `videoproducer`); PGlite under `test:bare`. The keys
 * are obviously not keys; nothing leaves the process.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const noDb: string | false = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const KEYS = { openai: 'not-a-key-openai-0123456789', google_ai: 'not-a-key-google-0123456789', hedra: 'not-a-key-hedra-0123456789', elevenlabs: 'not-a-key-eleven-0123456789' };
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: noDb ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', HEDRA_API_KEY: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '', LLM_PROVIDER: '', LLM_MODEL: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
delete process.env.FLIMMER_MODE;
const cwd = tempDir('new-media-unusable-db-test');
process.chdir(cwd);

fs.mkdirSync(join(cwd, 'uploads', 'user'), { recursive: true });
fs.mkdirSync(join(cwd, 'uploads', 'generated'), { recursive: true });
fs.mkdirSync(join(cwd, 'uploads', 'audio'), { recursive: true });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
fs.writeFileSync(join(cwd, 'uploads', 'user', 'portrait-still.png'), PNG);
let film = Buffer.alloc(0);
let noFfmpeg: string | false = false;
try {
  const filmPath = join(cwd, 'made-film.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=1', '-pix_fmt', 'yuv420p', filmPath], { stdio: 'ignore' });
  film = fs.readFileSync(filmPath);
  fs.rmSync(filmPath);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', join(cwd, 'uploads', 'audio', 'line.wav')], { stdio: 'ignore' });
} catch {
  noFfmpeg = 'no ffmpeg here';
}
const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(400, 3)]);

// MARK: - The made-up providers

type Answer = 'ordinary' | 'nothing' | 'not-media' | 'download-fails';
let answer: Answer = 'ordinary';
const outbound: string[] = [];
const sentTo: string[] = [];
let hedraPolls = 0;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const raw = (body: Buffer, type: string) => new Response(new Uint8Array(body), { status: 200, headers: { 'Content-Type': type } });

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname === '127.0.0.1') return realFetch(input, init);
  const method = String(init.method ?? 'GET').toUpperCase();
  const p = target.pathname;
  sentTo.push(`${method} ${target.host}${p}`);
  if (target.host === 'api.openai.com') {
    if (answer === 'nothing') return json({ created: 1, data: [] });
    return json({ data: [{ b64_json: (answer === 'not-media' ? Buffer.from('this is not a picture') : PNG).toString('base64') }] });
  }
  if (target.host === 'generativelanguage.googleapis.com' && p === '/v1beta/interactions') {
    if (answer === 'nothing') return json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'no' }] }] });
    return json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: (answer === 'not-media' ? Buffer.from('not a film at all') : film).toString('base64') }] }] });
  }
  if (target.host === 'api.hedra.com') {
    if (p === '/v3/files') return json({ url: `https://uploads.hedra.example/u/${sentTo.length}?t=1` }, 201);
    if (method === 'POST' && p.startsWith('/v3/models/')) return json({ job_id: 'job_9', status: 'IN_QUEUE' }, 202);
    if (p === '/v3/jobs/job_9/status') return json({ status: ++hedraPolls < 2 ? 'IN_PROGRESS' : 'COMPLETED' });
    if (p === '/v3/jobs/job_9') return answer === 'nothing' ? json({ outputs: [] }) : json({ outputs: [{ status: 'COMPLETED', url: 'https://storage.hedra.example/out/job_9.mp4?sig=1', width: 64, height: 64 }] });
  }
  if (target.host === 'storage.hedra.example') {
    if (answer === 'download-fails') return new Response('gone', { status: 404 });
    return raw(answer === 'not-media' ? Buffer.from('not a film either') : film, 'video/mp4');
  }
  if (target.host === 'api.elevenlabs.io') {
    if (p === '/v1/voices') return json({ voices: [{ voice_id: 'v1', name: 'Made-up voice' }] });
    return answer === 'not-media' ? json({ status: 'ok' }) : raw(MP3, 'audio/mpeg');
  }
  outbound.push(`${method} ${target.host}`);
  throw new Error(`a test tried to reach ${target.host}`);
}) as typeof fetch;

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js');
const { default: voiceoverRoutes } = await import('../src/routes/voiceover.js');
const { onPaidJobsChange, paidJobsRunning, resetPaidJobsForTests } = await import('../src/services/paid-jobs.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { UPLOADS_DIR } = await import('../src/services/file-download.js');
const { uploadsDir } = await import('../src/lib/paths.js');

const restoreWait = replacePollWaitForTests(async () => {});
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch({ everyNameIsPublic: true });

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = { user: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(), scene: randomUUID(), shot: randomUUID(), clip: randomUUID() };
const token = generateAccessToken({ userId: ids.user, email: `editor-${run}@media.test` });
const SHOT_PICTURE = '/uploads/user/portrait-still.png';
let base = '';
let server: http.Server | undefined;

function paidJobsDone(): Promise<void> {
  if (paidJobsRunning() === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onPaidJobsChange((running) => { if (running === 0) { stop(); resolve(); } });
  });
}
async function post(path: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${base}/api${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
const generations = () => db.select().from(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
const assetRows = () => db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
const takeRows = () => db.select().from(S.takes).where(eq(S.takes.shotId, ids.shot));
const jobFiles = () => listDir(UPLOADS_DIR).filter((name) => /^(img|video|portrait)-/.test(name));
const voiceFiles = () => (fs.existsSync(uploadsDir('voiceover')) ? listDir(uploadsDir('voiceover')) : []);

before(async () => {
  if (noDb) return;
  await db.insert(S.users).values({ id: ids.user, email: `editor-${run}@media.test`, passwordHash: 'x', name: 'Editor of the test' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'media test', slug: `media-${run}`, ownerId: ids.user });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.user, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'media', createdById: ids.user });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.user, role: 'owner' });
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Story' });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Scene' });
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.scene, name: '1A', thumbnailUrl: SHOT_PICTURE });
  await db.insert(S.audioTracks).values({
    id: ids.clip, projectId: ids.project, filename: 'line.wav', originalName: 'A made-up line.wav',
    url: '/uploads/audio/line.wav', duration: 3, startTime: 0, endTime: 3,
  });
  for (const [name, value] of Object.entries(KEYS)) await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: `api_key:${name}`, value });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', generationRoutes);
  app.use('/api', voiceoverRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  outbound.length = 0; sentTo.length = 0; hedraPolls = 0; answer = 'ordinary';
  if (noDb) return;
  await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
  await db.delete(S.takes).where(eq(S.takes.shotId, ids.shot));
  await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  await db.update(S.shots).set({ thumbnailUrl: SHOT_PICTURE }).where(eq(S.shots.id, ids.shot));
  for (const name of jobFiles()) fs.rmSync(join(UPLOADS_DIR, name));
});

after(async () => {
  restoreWait(); restorePinned();
  server?.closeAllConnections();
  server?.close();
  if (!noDb) {
    await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
    await db.delete(S.takes).where(eq(S.takes.shotId, ids.shot));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.voiceovers).where(eq(S.voiceovers.projectId, ids.project));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceSettings).where(eq(S.workspaceSettings.workspaceId, ids.workspace));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(eq(S.users.id, ids.user));
  }
  resetPaidJobsForTests();
  globalThis.fetch = realFetch;
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

async function assertNothingLeft(log: typeof S.generationLog.$inferSelect, why: RegExp) {
  assert.equal(log.status, 'failed', JSON.stringify(log));
  assert.match(log.error ?? '', why);
  for (const key of Object.values(KEYS)) assert.ok(!JSON.stringify(log).includes(key), 'no key in the row');
  assert.deepEqual(await assetRows(), [], 'no asset was made');
  assert.deepEqual(await takeRows(), [], 'no take was made');
  const [shot] = await db.select().from(S.shots).where(eq(S.shots.id, ids.shot));
  assert.equal(shot.thumbnailUrl, SHOT_PICTURE, 'the shot\'s picture is as it was');
  assert.deepEqual(jobFiles(), [], 'no file of the job is left in the uploads folder');
  assert.deepEqual(outbound, []);
}

// MARK: - Pictures

const picture = (model: string, extra: Record<string, unknown> = {}) => ({ prompt: 'a made-up lighthouse', model, width: 1024, height: 1024, workspaceId: ids.workspace, projectId: ids.project, ...extra });

for (const [unusable, why] of [['nothing', /without a picture/], ['not-media', /not a picture/]] as const) {
  test(`OpenAI pictures: an unusable answer (${unusable}) leaves nothing`, { skip: noDb }, async () => {
    answer = unusable;
    const res = await post('/ai/generate', picture('gpt-image-2.6-flare'));
    assert.equal(res.status, 200, await res.clone().text());
    await paidJobsDone();
    const [log] = await generations();
    await assertNothingLeft(log, why);
  });
}

test('OpenAI pictures: the ordinary answer is one asset', { skip: noDb }, async () => {
  const res = await post('/ai/generate', picture('gpt-image-2.6-flare'));
  assert.equal(res.status, 200, await res.clone().text());
  await paidJobsDone();
  const [log] = await generations();
  assert.equal(log.status, 'completed', JSON.stringify(log));
  const assets = await assetRows();
  assert.equal(assets.length, 1);
  assert.equal(assets[0].mimeType, 'image/png');
  assert.deepEqual(sentTo, ['POST api.openai.com/v1/images/generations']);
});

test('a reference picture for a model that takes none is refused before anything is written or sent', { skip: noDb }, async () => {
  const res = await post('/ai/generate', picture('gpt-image-2.6-flare', { model: 'fal-ai/flux/schnell', referenceImageUrls: [SHOT_PICTURE] }));
  // (No fal key in this workspace: the refusal must come first, or it would be missing_key.)
  const body = await res.json() as { code?: string; max?: number };
  assert.equal(res.status, 400);
  assert.equal(body.code, 'missing_key', 'the key is resolved first: fal has none here');
  await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: 'api_key:fal', value: 'not-a-key-fal-0123456789' });
  try {
    const again = await post('/ai/generate', picture('fal-ai/flux/schnell', { referenceImageUrls: [SHOT_PICTURE] }));
    const answer = await again.json() as { code?: string; max?: number };
    assert.equal(again.status, 400);
    assert.equal(answer.code, 'reference_not_supported');
    assert.equal(answer.max, 0);
  } finally {
    await db.delete(S.workspaceSettings).where(eq(S.workspaceSettings.key, 'api_key:fal'));
  }
  assert.deepEqual(await generations(), [], 'no row');
  assert.deepEqual(sentTo, [], 'nothing was sent');
});

// MARK: - Films

const omni = (extra: Record<string, unknown> = {}) => ({ prompt: 'a made-up paper boat', model: 'gemini-omni-1.2-flash', width: 1280, height: 720, duration: 4, workspaceId: ids.workspace, projectId: ids.project, ...extra });

for (const [unusable, why] of [['nothing', /without a film/], ['not-media', /not a film/]] as const) {
  test(`Gemini Omni: an unusable answer (${unusable}) leaves nothing`, { skip: noDb || noFfmpeg }, async () => {
    answer = unusable;
    const res = await post('/ai/generate-video', omni());
    assert.equal(res.status, 200, await res.clone().text());
    await paidJobsDone();
    const [log] = await generations();
    await assertNothingLeft(log, why);
  });
}

test('Gemini Omni: the ordinary answer is one asset', { skip: noDb || noFfmpeg }, async () => {
  const res = await post('/ai/generate-video', omni());
  assert.equal(res.status, 200, await res.clone().text());
  await paidJobsDone();
  const [log] = await generations();
  assert.equal(log.status, 'completed', JSON.stringify(log));
  assert.equal((await assetRows()).length, 1);
});

test('an image-to-video model without its start picture is refused before anything is written', { skip: noDb }, async () => {
  await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: 'api_key:fal', value: 'not-a-key-fal-0123456789' });
  try {
    const res = await post('/ai/generate-video', omni({ model: 'fal-ai/kling-video/v2/master/image-to-video', duration: 5 }));
    assert.equal(res.status, 400);
    assert.equal((await res.json() as { code?: string }).code, 'reference_required');
    const wan = await post('/ai/generate-video', omni({ model: 'fal-ai/wan-25-preview/text-to-video', duration: 5, sourceImageUrl: SHOT_PICTURE }));
    assert.equal(wan.status, 400);
    assert.equal((await wan.json() as { code?: string }).code, 'reference_not_supported');
  } finally {
    await db.delete(S.workspaceSettings).where(eq(S.workspaceSettings.key, 'api_key:fal'));
  }
  assert.deepEqual(await generations(), []);
  assert.deepEqual(sentTo, []);
});

// MARK: - Talking portraits

const portrait = () => ({
  imageUrl: SHOT_PICTURE, audioTrackId: ids.clip, shotStartTime: 0, shotDuration: 2, model: 'hedra-character-3',
  workspaceId: ids.workspace, projectId: ids.project, shotId: ids.shot,
});

for (const [unusable, why] of [['nothing', /without a result/], ['not-media', /not a film/], ['download-fails', /could not be fetched to this server/]] as const) {
  test(`Hedra talking portrait: an unusable answer (${unusable}) leaves nothing`, { skip: noDb || noFfmpeg }, async () => {
    answer = unusable;
    const res = await post('/ai/generate-talking-portrait', portrait());
    assert.equal(res.status, 200, await res.clone().text());
    await paidJobsDone();
    const [log] = await generations();
    await assertNothingLeft(log, why);
  });
}

test('Hedra talking portrait: the ordinary answer is one asset and one take; uploads, submit and polls went to Hedra', { skip: noDb || noFfmpeg }, async () => {
  const res = await post('/ai/generate-talking-portrait', portrait());
  assert.equal(res.status, 200, await res.clone().text());
  await paidJobsDone();
  const [log] = await generations();
  assert.equal(log.status, 'completed', JSON.stringify(log));
  const assets = await assetRows();
  assert.equal(assets.length, 1);
  assert.match(assets[0].url, /^\/uploads\/generated\/portrait-/);
  const takes = await takeRows();
  assert.equal(takes.length, 1);
  assert.equal(takes[0].assetId, assets[0].id);
  assert.equal(sentTo.filter((s) => s === 'POST api.hedra.com/v3/files').length, 2, 'the picture and the sound, as bytes');
  assert.ok(sentTo.includes('POST api.hedra.com/v3/models/hedra-character-3'));
  assert.ok(sentTo.includes('GET storage.hedra.example/out/job_9.mp4'));
  assert.deepEqual(jobFiles(), [assets[0].filename], 'only the film is kept');
});

test('a talking portrait with a model that is not the register\'s is refused before anything is written', { skip: noDb }, async () => {
  const res = await post('/ai/generate-talking-portrait', { ...portrait(), model: 'hedra-avatar-imagined' });
  assert.equal(res.status, 400);
  assert.equal((await res.json() as { code?: string }).code, 'unknown_model');
  assert.deepEqual(await generations(), []);
  assert.deepEqual(sentTo, []);
});

// MARK: - Voice-over

test('voice-over in eleven_v4 (local mode: ElevenLabs is offered only there): an answer that is not sound stores no file and no row; the ordinary one does', { skip: noDb }, async () => {
  process.env.FLIMMER_MODE = 'local';
  try {
  const before = voiceFiles();
  answer = 'not-media';
  const bad = await post(`/projects/${ids.project}/voiceover/generate`, { text: 'En påhittad mening.', voiceId: 'v1', workspaceId: ids.workspace, model: 'eleven_v4' });
  assert.ok(bad.status >= 500, await bad.clone().text());
  const body = await bad.json() as { code?: string; error?: string; provider?: string };
  assert.equal(body.code, 'provider_error');
  assert.equal(body.provider, 'elevenlabs');
  assert.match(body.error ?? '', /without sound/);
  assert.deepEqual(voiceFiles(), before, 'no file');
  assert.deepEqual(await db.select().from(S.voiceovers).where(eq(S.voiceovers.projectId, ids.project)), [], 'no row');
  assert.ok(sentTo.includes('POST api.elevenlabs.io/v1/text-to-dialogue'));

  answer = 'ordinary';
  const good = await post(`/projects/${ids.project}/voiceover/generate`, { text: 'En påhittad mening.', voiceId: 'v1', workspaceId: ids.workspace, model: 'eleven_v4' });
  assert.equal(good.status, 200, await good.clone().text());
  assert.equal(voiceFiles().length, before.length + 1);
  const unknown = await post(`/projects/${ids.project}/voiceover/generate`, { text: 'x', voiceId: 'v1', workspaceId: ids.workspace, model: 'eleven_v9_imagined' });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json() as { code?: string }).code, 'unknown_model');
  for (const name of voiceFiles()) if (!before.includes(name)) fs.rmSync(join(uploadsDir('voiceover'), name));
  } finally { delete process.env.FLIMMER_MODE; }
});
