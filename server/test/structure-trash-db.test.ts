/**
 * The trash for stories and scenes (services/structure-trash.ts) against a real database,
 * through the real routers, auth and policy:
 *
 *  - a story deleted through the route comes back whole: the same scenes, shots, clips, takes,
 *    order and links (a dump of everything that hangs on it, before and after); the same for a
 *    scene; what was deleted on its own before stays in the trash as it was;
 *  - while they are in the trash they are in no listing and no export: the project's structure,
 *    the script chat's structure, the timeline exports and the package, the render's own query,
 *    the storyboard PDF, the shared page, the shoot days, and every route that names their id;
 *  - what cannot be restored yet says why (409).
 *
 * Needs a SEPARATE test database (never `videoproducer`) with the schema pushed; see
 * `tracks-db.test.ts`. Without TEST_DATABASE_URL these tests are skipped (`npm run test:bare`
 * runs them on the embedded database). No AI provider, no upload.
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

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
// Routers create upload folders in the working directory: keep them out of the checkout.
process.chdir(tempDir('structure-trash-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { loadTimelineRows } = await import('../src/services/exporters.js');
const { storyTimelines } = await import('../src/services/timeline-tracks.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: exportRoutes } = await import('../src/routes/export.js');
const { default: scriptChatRoutes } = await import('../src/routes/script-chat.js');
const { default: storyboardRoutes } = await import('../src/routes/storyboard-pdf.js');
const { default: scheduleRoutes } = await import('../src/routes/schedule.js');
const { default: continuityRoutes } = await import('../src/routes/continuity.js');
const { default: shareRoutes } = await import('../src/routes/share.js');
const { default: scriptRoutes } = await import('../src/routes/script-breakdown.js');

const run = randomUUID().slice(0, 8);
const owner = randomUUID();
const workspace = randomUUID();
const token = generateAccessToken({ userId: owner, email: `owner-${run}@structure-trash.test` });
let base = '';
let server: http.Server | undefined;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base + '/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON (an export) */ }
  return { status: res.status, json, text };
}

/**
 * A project with two stories and everything that can hang on them:
 *
 *   Ett (story 1)
 *     Scen A   a1 (2 s; two clips, takes on the clip and on the shot), a2 (2 s)
 *              aGone: a shot deleted on its own earlier
 *              a character, a canvas object, a shoot-day entry
 *     Scen B   b1 (4 s)
 *     Scen C   deleted on its own earlier, with its shot c1
 *   Två (story 2)
 *     Scen Z   z1 (3 s)
 *
 * Audio: `linked` follows a1 (0.5 s in), `freeA` belongs to scene A, `freeZ` to scene Z,
 * `everywhere` to no scene, and `orphan` remembers the shot deleted earlier.
 * A script is linked to story 1.
 */
async function project() {
  const u = () => randomUUID();
  const p = {
    id: u(), s1: u(), s2: u(), A: u(), B: u(), C: u(), Z: u(),
    a1: u(), a2: u(), aGone: u(), b1: u(), c1: u(), z1: u(),
    clip1: u(), clip2: u(), asset: u(), take1: u(), take2: u(),
    linked: u(), freeA: u(), freeZ: u(), everywhere: u(), orphan: u(),
    character: u(), sceneCharacter: u(), canvas: `node-${u()}`, script: u(), day: u(), dayScene: u(), dayScene2: u(),
    share: `share-${u()}`,
  };
  const earlier = new Date(Date.UTC(2026, 0, 2));
  await db.insert(S.projects).values({ id: p.id, workspaceId: workspace, name: `Papperskorg ${run}`, createdById: owner });
  await db.insert(S.projectMembers).values({ projectId: p.id, userId: owner, role: 'owner' });
  await db.insert(S.stories).values([
    { id: p.s1, projectId: p.id, name: 'Ett', sortOrder: 0 },
    { id: p.s2, projectId: p.id, name: 'Två', sortOrder: 1 },
  ]);
  await db.insert(S.scenes).values([
    { id: p.A, storyId: p.s1, name: 'Scen Alfa', sortOrder: 0, description: 'Hamnen', intExt: 'EXT' },
    { id: p.B, storyId: p.s1, name: 'Scen Beta', sortOrder: 1 },
    { id: p.C, storyId: p.s1, name: 'Scen Gammal', sortOrder: 2, deletedAt: earlier },
    { id: p.Z, storyId: p.s2, name: 'Scen Zeta', sortOrder: 0 },
  ]);
  await db.insert(S.shots).values([
    { id: p.a1, sceneId: p.A, name: 'Alfa ett', sortOrder: 0, duration: 2, dialogue: 'LEO: Hej.' },
    { id: p.a2, sceneId: p.A, name: 'Alfa två', sortOrder: 1, duration: 2 },
    { id: p.aGone, sceneId: p.A, name: 'Alfa borta', sortOrder: 2, duration: 5, deletedAt: earlier },
    { id: p.b1, sceneId: p.B, name: 'Beta ett', sortOrder: 0, duration: 4 },
    { id: p.c1, sceneId: p.C, name: 'Gammal ett', sortOrder: 0, duration: 1, deletedAt: earlier, deletedWith: p.C },
    { id: p.z1, sceneId: p.Z, name: 'Zeta ett', sortOrder: 0, duration: 3 },
  ]);
  await db.insert(S.assets).values({
    id: p.asset, workspaceId: workspace, projectId: p.id, createdById: owner, fileSize: 1, type: 'image',
    url: `/uploads/user/${p.asset}.png`, filename: 'bild.png', mimeType: 'image/png', width: 8, height: 8,
  });
  await db.insert(S.clips).values([
    { id: p.clip1, shotId: p.a1, name: 'Ett', sortOrder: 0, duration: 1.5 },
    { id: p.clip2, shotId: p.a1, name: 'Två', sortOrder: 1, duration: 0.5 },
  ]);
  await db.insert(S.takes).values([
    { id: p.take1, shotId: p.a1, clipId: p.clip1, assetId: p.asset, version: 1, isSelected: true },
    { id: p.take2, shotId: p.a2, assetId: p.asset, version: 1, isSelected: true },
  ]);
  const audio = (id: string, fields: Partial<typeof S.audioTracks.$inferInsert>) => ({
    id, projectId: p.id, filename: `${id}.wav`, originalName: `${id}.wav`, url: `/uploads/audio/${id}.wav`, duration: 1, startTime: 0, endTime: 1, ...fields,
  });
  await db.insert(S.audioTracks).values([
    audio(p.linked, { sceneId: p.A, linkedShotId: p.a1, clipRelativeOffset: 0.5 }),
    audio(p.freeA, { sceneId: p.A, timelineOffset: 1 }),
    audio(p.freeZ, { sceneId: p.Z, timelineOffset: 2 }),
    audio(p.everywhere, { sceneId: null, timelineOffset: 6 }),
    audio(p.orphan, { sceneId: p.A, timelineOffset: 4, unlinkedFromShotId: p.aGone }),
  ]);
  await db.insert(S.characters).values({ id: p.character, projectId: p.id, name: 'Leo' });
  await db.insert(S.sceneCharacters).values({ id: p.sceneCharacter, sceneId: p.A, characterId: p.character });
  await db.insert(S.canvasObjects).values({ id: p.canvas, projectId: p.id, sceneId: p.A, type: 'sticky_note' });
  await db.insert(S.scripts).values({ id: p.script, projectId: p.id, storyId: p.s1, name: 'Manus', content: 'INT. HAMNEN - DAG\n' });
  await db.insert(S.shootDays).values({ id: p.day, projectId: p.id, dayNumber: 1 });
  await db.insert(S.shootDayScenes).values([
    { id: p.dayScene, shootDayId: p.day, sceneId: p.A, sortOrder: 0 },
    { id: p.dayScene2, shootDayId: p.day, sceneId: p.Z, sortOrder: 1 },
  ]);
  await db.insert(S.shareLinks).values({ token: p.share, projectId: p.id, createdById: owner });
  return p;
}
type P = Awaited<ReturnType<typeof project>>;

/**
 * Everything that hangs on the project's stories and scenes, as sorted rows. Left out on
 * purpose: `updatedAt` (a restore sets it), and `timelineOffset` of a clip that is linked to a
 * shot (a linked clip's place is its shot's start plus `clipRelativeOffset`; the stored offset
 * is only read while the clip is free, and is rewritten when it is freed).
 */
async function dump(p: P) {
  const stories = await db.select().from(S.stories).where(eq(S.stories.projectId, p.id));
  const scenes = await db.select().from(S.scenes).where(inArray(S.scenes.storyId, stories.map((s) => s.id)));
  const sceneIds = scenes.map((s) => s.id);
  const shots = await db.select().from(S.shots).where(inArray(S.shots.sceneId, sceneIds));
  const shotIds = shots.map((s) => s.id);
  const clips = await db.select().from(S.clips).where(inArray(S.clips.shotId, shotIds));
  const takes = await db.select().from(S.takes).where(inArray(S.takes.shotId, shotIds));
  const audio = await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, p.id));
  const sceneCharacters = await db.select().from(S.sceneCharacters).where(inArray(S.sceneCharacters.sceneId, sceneIds));
  const canvas = await db.select().from(S.canvasObjects).where(eq(S.canvasObjects.projectId, p.id));
  const scripts = await db.select().from(S.scripts).where(eq(S.scripts.projectId, p.id));
  const dayScenes = await db.select().from(S.shootDayScenes).where(inArray(S.shootDayScenes.sceneId, sceneIds));
  const at = (d: Date | null) => d?.toISOString() ?? null;
  const rows = <T extends { id: string }>(list: T[], pick: (r: T) => unknown[]) => list.map((r) => [r.id, ...pick(r)]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  return {
    stories: rows(stories, (s) => [s.name, s.description, s.sortOrder, at(s.deletedAt), at(s.createdAt)]),
    scenes: rows(scenes, (s) => [s.storyId, s.name, s.description, s.intExt, s.timeOfDay, s.sortOrder, at(s.deletedAt), s.deletedWith, at(s.createdAt)]),
    shots: rows(shots, (s) => [s.sceneId, s.name, s.description, s.dialogue, s.status, s.duration, s.sortOrder, at(s.deletedAt), s.deletedWith, at(s.createdAt)]),
    clips: rows(clips, (c) => [c.shotId, c.name, c.duration, c.clipStartOffset, c.sortOrder]),
    takes: rows(takes, (t) => [t.shotId, t.clipId, t.assetId, t.version, t.isSelected]),
    audio: rows(audio, (a) => [a.sceneId, a.linkedShotId, a.unlinkedFromShotId, a.movedFromSceneId, a.clipRelativeOffset, a.trackId, a.linkedShotId ? 'linked' : a.timelineOffset]),
    sceneCharacters: rows(sceneCharacters, (x) => [x.sceneId, x.characterId]),
    canvas: rows(canvas, (c) => [c.sceneId, c.type]),
    scripts: rows(scripts, (s) => [s.storyId, s.name, s.content]),
    dayScenes: rows(dayScenes, (d) => [d.shootDayId, d.sceneId, d.sortOrder]),
  };
}

/** The structure as the app reads it: story names with their scenes' names. */
async function structure(p: P) {
  const r = await call('GET', `/projects/${p.id}`);
  assert.equal(r.status, 200);
  return (r.json.data.stories as any[]).map((s) => [s.name, (s.scenes as any[]).map((sc) => sc.name).sort()]).sort();
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: owner, email: `owner-${run}@structure-trash.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: workspace, name: 'Structure trash test', slug: `structure-trash-${run}`, ownerId: owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: workspace, userId: owner, role: 'owner' });
  const app = express();
  app.use(express.json());
  app.use('/api', shareRoutes); // its public page comes before the auth, as in the server
  app.use('/api', requireAuth, policyMiddleware());
  for (const routes of [scriptRoutes, projectRoutes, exportRoutes, scriptChatRoutes, storyboardRoutes, scheduleRoutes, continuityRoutes]) app.use('/api', routes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  const projects = (await db.select({ id: S.projects.id }).from(S.projects).where(eq(S.projects.workspaceId, workspace))).map((r) => r.id);
  if (projects.length > 0) {
    await db.delete(S.shareLinks).where(inArray(S.shareLinks.projectId, projects));
    // Takes and audio keep assets and scenes alive (no ON DELETE): remove them first.
    await db.delete(S.audioTracks).where(inArray(S.audioTracks.projectId, projects));
    const stories = (await db.select({ id: S.stories.id }).from(S.stories).where(inArray(S.stories.projectId, projects))).map((r) => r.id);
    await db.delete(S.stories).where(inArray(S.stories.id, stories.length ? stories : [randomUUID()]));
    await db.delete(S.assets).where(inArray(S.assets.projectId, projects));
  }
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace));
  await db.delete(S.activityLog).where(eq(S.activityLog.userId, owner));
  await db.delete(S.users).where(eq(S.users.id, owner));
  await (db as any).$client.end();
});

// MARK: - Restorable whole

test('a story deleted through the route is restorable whole: scenes, shots, clips, takes, order and links', { skip }, async () => {
  const p = await project();
  const before = await dump(p);

  const gone = await call('DELETE', `/stories/${p.s1}`);
  assert.equal(gone.status, 200, gone.text);
  assert.equal(gone.json.data.restorable, true);
  assert.deepEqual([...gone.json.data.sceneIds].sort(), [p.A, p.B].sort(), 'the scene already in the trash is not counted');
  assert.deepEqual([...gone.json.data.shotIds].sort(), [p.a1, p.a2, p.b1].sort(), 'nor the shots already there');

  // Nothing was removed from the database: every row is still there.
  const during = await dump(p);
  for (const key of Object.keys(before) as (keyof typeof before)[]) {
    assert.deepEqual(during[key].map((r) => r[0]), before[key].map((r) => r[0]), `no ${key} row was deleted`);
  }
  // The story's own rows are marked with what they went with; the earlier deletions are as they were.
  const scene = Object.fromEntries((await db.select().from(S.scenes).where(inArray(S.scenes.id, [p.A, p.B, p.C, p.Z]))).map((s) => [s.id, s]));
  assert.equal(scene[p.A].deletedWith, p.s1);
  assert.equal(scene[p.B].deletedWith, p.s1);
  assert.equal(scene[p.C].deletedWith, null, 'deleted on its own before: untouched');
  assert.equal(scene[p.C].deletedAt?.toISOString(), '2026-01-02T00:00:00.000Z');
  assert.equal(scene[p.Z].deletedAt, null, 'the other story is untouched');
  const shot = Object.fromEntries((await db.select().from(S.shots).where(inArray(S.shots.id, [p.a1, p.aGone, p.c1, p.z1]))).map((s) => [s.id, s]));
  assert.equal(shot[p.a1].deletedWith, p.s1);
  assert.equal(shot[p.aGone].deletedWith, null);
  assert.equal(shot[p.aGone].deletedAt?.toISOString(), '2026-01-02T00:00:00.000Z');
  assert.equal(shot[p.c1].deletedWith, p.C);
  assert.equal(shot[p.z1].deletedAt, null);
  // The linked clip was freed and remembers its shot (as when one shot is deleted).
  const [linked] = await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, p.linked));
  assert.deepEqual([linked.linkedShotId, linked.unlinkedFromShotId, linked.timelineOffset], [null, p.a1, 0.5]);

  assert.deepEqual(await structure(p), [['Två', ['Scen Zeta']]]);

  // What was deleted on its own cannot come back into a story that is in the trash.
  const sceneFirst = await call('POST', `/scenes/${p.C}/restore`);
  assert.equal(sceneFirst.status, 409);
  assert.equal(sceneFirst.json.code, 'story_in_trash');
  assert.equal(sceneFirst.json.storyId, p.s1);
  const shotFirst = await call('POST', `/shots/${p.a1}/restore`);
  assert.equal(shotFirst.status, 409);
  assert.equal(shotFirst.json.code, 'scene_in_trash');

  const back = await call('POST', `/stories/${p.s1}/restore`);
  assert.equal(back.status, 200, back.text);
  assert.deepEqual([...back.json.data.restoredSceneIds].sort(), [p.A, p.B].sort());
  assert.deepEqual([...back.json.data.restoredShotIds].sort(), [p.a1, p.a2, p.b1].sort());
  assert.deepEqual(await dump(p), before, 'the dump after the restore is the dump before the delete');
  assert.deepEqual(await structure(p), [['Ett', ['Scen Alfa', 'Scen Beta']], ['Två', ['Scen Zeta']]]);

  // Restoring twice is refused, and so is restoring something that is not in the trash.
  assert.equal((await call('POST', `/stories/${p.s1}/restore`)).status, 404);
  assert.equal((await call('POST', `/scenes/${p.A}/restore`)).status, 404);

  // The scene and the shot deleted earlier can now be restored on their own.
  assert.equal((await call('POST', `/scenes/${p.C}/restore`)).status, 200);
  const [c1] = await db.select().from(S.shots).where(eq(S.shots.id, p.c1));
  assert.equal(c1.deletedAt, null, 'the shot that went with scene C came back with it');
  assert.equal((await call('POST', `/shots/${p.aGone}/restore`)).status, 200);
  const [orphan] = await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, p.orphan));
  assert.equal(orphan.linkedShotId, p.aGone, 'and its audio is linked again');
});

test('a screenplay stays when its story goes to the trash, and its list says so until the story is back', { skip }, async () => {
  const p = await project();
  const other = randomUUID();
  await db.insert(S.scripts).values({ id: other, projectId: p.id, storyId: null, name: 'Fritt manus', content: '' });
  const list = async (query = '') => Object.fromEntries(((await call('GET', `/projects/${p.id}/scripts${query}`)).json.data as any[]).map((s) => [s.id, s]));
  for (const query of ['', '?fields=summary']) {
    const before = await list(query);
    assert.deepEqual([before[p.script].storyInTrash, before[p.script].storyName, before[other].storyInTrash], [false, undefined, false], query);
  }
  const story = (await db.select().from(S.stories).where(eq(S.stories.id, p.s1)))[0];
  assert.equal((await call('DELETE', `/stories/${p.s1}`)).status, 200);
  for (const query of ['', '?fields=summary']) {
    const trashed = await list(query);
    // The screenplay is there, whole, still linked, and says where its story is.
    assert.deepEqual([trashed[p.script].name, trashed[p.script].storyId, trashed[p.script].storyInTrash, trashed[p.script].storyName], ['Manus', p.s1, true, story.name], query);
    assert.deepEqual([trashed[other].storyInTrash, trashed[other].storyName], [false, undefined], query);
  }
  assert.equal((await list())[p.script].content, 'INT. HAMNEN - DAG\n');
  assert.equal((await call('POST', `/stories/${p.s1}/restore`)).status, 200);
  assert.deepEqual([(await list())[p.script].storyInTrash, (await list('?fields=summary'))[p.script].storyInTrash], [false, false]);
});

test('a scene deleted through the route is restorable whole; its audio stays on the story\'s timeline meanwhile', { skip }, async () => {
  const p = await project();
  const before = await dump(p);

  const gone = await call('DELETE', `/scenes/${p.A}`);
  assert.equal(gone.status, 200, gone.text);
  assert.deepEqual([...gone.json.data.shotIds].sort(), [p.a1, p.a2].sort());
  assert.deepEqual(await structure(p), [['Ett', ['Scen Beta']], ['Två', ['Scen Zeta']]]);

  // The scene's clips moved to the story's other scene and remember where they came from.
  const audio = Object.fromEntries((await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, p.id))).map((a) => [a.id, a]));
  assert.deepEqual([audio[p.freeA].sceneId, audio[p.freeA].movedFromSceneId, audio[p.freeA].timelineOffset], [p.B, p.A, 1]);
  assert.deepEqual([audio[p.linked].sceneId, audio[p.linked].linkedShotId, audio[p.linked].unlinkedFromShotId], [p.B, null, p.a1]);
  assert.deepEqual([audio[p.freeZ].sceneId, audio[p.everywhere].sceneId], [p.Z, null], 'other clips are untouched');
  const [aGone] = await db.select().from(S.shots).where(eq(S.shots.id, p.aGone));
  assert.equal(aGone.deletedWith, null, 'the shot deleted earlier is as it was');

  const back = await call('POST', `/scenes/${p.A}/restore`);
  assert.equal(back.status, 200, back.text);
  assert.deepEqual([...back.json.data.restoredShotIds].sort(), [p.a1, p.a2].sort());
  assert.deepEqual(await dump(p), before, 'the dump after the restore is the dump before the delete');
  const [stillGone] = await db.select().from(S.shots).where(eq(S.shots.id, p.aGone));
  assert.equal(stillGone.deletedAt?.toISOString(), '2026-01-02T00:00:00.000Z', 'and still in the trash');
});

test('a story\'s last scene keeps its audio and comes back with it', { skip }, async () => {
  const p = await project();
  const before = await dump(p);
  assert.equal((await call('DELETE', `/scenes/${p.Z}`)).status, 200);
  const [freeZ] = await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, p.freeZ));
  assert.deepEqual([freeZ.sceneId, freeZ.movedFromSceneId], [p.Z, null], 'no other scene to move to: it waits with the scene');
  assert.deepEqual((await storyTimelines(p.id)).map((t) => t.sceneIds), [[p.A, p.B], []], 'so it is on no timeline');
  assert.equal((await call('POST', `/scenes/${p.Z}/restore`)).status, 200);
  assert.deepEqual(await dump(p), before);
});

test('an empty story goes to the trash too, and a story with content is no longer refused', { skip }, async () => {
  const p = await project();
  const empty = (await call('POST', `/projects/${p.id}/stories`, { name: 'Tom' })).json.data.id as string;
  assert.equal((await call('DELETE', `/stories/${empty}`)).status, 200);
  assert.equal((await call('DELETE', `/stories/${empty}`)).status, 404, 'already in the trash');
  const [row] = await db.select().from(S.stories).where(eq(S.stories.id, empty));
  assert.ok(row.deletedAt, 'soft: the row is still there');
  assert.equal((await call('POST', `/stories/${empty}/restore`)).status, 200);
});

// MARK: - Absent everywhere while in the trash

test('stories and scenes in the trash are in no listing, no export, and answer 404 by id', { skip }, async () => {
  const p = await project();
  assert.equal((await call('DELETE', `/stories/${p.s2}`)).status, 200); // the whole of story 2 (scene Zeta)
  assert.equal((await call('DELETE', `/scenes/${p.A}`)).status, 200);  // one scene of story 1

  // The project's structure, and the script chat's (the same tree its `get_structure` tool reads).
  assert.deepEqual(await structure(p), [['Ett', ['Scen Beta']]]);
  const tree = (await call('GET', `/projects/${p.id}/script-chat/structure`)).json.data as any[];
  assert.deepEqual(tree.map((s) => [s.name, s.scenes.map((sc: any) => [sc.name, sc.shots.map((sh: any) => sh.name)])]), [['Ett', [['Scen Beta', ['Beta ett']]]]]);

  // The timeline's own query (the render and every export are built from it) and the audio lanes.
  const rows = await loadTimelineRows(p.id);
  assert.equal(rows.storyCount, 1);
  assert.deepEqual(rows.scenes.map((s) => s.id), [p.B]);
  assert.deepEqual(rows.shots.map((s) => s.id), [p.b1]);
  assert.deepEqual(await loadTimelineRows(p.id, { storyId: p.s2 }), { storyCount: 0, scenes: [], shots: [] }, 'a story in the trash cannot be asked for by id either');
  assert.deepEqual((await storyTimelines(p.id)).map((t) => t.sceneIds), [[p.B]]);

  // Every editorial export, and the package.
  for (const format of ['fcpxml', 'edl', 'csv', 'davinci']) {
    const r = await call('POST', `/export/${format}`, { projectId: p.id });
    assert.equal(r.status, 200, `${format}: ${r.text.slice(0, 200)}`);
    // (The xmeml lists media only, and no shot here has a file: its picture track is empty.)
    if (format !== 'davinci') assert.ok(/Beta ett/.test(r.text), `${format} has the shot that is left`);
    assert.ok(!/Alfa|Zeta|Gammal/.test(r.text), `${format} has nothing from the trash`);
  }
  const zip = await fetch(`${base}/api/export/fcpxml-package`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ projectId: p.id }),
  });
  assert.equal(zip.status, 200);
  const packed = Buffer.from(await zip.arrayBuffer()).toString('latin1');
  assert.ok(/Beta ett/.test(packed), 'the package has the shot that is left');
  assert.ok(!/Alfa|Zeta|Gammal/.test(packed), 'the package has nothing from the trash');
  // Asking for a trashed scene or story by id gives an export without it (these routes narrow
  // the project's timeline; they do not look the ids up).
  for (const narrow of [{ sceneIds: [p.A] }, { storyId: p.s2 }]) {
    const r = await call('POST', '/export/csv', { projectId: p.id, ...narrow });
    assert.equal(r.status, 200);
    assert.ok(!/Alfa|Zeta|Gammal|Beta/.test(r.text), `nothing is exported for ${JSON.stringify(Object.keys(narrow))} in the trash`);
  }

  // The storyboard PDF (jsPDF writes its text uncompressed).
  const pdf = await fetch(`${base}/api/projects/${p.id}/storyboard/pdf`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({}),
  });
  assert.equal(pdf.status, 200);
  const pdfText = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
  assert.ok(/Beta/.test(pdfText), 'the PDF has the scene that is left');
  assert.ok(!/Alfa|Zeta|Gammal/.test(pdfText), 'the PDF has nothing from the trash');

  // The shared page (no login).
  const shared = await fetch(`${base}/api/share/${p.share}`);
  assert.equal(shared.status, 200);
  const sharedText = await shared.text();
  assert.ok(/Scen Beta/.test(sharedText), 'the shared page has the scene that is left');
  assert.ok(!/Alfa|Zeta|Gammal/.test(sharedText), 'the shared page has nothing from the trash');

  // Rows that only point at a scene: the shoot day's scenes, a character's appearances.
  const days = (await call('GET', `/projects/${p.id}/shoot-days`)).json.data as any[];
  assert.deepEqual(days[0].shootDayScenes, [], 'both of the day\'s scenes are in the trash');
  assert.deepEqual((await call('GET', `/characters/${p.character}/appearances`)).json.data, []);
  assert.deepEqual(Object.keys((await call('GET', `/projects/${p.id}/scene-entity-counts`)).json.data), [p.B]);

  // By id: gone for every route that names it, reading or writing.
  assert.equal((await call('GET', `/scenes/${p.A}`)).status, 404);
  assert.equal((await call('GET', `/scenes/${p.A}/characters`)).status, 404);
  assert.equal((await call('POST', `/scenes/${p.A}/shots`, { name: 'Ny' })).status, 404);
  assert.equal((await call('POST', `/stories/${p.s2}/scenes`, { name: 'Ny' })).status, 404);
  assert.equal((await call('PATCH', `/shots/${p.b1}`, { sceneId: p.A })).status, 404, 'a shot cannot be moved into the trash');
  assert.equal((await call('PUT', `/stories/${p.s1}/scene-order`, { sceneIds: [p.B, p.A] })).status, 404);
  assert.equal((await call('PUT', `/stories/${p.s1}/scene-order`, { sceneIds: [p.B] })).status, 200, 'the order is of the scenes that are left');
  assert.equal((await call('DELETE', `/scenes/${p.A}`)).status, 404);

  // The trash itself lists what can be restored: the story, and what was deleted on its own.
  const trash = (await call('GET', `/projects/${p.id}/trash`)).json.data;
  assert.deepEqual(trash.stories.map((s: any) => [s.id, s.name, s.sceneCount, s.shotCount]), [[p.s2, 'Två', 1, 1]]);
  assert.deepEqual(trash.scenes.map((s: any) => [s.id, s.name, s.storyName, s.storyInTrash, s.shotCount]).sort(),
    [[p.A, 'Scen Alfa', 'Ett', false, 2], [p.C, 'Scen Gammal', 'Ett', false, 1]].sort());
  assert.deepEqual(trash.shots.map((s: any) => [s.id, s.name, s.sceneName, s.sceneInTrash]), [[p.aGone, 'Alfa borta', 'Scen Alfa', true]]);

  // And all of it is back after the restores.
  assert.equal((await call('POST', `/stories/${p.s2}/restore`)).status, 200);
  assert.equal((await call('POST', `/scenes/${p.A}/restore`)).status, 200);
  assert.deepEqual(await structure(p), [['Ett', ['Scen Alfa', 'Scen Beta']], ['Två', ['Scen Zeta']]]);
  const csv = await call('POST', '/export/csv', { projectId: p.id });
  assert.ok(/Alfa ett/.test(csv.text) && /Zeta ett/.test(csv.text), 'the export has them again');
});

test('someone outside the project can neither delete nor restore, nor read its trash', { skip }, async () => {
  const p = await project();
  const outsider = randomUUID();
  await db.insert(S.users).values({ id: outsider, email: `outsider-${run}-${outsider.slice(0, 6)}@structure-trash.test`, passwordHash: 'x', name: 'outsider' });
  try {
    const as = generateAccessToken({ userId: outsider, email: 'outsider@structure-trash.test' });
    const req = (method: string, path: string) => fetch(base + '/api' + path, { method, headers: { Authorization: `Bearer ${as}` } });
    // No role: the 404 of a story, scene or project that does not exist.
    assert.equal((await req('DELETE', `/stories/${p.s1}`)).status, 404);
    assert.equal((await req('DELETE', `/scenes/${p.A}`)).status, 404);
    assert.equal((await req('GET', `/projects/${p.id}/trash`)).status, 404);
    assert.equal((await call('DELETE', `/stories/${p.s1}`)).status, 200);
    assert.equal((await req('POST', `/stories/${p.s1}/restore`)).status, 404);
    assert.equal((await req('POST', `/scenes/${p.C}/restore`)).status, 404);
    const [s1] = await db.select().from(S.stories).where(eq(S.stories.id, p.s1));
    assert.ok(s1.deletedAt, 'still in the trash');
  } finally {
    await db.delete(S.users).where(eq(S.users.id, outsider));
  }
});
