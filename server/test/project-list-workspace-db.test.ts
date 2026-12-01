/**
 * GET /workspaces/:workspaceId/projects lists the caller's projects IN THAT WORKSPACE.
 * It used to ignore the workspace in the path and list every project the caller is a member of,
 * in every workspace, and the app filtered the list itself.
 *
 * Two workspaces: in A, Ulla is an editor of the workspace and of project A1 (not of A2); B is her
 * own, with her project B1. A's list has A1 only, B's has B1 only, an unknown workspace and a
 * path that is not a workspace id give [] (never another workspace's projects), and the route
 * still needs a signed-in caller ('auth'). Against the embedded database (`npm run test:bare`) or
 * a SEPARATE test database (never `videoproducer`); skipped without either.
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
});
process.chdir(tempDir('project-list-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');

const run = randomUUID().slice(0, 8);
const u = () => randomUUID();
const people = { anna: u(), ulla: u() };
const ws = { a: u(), b: u() };
const p = { a1: u(), a2: u(), b1: u() };
const tokenOf = (userId: string) => generateAccessToken({ userId, email: `${userId.slice(0, 8)}-${run}@project-list.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values(Object.entries(people).map(([name, id]) => ({ id, email: `${id.slice(0, 8)}-${run}@project-list.test`, passwordHash: 'x', name })));
  await db.insert(S.workspaces).values([
    { id: ws.a, name: 'Annas', slug: `list-a-${run}`, ownerId: people.anna },
    { id: ws.b, name: 'Ullas', slug: `list-b-${run}`, ownerId: people.ulla },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ws.a, userId: people.anna, role: 'owner' },
    { workspaceId: ws.a, userId: people.ulla, role: 'editor' },
    { workspaceId: ws.b, userId: people.ulla, role: 'owner' },
  ]);
  await db.insert(S.projects).values([
    { id: p.a1, workspaceId: ws.a, name: 'A1', createdById: people.anna },
    { id: p.a2, workspaceId: ws.a, name: 'A2', createdById: people.anna },
    { id: p.b1, workspaceId: ws.b, name: 'B1', createdById: people.ulla },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: p.a1, userId: people.anna, role: 'owner' },
    { projectId: p.a1, userId: people.ulla, role: 'editor' },
    { projectId: p.a2, userId: people.anna, role: 'owner' },
    { projectId: p.b1, userId: people.ulla, role: 'owner' },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', projectRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, Object.values(ws)));
  await db.delete(S.users).where(inArray(S.users.id, Object.values(people)));
  await (db as any).$client.end();
});

async function list(workspaceId: string, as: string | null) {
  const res = await fetch(`${base}/api/workspaces/${workspaceId}/projects`, { headers: as ? { Authorization: `Bearer ${tokenOf(as)}` } : {} });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, json, ids: (json?.data ?? []).map((x: any) => x.id).sort() as string[] };
}

test('each workspace lists the caller\'s projects in it, and only those', { skip }, async () => {
  const a = await list(ws.a, people.ulla);
  assert.equal(a.status, 200);
  assert.deepEqual(a.ids, [p.a1], 'A: her project there, not B\'s and not A2 (she is not in it)');
  assert.equal(a.json.data[0].myRole, 'editor');
  const b = await list(ws.b, people.ulla);
  assert.deepEqual(b.ids, [p.b1], 'B: her own project, not A\'s');
  assert.equal(b.json.data[0].myRole, 'owner');
  assert.deepEqual((await list(ws.a, people.anna)).ids, [p.a1, p.a2].sort());
  assert.deepEqual((await list(ws.b, people.anna)).ids, [], 'a workspace she is not in gives her nothing');
});

test('an unknown workspace and a path that is not a workspace id give [], and the route needs a signed-in caller', { skip }, async () => {
  for (const id of [randomUUID(), 'inte-en-arbetsyta']) {
    const r = await list(id, people.ulla);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.data, []);
  }
  assert.equal((await list(ws.a, null)).status, 401);
});
