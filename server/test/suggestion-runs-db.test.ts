/**
 * The long paid JSON calls the app waits for, the shot suggestions and the relationship graph,
 * keep their answer under the app's `clientRunId` (the pattern
 * of K1e's lib/tool-runs.ts):
 *
 *  - a client that goes away while the model is at it (the app's own time limit, a lost network)
 *    does NOT stop the model call: it is paid for already, and the answer is saved;
 *  - the same clientRunId again, after the client went, gets the saved answer, and the model is
 *    called ONCE in all (the fake model counts its calls);
 *  - the answer is saved before it is sent;
 *  - while the first is still on its way, the same id is 409 `run_in_progress` (nothing runs);
 *  - without clientRunId the shot suggestions work as before and leave no row (an older app);
 *  - an outsider (an account of its own, as in the security tests) gets 404 for another's id;
 *  - `GET /api/auth/me` says `server.suggestionRunIds` and `server.workflowCancel`.
 *
 * Before fix2 the shot suggestions took no clientRunId (400 `unknown_field`), so an app that
 * gave up after 60 s and tried again paid for the model twice and never had the first answer.
 *
 * The real routers behind the real auth, policy and body check, on the real database (PGlite),
 * with a FAKE model (the provider's transport is replaced: no request leaves the process, the
 * key is not a key and the model name is not a model).
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const FAKE_MODEL = 'test/not-a-model';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: 'test-not-a-key', LLM_PROVIDER: 'openrouter', LLM_MODEL: FAKE_MODEL,
  OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
process.chdir(tempDir('suggestion-runs-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { replaceProviderTransportForTests } = await import('../src/lib/provider-hosts.js');
const { default: suggestionRoutes } = await import('../src/routes/suggestions.js');
const { default: screenplayRoutes } = await import('../src/routes/screenplay/index.js');
const { toolRunSeams } = await import('../src/lib/tool-runs.js');
const { runServerInfo } = await import('../src/lib/run-flags.js');

// MARK: - The fake model: it counts its calls, and can hold its answer

const SUGGESTIONS = '{"suggestions":[{"id":"sug-1","type":"missing_shot","severity":"high","title":"Ett etableringsskott","description":"Köket saknar en total."}]}';
const RELATIONS = '{"characters":["ANNA","BO"],"relationships":[{"from":"ANNA","to":"BO","type":"family","description":"Syskon"}]}';
let reply = SUGGESTIONS;
const calls: string[] = [];
/** The signal of every call the model got: a client that goes away must not abort it. */
const signals: Array<AbortSignal | null | undefined> = [];
let hold: Promise<void> | null = null;
let called: (() => void) | null = null;
const undoTransport = replaceProviderTransportForTests(async (address, init) => {
  const body = JSON.parse(String(init?.body ?? '{}'));
  assert.equal(body.model, FAKE_MODEL, 'never a real model');
  calls.push(address);
  signals.push(init?.signal);
  called?.();
  const held = hold;
  hold = null;
  if (held) await held;
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
});

// MARK: - The server

const run = randomUUID().slice(0, 8);
const ids = {
  owner: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), theirs: randomUUID(), project: randomUUID(), own: randomUUID(),
  story: randomUUID(), scene: randomUUID(), shot: randomUUID(),
};
type Who = 'owner' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@suggestion-runs.test` });
let base = '';
let server: http.Server | undefined;

async function call(who: Who, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token(who)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const runsOf = (projectId: string) => db.select().from(S.screenplayToolRuns).where(eq(S.screenplayToolRuns.projectId, projectId));
const SCRIPT = 'INT. KÖK – NATT\n\nANNA\nVar är nyckeln, Bo?\n\nBO\nI lådan.';

/** The two routes, each with its body and what the model answers. */
const ROUTES = {
  suggestions: { path: () => `/projects/${ids.project}/suggestions/analyze`, body: () => ({ sceneIds: [ids.scene] }), reply: SUGGESTIONS, kind: 'suggestions-analyze' },
  relationships: { path: () => `/projects/${ids.project}/screenplay/analyze-relationships`, body: () => ({ content: SCRIPT }), reply: RELATIONS, kind: 'analyze-relationships' },
} as const;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'outsider'] as const).map((who) => ({ id: ids[who], email: `${who}-${run}@suggestion-runs.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Suggestion runs', slug: `suggestion-runs-${run}`, ownerId: ids.owner },
    { id: ids.theirs, name: 'Outsider', slug: `suggestion-runs-out-${run}`, ownerId: ids.outsider },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.theirs, userId: ids.outsider, role: 'owner' },
  ]);
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: `Runs ${run}`, createdById: ids.owner },
    { id: ids.own, workspaceId: ids.theirs, name: `Outsider ${run}`, createdById: ids.outsider },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.own, userId: ids.outsider, role: 'owner' },
  ]);
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Berättelse' });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Köket' });
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.scene, name: '1A' });
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', suggestionRoutes);
  app.use('/api', screenplayRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  undoTransport();
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.theirs])); // cascades projects, scenes and runs
  await db.delete(S.users).where(inArray(S.users.id, [ids.owner, ids.outsider]));
  await (db as any).$client.end();
});

beforeEach(() => {
  calls.length = 0;
  signals.length = 0;
  hold = null;
  called = null;
  reply = SUGGESTIONS;
  toolRunSeams.beforeSave = undefined;
});

async function until(check: () => Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return check();
}

/** Sends the run and goes away while the model is still at it (the app's time limit, a lost network). */
async function sendAndGoAway(path: string, body: unknown) {
  let release!: () => void;
  hold = new Promise<void>((r) => { release = r; });
  const reached = new Promise<void>((r) => { called = r; });
  const text = JSON.stringify(body);
  const request = http.request(`${base}/api${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) },
  });
  let closed!: () => void;
  const gone = new Promise<void>((r) => { closed = r; });
  request.on('error', () => { /* the client is gone */ });
  request.on('close', () => closed());
  request.end(text);
  await reached;
  request.destroy();
  await gone;
  // The server has seen the close: give it a moment to (wrongly) abort the call.
  await new Promise((r) => setTimeout(r, 100));
  return release;
}

// MARK: - The client goes away and tries again with the same id

for (const [name, route] of Object.entries(ROUTES)) {
  test(`${name}: a client that went away and tries again with the same id gets the saved answer, and the model is paid once`, { skip, timeout: 30_000 }, async () => {
    reply = route.reply;
    const clientRunId = randomUUID();
    const release = await sendAndGoAway(route.path(), { ...route.body(), clientRunId });
    assert.equal(calls.length, 1);
    assert.equal(signals[0]?.aborted ?? false, false, 'the model call is not stopped when the client goes: it is paid for already');

    // While the model is still at it, the same id runs nothing: 409.
    const early = await call('owner', 'POST', route.path(), { ...route.body(), clientRunId });
    assert.equal(early.status, 409, early.text);
    assert.equal(early.json.code, 'run_in_progress');

    release();
    assert.ok(await until(async () => (await runsOf(ids.project)).some((r) => r.clientRunId === clientRunId && r.status === 'done')),
      'the answer is saved although nobody received it');

    // The app tries again with the same id: the saved answer, no second call.
    const again = await call('owner', 'POST', route.path(), { ...route.body(), clientRunId });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(again.json.data, name === 'suggestions' ? JSON.parse(SUGGESTIONS).suggestions : JSON.parse(RELATIONS));
    assert.equal(calls.length, 1, 'ONE call to the model in all: one charge');
    const [row] = (await runsOf(ids.project)).filter((r) => r.clientRunId === clientRunId);
    assert.equal(row.kind, route.kind);

    // The app can also read it as K1e's runs are read.
    const read = await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${clientRunId}`);
    assert.equal(read.status, 200, read.text);
    assert.equal(read.json.data.runs[0].status, 'done');
    assert.equal(read.json.data.runs[0].kind, route.kind);
  });
}

test('the shot suggestions are saved before they are answered', { skip, timeout: 30_000 }, async () => {
  const clientRunId = randomUUID();
  let saveNow!: () => void;
  const saving = new Promise<void>((r) => { saveNow = r; });
  let atSave!: () => void;
  const reachedSave = new Promise<void>((r) => { atSave = r; });
  toolRunSeams.beforeSave = async () => { atSave(); await saving; };
  let answered = false;
  const pending = call('owner', 'POST', ROUTES.suggestions.path(), { ...ROUTES.suggestions.body(), clientRunId }).then((r) => { answered = true; return r; });
  await reachedSave;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(answered, false, 'no answer before it is saved');
  saveNow();
  const got = await pending;
  assert.equal(got.status, 200, got.text);
  assert.equal((await runsOf(ids.project)).find((r) => r.clientRunId === clientRunId)?.status, 'done');
});

// MARK: - An older app, and who sees a run

test('without clientRunId the shot suggestions run as before and leave no row; a new id is a new call', { skip, timeout: 30_000 }, async () => {
  const before = (await runsOf(ids.project)).length;
  const plain = await call('owner', 'POST', ROUTES.suggestions.path(), ROUTES.suggestions.body());
  assert.equal(plain.status, 200, plain.text);
  assert.equal(plain.json.data[0].id, 'sug-1');
  assert.equal((await runsOf(ids.project)).length, before, 'no row without an id');
  const a = await call('owner', 'POST', ROUTES.suggestions.path(), { ...ROUTES.suggestions.body(), clientRunId: randomUUID() });
  const b = await call('owner', 'POST', ROUTES.suggestions.path(), { ...ROUTES.suggestions.body(), clientRunId: randomUUID() });
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(calls.length, 3, 'two runs with ids of their own are two calls');
  const bad = await call('owner', 'POST', ROUTES.suggestions.path(), { ...ROUTES.suggestions.body(), clientRunId: 'not-a-uuid' });
  assert.equal(bad.status, 400);
  assert.equal(calls.length, 3);
});

test("an outsider gets 404 for another's clientRunId, in that project and in its own", { skip, timeout: 30_000 }, async () => {
  const clientRunId = randomUUID();
  assert.equal((await call('owner', 'POST', ROUTES.suggestions.path(), { ...ROUTES.suggestions.body(), clientRunId })).status, 200);
  const n = calls.length;
  const there = await call('outsider', 'POST', ROUTES.suggestions.path(), { ...ROUTES.suggestions.body(), clientRunId });
  assert.equal(there.status, 404, there.text);
  const own = await call('outsider', 'POST', `/projects/${ids.own}/suggestions/analyze`, { clientRunId });
  assert.equal(own.status, 404, own.text);
  assert.ok(!own.text.includes('sug-1'), 'nothing of the run is shown');
  assert.equal(calls.length, n, 'nothing ran');
});

test('GET /api/auth/me says that this server stops workflows and keeps shot suggestions by id', () => {
  assert.deepEqual(runServerInfo(), { workflowCancel: true, suggestionRunIds: true });
});
