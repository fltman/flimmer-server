/**
 * A running workflow can be stopped: `POST /api/workflows/execute`
 * registers its `wf-…` id with lib/generation-cancel.ts, so `DELETE /api/jobs/wf-…` cancels it
 * like a picture: the steps that have not started never start, the provider requests that are
 * open are ended, and whatever answers after the cancel becomes no asset and leaves no file. The
 * cancel writes the workflow's row `canceled` (with what is known of the cost) and tells the
 * clients `generation:canceled`.
 *
 * Before fix2 the workflow was not registered: the DELETE answered 404 and every step ran and
 * was paid for.
 *
 * The real routes and the real database (PGlite), against a made-up OpenAI in its documented
 * form whose answers are HELD until the test lets them go (and that ignores the request's
 * signal, as a provider far away does). The key is obviously not a key; nothing leaves the process.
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

const KEYS = { openai: 'not-a-key-openai-0123456789' };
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
const cwd = tempDir('workflow-cancel-db-test');
process.chdir(cwd);
fs.mkdirSync(join(cwd, 'uploads', 'generated'), { recursive: true });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// MARK: - The made-up OpenAI: every picture it is asked for is counted, and held

/** Every picture request, in the order they came. */
const asked: string[] = [];
const outbound: string[] = [];
const held: Array<() => void> = [];
let holding = true;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const releaseAll = () => { for (const go of held.splice(0)) go(); };

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname === '127.0.0.1') return realFetch(input, init);
  const method = String(init.method ?? 'GET').toUpperCase();
  if (target.host === 'api.openai.com') {
    asked.push(`${method} ${target.pathname}`);
    const answer = () => json({ data: [{ b64_json: PNG.toString('base64') }] });
    return holding ? new Promise<Response>((resolve) => { held.push(() => resolve(answer())); }) : answer();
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
const { default: workflowRoutes } = await import('../src/routes/workflows.js');
const { default: jobRoutes } = await import('../src/routes/jobs.js');
const { onPaidJobsChange, paidJobsRunning, resetPaidJobsForTests } = await import('../src/services/paid-jobs.js');
const { UPLOADS_DIR } = await import('../src/services/file-download.js');
const G = await import('../src/lib/generation-cancel.js');
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch({ everyNameIsPublic: true });

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = { user: randomUUID(), other: randomUUID(), workspace: randomUUID(), project: randomUUID() };
const token = generateAccessToken({ userId: ids.user, email: `editor-${run}@workflow-cancel.test` });
const otherToken = generateAccessToken({ userId: ids.other, email: `other-${run}@workflow-cancel.test` });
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
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; asked: ${asked.join(', ')}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const call = (method: string, path: string, body?: Record<string, unknown>, as = token) => fetch(`${base}/api${path}`, {
  method, headers: { Authorization: `Bearer ${as}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
});
const generations = () => db.select().from(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
const assetRows = () => db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
const workflowFiles = () => (fs.existsSync(UPLOADS_DIR) ? listDir(UPLOADS_DIR) : []).filter((name) => name.startsWith('wf-'));

/** Six steps (two batches of three), one picture each, from a made-up model name of OpenAI's. */
const sixSteps = () => ({
  type: 'scene_coverage', sourcePrompt: 'a made-up harbour at dusk', numVariants: 6,
  model: 'gpt-image-2.6-flare', workspaceId: ids.workspace, projectId: ids.project,
});

before(async () => {
  if (noDb) return;
  await db.insert(S.users).values({ id: ids.user, email: `editor-${run}@workflow-cancel.test`, passwordHash: 'x', name: 'Editor of the test' });
  await db.insert(S.users).values({ id: ids.other, email: `other-${run}@workflow-cancel.test`, passwordHash: 'x', name: 'Other member of the test' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'workflow cancel test', slug: `wf-cancel-${run}`, ownerId: ids.user });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.user, role: 'owner' });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.other, role: 'editor' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'workflow cancel', createdById: ids.user });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.user, role: 'owner' });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.other, role: 'editor' });
  for (const [name, value] of Object.entries(KEYS)) await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: `api_key:${name}`, value });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', workflowRoutes);
  app.use('/api', jobRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  // What an earlier test left running (a test that failed) runs to its end unheld.
  holding = false;
  releaseAll();
  await paidJobsDone();
  asked.length = 0; outbound.length = 0; holding = true;
  if (noDb) return;
  await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
  await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  for (const name of workflowFiles()) fs.rmSync(join(UPLOADS_DIR, name));
});

after(async () => {
  holding = false;
  releaseAll();
  await paidJobsDone();
  restorePinned();
  server?.closeAllConnections();
  server?.close();
  if (!noDb) {
    await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceSettings).where(eq(S.workspaceSettings.workspaceId, ids.workspace));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(eq(S.users.id, ids.user));
    await db.delete(S.users).where(eq(S.users.id, ids.other));
  }
  resetPaidJobsForTests();
  G.resetGenerationsForTests();
  globalThis.fetch = realFetch;
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

async function startWorkflow(): Promise<string> {
  const res = await call('POST', '/workflows/execute', sixSteps());
  assert.equal(res.status, 200, await res.clone().text());
  const { workflowId } = (await res.json() as { data: { workflowId: string } }).data;
  assert.match(workflowId, /^wf-/);
  return workflowId;
}

// MARK: - The tests

test('a workflow stopped in its first steps is cancelled: 200, no step after it, no asset, no file', { skip: noDb, timeout: 20_000 }, async () => {
  const id = await startWorkflow();
  await until('the first batch at the provider', () => asked.length === 3);

  const res = await call('DELETE', `/jobs/${id}`);
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { data: Record<string, unknown> };
  // OpenAI has no cancel: Flimmer stops waiting, and the three it was asked for may have been charged.
  assert.deepEqual(body.data, { id, kind: 'workflow', status: 'canceled', providerSent: true, providerCancel: 'none', mayHaveBeenCharged: true });

  // The held answers come after the cancel (the provider ignores the signal): they are dropped.
  releaseAll();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(asked.length, 3, `no step of the second batch was sent: ${asked.join(', ')}`);
  await paidJobsDone();
  assert.deepEqual(await assetRows(), [], 'no asset was made');
  assert.deepEqual(workflowFiles(), [], 'no file of the workflow is left');
  const rows = await generations();
  assert.equal(rows.length, 1, 'one row: the cancelled workflow');
  assert.equal(rows[0].status, 'canceled');
  assert.equal(rows[0].cost, null, 'no cost is counted for a cancelled job');
  assert.equal((rows[0].metadata as any).workflowId, id);
  assert.equal((rows[0].metadata as any).canceled.mayHaveBeenCharged, true);
  assert.deepEqual(outbound, []);
  for (const key of Object.values(KEYS)) assert.ok(!JSON.stringify(rows).includes(key), 'no key in the row');

  // Cancelled once: the second DELETE finds nothing running.
  assert.equal((await call('DELETE', `/jobs/${id}`)).status, 404);
});

test('a workflow stopped between its batches keeps the pictures stored before the stop, and nothing after it', { skip: noDb, timeout: 20_000 }, async () => {
  const id = await startWorkflow();
  await until('the first batch at the provider', () => asked.length === 3);
  releaseAll();
  await until('the second batch at the provider', () => asked.length === 6);
  assert.equal((await assetRows()).length, 3, 'the first batch was stored before the stop');

  const res = await call('DELETE', `/jobs/${id}`);
  assert.equal(res.status, 200, await res.clone().text());
  releaseAll();
  await paidJobsDone();
  assert.equal((await assetRows()).length, 3, 'nothing of the second batch is stored');
  assert.equal(workflowFiles().length, 3, 'only the stored pictures\' files are there');
  const [row] = await generations();
  assert.equal(row.status, 'canceled');
  assert.equal((row.resultAssetIds as string[]).length, 3, 'the row lists what was stored before the stop');
});

test("someone else's workflow is not theirs to stop (404), and a finished one is gone", { skip: noDb, timeout: 20_000 }, async () => {
  holding = false;
  const id = await startWorkflow();
  holding = true;
  // Started by the user, stopped by another member of the workspace: 404, and it runs on.
  const theirs = await startWorkflow();
  await until('the first batch at the provider', () => asked.length >= 3);
  assert.equal((await call('DELETE', `/jobs/${theirs}`, undefined, otherToken)).status, 404);
  holding = false;
  releaseAll();
  await paidJobsDone();
  assert.equal((await call('DELETE', `/jobs/${id}`)).status, 404, 'a finished workflow is no longer running');
  assert.ok((await generations()).every((r) => r.status === 'completed'));
});
