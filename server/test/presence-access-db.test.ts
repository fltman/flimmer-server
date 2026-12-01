/**
 * Presence says where in a project someone is only to that project's members: before, every member of the workspace got `currentPage:
 * "project:<id>"` and the project's name in `presence:update` and GET …/presence, also an editor of
 * the workspace who is not in the project. Now each client gets the list as its user may see it:
 * anybody outside the project sees `currentPage: "workspace"` and no label. The memberships are
 * read at each heartbeat and each GET, so a member taken out of the project stops seeing it at once.
 *
 * A real server on 127.0.0.1 (auth, policy, the presence and project routes, the event socket) on
 * PGlite under `test:bare` (or a SEPARATE `TEST_DATABASE_URL`, never `videoproducer`); accounts of
 * its own; no provider; the network is forbidden.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { forbidNetwork } from './helpers/no-network.js';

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
delete process.env.COMFYUI_WS_URL;
const network = forbidNetwork();
after(() => network.restore());

const { default: express } = await import('express');
const { WebSocket } = await import('ws');
const { randomUUID } = await import('node:crypto');
const { and, eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: presenceRoutes } = await import('../src/routes/presence.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { setupEventWebSocket, broadcastToWorkspace } = await import('../src/services/ws-broadcast.js');
const { removePresence } = await import('../src/services/presence.js');

const run = randomUUID().slice(0, 8);
const people = { anna: randomUUID(), carol: randomUUID(), erin: randomUUID() };
type Who = keyof typeof people;
const W = randomUUID();
const P = randomUUID();
const NAME = `Hemligt projekt ${run}`;
const token = (who: Who) => generateAccessToken({ userId: people[who], email: `${who}-${run}@presence.test` });
let base = '';
let server: http.Server | undefined;
const open: InstanceType<typeof WebSocket>[] = [];

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((Object.keys(people) as Who[]).map((who) => ({ id: people[who], email: `${who}-${run}@presence.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: W, name: 'Presence', slug: `presence-${run}`, ownerId: people.anna });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: W, userId: people.anna, role: 'owner' },
    { workspaceId: W, userId: people.carol, role: 'editor' },
    { workspaceId: W, userId: people.erin, role: 'editor' },
  ]);
  await db.insert(S.projects).values({ id: P, workspaceId: W, name: NAME, createdById: people.anna });
  await db.insert(S.projectMembers).values([
    { projectId: P, userId: people.anna, role: 'owner' },
    { projectId: P, userId: people.erin, role: 'editor' },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', presenceRoutes, projectRoutes);
  server = http.createServer(app);
  setupEventWebSocket(server);
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const ws of open) ws.terminate();
  server?.closeAllConnections();
  server?.close();
  for (const id of Object.values(people)) removePresence(id);
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, W));
  await db.delete(S.users).where(inArray(S.users.id, Object.values(people)));
});

async function call(who: Who, method: string, route: string, body?: unknown) {
  const res = await fetch(base + '/api' + route, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(who)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text || 'null') };
}

/** Waits until `read` gives something. No time limit of its own: the runner's is the limit. */
async function eventually<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A client on the event socket, subscribed to the workspace (known by a probe that reached it). */
async function listen(who: Who) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/events?token=${token(who)}&workspaceId=${W}`);
  open.push(ws);
  const raw: string[] = [];
  ws.on('message', (data) => raw.push(data.toString()));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const probe = `probe-${randomUUID()}`;
  await eventually(() => { broadcastToWorkspace(W, { type: probe }); return raw.some((m) => m.includes(probe)) ? true : undefined; });
  return {
    raw,
    /** The next `presence:update` after `from` frames, as text and parsed. */
    async update(from: number) {
      const text = await eventually(() => raw.slice(from).find((m) => JSON.parse(m).type === 'presence:update'));
      return { text, users: JSON.parse(text).payload.users as any[] };
    },
  };
}

const annaIn = { workspaceId: W, currentPage: `project:${P}`, currentPageLabel: NAME, userName: 'Anna' };
const annaOf = (users: any[]) => users.find((u) => u.userId === people.anna);

test('a page in a project, and its name, go only to the project\'s members, in the event and the GET, and stop at once for a member taken out', { skip }, async () => {
  const carol = await listen('carol');
  const erin = await listen('erin');
  const fromCarol = carol.raw.length, fromErin = erin.raw.length;
  const own = await call('anna', 'POST', '/presence/heartbeat', annaIn);
  assert.equal(own.status, 200, own.text);
  assert.equal(annaOf(own.json.data).currentPage, `project:${P}`, 'one\'s own entry is as it is');

  // Carol is an editor of the workspace, not in the project: neither its id nor its name.
  const toCarol = await carol.update(fromCarol);
  assert.deepEqual([annaOf(toCarol.users).currentPage, 'currentPageLabel' in annaOf(toCarol.users)], ['workspace', false]);
  assert.ok(!toCarol.text.includes(P) && !toCarol.text.includes(NAME), toCarol.text);
  const carolGet = await call('carol', 'GET', `/workspaces/${W}/presence`);
  assert.equal(carolGet.status, 200);
  assert.ok(!carolGet.text.includes(P) && !carolGet.text.includes(NAME), carolGet.text);
  assert.equal(annaOf(carolGet.json.data).currentPage, 'workspace');
  // Erin is in the project: she sees where Anna is.
  const toErin = await erin.update(fromErin);
  assert.deepEqual([annaOf(toErin.users).currentPage, annaOf(toErin.users).currentPageLabel], [`project:${P}`, NAME]);
  assert.equal(annaOf((await call('erin', 'GET', `/workspaces/${W}/presence`)).json.data).currentPageLabel, NAME);

  // Erin is taken out of the project: the next GET and the next update no longer say it.
  const [row] = await db.select({ id: S.projectMembers.id }).from(S.projectMembers)
    .where(and(eq(S.projectMembers.projectId, P), eq(S.projectMembers.userId, people.erin)));
  assert.equal((await call('anna', 'DELETE', `/projects/${P}/members/${row.id}`)).status, 200);
  const after = await call('erin', 'GET', `/workspaces/${W}/presence`);
  assert.ok(!after.text.includes(P) && !after.text.includes(NAME), after.text);
  const fromAfter = erin.raw.length;
  await call('anna', 'POST', '/presence/heartbeat', annaIn);
  const later = await erin.update(fromAfter);
  assert.equal(annaOf(later.users).currentPage, 'workspace');
  assert.ok(!later.text.includes(NAME));
  network.assertUntouched();
});
