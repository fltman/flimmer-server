/**
 * The screenplay tools' paid runs are saved before they are answered (
 * lib/tool-runs.ts): the real routers of routes/screenplay/analysis.ts behind the real auth,
 * policy and body check, on the real database (PGlite), with a FAKE model (the provider's
 * transport is replaced: no request leaves the process, the key is not a key and the model
 * name is not a model).
 *
 *  - a run whose client goes away in the middle is `done` on the server afterwards, with one
 *    call to the model, and the app reads it with GET …/tool-runs?ids=;
 *  - the same clientRunId runs the model once (again later, or at the same time: 409);
 *  - without clientRunId a route works as before and leaves no row (an older app);
 *  - all eleven routes are wrapped;
 *  - an outsider (an account of its own, as in the security tests) gets 404 for another's
 *    clientRunId, in its project and in its own, and through ids=; a member who did not start
 *    the run reads it; a deleted project leaves no row.
 *
 * Needs a SEPARATE test database (never `videoproducer`); PGlite under `test:bare`.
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
process.chdir(tempDir('tool-runs-test'));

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
const { default: screenplayRoutes } = await import('../src/routes/screenplay/index.js');
const { TOOL_RUN_KINDS, toolRunSeams } = await import('../src/lib/tool-runs.js');

// MARK: - The fake model

/** What the model says (JSON for the analyses), every call it got, and an answer held back. */
let reply = '{"structure":{"acts":[]},"characters":[],"pacing":[]}';
const calls: string[] = [];
let hold: Promise<void> | null = null;
let called: (() => void) | null = null;
const undoTransport = replaceProviderTransportForTests(async (address, init) => {
  const body = JSON.parse(String(init?.body ?? '{}'));
  assert.equal(body.model, FAKE_MODEL, 'never a real model');
  calls.push(address);
  called?.();
  // The answer comes later, whatever the client did meanwhile (only for the call that came first).
  const held = hold;
  hold = null;
  if (held) await held;
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
});

// MARK: - The server

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), member: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), theirs: randomUUID(), project: randomUUID(), own: randomUUID() };
type Who = 'owner' | 'member' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@tool-runs.test` });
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
const SCRIPT = 'INT. KÖK – NATT\n\nANNA\nVar är nyckeln?';

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'member', 'outsider'] as const).map((who) => ({ id: ids[who], email: `${who}-${run}@tool-runs.test`, passwordHash: 'x', name: who })));
  // The owner's workspace and project (the member is an editor of the project); the outsider's own.
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Tool runs', slug: `tool-runs-${run}`, ownerId: ids.owner },
    { id: ids.theirs, name: 'Outsider', slug: `tool-runs-out-${run}`, ownerId: ids.outsider },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.member, role: 'editor' },
    { workspaceId: ids.theirs, userId: ids.outsider, role: 'owner' },
  ]);
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: `Runs ${run}`, createdById: ids.owner },
    { id: ids.own, workspaceId: ids.theirs, name: `Outsider ${run}`, createdById: ids.outsider },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.member, role: 'editor' },
    { projectId: ids.own, userId: ids.outsider, role: 'owner' },
  ]);
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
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
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.theirs])); // cascades projects and their runs
  await db.delete(S.users).where(inArray(S.users.id, [ids.owner, ids.member, ids.outsider]));
  await (db as any).$client.end();
});

beforeEach(() => {
  calls.length = 0;
  hold = null;
  called = null;
  reply = '{"structure":{"acts":[]},"characters":[],"pacing":[]}';
});

/** Waits until `check` holds (up to `ms`). */
async function until(check: () => Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return check();
}

// MARK: - The client goes away

test('a run whose client goes away in the middle is done on the server afterwards, with one call to the model, and the app reads it again', { skip, timeout: 30_000 }, async () => {
  // The answer is written before it is sent: while the write is held, the client has nothing.
  const first = randomUUID();
  let saveNow!: () => void;
  const saving = new Promise<void>((r) => { saveNow = r; });
  let atSave!: () => void;
  const reachedSave = new Promise<void>((r) => { atSave = r; });
  toolRunSeams.beforeSave = async () => { atSave(); await saving; };
  let answered = false;
  const pendingAnswer = call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze`, { content: SCRIPT, clientRunId: first }).then((r) => { answered = true; return r; });
  await reachedSave;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(answered, false, 'no answer before it is saved');
  saveNow();
  const got = await pendingAnswer;
  toolRunSeams.beforeSave = undefined;
  assert.equal(got.status, 200, got.text);
  assert.equal((await runsOf(ids.project)).find((r) => r.clientRunId === first)?.status, 'done', 'saved when the client has it');
  calls.length = 0;

  const clientRunId = randomUUID();
  let release!: () => void;
  hold = new Promise<void>((r) => { release = r; });
  const reached = new Promise<void>((r) => { called = r; });
  reply = '{"structure":{"acts":[{"label":"Akt ett","startScene":1,"endScene":1,"description":"Köket"}]},"characters":[],"pacing":[]}';

  // The app sends the run, and quits while the model is still at it.
  const body = JSON.stringify({ content: SCRIPT, clientRunId });
  const request = http.request(`${base}/api/projects/${ids.project}/screenplay/analyze`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  });
  request.on('error', () => { /* the client is gone */ });
  request.end(body);
  await reached;
  const [running] = await runsOf(ids.project).then((rows) => rows.filter((r) => r.clientRunId === clientRunId));
  assert.equal(running?.status, 'running', 'running before the model answers');
  request.destroy();
  release();

  assert.ok(await until(async () => (await runsOf(ids.project)).some((r) => r.clientRunId === clientRunId && r.status === 'done')),
    'the answer is saved although nobody received it');
  assert.equal(calls.length, 1, 'one call to the model');

  // The app opens the project again and asks for its marked run.
  const read = await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${clientRunId}`);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.data.runs.length, 1);
  const [found] = read.json.data.runs;
  assert.deepEqual({ status: found.status, kind: found.kind, clientRunId: found.clientRunId, startedBy: found.startedBy },
    { status: 'done', kind: 'analyze', clientRunId, startedBy: ids.owner });
  assert.equal(found.result.data.structure.acts[0].label, 'Akt ett', 'the answer as the route would have sent it');
  assert.equal(calls.length, 1, 'reading it calls nothing');
  // Fetched by the one who started it: it goes.
  assert.equal((await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${clientRunId}`)).status, 404);
  assert.equal((await runsOf(ids.project)).filter((r) => r.clientRunId === clientRunId).length, 0);
});

// MARK: - Once per id

test('the same clientRunId runs the model once: later the saved answer, at the same time 409 run_in_progress', { skip, timeout: 30_000 }, async () => {
  const clientRunId = randomUUID();
  const first = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze-arcs`, { content: SCRIPT, clientRunId });
  assert.equal(first.status, 200, first.text);
  reply = '{"arcs":[{"name":"Någon annan"}]}';
  const again = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze-arcs`, { content: SCRIPT, clientRunId });
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(again.json, first.json, 'the saved answer, as it was');
  assert.equal(calls.length, 1, 'one call to the model');

  // Two at once.
  const second = randomUUID();
  let release!: () => void;
  hold = new Promise<void>((r) => { release = r; });
  const reached = new Promise<void>((r) => { called = r; });
  const slow = call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze-themes`, { content: SCRIPT, clientRunId: second });
  await reached;
  const meanwhile = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze-themes`, { content: SCRIPT, clientRunId: second });
  assert.equal(meanwhile.status, 409, meanwhile.text);
  assert.equal(meanwhile.json.code, 'run_in_progress');
  const listed = await call('member', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${second}`);
  assert.equal(listed.json.data.runs[0].status, 'running');
  release();
  assert.equal((await slow).status, 200);
  assert.equal(calls.length, 2, 'the second request ran nothing');

  // A failed run is saved too, and its answer is given again without a new call.
  const broken = randomUUID();
  reply = 'not json at all';
  const failed = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze-relationships`, { content: SCRIPT, clientRunId: broken });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.code, 'ai_response_unreadable');
  const failedAgain = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze-relationships`, { content: SCRIPT, clientRunId: broken });
  assert.deepEqual({ status: failedAgain.status, json: failedAgain.json }, { status: 500, json: failed.json });
  assert.equal(calls.length, 3);
  const view = (await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${broken}`)).json.data.runs[0];
  assert.deepEqual({ status: view.status, code: view.error.code, errorStatus: view.errorStatus }, { status: 'failed', code: 'ai_response_unreadable', errorStatus: 500 });

  // Another tool with the same id runs nothing.
  const other = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze-arcs`, { content: SCRIPT, clientRunId: second });
  assert.equal(other.status, 400);
  assert.equal(calls.length, 3);

  // A run a stopped server left running is failed, not running forever.
  const left = randomUUID();
  await db.insert(S.screenplayToolRuns).values({ projectId: ids.project, userId: ids.owner, kind: 'analyze', clientRunId: left });
  const stale = (await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${left}`)).json.data.runs[0];
  assert.deepEqual({ status: stale.status, code: stale.error.code }, { status: 'failed', code: 'run_interrupted' });
});

test('without clientRunId a route works as before K1e and leaves no row (an older app); a clientRunId that is not a UUID is 400', { skip, timeout: 30_000 }, async () => {
  const before = (await runsOf(ids.project)).length;
  const r = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze`, { content: SCRIPT });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json), ['data']);
  assert.equal((await runsOf(ids.project)).length, before, 'no row');
  const bad = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze`, { content: SCRIPT, clientRunId: 'körning-1' });
  assert.equal(bad.status, 400);
  // A misspelt field is still refused by name (the body check knows clientRunId, nothing else new).
  const misspelt = await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze`, { content: SCRIPT, clientRunID: randomUUID() });
  assert.equal(misspelt.status, 400);
  assert.equal(misspelt.json.code, 'unknown_field');
  assert.equal(calls.length, 1);
});

test('all eleven routes are wrapped: each run with a clientRunId leaves its row, done', { skip, timeout: 30_000 }, async () => {
  const bodies: Record<string, Record<string, unknown>> = {
    'what-if': { content: SCRIPT, scenario: 'Om Anna hittar nyckeln' },
    'compare-genre': { content: SCRIPT, genre: 'drama' },
    rewrite: { text: 'ANNA\nVar är nyckeln?', instruction: 'Kortare' },
    'rewrite-chat': { scriptContent: SCRIPT, userMessage: 'Vad tycker du?' },
  };
  reply = '{"beats":[],"rewritten":"ANNA\\nNyckeln?"}';
  const made: Record<string, string> = {};
  for (const kind of TOOL_RUN_KINDS) {
    made[kind] = randomUUID();
    const r = await call('owner', 'POST', `/projects/${ids.project}/screenplay/${kind}`, { ...(bodies[kind] ?? { content: SCRIPT }), clientRunId: made[kind] });
    assert.equal(r.status, 200, `${kind}: ${r.text}`);
  }
  assert.equal(TOOL_RUN_KINDS.length, 11);
  const read = await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${Object.values(made).join(',')}`);
  assert.equal(read.status, 200, read.text);
  assert.deepEqual(read.json.data.runs.map((r: any) => `${r.kind} ${r.status}`).sort(), TOOL_RUN_KINDS.map((k) => `${k} done`).sort());
  assert.equal(calls.length, 11);
});

// MARK: - Who sees a run

test('an outsider gets 404 for another user\'s clientRunId, in that project, in its own and through ids=; a member who did not start it reads it', { skip, timeout: 30_000 }, async () => {
  const clientRunId = randomUUID();
  assert.equal((await call('owner', 'POST', `/projects/${ids.project}/screenplay/analyze`, { content: SCRIPT, clientRunId })).status, 200);
  assert.equal(calls.length, 1);

  for (const [project, what] of [[ids.project, 'the owner\'s project'], [ids.own, 'its own project']] as const) {
    const sent = await call('outsider', 'POST', `/projects/${project}/screenplay/analyze`, { content: SCRIPT, clientRunId });
    assert.equal(sent.status, 404, `${what}: ${sent.text}`);
    assert.equal(sent.json.code, 'not_found');
    assert.ok(!sent.text.includes('structure'), 'nothing of the run');
    const read = await call('outsider', 'GET', `/projects/${project}/screenplay/tool-runs?ids=${clientRunId}`);
    assert.equal(read.status, 404, `${what}: ${read.text}`);
    assert.ok(!read.text.includes(ids.owner));
  }
  assert.equal(calls.length, 1, 'the outsider ran nothing');

  // A member who did not start it reads it, and it stays for the one who did.
  const seen = await call('member', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${clientRunId}`);
  assert.equal(seen.status, 200, seen.text);
  assert.deepEqual([seen.json.data.runs[0].status, seen.json.data.runs[0].startedBy], ['done', ids.owner]);
  assert.equal((await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${clientRunId},${randomUUID()}`)).json.data.unknown.length, 1);
  assert.equal((await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=${clientRunId}`)).status, 404, 'gone once its owner fetched it');
  assert.equal((await call('owner', 'GET', `/projects/${ids.project}/screenplay/tool-runs?ids=nope`)).status, 400);
});

test('a deleted project leaves no tool run behind (ON DELETE CASCADE)', { skip, timeout: 30_000 }, async () => {
  const doomed = randomUUID();
  await db.insert(S.projects).values({ id: doomed, workspaceId: ids.workspace, name: `Doomed ${run}`, createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: doomed, userId: ids.owner, role: 'owner' });
  assert.equal((await call('owner', 'POST', `/projects/${doomed}/screenplay/analyze`, { content: SCRIPT, clientRunId: randomUUID() })).status, 200);
  assert.equal((await runsOf(doomed)).length, 1);
  await db.delete(S.projects).where(eq(S.projects.id, doomed));
  assert.equal((await runsOf(doomed)).length, 0);
});
