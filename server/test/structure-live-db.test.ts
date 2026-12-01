/**
 * The trash for stories and scenes, and the live channels: real sockets (loopback only) to a
 * real server with the routes, the auth and the policy, and two or three fake clients.
 *
 * What the server has on the wire, and what it does not:
 *
 *   /ws/events?workspaceId=…        events to a workspace's members (server → client only)
 *   /yjs/project-<projectId>        the PROJECT's canvas (y-websocket)
 *   /native/canvas/<projectId>      the same canvas, as JSON, for the app
 *   /yjs  (document screenplay-<scriptId>) and /native/screenplay/<scriptId>   a SCREENPLAY
 *
 * No channel is a scene's or a story's: a canvas belongs to its project and a screenplay to
 * its project (it may name a story, and stays in the project when that story is in the trash).
 * So there is nothing of a trashed scene to join or to write into over a socket, and these
 * tests hold that down, with what does concern an open client:
 *
 *  - an id of a scene or a story opens no channel, in the trash or not;
 *  - a client that is connected when someone else puts a scene or a story in the trash is told
 *    so, with who did it (`structure:trashed`; `structure:restored` when it comes back), and
 *    someone outside the project hears nothing;
 *  - after that, every request that names the trashed scene is refused and stores nothing,
 *    what was stored for it before is kept, and is there again after the restore;
 *  - the project's canvas goes on: what was written over the socket before is there for a
 *    client that joins after, and a write after is delivered;
 *  - a screenplay linked to a story in the trash is still the project's.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL these tests are skipped (`npm run test:bare` runs them on the embedded
 * database). No AI provider, no upload, no connection that leaves this machine.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

// No answer of this file's server may name the server's folders (helpers/no-server-paths.ts).
const serverPaths = guardServerPaths();
after(() => serverPaths.assertClean());

// DB_DRIVER=pglite: the embedded database, in memory, migrated at import (no URL needed).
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
// Routers create upload folders in the working directory: keep them out of the checkout.
process.chdir(tempDir('structure-live-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { WebSocket } = await import('ws');
const { and, eq, inArray } = await import('drizzle-orm');
const net = await import('node:net');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: versionRoutes } = await import('../src/routes/versions.js');
const { default: scriptRoutes } = await import('../src/routes/script-breakdown.js');
const { setupEventWebSocket, broadcastToWorkspace, broadcastToProject } = await import('../src/services/ws-broadcast.js');
const { setupYjsWebSocket, getDoc } = await import('../src/yjs/setup.js');
const { setupNativeCanvasBridge } = await import('../src/yjs/native-bridge.js');
const { setupNativeScreenplayBridge } = await import('../src/yjs/native-screenplay.js');
const { authenticateScreenplay } = await import('../src/yjs/hocuspocus.js');

const run = randomUUID().slice(0, 8);
const people = { anna: randomUUID(), bo: randomUUID(), cleo: randomUUID() };   // owner, editor, and a workspace member outside the project
type Who = keyof typeof people;
const workspace = randomUUID();
const token = (who: Who) => generateAccessToken({ userId: people[who], email: `${who}-${run}@structure-live.test` });
let base = '';
let server: http.Server | undefined;
const sockets: { close(): void }[] = [];
/** The projects whose canvas document a test opened (each has a presence timer that must be stopped). */
const canvases = new Set<string>();
const open: InstanceType<typeof WebSocket>[] = [];

async function call(who: Who, method: string, route: string, body?: unknown) {
  const res = await fetch(base + '/api' + route, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(who)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

/** Waits until `read` gives something. No time limit of its own: the runner's is the limit. */
async function eventually<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A project: story "Ett" with scenes "Hamnen" (shot "Båten") and "Taket", story "Två" with "Källaren"; a screenplay linked to "Ett". */
async function project() {
  const u = () => randomUUID();
  const p = { id: u(), ett: u(), tva: u(), hamnen: u(), taket: u(), kallaren: u(), baten: u(), script: u() };
  await db.insert(S.projects).values({ id: p.id, workspaceId: workspace, name: `Live ${run}`, createdById: people.anna });
  await db.insert(S.projectMembers).values([
    { projectId: p.id, userId: people.anna, role: 'owner' },
    { projectId: p.id, userId: people.bo, role: 'editor' },
  ]);
  await db.insert(S.stories).values([
    { id: p.ett, projectId: p.id, name: 'Ett', sortOrder: 0 },
    { id: p.tva, projectId: p.id, name: 'Två', sortOrder: 1 },
  ]);
  await db.insert(S.scenes).values([
    { id: p.hamnen, storyId: p.ett, name: 'Hamnen', sortOrder: 0 },
    { id: p.taket, storyId: p.ett, name: 'Taket', sortOrder: 1 },
    { id: p.kallaren, storyId: p.tva, name: 'Källaren', sortOrder: 0 },
  ]);
  await db.insert(S.shots).values({ id: p.baten, sceneId: p.hamnen, name: 'Båten', sortOrder: 0, duration: 3 });
  await db.insert(S.scripts).values({ id: p.script, projectId: p.id, storyId: p.ett, name: 'Manus', content: 'INT. HAMNEN - DAG\n' });
  canvases.add(p.id);
  return p;
}

/** A client on the events socket, subscribed to the workspace (known by a probe that reached it). */
async function listen(who: Who, projectId?: string) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/events?token=${token(who)}&workspaceId=${workspace}`);
  serverPaths.watchSocket(ws);
  open.push(ws);
  const got: any[] = [];
  ws.on('message', (data) => got.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  // The server looks the membership up before it subscribes the socket: probe until one arrives.
  const probe = `probe-${randomUUID()}`;
  await eventually(async () => {
    if (projectId) await broadcastToProject(projectId, workspace, { type: probe }); else broadcastToWorkspace(workspace, { type: probe });
    return got.some((e) => e.type === probe) ? true : undefined;
  });
  const structure = () => got.filter((e) => String(e.type).startsWith('structure:'));
  /** Everything sent to this socket so far has arrived: a later probe has. */
  const settled = async () => {
    const mark = `mark-${randomUUID()}`;
    broadcastToWorkspace(workspace, { type: mark });
    await eventually(() => (got.some((e) => e.type === mark) ? true : undefined));
  };
  return { ws, got, structure, settled, next: (type: string, from = 0) => eventually(() => got.slice(from).find((e) => e.type === type)) };
}

/** The HTTP status a socket upgrade is refused with (or 101 when it opens). */
function upgrade(path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http', 'ws') + path, { headers });
    serverPaths.watchSocket(ws);
    open.push(ws);
    ws.once('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); res.resume(); });
    ws.once('open', () => { resolve(101); ws.close(); });
    ws.once('error', (err) => { if (!/Unexpected server response/.test(String(err))) reject(err); });
  });
}

/** A client on the app's canvas channel of a project. */
async function canvas(who: Who, projectId: string) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/native/canvas/${projectId}`, { headers: { Authorization: `Bearer ${token(who)}` } });
  serverPaths.watchSocket(ws);
  open.push(ws);
  const got: any[] = [];
  ws.on('message', (data) => got.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const snapshot = await eventually(() => got.find((m) => m.type === 'snapshot'));
  return { ws, got, snapshot, send: (message: unknown) => ws.send(JSON.stringify(message)) };
}
const note = (id: string, text: string) => ({ id, type: 'sticky_note', x: 0, y: 0, width: 200, height: 200, rotation: 0, zIndex: 0, locked: false, data: { text } });

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((Object.keys(people) as Who[]).map((who) => ({
    id: people[who], email: `${who}-${run}@structure-live.test`, passwordHash: 'x', name: who[0].toUpperCase() + who.slice(1),
  })));
  await db.insert(S.workspaces).values({ id: workspace, name: 'Structure live test', slug: `structure-live-${run}`, ownerId: people.anna });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: workspace, userId: people.anna, role: 'owner' },
    { workspaceId: workspace, userId: people.bo, role: 'editor' },
    { workspaceId: workspace, userId: people.cleo, role: 'editor' },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  for (const routes of [projectRoutes, versionRoutes, scriptRoutes]) app.use('/api', routes);
  server = http.createServer(app);
  // Every live channel the server has, as in src/index.ts.
  sockets.push(setupYjsWebSocket(server));
  setupEventWebSocket(server);
  sockets.push(setupNativeCanvasBridge(server));
  sockets.push(setupNativeScreenplayBridge(server));
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const ws of open) ws.terminate();
  for (const wss of sockets) wss.close();   // their heartbeats stop with them
  // A canvas document that was opened checks its presence on a timer for as long as it lives.
  for (const id of canvases) getDoc(`project-${id}`).awareness.destroy();
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  const projects = (await db.select({ id: S.projects.id }).from(S.projects).where(eq(S.projects.workspaceId, workspace))).map((r) => r.id);
  const stories = projects.length === 0 ? [] : (await db.select({ id: S.stories.id }).from(S.stories).where(inArray(S.stories.projectId, projects))).map((r) => r.id);
  const scenes = stories.length === 0 ? [] : (await db.select({ id: S.scenes.id }).from(S.scenes).where(inArray(S.scenes.storyId, stories))).map((r) => r.id);
  if (scenes.length > 0) await db.delete(S.canvasVersions).where(inArray(S.canvasVersions.sceneId, scenes));
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, Object.values(people)));
  await db.delete(S.users).where(inArray(S.users.id, Object.values(people)));
  await (db as any).$client.end();
});

test('a scene or story id opens no live channel, in the trash or not', { skip }, async () => {
  const p = await project();
  assert.equal((await call('anna', 'DELETE', `/scenes/${p.taket}`)).status, 200);
  assert.equal((await call('anna', 'DELETE', `/stories/${p.tva}`)).status, 200);
  const bearer = { Authorization: `Bearer ${token('bo')}` };
  for (const [what, id] of [['an active scene', p.hamnen], ['a trashed scene', p.taket], ['an active story', p.ett], ['a trashed story', p.tva], ['a scene of a trashed story', p.kallaren]]) {
    // The web canvas channel knows project documents only.
    assert.equal(await upgrade(`/yjs/scene-${id}?token=${token('bo')}`), 404, `${what}: /yjs/scene-<id>`);
    assert.equal(await upgrade(`/yjs/story-${id}?token=${token('bo')}`), 404, `${what}: /yjs/story-<id>`);
    assert.equal(await upgrade(`/yjs/canvas-${id}?token=${token('bo')}`), 404, `${what}: /yjs/canvas-<id>`);
    // Its id where a project's or a screenplay's belongs is nobody's project and no screenplay.
    // (404: no role and no project are one answer.)
    assert.equal(await upgrade(`/yjs/project-${id}?token=${token('bo')}`), 404, `${what}: as a project on /yjs`);
    assert.equal(await upgrade(`/native/canvas/${id}`, bearer), 404, `${what}: as a project on /native/canvas`);
    assert.equal(await upgrade(`/native/screenplay/${id}`, bearer), 404, `${what}: as a screenplay`);
    // The screenplay collaboration server: only `screenplay-<script id>` documents.
    for (const documentName of [`scene-${id}`, `story-${id}`, `project-${id}`]) {
      await assert.rejects(authenticateScreenplay({ token: token('bo'), documentName, connectionConfig: { readOnly: false } }), /Unknown document/, `${what}: ${documentName}`);
    }
    await assert.rejects(authenticateScreenplay({ token: token('bo'), documentName: `screenplay-${id}`, connectionConfig: { readOnly: false } }), /Not found/, what);
  }
  // The channels that do exist still open for a member, and not for someone outside the project.
  assert.equal(await upgrade(`/yjs/project-${p.id}?token=${token('bo')}`), 101);
  assert.equal(await upgrade(`/native/canvas/${p.id}`, bearer), 101);
  assert.equal(await upgrade(`/native/canvas/${p.id}`, { Authorization: `Bearer ${token('cleo')}` }), 404);
  assert.equal(await upgrade(`/native/canvas/${p.id}`), 401);
});

test('a connected client is told when someone else puts the scene in the trash, by whom, and when it comes back', { skip }, async () => {
  const p = await project();
  const bo = await listen('bo', p.id);
  const cleo = await listen('cleo');

  assert.equal((await call('anna', 'DELETE', `/scenes/${p.hamnen}`)).status, 200);
  const trashed = await bo.next('structure:trashed');
  assert.deepEqual(trashed.payload, {
    projectId: p.id, kind: 'scene', id: p.hamnen, name: 'Hamnen', sceneIds: [p.hamnen], by: { userId: people.anna, name: 'Anna' },
  });
  assert.equal(typeof trashed.timestamp, 'string');
  // The event every client already acts on (read the structure again) is still sent.
  assert.deepEqual((await bo.next('shots:changed')).payload, { projectId: p.id, sceneIds: [p.hamnen] });

  assert.equal((await call('bo', 'POST', `/scenes/${p.hamnen}/restore`)).status, 200);
  const restored = await bo.next('structure:restored');
  assert.deepEqual(restored.payload, {
    projectId: p.id, kind: 'scene', id: p.hamnen, name: 'Hamnen', sceneIds: [p.hamnen], by: { userId: people.bo, name: 'Bo' },
  });

  // A story: its scenes are named, so that a client with any of them open knows.
  const from = bo.got.length;
  assert.equal((await call('anna', 'DELETE', `/stories/${p.ett}`)).status, 200);
  const story = await bo.next('structure:trashed', from);
  assert.deepEqual({ ...story.payload, sceneIds: [...story.payload.sceneIds].sort() }, {
    projectId: p.id, kind: 'story', id: p.ett, name: 'Ett', sceneIds: [p.hamnen, p.taket].sort(), by: { userId: people.anna, name: 'Anna' },
  });
  assert.equal((await call('anna', 'POST', `/stories/${p.ett}/restore`)).status, 200);
  assert.equal((await bo.next('structure:restored', from)).payload.kind, 'story');

  // A refused delete or restore says nothing.
  const quiet = bo.structure().length;
  assert.equal((await call('anna', 'POST', `/scenes/${p.hamnen}/restore`)).status, 404, 'not in the trash');
  assert.equal((await call('cleo', 'DELETE', `/scenes/${p.hamnen}`)).status, 404, 'not a member of the project: the 404 of a scene that does not exist');
  await bo.settled();
  assert.equal(bo.structure().length, quiet);

  // Someone in the workspace but outside the project hears none of it.
  await cleo.settled();
  assert.deepEqual(cleo.structure(), []);
  assert.deepEqual(cleo.got.filter((e) => e.type === 'shots:changed'), []);
});

test('after the trashing, what names the scene is refused and stores nothing; what was stored before is there again after the restore', { skip }, async () => {
  const p = await project();
  // Before: Bo saves a version of the canvas for the scene, and changes its shot.
  const nodes = [note('n-before', 'före')];
  const saved = await call('bo', 'POST', `/scenes/${p.hamnen}/versions`, { name: 'Före', nodes });
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  assert.equal((await call('bo', 'PATCH', `/shots/${p.baten}`, { description: 'Skriven före' })).status, 200);
  const dump = async () => ({
    versions: (await db.select().from(S.canvasVersions).where(eq(S.canvasVersions.sceneId, p.hamnen))).map((v) => [v.id, v.name, v.nodeCount, JSON.stringify(v.nodes)]),
    shots: (await db.select().from(S.shots).where(eq(S.shots.sceneId, p.hamnen))).map((s) => [s.id, s.name, s.description]).sort(),
    scene: (await db.select().from(S.scenes).where(eq(S.scenes.id, p.hamnen))).map((s) => [s.name, s.description]),
  });
  const before = await dump();
  assert.equal(before.versions.length, 1);

  // Anna puts the scene in the trash while Bo still has it open.
  assert.equal((await call('anna', 'DELETE', `/scenes/${p.hamnen}`)).status, 200);

  // Bo's client goes on writing: every request that names the scene or its shot is refused.
  for (const [method, route, body] of [
    ['POST', `/scenes/${p.hamnen}/versions`, { name: 'Efter', nodes: [note('n-after', 'efter')] }],
    ['GET', `/scenes/${p.hamnen}/versions`, undefined],
    ['GET', `/scenes/${p.hamnen}/versions/${saved.json.data.id}`, undefined],
    ['DELETE', `/scenes/${p.hamnen}/versions/${saved.json.data.id}`, undefined],
    ['POST', `/scenes/${p.hamnen}/shots`, { name: 'Ny efteråt' }],
    ['PATCH', `/scenes/${p.hamnen}`, { name: 'Omdöpt efteråt' }],
    ['PATCH', `/shots/${p.baten}`, { description: 'Skriven efteråt' }],
    ['GET', `/scenes/${p.hamnen}`, undefined],
  ] as const) {
    assert.equal((await call('bo', method, route, body)).status, 404, `${method} ${route}`);
  }
  assert.deepEqual(await dump(), before, 'nothing was stored, changed or removed');

  // After the restore everything from before is there, exactly.
  assert.equal((await call('anna', 'POST', `/scenes/${p.hamnen}/restore`)).status, 200);
  assert.deepEqual(await dump(), before);
  const listed = await call('bo', 'GET', `/scenes/${p.hamnen}/versions`);
  assert.deepEqual(listed.json.data.map((v: any) => [v.id, v.name, v.nodeCount]), [[saved.json.data.id, 'Före', 1]]);
  const full = await call('bo', 'GET', `/scenes/${p.hamnen}/versions/${saved.json.data.id}`);
  assert.deepEqual(full.json.data.nodes, nodes);
  assert.equal((await call('bo', 'PATCH', `/shots/${p.baten}`, { description: 'Skriven efter återställningen' })).status, 200, 'and writing works again');
});

test('the canvas is the project\'s: what was written over the socket before a scene went is there for a client that joins after, and writing goes on', { skip }, async () => {
  const p = await project();
  const anna = await canvas('anna', p.id);
  const bo = await canvas('bo', p.id);
  assert.deepEqual(anna.snapshot.nodes, []);
  bo.send({ type: 'upsert', nodes: [note('n1', 'före')] });
  assert.deepEqual((await eventually(() => anna.got.find((m) => m.type === 'upsert'))).nodes.map((n: any) => n.id), ['n1']);

  assert.equal((await call('anna', 'DELETE', `/scenes/${p.hamnen}`)).status, 200);
  assert.equal((await call('anna', 'DELETE', `/stories/${p.tva}`)).status, 200);

  // Neither is closed: the canvas is not the scene's or the story's.
  assert.equal(bo.ws.readyState, WebSocket.OPEN);
  bo.send({ type: 'upsert', nodes: [note('n2', 'efter')] });
  await eventually(() => (anna.got.filter((m) => m.type === 'upsert').length === 2 ? true : undefined));
  const late = await canvas('bo', p.id);
  assert.deepEqual(late.snapshot.nodes.map((n: any) => [n.id, n.data.text]).sort(), [['n1', 'före'], ['n2', 'efter']]);
  assert.ok(!bo.got.some((m) => m.type === 'error') && !anna.got.some((m) => m.type === 'error'));
});

test('a screenplay linked to a story in the trash is still the project\'s: listed, and its live document opens for a member', { skip }, async () => {
  const p = await project();
  assert.equal((await call('anna', 'DELETE', `/stories/${p.ett}`)).status, 200);
  // The screenplay is not in the trash (a story takes its scenes and shots with it, not its screenplay).
  const listed = await call('bo', 'GET', `/projects/${p.id}/scripts?fields=summary`);
  assert.deepEqual(listed.json.data.map((s: any) => [s.id, s.storyId]), [[p.script, p.ett]]);
  const config = { readOnly: true };
  const session = await authenticateScreenplay({ token: token('bo'), documentName: `screenplay-${p.script}`, connectionConfig: config });
  assert.deepEqual([session.projectId, session.role, config.readOnly], [p.id, 'editor', false]);
  // No role: the same error as a screenplay that does not exist.
  await assert.rejects(authenticateScreenplay({ token: token('cleo'), documentName: `screenplay-${p.script}`, connectionConfig: { readOnly: false } }), /^Error: Not found$/);
});

/** The close of a socket: its code and reason, when it happens. */
const closed = (ws: InstanceType<typeof WebSocket>) => new Promise<{ code: number; reason: string }>((resolve) => {
  ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
});

test('the whole project goes to the trash while clients are in it: their sockets refuse and close at once, they are told who did it, and nothing is written', { skip }, async () => {
  const p = await project();
  const anna = await canvas('anna', p.id);
  const bo = await canvas('bo', p.id);
  const web = new WebSocket(`${base.replace('http', 'ws')}/yjs/project-${p.id}?token=${token('bo')}`);
  open.push(web);
  await new Promise((resolve, reject) => { web.once('open', resolve); web.once('error', reject); });
  const boEvents = await listen('bo', p.id);
  const cleoEvents = await listen('cleo');
  bo.send({ type: 'upsert', nodes: [note('n1', 'före')] });
  await eventually(() => anna.got.find((m) => m.type === 'upsert'));

  const closes = Promise.all([closed(anna.ws), closed(bo.ws), closed(web)]);
  const deleted = await call('anna', 'DELETE', `/projects/${p.id}`);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));

  // Every socket into the project was closed by the trashing itself (no role check was waited
  // for: those run every 15 seconds), with a code of its own.
  for (const end of await closes) assert.deepEqual(end, { code: 4410, reason: 'The project is in the trash' });
  for (const client of [anna, bo]) assert.ok(client.got.some((m) => m.type === 'trashed'), 'the app\'s canvas channel says why before it closes');

  // The members who are connected are told what happened and by whom; nobody else is.
  const told = await boEvents.next('project:trashed');
  assert.deepEqual(told.payload, { projectId: p.id, name: `Live ${run}`, by: { userId: people.anna, name: 'Anna' } });
  await cleoEvents.settled();
  assert.ok(!cleoEvents.got.some((e) => String(e.type).startsWith('project:')), 'someone outside the project heard of it');

  // A change that reaches a connection after that moment is refused and changes nothing
  // (the frame may already be on its way when the socket closes).
  const { handleMessage } = await import('../src/yjs/native-bridge.js');
  const answers: any[] = [];
  const late = { ws: { readyState: WebSocket.OPEN, send: (m: string) => answers.push(JSON.parse(m)) }, userId: people.bo, role: 'editor' as const, trashed: true, docName: `project-${p.id}`, clientId: 7, awarenessClock: 0, isAlive: true };
  handleMessage(late as any, JSON.stringify({ type: 'upsert', nodes: [note('n2', 'efter')] }));
  handleMessage(late as any, JSON.stringify({ type: 'remove', ids: ['n1'] }));
  assert.deepEqual(answers.map((a) => [a.type, a.error]), [['error', 'The project is in the trash: nothing in it can be changed'], ['error', 'The project is in the trash: nothing in it can be changed']]);
  assert.deepEqual([...getDoc(`project-${p.id}`).doc.getMap<string>('nodes').keys()], ['n1']);

  // No new connection, and no write over HTTP, for its owner either.
  const bearer = { Authorization: `Bearer ${token('anna')}` };
  assert.equal(await upgrade(`/native/canvas/${p.id}`, bearer), 404);
  assert.equal(await upgrade(`/yjs/project-${p.id}?token=${token('anna')}`), 404);
  await assert.rejects(authenticateScreenplay({ token: token('anna'), documentName: `screenplay-${p.script}`, connectionConfig: { readOnly: false } }), /Not found/);
  for (const [method, route, body] of [
    ['PATCH', `/projects/${p.id}`, { name: 'Nytt' }], ['POST', `/projects/${p.id}/stories`, { name: 'Ny' }],
    ['POST', `/scenes/${p.hamnen}/shots`, { name: 'Ny' }], ['PATCH', `/shots/${p.baten}`, { name: 'Ny' }], ['DELETE', `/scenes/${p.taket}`],
  ] as [string, string, unknown?][]) {
    assert.equal((await call('anna', method, route, body)).status, 404, `${method} ${route}`);
  }
  const [shot] = await db.select().from(S.shots).where(eq(S.shots.id, p.baten));
  assert.equal(shot.name, 'Båten');

  // Back again: the members are told, and the canvas is as it was left.
  assert.equal((await call('anna', 'POST', `/projects/${p.id}/restore`)).status, 200);
  const back = await boEvents.next('project:restored');
  assert.deepEqual(back.payload, { projectId: p.id, name: `Live ${run}`, by: { userId: people.anna, name: 'Anna' } });
  const again = await canvas('bo', p.id);
  assert.deepEqual(again.snapshot.nodes.map((n: any) => n.id), ['n1']);
  again.send({ type: 'upsert', nodes: [note('n3', 'tillbaka')] });
  await eventually(() => (getDoc(`project-${p.id}`).doc.getMap<string>('nodes').has('n3') ? true : undefined));
});

test('a watched connection is told of the trash once, at once, and no longer after it stopped watching', { skip }, async () => {
  const { watchProjectRole, projectWentToTrash } = await import('../src/services/access.js');
  const id = randomUUID();
  const seen: unknown[][] = [];
  const stopA = watchProjectRole(id, people.anna, 'owner', (role, why) => seen.push(['a', role, why]), 3_600_000);
  const stopB = watchProjectRole(id, people.bo, 'viewer', (role, why) => seen.push(['b', role, why]), 3_600_000);
  assert.equal(projectWentToTrash(randomUUID()), 0, 'another project');
  assert.deepEqual(seen, []);
  stopB();
  assert.equal(projectWentToTrash(id), 1);
  assert.equal(projectWentToTrash(id), 1, 'told again by mistake: the watcher says it once');
  assert.deepEqual(seen, [['a', null, 'trashed']]);
  stopA();
  assert.equal(projectWentToTrash(id), 0);
});

// MARK: - A member taken out of the project

/** The whole answer to a socket upgrade, as bytes (a refusal is one fixed status line). */
function rawUpgrade(path: string, headers: Record<string, string> = {}): Promise<string> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1');
    let data = '';
    socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);
  });
}

/** A client on the app's screenplay channel. */
async function screenplay(who: Who, scriptId: string) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/native/screenplay/${scriptId}`, { headers: { Authorization: `Bearer ${token(who)}` } });
  serverPaths.watchSocket(ws);
  open.push(ws);
  const got: any[] = [];
  ws.on('message', (data) => got.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  await eventually(() => got.find((m) => m.type === 'snapshot'));
  return { ws, got };
}

/** The whole answer to a REST request, but the Date header. */
async function whole(who: Who, route: string) {
  const res = await fetch(base + '/api' + route, { headers: { Authorization: `Bearer ${token(who)}` } });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (k !== 'date') headers[k] = v; });
  return { status: res.status, headers, body: await res.text() };
}

test('a member taken out of the project is told at once on every live channel and the event socket, nobody else is, and then every way in is the 404 of a project that does not exist', { skip }, async () => {
  const p = await project();
  // Before: Bo is an editor of the project, and everything opens.
  assert.equal((await call('bo', 'GET', `/projects/${p.id}`)).status, 200);
  const bo = await canvas('bo', p.id);
  const play = await screenplay('bo', p.script);
  const web = new WebSocket(`${base.replace('http', 'ws')}/yjs/project-${p.id}?token=${token('bo')}`);
  open.push(web);
  await new Promise((resolve, reject) => { web.once('open', resolve); web.once('error', reject); });
  const boEvents = await listen('bo', p.id);
  const annaEvents = await listen('anna', p.id);
  const cleoEvents = await listen('cleo');
  const [row] = await db.select({ id: S.projectMembers.id }).from(S.projectMembers)
    .where(and(eq(S.projectMembers.projectId, p.id), eq(S.projectMembers.userId, people.bo)));

  const closes = Promise.all([closed(bo.ws), closed(play.ws), closed(web)]);
  const removed = await call('anna', 'DELETE', `/projects/${p.id}/members/${row.id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  // Closed by the removal itself, each with the frame first: the role check (every 15 s) closes
  // with 4403 and no frame, so a frame here says it was at once.
  for (const end of await closes) assert.deepEqual(end, { code: 4403, reason: 'No longer a project member' });
  assert.ok(bo.got.some((m) => m.type === 'removed'), 'the canvas channel says why before it closes');
  assert.ok(play.got.some((m) => m.type === 'removed'), 'and the screenplay channel');
  const told = await boEvents.next('project:access-removed');
  assert.deepEqual(told.payload, { projectId: p.id, workspaceId: workspace, name: `Live ${run}`, by: { userId: people.anna, name: 'Anna' } });
  await annaEvents.settled();
  await cleoEvents.settled();
  for (const other of [annaEvents, cleoEvents]) assert.ok(!other.got.some((e) => e.type === 'project:access-removed'), 'only to the one removed');

  // Then: every way in is byte for byte the answer for a project that does not exist.
  const none = randomUUID();
  assert.deepEqual(await whole('bo', `/projects/${p.id}`), await whole('bo', `/projects/${none}`));
  assert.equal((await whole('bo', `/projects/${p.id}`)).status, 404);
  const bearer = { Authorization: `Bearer ${token('bo')}` };
  const refusal = await rawUpgrade(`/native/canvas/${none}`, bearer);
  assert.match(refusal, /^HTTP\/1\.1 404 Not Found\r\n/);
  assert.equal(await rawUpgrade(`/native/canvas/${p.id}`, bearer), refusal, 'the canvas channel');
  assert.equal(await rawUpgrade(`/native/screenplay/${p.script}`, bearer), await rawUpgrade(`/native/screenplay/${randomUUID()}`, bearer), 'the screenplay channel');
  assert.equal(await rawUpgrade(`/yjs/project-${p.id}?token=${token('bo')}`), await rawUpgrade(`/yjs/project-${none}?token=${token('bo')}`), 'the web channel');
  await assert.rejects(authenticateScreenplay({ token: token('bo'), documentName: `screenplay-${p.script}`, connectionConfig: { readOnly: false } }), /^Error: Not found$/);
});

test('another project\'s screenplay is the 404 of one that does not exist, on both screenplay channels', { skip }, async () => {
  const p = await project();
  const bearer = { Authorization: `Bearer ${token('cleo')}` };
  const unknown = await rawUpgrade(`/native/screenplay/${randomUUID()}`, bearer);
  assert.match(unknown, /^HTTP\/1\.1 404 Not Found\r\n/);
  assert.equal(await rawUpgrade(`/native/screenplay/${p.script}`, bearer), unknown, 'its id says nothing');
  await assert.rejects(authenticateScreenplay({ token: token('cleo'), documentName: `screenplay-${p.script}`, connectionConfig: { readOnly: false } }), /^Error: Not found$/);
  await assert.rejects(authenticateScreenplay({ token: token('cleo'), documentName: `screenplay-${randomUUID()}`, connectionConfig: { readOnly: false } }), /^Error: Not found$/);
  // 401 is only for the token.
  assert.match(await rawUpgrade(`/native/screenplay/${p.script}`), /^HTTP\/1\.1 401 Unauthorized\r\n/);
});
