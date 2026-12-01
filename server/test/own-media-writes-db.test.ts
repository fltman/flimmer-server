/**
 * A STORED MEDIA REFERENCE IS ONE OF THE CALLER'S OWN FILES (lib/own-media.ts
 * `requireOwnReference`, lib/canvas-media.ts `requireOwnCanvasMedia`). An earlier version made a reference in a
 * request the caller's own file by asking the owner registry (lib/upload-owners.ts): a row
 * that names the file. But the write paths stored any `/uploads/…` path: whoever wrote another
 * workspace's path into a row of their own became one of the file's "owners" and got past the read check.
 *
 * Two workspaces, Alice's (A) and Bob's (B), each with a real file. Through the real routers
 * behind the real auth, policy and error handler, on the real database (PGlite):
 *
 *  - EVERY write path that stores a client's value in a column of `FILE_REFERENCES` (`WRITES`,
 *    the same list as test/own-media-callers.test.ts' `WRITES`): Bob's write of Alice's real
 *    path, in every form, gets byte for byte the answer of a path nobody has (404 `not_found`,
 *    `what: "media"`, the field), no row that names Alice's file was made or changed, and Bob
 *    still reaches nothing of hers. His own file and an address elsewhere are stored as before.
 *  - THE CANVAS (PUT and PATCH /projects/:id/canvas, POST /scenes/:id/versions): a save with a
 *    foreign or unknown `/uploads` string anywhere in a node is refused with the same 404 and
 *    the node named (`nodeId`, `field`, `nodeIds`); nothing is written or deleted, also not the
 *    canvas that was stored. An ordinary canvas in the app's own data form (image, video, audio
 *    and 3D nodes, versions and the picture before, a collapsed frame, a wormhole, notes and
 *    drawings; relative, `uploads/…`, the old absolute form and a query) saves exactly as
 *    before, and so does a move of it.
 *  - Upload first, then the canvas: the app's order (`POST /api/assets/upload`, then the node).
 *  - The cost: a canvas of 5 000 nodes with 10 000 distinct files, saved new, saved again and
 *    as a full PUT; the times are written to the test's diagnostics.
 *
 * Nothing paid: no provider route is mounted, no key is set, the network is forbidden.
 * Needs a SEPARATE test database (never `videoproducer`); with DB_DRIVER=pglite it is the
 * embedded one. Without it these tests are skipped.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { removeDir, tempDir } from './helpers/tmp.js';
import { forbidNetwork } from './helpers/no-network.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '', HEDRA_API_KEY: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', ANTHROPIC_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'PUBLIC_URL', 'API_URL', 'UPLOADS_ORIGINS', 'PORT']) delete process.env[name];
const cwd = tempDir('own-media-writes-test');
process.chdir(cwd);
const network = forbidNetwork();

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { reachesUpload, uploadOwners } = await import('../src/lib/upload-owners.js');
const { storedOwnAddresses } = await import('../src/lib/own-address.js');
const routes = await Promise.all(['projects', 'assets', 'asset-versions', 'references', 'animatic', 'prompt-history', 'canvas', 'versions', 'storyboard-pdf', 'export']
  .map(async (r) => (await import(`../src/routes/${r}.js`)).default));

// MARK: - Files and fixture

const { default: sharp } = await import('sharp');
const uploads = path.join(cwd, 'uploads');
fs.mkdirSync(path.join(uploads, 'user'), { recursive: true });
const picture = (r: number) => sharp({ create: { width: 8, height: 8, channels: 3, background: { r, g: 60, b: 40 } } }).png().toBuffer();
const at = (file: string) => `/uploads/user/${file}`;
const F = { a: `${randomUUID()}.png`, b: `${randomUUID()}.png` };
fs.writeFileSync(path.join(uploads, 'user', F.a), await picture(200));
fs.writeFileSync(path.join(uploads, 'user', F.b), await picture(20));
const ALICE = at(F.a);
const BOB = at(F.b);
/** A path no row names: the answer every foreign path must be byte for byte. */
const GHOST = at(`${randomUUID()}.png`);

const run = randomUUID().slice(0, 8);
const U = { alice: randomUUID(), bob: randomUUID() };
type Person = keyof typeof U;
const W = { a: randomUUID(), b: randomUUID() };
const P = { a: randomUUID(), b: randomUUID() };
const B = { story: randomUUID(), scene: randomUUID(), shot: randomUUID(), asset: randomUUID(), animatic: randomUUID(), pin: randomUUID() };
const A = { story: randomUUID(), scene: randomUUID() };
const token = (p: Person) => generateAccessToken({ userId: U[p], email: `${p}-${run}@own-media-writes.test` });

let base = '';
let server: http.Server | undefined;

interface Answer { status: number; json: any; fingerprint: string }
async function call(p: Person, method: string, route: string, body?: unknown): Promise<Answer> {
  const res = await fetch(`${base}/api${route}`, {
    method,
    headers: { Authorization: `Bearer ${token(p)}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const headers = [...res.headers.entries()].filter(([k]) => k !== 'date' && k !== 'etag').map(([k, v]) => `${k}: ${v}`).sort();
  return { status: res.status, json, fingerprint: [res.status, ...headers, text].join('\n') };
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((Object.keys(U) as Person[]).map((p) => ({ id: U[p], email: `${p}-${run}@own-media-writes.test`, passwordHash: 'x', name: p })));
  await db.insert(S.workspaces).values([
    { id: W.a, name: 'A', slug: `writes-a-${run}`, ownerId: U.alice },
    { id: W.b, name: 'B', slug: `writes-b-${run}`, ownerId: U.bob },
  ]);
  await db.insert(S.workspaceMembers).values([{ workspaceId: W.a, userId: U.alice, role: 'owner' }, { workspaceId: W.b, userId: U.bob, role: 'owner' }]);
  await db.insert(S.projects).values([
    { id: P.a, workspaceId: W.a, name: 'A film', createdById: U.alice },
    { id: P.b, workspaceId: W.b, name: 'B film', createdById: U.bob },
  ]);
  await db.insert(S.projectMembers).values([{ projectId: P.a, userId: U.alice, role: 'owner' }, { projectId: P.b, userId: U.bob, role: 'owner' }]);
  await db.insert(S.stories).values([{ id: A.story, projectId: P.a, name: 'A story' }, { id: B.story, projectId: P.b, name: 'B story' }]);
  await db.insert(S.scenes).values([{ id: A.scene, storyId: A.story, name: 'A scene' }, { id: B.scene, storyId: B.story, name: 'B scene' }]);
  await db.insert(S.shots).values({ id: B.shot, sceneId: B.scene, name: '1A' });
  await db.insert(S.assets).values([
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: ALICE, filename: F.a, mimeType: 'image/png', fileSize: 1 },
    { id: B.asset, workspaceId: W.b, projectId: P.b, createdById: U.bob, type: 'image', url: BOB, filename: F.b, mimeType: 'image/png', fileSize: 1 },
  ]);
  await db.insert(S.animatics).values({ id: B.animatic, projectId: P.b, name: 'B animatic', sceneIds: [B.scene], timeline: [{ shotId: B.shot, duration: 3 }], createdById: U.bob });
  await db.insert(S.referencePins).values({ id: B.pin, projectId: P.b, sceneId: B.scene, shotId: B.shot, type: 'note', title: 'A note', position: { column: 0, order: 0 } });

  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use('/api', requireAuth, policyMiddleware());   // as index.ts
  for (const r of routes) app.use('/api', r);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    const ws = [W.a, W.b];
    const assetIds = (await db.select({ id: S.assets.id }).from(S.assets).where(inArray(S.assets.workspaceId, ws))).map((r) => r.id);
    if (assetIds.length) await db.delete(S.assetVersions).where(inArray(S.assetVersions.assetId, assetIds));
    await db.delete(S.takes).where(eq(S.takes.shotId, B.shot)).catch(() => undefined);
    await db.delete(S.assets).where(inArray(S.assets.workspaceId, ws));
    await db.delete(S.promptHistory).where(inArray(S.promptHistory.workspaceId, ws));
    await db.delete(S.referencePins).where(inArray(S.referencePins.projectId, [P.a, P.b]));
    await db.delete(S.canvasObjects).where(inArray(S.canvasObjects.projectId, [P.a, P.b]));
    await db.delete(S.audioTracks).where(inArray(S.audioTracks.projectId, [P.a, P.b]));
    await db.delete(S.world3dModels).where(inArray(S.world3dModels.workspaceId, ws));
    await db.delete(S.projects).where(inArray(S.projects.id, [P.a, P.b]));
    await db.delete(S.workspaceMembers).where(inArray(S.workspaceMembers.workspaceId, ws));
    await db.delete(S.workspaces).where(inArray(S.workspaces.id, ws));
    await db.delete(S.users).where(inArray(S.users.id, Object.values(U)));
  }
  network.restore();
  process.chdir(path.join(cwd, '..'));
  removeDir(cwd);
});

/** Who owns Alice's file, as a sorted list: what no refused write may change. */
const ownersOfAlice = async () => (await uploadOwners(ALICE)).map((o) => `${o.table} ${o.workspaceId} ${o.projectId} ${o.makerId}`).sort();

// MARK: - Every write path with a single reference

/**
 * Every request field that is stored in a column of `FILE_REFERENCES` (test/own-media-callers
 * `WRITES`): the call, and the body for one value.
 */
const WRITES: { name: string; method: string; route: string; field: string; body: (ref: string) => unknown; absolute?: boolean }[] = [
  { name: 'a new shot\'s picture', method: 'POST', route: `/scenes/${B.scene}/shots`, field: 'thumbnailUrl', body: (ref) => ({ name: 'New', thumbnailUrl: ref }) },
  { name: 'the project\'s picture', method: 'PATCH', route: `/projects/${P.b}`, field: 'thumbnailUrl', body: (ref) => ({ thumbnailUrl: ref }) },
  { name: 'a shot\'s picture', method: 'PATCH', route: `/shots/${B.shot}`, field: 'thumbnailUrl', body: (ref) => ({ thumbnailUrl: ref }) },
  { name: 'a take made from an address', method: 'POST', route: `/shots/${B.shot}/takes`, field: 'url', body: (ref) => ({ url: ref }) },
  { name: 'a take\'s picture', method: 'POST', route: `/shots/${B.shot}/takes`, field: 'thumbnailUrl', body: (ref) => ({ url: BOB, thumbnailUrl: ref }) },
  { name: 'an asset version', method: 'POST', route: `/assets/${B.asset}/versions`, field: 'url', body: (ref) => ({ url: ref, width: 8, height: 8 }) },
  { name: 'an asset version\'s picture', method: 'POST', route: `/assets/${B.asset}/versions`, field: 'thumbnailUrl', body: (ref) => ({ url: BOB, thumbnailUrl: ref, width: 8, height: 8 }) },
  { name: 'a new reference pin', method: 'POST', route: `/shots/${B.shot}/references`, field: 'url', body: (ref) => ({ type: 'image', title: 'Pin', url: ref }), absolute: true },
  { name: 'a reference pin\'s address', method: 'PUT', route: `/shots/${B.shot}/references/${B.pin}`, field: 'url', body: (ref) => ({ url: ref }), absolute: true },
  { name: 'an animatic\'s frame', method: 'PATCH', route: `/animatics/${B.animatic}`, field: 'timeline[0].thumbnailUrl', body: (ref) => ({ timeline: [{ shotId: B.shot, duration: 3, thumbnailUrl: ref }] }) },
  { name: 'a saved prompt\'s result', method: 'POST', route: '/prompt-history', field: 'resultUrl', body: (ref) => ({ workspaceId: W.b, projectId: P.b, prompt: 'p', model: 'test/not-a-model', provider: 'test', dimensions: { width: 8, height: 8 }, resultUrl: ref }) },
  { name: 'a saved prompt\'s picture', method: 'POST', route: '/prompt-history', field: 'resultThumbnail', body: (ref) => ({ workspaceId: W.b, prompt: 'p2', model: 'test/not-a-model', provider: 'test', dimensions: { width: 8, height: 8 }, resultUrl: BOB, resultThumbnail: ref }) },
];

/** Alice's path as a client may write it (the forms the registry counts as naming the file). */
const forms = (p: string) => [p, p.slice(1), `http://localhost:3001${p}`, `${p}?v=2#top`, `${base}${p}`, encodeURI(p).replace('/user/', '/%75ser/')];

for (const w of WRITES) {
  test(`a write of another workspace's file is refused like a path nobody has, and stores nothing: ${w.name} (${w.field})`, { skip }, async () => {
    const before = await ownersOfAlice();
    let refusedByOwner = 0;
    for (const [i, form] of forms(ALICE).entries()) {
      const ghost = forms(GHOST)[i];
      const foreign = await call('bob', w.method, w.route, w.body(form));
      const nobody = await call('bob', w.method, w.route, w.body(ghost));
      assert.equal(foreign.fingerprint, nobody.fingerprint, `${form}: the same answer as a path nobody has`);
      // Refused by the route's own schema first (a pin takes only a full URL; an asset version only
      // this server's address), or by the owner check: never stored.
      assert.ok([400, 404].includes(foreign.status), `${form}: ${foreign.status}`);
      if (foreign.status === 404) {
        refusedByOwner++;
        assert.deepEqual(foreign.json, { error: foreign.json.error, code: 'not_found', what: 'media', field: w.field });
      }
    }
    assert.ok(refusedByOwner >= 2, `${w.name}: the owner check answered ${refusedByOwner} of the forms`);
    assert.deepEqual(await ownersOfAlice(), before, 'no row that names Alice\'s file was made or changed');
    assert.equal(await reachesUpload(ALICE, U.bob), false);
    assert.equal((await uploadOwners(GHOST)).length, 0);
    // Bob's own file, and an address elsewhere, are stored as before.
    // (A pin takes a full URL only: Bob's own file as this server's address.)
    const own = await call('bob', w.method, w.route, w.body(w.absolute ? `${base}${BOB}` : BOB));
    assert.ok(own.status < 300, `${w.name}, his own file: ${own.status} ${JSON.stringify(own.json)}`);
    const elsewhere = await call('bob', w.method, w.route, w.body('https://cdn.example.com/pictures/a.png'));
    assert.ok(elsewhere.status < 300 || elsewhere.json?.code !== 'not_found', `${w.name}, an address elsewhere: ${elsewhere.status}`);
  });
}

test('Alice may write her own file into her own rows; Bob\'s refused write did not make it his', { skip }, async () => {
  const res = await call('alice', 'PATCH', `/projects/${P.a}`, { thumbnailUrl: ALICE });
  assert.equal(res.status, 200);
  assert.equal(await reachesUpload(ALICE, U.alice), true);
  assert.equal(await reachesUpload(ALICE, U.bob), false);
});

// MARK: - The canvas

const node = (id: string, data: Record<string, unknown>, type = 'image') => ({ id, type, x: 0, y: 0, width: 100, height: 100, rotation: 0, zIndex: 0, locked: false, data });
const canvasOf = async (projectId: string) => (await db.select().from(S.canvasObjects).where(eq(S.canvasObjects.projectId, projectId)))
  .map((o) => `${o.id} ${JSON.stringify(o.data)} ${o.x}`).sort();

test('a canvas save that names another workspace\'s file anywhere in a node is refused, names the node, and writes nothing', { skip }, async () => {
  // What Bob's canvas is before: one node of his own.
  assert.equal((await call('bob', 'PUT', `/projects/${P.b}/canvas`, { nodes: [node('b-own', { url: BOB })] })).status, 200);
  const stored = await canvasOf(P.b);
  const before = await ownersOfAlice();
  const save = (ref: string) => [
    node('b-own', { url: BOB }),
    node('b-moved', { url: BOB, label: 'moved' }),
    node('b-foreign', { url: BOB, takes: [{ url: BOB }, { thumbnailUrl: ref }] }),
    node('b-also', { previousUrl: ref }),
  ];
  for (const [i, form] of forms(ALICE).entries()) {
    const ghost = forms(GHOST)[i];
    for (const [method, route, body] of [
      ['PATCH', `/projects/${P.b}/canvas`, (ref: string) => ({ upsert: save(ref), remove: ['b-own'] })],
      ['PUT', `/projects/${P.b}/canvas`, (ref: string) => ({ nodes: save(ref) })],
      ['POST', `/scenes/${B.scene}/versions`, (ref: string) => ({ name: 'v', nodes: save(ref) })],
    ] as const) {
      const foreign = await call('bob', method, route, body(form));
      const nobody = await call('bob', method, route, body(ghost));
      assert.equal(foreign.fingerprint, nobody.fingerprint, `${method} ${route} ${form}`);
      assert.equal(foreign.status, 404, `${method} ${form}: ${JSON.stringify(foreign.json)}`);
      assert.deepEqual(foreign.json, {
        error: foreign.json.error, code: 'not_found', what: 'media', nodeId: 'b-foreign', nodeIds: ['b-foreign', 'b-also'], field: 'data.takes[1].thumbnailUrl',
      });
    }
  }
  assert.deepEqual(await canvasOf(P.b), stored, 'nothing written, nothing deleted (PATCH removed b-own, PUT drops what it does not list)');
  assert.equal((await db.select().from(S.canvasVersions).where(eq(S.canvasVersions.sceneId, B.scene))).length, 0);
  assert.deepEqual(await ownersOfAlice(), before);
  assert.equal(await reachesUpload(ALICE, U.bob), false);
  // A saved canvas's own picture too.
  const pic = await call('bob', 'POST', `/scenes/${B.scene}/versions`, { name: 'v', nodes: [], thumbnail: ALICE });
  assert.equal(pic.status, 404);
  assert.equal(pic.json.field, 'thumbnail');
  // `..`, a hidden name and another scheme in a node: the same answer.
  for (const trick of ['/uploads/user/../user/' + F.a, '/uploads/.hidden/a.png', '/uploads/user//' + F.b]) {
    const res = await call('bob', 'PATCH', `/projects/${P.b}/canvas`, { upsert: [node('b-trick', { url: trick })] });
    assert.equal(res.status, 404, trick);
    assert.equal(res.json.nodeId, 'b-trick');
  }
  // Free text that quotes a path, another host, and a data: picture are no file of this server's.
  const text = await call('bob', 'PATCH', `/projects/${P.b}/canvas`, { upsert: [
    node('b-note', { text: `see ${ALICE}` }, 'sticky_note'), node('b-cdn', { url: `https://cdn.example.com${ALICE}` }), node('b-inline', { thumbnailUrl: 'data:image/png;base64,AAAA' }),
  ] });
  assert.equal(text.status, 200, JSON.stringify(text.json));
});

test('an ordinary canvas in the app\'s own data form saves exactly as before, also moved and as a version', { skip }, async () => {
  // Alice's files as uploads, generations, versions, sound and 3D leave them: each with its row.
  const file = (dir: string, ext: string) => `/uploads/${dir}/${randomUUID()}.${ext}`;
  const f = {
    still: file('user', 'png'), thumb: file('thumbs', 'webp'), before: file('generated', 'png'), original: file('user', 'png'),
    version: file('user', 'png'), film: file('user', 'mp4'), filmThumb: file('thumbs', 'webp'), sound: file('audio', 'mp3'),
    model: file('3d-models', 'glb'), reference: file('user', 'png'), oldAbsolute: file('generated', 'png'), relative: file('user', 'png'),
  };
  const ids = { still: randomUUID(), film: randomUUID(), track: randomUUID() };
  await db.insert(S.assets).values([
    { id: ids.still, workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: f.still, thumbnailUrl: f.thumb, filename: 's.png', mimeType: 'image/png', fileSize: 1 },
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: f.before, filename: 'b.png', mimeType: 'image/png', fileSize: 1 },
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: f.original, filename: 'o.png', mimeType: 'image/png', fileSize: 1 },
    { id: ids.film, workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'video', url: f.film, thumbnailUrl: f.filmThumb, filename: 'f.mp4', mimeType: 'video/mp4', fileSize: 1 },
    { workspaceId: W.a, projectId: null, createdById: U.alice, type: 'image', url: f.reference, filename: 'r.png', mimeType: 'image/png', fileSize: 1 },
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: `http://localhost:3001${f.oldAbsolute}`, filename: 'old.png', mimeType: 'image/png', fileSize: 1 },
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: f.relative, filename: 'rel.png', mimeType: 'image/png', fileSize: 1 },
  ]);
  await db.insert(S.assetVersions).values({ assetId: ids.still, version: 2, url: f.version, width: 8, height: 8, metadata: {}, status: 'active', createdBy: U.alice });
  await db.insert(S.audioTracks).values({ id: ids.track, projectId: P.a, filename: 'm.mp3', originalName: 'Musik.mp3', url: f.sound });
  await db.insert(S.world3dModels).values({ id: randomUUID(), workspaceId: W.a, filename: 'fyren.glb', originalName: 'fyren.glb', url: f.model, format: 'glb', fileSize: 1 });

  const group = randomUUID();
  const nodes = [
    node('img-1', { url: f.still, thumbnailUrl: `${f.thumb}?v=3`, assetId: ids.still, assetVersion: 2, previousUrl: f.before, originalUrl: f.original,
      prompt: 'a lighthouse at dawn', seed: 42, referenceImageUrls: [f.reference], aiDescription: 'A lighthouse', aiKeywords: ['sea', 'dawn'],
      createdBy: U.alice, createdByName: 'Alice', createdAt: '2026-11-20T10:00:00.000Z' }),
    node('img-2', { url: f.version, assetId: ids.still, assetVersion: 2, previousUrl: f.still, upscaled: true, upscaleScale: 2, upscaledFrom: 'img-1', sourceNodeId: 'img-1' }),
    node('vid-1', { url: f.film, thumbnailUrl: f.filmThumb, assetId: ids.film, duration: 5 }, 'video'),
    node(`audio-${ids.track}`, { audioTrackId: ids.track, filename: 'm.mp3', originalName: 'Musik.mp3', duration: 65, waveform: [0.1, 0.5, 0.3], url: f.sound }, 'audio'),
    node(`model3d-${randomUUID()}`, { url: f.model, filename: 'fyren.glb', model3d: true }),
    node('old-abs', { url: `http://localhost:3001${f.oldAbsolute}`, thumbnailUrl: `http://127.0.0.1:3001${f.oldAbsolute}` }),
    node('rel', { url: f.relative.slice(1) }),
    { ...node(group, { label: 'Akt 1', groupLabel: 'Akt 1', collapsed: true }, 'group') },
    { ...node('in-frame', { url: f.still }), groupId: group },
    node('note', { text: `Bilden ligger på ${f.still}`, color: '#ffd' }, 'sticky_note'),
    node('label', { text: 'Fyren', fillColor: '#000' }, 'text_label'),
    node('draw', { points: [[0, 0], [10, 10]], color: '#f00' }, 'freehand'),
    node('arrow', { points: [[0, 0], [5, 5]], dashed: true }, 'arrow'),
    node('hole', { canvasId: randomUUID(), targetCanvasId: randomUUID(), label: 'Scen 2' }, 'wormhole'),
    node('box', { shapeType: 'rect', fillColor: '#eee' }, 'shape'),
  ];
  const put = await call('alice', 'PUT', `/projects/${P.a}/canvas`, { nodes });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.deepEqual(put.json, { data: { saved: nodes.length } });
  const rows = await db.select().from(S.canvasObjects).where(eq(S.canvasObjects.projectId, P.a));
  for (const n of nodes) assert.deepEqual(rows.find((r) => r.id === n.id)?.data, storedOwnAddresses(n.data), `${n.id} is stored as the canvas route stored it before`);
  // Moved, with a node pasted from a take, and as a version.
  const moved = nodes.map((n, i) => ({ ...n, x: i * 10 }));
  const patch = await call('alice', 'PATCH', `/projects/${P.a}/canvas`, { upsert: [...moved, node('pasted', { url: f.film, thumbnailUrl: f.filmThumb })], remove: ['box'] });
  assert.equal(patch.status, 200, JSON.stringify(patch.json));
  const version = await call('alice', 'POST', `/scenes/${A.scene}/versions`, { name: 'Före ändring', nodes: moved, thumbnail: 'data:image/png;base64,AAAA' });
  assert.equal(version.status, 201, JSON.stringify(version.json));
  const versionWithPath = await call('alice', 'POST', `/scenes/${A.scene}/versions`, { nodes: moved, thumbnail: f.thumb });
  assert.equal(versionWithPath.status, 201, JSON.stringify(versionWithPath.json));
  await db.delete(S.canvasVersions).where(eq(S.canvasVersions.sceneId, A.scene));
});

test('upload first, then the canvas: a file just uploaded is the uploader\'s when the node that shows it is saved', { skip }, async () => {
  const upload = async (fields: Record<string, string>) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append('files', new Blob([await picture(120)], { type: 'image/png' }), 'drop.png');
    const res = await fetch(`${base}/api/assets/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token('bob')}` }, body: form });
    const json: any = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    return json.data[0].url as string;
  };
  // The app's order (Upload.swift `upload(files:workspaceId:projectId:)`, then the canvas save).
  const dropped = await upload({ workspaceId: W.b, projectId: P.b, autoAnalyze: '0' });
  const saved = await call('bob', 'PATCH', `/projects/${P.b}/canvas`, { upsert: [node('b-dropped', { url: dropped, filename: 'drop.png' })] });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  // In the same save as another new node, and in a workspace upload of no project.
  const library = await upload({ workspaceId: W.b, autoAnalyze: '0' });
  const both = await call('bob', 'PATCH', `/projects/${P.b}/canvas`, { upsert: [node('b-dropped', { url: dropped }), node('b-library', { url: library })] });
  assert.equal(both.status, 200, JSON.stringify(both.json));
  // Alice may not show Bob's upload: it is his.
  const theirs = await call('alice', 'PATCH', `/projects/${P.a}/canvas`, { upsert: [node('a-theirs', { url: dropped })] });
  assert.equal(theirs.status, 404);
  assert.equal(theirs.json.nodeId, 'a-theirs');
  // There is no upload without a row: one that names no workspace is refused by the policy.
  const form = new FormData();
  form.append('files', new Blob([await picture(121)], { type: 'image/png' }), 'loose.png');
  const loose = await fetch(`${base}/api/assets/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token('bob')}` }, body: form });
  assert.equal(loose.status, 400);
  for (const u of [dropped, library]) fs.rmSync(path.join(cwd, u), { force: true });
});

test('the cost: a canvas of 5 000 nodes naming 10 000 files, saved new, again, and as a full PUT', { skip }, async (t) => {
  const N = 5000;
  const files = Array.from({ length: N }, (_, i) => ({ url: `/uploads/user/big-${run}-${i}.png`, thumb: `/uploads/thumbs/big-${run}-${i}.webp` }));
  for (let i = 0; i < N; i += 1000) {
    await db.insert(S.assets).values(files.slice(i, i + 1000).map((f, j) => ({
      workspaceId: W.b, projectId: P.b, createdById: U.bob, type: 'image' as const, url: f.url, thumbnailUrl: f.thumb, filename: `big-${i + j}.png`, mimeType: 'image/png', fileSize: 1,
    })));
  }
  await db.delete(S.canvasObjects).where(eq(S.canvasObjects.projectId, P.b));
  const nodes = files.map((f, i) => ({ ...node(`big-${i}`, { url: f.url, thumbnailUrl: f.thumb, assetId: randomUUID(), prompt: `frame ${i}` }), x: i, y: i }));
  const time = async (label: string, fn: () => Promise<Answer>) => {
    const started = performance.now();
    const res = await fn();
    const ms = performance.now() - started;
    t.diagnostic(`timing: ${label}: ${ms.toFixed(0)} ms (status ${res.status})`);
    assert.ok(res.status < 300, `${label}: ${JSON.stringify(res.json).slice(0, 300)}`);
    return ms;
  };
  await time('PATCH, 5000 new nodes, 10000 paths in the batched lookup', () => call('bob', 'PATCH', `/projects/${P.b}/canvas`, { upsert: nodes }));
  await time('PATCH, the same 5000 nodes moved (all paths in the stored canvas)', () => call('bob', 'PATCH', `/projects/${P.b}/canvas`, { upsert: nodes.map((n) => ({ ...n, x: n.x + 1 })) }));
  await time('PUT, the full 5000 nodes', () => call('bob', 'PUT', `/projects/${P.b}/canvas`, { nodes }));
  // The check alone, for the report: the same canvas in the batched lookup and in the stored one.
  const { requireOwnCanvasMedia } = await import('../src/lib/canvas-media.js');
  const { mediaCaller } = await import('../src/lib/own-media.js');
  const caller = mediaCaller({ user: { userId: U.bob }, get: () => undefined } as any);
  let started = performance.now();
  const fresh = await requireOwnCanvasMedia(nodes, caller, null);
  t.diagnostic(`timing: the check alone, no stored canvas: ${(performance.now() - started).toFixed(0)} ms (${fresh.references} paths, ${fresh.looked} looked up)`);
  started = performance.now();
  const again = await requireOwnCanvasMedia(nodes, caller, P.b);
  t.diagnostic(`timing: the check alone, from the stored canvas: ${(performance.now() - started).toFixed(0)} ms (${again.stored} stored, ${again.looked} looked up)`);
  assert.equal(fresh.references, 2 * N);
  assert.equal(again.stored, 2 * N);
  await db.delete(S.canvasObjects).where(eq(S.canvasObjects.projectId, P.b));
  await db.delete(S.assets).where(inArray(S.assets.url, files.map((f) => f.url)));
});


// MARK: - The readers of stored paths

test('a reader of stored paths reads only the requesting user\'s files: one that is not is left out, said, and never read', { skip }, async () => {
  // A take in Bob's project that is Alice's asset (linked by id, not by a path: no row of Bob's
  // names her file), and one of his own. What a storyboard, a render or an export of his reads.
  const [aliceAsset] = await db.select({ id: S.assets.id }).from(S.assets).where(eq(S.assets.url, ALICE));
  const shots = { foreign: randomUUID(), own: randomUUID() };
  await db.insert(S.shots).values([{ id: shots.foreign, sceneId: B.scene, name: '2A', sortOrder: 5 }, { id: shots.own, sceneId: B.scene, name: '3A', sortOrder: 6 }]);
  await db.insert(S.takes).values([
    { shotId: shots.foreign, assetId: aliceAsset.id, version: 1, isSelected: true },
    { shotId: shots.own, assetId: B.asset, version: 1, isSelected: true },
  ]);
  const read: string[] = [];
  const realRead = fs.promises.readFile;
  (fs.promises as any).readFile = async (target: any, ...rest: any[]) => { read.push(String(target)); return (realRead as any)(target, ...rest); };
  const { syncBuiltinESMExports } = await import('node:module');
  syncBuiltinESMExports();
  try {
    const res = await fetch(`${base}/api/projects/${P.b}/storyboard/pdf`, { method: 'POST', headers: { Authorization: `Bearer ${token('bob')}`, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get('x-flimmer-skipped-media'), '1', 'the storyboard says one picture was left out');
    const pdf = Buffer.from(await res.arrayBuffer()).toString('latin1');
    assert.ok(pdf.includes('Picture left out: not one of your files'), 'under the frame');
    assert.ok(!read.some((f) => f.includes(F.a)), `Alice's file was not read: ${read.join(', ')}`);
    assert.ok(read.some((f) => f.includes(F.b)), 'Bob\'s own picture was');
    const exportRes = await call('bob', 'POST', '/export/csv', { projectId: P.b });
    assert.equal(exportRes.status, 200, exportRes.fingerprint.slice(0, 300));
    assert.match(exportRes.fingerprint, /x-flimmer-skipped-media: 1/, 'the export says one file was left out');
  } finally {
    (fs.promises as any).readFile = realRead;
    syncBuiltinESMExports();
    await db.delete(S.takes).where(inArray(S.takes.shotId, [shots.foreign, shots.own]));
    await db.delete(S.shots).where(inArray(S.shots.id, [shots.foreign, shots.own]));
  }
});
