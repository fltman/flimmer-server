/**
 * The export pre-flight (services/export-preflight.ts) on a real database, through the real
 * routers, auth and policy, with real files in a temporary uploads folder: every export says
 * how many files are missing BEFORE it is made, and what it produces is never silently short.
 *
 *  - GET /projects/:id/export/preflight: the count, the affected shots and scenes, by the
 *    render's own "shown take" rule; narrowed like the exports; for members only;
 *  - the plain exports and the Final Cut package carry the same numbers in their headers, and
 *    the package lists the shots in its manifest;
 *  - the storyboard PDF says it on its cover and under each affected frame;
 *  - a share link says it when it is made, and its page's data carries the app's own mark and
 *    no address of a file that is gone.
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
import { tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const ADMIN_EMAIL = 'admin-preflight@preflight.test';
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
const cwd = tempDir('export-preflight-test');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { UPLOADS_ROOT } = await import('../src/lib/paths.js');
const { default: exportRoutes } = await import('../src/routes/export.js');
const { default: storyboardPdfRoutes, MISSING_FRAME_LINE, missingCoverLine } = await import('../src/routes/storyboard-pdf.js');
const { default: shareRoutes } = await import('../src/routes/share.js');
const { default: exportPresetRoutes } = await import('../src/routes/export-presets.js');
const { default: animaticRoutes } = await import('../src/routes/animatic.js');
const { forgetMissingMedia } = await import('../src/services/missing-media.js');
const { exportPreflight, manifestLines, missingMediaField, MISSING_MEDIA_HEADER, MISSING_SHOTS_HEADER } = await import('../src/services/export-preflight.js');

const run = randomUUID().slice(0, 8);
const ids = {
  member: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), otherWorkspace: randomUUID(), project: randomUUID(), whole: randomUUID(),
  story: randomUUID(), sceneA: randomUUID(), sceneB: randomUUID(), wholeStory: randomUUID(), wholeScene: randomUUID(), wholeShot: randomUUID(),
  s1: randomUUID(), s2: randomUUID(), s3: randomUUID(), s4: randomUUID(), clip: randomUUID(),
};
const A = { here: randomUUID(), gone: randomUUID(), thumbOnly: randomUUID(), goneNotShown: randomUUID() };
const tokenOf = (userId: string, email: string) => generateAccessToken({ userId, email });
const member: [string, string] = [ids.member, `member-${run}@preflight.test`];
const outsider: [string, string] = [ids.outsider, `outsider-${run}@preflight.test`];
let server: http.Server | undefined;
let base = '';

async function call(method: string, path_: string, as: [string, string] | null, body?: unknown) {
  const res = await fetch(base + '/api' + path_, {
    method, headers: { ...(as ? { Authorization: `Bearer ${tokenOf(...as)}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: any = null;
  try { json = JSON.parse(bytes.toString('utf8')); } catch { /* a file */ }
  return { status: res.status, headers: res.headers, bytes, json };
}

const put = (rel: string) => { const file = path.join(UPLOADS_ROOT, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x'); };
const asset = (id: string, name: string, thumb: string | null, projectId = ids.project) => ({
  id, workspaceId: ids.workspace, projectId, type: 'image' as const, url: `/uploads/user/${id}.png`, thumbnailUrl: thumb,
  filename: name, mimeType: 'image/png', fileSize: 1, createdById: ids.member,
});

before(async () => {
  if (skip) return;
  await db.insert(S.users).values([
    { id: ids.member, email: member[1], passwordHash: 'x', name: 'Member Person' },
    { id: ids.outsider, email: outsider[1], passwordHash: 'x', name: 'Outsider Person' },
  ]);
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Preflight', slug: `preflight-${run}`, ownerId: ids.member },
    { id: ids.otherWorkspace, name: 'Outside', slug: `preflight-out-${run}`, ownerId: ids.outsider },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.member, role: 'owner' },
    { workspaceId: ids.otherWorkspace, userId: ids.outsider, role: 'owner' },
  ]);
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: `Preflight ${run}`, createdById: ids.member },
    { id: ids.whole, workspaceId: ids.workspace, name: `Whole ${run}`, createdById: ids.member },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.member, role: 'owner' },
    { projectId: ids.whole, userId: ids.member, role: 'owner' },
  ]);
  put(`user/${A.here}.png`); put(`thumbs/${A.thumbOnly}.webp`);
  await db.insert(S.assets).values([
    asset(A.here, 'here.png', null),
    asset(A.gone, 'gone.png', null),
    asset(A.thumbOnly, 'thumb-only.png', `/uploads/thumbs/${A.thumbOnly}.webp`),
    asset(A.goneNotShown, 'older-take.png', null),
  ]);
  await db.insert(S.stories).values([{ id: ids.story, projectId: ids.project, name: 'Story' }, { id: ids.wholeStory, projectId: ids.whole, name: 'Story' }]);
  await db.insert(S.scenes).values([
    { id: ids.sceneA, storyId: ids.story, name: 'Scen 1', sortOrder: 0 },
    { id: ids.sceneB, storyId: ids.story, name: 'Scen 2', sortOrder: 1 },
    { id: ids.wholeScene, storyId: ids.wholeStory, name: 'Scen 1', sortOrder: 0 },
  ]);
  await db.insert(S.shots).values([
    { id: ids.s1, sceneId: ids.sceneA, name: '1A', sortOrder: 0, duration: 2 },
    { id: ids.s2, sceneId: ids.sceneA, name: '1B', sortOrder: 1, duration: 2 },
    { id: ids.s3, sceneId: ids.sceneB, name: '2A', sortOrder: 0, duration: 2 },
    { id: ids.s4, sceneId: ids.sceneB, name: '2B', sortOrder: 1, duration: 2 },
    { id: ids.wholeShot, sceneId: ids.wholeScene, name: '1A', sortOrder: 0, duration: 2 },
  ]);
  await db.insert(S.clips).values({ id: ids.clip, shotId: ids.s4, name: 'Clip', duration: 2, sortOrder: 0 });
  await db.insert(S.takes).values([
    { shotId: ids.s1, assetId: A.here, version: 1, isSelected: true },
    // An older take that is gone is not what the shot shows: the shot is not affected.
    { shotId: ids.s1, assetId: A.goneNotShown, version: 2, isSelected: false },
    { shotId: ids.s2, assetId: A.gone, version: 1, isSelected: true },
    { shotId: ids.s3, assetId: A.thumbOnly, version: 1, isSelected: false },
    { shotId: ids.s4, clipId: ids.clip, assetId: A.gone, version: 1, isSelected: true },
    { shotId: ids.wholeShot, assetId: A.here, version: 1, isSelected: true },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', shareRoutes);
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', exportRoutes);
  app.use('/api', storyboardPdfRoutes);
  app.use('/api', exportPresetRoutes);
  app.use('/api', animaticRoutes);
  server = app.listen(0, '127.0.0.1');
  server.keepAliveTimeout = 0;
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  forgetMissingMedia();
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.shareLinks).where(inArray(S.shareLinks.projectId, [ids.project, ids.whole]));
  await db.delete(S.stories).where(inArray(S.stories.id, [ids.story, ids.wholeStory]));
  await db.delete(S.assets).where(inArray(S.assets.id, Object.values(A)));
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.otherWorkspace]));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, [ids.member, ids.outsider]));
  await db.delete(S.users).where(inArray(S.users.id, [ids.member, ids.outsider]));
  await (db as any).$client.end();
});

test('the pre-flight says how many files an export would lack, and which shots and scenes, in timeline order', { skip }, async () => {
  const answer = await call('GET', `/projects/${ids.project}/export/preflight`, member);
  assert.equal(answer.status, 200);
  const p = answer.json.data;
  assert.deepEqual([p.projectId, p.missing, p.withThumbnail, p.shotsTotal], [ids.project, 2, 1, 4]);
  assert.deepEqual(p.shots.map((s: any) => [s.sceneName, s.shotName, s.state, s.assetIds]), [
    ['Scen 1', '1B', 'gone', [A.gone]],
    ['Scen 2', '2A', 'thumbnailOnly', [A.thumbOnly]],   // not selected, but the newest take is the one shown
    ['Scen 2', '2B', 'gone', [A.gone]],                 // a clip's take
  ]);
  assert.deepEqual(p.scenes, [{ sceneId: ids.sceneA, sceneName: 'Scen 1', shots: 1 }, { sceneId: ids.sceneB, sceneName: 'Scen 2', shots: 2 }]);
  // Narrowed like the exports: one scene; and a project with nothing missing.
  const one = (await call('GET', `/projects/${ids.project}/export/preflight?sceneIds=${ids.sceneA}`, member)).json.data;
  assert.deepEqual([one.missing, one.shotsTotal, one.shots.map((s: any) => s.shotName)], [1, 2, ['1B']]);
  const whole = (await call('GET', `/projects/${ids.whole}/export/preflight`, member)).json.data;
  assert.deepEqual([whole.missing, whole.shots, whole.scenes], [0, [], []]);
  // Nobody else reads it; a bad scope is a 400.
  assert.ok([403, 404].includes((await call('GET', `/projects/${ids.project}/export/preflight`, outsider)).status));
  assert.equal((await call('GET', `/projects/${ids.project}/export/preflight`, null)).status, 401);
  assert.equal((await call('GET', `/projects/${ids.project}/export/preflight?sceneIds=nope`, member)).status, 400);
  // The same function, and its short forms.
  const direct = await exportPreflight(ids.project);
  assert.deepEqual(direct, p);
  assert.deepEqual(missingMediaField(direct)!.shots.map((s) => [s.shotName, s.sceneName, s.state]), [['1B', 'Scen 1', 'gone'], ['2A', 'Scen 2', 'thumbnailOnly'], ['2B', 'Scen 2', 'gone']]);
  assert.equal(missingMediaField(await exportPreflight(ids.whole)), undefined);
  assert.deepEqual(manifestLines(direct), [
    '2 file(s) of 3 shot(s) were not on the server when this was made:',
    '  Scen 1 / 1B: the file is gone',
    '  Scen 2 / 2A: the original is gone, only its thumbnail is left',
    '  Scen 2 / 2B: the file is gone',
  ]);
});

test('every plain export answers the same numbers in its headers; nothing when nothing is missing', { skip }, async () => {
  for (const format of ['fcpxml', 'edl', 'csv', 'davinci']) {
    const res = await call('POST', `/export/${format}`, member, { projectId: ids.project });
    assert.equal(res.status, 200, format);
    assert.deepEqual([res.headers.get(MISSING_MEDIA_HEADER), res.headers.get(MISSING_SHOTS_HEADER)], ['2', '3'], format);
    const narrowed = await call('POST', `/export/${format}`, member, { projectId: ids.project, sceneIds: [ids.sceneA] });
    assert.deepEqual([narrowed.headers.get(MISSING_MEDIA_HEADER), narrowed.headers.get(MISSING_SHOTS_HEADER)], ['1', '1'], format);
    const whole = await call('POST', `/export/${format}`, member, { projectId: ids.whole });
    assert.equal(whole.status, 200);
    assert.deepEqual([whole.headers.get(MISSING_MEDIA_HEADER), whole.headers.get(MISSING_SHOTS_HEADER)], [null, null], format);
  }
});

test('the Final Cut package lists what it lacks in its own manifest, with the shots', { skip }, async () => {
  const res = await call('POST', '/export/fcpxml-package', member, { projectId: ids.project });
  assert.equal(res.status, 200);
  assert.deepEqual([res.headers.get(MISSING_MEDIA_HEADER), res.headers.get(MISSING_SHOTS_HEADER)], ['2', '3']);
  // The zip stores its small text entries as they are: the manifest is readable in the bytes.
  const text = res.bytes.toString('latin1');
  assert.ok(text.includes('missing-media.txt'), 'the manifest is in the package');
  assert.ok(text.includes('Not on the server when the package was made:'));
  for (const line of ['2 file(s) of 3 shot(s) were not on the server when this was made:', 'Scen 1 / 1B: the file is gone', 'Scen 2 / 2A: the original is gone, only its thumbnail is left']) {
    assert.ok(text.includes(line), line);
  }
  const whole = await call('POST', '/export/fcpxml-package', member, { projectId: ids.whole });
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get(MISSING_MEDIA_HEADER), null);
  assert.ok(!whole.bytes.toString('latin1').includes('missing-media.txt'), 'no manifest of missing files when none is');
});

test('the storyboard PDF says it on the cover and under each affected frame', { skip }, async () => {
  const res = await call('POST', `/projects/${ids.project}/storyboard/pdf`, member, {});
  assert.equal(res.status, 200, res.bytes.toString('utf8').slice(0, 200));
  assert.equal(res.headers.get(MISSING_SHOTS_HEADER), '3');
  const pdf = res.bytes.toString('latin1');
  // (A PDF string escapes its brackets: the line is looked for up to the first one.)
  assert.ok(pdf.includes(missingCoverLine(3, 4).split(' (')[0]), 'the cover');
  assert.equal(missingCoverLine(3, 4), '3 of 4 shots use a file that is no longer on the server (marked under the frame)');
  assert.equal(missingCoverLine(1, 1), '1 of 1 shot uses a file that is no longer on the server (marked under the frame)');
  assert.equal(pdf.split(MISSING_FRAME_LINE.gone).length - 1, 2, 'two frames with nothing left');
  assert.equal(pdf.split(MISSING_FRAME_LINE.thumbnailOnly).length - 1, 1, 'one frame with its thumbnail left');
  const whole = await call('POST', `/projects/${ids.whole}/storyboard/pdf`, member, {});
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get(MISSING_SHOTS_HEADER), null);
  assert.ok(!whole.bytes.toString('latin1').includes('no longer on the server'));
});

test('a share link says what is missing when it is made, and its page gets the app\'s mark instead of a broken picture', { skip }, async () => {
  const made = await call('POST', '/share', member, { projectId: ids.project });
  assert.equal(made.status, 201);
  assert.deepEqual([made.json.data.missingMedia.missing, made.json.data.missingMedia.shots.map((s: any) => s.shotName)], [2, ['1B', '2A', '2B']]);
  const page = (await call('GET', `/share/${made.json.data.token}`, null)).json.data;
  assert.equal(page.missingMedia, 3);
  const shots = page.stories.flatMap((story: any) => story.scenes.flatMap((scene: any) => scene.shots));
  const of = (name: string) => shots.find((s: any) => s.name === name);
  // Its picture is signed for the page, which has no session (lib/media-signature.ts).
  assert.deepEqual([of('1A').mediaState, of('1A').mediaMark, of('1A').thumbnailUrl?.split('?')[0]], [null, null, `/uploads/user/${A.here}.png`]);
  assert.match(of('1A').thumbnailUrl, /\?exp=\d+&sig=[A-Za-z0-9_-]{43}$/);
  // Nothing left: no address at all (never a broken picture), and the words.
  assert.deepEqual([of('1B').mediaState, of('1B').mediaMark, of('1B').thumbnailUrl], ['gone', 'Filen finns inte kvar på servern', null]);
  assert.deepEqual([of('2A').mediaState, of('2A').mediaMark, of('2A').thumbnailUrl?.split('?')[0]], ['thumbnailOnly', null, `/uploads/thumbs/${A.thumbOnly}.webp`],
    'the thumbnail is shown as it is: no strip on the page');
  // A project with everything in place: no field, no marks.
  const whole = await call('POST', '/share', member, { projectId: ids.whole });
  assert.equal(whole.json.data.missingMedia, undefined);
  const wholePage = (await call('GET', `/share/${whole.json.data.token}`, null)).json.data;
  assert.equal(wholePage.missingMedia, 0);
  assert.ok(wholePage.stories[0].scenes[0].shots.every((s: any) => s.mediaState === null));
});

test('a batch export and an animatic answer the same field beside what they made', { skip }, async () => {
  const batch = await call('POST', `/projects/${ids.project}/batch-export`, member, { presetId: 'builtin-youtube', sceneIds: [ids.sceneB] });
  assert.equal(batch.status, 200, batch.bytes.toString('utf8').slice(0, 200));
  assert.deepEqual([batch.json.data.missingMedia.missing, batch.json.data.missingMedia.shots.map((s: any) => [s.shotName, s.state])], [2, [['2A', 'thumbnailOnly'], ['2B', 'gone']]]);
  const whole = await call('POST', `/projects/${ids.whole}/batch-export`, member, { presetId: 'builtin-youtube', sceneIds: [ids.wholeScene] });
  assert.equal(whole.json.data.missingMedia, undefined);
  const animatic = await call('POST', `/projects/${ids.project}/animatic`, member, { name: 'Animatic', sceneIds: [ids.sceneA] });
  assert.equal(animatic.status, 200, animatic.bytes.toString('utf8').slice(0, 200));
  assert.deepEqual([animatic.json.missingMedia.missing, animatic.json.missingMedia.shots.map((s: any) => s.shotName)], [1, ['1B']]);
  assert.ok(animatic.json.data.id, 'the animatic itself is unchanged');
});
