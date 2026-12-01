/**
 * The workspace's cost figures hold the KNOWN costs only, and say how many completed
 * generations had none (`unpricedGenerations`): a generation whose cost is null in
 * `generation_log` is in no sum and is not counted as 0. Through the real routers, auth and
 * policy on a real database.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No network, no provider.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT']) delete process.env[name];
process.chdir(tempDir('unpriced-costs-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: analyticsRoutes } = await import('../src/routes/analytics.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');

const run = randomUUID().slice(0, 8);
const ids = { anna: randomUUID(), bo: randomUUID(), workspace: randomUUID(), bounded: randomUUID() };
const token = generateAccessToken({ userId: ids.anna, email: `anna-${run}@unpriced.test` });
let base = '';
let server: http.Server | undefined;

async function get(route: string) {
  const res = await fetch(`${base}/api${route}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, `${route}: ${res.status}`);
  return (await res.json() as any).data;
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values([
    { id: ids.anna, email: `anna-${run}@unpriced.test`, passwordHash: 'x', name: 'Anna' },
    { id: ids.bo, email: `bo-${run}@unpriced.test`, passwordHash: 'x', name: 'Bo' },
  ]);
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Unpriced', slug: `unpriced-${run}`, ownerId: ids.anna },
    { id: ids.bounded, name: 'Bounded', slug: `bounded-${run}`, ownerId: ids.anna },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.anna, role: 'owner' }, { workspaceId: ids.workspace, userId: ids.bo, role: 'editor' },
    { workspaceId: ids.bounded, userId: ids.anna, role: 'owner' }, { workspaceId: ids.bounded, userId: ids.bo, role: 'editor' },
  ]);
  // A workspace with costs that are Flimmer's upper bound (a price per megapixel: lib/cost-bound.ts), and one that is not.
  const bounded = (userId: string, model: string, cost: number | null, atMost: boolean) => ({
    workspaceId: ids.bounded, userId, provider: 'fal', model, prompt: 'en hund', cost, status: 'completed',
    metadata: atMost ? { costBound: 'atMost' } : { other: true },
  });
  await db.insert(S.generationLog).values([
    bounded(ids.anna, 'fal-ai/flux/dev', 0.05, true), bounded(ids.anna, 'fal-ai/flux/dev', 0.1, true),
    bounded(ids.bo, 'fal-ai/nano-banana', 0.0398, false), bounded(ids.bo, 'fal-ai/flux/dev', null, true),
  ]);
  const gen = (userId: string, model: string, cost: number | null, status = 'completed') => ({
    workspaceId: ids.workspace, userId, provider: 'fal', model, prompt: 'en katt', cost, status,
  });
  await db.insert(S.generationLog).values([
    gen(ids.anna, 'priced/model', 0.5), gen(ids.anna, 'priced/model', 0.25), gen(ids.anna, 'new/model', null),
    gen(ids.bo, 'new/model', null), gen(ids.bo, 'new/model', null, 'failed'), gen(ids.bo, 'free/model', 0),
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  for (const router of [analyticsRoutes, settingsRoutes]) app.use('/api', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.bounded]));
  await db.delete(S.users).where(inArray(S.users.id, [ids.anna, ids.bo]));
  await (db as any).$client.end();
});

test('the totals are the known costs, and the completed generations without a cost are counted beside them', { skip }, async () => {
  const overview = await get(`/workspaces/${ids.workspace}/analytics/overview`);
  assert.deepEqual([overview.totalGenerations, overview.totalCost, overview.unpricedGenerations], [6, 0.75, 2]);

  const models = await get(`/workspaces/${ids.workspace}/analytics/models`);
  const byModel = Object.fromEntries(models.map((m: any) => [m.model, [m.count, m.totalCost, m.unpricedGenerations]]));
  // A free generation (cost 0) is priced; a failed one without a cost is not "unpriced".
  assert.deepEqual(byModel, { 'priced/model': [2, 0.75, 0], 'new/model': [3, 0, 2], 'free/model': [1, 0, 0] });

  const users = await get(`/workspaces/${ids.workspace}/analytics/users`);
  const byUser = Object.fromEntries(users.map((u: any) => [u.name, [u.count, u.totalCost, u.unpricedGenerations]]));
  assert.deepEqual(byUser, { Anna: [3, 0.75, 1], Bo: [3, 0, 1] });

  const credits = await get(`/workspaces/${ids.workspace}/credits`);
  assert.deepEqual([credits.used, credits.unpricedGenerations], [0.75, 2]);

  const perUser = await get(`/workspaces/${ids.workspace}/costs/per-user`);
  const totals = Object.fromEntries(perUser.users.map((u: any) => [u.userName, [u.totalGenerations, u.totalCost, u.unpricedGenerations]]));
  assert.deepEqual(totals, { Anna: [3, 0.75, 1], Bo: [3, 0, 1] });
});

test('a cost that is Flimmer\'s upper bound is marked "at most", and so is every sum with one in it', { skip }, async () => {
  // Without such rows nothing says it.
  const plain = await get(`/workspaces/${ids.workspace}/analytics/overview`);
  assert.equal(plain.costBound, undefined);

  const overview = await get(`/workspaces/${ids.bounded}/analytics/overview`);
  assert.ok(Math.abs(overview.totalCost - 0.1898) < 1e-6, String(overview.totalCost));
  assert.deepEqual([overview.costBound, overview.atMostGenerations, overview.unpricedGenerations], ['atMost', 2, 1]);

  const models = await get(`/workspaces/${ids.bounded}/analytics/models`);
  const byModel = Object.fromEntries(models.map((m: any) => [m.model, [Math.round(m.totalCost * 1e4) / 1e4, m.costBound ?? null, m.atMostGenerations ?? 0]]));
  assert.deepEqual(byModel, { 'fal-ai/flux/dev': [0.15, 'atMost', 2], 'fal-ai/nano-banana': [0.0398, null, 0] });

  const users = await get(`/workspaces/${ids.bounded}/analytics/users`);
  const byUser = Object.fromEntries(users.map((u: any) => [u.name, u.costBound ?? null]));
  assert.deepEqual(byUser, { Anna: 'atMost', Bo: null }, 'Bo\'s bounded row has no cost: nothing in his sum is a bound');

  const credits = await get(`/workspaces/${ids.bounded}/credits`);
  assert.equal(credits.costBound, 'atMost');
  assert.ok(credits.dailyUsage.every((d: any) => d.costBound === 'atMost'), 'today holds the bounded rows');

  const perUser = await get(`/workspaces/${ids.bounded}/costs/per-user`);
  const anna = perUser.users.find((u: any) => u.userName === 'Anna');
  const bo = perUser.users.find((u: any) => u.userName === 'Bo');
  assert.equal(anna.costBound, 'atMost');
  assert.equal(bo.costBound, undefined);
  assert.deepEqual(anna.models.map((m: any) => [m.model, m.costBound]), [['fal-ai/flux/dev', 'atMost']]);
  assert.ok(perUser.dailyByUser.filter((d: any) => d.userId === ids.anna).every((d: any) => d.costBound === 'atMost'));
});

test('the image route\'s write: costBound is merged into the row\'s metadata, and only for a cost that is the bound', { skip }, async () => {
  const { costBoundSet } = await import('../src/lib/cost-bound.js');
  const [row] = await db.insert(S.generationLog).values({ workspaceId: ids.bounded, userId: ids.anna, provider: 'fal', model: 'fal-ai/qwen-image', prompt: 'x', status: 'processing', metadata: { referenceImageUrls: [] } }).returning();
  try {
    await db.update(S.generationLog).set({ status: 'completed', cost: 0.04, ...costBoundSet('atMost', 0.04) }).where(eq(S.generationLog.id, row.id));
    const [after] = await db.select().from(S.generationLog).where(eq(S.generationLog.id, row.id));
    assert.deepEqual(after.metadata, { referenceImageUrls: [], costBound: 'atMost' });
    assert.deepEqual(costBoundSet(undefined, 0.04), {});
    assert.deepEqual(costBoundSet('atMost', null), {}, 'no cost, no bound');
  } finally { await db.delete(S.generationLog).where(eq(S.generationLog.id, row.id)); }
});
