/**
 * A workspace's own reads show a member only the projects they are a member of (the owner's
 * decision; services/project-visibility.ts). Two projects in one workspace: A, where
 * the workspace's editor Maja is a project member, and B, where she is not. Every row of B is
 * marked with the word HEMLIGB (its prompts, its file's name, its transcript, its tag, its model).
 *
 *  - Maja, through the real routers, auth and policy, gets NOTHING of B from any of the reads:
 *    the generation history, a generation of B and its provenance by id, both exports, the
 *    search (file name, prompt and transcript), the tags, the asset library, its search and its
 *    trash, the prompt history, the analytics (overview, models, users) and the activity log.
 *    A list leaves B out, a sum does not count it, by id it is 404 and a filter on B is 404 too;
 *    never a byte of B's text or ids. She still sees A, and what she made of no project (a row
 *    of no project that someone else made is for its maker and the admins:
 *    workspace-row-visibility-db).
 *  - The workspace's admin, who is not a member of B either, and its owner see all of it.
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
process.chdir(tempDir('project-visibility-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js');
const { default: analyticsRoutes } = await import('../src/routes/analytics.js');
const { default: searchRoutes } = await import('../src/routes/search.js');
const { default: promptHistoryRoutes } = await import('../src/routes/prompt-history.js');

const run = randomUUID().slice(0, 8);
const u = () => randomUUID();
const people = { owner: u(), admin: u(), maja: u() };
const workspace = u();
const projectA = u();
const projectB = u();
const ids = {
  genA: u(), genB: u(), genNone: u(), assetA: u(), assetB: u(), assetBTrashed: u(), assetNone: u(),
  promptA: u(), promptB: u(),
};
const SECRET = 'HEMLIGB';
const tokenOf = (userId: string) => generateAccessToken({ userId, email: `${userId.slice(0, 8)}-${run}@visibility.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values(Object.entries(people).map(([name, id]) => ({ id, email: `${id.slice(0, 8)}-${run}@visibility.test`, passwordHash: 'x', name })));
  await db.insert(S.workspaces).values({ id: workspace, name: 'Synlighet', slug: `visibility-${run}`, ownerId: people.owner });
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
  const gen = (id: string, projectId: string | null, word: string, model: string) => ({
    id, workspaceId: workspace, projectId, userId: people.owner, provider: 'test', model, prompt: `En bild av ${word}`,
    status: 'completed', cost: 0.5,
  });
  await db.insert(S.generationLog).values([
    gen(ids.genA, projectA, 'torget', 'test/model-a'),
    gen(ids.genB, projectB, SECRET, `test/model-${SECRET}`),
    { ...gen(ids.genNone, null, 'biblioteket', 'test/model-none'), userId: people.maja }, // of no project: hers (only its maker and the admins see it)
  ] as any);
  const asset = (id: string, projectId: string | null, name: string, extra: Record<string, unknown> = {}) => ({
    id, workspaceId: workspace, projectId, type: 'image', url: `/uploads/${id}.png`, filename: name, mimeType: 'image/png',
    fileSize: 1, createdById: people.owner, metadata: { prompt: `prompt ${name}` }, ...extra,
  });
  await db.insert(S.assets).values([
    asset(ids.assetA, projectA, 'torget.png'),
    asset(ids.assetB, projectB, `${SECRET}.png`),
    asset(ids.assetBTrashed, projectB, `${SECRET}-trash.png`, { deletedAt: new Date() }),
    asset(ids.assetNone, null, 'bibliotek.png', { createdById: people.maja }),
  ] as any);
  await db.insert(S.transcripts).values({ projectId: projectB, assetId: ids.assetB, text: `Hon viskar ordet ${SECRET} och ordet fyrtorn.` } as any);
  await db.insert(S.assetTags).values([{ assetId: ids.assetB, tag: SECRET.toLowerCase(), category: 'custom' }, { assetId: ids.assetA, tag: 'torg', category: 'custom' }]);
  await db.insert(S.promptHistory).values([
    { id: ids.promptA, workspaceId: workspace, projectId: projectA, userId: people.owner, prompt: 'Ett torg i regn', model: 'test/model-a', provider: 'test' },
    { id: ids.promptB, workspaceId: workspace, projectId: projectB, userId: people.owner, prompt: `Ett ${SECRET} i dimma`, model: `test/model-${SECRET}`, provider: 'test' },
  ] as any);
  await db.insert(S.activityLog).values([
    { workspaceId: workspace, userId: people.owner, action: 'created_project', targetType: 'project', targetId: projectB, metadata: { name: `Projekt ${SECRET}` } },
    { workspaceId: workspace, userId: people.owner, action: 'uploaded_asset', targetType: 'asset', targetId: ids.assetB, metadata: { filename: `${SECRET}.png` } },
    { workspaceId: workspace, userId: people.owner, action: 'created_project', targetType: 'project', targetId: projectA, metadata: { name: 'Projekt A' } },
  ] as any);

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', assetRoutes);
  app.use('/api', generationRoutes);
  app.use('/api', analyticsRoutes);
  app.use('/api', searchRoutes);
  app.use('/api', promptHistoryRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace));
  await db.delete(S.users).where(inArray(S.users.id, Object.values(people)));
  await (db as any).$client.end();
});

async function get(path: string, as: string) {
  const res = await fetch(`${base}/api${path}`, { headers: { Authorization: `Bearer ${tokenOf(as)}` } });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* CSV */ }
  return { status: res.status, text, json };
}

const W = () => `/workspaces/${workspace}`;
/** Every read of the workspace, and what it holds of project B for someone who sees it. */
const reads = () => [
  { name: 'generation history', path: `${W()}/generations` },
  { name: 'generation export (JSON)', path: `${W()}/generations/export/json` },
  { name: 'generation export (CSV)', path: `${W()}/generations/export/csv` },
  { name: 'search by file name', path: `${W()}/search?q=${SECRET}` },
  { name: 'search by transcript', path: `${W()}/search?q=fyrtorn` },
  { name: 'search, everything', path: `${W()}/search` },
  { name: 'tags', path: `${W()}/tags` },
  { name: 'asset library', path: `${W()}/assets` },
  { name: 'asset library, searched', path: `${W()}/assets?q=${SECRET.toLowerCase()}` },
  { name: 'asset search', path: `${W()}/assets/search?q=${SECRET}` },
  { name: 'asset trash', path: `${W()}/assets/trash` },
  { name: 'prompt history', path: `${W()}/prompt-history` },
  { name: 'analytics: models', path: `${W()}/analytics/models` },
  { name: 'activity log', path: `${W()}/activity` },
];
const ofB = [SECRET, SECRET.toLowerCase(), projectB, ids.genB, ids.assetB, ids.assetBTrashed, ids.promptB];
const holdsB = (text: string) => ofB.some((s) => text.includes(s));

test('a workspace editor who is not in project B gets nothing of B from any of the workspace\'s reads', { skip }, async () => {
  for (const r of reads()) {
    const answer = await get(r.path, people.maja);
    assert.equal(answer.status, 200, `${r.name}: ${answer.text}`);
    assert.ok(!holdsB(answer.text), `${r.name} shows Maja something of project B: ${answer.text}`);
  }
  // By id: not found; a filter on B: the same 404 (the policy); never data.
  for (const path of [`/generations/${ids.genB}`, `/generations/${ids.genB}/provenance`]) {
    const answer = await get(path, people.maja);
    assert.equal(answer.status, 404, `${path}: ${answer.text}`);
    assert.ok(!holdsB(answer.text), answer.text);
  }
  const filtered = await get(`${W()}/assets?projectId=${projectB}`, people.maja);
  assert.equal(filtered.status, 404, filtered.text);
  assert.ok(!holdsB(filtered.text), filtered.text);

  // The sums count A and what belongs to no project, not B.
  const overview = await get(`${W()}/analytics/overview`, people.maja);
  assert.equal(overview.status, 200, overview.text);
  assert.equal(overview.json.data.totalGenerations, 2);
  assert.equal(overview.json.data.totalCost, 1);
  assert.equal(overview.json.data.totalAssets, 2);
  const users = await get(`${W()}/analytics/users`, people.maja);
  assert.equal(users.status, 200, users.text);
  // Who spent what: an editor sees only her own row.
  assert.deepEqual(users.json.data.map((r: any) => [r.userId, r.count]), [[people.maja, 1]]);
});

test('she still sees project A and what she made of no project', { skip }, async () => {
  const history = await get(`${W()}/generations`, people.maja);
  assert.deepEqual(history.json.data.map((g: any) => g.id).sort(), [ids.genA, ids.genNone].sort());
  const library = await get(`${W()}/assets`, people.maja);
  assert.deepEqual(library.json.data.map((a: any) => a.id).sort(), [ids.assetA, ids.assetNone].sort());
  assert.equal((await get(`/generations/${ids.genA}`, people.maja)).status, 200);
  const prompts = await get(`${W()}/prompt-history`, people.maja);
  assert.ok(prompts.text.includes(ids.promptA), prompts.text);
  const activity = await get(`${W()}/activity`, people.maja);
  assert.ok(activity.text.includes(projectA), activity.text);
});

test('the workspace\'s admin (not in B either) and its owner see everything of B', { skip }, async () => {
  for (const who of [people.admin, people.owner]) {
    for (const r of reads()) {
      const answer = await get(r.path, who);
      assert.equal(answer.status, 200, `${r.name}: ${answer.text}`);
      if (r.path.endsWith('/search')) continue; // the list without a word holds file names only (no project of its own to name)
      assert.ok(holdsB(answer.text), `${r.name} does not show the ${who === people.admin ? 'admin' : 'owner'} project B: ${answer.text}`);
    }
    assert.equal((await get(`/generations/${ids.genB}`, who)).status, 200);
    assert.equal((await get(`/generations/${ids.genB}/provenance`, who)).status, 200);
    const overview = await get(`${W()}/analytics/overview`, who);
    assert.equal(overview.json.data.totalGenerations, 3);
    assert.equal(overview.json.data.totalAssets, 3);
  }
});
