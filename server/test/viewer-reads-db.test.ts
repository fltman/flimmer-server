/**
 * What a READER, an EDITOR and an ADMINISTRATOR are given by the reads that changed on 2026-11-16
 * (the rows of the reader table that moved), through the real routers, auth and policy:
 *
 *  - `GET /workspaces/:id/costs/per-user` and `GET /workspaces/:id/analytics/users`: refused for
 *    a reader (403 `read_only`), by the policy and again by the route itself;
 *  - `GET /workspaces/:id/custom-models`: a reader gets no `baseUrl` and `****` for the key;
 *  - `GET /workspaces/:id/settings` and `GET /projects/:id/members`: names for everyone, the
 *    e-mail addresses only for an administrator (and one's own);
 *  - the activity log and the per-user numbers: no addresses for an editor.
 *
 * Every key and address is MADE UP. Needs a SEPARATE test database (never `videoproducer`);
 * without TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No network.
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
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT', 'SETTINGS_ENCRYPTION_KEY']) delete process.env[name];
process.chdir(tempDir('viewer-reads-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { inArray, eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');
const { default: analyticsRoutes } = await import('../src/routes/analytics.js');
const { default: customModelRoutes } = await import('../src/routes/custom-models.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');

const run = randomUUID().slice(0, 8);
const people = ['owner', 'admin', 'editor', 'viewer'] as const;
type Who = typeof people[number];
const ids = { ...Object.fromEntries(people.map((who) => [who, randomUUID()])) as Record<Who, string>, workspace: randomUUID(), project: randomUUID() };
const mail = (who: Who) => `${who}-${run}@viewer-reads.test`;
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: mail(who) });
const KEY = 'sk-made-up-0123456789abcdef';
const BASE_URL = 'https://models.example.test/v1';
let base = '';
let server: http.Server | undefined;

async function get(path_: string, who: Who, router = '/api') {
  const res = await fetch(base + router + path_, { headers: { Authorization: `Bearer ${token(who)}` } });
  return { status: res.status, json: await res.json().catch(() => null) as any, text: '' };
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values(people.map((who) => ({ id: ids[who], email: mail(who), passwordHash: 'x', name: `Name ${who}` })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Reads', slug: `reads-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values(people.map((who) => ({ workspaceId: ids.workspace, userId: ids[who], role: who })));
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Projekt', createdById: ids.owner });
  await db.insert(S.projectMembers).values(people.map((who) => ({ projectId: ids.project, userId: ids[who], role: who === 'owner' ? 'owner' as const : who === 'viewer' ? 'viewer' as const : 'editor' as const })));
  await db.insert(S.customModels).values({ workspaceId: ids.workspace, name: 'Egen', modelId: 'made-up-model', baseUrl: BASE_URL, apiKey: KEY, type: 'image' });
  await db.insert(S.generationLog).values(people.map((who) => ({ workspaceId: ids.workspace, projectId: ids.project, userId: ids[who], prompt: 'p', model: 'm', provider: 'made-up', status: 'completed' as const, cost: 1 })) as any);
  await db.insert(S.activityLog).values({ workspaceId: ids.workspace, projectId: ids.project, userId: ids.owner, action: 'project.created', targetType: 'project', targetId: ids.project } as any);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  for (const router of [settingsRoutes, analyticsRoutes, customModelRoutes, projectRoutes]) app.use('/api', router);
  // The same routers WITHOUT the policy in front: what the route itself answers.
  for (const router of [settingsRoutes, analyticsRoutes]) app.use('/bare', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server?.closeAllConnections(); server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.users).where(inArray(S.users.id, people.map((who) => ids[who])));
});

const W = () => `/workspaces/${ids.workspace}`;

for (const route of ['/costs/per-user', '/analytics/users']) {
  test(`a reader is refused ${route}: by the policy, and by the route on its own`, { skip }, async () => {
    for (const mount of ['/api', '/bare']) {
      const r = await get(W() + route, 'viewer', mount);
      assert.equal(r.status, 403, `${mount}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.code, 'read_only');
      assert.equal(r.json.role, 'viewer');
      assert.ok(!JSON.stringify(r.json).includes('@'), 'no address in a refusal');
    }
    for (const who of ['editor', 'admin', 'owner'] as const) assert.equal((await get(W() + route, who)).status, 200, who);
  });
}

test('per-user costs and analytics: an editor gets their own row with their address; an administrator gets everyone\'s', { skip }, async () => {
  // What each person spent is the owner's and admins' to see; an editor sees their own.
  const costs = await get(W() + '/costs/per-user', 'editor');
  const users = costs.json.data.users as any[];
  assert.deepEqual(users.map((u) => [u.userId, u.userEmail]), [[ids.editor, mail('editor')]]);
  assert.ok(users[0].userName, 'the name is there');
  const analytics = await get(W() + '/analytics/users', 'editor');
  assert.ok((analytics.json.data as any[]).every((u) => u.userId === ids.editor), JSON.stringify(analytics.json));
  const asAdmin = await get(W() + '/costs/per-user', 'admin');
  assert.deepEqual((asAdmin.json.data.users as any[]).map((u) => u.userEmail).sort(), people.map(mail).sort());
  assert.deepEqual(((await get(W() + '/analytics/users', 'owner')).json.data as any[]).map((u) => u.email).sort(), people.map(mail).sort());
});

test('custom models: a reader gets no baseUrl and no character of the key; an editor the address and no character either', { skip }, async () => {
  const asReader = await get(W() + '/custom-models', 'viewer');
  assert.equal(asReader.status, 200);
  const [model] = asReader.json.data;
  assert.equal(model.name, 'Egen');
  assert.ok(!('baseUrl' in model), `a reader was given ${model.baseUrl}`);
  assert.equal(model.apiKeyMasked, '****');
  assert.ok(!JSON.stringify(asReader.json).includes('example.test'));
  const asEditor = (await get(W() + '/custom-models', 'editor')).json.data[0];
  assert.equal(asEditor.baseUrl, BASE_URL);
  assert.equal(asEditor.apiKeyMasked, '****', 'an editor sees that a key is set and nothing of it');
  assert.equal((await get(W() + '/custom-models', 'admin')).json.data[0].apiKeyMasked, 'sk-m...cdef');
  for (const who of people) assert.ok(!JSON.stringify((await get(W() + '/custom-models', who)).json).includes(KEY), who);
});

test('the workspace member list: names for everyone, addresses for an administrator and one\'s own', { skip }, async () => {
  for (const who of ['viewer', 'editor'] as const) {
    const members = (await get(W() + '/settings', who)).json.data.members as any[];
    assert.equal(members.length, 4);
    for (const m of members) {
      assert.ok(m.userName && m.role, 'name and role');
      if (m.userId === ids[who]) assert.equal(m.userEmail, mail(who));
      else assert.ok(!('userEmail' in m), `${who} was given ${m.userEmail}`);
    }
  }
  for (const who of ['admin', 'owner'] as const) {
    const members = (await get(W() + '/settings', who)).json.data.members as any[];
    assert.deepEqual(members.map((m) => m.userEmail).sort(), people.map(mail).sort(), who);
  }
});

test('the project member list: addresses for the project\'s owner and the workspace\'s administrators', { skip }, async () => {
  for (const who of ['viewer', 'editor'] as const) {
    const members = (await get(`/projects/${ids.project}/members`, who)).json.data as any[];
    assert.equal(members.length, 4);
    for (const m of members) {
      assert.ok(m.user.name);
      if (m.user.id === ids[who]) assert.equal(m.user.email, mail(who));
      else assert.ok(!('email' in m.user), `${who} was given ${m.user.email}`);
    }
  }
  // `admin` is an editor of the project and an administrator of the workspace.
  for (const who of ['admin', 'owner'] as const) {
    const members = (await get(`/projects/${ids.project}/members`, who)).json.data as any[];
    assert.deepEqual(members.map((m) => m.user.email).sort(), people.map(mail).sort(), who);
  }
});

test('the activity log: no address for a reader or an editor', { skip }, async () => {
  for (const who of ['viewer', 'editor'] as const) {
    const rows = (await get(W() + '/activity', who)).json.data as any[];
    assert.equal(rows.length, 1);
    assert.ok(rows[0].userName);
    assert.ok(!('userEmail' in rows[0]), who);
  }
  assert.equal((await get(W() + '/activity', 'admin')).json.data[0].userEmail, mail('owner'));
});
