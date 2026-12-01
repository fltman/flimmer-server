/**
 * Cancelling a running generation (DELETE /api/jobs/:jobId, lib/generation-cancel.ts), on the
 * REAL routes and the real database (PGlite), against made-up providers in their documented
 * forms:
 *
 *  - fal's queue (a film, an upscale): fal is asked to stop with `PUT` on the answer's
 *    `cancel_url` (or the request's own `…/cancel`); a request fal removed from its queue was
 *    never charged, one it was asked to stop while running may have been;
 *  - fal's synchronous `fal.run` and OpenAI have no cancel: Flimmer stops waiting; it may have
 *    been charged;
 *  - an answer that comes AFTER the cancel (a provider that ignores the signal, a download that
 *    finishes late) makes no asset and leaves no file;
 *  - a 3D world is made here: nothing was sent, nothing charged;
 *  - a finished job is 409 `job_finished`; someone else's job is 404.
 *
 * Needs a SEPARATE test database (never `videoproducer`); PGlite under `test:bare`. The keys
 * are obviously not keys; nothing leaves the process.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const noDb: string | false = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const KEYS = { fal: 'not-a-key-fal-0123456789', openai: 'not-a-key-openai-0123456789' };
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
const cwd = tempDir('generation-cancel-db-test');
process.chdir(cwd);
fs.mkdirSync(join(cwd, 'uploads', 'user'), { recursive: true });
fs.mkdirSync(join(cwd, 'uploads', 'generated'), { recursive: true });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
fs.writeFileSync(join(cwd, 'uploads', 'user', 'still.png'), PNG);
const STILL = '/uploads/user/still.png';

// MARK: - The made-up providers

const sentTo: string[] = [];
const outbound: string[] = [];
/** How fal answers a cancel: 200 OK (removed from its queue) or 202 (asked to stop). */
let falCancelAnswer: 200 | 202 = 200;
/** Held answers: a test releases them after it has cancelled. */
const held: Record<string, Array<() => void>> = { openai: [], cdn: [] };
let holdOpenAI = false;
let holdCdn = false;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const hold = (which: 'openai' | 'cdn', answer: () => Response) => new Promise<Response>((resolve) => { held[which].push(() => resolve(answer())); });
const release = (which: 'openai' | 'cdn') => { for (const go of held[which].splice(0)) go(); };

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname === '127.0.0.1') return realFetch(input, init);
  const method = String(init.method ?? 'GET').toUpperCase();
  const p = target.pathname;
  sentTo.push(`${method} ${target.host}${p}`);
  // (Every answer below IGNORES the request's signal, as a provider far away does: what Flimmer
  // does with an answer that comes after a cancel is what is tested.)
  if (target.host === 'api.fal.ai') return json({ detail: 'no pricing here' }, 404);
  if (target.host === 'fal.run') {
    return json({ images: [{ url: 'https://v3b.fal.media/files/b/made/up.png', width: 1, height: 1, content_type: 'image/png' }], seed: 1 });
  }
  if (target.host === 'v3b.fal.media') {
    const answer = () => new Response(new Uint8Array(PNG), { status: 200, headers: { 'Content-Type': 'image/png' } });
    return holdCdn ? hold('cdn', answer) : answer();
  }
  if (target.host === 'queue.fal.run') {
    const req = (id: string, model: string) => ({
      request_id: id,
      status_url: `https://queue.fal.run/${model}/requests/${id}/status`,
      response_url: `https://queue.fal.run/${model}/requests/${id}`,
      cancel_url: `https://queue.fal.run/${model}/requests/${id}/cancel`,
    });
    if (method === 'POST' && p === '/fal-ai/wan-25-preview/text-to-video') return json(req('film-1', 'fal-ai/wan-25-preview'));
    if (method === 'POST' && p === '/fal-ai/esrgan') return json(req('up-1', 'fal-ai/esrgan'));
    if (method === 'PUT' && p.endsWith('/cancel')) {
      return falCancelAnswer === 200 ? json({ status: 'OK' }) : json({ status: 'CANCELLATION_REQUESTED' }, 202);
    }
    if (p.endsWith('/status')) return json({ status: 'IN_QUEUE', queue_position: 3 });
  }
  if (target.host === 'api.openai.com') {
    const answer = () => json({ data: [{ b64_json: PNG.toString('base64') }] });
    return holdOpenAI ? hold('openai', answer) : answer();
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
const { default: upscaleRoutes } = await import('../src/routes/upscale.js');
const { default: world3dRoutes } = await import('../src/routes/world3d.js');
const { default: jobRoutes } = await import('../src/routes/jobs.js');
const { onPaidJobsChange, paidJobsRunning, resetPaidJobsForTests } = await import('../src/services/paid-jobs.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { UPLOADS_DIR } = await import('../src/services/file-download.js');
const { uploadsDir } = await import('../src/lib/paths.js');
const { getJob } = await import('../src/services/jobs.js');
const G = await import('../src/lib/generation-cancel.js');

// A poll every 20 ms: long enough for a test to cancel between two, short enough to be quick.
const restoreWait = replacePollWaitForTests((ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))));
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch({ everyNameIsPublic: true });

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = { user: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), project: randomUUID() };
const token = generateAccessToken({ userId: ids.user, email: `editor-${run}@cancel.test` });
const outsiderToken = generateAccessToken({ userId: ids.outsider, email: `outsider-${run}@cancel.test` });
let base = '';
let server: http.Server | undefined;

function paidJobsDone(): Promise<void> {
  if (paidJobsRunning() === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onPaidJobsChange((running) => { if (running === 0) { stop(); resolve(); } });
  });
}
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; sent: ${sentTo.join(', ')}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const call = (method: string, path: string, body?: Record<string, unknown>, as = token) => fetch(`${base}/api${path}`, {
  method, headers: { Authorization: `Bearer ${as}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
});
const generations = () => db.select().from(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
const assetRows = () => db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
const jobFiles = () => listDir(UPLOADS_DIR).filter((name) => /^(img|video|upscale)-/.test(name));
const generatedFiles = () => (fs.existsSync(join(UPLOADS_DIR)) ? listDir(UPLOADS_DIR) : []).filter((n) => n !== '.' && !fs.statSync(join(UPLOADS_DIR, n)).isDirectory());
const sceneFiles = () => { const dir = join(uploadsDir('3d-models'), 'jobs'); return fs.existsSync(dir) ? listDir(dir) : []; };
type Canceled = { data: { id: string; kind: string; status: string; providerSent: boolean; providerCancel: string; mayHaveBeenCharged: boolean } };

before(async () => {
  if (noDb) return;
  await db.insert(S.users).values({ id: ids.user, email: `editor-${run}@cancel.test`, passwordHash: 'x', name: 'Editor of the test' });
  await db.insert(S.users).values({ id: ids.outsider, email: `outsider-${run}@cancel.test`, passwordHash: 'x', name: 'Outsider of the test' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'cancel test', slug: `cancel-${run}`, ownerId: ids.user });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.user, role: 'owner' });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.outsider, role: 'editor' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'cancel', createdById: ids.user });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.user, role: 'owner' });
  // The media the requests name are the workspace's own: a reference pin of the project names each (lib/upload-owners.ts).
  await db.insert(S.referencePins).values([{ shotId: 'media-owner', sceneId: 'media-owner', projectId: ids.project, type: 'image', title: 'source', position: { column: 0, order: 0 }, url: STILL }]);
  for (const [name, value] of Object.entries(KEYS)) await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: `api_key:${name}`, value });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', generationRoutes);
  app.use('/api', upscaleRoutes);
  app.use('/api', world3dRoutes);
  app.use('/api', jobRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  sentTo.length = 0; outbound.length = 0; falCancelAnswer = 200; holdOpenAI = false; holdCdn = false;
  release('openai'); release('cdn');
  if (noDb) return;
  await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
  await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  for (const name of jobFiles()) fs.rmSync(join(UPLOADS_DIR, name));
});

after(async () => {
  release('openai'); release('cdn');
  await paidJobsDone();
  restoreWait(); restorePinned();
  server?.closeAllConnections();
  server?.close();
  if (!noDb) {
    await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.asyncJobs).where(eq(S.asyncJobs.workspaceId, ids.workspace));
    await db.delete(S.referencePins).where(eq(S.referencePins.projectId, ids.project));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceSettings).where(eq(S.workspaceSettings.workspaceId, ids.workspace));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(eq(S.users.id, ids.user));
    await db.delete(S.users).where(eq(S.users.id, ids.outsider));
  }
  resetPaidJobsForTests();
  G.resetGenerationsForTests();
  globalThis.fetch = realFetch;
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

const film = () => ({ prompt: 'a made-up paper boat', model: 'fal-ai/wan-25-preview/text-to-video', width: 1280, height: 720, duration: 5, workspaceId: ids.workspace, projectId: ids.project });
const picture = (model: string) => ({ prompt: 'a made-up lighthouse', model, width: 1024, height: 1024, workspaceId: ids.workspace, projectId: ids.project });

async function start(path: string, body: Record<string, unknown>): Promise<string> {
  const res = await call('POST', path, body);
  assert.equal(res.status, 200, await res.clone().text());
  const data = (await res.json() as { data: { generationId?: string; jobId?: string } }).data;
  return (data.generationId ?? data.jobId)!;
}

async function assertCanceledLeavingNothing(id: string) {
  const [log] = await generations();
  assert.equal(log.id, id);
  assert.equal(log.status, 'canceled', JSON.stringify(log));
  assert.equal(log.cost, null, 'no cost is counted for a cancelled job');
  assert.equal(log.error, null);
  assert.deepEqual(await assetRows(), [], 'no asset was made');
  assert.deepEqual(jobFiles(), [], 'no file of the job is left');
  assert.deepEqual(outbound, []);
  for (const key of Object.values(KEYS)) assert.ok(!JSON.stringify(log).includes(key), 'no key in the row');
}

// MARK: - The rule itself (no database)

test('commit and cancel: exactly one wins, and what is known of the cost', async () => {
  const a = G.trackGeneration('t-a', { kind: 'image', userId: 'u', workspaceId: 'w' });
  assert.equal(a.commit(), true);
  assert.deepEqual(await G.cancelGeneration('t-a'), { outcome: 'finishing', kind: 'image' }, 'storing its result: too late');
  a.end();

  const b = G.trackGeneration('t-b', { kind: 'image', userId: 'u', workspaceId: 'w' });
  const answer = await G.cancelGeneration('t-b');
  assert.equal(answer.outcome, 'canceled');
  assert.deepEqual(answer.outcome === 'canceled' && answer.summary, { providerSent: false, providerCancel: 'none', mayHaveBeenCharged: false }, 'nothing was sent: nothing charged');
  assert.equal(b.commit(), false, 'after a cancel nothing is stored');
  assert.ok(b.signal.aborted);
  assert.throws(() => b.throwIfCanceled(), G.GenerationCanceledError);
  assert.deepEqual(await G.cancelGeneration('t-b'), { outcome: 'unknown' });

  const c = G.trackGeneration('t-c', { kind: 'video', userId: 'u', workspaceId: 'w' });
  c.sending();
  c.providerCancel(async () => 'removed');
  const removed = await G.cancelGeneration('t-c');
  assert.equal(removed.outcome === 'canceled' && removed.summary.mayHaveBeenCharged, false, 'removed from the queue before it ran: not charged');

  const d = G.trackGeneration('t-d', { kind: 'video', userId: 'u', workspaceId: 'w' });
  d.sending();
  d.providerCancel(async () => { throw new Error('the cancel could not be sent'); });
  const failed = await G.cancelGeneration('t-d');
  assert.deepEqual(failed.outcome === 'canceled' && failed.summary, { providerSent: true, providerCancel: 'failed', mayHaveBeenCharged: true });
});

test("fal's cancel answers, as its queue page lists them", async () => {
  const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
  assert.equal(await G.falQueueCancel(answer(200, { status: 'OK' })), 'removed');
  assert.equal(await G.falQueueCancel(answer(202, { status: 'CANCELLATION_REQUESTED' })), 'requested');
  assert.equal(await G.falQueueCancel(answer(400, { status: 'ALREADY_COMPLETED' })), 'too_late');
  assert.equal(await G.falQueueCancel(answer(404, { status: 'NOT_FOUND' })), 'not_found');
  assert.equal(await G.falQueueCancel(answer(500, 'no')), 'failed');
});

// MARK: - fal's queue: a real cancel

for (const [answer, outcome, charged] of [[200, 'removed', false], [202, 'requested', true]] as const) {
  test(`a fal film waiting in fal's queue: fal is asked to stop (${outcome}); nothing is stored`, { skip: noDb }, async () => {
    falCancelAnswer = answer;
    const id = await start('/ai/generate-video', film());
    await until('a poll of fal', () => sentTo.some((s) => s.endsWith('/requests/film-1/status')));
    const res = await call('DELETE', `/jobs/${id}`);
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json() as Canceled;
    assert.deepEqual(body.data, { id, kind: 'video', status: 'canceled', providerSent: true, providerCancel: outcome, mayHaveBeenCharged: charged });
    assert.ok(sentTo.includes('PUT queue.fal.run/fal-ai/wan-25-preview/requests/film-1/cancel'), 'the cancel went to the cancel_url of fal\'s answer');
    await paidJobsDone();
    const polls = sentTo.filter((s) => s.endsWith('/status')).length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sentTo.filter((s) => s.endsWith('/status')).length, polls, 'polling stopped');
    await assertCanceledLeavingNothing(id);
    const [log] = await generations();
    assert.equal((log.metadata as any).canceled.mayHaveBeenCharged, charged);
    assert.equal((log.metadata as any).canceled.providerCancel, outcome);
  });
}

// MARK: - No cancel at the provider: Flimmer stops waiting, and an answer after it is dropped

test('OpenAI (no cancel): an answer that comes after the cancel makes no asset and no file', { skip: noDb }, async () => {
  holdOpenAI = true;
  const id = await start('/ai/generate', picture('gpt-image-2.6-flare'));
  await until('the request to OpenAI', () => held.openai.length === 1);
  const res = await call('DELETE', `/jobs/${id}`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual((await res.json() as Canceled).data, { id, kind: 'image', status: 'canceled', providerSent: true, providerCancel: 'none', mayHaveBeenCharged: true });
  release('openai');   // the late answer
  await paidJobsDone();
  await assertCanceledLeavingNothing(id);
});

test('fal.run (no cancel): a download that finishes after the cancel is removed again; no asset', { skip: noDb }, async () => {
  holdCdn = true;
  const id = await start('/ai/generate', picture('fal-ai/flux/schnell'));
  await until('the download of the result', () => held.cdn.length === 1);
  const res = await call('DELETE', `/jobs/${id}`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json() as Canceled).data.mayHaveBeenCharged, true);
  release('cdn');   // the file arrives after the cancel
  await paidJobsDone();
  await assertCanceledLeavingNothing(id);
  assert.ok(sentTo.includes('POST fal.run/fal-ai/flux/schnell'));
  assert.ok(!sentTo.some((s) => s.includes('/cancel')), 'fal.run has nothing to cancel');
});

// MARK: - Upscale and 3D world (async jobs)

test("an upscale: fal's queue cancel of the request; the job says canceled; no asset, no file", { skip: noDb }, async () => {
  falCancelAnswer = 202;
  const id = await start('/ai/upscale', { imageUrl: STILL, scale: 2, workspaceId: ids.workspace, projectId: ids.project });
  await until('a poll of fal', () => sentTo.some((s) => s.endsWith('/requests/up-1/status')));
  const res = await call('DELETE', `/jobs/${id}`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual((await res.json() as Canceled).data, { id, kind: 'upscale', status: 'canceled', providerSent: true, providerCancel: 'requested', mayHaveBeenCharged: true });
  assert.ok(sentTo.includes('PUT queue.fal.run/fal-ai/esrgan/requests/up-1/cancel'));
  await paidJobsDone();
  const job = await getJob(id);
  assert.equal(job?.status, 'canceled');
  assert.equal((job?.metadata as any).canceled.mayHaveBeenCharged, true);
  const status = await call('GET', `/ai/upscale/${id}/status`);
  assert.equal((await status.json() as { data: { status: string } }).data.status, 'canceled');
  assert.deepEqual(await assetRows(), []);
  assert.deepEqual(jobFiles(), []);
});

test('a 3D world: stopped at its next step, nothing was sent anywhere, no scene file', { skip: noDb }, async () => {
  const before = sceneFiles().length;
  const id = await start('/world3d/generate', { imageUrls: [STILL], workspaceId: ids.workspace, projectId: ids.project });
  const res = await call('DELETE', `/jobs/${id}`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual((await res.json() as Canceled).data, { id, kind: 'world3d', status: 'canceled', providerSent: false, providerCancel: 'none', mayHaveBeenCharged: false });
  await new Promise((r) => setTimeout(r, 900));   // longer than the build's own pauses
  const status = await call('GET', `/world3d/status/${id}`);
  assert.equal((await status.json() as { data: { status: string } }).data.status, 'canceled');
  assert.equal((await getJob(id))?.status, 'canceled');
  assert.equal(sceneFiles().length, before, 'no scene was written');
  assert.deepEqual(sentTo, []);
});

// MARK: - Who, and when

test('a finished job is 409 job_finished; someone else\'s is 404; an unknown id is 404', { skip: noDb }, async () => {
  const id = await start('/ai/generate', picture('gpt-image-2.6-flare'));
  await paidJobsDone();
  const [log] = await generations();
  assert.equal(log.status, 'completed');
  const late = await call('DELETE', `/jobs/${id}`);
  assert.equal(late.status, 409);
  assert.deepEqual(await late.json(), { error: 'The job has already finished (completed); nothing was cancelled.', code: 'job_finished', status: 'completed' });
  assert.equal((await assetRows()).length, 1, 'the finished result is kept');

  holdOpenAI = true;
  const running = await start('/ai/generate', picture('gpt-image-2.6-flare'));
  await until('the request to OpenAI', () => held.openai.length === 1);
  const theirs = await call('DELETE', `/jobs/${running}`, undefined, outsiderToken);
  assert.equal(theirs.status, 404, 'only whoever started a job cancels it');
  assert.equal((await call('DELETE', `/jobs/${randomUUID()}`)).status, 404);
  assert.equal((await call('DELETE', '/jobs/not-a-job')).status, 404);
  release('openai');
  await paidJobsDone();
  const rows = await generations();
  assert.ok(rows.every((r) => r.status === 'completed'), 'the outsider cancelled nothing');
});

test('a row whose job this process no longer runs (a restart) is written canceled, as possibly charged', { skip: noDb }, async () => {
  const [row] = await db.insert(S.generationLog).values({
    workspaceId: ids.workspace, userId: ids.user, provider: 'fal', model: 'fal-ai/wan-25-preview/text-to-video', prompt: 'lost in a restart',
    status: 'processing', projectId: ids.project, metadata: { type: 'video' },
  }).returning();
  const res = await call('DELETE', `/jobs/${row.id}`);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json() as Canceled).data, { id: row.id, kind: 'video', status: 'canceled', providerSent: true, providerCancel: 'none', mayHaveBeenCharged: true });
  const [after] = await generations();
  assert.equal(after.status, 'canceled');
  assert.ok(generatedFiles().every((n) => !n.includes(row.id)));
});
