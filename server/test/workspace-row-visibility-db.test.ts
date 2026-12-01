/**
 * Reads by id follow the same rule as the workspace's lists (points P1–P3 below;
 * services/project-visibility.ts and `reachesRow` in services/access.ts):
 *
 *  P1  An editor of the workspace, Maja, is a member of project A and not of project B. Every
 *      id of B that a route under the workspace reads by id (an asset, its thumbnail, its
 *      versions, its comments, the asset looked up by its address, a generation and its
 *      provenance, an upscale job) is 404 for her, never data; so is a write naming it (a tag,
 *      the trash, a bulk tag, a prompt's favorite). A list that hides B while a read by id
 *      shows it would be a leak; this fails on the routes before this rule.
 *  P2  A row of no project is seen by the one who made it and by the workspace's owner and
 *      admins: Maja sees her own asset, generation and prompt of no project, never the owner's
 *      (not in a list, 404 by id); the admin sees both. What is shared with the whole workspace
 *      (its settings, enabled models, custom models, export presets) every member reads.
 *  P3  Credits and costs per person: Maja sees her own (the credits' `used` and history, the
 *      costs per user, the analytics per user), the owner and admin everyone's. Notifications
 *      are the recipient's alone: Maja lists only hers and cannot mark or delete the owner's.
 *
 * Against the embedded database (`npm run test:bare`) or a SEPARATE test database (never
 * `videoproducer`); skipped without either.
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
process.chdir(tempDir('row-visibility-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { createJob } = await import('../src/services/jobs.js');
const { getUserNotifications } = await import('../src/services/notifications.js');
const routers = await Promise.all([
  '../src/routes/assets.js', '../src/routes/generation/index.js', '../src/routes/analytics.js', '../src/routes/search.js',
  '../src/routes/prompt-history.js', '../src/routes/asset-versions.js', '../src/routes/comments.js', '../src/routes/settings.js',
  '../src/routes/notifications.js', '../src/routes/upscale.js', '../src/routes/export-presets.js', '../src/routes/custom-models.js',
].map(async (file) => (await import(file)).default));

const run = randomUUID().slice(0, 8);
const u = () => randomUUID();
const people = { owner: u(), admin: u(), maja: u() };
const workspace = u();
const projectA = u();
const projectB = u();
const ids = {
  assetA: u(), assetB: u(), assetOwnersOwn: u(), assetMajasOwn: u(),
  genA: u(), genB: u(), genOwnersOwn: u(), genMajasOwn: u(),
  promptB: u(), promptOwnersOwn: u(), promptMajasOwn: u(),
  versionB: u(), commentB: u(), jobB: u(),
  noteOwner: u(), noteMaja: u(),
};
const SECRET = 'HEMLIGB';
const OWNERS = 'AGARENSEGEN';
const emailOf = (id: string) => `${id.slice(0, 8)}-${run}@row-visibility.test`;
const tokenOf = (userId: string) => generateAccessToken({ userId, email: emailOf(userId) });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values(Object.entries(people).map(([name, id]) => ({ id, email: emailOf(id), passwordHash: 'x', name })));
  await db.insert(S.workspaces).values({ id: workspace, name: 'Radsynlighet', slug: `row-visibility-${run}`, ownerId: people.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: workspace, userId: people.owner, role: 'owner' },
    { workspaceId: workspace, userId: people.admin, role: 'admin' },
    { workspaceId: workspace, userId: people.maja, role: 'editor' },
  ]);
  await db.insert(S.projects).values([
    { id: projectA, workspaceId: workspace, name: 'Projekt A', createdById: people.owner },
    { id: projectB, workspaceId: workspace, name: `Projekt ${SECRET}`, createdById: people.owner },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: projectA, userId: people.owner, role: 'owner' },
    { projectId: projectA, userId: people.maja, role: 'editor' },
    { projectId: projectB, userId: people.owner, role: 'owner' },
  ]);
  const asset = (id: string, projectId: string | null, name: string, by: string) => ({
    id, workspaceId: workspace, projectId, type: 'image', url: `/uploads/${id}.png`, filename: name, mimeType: 'image/png',
    fileSize: 1, createdById: by, metadata: { prompt: `prompt ${name}` },
  });
  await db.insert(S.assets).values([
    asset(ids.assetA, projectA, 'torget.png', people.owner),
    asset(ids.assetB, projectB, `${SECRET}.png`, people.owner),
    asset(ids.assetOwnersOwn, null, `${OWNERS}.png`, people.owner),
    asset(ids.assetMajasOwn, null, 'majas.png', people.maja),
  ] as any);
  await db.insert(S.assetVersions).values({ id: ids.versionB, assetId: ids.assetB, version: 1, url: `/uploads/${ids.assetB}-v1.png`, width: 1, height: 1, metadata: { note: SECRET } } as any);
  await db.insert(S.comments).values({ id: ids.commentB, targetType: 'asset', targetId: ids.assetB, userId: people.owner, content: `En kommentar om ${SECRET}` } as any);
  const gen = (id: string, projectId: string | null, word: string, by: string, cost: number) => ({
    id, workspaceId: workspace, projectId, userId: by, provider: 'test', model: `test/model-${word}`, prompt: `En bild av ${word}`,
    status: 'completed', cost,
  });
  await db.insert(S.generationLog).values([
    gen(ids.genA, projectA, 'torget', people.owner, 0.5),
    gen(ids.genB, projectB, SECRET, people.owner, 0.5),
    gen(ids.genOwnersOwn, null, OWNERS, people.owner, 2),
    gen(ids.genMajasOwn, null, 'maja', people.maja, 0.25),
  ] as any);
  const prompt = (id: string, projectId: string | null, word: string, by: string) => ({
    id, workspaceId: workspace, projectId, userId: by, prompt: `Ett ${word} i dimma`, model: 'test/model', provider: 'test',
  });
  await db.insert(S.promptHistory).values([
    prompt(ids.promptB, projectB, SECRET, people.owner),
    prompt(ids.promptOwnersOwn, null, OWNERS, people.owner),
    prompt(ids.promptMajasOwn, null, 'majas', people.maja),
  ] as any);
  await createJob({ id: ids.jobB, kind: 'upscale', workspaceId: workspace, projectId: projectB, userId: people.owner, metadata: { note: SECRET } });
  await db.insert(S.notifications).values([
    { id: ids.noteOwner, userId: people.owner, workspaceId: workspace, type: 'comment', title: `Till ägaren ${SECRET}`, message: SECRET },
    { id: ids.noteMaja, userId: people.maja, workspaceId: workspace, type: 'comment', title: 'Till Maja', message: 'hej' },
  ] as any);

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  for (const router of routers) app.use('/api', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.notifications).where(eq(S.notifications.workspaceId, workspace));
  await db.delete(S.asyncJobs).where(eq(S.asyncJobs.workspaceId, workspace));
  await db.delete(S.comments).where(eq(S.comments.id, ids.commentB));
  await db.delete(S.assetVersions).where(eq(S.assetVersions.id, ids.versionB));
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace));
  await db.delete(S.users).where(inArray(S.users.id, Object.values(people)));
  await (db as any).$client.end();
});

async function call(method: string, path: string, as: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${tokenOf(as)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
}
const get = (path: string, as: string) => call('GET', path, as);
const W = () => `/workspaces/${workspace}`;
const enc = encodeURIComponent;

const ofB = () => [SECRET, SECRET.toLowerCase(), projectB, ids.assetB, ids.genB, ids.promptB, ids.versionB, ids.commentB, ids.jobB];
const holds = (text: string, words: string[]) => words.filter((w) => text.includes(w));

/** Every read by id of something in project B. */
const readsOfB = () => [
  `/assets/${ids.assetB}`,
  `/assets/${ids.assetB}/thumbnail`,
  `/assets/${ids.assetB}/versions`,
  `/assets/${ids.assetB}/versions/compare?a=${ids.versionB}&b=${ids.versionB}`,
  `/assets/lookup?url=${enc(`/uploads/${ids.assetB}.png`)}`,
  `/assets/of-url?url=${enc(`/uploads/${ids.assetB}-v1.png`)}`,
  `/comments?targetType=asset&targetId=${ids.assetB}`,
  `/generations/${ids.genB}`,
  `/generations/${ids.genB}/provenance`,
  `/ai/upscale/${ids.jobB}/status`,
];
/** Writes naming something in B (each would change it if it got through). */
const writesOfB = () => [
  ['POST', `/assets/${ids.assetB}/tags`, { tags: ['maja'] }],
  ['DELETE', `/assets/${ids.assetB}`, undefined],
  ['PATCH', `/assets/${ids.assetB}/project`, { projectId: projectA }],
  ['POST', '/assets/bulk-tag', { assetIds: [ids.assetB], tags: ['maja'] }],
  ['POST', `/prompt-history/${ids.promptB}/favorite`, undefined],
] as const;

test('P1: every read by id of project B is 404 for a workspace editor who is not in B, and never data', { skip }, async () => {
  for (const path of readsOfB()) {
    const answer = await get(path, people.maja);
    assert.equal(answer.status, 404, `${path}: ${answer.status} ${answer.text}`);
    assert.deepEqual(holds(answer.text, ofB()), [], `${path} tells Maja something of B: ${answer.text}`);
  }
  for (const [method, path, body] of writesOfB()) {
    const answer = await call(method, path, people.maja, body);
    assert.equal(answer.status, 404, `${method} ${path}: ${answer.status} ${answer.text}`);
    assert.deepEqual(holds(answer.text, ofB()), [], `${method} ${path}: ${answer.text}`);
  }
  // Nothing of B was changed by the refused writes.
  const [b] = await db.select().from(S.assets).where(eq(S.assets.id, ids.assetB));
  assert.equal(b.projectId, projectB);
  assert.equal(b.deletedAt, null);
  assert.deepEqual(await db.select().from(S.assetTags).where(eq(S.assetTags.assetId, ids.assetB)), []);
});

test('P1: the same reads of project A answer her, and the owner and the admin (not in B) read B', { skip }, async () => {
  assert.equal((await get(`/assets/${ids.assetA}`, people.maja)).status, 200);
  assert.equal((await get(`/generations/${ids.genA}`, people.maja)).status, 200);
  assert.equal((await get(`/assets/lookup?url=${enc(`/uploads/${ids.assetA}.png`)}`, people.maja)).status, 200);
  for (const who of [people.owner, people.admin]) {
    for (const path of readsOfB()) {
      if (path.includes('/thumbnail')) continue; // no file on disk: its own answer, not the rule's
      const answer = await get(path, who);
      assert.equal(answer.status, 200, `${path} as ${who === people.owner ? 'owner' : 'admin'}: ${answer.text}`);
    }
  }
});

test('P2: a row of no project is seen by the one who made it and by the owner and admins, not by another editor', { skip }, async () => {
  // By id.
  for (const path of [`/assets/${ids.assetOwnersOwn}`, `/generations/${ids.genOwnersOwn}`]) {
    const answer = await get(path, people.maja);
    assert.equal(answer.status, 404, `${path}: ${answer.text}`);
    assert.ok(!answer.text.includes(OWNERS), answer.text);
    assert.equal((await get(path, people.admin)).status, 200, `${path} as admin`);
  }
  assert.equal((await call('POST', `/prompt-history/${ids.promptOwnersOwn}/favorite`, people.maja)).status, 404);
  for (const path of [`/assets/${ids.assetMajasOwn}`, `/generations/${ids.genMajasOwn}`]) {
    assert.equal((await get(path, people.maja)).status, 200, `${path}: her own`);
  }
  // In the lists.
  for (const path of [`${W()}/assets`, `${W()}/generations`, `${W()}/prompt-history`, `${W()}/search?q=${OWNERS}`, `${W()}/assets/search?q=${OWNERS}`]) {
    const mine = await get(path, people.maja);
    assert.equal(mine.status, 200, `${path}: ${mine.text}`);
    assert.ok(!mine.text.includes(OWNERS) && !mine.text.includes(ids.assetOwnersOwn), `${path} shows Maja the owner's row of no project: ${mine.text}`);
    const admins = await get(path, people.admin);
    assert.ok(admins.text.includes(OWNERS) || admins.text.includes(ids.assetOwnersOwn), `${path} hides the owner's row from the admin: ${admins.text}`);
  }
  const library = await get(`${W()}/assets`, people.maja);
  assert.deepEqual(library.json.data.map((a: any) => a.id).sort(), [ids.assetA, ids.assetMajasOwn].sort());
  const prompts = await get(`${W()}/prompt-history`, people.maja);
  assert.ok(prompts.text.includes(ids.promptMajasOwn), prompts.text);
  // What is shared with the whole workspace on purpose: every member reads it.
  for (const path of [`${W()}/settings`, `${W()}/models/enabled`, `${W()}/custom-models`, `${W()}/export-presets`]) {
    assert.equal((await get(path, people.maja)).status, 200, path);
  }
});

test('P3: credits and costs per person: an editor sees her own, the owner and the admin everyone\'s', { skip }, async () => {
  // A credit allocation to each of Maja and the admin.
  for (const userId of [people.maja, people.admin]) {
    assert.equal((await call('POST', `${W()}/credits/allocate`, people.owner, { userId, amount: 5 })).status, 200);
  }
  const hers = await get(`${W()}/credits`, people.maja);
  assert.equal(hers.status, 200, hers.text);
  assert.equal(hers.json.data.scope, 'own');
  assert.equal(hers.json.data.used, 0.25);
  assert.deepEqual(hers.json.data.history.map((h: any) => h.userId), [people.maja]);
  assert.equal(hers.json.data.dailyUsage.reduce((n: number, d: any) => n + d.count, 0), 1);
  for (const who of [people.owner, people.admin]) {
    const all = await get(`${W()}/credits`, who);
    assert.equal(all.json.data.scope, 'everyone');
    assert.equal(all.json.data.used, 3.25);
    assert.deepEqual(all.json.data.history.map((h: any) => h.userId).sort(), [people.maja, people.admin].sort());
  }

  const costs = await get(`${W()}/costs/per-user`, people.maja);
  assert.equal(costs.status, 200, costs.text);
  assert.deepEqual(costs.json.data.users.map((r: any) => r.userId), [people.maja]);
  assert.ok(costs.json.data.dailyByUser.every((d: any) => d.userId === people.maja), costs.text);
  assert.ok(!costs.text.includes(people.owner) && !costs.text.includes(OWNERS) && !costs.text.includes(SECRET), costs.text);
  const allCosts = await get(`${W()}/costs/per-user`, people.admin);
  assert.deepEqual(allCosts.json.data.users.map((r: any) => r.userId).sort(), [people.owner, people.maja].sort());

  const analytics = await get(`${W()}/analytics/users`, people.maja);
  assert.equal(analytics.status, 200, analytics.text);
  assert.deepEqual(analytics.json.data.map((r: any) => [r.userId, r.count]), [[people.maja, 1]]);
  const allAnalytics = await get(`${W()}/analytics/users`, people.owner);
  assert.deepEqual(allAnalytics.json.data.map((r: any) => r.userId).sort(), [people.owner, people.maja].sort());
});

test('P3: a notification is its recipient\'s alone', { skip }, async () => {
  const hers = await get(`${W()}/notifications`, people.maja);
  assert.equal(hers.status, 200, hers.text);
  assert.deepEqual(hers.json.data.map((n: any) => n.id), [ids.noteMaja]);
  assert.ok(!hers.text.includes(SECRET), hers.text);
  assert.equal((await call('POST', `/notifications/${ids.noteOwner}/read`, people.maja)).status, 404);
  assert.equal((await call('DELETE', `/notifications/${ids.noteOwner}`, people.maja)).status, 404);
  assert.equal((await call('POST', '/notifications/read-all', people.maja, { workspaceId: workspace })).status, 200);
  const owners = await getUserNotifications(people.owner, workspace);
  assert.deepEqual(owners.map((n) => [n.id, n.read]), [[ids.noteOwner, false]]);
  // Even the workspace's owner does not read another person's notifications.
  const ownerList = await get(`${W()}/notifications`, people.owner);
  assert.deepEqual(ownerList.json.data.map((n: any) => n.id), [ids.noteOwner]);
});
