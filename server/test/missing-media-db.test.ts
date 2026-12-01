/**
 * Missing media in server mode (services/missing-media.ts, routes/missing-media.ts) on a real
 * database, through the real routers, auth and policy, with real files in a temporary uploads
 * folder: which assets' own files are not on the server's disk.
 *
 *  - present: not reported; missing: reported; missing with its thumbnail left: reported with
 *    `hasThumbnail`; an OLD ABSOLUTE address of the same server: the same file (reported when
 *    missing, not when present); an asset in the trash: not reported; an address on another
 *    host and an address outside `/uploads/`: not the server's file, never reported;
 *  - where a missing asset is used: canvas nodes (by asset id and by address, old absolute
 *    form too), takes, timeline clips;
 *  - who reads it: a server administrator everything, a project member their project, nobody
 *    else anything; the script's lines carry ids and counts only;
 *  - the answers the app already reads carry `fileMissing: true`; the project list the count;
 *  - nothing is changed: every row and every file is as it was.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No network, no provider.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const ADMIN_EMAIL = 'admin-missing-media@missing-media.test';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  PUBLIC_URL: 'https://flimmer.example', UPLOADS_ORIGINS: 'http://old.example:3001',
  SERVER_ADMIN_EMAILS: ADMIN_EMAIL,
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT']) delete process.env[name];
const cwd = tempDir('missing-media-test');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { UPLOADS_ROOT } = await import('../src/lib/paths.js');
const { default: missingMediaRoutes } = await import('../src/routes/missing-media.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { missingMediaReport, projectMissingMedia, reportLines, forgetMissingMedia, flagMissing, ownFileOf, CACHE_MS } = await import('../src/services/missing-media.js');

const run = randomUUID().slice(0, 8);
const ids = {
  admin: randomUUID(), member: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), otherWorkspace: randomUUID(),
  project: randomUUID(), otherProject: randomUUID(), story: randomUUID(), scene: randomUUID(), shot: randomUUID(), clip: randomUUID(),
};
// One asset per state.
const A = {
  present: randomUUID(), missing: randomUUID(), missingWithThumb: randomUUID(), oldAbsoluteMissing: randomUUID(), oldAbsolutePresent: randomUUID(),
  trashed: randomUUID(), external: randomUUID(), outsideUploads: randomUUID(), otherProjectMissing: randomUUID(), noProjectMissing: randomUUID(),
};
const tokenOf = (userId: string, email: string) => generateAccessToken({ userId, email });
let server: http.Server | undefined;
let base = '';

async function call(path_: string, as: [string, string]) {
  const res = await fetch(base + '/api' + path_, { headers: { Authorization: `Bearer ${tokenOf(...as)}` } });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
const admin: [string, string] = [ids.admin, ADMIN_EMAIL];
const member: [string, string] = [ids.member, `member-${run}@missing-media.test`];
const outsider: [string, string] = [ids.outsider, `outsider-${run}@missing-media.test`];

const put = (rel: string) => { const file = path.join(UPLOADS_ROOT, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x'); };
const asset = (id: string, name: string, url_: string, thumb: string | null, extra: Record<string, unknown> = {}) => ({
  id, workspaceId: ids.workspace, projectId: ids.project as string | null, type: 'image' as const, url: url_, thumbnailUrl: thumb,
  filename: name, mimeType: 'image/png', fileSize: 1, createdById: ids.member, ...extra,
});

/** Everything the check could have touched: the rows and the files. */
async function state() {
  const rows = await db.select().from(S.assets).where(inArray(S.assets.id, Object.values(A)));
  const files: string[] = [];
  const walk = (dir: string) => { for (const e of listDir(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f); else files.push(`${path.relative(UPLOADS_ROOT, f)}:${fs.statSync(f).size}`); } };
  if (fs.existsSync(UPLOADS_ROOT)) walk(UPLOADS_ROOT);
  return JSON.stringify({ rows: rows.sort((a, b) => a.id.localeCompare(b.id)), files: files.sort() });
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values([
    { id: ids.admin, email: ADMIN_EMAIL, passwordHash: 'x', name: 'Admin Person' },
    { id: ids.member, email: member[1], passwordHash: 'x', name: 'Member Person' },
    { id: ids.outsider, email: outsider[1], passwordHash: 'x', name: 'Outsider Person' },
  ]);
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Missing media', slug: `missing-media-${run}`, ownerId: ids.member },
    { id: ids.otherWorkspace, name: 'Outside', slug: `missing-media-out-${run}`, ownerId: ids.outsider },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.member, role: 'owner' },
    { workspaceId: ids.otherWorkspace, userId: ids.outsider, role: 'owner' },
  ]);
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: `Hemligt projektnamn ${run}`, createdById: ids.member },
    { id: ids.otherProject, workspaceId: ids.workspace, name: `Annat ${run}`, createdById: ids.member },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.member, role: 'owner' },
    { projectId: ids.otherProject, userId: ids.member, role: 'owner' },
  ]);
  // The files that exist.
  put(`user/${A.present}.png`); put(`thumbs/${A.present}.webp`);
  put(`thumbs/${A.missingWithThumb}.webp`);
  put(`user/${A.oldAbsolutePresent}.png`);
  put(`thumbs/${A.trashed}.webp`);
  await db.insert(S.assets).values([
    asset(A.present, 'present.png', `/uploads/user/${A.present}.png`, `/uploads/thumbs/${A.present}.webp`),
    asset(A.missing, 'missing-secret-name.png', `/uploads/user/${A.missing}.png`, `/uploads/thumbs/${A.missing}.webp`),
    asset(A.missingWithThumb, 'film.mp4', `/uploads/generated/${A.missingWithThumb}.mp4?v=2`, `/uploads/thumbs/${A.missingWithThumb}.webp`, { type: 'video', mimeType: 'video/mp4' }),
    // What a server stored before 16 November 2026: the same server's file, with an origin.
    asset(A.oldAbsoluteMissing, 'old.png', `http://localhost:3001/uploads/user/${A.oldAbsoluteMissing}.png`, `http://localhost:3001/uploads/user/${A.oldAbsoluteMissing}.png`),
    asset(A.oldAbsolutePresent, 'old-here.png', `http://127.0.0.1:4747/uploads/user/${A.oldAbsolutePresent}.png`, null),
    asset(A.trashed, 'trashed.png', `/uploads/user/${A.trashed}.png`, `/uploads/thumbs/${A.trashed}.webp`, { deletedAt: new Date() }),
    asset(A.external, 'provider.png', 'https://v3b.fal.media/files/b/1/uploads/x.png', null),
    asset(A.outsideUploads, 'elsewhere.png', '/api/files/elsewhere.png', null),
    asset(A.otherProjectMissing, 'other.png', `/uploads/user/${A.otherProjectMissing}.png`, null, { projectId: ids.otherProject }),
    asset(A.noProjectMissing, 'library.png', `/uploads/user/${A.noProjectMissing}.png`, null, { projectId: null }),
  ]);
  // Where they are used.
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Story' });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Scene' });
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.scene, name: '1A' });
  await db.insert(S.clips).values({ id: ids.clip, shotId: ids.shot, name: 'Clip', duration: 2, sortOrder: 0 });
  await db.insert(S.takes).values([
    { shotId: ids.shot, clipId: ids.clip, assetId: A.missingWithThumb, version: 1, isSelected: true },
    { shotId: ids.shot, clipId: null, assetId: A.missing, version: 2, isSelected: false },
    { shotId: ids.shot, clipId: ids.clip, assetId: A.present, version: 3, isSelected: false },
  ]);
  const node = (id: string, data: Record<string, unknown>) => ({ id: `${id}-${run}`, projectId: ids.project, type: 'image' as const, x: 0, y: 0, width: 10, height: 10, data });
  await db.insert(S.canvasObjects).values([
    node('by-id', { assetId: A.missing, url: 'https://elsewhere.example/a.png' }),
    node('by-url', { url: `/uploads/generated/${A.missingWithThumb}.mp4` }),
    node('by-old-url', { versions: [{ url: `http://localhost:3001/uploads/user/${A.oldAbsoluteMissing}.png` }] }),
    node('present', { assetId: A.present, url: `/uploads/user/${A.present}.png` }),
    // Files of nodes that are no asset of the project: a film generated onto the canvas (relative, and
    // in the old absolute form with its thumbnail left), a sound, a 3D model, a library asset's file.
    node('film-rel', { url: `/uploads/generated/video-rel-${run}.mp4`, label: 'tv show intro', prompt: `A  tv show\nintro ${'x'.repeat(300)}` }),
    node('film-abs', { url: `http://localhost:3001/uploads/generated/video-abs-${run}.mp4?v=1`, thumbnailUrl: `/uploads/thumbs/video-abs-${run}.webp` }),
    { ...node('sound', { url: `/uploads/audio/sound-${run}.mp3`, originalName: 'tone.mp3' }), type: 'audio' as const, sceneId: ids.scene },
    node('model', { url: `/uploads/models/model-${run}.glb` }),
    node('library', { url: `/uploads/user/${A.noProjectMissing}.png` }),
    node('film-here', { url: `/uploads/generated/video-here-${run}.mp4` }),
  ]);
  put(`thumbs/video-abs-${run}.webp`); put(`generated/video-here-${run}.mp4`);
  await db.update(S.assets).set({ metadata: { prompt: 'A lighthouse at dusk, seen from the sea' } }).where(eq(S.assets.id, A.missing));
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', missingMediaRoutes);
  app.use('/api', assetRoutes);
  app.use('/api', projectRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  // The story first (scenes, shots and takes go with it), then the assets, then the rest.
  await db.delete(S.stories).where(eq(S.stories.id, ids.story));
  await db.delete(S.assets).where(inArray(S.assets.id, Object.values(A)));
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.otherWorkspace]));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, [ids.admin, ids.member, ids.outsider]));
  await db.delete(S.users).where(inArray(S.users.id, [ids.admin, ids.member, ids.outsider]));
  await (db as any).$client.end();
});

test('an own file is found by the one definition of its address; anything else is not the server\'s file', () => {
  const file = (rel: string) => path.join(UPLOADS_ROOT, rel);
  assert.deepEqual(ownFileOf('/uploads/user/a.png'), { path: '/uploads/user/a.png', file: file('user/a.png') });
  assert.deepEqual(ownFileOf('/uploads/user/a.png?v=2#t'), { path: '/uploads/user/a.png', file: file('user/a.png') });
  assert.equal(ownFileOf('http://localhost:3001/uploads/user/a.png')?.file, file('user/a.png'));
  assert.equal(ownFileOf('http://127.0.0.1:9/uploads/user/a.png')?.file, file('user/a.png'));
  assert.equal(ownFileOf('https://flimmer.example/uploads/user/a.png')?.file, file('user/a.png'));
  assert.equal(ownFileOf('http://old.example:3001/uploads/user/a%20b.png')?.file, file('user/a b.png'));
  for (const not of ['https://v3b.fal.media/uploads/a.png', 'http://user@localhost/uploads/a.png', '/api/files/a.png', '/uploads/../secret', '/uploads/user/%00.png', 'data:image/png;base64,AAAA', '', null, 7]) {
    assert.equal(ownFileOf(not), null, String(not));
  }
});

test('the report: missing originals per workspace and project, with the thumbnail and where each is used; nothing else', { skip }, async () => {
  const before_ = await state();
  const report = await missingMediaReport({ force: true });
  const mine = report.workspaces.find((w) => w.workspaceId === ids.workspace)!;
  assert.ok(mine, 'the workspace is in the report');
  assert.equal(mine.missing, 5);
  assert.deepEqual(mine.projects.map((p) => [p.projectId, p.missing]).sort(), [[null, 1], [ids.otherProject, 1], [ids.project, 3]].sort());
  const project = mine.projects.find((p) => p.projectId === ids.project)!;
  assert.deepEqual(project.files.map((f) => f.assetId).sort(), [A.missing, A.missingWithThumb, A.oldAbsoluteMissing].sort());
  assert.equal(project.withThumbnail, 1);
  const of = (id: string) => project.files.find((f) => f.assetId === id)!;

  // Missing, and so is its thumbnail.
  assert.equal(of(A.missing).state, 'gone');
  assert.equal(of(A.missing).prompt, 'A lighthouse at dusk, seen from the sea');
  assert.match(of(A.missing).createdAt ?? '', /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(of(A.missing).usedIn.nodes, [{ nodeId: `by-id-${run}`, label: null, prompt: null, sceneId: null, sceneName: null }]);
  assert.deepEqual(of(A.missing).usedIn.takes.map((t) => [t.sceneId, t.sceneName]), [[ids.scene, 'Scene']]);
  assert.equal(of(A.missingWithThumb).state, 'thumbnailOnly');
  assert.equal(of(A.missingWithThumb).prompt, null);
  assert.deepEqual({ ...of(A.missing), usedIn: undefined, state: undefined, createdAt: undefined, prompt: undefined }, {
    state: undefined, createdAt: undefined, prompt: undefined,
    assetId: A.missing, workspaceId: ids.workspace, projectId: ids.project, name: 'missing-secret-name.png', kind: 'image',
    url: `/uploads/user/${A.missing}.png`, thumbnailUrl: null, hasThumbnail: false, usedIn: undefined });
  assert.deepEqual(of(A.missing).usedIn.canvasNodes, [`by-id-${run}`]);
  assert.deepEqual(of(A.missing).usedIn.takes.map((t) => [t.shotId, t.shotName, t.selected]), [[ids.shot, '1A', false]]);
  assert.deepEqual(of(A.missing).usedIn.timelineClips, []);

  // Missing with the thumbnail left: the address is the path, without the query.
  assert.equal(of(A.missingWithThumb).hasThumbnail, true);
  assert.equal(of(A.missingWithThumb).url, `/uploads/generated/${A.missingWithThumb}.mp4`);
  assert.equal(of(A.missingWithThumb).thumbnailUrl, `/uploads/thumbs/${A.missingWithThumb}.webp`);
  assert.equal(of(A.missingWithThumb).kind, 'video');
  assert.deepEqual(of(A.missingWithThumb).usedIn.canvasNodes, [`by-url-${run}`]);
  assert.deepEqual(of(A.missingWithThumb).usedIn.timelineClips, [{ clipId: ids.clip, shotId: ids.shot, shotName: '1A', sceneId: ids.scene, sceneName: 'Scene' }]);

  // An old absolute address is the same server's file: reported as the path, found on a canvas by its old form.
  assert.equal(of(A.oldAbsoluteMissing).url, `/uploads/user/${A.oldAbsoluteMissing}.png`);
  assert.equal(of(A.oldAbsoluteMissing).hasThumbnail, false, 'a thumbnail that is the original itself is gone with it');
  assert.deepEqual(of(A.oldAbsoluteMissing).usedIn.canvasNodes, [`by-old-url-${run}`]);

  // Never reported: present (old absolute form too), in the trash, another host, outside /uploads/.
  const reported = new Set(report.workspaces.flatMap((w) => w.projects.flatMap((p) => p.files.map((f) => f.assetId))));
  for (const id of [A.present, A.oldAbsolutePresent, A.trashed, A.external, A.outsideUploads]) assert.equal(reported.has(id), false);

  // It never deletes or changes a row or a file.
  assert.equal(await state(), before_);

  // What the script prints: ids and counts, never a name or an address.
  const printed = reportLines(report).join('\n');
  assert.match(printed, new RegExp(`project ${ids.project}: 3 missing \\(1 with a thumbnail left, 3 in use on a canvas or in a take\\)`));
  assert.match(printed, /no project: 1 missing/);
  assert.match(printed, /Nothing was changed\./);
  for (const secret of ['missing-secret-name', 'Hemligt projektnamn', 'Member Person', '@missing-media.test', '/uploads/', '.png', '.mp4']) {
    assert.ok(!printed.includes(secret), `the script does not print ${secret}`);
  }
});

test('a server administrator reads everything; a member their own project; nobody else anything', { skip }, async () => {
  const all = await call('/admin/media/missing?fresh=1', admin);
  assert.equal(all.status, 200);
  assert.equal(all.json.data.workspaces.find((w: any) => w.workspaceId === ids.workspace).missing, 5);
  // A workspace's owner is not a server administrator.
  const refused = await call('/admin/media/missing', member);
  assert.deepEqual([refused.status, refused.json.code, refused.json.reason], [403, 'server_admin_required', 'not_server_admin']);

  const mine = await call(`/projects/${ids.project}/media/missing`, member);
  assert.equal(mine.status, 200);
  assert.deepEqual([mine.json.data.projectId, mine.json.data.missing, mine.json.data.withThumbnail], [ids.project, 3, 1]);
  assert.deepEqual(mine.json.data.files.map((f: any) => f.assetId).sort(), [A.missing, A.missingWithThumb, A.oldAbsoluteMissing].sort());
  assert.ok(mine.json.data.files.every((f: any) => f.projectId === ids.project), 'only this project\'s files');
  const other = await call(`/projects/${ids.otherProject}/media/missing`, member);
  assert.deepEqual([other.json.data.missing, other.json.data.files.map((f: any) => f.assetId)], [1, [A.otherProjectMissing]]);
  // Not a member: the policy refuses before the route runs, with the 404 of a project that does
  // not exist. The administrator has no project role either.
  assert.equal((await call(`/projects/${ids.project}/media/missing`, outsider)).status, 404);
  assert.equal((await call(`/projects/${ids.project}/media/missing`, admin)).status, 404);
  assert.equal((await call('/admin/media/missing', outsider)).status, 403);
});

test('the answers the app already reads carry fileMissing where it is known, and the project list the count', { skip }, async () => {
  forgetMissingMedia();
  const list = await call(`/workspaces/${ids.workspace}/assets?projectId=${ids.project}`, member);
  assert.equal(list.status, 200);
  const flags = Object.fromEntries(list.json.data.map((a: any) => [a.id, [a.fileMissing, a.thumbnailMissing]]));
  assert.deepEqual(flags[A.missing], [true, true]);
  assert.deepEqual(flags[A.missingWithThumb], [true, undefined], 'the thumbnail is left: show it');
  assert.deepEqual(flags[A.oldAbsoluteMissing], [true, true]);
  for (const id of [A.present, A.oldAbsolutePresent, A.external, A.outsideUploads]) assert.deepEqual(flags[id], [undefined, undefined], 'no field where nothing is missing');

  const one = await call(`/assets/${A.missingWithThumb}`, member);
  assert.equal(one.json.data.fileMissing, true);
  assert.equal((await call(`/assets/${A.present}`, member)).json.data.fileMissing, undefined);

  // Takes carry it on their asset: in a scene and in a shot's takes.
  const scene = await call(`/scenes/${ids.scene}`, member);
  assert.equal(scene.status, 200);
  const takes = scene.json.data.shots.flatMap((s: any) => [...(s.takes ?? []), ...(s.clips ?? []).flatMap((c: any) => c.takes ?? [])]);
  const byAsset = Object.fromEntries(takes.map((t: any) => [t.assetId, t.asset?.fileMissing]));
  assert.deepEqual([byAsset[A.missingWithThumb], byAsset[A.missing], byAsset[A.present]], [true, true, undefined]);
  const shotTakes = await call(`/shots/${ids.shot}/takes`, member);
  assert.deepEqual(Object.fromEntries(shotTakes.json.data.map((t: any) => [t.assetId, t.asset.fileMissing]))[A.missing], true);

  const projects = await call(`/workspaces/${ids.workspace}/projects`, member);
  const counts = Object.fromEntries(projects.json.data.map((p: any) => [p.id, p.missingMediaCount]));
  // 3 missing assets and the 5 canvas nodes whose own file is missing (the test below): what the project's own list shows.
  assert.deepEqual([counts[ids.project], counts[ids.otherProject]], [8, 1]);

  // An answer without a missing asset comes back as the same object; Dates are left alone.
  const plain = { id: A.present, createdAt: new Date(0), takes: [{ asset: { id: A.present } }] };
  assert.equal(await flagMissing(plain), plain);
});

test('the check is cached for a short while, and a fresh one sees a file that came back', { skip }, async () => {
  assert.ok(CACHE_MS >= 5_000 && CACHE_MS <= 120_000);
  forgetMissingMedia();
  assert.equal((await projectMissingMedia(ids.otherProject)).missing, 1);
  // The file comes back (a restore from a backup of the uploads folder).
  put(`user/${A.otherProjectMissing}.png`);
  try {
    assert.equal((await projectMissingMedia(ids.otherProject)).missing, 1, 'within the cache time the answer is reused');
    assert.equal((await projectMissingMedia(ids.otherProject, { force: true })).missing, 0);
    assert.equal((await call(`/projects/${ids.otherProject}/media/missing?fresh=1`, member)).json.data.missing, 0);
  } finally {
    fs.rmSync(path.join(UPLOADS_ROOT, `user/${A.otherProjectMissing}.png`));
    forgetMissingMedia();
  }
});

test('a canvas node whose own file is missing and is no asset of the project is reported: film, sound, 3D model, in every address form', { skip }, async () => {
  const before_ = await state();
  const report = await projectMissingMedia(ids.project, { force: true });
  assert.equal(report.missing, 3, 'the count of missing assets is unchanged');
  const files = report.canvasFiles!;
  const of = (name: string) => files.find((f) => f.nodeId === `${name}-${run}`)!;
  assert.deepEqual(files.map((f) => f.nodeId).sort(), ['film-abs', 'film-rel', 'library', 'model', 'sound'].map((n) => `${n}-${run}`).sort());
  // A generated film with nothing left: its label and the start of its prompt, on one line.
  assert.deepEqual({ ...of('film-rel'), createdAt: null }, {
    nodeId: `film-rel-${run}`, kind: 'video', name: 'tv show intro', prompt: `A tv show intro ${'x'.repeat(184)}`, url: `/uploads/generated/video-rel-${run}.mp4`,
    thumbnailUrl: null, hasThumbnail: false, state: 'gone', sceneId: null, sceneName: null, createdAt: null });
  assert.match(of('film-rel').createdAt ?? '', /^\d{4}-/);
  // The old absolute form is the same server's file; its thumbnail is left.
  assert.deepEqual([of('film-abs').kind, of('film-abs').url, of('film-abs').thumbnailUrl, of('film-abs').state],
    ['video', `/uploads/generated/video-abs-${run}.mp4`, `/uploads/thumbs/video-abs-${run}.webp`, 'thumbnailOnly']);
  assert.deepEqual([of('sound').kind, of('sound').name, of('sound').sceneName], ['audio', 'tone.mp3', 'Scene']);
  assert.equal(of('model').kind, 'model');
  assert.equal(of('library').kind, 'image', 'a file whose asset belongs to no project is still missing on this canvas');
  // A node of a missing asset of the project is in `files`, not here; a present file nowhere.
  for (const name of ['by-id', 'by-url', 'by-old-url', 'present', 'film-here']) assert.equal(of(name), undefined);
  // Through the route, for a member.
  const viaRoute = await call(`/projects/${ids.project}/media/missing?fresh=1`, member);
  assert.equal(viaRoute.json.data.canvasFiles.length, 5);
  // The project list counts the same files as the project's own list shows: assets and canvas files.
  forgetMissingMedia();
  const listed = await call(`/workspaces/${ids.workspace}/projects`, member);
  const count = Object.fromEntries(listed.json.data.map((p: any) => [p.id, p.missingMediaCount]));
  assert.equal(count[ids.project], report.files.length + files.length);
  assert.equal(count[ids.project], 8);
  const other = await projectMissingMedia(ids.otherProject);
  assert.equal(count[ids.otherProject], other.files.length + other.canvasFiles!.length);
  assert.equal(await state(), before_);
});

test('one state per file: a picture whose original has just gone is thumbnailOnly whether the cached check or the canvas finds it', { skip }, async () => {
  // Pass 6: the first start after a file went showed a grey plate ("gone"), the next start the
  // picture with a strip ("thumbnailOnly"). The cached check (up to CACHE_MS old) had not seen
  // the asset missing yet, so the canvas node's own file was reported, and by the NODE's
  // thumbnail, which a node rarely has. The asset's thumbnail now counts for the node too.
  const original = path.join(UPLOADS_ROOT, `user/${A.present}.png`);
  forgetMissingMedia();
  assert.equal((await projectMissingMedia(ids.project)).files.some((f) => f.assetId === A.present), false, 'the file is there when the check is cached');
  fs.rmSync(original);
  try {
    // Within the cache time: the asset is not in `files` yet, the node's file is found on the canvas.
    const stale = await projectMissingMedia(ids.project);
    assert.equal(stale.files.some((f) => f.assetId === A.present), false);
    const viaCanvas = stale.canvasFiles!.find((f) => f.nodeId === `present-${run}`);
    assert.ok(viaCanvas, 'the node whose file went is reported at once');
    assert.deepEqual([viaCanvas.state, viaCanvas.hasThumbnail, viaCanvas.thumbnailUrl], ['thumbnailOnly', true, `/uploads/thumbs/${A.present}.webp`]);
    // A fresh check: the same file is now a missing asset, in the same state with the same thumbnail.
    const fresh = await projectMissingMedia(ids.project, { force: true });
    const viaAsset = fresh.files.find((f) => f.assetId === A.present);
    assert.ok(viaAsset);
    assert.deepEqual([viaAsset.state, viaAsset.hasThumbnail, viaAsset.thumbnailUrl], [viaCanvas.state, viaCanvas.hasThumbnail, viaCanvas.thumbnailUrl]);
    assert.equal(fresh.canvasFiles!.some((f) => f.nodeId === `present-${run}`), false, 'and it is listed once');
    // A node's file with no asset and no thumbnail of its own is still gone.
    assert.equal(fresh.canvasFiles!.find((f) => f.nodeId === `film-rel-${run}`)!.state, 'gone');
  } finally {
    put(`user/${A.present}.png`);
    forgetMissingMedia();
  }
});

test('one number per project: the project list, the project\'s own report, the whole-server report and the script agree', { skip }, async () => {
  // A project whose ONLY missing file is a canvas node's own: it has no missing asset at all.
  const canvasOnly = randomUUID();
  await db.insert(S.projects).values({ id: canvasOnly, workspaceId: ids.workspace, name: `Bara canvas ${run}`, createdById: ids.member });
  await db.insert(S.projectMembers).values({ projectId: canvasOnly, userId: ids.member, role: 'owner' });
  await db.insert(S.canvasObjects).values([
    { id: `only-gone-${run}`, projectId: canvasOnly, type: 'video' as const, x: 0, y: 0, width: 10, height: 10, data: { url: `/uploads/generated/only-${run}.mp4` } },
    { id: `only-here-${run}`, projectId: canvasOnly, type: 'image' as const, x: 0, y: 0, width: 10, height: 10, data: { url: `/uploads/user/${A.present}.png` } },
  ]);
  try {
    forgetMissingMedia();
    const listed = await call(`/workspaces/${ids.workspace}/projects`, member);
    const inList = Object.fromEntries(listed.json.data.map((p: any) => [p.id, p.missingMediaCount ?? 0]));
    const whole = await missingMediaReport();
    const viaRoute = (await call('/admin/media/missing', admin)).json.data;
    const mine = whole.workspaces.find((w) => w.workspaceId === ids.workspace)!;
    const printed = reportLines(whole);
    for (const [projectId, expected] of [[ids.project, 8], [ids.otherProject, 1], [canvasOnly, 1]] as const) {
      const own = await projectMissingMedia(projectId);
      const inWhole = mine.projects.find((p) => p.projectId === projectId)!;
      assert.ok(inWhole, 'the project is in the whole-server report');
      // The three places, and the rows the project's own list shows.
      assert.deepEqual([inList[projectId], own.total, inWhole.total, own.files.length + own.canvasFiles!.length], [expected, expected, expected, expected]);
      assert.deepEqual([inWhole.missing, inWhole.canvasMissing], [own.missing, own.canvasMissing]);
      assert.equal(viaRoute.workspaces.find((w: any) => w.workspaceId === ids.workspace).projects.find((p: any) => p.projectId === projectId).total, expected);
      assert.ok(printed.some((line) => line.includes(`project ${projectId}: `) && line.endsWith(`; ${own.canvasMissing} canvas file(s) missing; ${expected} in all`)), `the script prints ${expected} for the project`);
    }
    // The sums: 5 assets (one of them of no project) and 5 + 1 canvas files.
    assert.deepEqual([mine.missing, mine.canvasMissing, mine.total], [5, 6, 11]);
    assert.equal(whole.total, whole.missing + whole.canvasMissing);
    assert.equal(whole.total, whole.workspaces.reduce((sum, w) => sum + w.total, 0));
    assert.match(printed[0], new RegExp(`Own files of canvas nodes missing: ${whole.canvasMissing}\\. In all: ${whole.total}\\.`));
    for (const secret of ['Bara canvas', '/uploads/', '.mp4']) assert.ok(!printed.join('\n').includes(secret), `the script does not print ${secret}`);
  } finally {
    await db.delete(S.projects).where(eq(S.projects.id, canvasOnly));
    forgetMissingMedia();
  }
});
