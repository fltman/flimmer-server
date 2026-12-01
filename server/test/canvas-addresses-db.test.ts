/**
 * What a client sends back to the canvas is stored in the one stored form: an own file's old
 * absolute address (`http://localhost:3001/uploads/…`) becomes the path, through the real
 * routes, auth and policy (routes/canvas.ts PUT and PATCH, routes/versions.ts POST), and in the
 * JSON frames of the native canvas socket (yjs/native-bridge.ts) before a node is shared.
 *
 * THE RULE (lib/own-address.ts, `storedOwnAddresses`), the one `npm run normalize:urls` applies
 * to a JSON column: structure is rewritten (a string field at any depth whose WHOLE value is an
 * own address; serialized JSON in a field is walked the same way), only the origin cut off; a
 * user's text (a note, a sticky note's text, a prompt) is stored as written, also when it
 * quotes or is an address; keys, other hosts, user info, look-alike hosts and addresses inside
 * another address untouched. The script is run on what the routes stored and finds nothing
 * left to do (and counts what was left as written).
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No network, no provider.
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

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  PUBLIC_URL: 'https://flimmer.example', UPLOADS_ORIGINS: 'http://old.example:3001',
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT']) delete process.env[name];
process.chdir(tempDir('canvas-addresses-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: canvasRoutes } = await import('../src/routes/canvas.js');
const { default: versionRoutes } = await import('../src/routes/versions.js');
const { storedOwnAddresses } = await import('../src/lib/own-address.js');
const { normalizeUrls } = await import('../src/services/normalize-urls.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(), scene: randomUUID() };
const token = generateAccessToken({ userId: ids.owner, email: `owner-${run}@canvas-addresses.test` });
let base = '';
let server: http.Server | undefined;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base + '/api' + path, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

// The forms in the owner's data, and what must stay as it is.
const UUID = '5e07f4d1-a844-419f-b1fd-35506d04e461';
const CDN = 'https://v3b.fal.media/files/b/1/uploads/x.png';
const OTHER = 'http://192.168.1.20:3001/uploads/elsewhere.png';
const sent = {
  url: `http://localhost:3001/uploads/${UUID}.png`,
  thumbnailUrl: `http://127.0.0.1:4747/uploads/thumbs/${UUID}.webp?v=2#t`,
  publicUrl: `https://flimmer.example/uploads/generated/film.mp4`,
  former: 'http://old.example:3001/uploads/a.png',
  already: `/uploads/${UUID}.png`,
  versions: [`http://[::1]:3001/uploads/v1.png`, CDN, [`http://localhost/uploads/v2.png`, { deep: 'HTTP://LOCALHOST:3001/uploads/v3.png' }]],
  // A user's text is stored as written: a note that quotes an address, a sticky note that is one.
  note: `Jämför med http://localhost:3001/uploads/${UUID}.png (och ${CDN}), tack.`,
  text: `http://localhost:3001/uploads/${UUID}.png`,
  serialized: JSON.stringify({ url: 'http://localhost:3001/uploads/s.png' }),
  // Never an own address:
  cdn: CDN,
  other: OTHER,
  userInfo: 'http://user@localhost:3001/uploads/a.png',
  lookAlike: 'http://localhost.example/uploads/a.png',
  notUploads: 'http://localhost:3001/api/projects',
  inside: 'https://cdn.example/x?src=http://localhost/uploads/a.png',
  'http://localhost:3001/uploads/key.png': 'a key is never rewritten',
  n: 3, flag: true, nothing: null,
};
const stored = {
  url: `/uploads/${UUID}.png`,
  thumbnailUrl: `/uploads/thumbs/${UUID}.webp?v=2#t`,
  publicUrl: '/uploads/generated/film.mp4',
  former: '/uploads/a.png',
  already: `/uploads/${UUID}.png`,
  versions: ['/uploads/v1.png', CDN, ['/uploads/v2.png', { deep: '/uploads/v3.png' }]],
  note: `Jämför med http://localhost:3001/uploads/${UUID}.png (och ${CDN}), tack.`,
  text: `http://localhost:3001/uploads/${UUID}.png`,
  serialized: JSON.stringify({ url: '/uploads/s.png' }),
  cdn: CDN,
  other: OTHER,
  userInfo: 'http://user@localhost:3001/uploads/a.png',
  lookAlike: 'http://localhost.example/uploads/a.png',
  notUploads: 'http://localhost:3001/api/projects',
  inside: 'https://cdn.example/x?src=http://localhost/uploads/a.png',
  'http://localhost:3001/uploads/key.png': 'a key is never rewritten',
  n: 3, flag: true, nothing: null,
};
const node = (id: string, data: Record<string, unknown>) =>
  ({ id, type: 'image', x: 1, y: 2, width: 30, height: 40, rotation: 0, zIndex: 0, locked: false, data });
const rowData = async (id: string) => (await db.select().from(S.canvasObjects).where(eq(S.canvasObjects.id, id)))[0]?.data;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@canvas-addresses.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Canvas addresses', slug: `canvas-addresses-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: `Canvas ${run}`, createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Story' });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Scene' });
  // The files the canvases name, as uploads leave them: an asset of the project each (a saved
  // canvas names only the caller's own files, lib/canvas-media.ts).
  await db.insert(S.assets).values([`/uploads/${UUID}.png`, `/uploads/thumbs/${UUID}.webp`, '/uploads/generated/film.mp4', '/uploads/a.png',
    '/uploads/v1.png', '/uploads/v2.png', '/uploads/v3.png', '/uploads/s.png'].map((url) => ({
    workspaceId: ids.workspace, projectId: ids.project, createdById: ids.owner, type: 'image' as const, url, filename: 'x.png', mimeType: 'image/png', fileSize: 1,
  })));
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', canvasRoutes);
  app.use('/api', versionRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.canvasVersions).where(eq(S.canvasVersions.sceneId, ids.scene));
  await db.delete(S.canvasObjects).where(eq(S.canvasObjects.projectId, ids.project));
  await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  await db.delete(S.projects).where(eq(S.projects.id, ids.project));
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, [ids.owner]));
  await db.delete(S.users).where(eq(S.users.id, ids.owner));
  await (db as any).$client.end();
});

test('the rule: structure at any depth is rewritten, a user\'s text is stored as written; keys and other hosts untouched; twice is once', () => {
  assert.deepEqual(storedOwnAddresses(sent), stored);
  assert.deepEqual(storedOwnAddresses(stored), stored);
  // Nothing to change: the same object, no copy.
  assert.equal(storedOwnAddresses(stored), stored);
  const plain = { text: 'no address here', list: [1, 2, { a: 'b' }] };
  assert.equal(storedOwnAddresses(plain), plain);
  // The input is never changed in place.
  assert.equal(sent.url, `http://localhost:3001/uploads/${UUID}.png`);
  // The host a request came to is not an own origin for what is stored.
  assert.equal(storedOwnAddresses('http://evil.example/uploads/a.png'), 'http://evil.example/uploads/a.png');
});

test('PATCH /projects/:id/canvas stores an own absolute address as the path, on insert and on update', { skip }, async () => {
  const id = `n-patch-${run}`;
  let r = await call('PATCH', `/projects/${ids.project}/canvas`, { upsert: [node(id, sent)] });
  assert.equal(r.status, 200);
  assert.deepEqual(await rowData(id), stored);
  // The client sends its old copy back (the conflict path): still the path.
  r = await call('PATCH', `/projects/${ids.project}/canvas`, { upsert: [node(id, { url: `http://localhost:3001/uploads/${UUID}.png`, other: OTHER })] });
  assert.equal(r.status, 200);
  assert.deepEqual(await rowData(id), { url: `/uploads/${UUID}.png`, other: OTHER });
  // What a client reads back.
  const read = await call('GET', `/projects/${ids.project}/canvas`);
  assert.deepEqual(read.json.data.find((n: any) => n.id === id).data, { url: `/uploads/${UUID}.png`, other: OTHER });
});

test('PUT /projects/:id/canvas does the same, on insert and on update', { skip }, async () => {
  const id = `n-put-${run}`;
  let r = await call('PUT', `/projects/${ids.project}/canvas`, { nodes: [node(id, sent)] });
  assert.equal(r.status, 200);
  assert.deepEqual(await rowData(id), stored);
  r = await call('PUT', `/projects/${ids.project}/canvas`, { nodes: [node(id, { ...sent, n: 4 })] });
  assert.equal(r.status, 200);
  assert.deepEqual(await rowData(id), { ...stored, n: 4 });
});

test('POST /scenes/:id/versions stores the nodes and a thumbnail address the same way; an inline thumbnail is left alone', { skip }, async () => {
  const inline = 'data:image/png;base64,aHR0cDovL2xvY2FsaG9zdDozMDAxL3VwbG9hZHMv';
  const a = await call('POST', `/scenes/${ids.scene}/versions`, { name: 'A', nodes: [node('v1', sent)], thumbnail: `http://localhost:3001/uploads/thumbs/${UUID}.webp` });
  const b = await call('POST', `/scenes/${ids.scene}/versions`, { name: 'B', nodes: [node('v2', { url: OTHER })], thumbnail: inline });
  assert.deepEqual([a.status, b.status], [201, 201]);
  const rows = Object.fromEntries((await db.select().from(S.canvasVersions).where(eq(S.canvasVersions.sceneId, ids.scene))).map((v) => [v.name, v]));
  assert.deepEqual(rows.A.nodes, [node('v1', stored)]);
  assert.equal(rows.A.thumbnail, `/uploads/thumbs/${UUID}.webp`);
  assert.deepEqual(rows.B.nodes, [node('v2', { url: OTHER })]);
  assert.equal(rows.B.thumbnail, inline);
  // And what a restore hands back to the client.
  const restored = await call('POST', `/scenes/${ids.scene}/versions/${a.json.data.id}/restore`);
  assert.deepEqual(restored.json.data.nodes[0].data, stored);
});

test('normalize:urls finds nothing left in what the routes stored', { skip: skip || (process.env.DB_DRIVER !== 'pglite' ? 'the script takes one connection: run with DB_DRIVER=pglite' : false) }, async () => {
  const report = await normalizeUrls((db as any).$client, {});
  assert.deepEqual(report.columns.filter((c) => c.table === 'canvas_objects' || c.table === 'canvas_versions'), []);
  // What the routes left as the user wrote it, the script leaves too, and says how much.
  assert.ok(report.leftAsWritten.some((l) => l.table === 'canvas_objects' && l.column === 'data' && l.addresses > 0));
});

test('the native canvas socket shares a node with its own addresses as paths', async () => {
  const { handleMessage } = await import('../src/yjs/native-bridge.js');
  const { getDoc } = await import('../src/yjs/setup.js');
  const docName = `project-${randomUUID()}`;
  const entry = getDoc(docName);
  const conn = { ws: { readyState: 1, send: () => {} }, userId: 'u', role: 'editor', docName, clientId: 7, awarenessClock: 0, isAlive: true } as any;
  handleMessage(conn, JSON.stringify({ type: 'upsert', nodes: [node('s1', sent), { no: 'id' }] }));
  const nodes = entry.doc.getMap<string>('nodes');
  assert.equal(nodes.size, 1);
  assert.deepEqual(JSON.parse(nodes.get('s1')!), node('s1', stored));
  entry.awareness.destroy(); // its outdated-state timer would keep the test process alive
});
