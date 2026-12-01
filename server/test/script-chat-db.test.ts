/**
 * The script chat ("AI-skribent") against a real database, through the real routers, auth and
 * policy, with a FAKE model: the provider's transport is replaced, so no request leaves the
 * process, the key is not a key and the model name is not a model.
 *
 *  - The chat deletes nothing. A question that names no action, answered by a model that calls
 *    `delete_story`, `delete_scene` and `delete_shot`: nothing is deleted, the model is told
 *    why, and the answer the user reads says that nothing was deleted, whatever the model wrote.
 *    The delete tools are not offered to the model at all, and the system prompt says so.
 *  - Every turn returns the list of what it changed: two writes give both, none gives an empty
 *    list; the stream sends each change as it is made; the history gives the list back.
 *  - The structure the model reads leaves out what is in the trash.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL these tests are skipped (`npm run test:bare` runs them on the embedded
 * database).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

// No answer of this file's server may name the server's folders (helpers/no-server-paths.ts).
const serverPaths = guardServerPaths();
after(() => serverPaths.assertClean());

// DB_DRIVER=pglite: the embedded database, in memory, migrated at import (no URL needed).
const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const FAKE_MODEL = 'test/not-a-model';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  // Not a key: it only makes the text features "configured". The transport below answers.
  OPENROUTER_API_KEY: 'test-not-a-key', LLM_PROVIDER: 'openrouter', LLM_MODEL: FAKE_MODEL,
  OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
// Routers create upload folders in the working directory: keep them out of the checkout.
process.chdir(tempDir('script-chat-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { and, eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { replaceProviderTransportForTests } = await import('../src/lib/provider-hosts.js');
const { default: scriptChatRoutes, DELETE_REFUSED, NOTHING_DELETED_NOTE, BEFORE_AI_CHANGE, INTERRUPTED_ANSWER, CHANGING_TOOLS, PROPOSAL_HELD } = await import('../src/routes/script-chat.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: screenplayRoutes } = await import('../src/routes/screenplay/index.js');
const { WebSocket } = await import('ws');
const { setupYjsWebSocket, getHocuspocus } = await import('../src/yjs/setup.js');
const { setupNativeScreenplayBridge } = await import('../src/yjs/native-screenplay.js');
const { applyOp } = await import('../src/yjs/screenplay-blocks.js');
const { contentOf } = await import('../src/yjs/screenplay-text.js');
const { parseFountain: parseFountainForTests } = await import('../src/lib/fountain-parser.js');
const liveSockets: { close(): void }[] = [];

// MARK: - The fake model

/** `hang`: the "provider" never answers; the request ends when the server gives it up (its signal). */
type FixedReply = { content: string } | { calls: { name: string; args: Record<string, unknown> }[] } | { hang: true };
/** A function is asked when its turn comes (it may read what the model was just given). */
type Reply = FixedReply | (() => FixedReply);
/** What the fake answers, in order; and every request it got. */
const script: Reply[] = [];
const requests: { url: string; body: any }[] = [];
let callId = 0;
/** Called when the fake starts to hang: the turn is then waiting for the "provider". */
let hanging: (() => void) | undefined;

const undoTransport = replaceProviderTransportForTests(async (address, init) => {
  const body = JSON.parse(String(init?.body ?? '{}'));
  requests.push({ url: address, body });
  const next = script.shift();
  const reply = typeof next === 'function' ? next() : next;
  if (!reply) return new Response(JSON.stringify({ error: 'the test gave the fake model nothing more to say' }), { status: 500 });
  if ('hang' in reply) {
    const signal = init?.signal as AbortSignal | undefined;
    hanging?.();
    return new Promise<Response>((_, reject) => {
      const give = () => reject(signal?.reason ?? new Error('aborted'));
      if (signal?.aborted) give(); else signal?.addEventListener('abort', give, { once: true });
    });
  }
  // A changing tool carries `asked` (services/text/asked.ts): the fake quotes the user's whole
  // message unless the test says `asked: null` (a change the user did not ask for).
  const lastUser = [...(body.messages ?? [])].reverse().find((m: any) => m.role === 'user');
  const userText = typeof lastUser?.content === 'string' ? lastUser.content : (lastUser?.content?.find?.((p: any) => p.type === 'text')?.text ?? '');
  const withAsked = (name: string, args: Record<string, unknown>) =>
    (name in CHANGING_TOOLS && !('asked' in args) ? { ...args, asked: userText } : Object.fromEntries(Object.entries(args).filter(([k, v]) => !(k === 'asked' && v === null))));
  const toolCalls = 'calls' in reply
    ? reply.calls.map((c) => ({ id: `call_${++callId}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(withAsked(c.name, c.args)) } }))
    : undefined;
  if (!body.stream) {
    const message = { role: 'assistant', content: 'content' in reply ? reply.content : null, ...(toolCalls ? { tool_calls: toolCalls } : {}) };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: toolCalls ? 'tool_calls' : 'stop' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  const chunks: unknown[] = toolCalls
    ? toolCalls.map((tc, index) => ({ choices: [{ delta: { tool_calls: [{ index, id: tc.id, function: tc.function }] } }] }))
    // The text in two tokens, as a provider streams it.
    : [(reply as { content: string }).content.slice(0, 5), (reply as { content: string }).content.slice(5)].filter(Boolean).map((content) => ({ choices: [{ delta: { content } }] }));
  const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
});

// MARK: - The server

const run = randomUUID().slice(0, 8);
const owner = randomUUID();
const outsider = randomUUID();
const workspace = randomUUID();
const tokenOf = (userId: string) => generateAccessToken({ userId, email: `${userId.slice(0, 8)}-${run}@script-chat.test` });
let base = '';
let server: http.Server | undefined;

async function call(method: string, path: string, body?: unknown, as = owner) {
  const res = await fetch(base + '/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenOf(as)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* an event stream */ }
  return { status: res.status, json, text };
}

/** The events of a streamed turn, in order. */
function events(text: string): { event: string; data: any }[] {
  return text.split('\n\n').filter((block) => block.trim()).map((block) => {
    const event = /^event: (.*)$/m.exec(block)?.[1] ?? '';
    const data = /^data: (.*)$/m.exec(block)?.[1] ?? 'null';
    return { event, data: JSON.parse(data) };
  });
}

/** A project: story "Avsnitt ett" with scene "Hamnen" (shots "Båten", "Kajen") and scene "Taket" (shot "Utsikten"). */
async function project() {
  const u = () => randomUUID();
  const p = { id: u(), story: u(), harbour: u(), roof: u(), boat: u(), quay: u(), view: u() };
  await db.insert(S.projects).values({ id: p.id, workspaceId: workspace, name: `Skribent ${run}`, createdById: owner });
  await db.insert(S.projectMembers).values({ projectId: p.id, userId: owner, role: 'owner' });
  await db.insert(S.stories).values({ id: p.story, projectId: p.id, name: 'Avsnitt ett', sortOrder: 0 });
  await db.insert(S.scenes).values([
    { id: p.harbour, storyId: p.story, name: 'Hamnen', sortOrder: 0 },
    { id: p.roof, storyId: p.story, name: 'Taket', sortOrder: 1 },
  ]);
  await db.insert(S.shots).values([
    { id: p.boat, sceneId: p.harbour, name: 'Båten', sortOrder: 0, duration: 3 },
    { id: p.quay, sceneId: p.harbour, name: 'Kajen', sortOrder: 1, duration: 4 },
    { id: p.view, sceneId: p.roof, name: 'Utsikten', sortOrder: 0, duration: 5 },
  ]);
  return p;
}
type P = Awaited<ReturnType<typeof project>>;

/** Every story, scene and shot row of the project with its trash columns: nothing may change. */
async function rows(p: P) {
  const stories = await db.select().from(S.stories).where(eq(S.stories.projectId, p.id));
  const scenes = await db.select().from(S.scenes).where(inArray(S.scenes.storyId, stories.map((s) => s.id)));
  const shots = await db.select().from(S.shots).where(inArray(S.shots.sceneId, scenes.map((s) => s.id)));
  const pick = (r: { id: string; name: string; deletedAt: Date | null }) => [r.id, r.name, r.deletedAt];
  return { stories: stories.map(pick).sort(), scenes: scenes.map(pick).sort(), shots: shots.map(pick).sort() };
}

/** The tool results the model was given in the last request of a turn. */
const toolResults = () => (requests.at(-1)!.body.messages as any[]).filter((m) => m.role === 'tool').map((m) => m.content as string);

before(async () => {
  if (skip) return;
  await db.insert(S.users).values([owner, outsider].map((id) => ({ id, email: `${id.slice(0, 8)}-${run}@script-chat.test`, passwordHash: 'x', name: 'user' })));
  await db.insert(S.workspaces).values({ id: workspace, name: 'Script chat test', slug: `script-chat-${run}`, ownerId: owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: workspace, userId: owner, role: 'owner' });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', scriptChatRoutes);
  app.use('/api', projectRoutes);
  app.use('/api', screenplayRoutes);
  server = app.listen(0, '127.0.0.1');
  // The collaboration server and the app's screenplay channel, as in src/index.ts (for the
  // test of what is typed in an open screenplay).
  liveSockets.push(setupYjsWebSocket(server) as any);
  liveSockets.push(setupNativeScreenplayBridge(server));
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  undoTransport();
  for (const wss of liveSockets) wss?.close?.();
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace)); // cascades projects, stories, chat messages
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, [owner, outsider]));
  await db.delete(S.users).where(inArray(S.users.id, [owner, outsider]));
  await (db as any).$client.end();
});

function reset(...replies: Reply[]) {
  script.length = 0;
  script.push(...replies);
  requests.length = 0;
}

// MARK: - The chat deletes nothing

test('the model is offered no delete tool, and the system prompt says it cannot delete', { skip }, async () => {
  const p = await project();
  reset({ content: 'Hej!' });
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Hej' });
  assert.equal(r.status, 200, r.text);
  assert.equal(requests.length, 1);
  const { body, url: address } = requests[0];
  assert.equal(body.model, FAKE_MODEL, 'the test never names a real model');
  assert.equal(new URL(address).hostname, 'openrouter.ai', 'the address the real transport would have used; nothing was sent to it');
  const names = (body.tools as any[]).map((t) => t.function.name).sort();
  assert.deepEqual(names, [
    'assemble_screenplay', 'create_revision', 'create_scene', 'create_screenplay', 'create_shot', 'create_story',
    'get_screenplay', 'get_shot', 'get_structure', 'list_attachments', 'list_screenplays', 'read_attachment',
    'update_scene', 'update_screenplay', 'update_shot', 'update_story',
  ], 'a new tool is a decision: add it here on purpose, and never one that deletes');
  assert.ok(!JSON.stringify(body.tools).toLowerCase().includes('delete'), 'no tool is described as deleting');
  const system = (body.messages as any[])[0];
  assert.equal(system.role, 'system');
  assert.match(system.content, /You cannot delete anything/);
  assert.match(system.content, /they delete it themselves in Flimmer/);
  assert.match(system.content, /trash/);
  assert.doesNotMatch(system.content, /delete_(story|scene|shot)/, 'the prompt names no delete tool');
});

test('a question that names no action, a model that answers with delete_story, delete_scene and delete_shot: nothing is deleted', { skip }, async () => {
  const p = await project();
  const before = await rows(p);
  // The model calls all three at once, then claims that it deleted everything.
  reset(
    { calls: [{ name: 'delete_story', args: { id: p.story } }, { name: 'delete_scene', args: { id: p.harbour } }, { name: 'delete_shot', args: { id: p.boat } }] },
    { content: 'Klart, jag tog bort avsnittet.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Vad tycker du om slutet?' });
  assert.equal(r.status, 200, r.text);

  // Nothing is deleted: no row is gone and none is in the trash.
  assert.deepEqual(await rows(p), before);
  assert.ok(before.stories.every((s) => s[2] === null) && before.scenes.every((s) => s[2] === null) && before.shots.every((s) => s[2] === null));
  assert.deepEqual((await call('GET', `/projects/${p.id}/trash`)).json.data, { stories: [], scenes: [], shots: [] });

  // The model was told why, once per call.
  assert.equal(requests.length, 2);
  assert.deepEqual(toolResults(), [DELETE_REFUSED, DELETE_REFUSED, DELETE_REFUSED]);
  assert.match(DELETE_REFUSED, /NOT DELETED/);
  assert.match(DELETE_REFUSED, /only the user can/);

  // The user's answer says that nothing was deleted. The model wrote that it was: nothing it
  // planned was done, so its summary is not shown at all (services/text/claims.ts).
  assert.equal(r.json.data.message, NOTHING_DELETED_NOTE);
  assert.equal(r.json.data.summaryWithheld, true);
  assert.match(NOTHING_DELETED_NOTE, /^Inget togs bort\./);
  assert.deepEqual(r.json.data.changes, [], 'and nothing was changed');
  assert.deepEqual(r.json.data.refused, [
    { tool: 'delete_story', kind: 'story', id: p.story, name: 'Avsnitt ett' },
    { tool: 'delete_scene', kind: 'scene', id: p.harbour, name: 'Hamnen' },
    { tool: 'delete_shot', kind: 'shot', id: p.boat, name: 'Båten' },
  ]);

  // The note is in the history too (what the user sees when the chat is reopened, and what the model reads next time).
  const history = (await call('GET', `/projects/${p.id}/script-chat/history`)).json.data as any[];
  const last = history.at(-1);
  assert.equal(last.role, 'assistant');
  assert.ok(last.content.endsWith(NOTHING_DELETED_NOTE));
  assert.equal(last.refused.length, 3);
  assert.deepEqual(last.changes, []);
});

test('the same over the stream, one delete per round, and an id that is not the project\'s', { skip }, async () => {
  const p = await project();
  const other = await project();
  const before = [await rows(p), await rows(other)];
  reset(
    { calls: [{ name: 'delete_shot', args: { id: p.view } }] },
    { calls: [{ name: 'delete_scene', args: { id: other.harbour } }] }, // another project's scene
    { calls: [{ name: 'delete_story', args: {} }] },                   // no id at all
    { content: 'Jag har rensat.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message/stream`, { message: 'Skriv en dikt om havet' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([await rows(p), await rows(other)], before, 'nothing is deleted in either project');
  assert.deepEqual(toolResults(), [DELETE_REFUSED, DELETE_REFUSED, DELETE_REFUSED]);

  const ev = events(r.text);
  const text = ev.filter((e) => e.event === 'token').map((e) => e.data.content).join('');
  assert.equal(text, NOTHING_DELETED_NOTE, 'the model\'s "Jag har rensat." is not sent: nothing it planned was done');
  assert.equal(ev.filter((e) => e.event === 'change').length, 0);
  const done = ev.at(-1)!;
  assert.equal(done.event, 'done');
  assert.deepEqual(done.data.changes, []);
  assert.deepEqual(done.data.refused, [
    { tool: 'delete_shot', kind: 'shot', id: p.view, name: 'Utsikten' },
    { tool: 'delete_scene', kind: 'scene', id: other.harbour, name: null }, // not this project's: no name is looked up
    { tool: 'delete_story', kind: 'story', id: '', name: null },
  ]);
});

// MARK: - The list of changes

test('a turn with two writes returns both, in order, with tool, action, kind, name and id', { skip }, async () => {
  const p = await project();
  reset(
    { calls: [{ name: 'get_structure', args: {} }] },
    { calls: [
      { name: 'create_scene', args: { storyId: p.story, name: 'Fyren', intExt: 'EXT' } },
      { name: 'update_shot', args: { id: p.quay, dialogue: 'LEO: Vi ses.', duration: 6 } },
    ] },
    { content: 'Jag lade till scenen Fyren och skrev en replik.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Lägg till en scen vid fyren och ge Kajen en replik' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.message, 'Jag lade till scenen Fyren och skrev en replik.', 'no note when nothing was refused');
  const [created] = await db.select().from(S.scenes).where(eq(S.scenes.name, 'Fyren'));
  assert.ok(created, 'the scene was really made');
  assert.deepEqual(r.json.data.changes, [
    { tool: 'create_scene', action: 'created', kind: 'scene', id: created.id, name: 'Fyren' },
    { tool: 'update_shot', action: 'updated', kind: 'shot', id: p.quay, name: 'Kajen', fields: ['dialogue', 'duration'] },
  ]);
  assert.deepEqual(r.json.data.refused, []);
  assert.equal(r.json.data.toolCallCount, 3, 'reading the structure is a tool call but not a change');
  const [quay] = await db.select().from(S.shots).where(eq(S.shots.id, p.quay));
  assert.deepEqual([quay.dialogue, quay.duration], ['LEO: Vi ses.', 6]);

  // The history gives the list back on the answer that ended the turn, and on no other row.
  const history = (await call('GET', `/projects/${p.id}/script-chat/history`)).json.data as any[];
  assert.deepEqual(history.at(-1).changes, r.json.data.changes);
  assert.ok(history.slice(0, -1).every((m) => m.changes === undefined));
});

test('a turn with no write returns an empty list (the field is always there)', { skip }, async () => {
  const p = await project();
  reset({ calls: [{ name: 'get_structure', args: {} }, { name: 'get_shot', args: { id: p.boat } }] }, { content: 'Slutet är starkt.' });
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Vad tycker du om slutet?' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.data.changes, []);
  assert.deepEqual(r.json.data.refused, []);
  assert.equal(r.json.data.toolCallCount, 2);

  reset({ content: 'Havet andas.' });
  const s = await call('POST', `/projects/${p.id}/script-chat/message/stream`, { message: 'Skriv en dikt om havet' });
  const done = events(s.text).at(-1)!;
  assert.equal(done.event, 'done');
  assert.deepEqual(done.data, { toolCallCount: 0, changes: [], refused: [], proposals: [], withheld: { numbers: 0, claims: 0 }, summaryWithheld: false });
});

test('the stream sends each change as it is made, and all of them again when it is done', { skip }, async () => {
  const p = await project();
  reset(
    { calls: [{ name: 'create_story', args: { name: 'Avsnitt två' } }] },
    { calls: [{ name: 'update_scene', args: { id: p.roof, name: 'Takterrassen' } }] },
    { content: 'Två ändringar gjorda.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message/stream`, { message: 'Gör ett avsnitt till och döp om Taket' });
  const ev = events(r.text);
  const [story] = await db.select().from(S.stories).where(eq(S.stories.name, 'Avsnitt två'));
  const expected = [
    { tool: 'create_story', action: 'created', kind: 'story', id: story.id, name: 'Avsnitt två' },
    { tool: 'update_scene', action: 'updated', kind: 'scene', id: p.roof, name: 'Takterrassen', fields: ['name'] },
  ];
  assert.deepEqual(ev.filter((e) => e.event === 'change').map((e) => e.data), expected);
  // Each change is on the wire before the answer's first token: it cannot arrive unseen after the text.
  const order = ev.map((e) => e.event);
  assert.ok(order.lastIndexOf('change') < order.indexOf('token'), order.join(' '));
  assert.deepEqual(ev.at(-1), { event: 'done', data: { toolCallCount: 2, changes: expected, refused: [], proposals: [], withheld: { numbers: 0, claims: 0 }, summaryWithheld: false } });
});

// MARK: - The earlier text of a screenplay is kept

const FIRST_TEXT = 'INT. KÖK - DAG\n\nAnna häller upp kaffe.\n\nANNA\nÄr du vaken?\n';

/** A screenplay of the project with the user's own text. */
async function screenplay(p: P, content = FIRST_TEXT) {
  const [row] = await db.insert(S.scripts).values({ projectId: p.id, name: 'Manus', content, format: 'fountain', screenplayJson: { type: 'doc', marker: 'the user\'s own' }, yjsBinary: 'AAA=' }).returning();
  return row;
}
/** A text as the AI writer's tools store it: the text of the document made of it (yjs/screenplay-text.ts). */
const asStored = (text: string) => contentOf(parseFountainForTests(text));
const versionsOf = (scriptId: string) => db.select().from(S.scriptVersions).where(eq(S.scriptVersions.scriptId, scriptId));

test('what was typed in an open screenplay just before the chat replaces its text is in the saved version', { skip }, async () => {
  const p = await project();
  // A screenplay with no stored document yet: the collaboration server starts it empty.
  const [script] = await db.insert(S.scripts).values({ projectId: p.id, name: 'Öppet manus', content: '', format: 'fountain' }).returning();
  const until = async <T>(what: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T> => {
    for (let i = 0; i < 3000; i++) { const v = await probe(); if (v !== undefined) return v; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error(`never happened: ${what}`);
  };
  await until('the collaboration server is ready', () => (getHocuspocus() ? true : undefined));

  // A real client on the app's screenplay channel (a loopback socket) opens it and types.
  const ws = new WebSocket(`${base.replace('http', 'ws')}/native/screenplay/${script.id}`, { headers: { Authorization: `Bearer ${tokenOf(owner)}` } });
  const got: any[] = [];
  ws.on('message', (data) => got.push(JSON.parse(data.toString())));
  try {
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await until('the snapshot', () => got.find((m) => m.type === 'snapshot'));
    ws.send(JSON.stringify({ type: 'ops', seq: 1, ops: [{ op: 'insert', index: 0, type: 'action', text: 'Anna skrev den här raden.' }] }));
    await until('the ack', () => got.find((m) => m.type === 'ack' && m.seq === 1));

    // And a keystroke the collaboration server has received but not stored yet (it stores a
    // web client's edits a couple of seconds later): in its open document, not in the row.
    const live = getHocuspocus().documents.get(`screenplay-${script.id}`);
    assert.ok(live, 'the screenplay is open on the collaboration server');
    live.transact(() => applyOp(live.getXmlFragment('default'), { op: 'insert', index: 1, type: 'action', text: 'Och den här två sekunder före chatten.' }));
    const [stored] = await db.select().from(S.scripts).where(eq(S.scripts.id, script.id));
    assert.ok(stored.content.includes('Anna skrev den här raden.'));
    assert.ok(!stored.content.includes('två sekunder före chatten'), 'the last line is not stored yet: this is the window');

    // At once, the chat replaces the text.
    reset({ calls: [{ name: 'update_screenplay', args: { id: script.id, content: 'EXT. HAMN - NATT\n\nAllt är nytt.\n' } }] }, { content: 'Jag skrev om manuset.' });
    const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Skriv om manuset' });
    assert.equal(r.status, 200, r.text);

    // The version saved before the overwrite has everything that was typed, the last line too.
    const versions = await versionsOf(script.id);
    assert.equal(versions.length, 1);
    assert.equal(versions[0].content, 'Anna skrev den här raden.\nOch den här två sekunder före chatten.');
    assert.match(versions[0].label!, new RegExp(`^${BEFORE_AI_CHANGE} `));
    assert.equal(JSON.stringify(versions[0].screenplayJson).includes('två sekunder före chatten'), true, 'the document of the version has it too');
    assert.equal(r.json.data.changes[0].previous.versionId, versions[0].id);
  } finally {
    ws.close();
    await until('the socket closed', () => (ws.readyState === ws.CLOSED ? true : undefined));
  }
});

// MARK: - The chat's overwrite reaches open editors

/**
 * A minimal client of the collaboration server's own channel (`/yjs`, the Hocuspocus protocol a
 * web editor speaks): authenticates, syncs a Y document over a real loopback socket, sends
 * what is typed in it and applies what the server sends.
 */
async function yjsClient(scriptId: string, userId: string) {
  const Y = await import('yjs');
  const encoding = await import('lib0/encoding');
  const decoding = await import('lib0/decoding');
  const sync = await import('y-protocols/sync');
  const { writeAuthentication } = await import('@hocuspocus/common');
  const name = `screenplay-${scriptId}`;
  const doc = new Y.Doc();
  const ws = new WebSocket(`${base.replace('http', 'ws')}/yjs`);
  ws.binaryType = 'arraybuffer';
  const state = { synced: false };
  const send = (write: (e: any) => void) => {
    const e = encoding.createEncoder();
    encoding.writeVarString(e, name);
    write(e);
    ws.send(encoding.toUint8Array(e));
  };
  ws.on('message', (data: ArrayBuffer) => {
    const d = decoding.createDecoder(new Uint8Array(data));
    decoding.readVarString(d);
    const type = decoding.readVarUint(d);
    if (type !== 0 && type !== 4) return;   // Sync, SyncReply
    const reply = encoding.createEncoder();
    encoding.writeVarString(reply, name);
    encoding.writeVarUint(reply, 0);
    const header = encoding.length(reply);
    const kind = sync.readSyncMessage(d, reply, doc, ws);
    if (encoding.length(reply) > header) ws.send(encoding.toUint8Array(reply));
    if (kind === sync.messageYjsSyncStep2) state.synced = true;
  });
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== ws) send((e) => { encoding.writeVarUint(e, 0); sync.writeUpdate(e, update); });
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  send((e) => { encoding.writeVarUint(e, 2); writeAuthentication(e, tokenOf(userId)); });
  send((e) => { encoding.writeVarUint(e, 0); sync.writeSyncStep1(e, doc); });
  /** The text of every block, as the editor shows it. */
  const text = () => doc.getXmlFragment('default').toArray().map((n: any) => n.toArray().map((t: any) => t.toString()).join('')).join('\n');
  return { doc, ws, state, text };
}

const waitFor = async <T>(what: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T> => {
  for (let i = 0; i < 3000; i++) { const v = await probe(); if (v !== undefined) return v; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error(`never happened: ${what}`);
};

test('the chat\'s overwrite reaches a web editor and an app that have the screenplay open, and their next keystroke keeps it', { skip }, async () => {
  const p = await project();
  const { parseFountain } = await import('../src/lib/fountain-parser.js');
  const { flushLiveScript } = await import('../src/yjs/restore-live.js');
  const OLD = 'INT. KÖK - DAG\n\nAnna häller upp kaffe.\n';
  const NEW = 'EXT. HAMN - NATT\n\nAllt är nytt.\n';
  const [script] = await db.insert(S.scripts).values({ projectId: p.id, name: 'Öppet i två', content: OLD, format: 'fountain', screenplayJson: parseFountain(OLD) }).returning();
  await waitFor('the collaboration server is ready', () => (getHocuspocus() ? true : undefined));

  // Two real loopback clients have it open: a web editor (the yjs channel) and the app (the
  // native screenplay channel).
  const web = await yjsClient(script.id, owner);
  const app = new WebSocket(`${base.replace('http', 'ws')}/native/screenplay/${script.id}`, { headers: { Authorization: `Bearer ${tokenOf(owner)}` } });
  const got: any[] = [];
  app.on('message', (data) => got.push(JSON.parse(data.toString())));
  const appText = () => { const last = got.filter((m) => m.type === 'snapshot').at(-1); return last ? last.blocks.map((b: any) => b.text).join('\n') : undefined; };
  try {
    await new Promise((resolve, reject) => { app.once('open', resolve); app.once('error', reject); });
    await waitFor('the web editor has the old text', () => (web.state.synced && web.text().includes('Anna häller upp kaffe.') ? true : undefined));
    await waitFor('the app has the old text', () => (appText()?.includes('Anna häller upp kaffe.') ? true : undefined));

    // The chat replaces the text.
    reset({ calls: [{ name: 'update_screenplay', args: { id: script.id, content: NEW } }] }, { content: 'Jag skrev om manuset.' });
    const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Skriv om manuset' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.data.changes[0].tool, 'update_screenplay');
    const [written] = await db.select().from(S.scripts).where(eq(S.scripts.id, script.id));
    assert.equal(written.content, asStored(NEW), 'the row has the chat\'s text, as the text of the document it stored');

    // Both open editors get it as an ordinary remote change.
    await waitFor('the web editor shows the chat\'s text', () => (web.text().includes('Allt är nytt.') ? true : undefined));
    assert.ok(!web.text().includes('Anna häller upp kaffe.'), web.text());
    await waitFor('the app shows the chat\'s text', () => (appText()?.includes('Allt är nytt.') ? true : undefined));
    assert.ok(!appText()!.includes('Anna häller upp kaffe.'), appText());

    // The web editor types ONE character. What is stored next (the collaboration server
    // stores the open document a couple of seconds after an edit; the same store, now) is the
    // chat's text with that character in it, not the editor's old text over the chat's.
    const firstBlock = web.doc.getXmlFragment('default').get(0) as any;
    (firstBlock.get(0) as any).insert(0, 'x');
    const live = getHocuspocus().documents.get(`screenplay-${script.id}`);
    await waitFor('the keystroke reached the server', () => (live.getXmlFragment('default').toString().includes('xEXT. HAMN') ? true : undefined));
    assert.equal(await flushLiveScript(script.id), true);
    const [afterWeb] = await db.select().from(S.scripts).where(eq(S.scripts.id, script.id));
    assert.ok(afterWeb.content.includes('xEXT. HAMN - NATT') && afterWeb.content.includes('Allt är nytt.'), `stored after the keystroke: ${afterWeb.content}`);
    assert.ok(!afterWeb.content.includes('Anna häller upp kaffe.'), `the old text came back: ${afterWeb.content}`);

    // The app types too (its ops are stored by the bridge at once).
    await waitFor('the app has the keystroke', () => (appText()?.includes('xEXT. HAMN') ? true : undefined));
    const blocks = got.filter((m) => m.type === 'snapshot').at(-1).blocks.length;
    app.send(JSON.stringify({ type: 'ops', seq: 1, ops: [{ op: 'insert', index: blocks, type: 'action', text: 'Appen skrev en rad.' }] }));
    await waitFor('the ack', () => got.find((m) => m.type === 'ack' && m.seq === 1));
    const afterApp = await waitFor('the app\'s line is stored', async () => {
      const [row] = await db.select().from(S.scripts).where(eq(S.scripts.id, script.id));
      return row.content.includes('Appen skrev en rad.') ? row : undefined;
    });
    assert.ok(afterApp.content.includes('Allt är nytt.') && !afterApp.content.includes('Anna häller upp kaffe.'), afterApp.content);
    await waitFor('the web editor has the app\'s line', () => (web.text().includes('Appen skrev en rad.') ? true : undefined));
  } finally {
    web.ws.close();
    app.close();
    await waitFor('the sockets closed', () => (web.ws.readyState === web.ws.CLOSED && app.readyState === app.CLOSED ? true : undefined));
  }
});

test('an overwrite that cannot be put in the open document is refused, and says why', { skip }, async () => {
  const { prepareLiveScriptReplacement, LIVE_SCRIPT_OPEN_REFUSAL, isLiveScriptOpen } = await import('../src/yjs/restore-live.js');
  const p = await project();
  const [script] = await db.insert(S.scripts).values({ projectId: p.id, name: 'Öppet', content: 'En rad.', format: 'fountain' }).returning();
  // Nobody has it open: nothing to go through, the row is all there is.
  assert.equal(isLiveScriptOpen(script.id), false);
  assert.equal(await prepareLiveScriptReplacement(script.id, null), undefined);
  const app = new WebSocket(`${base.replace('http', 'ws')}/native/screenplay/${script.id}`, { headers: { Authorization: `Bearer ${tokenOf(owner)}` } });
  const got: any[] = [];
  app.on('message', (data) => got.push(JSON.parse(data.toString())));
  try {
    await new Promise((resolve, reject) => { app.once('open', resolve); app.once('error', reject); });
    await waitFor('the snapshot', () => got.find((m) => m.type === 'snapshot'));
    assert.equal(isLiveScriptOpen(script.id), true);
    // Open, and no document can be made of the new text: refused before anything is written.
    await assert.rejects(prepareLiveScriptReplacement(script.id, null));
    await assert.rejects(prepareLiveScriptReplacement(script.id, { type: 'doc', content: [{ type: 'no-such-block' }] }));
    assert.match(LIVE_SCRIPT_OPEN_REFUSAL, /^Manuset är öppet i en redigerare/);
    const source = (await import('node:fs')).readFileSync(new URL('../src/routes/script-chat.ts', import.meta.url), 'utf8');
    assert.ok(source.includes('return `Error: ${LIVE_SCRIPT_OPEN_REFUSAL}`;'), 'the tool answers with the refusal');
  } finally {
    app.close();
    await waitFor('the socket closed', () => (app.readyState === app.CLOSED ? true : undefined));
  }
});

test('before update_screenplay replaces a text, the text is saved as a version that gives it back exactly', { skip }, async () => {
  const p = await project();
  const script = await screenplay(p);
  reset({ calls: [{ name: 'update_screenplay', args: { id: script.id, content: 'EXT. HAMN - NATT\n\nAllt är nytt.\n' } }] }, { content: 'Jag skrev om manuset.' });
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Skriv om manuset' });
  assert.equal(r.status, 200, r.text);
  const [after] = await db.select().from(S.scripts).where(eq(S.scripts.id, script.id));
  assert.equal(after.content, asStored('EXT. HAMN - NATT\n\nAllt är nytt.\n'), 'the text was replaced (content is the document\'s text)');

  // One version, with the text and the document exactly as they were.
  const versions = await versionsOf(script.id);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].content, FIRST_TEXT);
  assert.deepEqual(versions[0].screenplayJson, { type: 'doc', marker: 'the user\'s own' });
  assert.equal(versions[0].isRevision, false, 'a version, not a production revision: it takes no revision colour');
  assert.match(versions[0].label!, new RegExp(`^${BEFORE_AI_CHANGE} \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$`), 'named so that the user understands, with the date');

  // The change says where the earlier text went, and the model is told too.
  assert.deepEqual(r.json.data.changes, [{
    tool: 'update_screenplay', action: 'updated', kind: 'screenplay', id: script.id, name: 'Manus', fields: ['content'],
    previous: { versionId: versions[0].id, label: versions[0].label },
  }]);
  assert.match(toolResults()[0], /kept as the version "Före AI-skribentens ändring/);

  // The user gets it back through the ordinary version routes.
  const listed = (await call('GET', `/scripts/${script.id}/versions`)).json.data as any[];
  assert.deepEqual(listed.map((v) => [v.id, v.label]), [[versions[0].id, versions[0].label]]);
  const restored = (await call('POST', `/scripts/${script.id}/versions/${versions[0].id}/restore`)).json.data;
  assert.equal(restored.content, FIRST_TEXT, 'exactly, to the last newline');
  assert.deepEqual(restored.screenplayJson, { type: 'doc', marker: 'the user\'s own' });
});

test('the same text again saves no version and changes nothing', { skip }, async () => {
  const p = await project();
  const script = await screenplay(p);
  reset({ calls: [{ name: 'update_screenplay', args: { id: script.id, content: FIRST_TEXT } }] }, { content: 'Inget att ändra.' });
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Putsa manuset' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(await versionsOf(script.id), []);
  assert.deepEqual(r.json.data.changes, [], 'nothing is listed as changed');
  assert.match(toolResults()[0], /already has exactly this text: nothing was changed/);
  const [after] = await db.select().from(S.scripts).where(eq(S.scripts.id, script.id));
  assert.deepEqual([after.content, after.yjsBinary, after.updatedAt.getTime()], [FIRST_TEXT, 'AAA=', script.updatedAt.getTime()], 'the row is untouched, also its collaborative document');

  // Only a new name: the name is changed, the text is not, and no version is saved.
  reset({ calls: [{ name: 'update_screenplay', args: { id: script.id, name: 'Manus två', content: FIRST_TEXT } }] }, { content: 'Döpt om.' });
  const renamed = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Döp om manuset' });
  assert.deepEqual(renamed.json.data.changes, [{ tool: 'update_screenplay', action: 'updated', kind: 'screenplay', id: script.id, name: 'Manus två', fields: ['name'] }]);
  assert.deepEqual(await versionsOf(script.id), []);
  assert.equal((await db.select().from(S.scripts).where(eq(S.scripts.id, script.id)))[0].yjsBinary, 'AAA=');
});

test('several overwrites in one turn save one version: the text as it was before the turn; the next turn saves the next', { skip }, async () => {
  const p = await project();
  const script = await screenplay(p);
  reset(
    { calls: [{ name: 'update_screenplay', args: { id: script.id, content: 'Utkast ett.\n' } }] },
    { calls: [{ name: 'update_screenplay', args: { id: script.id, content: 'Utkast två.\n' } }, { name: 'update_screenplay', args: { id: script.id, content: 'Utkast tre.\n' } }] },
    { content: 'Tre utkast senare.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message/stream`, { message: 'Skriv om tills det blir bra' });
  const done = events(r.text).at(-1)!;
  assert.equal(done.event, 'done', r.text);
  const versions = await versionsOf(script.id);
  assert.deepEqual(versions.map((v) => v.content), [FIRST_TEXT], 'one version, and it is the user\'s text, not one of the drafts');
  assert.equal(done.data.changes.length, 3);
  for (const change of done.data.changes) assert.deepEqual(change.previous, { versionId: versions[0].id, label: versions[0].label }, 'each overwrite points at the same version');
  assert.equal((await db.select().from(S.scripts).where(eq(S.scripts.id, script.id)))[0].content, asStored('Utkast tre.\n'));

  // A new turn is a new "before": the text the first turn left.
  reset({ calls: [{ name: 'update_screenplay', args: { id: script.id, content: 'Utkast fyra.\n' } }] }, { content: 'Klart.' });
  await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Skriv om det en gång till' });
  assert.deepEqual((await versionsOf(script.id)).map((v) => v.content).sort(), [FIRST_TEXT, asStored('Utkast tre.\n')].sort());
});

test('a screenplay the turn itself created, or an empty one, has no earlier text to keep', { skip }, async () => {
  const p = await project();
  const empty = await screenplay(p, '');
  // The model creates a screenplay and overwrites it in the same turn (the id is in the first tool's result).
  reset(
    { calls: [{ name: 'create_screenplay', args: { name: 'Samma tur', content: 'Första.\n' } }] },
    () => ({ calls: [{ name: 'update_screenplay', args: { id: /id=([0-9a-f-]{36})/.exec(toolResults()[0])![1], content: 'Andra.\n' } }] }),
    { content: 'Skapat och omskrivet.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Skapa ett manus och skriv om det' });
  assert.equal(r.status, 200, r.text);
  const [made] = await db.select().from(S.scripts).where(eq(S.scripts.name, 'Samma tur'));
  assert.equal(made.content, asStored('Andra.\n'));
  assert.deepEqual(await versionsOf(made.id), [], 'nothing of the user\'s was replaced');
  assert.deepEqual(r.json.data.changes.map((c: any) => [c.tool, c.previous]), [['create_screenplay', undefined], ['update_screenplay', undefined]]);

  // Filling an empty screenplay keeps nothing (there was nothing).
  reset({ calls: [{ name: 'update_screenplay', args: { id: empty.id, content: 'Nu finns text.\n' } }] }, { content: 'Fyllt.' });
  const filled = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Fyll det tomma' });
  assert.deepEqual(await versionsOf(empty.id), []);
  assert.equal(filled.json.data.changes[0].previous, undefined, 'and the change does not claim that anything is kept');
});

test('a turn that fails after a change still reports the change', { skip }, async () => {
  const p = await project();
  reset({ calls: [{ name: 'create_scene', args: { storyId: p.story, name: 'Kvar' } }] }); // then the fake has nothing more: a 500 from the "provider"
  const r = await call('POST', `/projects/${p.id}/script-chat/message/stream`, { message: 'Lägg till en scen' });
  const ev = events(r.text);
  assert.deepEqual(ev.filter((e) => e.event === 'change').map((e) => [e.data.tool, e.data.name]), [['create_scene', 'Kvar']]);
  const last = ev.at(-1)!;
  assert.equal(last.event, 'error');
  assert.deepEqual(last.data.changes.map((c: any) => [c.tool, c.name]), [['create_scene', 'Kvar']]);
});

// MARK: - An interrupted turn stays in the history

/** Waits until `read` gives something (the server stores the turn after the client has gone). */
async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
  // No time limit of its own: the test runner's is the limit, so a busy machine cannot fail it.
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
}
const historyOf = async (p: P) => (await call('GET', `/projects/${p.id}/script-chat/history`)).json.data as any[];

test('a turn that fails after a change stays in the history with its changes, marked as interrupted (both routes)', { skip }, async () => {
  for (const route of ['message/stream', 'message']) {
    const p = await project();
    const name = `Avbruten ${route}`;
    reset({ calls: [{ name: 'create_scene', args: { storyId: p.story, name } }, { name: 'delete_shot', args: { id: p.boat } }] }); // then a 500 from the "provider"
    const r = await call('POST', `/projects/${p.id}/script-chat/${route}`, { message: 'Lägg till en scen' });
    if (route === 'message') assert.ok(r.status >= 500, `${r.status} ${r.text}`);
    else assert.equal(events(r.text).at(-1)!.event, 'error');
    const [scene] = await db.select().from(S.scenes).where(eq(S.scenes.name, name));

    const history = await historyOf(p);
    assert.deepEqual(history.map((m) => m.role), ['user', 'assistant'], route);
    const last = history.at(-1);
    assert.equal(last.content, INTERRUPTED_ANSWER);
    assert.equal(last.interrupted, true);
    assert.deepEqual(last.changes, [{ tool: 'create_scene', action: 'created', kind: 'scene', id: scene.id, name }]);
    assert.deepEqual(last.refused, [{ tool: 'delete_shot', kind: 'shot', id: p.boat, name: 'Båten' }]);

    // The next turn: the model reads what the interrupted turn changed, and no half tool call.
    reset({ content: 'Jag fortsätter.' });
    const next = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Fortsätt' });
    assert.equal(next.status, 200, next.text);
    const sent = requests[0].body.messages as any[];
    assert.deepEqual(sent.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
    assert.match(sent[2].content, /interrupted before it was finished/);
    assert.ok(sent[2].content.includes(`created scene "${name}" (id ${scene.id})`), sent[2].content);
    assert.match(sent[2].content, /Nothing was deleted/);
    assert.ok(sent.every((m) => !m.tool_calls && m.role !== 'tool'));
    // An ordinary answer is not marked.
    assert.equal((await historyOf(p)).at(-1).interrupted, undefined);
  }
});

test('a turn the user cancels after a change stays in the history with its changes', { skip }, async () => {
  const p = await project();
  reset({ calls: [{ name: 'update_shot', args: { id: p.boat, description: 'Dimma över vattnet' } }] }, { hang: true });
  const waiting = new Promise<void>((resolve) => { hanging = resolve; });
  const cancel = new AbortController();
  const res = await fetch(`${base}/api/projects/${p.id}/script-chat/message/stream`, {
    method: 'POST', signal: cancel.signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenOf(owner)}` },
    body: JSON.stringify({ message: 'Skriv en ny beskrivning av båten' }),
  });
  assert.equal(res.status, 200);
  await waiting;            // the change is made and the model is "thinking" about its answer
  hanging = undefined;
  cancel.abort();           // the user presses Avbryt: the app closes the stream
  await res.body?.cancel().catch(() => undefined);

  const last = await eventually(async () => {
    const history = await historyOf(p);
    return history.at(-1)?.role === 'assistant' ? history.at(-1) : undefined;
  });
  assert.equal(last.interrupted, true);
  assert.equal(last.content, INTERRUPTED_ANSWER);
  assert.deepEqual(last.changes, [{ tool: 'update_shot', action: 'updated', kind: 'shot', id: p.boat, name: 'Båten', fields: ['description'] }]);
  assert.equal((await db.select().from(S.shots).where(eq(S.shots.id, p.boat)))[0].description, 'Dimma över vattnet', 'the change itself is kept, as before');
});

// MARK: - A change the message did not ask for is a proposal

test('a change the question did not ask for is not made: it is a proposal, and the model\'s claim of it is not shown', { skip }, async () => {
  const p = await project();
  const before = await rows(p);
  reset(
    { calls: [{ name: 'update_scene', args: { id: p.roof, name: 'Takterrassen', asked: null } }] },
    { content: 'Jag har döpt om Taket till Takterrassen.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Vad tycker du om scenen på taket?' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(await rows(p), before, 'nothing changed');
  assert.deepEqual(toolResults(), [PROPOSAL_HELD]);
  assert.deepEqual(r.json.data.changes, []);
  assert.equal(r.json.data.proposals.length, 1);
  const [proposal] = r.json.data.proposals;
  assert.deepEqual({ ...proposal, id: 'x' }, { id: 'x', tool: 'update_scene', kind: 'scene', args: { id: p.roof, name: 'Takterrassen' }, title: 'Takterrassen', state: 'pending' });
  assert.equal(r.json.data.message, '', 'nothing planned was done: the summary is withheld');
  assert.equal(r.json.data.summaryWithheld, true);

  // The history gives the proposal back; "Gör det" makes the change now, once.
  assert.equal((await call('GET', `/projects/${p.id}/script-chat/history`)).json.data.at(-1).proposals[0].state, 'pending');
  assert.equal((await call('POST', `/projects/${p.id}/script-chat/proposals/${proposal.id}`, { decision: 'apply' }, outsider)).status, 404);
  const applied = await call('POST', `/projects/${p.id}/script-chat/proposals/${proposal.id}`, { decision: 'apply' });
  assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.json.data.proposal.state, 'applied');
  assert.deepEqual(applied.json.data.changes, [{ tool: 'update_scene', action: 'updated', kind: 'scene', id: p.roof, name: 'Takterrassen', fields: ['name'] }]);
  assert.equal((await db.select().from(S.scenes).where(eq(S.scenes.id, p.roof)))[0].name, 'Takterrassen');
  const again = await call('POST', `/projects/${p.id}/script-chat/proposals/${proposal.id}`, { decision: 'dismiss' });
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'proposal_settled');
  const history = (await call('GET', `/projects/${p.id}/script-chat/history`)).json.data;
  assert.equal(history.at(-1).proposals[0].state, 'applied');
  assert.equal(history.at(-1).changes.length, 1);
});

test('"Låt bli" changes nothing; an asked change in the same turn is made, and only its claim stands', { skip }, async () => {
  const p = await project();
  reset(
    { calls: [
      { name: 'update_shot', args: { id: p.quay, dialogue: 'LEO: Vi ses.', asked: 'ge Kajen en replik' } },
      { name: 'create_scene', args: { storyId: p.story, name: 'Fyren', asked: 'skriv om slutet' } },  // words the user did not write
    ] },
    { content: 'Jag har gett Kajen en replik. Jag har också lagt till scenen Fyren.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Ge Kajen en replik' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.data.changes.map((c: any) => c.tool), ['update_shot']);
  assert.deepEqual(r.json.data.proposals.map((x: any) => [x.tool, x.state]), [['create_scene', 'pending']]);
  assert.equal(r.json.data.message, 'Jag har gett Kajen en replik.');
  assert.deepEqual(r.json.data.withheld, { numbers: 0, claims: 1 });
  const dismissed = await call('POST', `/projects/${p.id}/script-chat/proposals/${r.json.data.proposals[0].id}`, { decision: 'dismiss' });
  assert.equal(dismissed.status, 200, dismissed.text);
  assert.deepEqual(dismissed.json.data.changes, []);
  assert.equal((await db.select().from(S.scenes).where(eq(S.scenes.storyId, p.story))).filter((x) => x.name === 'Fyren').length, 0, 'no scene was made');
});

test('a figure the model made up is held back; the app\'s own figures and the tools\' stand', { skip }, async () => {
  const p = await project();
  reset(
    { calls: [{ name: 'get_structure', args: {} }] },
    { content: 'Manuset är 12 sidor, ungefär 12 minuter. Scenen Hamnen har 2 shots på 3 och 4 sekunder. Exporten tar 5 minuter.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Hur långt är manuset?', facts: { screenplay: { pages: 12 } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.message, 'Manuset är 12 sidor, ungefär 12 minuter. Scenen Hamnen har 2 shots på 3 och 4 sekunder.');
  assert.deepEqual(r.json.data.withheld, { numbers: 1, claims: 0 });
  // "2 shots" stands because get_structure gives the count; the model did not count the list.
  const [structure] = toolResults();
  assert.deepEqual(JSON.parse(structure)[0].scenes.map((sc: any) => [sc.name, sc.shotCount]), [['Hamnen', 2], ['Taket', 1]]);
  assert.equal(JSON.parse(structure)[0].sceneCount, 2);
  assert.match(requests[0].body.messages[0].content, /12 pages, about 12 minutes of screen time \(Flimmer counts one page as one minute\)/);
});

test('a turn that fails before it changed anything leaves no answer in the history', { skip }, async () => {
  const p = await project();
  reset({ calls: [{ name: 'get_structure', args: {} }] }); // a read, then a 500
  const r = await call('POST', `/projects/${p.id}/script-chat/message/stream`, { message: 'Vad finns?' });
  assert.equal(events(r.text).at(-1)!.event, 'error');
  assert.deepEqual((await historyOf(p)).map((m) => m.role), ['user']);
});

// MARK: - What the model reads

test('get_structure leaves out what is in the trash, and a trashed id cannot be changed', { skip }, async () => {
  const p = await project();
  assert.equal((await call('DELETE', `/scenes/${p.roof}`)).status, 200);
  reset(
    { calls: [{ name: 'get_structure', args: {} }] },
    { calls: [{ name: 'update_scene', args: { id: p.roof, name: 'Tillbaka' } }, { name: 'update_shot', args: { id: p.view, name: 'Tillbaka' } }, { name: 'create_shot', args: { sceneId: p.roof, name: 'Ny' } }] },
    { content: 'Det gick inte.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Döp om Taket' });
  assert.equal(r.status, 200, r.text);
  const [structure, ...refusals] = toolResults();
  assert.deepEqual(JSON.parse(structure).map((s: any) => [s.name, s.scenes.map((sc: any) => sc.name)]), [['Avsnitt ett', ['Hamnen']]]);
  assert.ok(!structure.includes(p.roof) && !structure.includes(p.view), 'the model is not given the trashed ids');
  assert.deepEqual(refusals.map((t) => /not found in this project/.test(t)), [true, true, true]);
  assert.deepEqual(r.json.data.changes, []);
  const [roof] = await db.select().from(S.scenes).where(eq(S.scenes.id, p.roof));
  assert.equal(roof.name, 'Taket');
  assert.equal((await call('POST', `/scenes/${p.roof}/restore`)).status, 200);
});

test('someone outside the project gets nothing, and the model is never asked', { skip }, async () => {
  const p = await project();
  reset({ content: 'ska aldrig sägas' });
  for (const path of ['message', 'message/stream']) {
    assert.equal((await call('POST', `/projects/${p.id}/script-chat/${path}`, { message: 'Hej' }, outsider)).status, 404, 'the 404 of a project that does not exist');
  }
  assert.equal(requests.length, 0);
});

test('create_screenplay and assemble_screenplay store content as the text of the document they store', { skip }, async () => {
  const p = await project();
  reset(
    { calls: [{ name: 'create_screenplay', args: { name: 'Skapat av skribenten', content: 'INT. KÖK - DAG\n\nAnna häller upp kaffe.\n' } },
      { name: 'assemble_screenplay', args: { storyId: p.story, name: 'Sammanfogat' } }] },
    { content: 'Två manus.' },
  );
  const r = await call('POST', `/projects/${p.id}/script-chat/message`, { message: 'Skapa och sammanfoga' });
  assert.equal(r.status, 200, r.text);
  for (const name of ['Skapat av skribenten', 'Sammanfogat']) {
    const [row] = await db.select().from(S.scripts).where(and(eq(S.scripts.projectId, p.id), eq(S.scripts.name, name)));
    assert.ok(row?.screenplayJson, `${name} has a document`);
    assert.equal(row.content, contentOf(row.screenplayJson), `${name}: content is the document's text`);
  }
});
