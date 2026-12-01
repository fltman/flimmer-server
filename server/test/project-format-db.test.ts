/**
 * A project's frame rate and frame size against a real database, through the real routers,
 * auth and policy: who may change them, what is refused, the `project:updated` event, that the
 * exports and the render follow the project (and a request can still override it), the one
 * shot order across the database consumers, and uploaded file names.
 *
 * Needs a SEPARATE test database (never `videoproducer`) with the schema pushed; see
 * `tracks-db.test.ts`. Without TEST_DATABASE_URL these tests are skipped. No AI provider.
 * Uploads go to a temporary working directory, not the checkout.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
process.chdir(tempDir('format-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { WebSocket } = await import('ws');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { setupEventWebSocket } = await import('../src/services/ws-broadcast.js');
const { loadPicture } = await import('../src/services/exporters.js');
const { storyTimelines } = await import('../src/services/timeline-tracks.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: exportRoutes } = await import('../src/routes/export.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');

const fixture = JSON.parse(readFileSync(new URL('./fixtures/shot-order.json', import.meta.url), 'utf8')) as {
  shots: { id: string; name: string; sortOrder: number }[]; expected: string[];
};

const run = randomUUID().slice(0, 8);
const id = () => randomUUID();
const ids = {
  owner: id(), editor: id(), viewer: id(), outsider: id(), workspace: id(), project: id(), other: id(),
  story: id(), scene: id(), tied: id(), empty: id(), s1: id(), s2: id(), s3: id(),
};
type Who = 'owner' | 'editor' | 'viewer' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@format.test` });
/** The fixture's shot ids as row ids: uuids that sort as the fixture's ids do (the id is the
 * rule's last tie-break), different in every run. */
const tiedIds = new Map(fixture.shots.map((s) => [s.id, `000000${s.id.slice(3)}${id().slice(8)}`]));
const fixtureId = new Map([...tiedIds].map(([k, v]) => [v, k]));

let base = '';
let server: http.Server | undefined;

async function call(who: Who, method: string, path: string, body?: unknown) {
  const res = await fetch(base + '/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(who)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* an export */ }
  return { status: res.status, json, text };
}

before(async () => {
  if (skip) return;
  const people = ['owner', 'editor', 'viewer', 'outsider'] as const;
  await db.insert(S.users).values(people.map((who) => ({ id: ids[who], email: `${who}-${run}@format.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Format test', slug: `format-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.editor, role: 'editor' },
    { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' },
    // In the workspace, but not in the project: must not hear about it.
    { workspaceId: ids.workspace, userId: ids.outsider, role: 'editor' },
  ]);
  // Inserted without format columns: the defaults are what every existing project has.
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: 'Bildfrekvens', createdById: ids.owner },
    { id: ids.other, workspaceId: ids.workspace, name: 'Annat projekt', createdById: ids.owner },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.editor, role: 'editor' },
    { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
    { projectId: ids.other, userId: ids.owner, role: 'owner' },
  ]);
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Ett', sortOrder: 0 });
  await db.insert(S.scenes).values([
    { id: ids.scene, storyId: ids.story, name: 'Scen', sortOrder: 0 },
    { id: ids.tied, storyId: ids.story, name: 'Lika', sortOrder: 1 },
    { id: ids.empty, storyId: ids.story, name: 'Tom', sortOrder: 2 },
  ]);
  await db.insert(S.shots).values([
    { id: ids.s1, sceneId: ids.scene, name: 'Ett', sortOrder: 0, duration: 0.34 },
    { id: ids.s2, sceneId: ids.scene, name: 'Två', sortOrder: 1, duration: 2.55 },
    { id: ids.s3, sceneId: ids.scene, name: 'Tre', sortOrder: 2, duration: 1.001 },
    // The shot-order fixture, inserted in the file's order (which is not the expected order).
    ...fixture.shots.map((s) => ({ id: tiedIds.get(s.id)!, sceneId: ids.tied, name: s.name, sortOrder: s.sortOrder, duration: 1 })),
  ]);

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', projectRoutes);
  app.use('/api', exportRoutes);
  app.use('/api', audioRoutes);
  app.use('/api', assetRoutes);
  server = app.listen(0, '127.0.0.1');
  setupEventWebSocket(server);
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  const people = [ids.owner, ids.editor, ids.viewer, ids.outsider];
  await new Promise((r) => setTimeout(r, 300)); // thumbnails of the uploaded picture
  await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, people));
  await db.delete(S.users).where(inArray(S.users.id, people));
  await (db as any).$client.end();
});

const format = (p: any) => [p.fpsNum, p.fpsDen, p.frameWidth, p.frameHeight];

test('an existing project is 24 fps 1920×1080, in the project and in its exports', { skip }, async () => {
  const project = (await call('viewer', 'GET', `/projects/${ids.project}`)).json.data;
  assert.deepEqual(format(project), [24, 1, 1920, 1080]);
  const list = (await call('viewer', 'GET', `/workspaces/${ids.workspace}/projects`)).json.data;
  assert.deepEqual(format(list.find((p: any) => p.id === ids.project)), [24, 1, 1920, 1080]);
  const xml = (await call('viewer', 'POST', '/export/fcpxml', { projectId: ids.project, sceneIds: [ids.scene] })).text;
  assert.ok(xml.includes('<format id="r1" name="FFVideoFormat1080p24" frameDuration="1/24s" width="1920" height="1080"/>'));
  const edl = (await call('viewer', 'POST', '/export/edl', { projectId: ids.project, sceneIds: [ids.scene] })).text;
  assert.deepEqual(edl.split('\n').slice(0, 4), ['TITLE: Bildfrekvens', 'FCM: NON-DROP FRAME', '', '001  BL       V     C        00:00:00:00 00:00:00:08 00:00:00:00 00:00:00:08']);
});

test('owners and editors change the format; viewers and outsiders do not', { skip }, async () => {
  const film = { fpsNum: 24000, fpsDen: 1001 };
  assert.equal((await call('viewer', 'PATCH', `/projects/${ids.project}`, film)).status, 403);
  const refused = await call('outsider', 'PATCH', `/projects/${ids.project}`, film);
  assert.ok(refused.status === 403 || refused.status === 404, `outsider got ${refused.status}`);
  assert.deepEqual(format((await call('owner', 'GET', `/projects/${ids.project}`)).json.data), [24, 1, 1920, 1080]);

  const byEditor = await call('editor', 'PATCH', `/projects/${ids.project}`, { fpsNum: 25, fpsDen: 1, frameWidth: 3840, frameHeight: 2160 });
  assert.equal(byEditor.status, 200);
  assert.deepEqual(format(byEditor.json.data), [25, 1, 3840, 2160]);
  const byOwner = await call('owner', 'PATCH', `/projects/${ids.project}`, { frameWidth: 1080, frameHeight: 1920 });
  assert.deepEqual(format(byOwner.json.data), [25, 1, 1080, 1920], 'the rate is kept when only the size is sent');
  // The name alone still works as it did (older clients).
  const named = await call('owner', 'PATCH', `/projects/${ids.project}`, { name: 'Bildfrekvens' });
  assert.deepEqual(format(named.json.data), [25, 1, 1080, 1920]);
  // The other project is untouched.
  assert.deepEqual(format((await call('owner', 'GET', `/projects/${ids.other}`)).json.data), [24, 1, 1920, 1080]);
});

test('only the supported rates and sizes, and only in pairs', { skip }, async () => {
  const before = format((await call('owner', 'GET', `/projects/${ids.project}`)).json.data);
  for (const body of [
    { fpsNum: 24000 }, { fpsDen: 1001 }, { fpsNum: 23976, fpsDen: 1000 }, { fpsNum: 23.976, fpsDen: 1 }, { fpsNum: 48, fpsDen: 2 },
    { fpsNum: 0, fpsDen: 1 }, { fpsNum: 24, fpsDen: 0 }, { fpsNum: 120, fpsDen: 1 }, { fpsNum: '24', fpsDen: 1 },
    { frameWidth: 1920 }, { frameHeight: 1080 }, { frameWidth: 1920, frameHeight: 1920 }, { frameWidth: 0, frameHeight: 0 },
    { fpsNum: 24, fpsDen: 1, frameWidth: 123, frameHeight: 456 },
  ]) {
    const res = await call('owner', 'PATCH', `/projects/${ids.project}`, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(format((await call('owner', 'GET', `/projects/${ids.project}`)).json.data), before, 'a refused change changes nothing');
  for (const [num, den] of [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [50, 1], [60, 1]]) {
    assert.equal((await call('owner', 'PATCH', `/projects/${ids.project}`, { fpsNum: num, fpsDen: den })).status, 200, `${num}/${den}`);
  }
  for (const [w, h] of [[1280, 720], [2560, 1440], [3840, 2160], [1080, 1920], [1920, 1080]]) {
    assert.equal((await call('owner', 'PATCH', `/projects/${ids.project}`, { frameWidth: w, frameHeight: h })).status, 200, `${w}x${h}`);
  }
});

test('project:updated reaches the project\'s other members, and nobody else', { skip }, async () => {
  const listen = async (who: Who) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/events?token=${token(who)}&workspaceId=${ids.workspace}`);
    serverPaths.watchSocket(ws);
    const got: any[] = [];
    ws.on('message', (data) => got.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return { ws, got };
  };
  const viewer = await listen('viewer');
  const outsider = await listen('outsider');
  await new Promise((r) => setTimeout(r, 150)); // the server checks membership before it subscribes
  const res = await call('editor', 'PATCH', `/projects/${ids.project}`, { fpsNum: 24000, fpsDen: 1001 });
  assert.equal(res.status, 200);
  for (let i = 0; i < 40 && !viewer.got.some((e) => e.type === 'project:updated'); i++) await new Promise((r) => setTimeout(r, 25));
  const event = viewer.got.find((e) => e.type === 'project:updated');
  assert.ok(event, `the viewer got ${JSON.stringify(viewer.got)}`);
  assert.equal(event.payload.projectId, ids.project);
  assert.deepEqual(format(event.payload.project), [24000, 1001, 1920, 1080]);
  assert.deepEqual(outsider.got.filter((e) => e.type === 'project:updated'), [], 'a workspace member outside the project hears nothing');
  viewer.ws.close();
  outsider.ws.close();
});

test('the exports follow the project (23.976); a request can still override it', { skip }, async () => {
  assert.deepEqual(format((await call('owner', 'GET', `/projects/${ids.project}`)).json.data), [24000, 1001, 1920, 1080]);
  const body = { projectId: ids.project, sceneIds: [ids.scene] };
  const xml = (await call('viewer', 'POST', '/export/fcpxml', body)).text;
  assert.ok(xml.includes('<format id="r1" name="FFVideoFormat1080p2398" frameDuration="1001/24000s" width="1920" height="1080"/>'), xml.slice(0, 300));
  // 0.34 s, 2.55 s, 1.001 s at 24000/1001: cuts at frames 0, 8, 69, 93.
  assert.deepEqual([...xml.matchAll(/\n {12}<gap offset="([^"]+)" name="[^"]+" start="0s" duration="([^"]+)"/g)].map((m) => [m[1], m[2]]),
    [['0s', '8008/24000s'], ['8008/24000s', '61061/24000s'], ['69069/24000s', '24024/24000s']]);
  const edl = (await call('viewer', 'POST', '/export/edl', body)).text.split('\n');
  assert.deepEqual(edl.slice(0, 3), ['TITLE: Bildfrekvens', 'FCM: NON-DROP FRAME', '* FRAME RATE: 23.976 (24000/1001). NON-DROP TIMECODE COUNTING 24 FRAMES PER SECOND']);
  assert.ok(edl.includes('003  BL       V     C        00:00:00:00 00:00:01:00 00:00:02:21 00:00:03:21'), edl.join('\n'));
  const davinci = (await call('viewer', 'POST', '/export/davinci', body)).text;
  assert.ok(davinci.includes('<timebase>24</timebase>') && davinci.includes('<ntsc>TRUE</ntsc>') && !davinci.includes('<ntsc>FALSE</ntsc>'));
  const csv = (await call('viewer', 'POST', '/export/csv', body)).text.split('\n');
  assert.ok(csv[2].endsWith('"2.544208","0.333667"'), csv[2]); // 61 and 8 frames of 1001/24000 s
  const zip = await fetch(`${base}/api/export/fcpxml-package`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token('viewer')}` }, body: JSON.stringify(body),
  });
  assert.equal(zip.status, 200);
  assert.ok(Buffer.from(await zip.arrayBuffer()).includes(Buffer.from('frameDuration="1001/24000s"')), 'the package\'s FCPXML is stored, in the project\'s rate');

  // Older clients send fps, width and height: they get exactly those.
  const old = (await call('viewer', 'POST', '/export/fcpxml', { ...body, fps: 25, width: 1280, height: 720 })).text;
  assert.ok(old.includes('<format id="r1" name="FFVideoFormat720p25" frameDuration="1/25s" width="1280" height="720"/>'));
  // An exact rate, or the decimal name of an NTSC rate.
  const exact = (await call('viewer', 'POST', '/export/fcpxml', { ...body, fpsNum: 30000, fpsDen: 1001 })).text;
  assert.ok(exact.includes('name="FFVideoFormat1080p2997" frameDuration="1001/30000s"'));
  const decimal = (await call('viewer', 'POST', '/export/fcpxml', { ...body, fps: 29.97 })).text;
  assert.ok(decimal.includes('frameDuration="1001/30000s"'));
  // Only the size: the project's rate stays.
  const sized = (await call('viewer', 'POST', '/export/fcpxml', { ...body, width: 1280, height: 720 })).text;
  assert.ok(sized.includes('name="FFVideoFormat720p2398" frameDuration="1001/24000s" width="1280" height="720"'));
  for (const bad of [{ fps: 0 }, { fps: 23.5 }, { fps: 61 }, { fpsNum: 24000 }, { fpsNum: 1, fpsDen: 2 }, { fpsNum: 24000, fpsDen: 1.001 }]) {
    assert.equal((await call('viewer', 'POST', '/export/fcpxml', { ...body, ...bad })).status, 400, JSON.stringify(bad));
  }
});

test('the render takes the project\'s format: a request needs no fps, width or height', { skip }, async () => {
  // Only shots without a picture in these scenes, so nothing is rendered (no ffmpeg here):
  // the answer shows that the body was accepted and how far the route got.
  const body = { codec: 'h264', includeAudio: false, sceneIds: [ids.scene] };
  const none = await call('owner', 'POST', `/projects/${ids.project}/render`, body);
  assert.equal(none.status, 400);
  assert.equal(none.json.error, 'No renderable segments found');
  const old = await call('owner', 'POST', `/projects/${ids.project}/render`, { ...body, width: 1920, height: 1080, fps: 24 });
  assert.equal(old.json.error, 'No renderable segments found', 'the older client\'s body is still accepted');
  const bad = await call('owner', 'POST', `/projects/${ids.project}/render`, { ...body, fps: 23.5 });
  assert.equal(bad.json.error, 'Validation failed');
  assert.equal((await call('viewer', 'POST', `/projects/${ids.project}/render`, body)).status, 403);
});

test('one shot order: the shot list, the render\'s rows, track planning, the exports and a move agree', { skip }, async () => {
  const expected = fixture.expected;
  const fid = (uuid: string) => fixtureId.get(uuid)!;
  // The shot list as the server hands it out (the web client keeps this order).
  const scene = (await call('viewer', 'GET', `/scenes/${ids.tied}`)).json.data;
  assert.deepEqual(scene.shots.map((s: any) => fid(s.id)), expected, 'GET /scenes/:id');
  // What the render concatenates.
  const { picture } = await loadPicture(ids.project, { sceneIds: [ids.tied] }, (await import('../src/lib/own-media.js')).mediaCaller({ user: { userId: ids.owner }, get: () => undefined }));
  assert.deepEqual(picture.segments.map((s) => fid(s.shot.id)), expected, 'render');
  // Track planning (linked audio follows these starts).
  const [timeline] = await storyTimelines(ids.project);
  assert.deepEqual(timeline.shots.filter((s) => s.sceneId === ids.tied).map((s) => fid(s.id)), expected, 'storyTimelines');
  // An export, read back.
  const edl = (await call('viewer', 'POST', '/export/edl', { projectId: ids.project, sceneIds: [ids.tied] })).text;
  const names = new Map(fixture.shots.map((s) => [s.id, s.name]));
  assert.deepEqual(edl.split('\n').filter((l) => l.startsWith('* FROM CLIP NAME:')).map((l) => l.slice(18).normalize('NFC')),
    expected.map((e) => names.get(e)!.normalize('NFC').replace(/\s+/g, ' ').trim()), 'edl');

  // A move renumbers the scene from the same order: moving the last shot first leaves the
  // others exactly as they were shown.
  const last = tiedIds.get(expected[expected.length - 1])!;
  const moved = await call('editor', 'PATCH', `/shots/${last}`, { position: 0 });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  const after = await db.select({ id: S.shots.id, sortOrder: S.shots.sortOrder }).from(S.shots).where(eq(S.shots.sceneId, ids.tied));
  assert.deepEqual(after.sort((a, b) => a.sortOrder - b.sortOrder).map((s) => fid(s.id)), [expected[expected.length - 1], ...expected.slice(0, -1)], 'after a move');
  assert.deepEqual(after.map((s) => s.sortOrder), expected.map((_, i) => i), 'renumbered 0…n−1: no ties left');
});

test('uploads keep their names: "röst.wav" as NFC and as NFD, audio and pictures', { skip }, async () => {
  const wav = Buffer.alloc(44 + 4410 * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 8820, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(8820, 40);
  for (const name of ['röst.wav', 'röst.wav']) {
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), name);
    const res = await fetch(`${base}/api/projects/${ids.project}/audio/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token('editor')}` }, body: form });
    assert.equal(res.status, 200);
    const clip = (await res.json() as any).data;
    assert.equal(clip.originalName, 'röst.wav');
    const [row] = await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, clip.id));
    assert.equal(row.originalName, 'röst.wav', 'stored composed, not as rÃ¶st.wav');
    assert.match(row.filename, /^[0-9a-f-]{36}\.wav$/);
  }
  // The export names the clip as it was uploaded.
  const xml = (await call('viewer', 'POST', '/export/fcpxml', { projectId: ids.project, sceneIds: [ids.scene] })).text;
  assert.ok(xml.includes('name="röst.wav"') && !xml.includes('Ã'));

  // A 1×1 PNG through the asset upload.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const form = new FormData();
  form.append('files', new Blob([png], { type: 'image/png' }), 'Sjön i dimma – skiss.png');
  form.append('workspaceId', ids.workspace);
  form.append('projectId', ids.project);
  const res = await fetch(`${base}/api/assets/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token('editor')}` }, body: form });
  assert.equal(res.status, 200);
  const [uploaded] = (await res.json() as any).data;
  assert.equal(uploaded.filename, 'Sjön i dimma – skiss.png');
  const [asset] = await db.select().from(S.assets).where(eq(S.assets.url, uploaded.url));
  assert.equal(asset.filename, 'Sjön i dimma – skiss.png');
  assert.match(uploaded.url, /\.png$/, 'the stored file keeps its extension');
});
