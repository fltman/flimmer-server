/**
 * The Copilot's turn ids and its history newest first, on the real routers behind
 * the real auth, policy and body check, on the real database (PGlite), with a FAKE model
 * (`copilotDeps.llm`, which counts its calls; nothing leaves the process).
 *
 *  - the same `clientTurnId` twice is one turn and one call to the model; the answer carries the
 *    server's id of both turns and the client's id; at the same time the second is 409
 *    `turn_in_progress`; a turn whose model call failed is released, so the same id runs again;
 *  - without `clientTurnId` (an older app) the chat works as before;
 *  - the history: without `order` or `before` as before (oldest first, 100 rows); with
 *    `order=newest` the newest first, `limit` (100, at most 500) and `nextCursor`, and `before`
 *    the rows older than the cursor: 150 rows are the 100 newest and then the 50 older;
 *  - `GET /api/auth/me` says `server.copilotClientTurnId` and `server.toolRunIds`.
 *
 * Needs a SEPARATE test database (never `videoproducer`); PGlite under `test:bare`.
 */
import { test, before, after, beforeEach } from 'node:test';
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
  OPENROUTER_API_KEY: 'test-not-a-key', LLM_PROVIDER: 'openrouter', LLM_MODEL: 'test/not-a-model',
  OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
process.chdir(tempDir('copilot-turns-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { and, eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { default: copilotRoutes, copilotDeps } = await import('../src/routes/copilot.js');
const { sessionServerInfo } = await import('../src/lib/auto-analyze.js');

// MARK: - The fake model

let calls = 0;
let hold: Promise<void> | null = null;
let reached: (() => void) | null = null;
let failNext = false;
copilotDeps.llm = async () => {
  calls++;
  reached?.();
  // Only the call that comes first waits (a second one, if it gets this far, answers at once).
  const held = hold;
  hold = null;
  if (held) await held;
  if (failNext) { failNext = false; throw new Error('the made-up provider broke off'); }
  return { content: JSON.stringify({ message: 'Här är tre varianter.', actions: [] }) };
};

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID(), project: randomUUID(), long: randomUUID() };
const token = generateAccessToken({ userId: ids.owner, email: `owner-${run}@copilot-turns.test` });
let base = '';
let server: http.Server | undefined;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const chat = (message: string, extra: Record<string, unknown> = {}) =>
  call('POST', `/projects/${ids.project}/copilot/chat`, { message, context: { projectId: ids.project }, history: [], ...extra });
const turns = () => db.select().from(S.copilotMessages).where(and(eq(S.copilotMessages.projectId, ids.project), eq(S.copilotMessages.userId, ids.owner)));

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@copilot-turns.test`, passwordHash: 'x', name: 'Owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Copilot turns', slug: `copilot-turns-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: `Turns ${run}`, createdById: ids.owner },
    { id: ids.long, workspaceId: ids.workspace, name: `Long ${run}`, createdById: ids.owner },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.long, userId: ids.owner, role: 'owner' },
  ]);
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', copilotRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.users).where(inArray(S.users.id, [ids.owner]));
  await (db as any).$client.end();
});

beforeEach(() => { calls = 0; hold = null; reached = null; failNext = false; });

// MARK: - One turn per id

test('the same clientTurnId twice is one turn and one call to the model, and the answer has both turns\' ids', { skip, timeout: 30_000 }, async () => {
  const clientTurnId = randomUUID();
  const first = await chat('Gör tre varianter', { clientTurnId });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.data.message, 'Här är tre varianter.');
  assert.equal(first.json.data.clientTurnId, clientTurnId);
  const rows = (await turns()).filter((r) => r.clientTurnId === clientTurnId);
  assert.deepEqual(rows.map((r) => r.role).sort(), ['assistant', 'user'], 'the id is on the question and on its reply');
  assert.deepEqual(first.json.data.turnIds, { user: rows.find((r) => r.role === 'user')!.id, assistant: rows.find((r) => r.role === 'assistant')!.id });

  const again = await chat('Gör tre varianter', { clientTurnId });
  assert.equal(again.status, 200, again.text);
  assert.equal(calls, 1, 'the model ran once');
  assert.equal((await turns()).filter((r) => r.clientTurnId === clientTurnId).length, 2, 'no second row');
  assert.deepEqual({ ...again.json.data, replayed: undefined }, { ...first.json.data, replayed: undefined });
  assert.equal(again.json.data.replayed, true);

  // The same id with another question is refused, and runs nothing.
  const other = await chat('Något helt annat', { clientTurnId });
  assert.equal(other.status, 400, other.text);
  assert.equal(calls, 1);
});

test('the same clientTurnId while the first is still waiting for the model is 409 turn_in_progress; the answer lands once', { skip, timeout: 30_000 }, async () => {
  const clientTurnId = randomUUID();
  let release!: () => void;
  hold = new Promise<void>((r) => { release = r; });
  const atModel = new Promise<void>((r) => { reached = r; });
  const slow = chat('Skriv en scen', { clientTurnId });
  await atModel;
  // The question is kept before the model answers: it is in the history at once.
  const history = await call('GET', `/projects/${ids.project}/copilot/history?order=newest`);
  assert.equal(history.json.data[0].clientTurnId, clientTurnId);
  assert.equal(history.json.data[0].role, 'user');
  const meanwhile = await chat('Skriv en scen', { clientTurnId });
  assert.equal(meanwhile.status, 409, meanwhile.text);
  assert.equal(meanwhile.json.code, 'turn_in_progress');
  release();
  assert.equal((await slow).status, 200);
  assert.equal(calls, 1);
  const after = await chat('Skriv en scen', { clientTurnId });
  assert.equal(after.json.data.replayed, true);
  assert.equal(calls, 1);
});

test('a turn whose model call failed is released: the same clientTurnId runs again, once', { skip, timeout: 30_000 }, async () => {
  const clientTurnId = randomUUID();
  failNext = true;
  const failed = await chat('Gör tre varianter av slutet', { clientTurnId });
  assert.ok(failed.status >= 500, failed.text);
  assert.equal((await turns()).filter((r) => r.clientTurnId === clientTurnId).length, 0, 'nothing of the turn is left');
  const again = await chat('Gör tre varianter av slutet', { clientTurnId });
  assert.equal(again.status, 200, again.text);
  assert.equal(calls, 2);
  // A question a stopped server left without its reply is released too (nothing here runs it).
  const left = randomUUID();
  await db.insert(S.copilotMessages).values({ projectId: ids.project, userId: ids.owner, role: 'user', content: 'Lämnad', clientTurnId: left });
  const resumed = await chat('Lämnad', { clientTurnId: left });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal((await turns()).filter((r) => r.clientTurnId === left).length, 2);
});

test('without clientTurnId the chat works as before K1e (an older app), and a clientTurnId that is not a UUID is 400', { skip, timeout: 30_000 }, async () => {
  const r = await chat('Hej, gör tre varianter');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.message, 'Här är tre varianter.');
  assert.equal(r.json.data.clientTurnId, undefined);
  const mine = (await turns()).filter((t) => t.content === 'Hej, gör tre varianter');
  assert.deepEqual(mine.map((t) => t.clientTurnId), [null]);
  assert.equal((await chat('Hej', { clientTurnId: 'tur-1' })).status, 400);
  const misspelt = await chat('Hej', { clientTurnID: randomUUID() });
  assert.equal(misspelt.json.code, 'unknown_field', 'a misspelt field is still refused by name');
});

// MARK: - The history

test('the history: as before without order or before; newest first with order=newest, 100 and then the 50 older with the cursor', { skip, timeout: 30_000 }, async () => {
  const start = Date.UTC(2026, 10, 25, 10, 0, 0);
  await db.insert(S.copilotMessages).values(Array.from({ length: 150 }, (_v, i) => ({
    projectId: ids.long, userId: ids.owner, role: i % 2 === 0 ? 'user' : 'assistant', content: `rad ${i}`, createdAt: new Date(start + i * 1000),
  })));
  // An older app: oldest first, 100 rows, as it always was (and no new fields).
  const old = await call('GET', `/projects/${ids.long}/copilot/history`);
  assert.equal(old.status, 200);
  assert.equal(old.json.data.length, 100);
  assert.equal(old.json.data[0].content, 'rad 0');
  assert.equal(old.json.data[99].content, 'rad 99');
  assert.deepEqual(Object.keys(old.json), ['data']);
  assert.deepEqual(Object.keys(old.json.data[0]).sort(), ['actions', 'content', 'executedActions', 'id', 'role', 'timestamp']);

  const page = await call('GET', `/projects/${ids.long}/copilot/history?order=newest`);
  assert.equal(page.status, 200, page.text);
  assert.equal(page.json.data.length, 100);
  assert.equal(page.json.data[0].content, 'rad 149', 'the newest first');
  assert.equal(page.json.data[99].content, 'rad 50');
  assert.equal(page.json.nextCursor, page.json.data[99].id);
  const older = await call('GET', `/projects/${ids.long}/copilot/history?before=${page.json.nextCursor}`);
  assert.equal(older.status, 200, older.text);
  assert.deepEqual(older.json.data.map((m: any) => m.content), Array.from({ length: 50 }, (_v, i) => `rad ${49 - i}`));
  assert.equal(older.json.nextCursor, null, 'nothing older');

  const small = await call('GET', `/projects/${ids.long}/copilot/history?order=newest&limit=3`);
  assert.deepEqual(small.json.data.map((m: any) => m.content), ['rad 149', 'rad 148', 'rad 147']);
  assert.equal((await call('GET', `/projects/${ids.long}/copilot/history?order=newest&limit=501`)).status, 400, 'at most 500');
  assert.equal((await call('GET', `/projects/${ids.long}/copilot/history?order=oldest`)).status, 400);
  assert.equal((await call('GET', `/projects/${ids.long}/copilot/history?before=${randomUUID()}`)).status, 400, 'a cursor of no turn here');
});

test('GET /api/auth/me says that this server keeps turn ids and tool run ids', () => {
  assert.equal(sessionServerInfo({}).copilotClientTurnId, true);
  assert.equal(sessionServerInfo({}).toolRunIds, true);
});
