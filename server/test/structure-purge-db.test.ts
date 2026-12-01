/**
 * Purging the structure trash (services/structure-purge.ts, `npm run purge:structure`) against
 * a real database. Everything is put in the trash and restored through the real routes; only
 * the dates are then set by hand, so that some of it is "old".
 *
 *  - a dry run changes nothing (a dump of every row before and after), writes no log, and
 *    lists what would go with the counts;
 *  - a real run removes exactly the trashed rows older than the limit, with what a hard delete
 *    removed with them, and nothing else: the dump after is the dump before minus those rows
 *    (plus the audio clips and the screenplay that are kept and let go of what is gone);
 *  - what is younger than the limit stays in the trash and can still be restored; what was
 *    restored is untouched; the take's asset is still in the library, and not in the trash;
 *  - every purged item is in the log; a second run finds nothing.
 *
 * The purge reads the whole database, so the test's "now" is in 2001: on a shared test
 * database nothing of another test's is old enough. Needs a SEPARATE test database (never
 * `videoproducer`); see `tracks-db.test.ts`. Without TEST_DATABASE_URL these tests are skipped
 * (`npm run test:bare` runs them on the embedded database). No AI provider, no upload.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
// Routers create upload folders in the working directory, and the purge's log goes to
// `<uploads>/.purge-log`: a temporary folder, never the checkout.
const WORK = tempDir('structure-purge-test');
process.chdir(WORK);
const UPLOADS = path.join(WORK, 'uploads');

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { purgeStructure, structureSummary } = await import('../src/services/structure-purge.js');
const { parseAge } = await import('../src/services/asset-purge.js');

const run = randomUUID().slice(0, 8);
const owner = randomUUID();
const workspace = randomUUID();
const token = generateAccessToken({ userId: owner, email: `owner-${run}@structure-purge.test` });
let base = '';
let server: http.Server | undefined;

/** The test's clock: "now", something trashed long before it, and something trashed last week. */
const NOW = new Date(Date.UTC(2001, 5, 1));
const OLD = new Date(Date.UTC(2001, 1, 1));
const YOUNG = new Date(Date.UTC(2001, 4, 25));
const THIRTY_DAYS = parseAge('30d')!;

async function call(method: string, route: string) {
  const res = await fetch(base + '/api' + route, { method, headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
async function ok(method: string, route: string) {
  const r = await call(method, route);
  assert.equal(r.status, 200, `${method} ${route}: ${JSON.stringify(r.json)}`);
}

/**
 * A project where everything the purge must tell apart is in the trash at once:
 *
 *   Gammal (story, in the trash long ago)        -> goes, with all of this:
 *     Alfa    a1 (two clips, a take on a clip), a2 (a take); canvas object, character, shoot day
 *     Beta    b1
 *     Cesar   deleted on its own before the story, with c1
 *   Kvar (story, active)
 *     Xerxes  x1 (active, with a take); xOld (shot deleted on its own long ago -> goes);
 *             xYoung (shot deleted on its own last week -> stays in the trash)
 *     Ypsilon deleted on its own long ago, with y1                       -> goes
 *     Wilma   deleted on its own last week, with w1                      -> stays in the trash
 *     Rut     deleted long ago and restored, with r1                     -> untouched
 *   Ung (story, in the trash since last week), scene Ulla, u1            -> stays in the trash
 *   Tillbaka (story, deleted long ago and restored), scene Tor, t1       -> untouched
 *
 * Audio: `linked` follows a1; `freeA` is on Alfa; `freeY` was on Ypsilon and moved to Xerxes
 * when Ypsilon went; `onX` is on Xerxes; `afterOld` remembers xOld. A screenplay is linked to
 * Gammal, another to Kvar. One asset is the picture of every take.
 */
async function project() {
  const u = () => randomUUID();
  const p = {
    id: u(), gammal: u(), kvar: u(), ung: u(), tillbaka: u(),
    A: u(), B: u(), C: u(), X: u(), Y: u(), W: u(), R: u(), U: u(), T: u(),
    a1: u(), a2: u(), b1: u(), c1: u(), x1: u(), xOld: u(), xYoung: u(), y1: u(), w1: u(), r1: u(), u1: u(), t1: u(),
    clip1: u(), clip2: u(), asset: u(), takeA1: u(), takeA2: u(), takeX1: u(), takeY1: u(), takeXOld: u(),
    linked: u(), freeA: u(), freeY: u(), onX: u(), afterOld: u(),
    character: u(), sceneCharacterA: u(), sceneCharacterX: u(), canvasA: `node-${u()}`, canvasX: `node-${u()}`, canvasFree: `node-${u()}`,
    scriptGammal: u(), scriptKvar: u(), day: u(), dayA: u(), dayX: u(),
    // Rows without a foreign key (comments, reference pins, canvas versions) and the scene lists.
    cA: u(), cAReply: u(), cAReplyReply: u(), cA1: u(), cY: u(), cXOld: u(), cX: u(), cX1: u(), cW: u(), cAssetWithSceneId: u(),
    pinA1: u(), pinY: u(), pinXOld: u(), pinX1: u(), pinW: u(),
    verA: u(), verY: u(), verX: u(), verW: u(),
    issue: u(), issueKept: u(), radio: u(), radioKept: u(), animatic: u(),
  };
  await db.insert(S.projects).values({ id: p.id, workspaceId: workspace, name: `Tömning ${run}`, createdById: owner });
  await db.insert(S.projectMembers).values({ projectId: p.id, userId: owner, role: 'owner' });
  await db.insert(S.stories).values([
    { id: p.gammal, projectId: p.id, name: 'Gammal', sortOrder: 0 },
    { id: p.kvar, projectId: p.id, name: 'Kvar', sortOrder: 1 },
    { id: p.ung, projectId: p.id, name: 'Ung', sortOrder: 2 },
    { id: p.tillbaka, projectId: p.id, name: 'Tillbaka', sortOrder: 3 },
  ]);
  await db.insert(S.scenes).values([
    { id: p.A, storyId: p.gammal, name: 'Alfa', sortOrder: 0 },
    { id: p.B, storyId: p.gammal, name: 'Beta', sortOrder: 1 },
    { id: p.C, storyId: p.gammal, name: 'Cesar', sortOrder: 2 },
    { id: p.X, storyId: p.kvar, name: 'Xerxes', sortOrder: 0 },
    { id: p.Y, storyId: p.kvar, name: 'Ypsilon', sortOrder: 1 },
    { id: p.W, storyId: p.kvar, name: 'Wilma', sortOrder: 2 },
    { id: p.R, storyId: p.kvar, name: 'Rut', sortOrder: 3 },
    { id: p.U, storyId: p.ung, name: 'Ulla', sortOrder: 0 },
    { id: p.T, storyId: p.tillbaka, name: 'Tor', sortOrder: 0 },
  ]);
  const shot = (id: string, sceneId: string, name: string, sortOrder = 0) => ({ id, sceneId, name, sortOrder, duration: 2 });
  await db.insert(S.shots).values([
    shot(p.a1, p.A, 'a1'), shot(p.a2, p.A, 'a2', 1), shot(p.b1, p.B, 'b1'), shot(p.c1, p.C, 'c1'),
    shot(p.x1, p.X, 'x1'), shot(p.xOld, p.X, 'xOld', 1), shot(p.xYoung, p.X, 'xYoung', 2),
    shot(p.y1, p.Y, 'y1'), shot(p.w1, p.W, 'w1'), shot(p.r1, p.R, 'r1'), shot(p.u1, p.U, 'u1'), shot(p.t1, p.T, 't1'),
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
    { id: p.takeA1, shotId: p.a1, clipId: p.clip1, assetId: p.asset, version: 1, isSelected: true },
    { id: p.takeA2, shotId: p.a2, assetId: p.asset, version: 1, isSelected: true },
    { id: p.takeX1, shotId: p.x1, assetId: p.asset, version: 1, isSelected: true },
    { id: p.takeY1, shotId: p.y1, assetId: p.asset, version: 1, isSelected: true },
    { id: p.takeXOld, shotId: p.xOld, assetId: p.asset, version: 1, isSelected: true },
  ]);
  const audio = (id: string, fields: Partial<typeof S.audioTracks.$inferInsert>) => ({
    id, projectId: p.id, filename: `${id}.wav`, originalName: `${id}.wav`, url: `/uploads/audio/${id}.wav`, duration: 1, startTime: 0, endTime: 1, ...fields,
  });
  await db.insert(S.audioTracks).values([
    audio(p.linked, { sceneId: p.A, linkedShotId: p.a1, clipRelativeOffset: 0.5 }),
    audio(p.freeA, { sceneId: p.A, timelineOffset: 1 }),
    audio(p.freeY, { sceneId: p.Y, timelineOffset: 2 }),
    audio(p.onX, { sceneId: p.X, timelineOffset: 0 }),
    audio(p.afterOld, { sceneId: p.X, linkedShotId: p.xOld }),
  ]);
  await db.insert(S.characters).values({ id: p.character, projectId: p.id, name: 'Leo' });
  await db.insert(S.sceneCharacters).values([
    { id: p.sceneCharacterA, sceneId: p.A, characterId: p.character },
    { id: p.sceneCharacterX, sceneId: p.X, characterId: p.character },
  ]);
  await db.insert(S.canvasObjects).values([
    { id: p.canvasA, projectId: p.id, sceneId: p.A, type: 'sticky_note' },
    { id: p.canvasX, projectId: p.id, sceneId: p.X, type: 'sticky_note' },
    { id: p.canvasFree, projectId: p.id, type: 'sticky_note' },
  ]);
  await db.insert(S.scripts).values([
    { id: p.scriptGammal, projectId: p.id, storyId: p.gammal, name: 'Manus Gammal', content: 'INT. ALFA - DAG\n' },
    { id: p.scriptKvar, projectId: p.id, storyId: p.kvar, name: 'Manus Kvar', content: 'INT. XERXES - DAG\n' },
  ]);
  await db.insert(S.shootDays).values({ id: p.day, projectId: p.id, dayNumber: 1 });
  await db.insert(S.shootDayScenes).values([
    { id: p.dayA, shootDayId: p.day, sceneId: p.A, sortOrder: 0 },
    { id: p.dayX, shootDayId: p.day, sceneId: p.X, sortOrder: 1 },
  ]);

  const comment = (id: string, targetType: string, targetId: string, parentId: string | null = null) =>
    ({ id, targetType, targetId, userId: owner, content: `kommentar ${id.slice(0, 4)}`, parentId });
  await db.insert(S.comments).values([
    comment(p.cA, 'scene', p.A), comment(p.cAReply, 'scene', p.A, p.cA),
    // A reply stored with another target than its parent still goes with the parent.
    comment(p.cAReplyReply, 'asset', p.asset, p.cAReply),
    comment(p.cA1, 'shot', p.a1), comment(p.cY, 'scene', p.Y), comment(p.cXOld, 'shot', p.xOld),
    // Not purged: an active scene and shot, a scene too young, and an ASSET comment whose
    // target happens to have a purged scene's id.
    comment(p.cX, 'scene', p.X), comment(p.cX1, 'shot', p.x1), comment(p.cW, 'scene', p.W), comment(p.cAssetWithSceneId, 'asset', p.A),
  ]);
  const pin = (id: string, shotId: string, sceneId: string, url: string | null) =>
    ({ id, shotId, sceneId, projectId: p.id, type: 'image', url, title: `nål ${id.slice(0, 4)}`, position: { column: 0, order: 0 } });
  await db.insert(S.referencePins).values([
    pin(p.pinA1, p.a1, p.A, '/uploads/user/ref-a1.png'), pin(p.pinY, p.y1, p.Y, 'https://elsewhere.example/ref.png'),
    pin(p.pinXOld, p.xOld, p.X, null), pin(p.pinX1, p.x1, p.X, '/uploads/user/ref-x1.png'), pin(p.pinW, p.w1, p.W, null),
  ]);
  const saved = (id: string, sceneId: string, url: string) =>
    ({ id, sceneId, name: `version ${id.slice(0, 4)}`, nodes: [{ id: 'n', data: { url } }], nodeCount: 1, createdBy: owner });
  await db.insert(S.canvasVersions).values([
    saved(p.verA, p.A, '/uploads/user/in-version.png'), saved(p.verY, p.Y, 'https://elsewhere.example/v.png'),
    saved(p.verX, p.X, '/uploads/user/kept.png'), saved(p.verW, p.W, '/uploads/user/young.png'),
  ]);
  await db.insert(S.continuityIssues).values([
    { id: p.issue, projectId: p.id, type: 'prop', description: 'hatten', sceneIds: [p.X, p.A, p.R, p.Y, p.W] },
    { id: p.issueKept, projectId: p.id, type: 'prop', description: 'klockan', sceneIds: [p.R, p.X] },
  ]);
  await db.insert(S.radioPlays).values([
    { id: p.radio, projectId: p.id, name: 'Hörspel', sceneIds: [p.B, p.X] },
    { id: p.radioKept, projectId: p.id, name: 'Orört', sceneIds: [] },
  ]);
  await db.insert(S.animatics).values({ id: p.animatic, projectId: p.id, name: 'Animatic', sceneIds: [p.Y, p.T, p.C] });

  // Into the trash through the routes, in the order a user could have done it.
  await ok('DELETE', `/scenes/${p.C}`);        // on its own, before its story
  await ok('DELETE', `/stories/${p.gammal}`);
  await ok('DELETE', `/shots/${p.xOld}`);
  await ok('DELETE', `/shots/${p.xYoung}`);
  await ok('DELETE', `/scenes/${p.Y}`);        // its free clip moves to Xerxes
  await ok('DELETE', `/scenes/${p.W}`);
  await ok('DELETE', `/scenes/${p.R}`);
  await ok('POST', `/scenes/${p.R}/restore`);
  await ok('DELETE', `/stories/${p.ung}`);
  await ok('DELETE', `/stories/${p.tillbaka}`);
  await ok('POST', `/stories/${p.tillbaka}/restore`);

  // The dates: what went long ago, and what went last week. Rows that went together share a date.
  const age = async (when: Date, ids: { stories?: string[]; scenes?: string[]; shots?: string[] }) => {
    if (ids.stories) await db.update(S.stories).set({ deletedAt: when }).where(inArray(S.stories.id, ids.stories));
    if (ids.scenes) await db.update(S.scenes).set({ deletedAt: when }).where(inArray(S.scenes.id, ids.scenes));
    if (ids.shots) await db.update(S.shots).set({ deletedAt: when }).where(inArray(S.shots.id, ids.shots));
  };
  await age(OLD, { stories: [p.gammal], scenes: [p.A, p.B, p.C, p.Y], shots: [p.a1, p.a2, p.b1, p.c1, p.y1, p.xOld] });
  await age(YOUNG, { stories: [p.ung], scenes: [p.W, p.U], shots: [p.w1, p.u1, p.xYoung] });
  return p;
}
type P = Awaited<ReturnType<typeof project>>;

type Dump = Record<string, Record<string, unknown>[]>;

/** Every row of the project in every table the purge could touch, whole, sorted by id. */
async function dump(p: P): Promise<Dump> {
  const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) as Record<string, unknown>[];
  const stories = await db.select().from(S.stories).where(eq(S.stories.projectId, p.id));
  const scenes = await db.select().from(S.scenes).where(inArray(S.scenes.storyId, [p.gammal, p.kvar, p.ung, p.tillbaka]));
  const sceneIds = [p.A, p.B, p.C, p.X, p.Y, p.W, p.R, p.U, p.T];
  const shotIds = [p.a1, p.a2, p.b1, p.c1, p.x1, p.xOld, p.xYoung, p.y1, p.w1, p.r1, p.u1, p.t1];
  return {
    stories: byId(stories),
    scenes: byId(scenes),
    shots: byId(await db.select().from(S.shots).where(inArray(S.shots.id, shotIds))),
    clips: byId(await db.select().from(S.clips).where(inArray(S.clips.shotId, shotIds))),
    takes: byId(await db.select().from(S.takes).where(inArray(S.takes.id, [p.takeA1, p.takeA2, p.takeX1, p.takeY1, p.takeXOld]))),
    assets: byId(await db.select().from(S.assets).where(eq(S.assets.projectId, p.id))),
    audio: byId(await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, p.id))),
    sceneCharacters: byId(await db.select().from(S.sceneCharacters).where(inArray(S.sceneCharacters.id, [p.sceneCharacterA, p.sceneCharacterX]))),
    characters: byId(await db.select().from(S.characters).where(eq(S.characters.projectId, p.id))),
    canvas: byId(await db.select().from(S.canvasObjects).where(eq(S.canvasObjects.projectId, p.id))),
    scripts: byId(await db.select().from(S.scripts).where(eq(S.scripts.projectId, p.id))),
    shootDays: byId(await db.select().from(S.shootDays).where(eq(S.shootDays.projectId, p.id))),
    dayScenes: byId(await db.select().from(S.shootDayScenes).where(inArray(S.shootDayScenes.sceneId, sceneIds))),
    projects: byId(await db.select().from(S.projects).where(eq(S.projects.id, p.id))),
    comments: byId(await db.select().from(S.comments).where(inArray(S.comments.id, [p.cA, p.cAReply, p.cAReplyReply, p.cA1, p.cY, p.cXOld, p.cX, p.cX1, p.cW, p.cAssetWithSceneId]))),
    pins: byId(await db.select().from(S.referencePins).where(eq(S.referencePins.projectId, p.id))),
    versions: byId(await db.select().from(S.canvasVersions).where(inArray(S.canvasVersions.sceneId, sceneIds))),
    issues: byId(await db.select().from(S.continuityIssues).where(eq(S.continuityIssues.projectId, p.id))),
    radioPlays: byId(await db.select().from(S.radioPlays).where(eq(S.radioPlays.projectId, p.id))),
    animatics: byId(await db.select().from(S.animatics).where(eq(S.animatics.projectId, p.id))),
  };
}

/** What the dump must be after the purge: `before` without the purged rows, and the kept rows that let go. */
function expectedAfter(p: P, before: Dump): Dump {
  const gone = new Set([
    p.gammal, p.A, p.B, p.C, p.a1, p.a2, p.b1, p.c1, p.clip1, p.clip2, p.takeA1, p.takeA2, p.canvasA, p.sceneCharacterA, p.dayA, // the old story
    p.Y, p.y1, p.takeY1,       // the old scene deleted on its own
    p.xOld, p.takeXOld,        // the old shot deleted on its own
    // The rows that belonged only to them, without a foreign key:
    p.cA, p.cAReply, p.cAReplyReply, p.cA1, p.pinA1, p.verA,   // of the old story's scenes and shots
    p.cY, p.pinY, p.verY,                                       // of the old scene
    p.cXOld, p.pinXOld,                                         // of the old shot
  ]);
  const out: Dump = {};
  for (const [table, rows] of Object.entries(before)) out[table] = rows.filter((r) => !gone.has(r.id as string)).map((r) => ({ ...r }));
  const row = (table: string, id: string) => out[table].find((r) => r.id === id)!;
  // Audio is kept. Clips of the purged story lose their scene; the clip that followed a1 was
  // freed when a1 went to the trash and now forgets it; the clip that moved from Ypsilon stays
  // on Xerxes and forgets Ypsilon; the clip that followed xOld forgets it.
  Object.assign(row('audio', p.linked), { sceneId: null, unlinkedFromShotId: null });
  Object.assign(row('audio', p.freeA), { sceneId: null });
  Object.assign(row('audio', p.freeY), { movedFromSceneId: null });
  Object.assign(row('audio', p.afterOld), { unlinkedFromShotId: null });
  // The screenplay of the purged story is kept, without the link.
  Object.assign(row('scripts', p.scriptGammal), { storyId: null });
  // The scene lists lose the purged ids and keep the others, in their order (Wilma is too young to go).
  Object.assign(row('issues', p.issue), { sceneIds: [p.X, p.R, p.W] });
  Object.assign(row('radioPlays', p.radio), { sceneIds: [p.X] });
  Object.assign(row('animatics', p.animatic), { sceneIds: [p.T] });
  return out;
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: owner, email: `owner-${run}@structure-purge.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: workspace, name: 'Structure purge test', slug: `structure-purge-${run}`, ownerId: owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: workspace, userId: owner, role: 'owner' });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', projectRoutes);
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
    // Takes and audio keep assets and scenes alive (no ON DELETE): remove them first.
    await db.delete(S.audioTracks).where(inArray(S.audioTracks.projectId, projects));
    const stories = (await db.select({ id: S.stories.id }).from(S.stories).where(inArray(S.stories.projectId, projects))).map((r) => r.id);
    if (stories.length > 0) await db.delete(S.stories).where(inArray(S.stories.id, stories));
    await db.delete(S.assets).where(inArray(S.assets.projectId, projects));
  }
  // Rows without a foreign key to what is removed above, and comments (which name the user).
  await db.delete(S.comments).where(eq(S.comments.userId, owner));
  await db.delete(S.canvasVersions).where(eq(S.canvasVersions.createdBy, owner));
  if (projects.length > 0) await db.delete(S.referencePins).where(inArray(S.referencePins.projectId, projects));
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace));
  await db.delete(S.activityLog).where(eq(S.activityLog.userId, owner));
  await db.delete(S.users).where(eq(S.users.id, owner));
  await (db as any).$client.end();
});

test('the fixture is what the routes made of it: the audio moved, and the trash lists it', { skip }, async () => {
  const p = await project();
  const audio = Object.fromEntries((await dump(p)).audio.map((a) => [a.id, a]));
  assert.deepEqual([audio[p.freeY].sceneId, audio[p.freeY].movedFromSceneId], [p.X, p.Y], 'the clip of the trashed scene moved to another scene of the story');
  assert.deepEqual([audio[p.linked].linkedShotId, audio[p.linked].unlinkedFromShotId, audio[p.linked].sceneId], [null, p.a1, p.A]);
  const trash = (await call('GET', `/projects/${p.id}/trash`)).json.data;
  assert.deepEqual(trash.stories.map((s: any) => s.name).sort(), ['Gammal', 'Ung']);
  assert.deepEqual(trash.scenes.map((s: any) => s.name).sort(), ['Cesar', 'Wilma', 'Ypsilon']);
  assert.deepEqual(trash.shots.map((s: any) => s.name).sort(), ['xOld', 'xYoung']);
});

test('a dry run changes nothing, writes no log, and lists what would go with the counts', { skip }, async () => {
  const p = await project();
  const before = await dump(p);
  const lines: string[] = [];
  const report = await purgeStructure({ olderThanMs: THIRTY_DAYS, dryRun: true, uploadsDir: UPLOADS, now: NOW, say: (l) => lines.push(l) });

  assert.deepEqual(await dump(p), before, 'no row of any table changed');
  assert.equal(report.dryRun, true);
  assert.equal(report.logFile, null);
  assert.ok(!fs.existsSync(path.join(UPLOADS, '.purge-log')), 'a dry run writes no log');

  const mine = report.purged.filter((i) => [p.gammal, p.Y, p.xOld, p.C, p.W, p.ung, p.xYoung].includes(i.id));
  assert.deepEqual(mine.map((i) => [i.kind, i.name]), [['story', 'Gammal'], ['scene', 'Ypsilon'], ['shot', 'xOld']],
    'the old story, the old scene and the old shot; Cesar is counted with its story, once; nothing young');
  const [story, scene, shot] = mine;
  assert.deepEqual(
    { stories: story.stories, scenes: story.scenes, shots: story.shots, clips: story.clips, takes: story.takes, canvasObjects: story.canvasObjects, sceneLinks: story.sceneLinks, shootDayEntries: story.shootDayEntries, audioKept: story.audioKept, scriptsUnlinked: story.scriptsUnlinked },
    { stories: 1, scenes: 3, shots: 4, clips: 2, takes: 2, canvasObjects: 1, sceneLinks: 1, shootDayEntries: 1, audioKept: 3, scriptsUnlinked: 1 },
  );
  assert.deepEqual([scene.scenes, scene.shots, scene.takes, scene.audioKept], [1, 1, 1, 1]);
  // The rows without a foreign key, in the same dry run: what would go, and the lists that would change.
  assert.deepEqual([story.comments, story.referencePins, story.canvasVersions, story.sceneListsCleaned, story.fileRows], [4, 1, 1, 3, 2]);
  assert.deepEqual([scene.comments, scene.referencePins, scene.canvasVersions, scene.sceneListsCleaned, scene.fileRows], [1, 1, 1, 2, 0]);
  assert.deepEqual([shot.comments, shot.referencePins, shot.canvasVersions, shot.sceneListsCleaned, shot.fileRows], [1, 1, 0, 0, 0]);
  assert.ok(lines.some((l) => l.includes('"Gammal"') && l.includes('4 comment(s), 1 reference pin(s), 1 canvas version(s); 3 scene list(s) cleaned')), lines.join('\n'));
  const summary = structureSummary({ ...report, purged: mine, totals: mine.reduce((sum, i) => {
    for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += i[key];
    return sum;
  }, { stories: 0, scenes: 0, shots: 0, clips: 0, takes: 0, canvasObjects: 0, sceneLinks: 0, shootDayEntries: 0, audioKept: 0, scriptsUnlinked: 0, comments: 0, referencePins: 0, canvasVersions: 0, sceneListsCleaned: 0, fileRows: 0 }) }).join('\n');
  assert.match(summary, /^Would purge 1 story\(ies\), 4 scene\(s\), 6 shot\(s\); 0 skipped\./);
  assert.match(summary, /6 comment\(s\), 3 reference pin\(s\), 2 canvas version\(s\)/);
  assert.match(summary, /5 scene list\(s\) of continuity issues, radio plays and animatics/);
  assert.match(summary, /files: none .* frees 0 bytes/);
  assert.match(summary, /2 of the rows that would go named files under \/uploads\. .* run purge:assets\./);
  assert.match(summary, /Nothing was changed: this was a dry run\. To purge, run again with --apply\.$/);
  assert.deepEqual([shot.shots, shot.takes, shot.audioKept], [1, 1, 1]);
  assert.equal(story.deletedAt, OLD.toISOString());
  assert.deepEqual(report.skipped, []);
  assert.ok(lines.some((l) => l.includes('would purge story') && l.includes('"Gammal"') && l.includes('3 scene(s), 4 shot(s), 2 clip(s), 2 take(s)')), lines.join('\n'));
  assert.ok(lines[0].includes('dry run: nothing is deleted'));

  // The dry run can be repeated, and gives the same.
  const again = await purgeStructure({ olderThanMs: THIRTY_DAYS, dryRun: true, uploadsDir: UPLOADS, now: NOW });
  assert.deepEqual(again.purged.filter((i) => mine.some((m) => m.id === i.id)), mine);
});

test('a real run removes exactly the trashed rows older than the limit, and nothing else', { skip }, async () => {
  const p = await project();
  const before = await dump(p);
  const logFile = path.join(tempDir('structure-purge-log'), 'purge.jsonl');
  const report = await purgeStructure({ olderThanMs: THIRTY_DAYS, logFile, now: NOW });

  const after = await dump(p);
  assert.deepEqual(after, expectedAfter(p, before), 'the dump after is the dump before minus the purged rows');

  // In words, for the rows that matter most.
  const ids = (table: string) => after[table].map((r) => r.id);
  assert.ok(!ids('stories').includes(p.gammal) && [p.kvar, p.ung, p.tillbaka].every((id) => ids('stories').includes(id)));
  assert.deepEqual(ids('scenes').sort(), [p.X, p.W, p.R, p.U, p.T].sort());
  assert.deepEqual(ids('shots').sort(), [p.x1, p.xYoung, p.w1, p.r1, p.u1, p.t1].sort());
  assert.deepEqual(ids('takes'), [p.takeX1], 'the takes of purged shots are gone, the active shot\'s take is not');
  // The asset every take pointed at is kept, and is not in the trash: assets have their own.
  assert.equal(after.assets.length, 1);
  assert.equal(after.assets[0].deletedAt, null);
  assert.deepEqual(after.assets, before.assets);
  assert.equal(after.audio.length, 5, 'no audio clip is removed');
  // A comment, a pin and a version of what is NOT purged are untouched (also those of the scene too young).
  assert.deepEqual(ids('comments').sort(), [p.cX, p.cX1, p.cW, p.cAssetWithSceneId].sort());
  assert.deepEqual(ids('pins').sort(), [p.pinX1, p.pinW].sort());
  assert.deepEqual(ids('versions').sort(), [p.verX, p.verW].sort());
  assert.deepEqual(after.issues.find((r) => r.id === p.issueKept), before.issues.find((r) => r.id === p.issueKept));
  assert.deepEqual(after.radioPlays.find((r) => r.id === p.radioKept), before.radioPlays.find((r) => r.id === p.radioKept));
  assert.equal(report.totals.fileRows >= 2, true);
  assert.match(structureSummary(report).join('\n'), /removed rows named files under \/uploads\. .* run purge:assets\./);

  // What is younger than the limit is still in the trash, and still restorable whole.
  const trash = (await call('GET', `/projects/${p.id}/trash`)).json.data;
  assert.deepEqual([trash.stories.map((s: any) => s.name), trash.scenes.map((s: any) => s.name), trash.shots.map((s: any) => s.name)], [['Ung'], ['Wilma'], ['xYoung']]);
  await ok('POST', `/stories/${p.ung}/restore`);
  await ok('POST', `/scenes/${p.W}/restore`);
  await ok('POST', `/shots/${p.xYoung}/restore`);
  // What is purged cannot be restored: it is gone.
  assert.equal((await call('POST', `/stories/${p.gammal}/restore`)).status, 404);
  assert.equal((await call('POST', `/scenes/${p.Y}/restore`)).status, 404);
  assert.equal((await call('POST', `/shots/${p.xOld}/restore`)).status, 404);

  // The report and the log say what went.
  const mine = report.purged.filter((i) => [p.gammal, p.Y, p.xOld].includes(i.id));
  assert.deepEqual(mine.map((i) => [i.kind, i.name, i.scenes, i.shots]), [['story', 'Gammal', 3, 4], ['scene', 'Ypsilon', 1, 1], ['shot', 'xOld', 0, 1]]);
  const log = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log[0].event, 'structure-purge-started');
  assert.equal(log.at(-1).event, 'structure-purge-finished');
  const logged = log.filter((e) => [p.gammal, p.Y, p.xOld].includes(e.id));
  assert.deepEqual(logged.map((e) => [e.event, e.name, e.deletedAt]), [
    ['story-purged', 'Gammal', OLD.toISOString()], ['scene-purged', 'Ypsilon', OLD.toISOString()], ['shot-purged', 'xOld', OLD.toISOString()],
  ]);
  assert.ok(log.every((e) => typeof e.timestamp === 'string'));

  // A second run finds nothing of this project.
  const again = await purgeStructure({ olderThanMs: THIRTY_DAYS, logFile, now: NOW });
  assert.deepEqual(again.purged.filter((i) => Object.values(p).includes(i.id)), []);
});

test('what was restored is untouched, also when the purge would take everything in the trash', { skip }, async () => {
  const p = await project();
  const before = await dump(p);
  const untouched = (d: Dump) => ({
    stories: d.stories.filter((r) => [p.kvar, p.tillbaka].includes(r.id as string)),
    scenes: d.scenes.filter((r) => [p.X, p.R, p.T].includes(r.id as string)),
    shots: d.shots.filter((r) => [p.x1, p.r1, p.t1].includes(r.id as string)),
    takes: d.takes.filter((r) => r.id === p.takeX1),
    canvas: d.canvas.filter((r) => [p.canvasX, p.canvasFree].includes(r.id as string)),
    sceneCharacters: d.sceneCharacters.filter((r) => r.id === p.sceneCharacterX),
    dayScenes: d.dayScenes.filter((r) => r.id === p.dayX),
    assets: d.assets, characters: d.characters, shootDays: d.shootDays, projects: d.projects,
  });
  // Every item in the trash is older than one second at the test's "now".
  await purgeStructure({ olderThanMs: parseAge('1s')!, logFile: path.join(tempDir('structure-purge-log'), 'purge.jsonl'), now: NOW });
  const after = await dump(p);
  assert.deepEqual(untouched(after), untouched(before));
  assert.deepEqual(after.stories.map((r) => r.name).sort(), ['Kvar', 'Tillbaka'], 'the trash is empty; the active and the restored stories remain');
  assert.deepEqual((await call('GET', `/projects/${p.id}/trash`)).json.data, { stories: [], scenes: [], shots: [] });
  // The restored story and scene work as before.
  const structure = (await call('GET', `/projects/${p.id}`)).json.data.stories as any[];
  assert.deepEqual(structure.map((s) => [s.name, (s.scenes as any[]).map((sc) => sc.name).sort()]).sort(), [['Kvar', ['Rut', 'Xerxes']], ['Tillbaka', ['Tor']]]);
});

test('an item with something active under it is skipped, logged and left as it is', { skip }, async () => {
  const p = await project();
  // Cannot happen through the API (a restore into a trashed scene or story is refused); made by hand.
  await db.update(S.shots).set({ deletedAt: null, deletedWith: null }).where(eq(S.shots.id, p.b1));
  await db.update(S.shots).set({ deletedAt: null, deletedWith: null }).where(eq(S.shots.id, p.y1));
  const before = await dump(p);
  const logFile = path.join(tempDir('structure-purge-log'), 'purge.jsonl');
  const report = await purgeStructure({ olderThanMs: THIRTY_DAYS, logFile, now: NOW });
  assert.deepEqual(report.skipped.filter((k) => [p.gammal, p.Y].includes(k.id)), [
    { kind: 'story', id: p.gammal, reason: 'a shot of the story is not in the trash' },
    { kind: 'scene', id: p.Y, reason: 'a shot of the scene is not in the trash' },
  ]);
  const after = await dump(p);
  // Cesar (deleted on its own, old) and xOld go; the skipped story and scene are whole, audio included.
  // With them: the comment and the pin of xOld; and Cesar leaves the animatic's scene list.
  const gone = new Set([p.C, p.c1, p.xOld, p.takeXOld, p.cXOld, p.pinXOld]);
  const expected: Dump = {};
  for (const [table, rows] of Object.entries(before)) expected[table] = rows.filter((r) => !gone.has(r.id as string)).map((r) => ({ ...r }));
  Object.assign(expected.audio.find((r) => r.id === p.afterOld)!, { unlinkedFromShotId: null });
  Object.assign(expected.animatics.find((r) => r.id === p.animatic)!, { sceneIds: [p.Y, p.T] });
  assert.deepEqual(after, expected);
  const log = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.filter((e) => e.event === 'skipped' && [p.gammal, p.Y].includes(e.id)).map((e) => e.kind), ['story', 'scene']);
});

test('nothing is purged without a log, and an age is a real age', { skip }, async () => {
  await assert.rejects(purgeStructure({ olderThanMs: THIRTY_DAYS, now: NOW }), /a log file or an uploads folder is required/);
  assert.equal(parseAge('30d'), 30 * 86_400_000);
  assert.equal(parseAge('soon'), null);
});
