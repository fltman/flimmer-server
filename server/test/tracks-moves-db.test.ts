/**
 * Linked audio when shots move, shots into empty scenes, and lazy track creation, against a
 * real database through the real routers, auth and policy (as tracks-db.test.ts).
 *
 * Needs a SEPARATE test database (never `videoproducer`), with the schema pushed:
 *   createdb flimmer_tracks_test
 *   DATABASE_URL=postgresql://…/flimmer_tracks_test npx --no drizzle-kit push --force
 *   TEST_DATABASE_URL=postgresql://…/flimmer_tracks_test npm test
 * Without TEST_DATABASE_URL these tests are skipped. Each test seeds its own project and the
 * run deletes everything afterwards. No AI provider; the one upload is a tiny generated WAV
 * written to a temporary folder.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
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
// Routers create upload folders in the working directory: keep them out of the checkout.
process.chdir(tempDir('tracks-moves-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { ensureAudioTracks, listTracks } = await import('../src/services/timeline-tracks.js');
const { moveHooks } = await import('../src/services/shot-moves.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');
const { default: trackRoutes } = await import('../src/routes/timeline-tracks.js');
const { trackNaming, TRACK_NAME_HEADER } = await import('../src/lib/track-names.js');

const run = randomUUID().slice(0, 8);
const owner = randomUUID();
const workspace = randomUUID();
const token = generateAccessToken({ userId: owner, email: `owner-${run}@tracks-moves.test` });
let base = '';
let server: http.Server | undefined;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + '/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

const iso = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));

/**
 * A project with one story: scene A (a1 2 s, a2 2 s), scene B (b1 4 s), and an empty scene E
 * between them (A, E, B). Timeline: a1 0–2, a2 2–4, b1 4–8.
 */
async function project() {
  const p = { id: randomUUID(), story: randomUUID(), A: randomUUID(), E: randomUUID(), B: randomUUID(), a1: randomUUID(), a2: randomUUID(), b1: randomUUID() };
  await db.insert(S.projects).values({ id: p.id, workspaceId: workspace, name: `Moves ${run}`, createdById: owner });
  await db.insert(S.projectMembers).values({ projectId: p.id, userId: owner, role: 'owner' });
  await db.insert(S.stories).values({ id: p.story, projectId: p.id, name: 'Story', sortOrder: 0 });
  await db.insert(S.scenes).values([
    { id: p.A, storyId: p.story, name: 'A', sortOrder: 0 },
    { id: p.E, storyId: p.story, name: 'E', sortOrder: 1 },
    { id: p.B, storyId: p.story, name: 'B', sortOrder: 2 },
  ]);
  await db.insert(S.shots).values([
    { id: p.a1, sceneId: p.A, name: 'a1', sortOrder: 0, duration: 2 },
    { id: p.a2, sceneId: p.A, name: 'a2', sortOrder: 1, duration: 2 },
    { id: p.b1, sceneId: p.B, name: 'b1', sortOrder: 0, duration: 4 },
  ]);
  return p;
}

async function clip(projectId: string, fields: Partial<typeof S.audioTracks.$inferInsert>) {
  const id = randomUUID();
  await db.insert(S.audioTracks).values({
    id, projectId, filename: `${id}.wav`, originalName: `${id}.wav`, url: `/uploads/audio/${id}.wav`, duration: 10,
    startTime: 0, endTime: 10, ...fields,
  });
  return id;
}

async function addTrack(projectId: string, name: string, locked = false) {
  const r = await call('POST', `/projects/${projectId}/timeline-tracks`, { name });
  assert.equal(r.status, 201);
  if (locked) assert.equal((await call('PATCH', `/timeline-tracks/${r.json.data.id}`, { locked: true })).status, 200);
  return r.json.data.id as string;
}

/** Everything a move may change: shots (scene, order), clips (scene, track) and tracks. */
async function state(projectId: string) {
  const p = await db.select().from(S.projects).where(eq(S.projects.id, projectId));
  assert.equal(p.length, 1);
  const stories = await db.select().from(S.stories).where(eq(S.stories.projectId, projectId));
  const scenes = await db.select().from(S.scenes).where(inArray(S.scenes.storyId, stories.map((s) => s.id)));
  const shots = await db.select().from(S.shots).where(inArray(S.shots.sceneId, scenes.map((s) => s.id)));
  const clips = await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, projectId));
  const tracks = await listTracks(projectId);
  return JSON.stringify({
    scenes: scenes.map((s) => [s.id, s.sortOrder]).sort(),
    shots: shots.map((s) => [s.id, s.sceneId, s.sortOrder, s.duration]).sort(),
    clips: clips.map((c) => [c.id, c.sceneId, c.trackId, c.linkedShotId, c.timelineOffset]).sort(),
    tracks: tracks.map((t) => [t.id, t.name, t.position, t.locked]),
  });
}
const trackOf = async (clipId: string) => (await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, clipId)))[0].trackId;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: owner, email: `owner-${run}@tracks-moves.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: workspace, name: 'Tracks moves test', slug: `tracks-moves-${run}`, ownerId: owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: workspace, userId: owner, role: 'owner' });
  const app = express();
  app.use(express.json());
  app.use('/api', trackNaming);   // as index.ts
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', projectRoutes);
  app.use('/api', audioRoutes);
  app.use('/api', trackRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace)); // cascades projects, tracks, clips, shots
  await db.delete(S.activityLog).where(eq(S.activityLog.userId, owner));
  await db.delete(S.users).where(eq(S.users.id, owner));
  await (db as any).$client.end();
});

// MARK: - Lazy tracks

test('a project without audio gets no track; its first clip brings "Audio 1" (no header: the server\'s English default)', { skip }, async () => {
  const p = await project();
  assert.deepEqual((await call('GET', `/projects/${p.id}/timeline-tracks`)).json.data, []);
  assert.deepEqual((await call('GET', `/projects/${p.id}/audio`)).json.data, []);
  assert.deepEqual(await ensureAudioTracks(p.id), { changed: false, created: 0, assigned: 0 });
  assert.equal((await listTracks(p.id)).length, 0, 'reading never creates an empty track');

  // The first clip (an upload: a tiny silent WAV) brings the first track.
  const wav = Buffer.alloc(44 + 800);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 800, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(800, 40);
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'tyst.wav');
  form.append('sceneId', p.A);
  const res = await fetch(`${base}/api/projects/${p.id}/audio/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  assert.equal(res.status, 200);
  const uploaded = (await res.json() as any).data;
  const tracks = await listTracks(p.id);
  assert.deepEqual(tracks.map((t) => [t.name, t.position]), [['Audio 1', 0]]);
  assert.equal(uploaded.trackId, tracks[0].id);

  // A sibling take of it lands next to it, in the same project: still tracks, never empty ones.
  const take = await clip(p.id, { sourceTrackId: uploaded.id, sceneId: p.A, endTime: 0.05, duration: 0.05, createdAt: iso(5) });
  await ensureAudioTracks(p.id);
  assert.ok(await trackOf(take));
});

test('"+ Spår" in a project without tracks makes "Audio 1"; the migration leaves trackless projects alone', { skip }, async () => {
  const p = await project();
  const before = await state(p.id);
  // The migration runs ensureAudioTracks on every project: nothing for one without audio.
  assert.deepEqual(await ensureAudioTracks(p.id), { changed: false, created: 0, assigned: 0 });
  assert.equal(await state(p.id), before);
  const r = await call('POST', `/projects/${p.id}/timeline-tracks`, {});
  assert.equal(r.status, 201);
  assert.equal(r.json.data.name, 'Audio 1');
  // An empty track made earlier (as the old code did) is kept, and the next clip uses it.
  const c = await clip(p.id, { timelineOffset: 1, endTime: 1, sceneId: p.A, createdAt: iso(6) });
  await ensureAudioTracks(p.id);
  assert.equal(await trackOf(c), r.json.data.id);
  assert.equal((await listTracks(p.id)).length, 1);
});

test('an app in English gets "Audio n" for every track the server makes, one in Swedish "Ljud n", one without the header "Audio n"; a bad header is refused', { skip }, async () => {
  const english = { [TRACK_NAME_HEADER]: encodeURIComponent('Audio {n}') };
  const p = await project();
  // The first tracks, from clips laid out before tracks existed (a read makes them).
  await clip(p.id, { timelineOffset: 0, endTime: 2, sceneId: p.A, createdAt: iso(1) });
  await clip(p.id, { timelineOffset: 1, endTime: 2, sceneId: p.A, createdAt: iso(2) });
  const read = await call('GET', `/projects/${p.id}/timeline-tracks`, undefined, english);
  assert.deepEqual(read.json.data.map((t: any) => t.name), ['Audio 1', 'Audio 2']);
  // "+ Track" without a name.
  const added = await call('POST', `/projects/${p.id}/timeline-tracks`, {}, english);
  assert.equal(added.json.data.name, 'Audio 3');
  // A shot move that leaves linked audio no room: the new track as well.
  const [t1, t2, t3] = read.json.data.map((t: any) => t.id).concat(added.json.data.id);
  const linked = await clip(p.id, { linkedShotId: p.b1, sceneId: p.B, endTime: 2, createdAt: iso(3), trackId: t3 });
  // Scene B first: b1 plays 0–4 and its clip 0–2, where every track already has a clip.
  await clip(p.id, { timelineOffset: 0, endTime: 2, createdAt: iso(4), trackId: t3 });
  const moved = await call('PUT', `/stories/${p.story}/scene-order`, { sceneIds: [p.B, p.A, p.E] }, english);
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.json.data.linkedAudio.createdTracks.map((t: any) => t.name), ['Audio 4']);
  assert.equal(await trackOf(linked), moved.json.data.linkedAudio.createdTracks[0].id);
  // In Swedish: the app's pattern, kept as the track's name.
  const swedish = await call('POST', `/projects/${p.id}/timeline-tracks`, {}, { [TRACK_NAME_HEADER]: encodeURIComponent('Ljud {n}') });
  assert.equal(swedish.json.data.name, 'Ljud 5');
  // Without the header (an app from before it, another client): the server's English default.
  const plain = await call('POST', `/projects/${p.id}/timeline-tracks`, {});
  assert.equal(plain.json.data.name, 'Audio 6');
  // A header the server does not take: 400 with its code, and nothing made.
  const count = (await listTracks(p.id)).length;
  const bad = await call('POST', `/projects/${p.id}/timeline-tracks`, {}, { [TRACK_NAME_HEADER]: encodeURIComponent('Spår') });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'invalid_track_name');
  assert.equal(bad.json.reason, 'needs_one_n');
  assert.equal((await listTracks(p.id)).length, count);
});

// MARK: - Locked tracks refuse

test('a shot whose linked audio is in a locked track does not move (423), and nothing changes', { skip }, async () => {
  const p = await project();
  const linked = await clip(p.id, { linkedShotId: p.a1, sceneId: p.A, endTime: 1, createdAt: iso(1) });
  await ensureAudioTracks(p.id);
  const [t] = await listTracks(p.id);
  assert.equal((await call('PATCH', `/timeline-tracks/${t.id}`, { locked: true })).status, 200);
  const before = await state(p.id);

  for (const body of [{ position: 1 }, { sceneId: p.B, position: 0 }, { sceneId: p.E }, { sceneId: p.B, name: 'renamed' }]) {
    const r = await call('PATCH', `/shots/${p.a1}`, body);
    assert.equal(r.status, 423, JSON.stringify(body));
    assert.equal(r.json.error, 'track_locked');
    assert.deepEqual(r.json.trackIds, [t.id]);
    assert.deepEqual(r.json.clipIds, [linked]);
    assert.equal(await state(p.id), before, `${JSON.stringify(body)} rolled back`);
  }
  // A scene reorder that moves scene A moves its shots: refused too.
  const r = await call('PUT', `/stories/${p.story}/scene-order`, { sceneIds: [p.B, p.A, p.E] });
  assert.equal(r.status, 423);
  assert.equal(await state(p.id), before);
  // Another shot (no locked audio) still moves; the locked clip stays in its track.
  assert.equal((await call('PATCH', `/shots/${p.b1}`, { sceneId: p.A, position: 2 })).status, 200);
  assert.equal(await trackOf(linked), t.id);
  // Unlocked, the move goes through.
  assert.equal((await call('PATCH', `/timeline-tracks/${t.id}`, { locked: false })).status, 200);
  assert.equal((await call('PATCH', `/shots/${p.a1}`, { sceneId: p.B, position: 0 })).status, 200);
});

// MARK: - Overlaps

test('a linked clip that would overlap goes to the first track where it fits; undo restores exactly', { skip }, async () => {
  const p = await project();
  // Ljud 1: linked to a1 (0–2) and a free clip at 4–6. Ljud 2: a free clip at 4–5 (blocks it).
  // Ljud 3: free at 0–1 only (room at 4–6).
  const t1 = await addTrack(p.id, 'Ljud 1');
  const t2 = await addTrack(p.id, 'Ljud 2');
  const t3 = await addTrack(p.id, 'Ljud 3');
  const linked = await clip(p.id, { linkedShotId: p.a1, sceneId: p.A, endTime: 2, createdAt: iso(1), trackId: t1 });
  await clip(p.id, { timelineOffset: 4, endTime: 2, createdAt: iso(2), trackId: t1 });
  await clip(p.id, { timelineOffset: 4, endTime: 1, createdAt: iso(3), trackId: t2 });
  await clip(p.id, { timelineOffset: 0, endTime: 1, createdAt: iso(4), trackId: t3 });
  const before = await state(p.id);

  // a1 first in scene B: a2 0–2, a1 2–4, b1 4–8. Its clip (2–4) still fits in Ljud 1.
  const same = await call('PATCH', `/shots/${p.a1}`, { sceneId: p.B, position: 0 });
  assert.equal(same.status, 200);
  assert.deepEqual(same.json.data.linkedAudio.retracked, []);
  assert.equal(await trackOf(linked), t1);
  // Back, as an undo does it (restoreTracks: no tracks chosen).
  const back = await call('PATCH', `/shots/${p.a1}`, { sceneId: p.A, position: 0, restoreTracks: {} });
  assert.equal(back.status, 200);
  assert.equal(await state(p.id), before, 'moved back exactly');

  // Make a2 4 s long: a1 after a2 starts at 4 → 4–6 overlaps in Ljud 1 and Ljud 2, fits Ljud 3.
  assert.equal((await call('PATCH', `/shots/${p.a2}`, { duration: 4 })).status, 200);
  const before2 = await state(p.id);
  const moved = await call('PATCH', `/shots/${p.a1}`, { position: 1 });
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.json.data.linkedAudio.retracked, [{ clipId: linked, fromTrackId: t1, toTrackId: t3 }]);
  assert.deepEqual(moved.json.data.linkedAudio.createdTracks, []);
  assert.equal(await trackOf(linked), t3);

  // The undo: back to position 0 with the clip back in Ljud 1.
  const undo = await call('PATCH', `/shots/${p.a1}`, { position: 0, restoreTracks: { clipTracks: { [linked]: t1 }, removeTracks: [] } });
  assert.equal(undo.status, 200);
  assert.equal(await state(p.id), before2, 'tracks and positions as before');
});

test('a linked clip with no room anywhere gets a new track; undo removes it again', { skip }, async () => {
  const p = await project();
  const t1 = await addTrack(p.id, 'Ljud 1');
  const t2 = await addTrack(p.id, 'Musik', true); // locked: never a target
  const linked = await clip(p.id, { linkedShotId: p.b1, sceneId: p.B, endTime: 2, createdAt: iso(1), trackId: t1 });
  await clip(p.id, { timelineOffset: 0, endTime: 2, createdAt: iso(2), trackId: t1 }); // 0–2 in Ljud 1
  await clip(p.id, { timelineOffset: 0, endTime: 8, createdAt: iso(3), trackId: t2 }); // Musik is full anyway
  const before = await state(p.id);

  // Scene B first: b1 plays 0–4, its clip 0–2 → on top of the free clip in Ljud 1.
  const r = await call('PUT', `/stories/${p.story}/scene-order`, { sceneIds: [p.B, p.A, p.E] });
  assert.equal(r.status, 200);
  const audio = r.json.data.linkedAudio;
  assert.equal(audio.createdTracks.length, 1);
  const made = audio.createdTracks[0];
  assert.deepEqual([made.name, made.position], ['Audio 3', 2]);
  assert.deepEqual(audio.retracked, [{ clipId: linked, fromTrackId: t1, toTrackId: made.id }]);
  assert.equal(await trackOf(linked), made.id);

  // Undo: the old order, the clip back, the new track gone.
  const undo = await call('PUT', `/stories/${p.story}/scene-order`, {
    sceneIds: [p.A, p.E, p.B], restoreTracks: { clipTracks: { [linked]: t1 }, removeTracks: [made.id] },
  });
  assert.equal(undo.status, 200);
  assert.deepEqual(undo.json.data.linkedAudio.removedTracks, [made.id]);
  assert.equal(await state(p.id), before);
  // Undo with ids of another project is refused by the policy.
  const q = await project();
  const foreign = await addTrack(q.id, 'Ljud 1');
  const cross = await call('PATCH', `/shots/${p.a1}`, { position: 1, restoreTracks: { clipTracks: { [linked]: foreign } } });
  assert.ok([403, 404].includes(cross.status), String(cross.status));
});

test('a shot move is one transaction: a failure before commit leaves shots, clips and tracks as they were', { skip }, async () => {
  const p = await project();
  const t1 = await addTrack(p.id, 'Ljud 1');
  const linked = await clip(p.id, { linkedShotId: p.b1, sceneId: p.B, endTime: 2, createdAt: iso(1), trackId: t1 });
  await clip(p.id, { timelineOffset: 0, endTime: 2, createdAt: iso(2), trackId: t1 });
  const before = await state(p.id);
  // b1 to the front of A: would renumber both scenes, re-scene its clip and create a track.
  moveHooks.beforeCommit = async () => { throw new Error('injected failure'); };
  const originalError = console.error;
  console.error = () => {};
  try {
    const r = await call('PATCH', `/shots/${p.b1}`, { sceneId: p.A, position: 0, name: 'b1 moved' });
    assert.equal(r.status, 500);
  } finally {
    moveHooks.beforeCommit = undefined;
    console.error = originalError;
  }
  assert.equal(await state(p.id), before, 'rolled back');
  // Without the failure the same move does all of it at once.
  const r = await call('PATCH', `/shots/${p.b1}`, { sceneId: p.A, position: 0, name: 'b1 moved' });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.name, 'b1 moved');
  assert.equal(r.json.data.linkedAudio.createdTracks.length, 1);
  assert.equal(await trackOf(linked), r.json.data.linkedAudio.createdTracks[0].id);
  const [row] = await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, linked));
  assert.equal(row.sceneId, p.A);
});

// MARK: - Empty scenes

test('a shot can be moved into an empty scene, and out again leaves it empty', { skip }, async () => {
  const p = await project();
  const r = await call('PATCH', `/shots/${p.a2}`, { sceneId: p.E, position: 5 });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.sceneId, p.E);
  assert.equal(r.json.data.sortOrder, 0);
  const order = async (sceneId: string) => (await db.select().from(S.shots).where(eq(S.shots.sceneId, sceneId)))
    .sort((a, b) => a.sortOrder - b.sortOrder).map((s) => s.name);
  assert.deepEqual(await order(p.A), ['a1']);
  assert.deepEqual(await order(p.E), ['a2']);
  assert.equal((await call('PATCH', `/shots/${p.a2}`, { sceneId: p.A, position: 1 })).status, 200);
  assert.deepEqual(await order(p.E), []);
});

// MARK: - Shot length

test('a longer shot moves later linked clips; one that would overlap goes to a track where it fits; undo restores exactly', { skip }, async () => {
  const p = await project();
  // Timeline: a1 0–2, a2 2–4, b1 4–8. Ljud 1: b1's clip (4–6) and a free clip at 6–8.
  // Ljud 2: a free clip at 6–7. Ljud 3 (locked): empty, never a target. Ljud 4: free at 0–1.
  const t1 = await addTrack(p.id, 'Ljud 1');
  const t2 = await addTrack(p.id, 'Ljud 2');
  const t3 = await addTrack(p.id, 'Ljud 3', true);
  const t4 = await addTrack(p.id, 'Ljud 4');
  const linked = await clip(p.id, { linkedShotId: p.b1, sceneId: p.B, endTime: 2, createdAt: iso(1), trackId: t1 });
  await clip(p.id, { timelineOffset: 6, endTime: 2, createdAt: iso(2), trackId: t1 });
  await clip(p.id, { timelineOffset: 6, endTime: 1, createdAt: iso(3), trackId: t2 });
  await clip(p.id, { timelineOffset: 0, endTime: 1, createdAt: iso(4), trackId: t4 });
  const ownClip = await clip(p.id, { linkedShotId: p.a1, sceneId: p.A, endTime: 2, createdAt: iso(5), trackId: t1 });
  const before = await state(p.id);

  // a1 3 s: b1 starts at 5, its clip 5–7 overlaps in Ljud 1 and 2, Ljud 3 is locked → Ljud 4.
  const r = await call('PATCH', `/shots/${p.a1}`, { duration: 3 });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.duration, 3);
  assert.deepEqual(r.json.data.linkedAudio.retracked, [{ clipId: linked, fromTrackId: t1, toTrackId: t4 }]);
  assert.deepEqual(r.json.data.linkedAudio.createdTracks, []);
  assert.equal(await trackOf(linked), t4);
  assert.equal(await trackOf(ownClip), t1, "the resized shot's own clip keeps its start and its track");
  assert.equal(await trackOf(linked) === t3, false);

  // The undo: the old length with the clip back in Ljud 1.
  const undo = await call('PATCH', `/shots/${p.a1}`, { duration: 2, restoreTracks: { clipTracks: { [linked]: t1 }, removeTracks: [] } });
  assert.equal(undo.status, 200);
  assert.equal(await state(p.id), before, 'length, tracks and positions as before');

  // Shorter, so nothing collides: nothing changes track.
  const shorter = await call('PATCH', `/shots/${p.a2}`, { duration: 1.5 });
  assert.equal(shorter.status, 200);
  assert.deepEqual(shorter.json.data.linkedAudio.retracked, []);
});

test('a length change that would shift linked audio in a locked track is refused; unlocked, a track is made; one transaction', { skip }, async () => {
  const p = await project();
  const t1 = await addTrack(p.id, 'Ljud 1');
  const linked = await clip(p.id, { linkedShotId: p.b1, sceneId: p.B, endTime: 2, createdAt: iso(1), trackId: t1 });
  await clip(p.id, { timelineOffset: 6, endTime: 2, createdAt: iso(2), trackId: t1 });
  const music = await addTrack(p.id, 'Musik');
  const lockedClip = await clip(p.id, { linkedShotId: p.b1, sceneId: p.B, endTime: 2, createdAt: iso(3), trackId: music });
  await clip(p.id, { timelineOffset: 6, endTime: 2, createdAt: iso(4), trackId: music });
  assert.equal((await call('PATCH', `/timeline-tracks/${music}`, { locked: true })).status, 200);
  const before = await state(p.id);

  // a2 4 s would shift b1 (and its clip in the locked Musik) to 6: refused, nothing changes.
  const refused = await call('PATCH', `/shots/${p.a2}`, { duration: 4 });
  assert.equal(refused.status, 423);
  assert.equal(refused.json.error, 'track_locked');
  assert.deepEqual(refused.json.trackIds, [music]);
  assert.deepEqual(refused.json.clipIds, [lockedClip]);
  assert.equal(await state(p.id), before, 'the length and every track as before');

  // b1 is the last shot: its new length shifts nothing (its own clips keep their start), so the
  // locked track does not stand in the way.
  const last = await call('PATCH', `/shots/${p.b1}`, { duration: 5 });
  assert.equal(last.status, 200);
  assert.deepEqual(last.json.data.linkedAudio.retracked, []);
  assert.equal((await call('PATCH', `/shots/${p.b1}`, { duration: 4 })).status, 200);
  assert.equal(await state(p.id), before);

  // Unlocked (what "Lås upp spåret och ändra" does first).
  assert.equal((await call('PATCH', `/timeline-tracks/${music}`, { locked: false })).status, 200);
  const unlocked = await state(p.id);

  // A failure before commit rolls the length back too.
  moveHooks.beforeCommit = async () => { throw new Error('injected failure'); };
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal((await call('PATCH', `/shots/${p.a2}`, { duration: 4 })).status, 500);
  } finally {
    moveHooks.beforeCommit = undefined;
    console.error = originalError;
  }
  assert.equal(await state(p.id), unlocked, 'rolled back');

  // a2 4 s: b1 at 6, both its clips 6–8 overlap the free clips in their tracks: each gets a
  // new track (none of the others has room).
  const r = await call('PATCH', `/shots/${p.a2}`, { duration: 4 });
  assert.equal(r.status, 200);
  const audio = r.json.data.linkedAudio;
  assert.equal(audio.createdTracks.length, 2);
  const created = audio.createdTracks.map((t: { id: string }) => t.id);
  assert.deepEqual(audio.retracked.map((m: { clipId: string }) => m.clipId), [linked, lockedClip]);
  assert.deepEqual(audio.retracked.map((m: { toTrackId: string }) => m.toTrackId), created);

  const undo = await call('PATCH', `/shots/${p.a2}`, {
    duration: 2, restoreTracks: { clipTracks: { [linked]: t1, [lockedClip]: music }, removeTracks: created },
  });
  assert.equal(undo.status, 200);
  assert.deepEqual([...undo.json.data.linkedAudio.removedTracks].sort(), [...created].sort());
  assert.equal(await state(p.id), unlocked);
});
