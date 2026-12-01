/**
 * Lip sync on the real route and the real database, against a made-up fal that answers in
 * fal's documented forms (storage upload, queue submit, status, result), with an answer that
 * is of no use: no video in the result, a "video" that is not one, a download that fails. In
 * every case the job fails as a whole and leaves NOTHING half made behind: no asset row, no
 * take, the shot's picture as it was, no file of the job in the uploads folder, and both
 * uploads deleted at fal. And the ordinary answer makes one asset and one take, so the fake is
 * one the route accepts (the provider rules: a service that becomes visible has
 * injected tests, including one with an unusable answer).
 *
 * Needs ffmpeg (the route cuts the clip before anything is sent) and a SEPARATE test database
 * (never `videoproducer`); see `tracks-db.test.ts`. Without either the tests are skipped.
 * The key is obviously not a key; nothing leaves the process.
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
let skip: string | false = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const NOT_A_KEY = 'not-a-key-fal-lipsync-0123456789';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '', LLM_PROVIDER: '', LLM_MODEL: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
delete process.env.FLIMMER_MODE;
const cwd = tempDir('lipsync-unusable-db-test');
process.chdir(cwd);

// The shot's own clip: two seconds of picture and sound, made here.
fs.mkdirSync(join(cwd, 'uploads', 'user'), { recursive: true });
fs.mkdirSync(join(cwd, 'uploads', 'generated'), { recursive: true });
const SOURCE = join(cwd, 'uploads', 'user', 'lipsync-source.mp4');
let clip = Buffer.alloc(0);
try {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-pix_fmt', 'yuv420p', '-shortest', SOURCE], { stdio: 'ignore' });
  clip = fs.readFileSync(SOURCE);
} catch {
  skip = skip || 'no ffmpeg here to cut the clip with';
}

// MARK: - The made-up fal

type Answer = 'ordinary' | 'no-video' | 'not-a-video' | 'download-fails';
let answer: Answer = 'ordinary';
const deleted: string[] = [];
const outbound: string[] = [];
let minted = 0;
const RESULT = 'https://v3b.fal.media/files/b/lipsync/RESULTtoken.mp4';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname === '127.0.0.1') return realFetch(input, init);
  const method = String(init.method ?? 'GET').toUpperCase();
  const p = target.pathname;
  if (target.host === 'rest.fal.ai' && p === '/storage/files/delete') {
    deleted.push(JSON.parse(String(init.body)).file_url);
    return json({});
  }
  if (target.host === 'rest.fal.ai') {
    const n = ++minted;
    return json({ upload_url: `https://v3b.fal.media/put/${n}`, file_url: `https://v3b.fal.media/files/b/lipsync/FILEtoken-${n}.bin` });
  }
  if (target.host === 'v3b.fal.media' && method === 'PUT') return new Response('', { status: 200 });
  if (target.host === 'queue.fal.run' && method === 'POST') {
    const model = p.replace(/^\//, '');
    return json({ request_id: 'req-1', status_url: `https://queue.fal.run/${model}/requests/req-1/status`, response_url: `https://queue.fal.run/${model}/requests/req-1` });
  }
  if (target.host === 'queue.fal.run' && p.endsWith('/status')) return json({ status: 'COMPLETED' });
  if (target.host === 'queue.fal.run') return answer === 'no-video' ? json({ seed: 1 }) : json({ video: { url: RESULT } });
  if (target.host === 'api.fal.ai') return json({ prices: [] });
  if (target.host === 'v3b.fal.media' && method === 'GET') {
    if (answer === 'download-fails') return new Response('gone', { status: 404 });
    const bytes = answer === 'not-a-video' ? Buffer.from('this is not a video at all') : clip;
    return new Response(new Uint8Array(bytes), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
  }
  outbound.push(`${method} ${target.host}`);
  throw new Error(`a test tried to reach ${target.host}`);
}) as typeof fetch;

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { and, eq, like } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js');
const { FAL_UPLOAD_KEY_PREFIX } = await import('../src/services/fal-upload-ledger.js');
const { onPaidJobsChange, paidJobsRunning, resetPaidJobsForTests } = await import('../src/services/paid-jobs.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { UPLOADS_DIR } = await import('../src/services/file-download.js');

const restoreWait = replacePollWaitForTests(async () => {});
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch({ everyNameIsPublic: true });

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = { user: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(), scene: randomUUID(), shot: randomUUID() };
const token = generateAccessToken({ userId: ids.user, email: `editor-${run}@lipsync.test` });
const SHOT_PICTURE = '/uploads/user/the-shots-own-picture.png';
let base = '';
let server: http.Server | undefined;

function paidJobsDone(): Promise<void> {
  if (paidJobsRunning() === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onPaidJobsChange((running) => { if (running === 0) { stop(); resolve(); } });
  });
}

async function lipsync() {
  const res = await fetch(`${base}/api/ai/generate-lipsync`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoUrl: '/uploads/user/lipsync-source.mp4', audioSource: 'video', shotStartTime: 0, shotDuration: 1,
      model: 'fal-ai/sync-lipsync', workspaceId: ids.workspace, projectId: ids.project, shotId: ids.shot }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  await paidJobsDone();
}

const generations = () => db.select().from(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
const assetRows = () => db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
const takeRows = () => db.select().from(S.takes).where(eq(S.takes.shotId, ids.shot));
const ledger = () => db.select().from(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), like(S.workspaceSettings.key, `${FAL_UPLOAD_KEY_PREFIX}%`)));
const jobFiles = () => listDir(UPLOADS_DIR).filter((name) => name.startsWith('lipsync'));

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.user, email: `editor-${run}@lipsync.test`, passwordHash: 'x', name: 'Editor of the test' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'lip sync test', slug: `lipsync-${run}`, ownerId: ids.user });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.user, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'lip sync', createdById: ids.user });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.user, role: 'owner' });
  // The media the requests name are the workspace's own: a reference pin of the project names each (lib/upload-owners.ts).
  await db.insert(S.referencePins).values([{ shotId: 'media-owner', sceneId: 'media-owner', projectId: ids.project, type: 'image', title: 'source', position: { column: 0, order: 0 }, url: '/uploads/user/lipsync-source.mp4' }]);
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Story' });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Scene' });
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.scene, name: '1A', thumbnailUrl: SHOT_PICTURE });
  await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: 'api_key:fal', value: NOT_A_KEY });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', generationRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  deleted.length = 0; outbound.length = 0; minted = 0;
  if (skip) return;
  await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
});

after(async () => {
  restoreWait(); restorePinned();
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
    await db.delete(S.takes).where(eq(S.takes.shotId, ids.shot));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.referencePins).where(eq(S.referencePins.projectId, ids.project));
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

// MARK: - Tests

for (const [unusable, why] of [
  ['no-video', /No video|no video|video/i],
  ['not-a-video', /./],
  ['download-fails', /could not be fetched to this server/],
] as const) {
  test(`an unusable answer (${unusable}) fails the job and leaves nothing half made`, { skip }, async () => {
    answer = unusable;
    await lipsync();
    const [log] = await generations();
    assert.equal(log.status, 'failed', JSON.stringify(log));
    assert.match(log.error ?? '', why);
    assert.ok(!JSON.stringify(log).includes(NOT_A_KEY), 'no key in the row');
    assert.deepEqual(await assetRows(), [], 'no asset was made');
    assert.deepEqual(await takeRows(), [], 'no take was made');
    const [shot] = await db.select().from(S.shots).where(eq(S.shots.id, ids.shot));
    assert.equal(shot.thumbnailUrl, SHOT_PICTURE, 'the shot\'s picture is as it was');
    assert.deepEqual(jobFiles(), [], 'no file of the job is left in the uploads folder');
    assert.equal(deleted.length, 2, 'both uploads were deleted at fal');
    assert.deepEqual(await ledger(), [], 'nothing is left on the record of uploads');
    assert.deepEqual(outbound, []);
  });
}

test('the ordinary answer makes one asset and one take (the fake is one the route accepts)', { skip }, async () => {
  answer = 'ordinary';
  await lipsync();
  const [log] = await generations();
  assert.equal(log.status, 'completed', JSON.stringify(log));
  const assets = await assetRows();
  assert.equal(assets.length, 1);
  assert.match(assets[0].url, /^\/uploads\/generated\/lipsync-/);
  const takes = await takeRows();
  assert.equal(takes.length, 1);
  assert.equal(takes[0].assetId, assets[0].id);
  assert.equal(deleted.length, 2);
  assert.deepEqual(await ledger(), []);
  assert.deepEqual(outbound, []);
});
