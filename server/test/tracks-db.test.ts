/**
 * Timeline tracks, shot moves, scene order and soft-deleted shots against a real database:
 * the real routers behind the real auth and policy, per role.
 *
 * Needs a SEPARATE test database (never `videoproducer`), with the schema pushed:
 *   createdb flimmer_tracks_test
 *   DATABASE_URL=postgresql://…/flimmer_tracks_test npx --no drizzle-kit push --force
 *   TEST_DATABASE_URL=postgresql://…/flimmer_tracks_test npm test
 * Without TEST_DATABASE_URL these tests are skipped. Every run seeds its own users,
 * workspace and project and deletes them afterwards. No AI provider and no uploads.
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
process.chdir(tempDir('tracks-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray, sql } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { ensureAudioTracks, listTracks } = await import('../src/services/timeline-tracks.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');
const { default: trackRoutes } = await import('../src/routes/timeline-tracks.js');

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = {
  owner: randomUUID(), editor: randomUUID(), viewer: randomUUID(), outsider: randomUUID(),
  workspace: randomUUID(), project: randomUUID(), other: randomUUID(), story: randomUUID(), story2: randomUUID(),
  sceneA: randomUUID(), sceneB: randomUUID(), sceneC: randomUUID(), sceneOther: randomUUID(),
  shot1: randomUUID(), shot2: randomUUID(), shot3: randomUUID(), shot4: randomUUID(),
};
type Who = 'owner' | 'editor' | 'viewer' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@tracks.test` });

let base = '';
let server: http.Server | undefined;

async function call(who: Who, method: string, path: string, body?: unknown) {
  const res = await fetch(base + '/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(who)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

const iso = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
async function clip(projectId: string, id: string, fields: Partial<typeof S.audioTracks.$inferInsert>) {
  await db.insert(S.audioTracks).values({
    id, projectId, filename: `${id}.wav`, originalName: `${id}.wav`, url: `/uploads/audio/${id}.wav`, duration: 10,
    startTime: 0, endTime: 10, ...fields,
  });
}
const clipRow = async (id: string) => (await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, id)))[0];

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'editor', 'viewer', 'outsider'] as const).map((who) => ({
    id: ids[who], email: `${who}-${run}@tracks.test`, passwordHash: 'x', name: who,
  })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Tracks test', slug: `tracks-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.editor, role: 'editor' },
    { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: 'P', createdById: ids.owner },
    { id: ids.other, workspaceId: ids.workspace, name: 'Other', createdById: ids.owner },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.editor, role: 'editor' },
    { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
    { projectId: ids.other, userId: ids.owner, role: 'owner' },
    { projectId: ids.other, userId: ids.editor, role: 'editor' },
  ]);
  await db.insert(S.stories).values([
    { id: ids.story, projectId: ids.project, name: 'Story', sortOrder: 0 },
    { id: ids.story2, projectId: ids.other, name: 'Other story', sortOrder: 0 },
  ]);
  await db.insert(S.scenes).values([
    { id: ids.sceneA, storyId: ids.story, name: 'A', sortOrder: 0 },
    { id: ids.sceneB, storyId: ids.story, name: 'B', sortOrder: 1 },
    { id: ids.sceneC, storyId: ids.story, name: 'C', sortOrder: 2 },
    { id: ids.sceneOther, storyId: ids.story2, name: 'X', sortOrder: 0 },
  ]);
  // A: shot1 (2 s), shot2 (3 s); B: shot3 (4 s); C: shot4 (no length → 3 s). Timeline 0–12 s.
  await db.insert(S.shots).values([
    { id: ids.shot1, sceneId: ids.sceneA, name: 'Shot 1', sortOrder: 0, duration: 2 },
    { id: ids.shot2, sceneId: ids.sceneA, name: 'Shot 2', sortOrder: 1, duration: 3 },
    { id: ids.shot3, sceneId: ids.sceneB, name: 'Shot 3', sortOrder: 0, duration: 4 },
    { id: ids.shot4, sceneId: ids.sceneC, name: 'Shot 4', sortOrder: 0, duration: null },
  ]);
  const app = express();
  app.use(express.json());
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
  const people = [ids.owner, ids.editor, ids.viewer, ids.outsider];
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace)); // cascades projects, tracks, clips, shots
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, people));
  await db.delete(S.users).where(inArray(S.users.id, people));
  await (db as any).$client.end();
});

// MARK: - Migration

test('ensureAudioTracks: old-style clips get "Ljud 1…n" as the app packed them; a second run changes nothing', { skip }, async () => {
  // Linked to shot2 (starts at 2 s) +1 → 3–6 s; free 4–6 s overlaps it; free 7–8 s fits row 1.
  await clip(ids.project, randomUUID(), { linkedShotId: ids.shot2, clipRelativeOffset: 1, endTime: 3, sceneId: ids.sceneA, createdAt: iso(1) });
  await clip(ids.project, randomUUID(), { timelineOffset: 4, endTime: 2, createdAt: iso(2) });
  await clip(ids.project, randomUUID(), { timelineOffset: 7, endTime: 1, sceneId: ids.sceneB, createdAt: iso(3) });
  const first = await ensureAudioTracks(ids.project);
  assert.deepEqual(first, { changed: true, created: 2, assigned: 3 });
  const tracks = await listTracks(ids.project);
  assert.deepEqual(tracks.map((t) => [t.name, t.position, t.muted, t.locked, t.volume]),
    [['Audio 1', 0, false, false, 1], ['Audio 2', 1, false, false, 1]]);
  const rows = await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project));
  const byTime = rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map((r) => r.trackId);
  assert.deepEqual(byTime, [tracks[0].id, tracks[1].id, tracks[0].id]);

  const snapshot = JSON.stringify({ tracks: await listTracks(ids.project), rows: await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project)) });
  assert.deepEqual(await ensureAudioTracks(ids.project), { changed: false, created: 0, assigned: 0 });
  const again = JSON.stringify({ tracks: await listTracks(ids.project), rows: await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project)) });
  assert.equal(again, snapshot);
});

test('ensureAudioTracks: simultaneous calls create no duplicate tracks', { skip }, async () => {
  // Three overlapping clips in the other project: three tracks, once.
  for (let i = 0; i < 3; i++) await clip(ids.other, randomUUID(), { timelineOffset: i, endTime: 5, sceneId: ids.sceneOther, createdAt: iso(10 + i) });
  const results = await Promise.all(Array.from({ length: 8 }, () => ensureAudioTracks(ids.other)));
  assert.equal(results.filter((r) => r.changed).length, 1, JSON.stringify(results));
  const tracks = await listTracks(ids.other);
  assert.deepEqual(tracks.map((t) => t.name), ['Audio 1', 'Audio 2', 'Audio 3']);
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(S.audioTracks)
    .where(sql`${S.audioTracks.projectId} = ${ids.other} and ${S.audioTracks.trackId} is null`);
  assert.equal(n, 0);
});

// MARK: - REST per role

test('tracks REST: members read, owner/editor change, viewer and outsider refused', { skip }, async () => {
  assert.equal((await call('viewer', 'GET', `/projects/${ids.project}/timeline-tracks`)).status, 200);
  assert.equal((await call('outsider', 'GET', `/projects/${ids.project}/timeline-tracks`)).status, 404, 'no role: the 404 of a project that does not exist');
  assert.equal((await call('viewer', 'POST', `/projects/${ids.project}/timeline-tracks`, { name: 'Nope' })).status, 403);
  const created = await call('editor', 'POST', `/projects/${ids.project}/timeline-tracks`, { name: 'Musik' });
  assert.equal(created.status, 201);
  assert.equal(created.json.data.name, 'Musik');
  assert.equal(created.json.data.position, 2); // appended after Ljud 1 and Ljud 2
  const unnamed = await call('owner', 'POST', `/projects/${ids.project}/timeline-tracks`, {});
  assert.equal(unnamed.json.data.name, 'Audio 4');

  const musik = created.json.data.id;
  assert.equal((await call('viewer', 'PATCH', `/timeline-tracks/${musik}`, { muted: true })).status, 403);
  assert.equal((await call('editor', 'PATCH', `/timeline-tracks/${musik}`, { solo: true })).status, 400, 'solo is not a server field');
  const patched = await call('editor', 'PATCH', `/timeline-tracks/${musik}`, { name: 'Musik & FX', muted: true, volume: 0.25, position: 0 });
  assert.equal(patched.status, 200);
  assert.deepEqual([patched.json.data.name, patched.json.data.muted, patched.json.data.volume, patched.json.data.position], ['Musik & FX', true, 0.25, 0]);
  const list = (await call('viewer', 'GET', `/projects/${ids.project}/timeline-tracks`)).json.data;
  assert.deepEqual(list.map((t: any) => [t.name, t.position]), [['Musik & FX', 0], ['Audio 1', 1], ['Audio 2', 2], ['Audio 4', 3]]);

  // Remove: refused while it has clips and no target; the clips move, never deleted.
  const ljud1 = list[1].id;
  const ljud4 = list[3].id;
  const r409 = await call('editor', 'DELETE', `/timeline-tracks/${ljud1}`);
  assert.equal(r409.status, 409);
  assert.equal(r409.json.error, 'track_has_clips');
  const otherTrack = (await listTracks(ids.other))[0].id;
  assert.equal((await call('owner', 'DELETE', `/timeline-tracks/${ljud1}?moveClipsTo=${otherTrack}`)).status, 403, 'target in another project');
  const moved = await call('editor', 'DELETE', `/timeline-tracks/${ljud1}?moveClipsTo=${ljud4}`);
  assert.equal(moved.status, 200);
  assert.equal(moved.json.data.movedClips, 2);
  assert.equal((await call('editor', 'DELETE', `/timeline-tracks/${musik}`)).status, 200, 'an empty track goes without a target');
  const after = (await call('viewer', 'GET', `/projects/${ids.project}/timeline-tracks`)).json.data;
  assert.deepEqual(after.map((t: any) => [t.name, t.position]), [['Audio 2', 0], ['Audio 4', 1]]);
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project));
  assert.equal(n, 3, 'no clip was deleted');
});

test('clips move between tracks of the same project only, and GET /audio returns the track', { skip }, async () => {
  const [t0, t1] = await listTracks(ids.project);
  const clips = (await call('viewer', 'GET', `/projects/${ids.project}/audio`)).json.data;
  assert.ok(clips.every((c: any) => typeof c.trackId === 'string'));
  const c = clips.find((x: any) => x.trackId === t1.id);
  assert.equal((await call('viewer', 'PATCH', `/projects/${ids.project}/audio/${c.id}`, { trackId: t0.id })).status, 403);
  const otherTrack = (await listTracks(ids.other))[0].id;
  assert.equal((await call('owner', 'PATCH', `/projects/${ids.project}/audio/${c.id}`, { trackId: otherTrack })).status, 403);
  assert.equal((await call('editor', 'PATCH', `/projects/${ids.project}/audio/${c.id}`, { trackId: t0.id })).status, 200);
  assert.equal((await clipRow(c.id)).trackId, t0.id);
});

// MARK: - Locked tracks

test('a locked track: its clips cannot be edited, moved, trimmed or deleted, and nothing moves in (423)', { skip }, async () => {
  const [t0, t1] = await listTracks(ids.project);
  const rows = await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project));
  const inT0 = rows.find((r) => r.trackId === t0.id)!;
  const inT1 = rows.find((r) => r.trackId === t1.id)!;
  assert.equal((await call('editor', 'PATCH', `/timeline-tracks/${t0.id}`, { locked: true })).status, 200);
  const expect423 = async (method: string, path: string, body?: unknown) => {
    const r = await call('editor', method, path, body);
    assert.equal(r.status, 423, `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'track_locked');
  };
  await expect423('PATCH', `/projects/${ids.project}/audio/${inT0.id}`, { timelineOffset: 9 });
  await expect423('PATCH', `/projects/${ids.project}/audio/${inT0.id}`, { trackId: t1.id });
  await expect423('PATCH', `/projects/${ids.project}/audio/${inT1.id}`, { trackId: t0.id });
  await expect423('POST', `/projects/${ids.project}/audio/${inT0.id}/trim`, { startTime: 0, endTime: 1 });
  await expect423('DELETE', `/projects/${ids.project}/audio/${inT0.id}`);
  await expect423('DELETE', `/timeline-tracks/${t0.id}?moveClipsTo=${t1.id}`);
  await expect423('DELETE', `/timeline-tracks/${t1.id}?moveClipsTo=${t0.id}`);
  // The track itself can still be renamed, muted and unlocked.
  assert.equal((await call('editor', 'PATCH', `/timeline-tracks/${t0.id}`, { name: 'Låst', locked: false })).status, 200);
  assert.equal((await call('editor', 'PATCH', `/projects/${ids.project}/audio/${inT0.id}`, { volume: 0.9 })).status, 200);
});

// MARK: - Shots and scenes

test('a shot moves within and across scenes; both scenes are renumbered and its audio follows', { skip }, async () => {
  const linked = randomUUID();
  await clip(ids.project, linked, { linkedShotId: ids.shot1, clipRelativeOffset: 0.5, endTime: 1, sceneId: ids.sceneA, createdAt: iso(30) });
  assert.equal((await call('viewer', 'PATCH', `/shots/${ids.shot1}`, { sceneId: ids.sceneB, position: 0 })).status, 403);
  assert.equal((await call('owner', 'PATCH', `/shots/${ids.shot1}`, { sceneId: ids.sceneOther })).status, 403, 'scene of another project');
  const r = await call('editor', 'PATCH', `/shots/${ids.shot1}`, { sceneId: ids.sceneB, position: 1 });
  assert.equal(r.status, 200);
  const order = async (sceneId: string) => (await db.select().from(S.shots).where(eq(S.shots.sceneId, sceneId)))
    .sort((a, b) => a.sortOrder - b.sortOrder).map((s) => [s.name, s.sortOrder]);
  assert.deepEqual(await order(ids.sceneA), [['Shot 2', 0]]);
  assert.deepEqual(await order(ids.sceneB), [['Shot 3', 0], ['Shot 1', 1]]);
  assert.equal((await clipRow(linked)).sceneId, ids.sceneB);
  // Within a scene: to the front.
  assert.equal((await call('editor', 'PATCH', `/shots/${ids.shot1}`, { position: 0 })).status, 200);
  assert.deepEqual(await order(ids.sceneB), [['Shot 1', 0], ['Shot 3', 1]]);
  // And back where it was, for the tests below.
  assert.equal((await call('editor', 'PATCH', `/shots/${ids.shot1}`, { sceneId: ids.sceneA, position: 0 })).status, 200);
  assert.deepEqual(await order(ids.sceneA), [['Shot 1', 0], ['Shot 2', 1]]);
  assert.deepEqual(await order(ids.sceneB), [['Shot 3', 0]]);
});

test('scene order: exactly the story\'s scenes, each once', { skip }, async () => {
  const path = `/stories/${ids.story}/scene-order`;
  assert.equal((await call('viewer', 'PUT', path, { sceneIds: [ids.sceneC, ids.sceneA, ids.sceneB] })).status, 403);
  assert.equal((await call('editor', 'PUT', path, { sceneIds: [ids.sceneC, ids.sceneA] })).status, 400, 'one missing');
  assert.equal((await call('editor', 'PUT', path, { sceneIds: [ids.sceneC, ids.sceneA, ids.sceneA] })).status, 400, 'a duplicate');
  // Ids that span two projects are refused by the policy before the route (404, like an unknown id).
  assert.ok([403, 404].includes((await call('owner', 'PUT', path, { sceneIds: [ids.sceneC, ids.sceneA, ids.sceneOther] })).status));
  assert.equal((await call('editor', 'PUT', path, { sceneIds: [ids.sceneC, ids.sceneA, ids.sceneB] })).status, 200);
  const rows = await db.select().from(S.scenes).where(eq(S.scenes.storyId, ids.story));
  assert.deepEqual(rows.sort((a, b) => a.sortOrder - b.sortOrder).map((s) => s.name), ['C', 'A', 'B']);
  assert.equal((await call('editor', 'PUT', path, { sceneIds: [ids.sceneA, ids.sceneB, ids.sceneC] })).status, 200);
});

test('deleting a shot is soft: it disappears, its audio is freed in place, and a restore links it again', { skip }, async () => {
  // shot2 starts at 2 s (after shot1's 2 s). A clip linked at +1.5 s plays at 3.5 s.
  const linked = randomUUID();
  await clip(ids.project, linked, { linkedShotId: ids.shot2, clipRelativeOffset: 1.5, endTime: 1, sceneId: ids.sceneA, createdAt: iso(40) });
  assert.equal((await call('viewer', 'DELETE', `/shots/${ids.shot2}`)).status, 403);
  const del = await call('editor', 'DELETE', `/shots/${ids.shot2}`);
  assert.equal(del.status, 200);
  assert.ok(del.json.data.unlinkedAudio.includes(linked));
  assert.equal((await call('editor', 'DELETE', `/shots/${ids.shot2}`)).status, 404, 'already deleted');

  const scene = (await call('viewer', 'GET', `/scenes/${ids.sceneA}`)).json.data;
  assert.deepEqual(scene.shots.map((s: any) => s.name), ['Shot 1']);
  const freed = await clipRow(linked);
  assert.deepEqual([freed.linkedShotId, freed.unlinkedFromShotId, freed.timelineOffset], [null, ids.shot2, 3.5]);
  assert.equal((await call('editor', 'PATCH', `/shots/${ids.shot2}`, { name: 'x' })).status, 404, 'a deleted shot cannot be edited');
  assert.equal((await call('editor', 'PATCH', `/projects/${ids.project}/audio/${linked}`, { linkedShotId: ids.shot2 })).status, 400,
    'nothing links to a deleted shot');

  assert.equal((await call('viewer', 'POST', `/shots/${ids.shot2}/restore`)).status, 403);
  const restored = await call('editor', 'POST', `/shots/${ids.shot2}/restore`);
  assert.equal(restored.status, 200);
  // Every clip the delete freed (also the one linked in the first test) links again.
  assert.deepEqual([...restored.json.data.relinkedAudio].sort(), [...del.json.data.unlinkedAudio].sort());
  assert.equal(restored.json.data.deletedAt, null);
  const back = await clipRow(linked);
  assert.deepEqual([back.linkedShotId, back.unlinkedFromShotId, back.clipRelativeOffset], [ids.shot2, null, 1.5]);
  assert.deepEqual((await call('viewer', 'GET', `/scenes/${ids.sceneA}`)).json.data.shots.map((s: any) => s.name), ['Shot 1', 'Shot 2']);
  assert.equal((await call('editor', 'POST', `/shots/${ids.shot2}/restore`)).status, 404, 'not deleted any more');
});

test('a deleted shot leaves the timeline the tracks are planned on', { skip }, async () => {
  const { storyTimelines } = await import('../src/services/timeline-tracks.js');
  assert.equal((await call('editor', 'DELETE', `/shots/${ids.shot3}`)).status, 200);
  const [timeline] = await storyTimelines(ids.project);
  assert.deepEqual(timeline.shots.map((s) => s.id), [ids.shot1, ids.shot2, ids.shot4]);
  assert.equal((await call('editor', 'POST', `/shots/${ids.shot3}/restore`)).status, 200);
});
