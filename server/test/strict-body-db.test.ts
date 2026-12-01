/**
 * An unknown field is refused by name, never silently dropped (lib/strict-body.ts), on a real
 * database through the real routers, auth and policy:
 *
 *  - every reviewed route answers 400 `unknown_field` with the key's name, and NOTHING is
 *    stored: workspace settings, API keys, enabled models, project, shot, clip, scene order,
 *    custom models, share links, the profile;
 *  - the same request without the misspelt key still works, with exactly the keys the app
 *    sends (SparkKit: WorkspaceSettingsPatch, ShotPatch, ClipPatch, ProjectFormatPatch, the
 *    share body), so the app is not refused;
 *  - the same on the routes that CREATE (project, story, scene, shot, clip, take, comment,
 *    canvas nodes), which the one middleware checks from each route's declaration
 *    (`declareBody`, mounted here as index.ts mounts it): nothing is created by a refused
 *    request, and a canvas node's `data` stays free. Every other route is walked, without a
 *    database, in `strict-body-routes.test.ts`.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No network, no provider.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { z } from 'zod';
import { tempDir } from './helpers/tmp.js';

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
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT']) delete process.env[name];
process.chdir(tempDir('strict-body-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: authRoutes } = await import('../src/routes/auth.js');
const { default: shareRoutes } = await import('../src/routes/share.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');
const { default: customModelRoutes } = await import('../src/routes/custom-models.js');
const { default: commentRoutes } = await import('../src/routes/comments.js');
const { default: canvasRoutes } = await import('../src/routes/canvas.js');
const { unknownFieldsOf, unknownFieldAnswer, validationAnswer, strictBodies } = await import('../src/lib/strict-body.js');

const run = randomUUID().slice(0, 8);
const ids = { guest: randomUUID(), guest2: randomUUID(), owner: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(), sceneA: randomUUID(), sceneB: randomUUID(), shot: randomUUID(), clip: randomUUID() };
const owner: [string, string] = [ids.owner, `owner-${run}@strict-body.test`];
let server: http.Server | undefined;
let base = '';

async function call(method: string, path_: string, body?: unknown) {
  const res = await fetch(base + '/api' + path_, {
    method, headers: { Authorization: `Bearer ${generateAccessToken({ userId: owner[0], email: owner[1] })}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

/** Everything a refused request could have changed. */
async function state() {
  const [workspace] = await db.select().from(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  const [project] = await db.select().from(S.projects).where(eq(S.projects.id, ids.project));
  const [shot] = await db.select().from(S.shots).where(eq(S.shots.id, ids.shot));
  const [clip] = await db.select().from(S.clips).where(eq(S.clips.id, ids.clip));
  const [user] = await db.select().from(S.users).where(eq(S.users.id, ids.owner));
  const scenes = await db.select({ id: S.scenes.id, sortOrder: S.scenes.sortOrder }).from(S.scenes).where(eq(S.scenes.storyId, ids.story));
  const settings = await db.select().from(S.workspaceSettings).where(eq(S.workspaceSettings.workspaceId, ids.workspace));
  const models = await db.select().from(S.customModels).where(eq(S.customModels.workspaceId, ids.workspace));
  const links = await db.select().from(S.shareLinks).where(eq(S.shareLinks.projectId, ids.project));
  return JSON.stringify({ workspace, project, shot, clip, user, scenes: scenes.sort((a, b) => a.id.localeCompare(b.id)), settings: settings.sort((a, b) => a.key.localeCompare(b.key)), models, links });
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: owner[1], passwordHash: 'x', name: 'Owner' });
  await db.insert(S.users).values([{ id: ids.guest, email: `guest-${run}@strict-body.test`, passwordHash: 'x', name: 'Guest' }, { id: ids.guest2, email: `guest2-${run}@strict-body.test`, passwordHash: 'x', name: 'Guest 2' }]);
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Strict', slug: `strict-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Projekt', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Story' });
  await db.insert(S.scenes).values([{ id: ids.sceneA, storyId: ids.story, name: 'A', sortOrder: 0 }, { id: ids.sceneB, storyId: ids.story, name: 'B', sortOrder: 1 }]);
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.sceneA, name: '1A' });
  await db.insert(S.clips).values({ id: ids.clip, shotId: ids.shot, name: 'Clip', duration: 2, sortOrder: 0 });
  // The files the bodies name, as uploads leave them: an asset of the project (a stored path must be
  // one of the caller's own files, lib/own-media.ts `requireOwnReference`).
  await db.insert(S.assets).values(['/uploads/x.png', '/uploads/strict-take.png'].map((url) => ({
    workspaceId: ids.workspace, projectId: ids.project, createdById: ids.owner, type: 'image' as const, url, filename: 'x.png', mimeType: 'image/png', fileSize: 1,
  })));
  const app = express();
  app.use(express.json());
  app.use('/api', strictBodies({ publicOnly: true }));
  app.use('/api/auth', authRoutes);
  app.use('/api', shareRoutes);
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', projectRoutes);
  app.use('/api', commentRoutes);
  app.use('/api', canvasRoutes);
  app.use('/api', settingsRoutes);
  app.use('/api', customModelRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  // The take the create test made points at its asset, and the comment at its writer: they go first.
  await db.delete(S.takes).where(eq(S.takes.shotId, ids.shot));
  await db.delete(S.comments).where(eq(S.comments.userId, ids.owner));
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace]));
  await db.delete(S.activityLog).where(eq(S.activityLog.userId, ids.owner));
  await db.delete(S.users).where(inArray(S.users.id, [ids.owner, ids.guest, ids.guest2]));
  await (db as any).$client.end();
});

test('the rule itself: unknown keys by name, in both forms', () => {
  assert.deepEqual(unknownFieldsOf({ name: 'x', nmae: 'y', b: 1 }, ['name']), ['b', 'nmae']);
  assert.deepEqual(unknownFieldsOf(null, ['name']), []);
  assert.deepEqual(unknownFieldAnswer(['pasword'], ['projectId', 'password']),
    { error: 'Unknown field: pasword. Known fields: projectId, password.', code: 'unknown_field', fields: ['pasword'] });
  const strict = z.object({ a: z.string().optional(), inner: z.object({ b: z.number().optional() }).strict().optional() }).strict();
  const refused = strict.safeParse({ a: 'x', c: 1, inner: { d: 2 } });
  assert.ok(!refused.success);
  const answer = validationAnswer(refused.error) as any;
  assert.deepEqual([answer.code, answer.fields], ['unknown_field', ['c', 'inner.d']]);
  // Another fault keeps the answer it had.
  const wrong = strict.safeParse({ a: 1 });
  assert.ok(!wrong.success);
  assert.equal(validationAnswer(wrong.error).error, 'Validation failed');
});

// Each route: the body the app sends (accepted), and the same with one misspelt key (refused).
const routes: { name: string; method: string; path: () => string; good: () => Record<string, unknown>; typo: string }[] = [
  { name: 'workspace settings', method: 'PATCH', path: () => `/workspaces/${ids.workspace}/settings`, typo: 'defaultModell',
    good: () => ({ name: 'Strict 2', defaultModel: 'test-image-model', defaultVideoModel: null, defaultChatModel: 'c', defaultScriptModel: 's', defaultVisionModel: 'v', defaultLipsyncModel: 'l', defaultContinuityModel: 'k' }) },
  // A provider this server offers (ElevenLabs is only in local mode: the provider rules).
  // The key is only stored, never sent anywhere.
  { name: 'API key', method: 'PUT', path: () => `/workspaces/${ids.workspace}/api-keys`, typo: 'apikey', good: () => ({ provider: 'fal', apiKey: 'not-a-real-key-0000' }) },
  { name: 'enabled models', method: 'PUT', path: () => `/workspaces/${ids.workspace}/models/enabled`, typo: 'modelIDs', good: () => ({ modelIds: ['test-image-model'] }) },
  { name: 'project', method: 'PATCH', path: () => `/projects/${ids.project}`, typo: 'descripton', good: () => ({ name: 'Projekt 2', description: 'd', thumbnailUrl: '/uploads/x.png', fpsNum: 25, fpsDen: 1, frameWidth: 1920, frameHeight: 1080 }) },
  { name: 'shot', method: 'PATCH', path: () => `/shots/${ids.shot}`, typo: 'dialog',
    good: () => ({ name: '1B', description: 'd', dialogue: 'hej', status: 'approved', shotType: 'wide', cameraMovement: 'pan', duration: 3, sortOrder: 0, thumbnailUrl: '/uploads/x.png', priority: 1, assigneeId: null, dueDate: null }) },
  { name: 'clip', method: 'PATCH', path: () => `/clips/${ids.clip}`, typo: 'length', good: () => ({ name: 'Clip 2', duration: 3, clipStartOffset: 0, sortOrder: 0 }) },
  { name: 'scene order', method: 'PUT', path: () => `/stories/${ids.story}/scene-order`, typo: 'restoreTrack', good: () => ({ sceneIds: [ids.sceneB, ids.sceneA], restoreTracks: { clipTracks: {}, removeTracks: [] } }) },
  { name: 'share link', method: 'POST', path: () => '/share', typo: 'pasword', good: () => ({ projectId: ids.project, expiresInDays: 1, password: 'hemligt' }) },
  { name: 'profile', method: 'PUT', path: () => '/auth/profile', typo: 'nmae', good: () => ({ name: 'Owner 2' }) },
];

for (const route of routes) {
  test(`${route.name}: a misspelt key is refused by name and nothing is stored; the app's own body is accepted`, { skip }, async () => {
    const before_ = await state();
    const refused = await call(route.method, route.path(), { ...route.good(), [route.typo]: 'x' });
    assert.deepEqual([refused.status, refused.json?.code, refused.json?.fields], [400, 'unknown_field', [route.typo]], JSON.stringify(refused.json));
    assert.ok(String(refused.json.error).includes(route.typo), 'the message names the key');
    assert.equal(await state(), before_, 'nothing was stored');
    const accepted = await call(route.method, route.path(), route.good());
    assert.ok(accepted.status === 200 || accepted.status === 201, `${route.name}: ${accepted.status} ${JSON.stringify(accepted.json)}`);
    // (The enabled models are kept outside the rows `state` reads: ask the route itself.)
    if (route.name === 'enabled models') assert.deepEqual((await call('GET', route.path())).json.data, ['test-image-model']);
    else assert.notEqual(await state(), before_, 'the right request is stored');
  });
}

/** How many of each thing the workspace has: what a create route could have added. */
async function counts() {
  const n = async (table: any, where?: any) => (await (where ? db.select({ id: table.id }).from(table).where(where) : db.select({ id: table.id }).from(table))).length;
  return JSON.stringify({
    projects: await n(S.projects, eq(S.projects.workspaceId, ids.workspace)),
    stories: await n(S.stories, eq(S.stories.projectId, ids.project)),
    scenes: await n(S.scenes, eq(S.scenes.storyId, ids.story)),
    shots: await n(S.shots, inArray(S.shots.sceneId, [ids.sceneA, ids.sceneB])),
    clips: await n(S.clips, eq(S.clips.shotId, ids.shot)),
    takes: await n(S.takes, eq(S.takes.shotId, ids.shot)),
    comments: await n(S.comments, eq(S.comments.targetId, ids.shot)),
    nodes: await n(S.canvasObjects, eq(S.canvasObjects.projectId, ids.project)),
  });
}

const node = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'sticky_note', x: 0, y: 0, width: 200, height: 120, rotation: 0, zIndex: 0, locked: false, data: { text: 'Lapp', anything: { the: 'client', likes: [1, 2] } }, ...extra });

// The routes that create: the body the app sends, and the misspelt key (with its place when nested).
const creates: { name: string; method: string; path: () => string; good: () => Record<string, unknown>; bad: () => Record<string, unknown>; field: string }[] = [
  { name: 'new project', method: 'POST', path: () => `/workspaces/${ids.workspace}/projects`, good: () => ({ name: 'Nytt', description: 'd' }), bad: () => ({ name: 'Nytt', descripton: 'd' }), field: 'descripton' },
  { name: 'new story', method: 'POST', path: () => `/projects/${ids.project}/stories`, good: () => ({ name: 'Avsnitt 2' }), bad: () => ({ name: 'Avsnitt 2', desciption: 'd' }), field: 'desciption' },
  { name: 'new scene', method: 'POST', path: () => `/stories/${ids.story}/scenes`, good: () => ({ name: 'C' }), bad: () => ({ name: 'C', sortorder: 4 }), field: 'sortorder' },
  { name: 'new shot', method: 'POST', path: () => `/scenes/${ids.sceneA}/shots`, good: () => ({ name: '2A', description: 'd', dialogue: 'hej', shotType: 'wide' }), bad: () => ({ name: '2A', dialog: 'hej' }), field: 'dialog' },
  { name: 'new clip', method: 'POST', path: () => `/shots/${ids.shot}/clips`, good: () => ({ name: 'Clip 2', duration: 2 }), bad: () => ({ name: 'Clip 2', length: 2 }), field: 'length' },
  { name: 'new take', method: 'POST', path: () => `/shots/${ids.shot}/takes`, good: () => ({ url: '/uploads/strict-take.png', thumbnailUrl: '/uploads/strict-take.png', filename: 'take.png', mimeType: 'image/png', width: 16, height: 9 }), bad: () => ({ url: '/uploads/strict-take.png', fileName: 'take.png' }), field: 'fileName' },
  { name: 'new comment', method: 'POST', path: () => '/comments', good: () => ({ targetType: 'shot', targetId: ids.shot, content: 'hej', workspaceId: ids.workspace }), bad: () => ({ targetType: 'shot', targetId: ids.shot, content: 'hej', pinx: 0.5 }), field: 'pinx' },
  { name: 'canvas nodes (changes)', method: 'PATCH', path: () => `/projects/${ids.project}/canvas`, good: () => ({ upsert: [node(randomUUID())], remove: [] }), bad: () => ({ upsert: [node(randomUUID()), node(randomUUID(), { colour: 'red' })], remove: [] }), field: 'upsert.1.colour' },
  { name: 'canvas nodes (all)', method: 'PUT', path: () => `/projects/${ids.project}/canvas`, good: () => ({ nodes: [node(randomUUID()), node(randomUUID())] }), bad: () => ({ nodes: [node(randomUUID())], node: [] }), field: 'node' },
];

for (const route of creates) {
  test(`${route.name}: a misspelt key is refused by name and nothing is created; the app's own body creates`, { skip }, async () => {
    const before_ = await counts();
    const refused = await call(route.method, route.path(), route.bad());
    assert.deepEqual([refused.status, refused.json?.code, refused.json?.fields], [400, 'unknown_field', [route.field]], JSON.stringify(refused.json));
    assert.equal(await counts(), before_, 'nothing was created');
    const accepted = await call(route.method, route.path(), route.good());
    assert.ok(accepted.status === 200 || accepted.status === 201, `${route.name}: ${accepted.status} ${JSON.stringify(accepted.json)}`);
    assert.notEqual(await counts(), before_, 'the right request creates');
  });
}

// WHERE A DROPPED FIELD MEANT LESS PROTECTION THAN THE CALLER THOUGHT: sharing (above: a
// misspelt `password` made an open link), membership and roles. `role` has a default, so a
// misspelt `role: 'viewer'` used to make the person an EDITOR, with the answer saying success.
async function members() {
  const project = await db.select().from(S.projectMembers).where(eq(S.projectMembers.projectId, ids.project));
  const workspace = await db.select().from(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
  const feedback = await db.select({ id: S.clientFeedback.id }).from(S.clientFeedback).where(eq(S.clientFeedback.projectId, ids.project));
  const role = (rows: { userId: string; role: string }[]) => rows.map((m) => `${m.userId}:${m.role}`).sort();
  return JSON.stringify({ project: role(project), workspace: role(workspace), feedback: feedback.length });
}

test('a new project member: a misspelt role is refused, not made an editor', { skip }, async () => {
  const before_ = await members();
  const refused = await call('POST', `/projects/${ids.project}/members`, { email: `guest-${run}@strict-body.test`, rol: 'viewer' });
  assert.deepEqual([refused.status, refused.json?.code, refused.json?.fields], [400, 'unknown_field', ['rol']], JSON.stringify(refused.json));
  assert.equal(await members(), before_, 'nobody was added');
  const added = await call('POST', `/projects/${ids.project}/members`, { email: `guest-${run}@strict-body.test`, role: 'viewer' });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  assert.ok((await members()).includes(`${ids.guest}:viewer`), 'the role that was asked for');
});

test('a new workspace member and a changed role: a misspelt key is refused and nothing changes', { skip }, async () => {
  const before_ = await members();
  const refused = await call('POST', `/workspaces/${ids.workspace}/members`, { email: `guest2-${run}@strict-body.test`, roll: 'viewer' });
  assert.deepEqual([refused.status, refused.json?.code, refused.json?.fields], [400, 'unknown_field', ['roll']], JSON.stringify(refused.json));
  assert.equal(await members(), before_, 'nobody was added');
  const added = await call('POST', `/workspaces/${ids.workspace}/members`, { email: `guest2-${run}@strict-body.test`, role: 'viewer' });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  const [row] = await db.select().from(S.workspaceMembers).where(eq(S.workspaceMembers.userId, ids.guest2));
  assert.equal(row.role, 'viewer');
  const after_ = await members();
  const role = await call('PATCH', `/workspaces/${ids.workspace}/members/${row.id}/role`, { role: 'admin', rol: 'viewer' });
  assert.deepEqual([role.status, role.json?.code, role.json?.fields], [400, 'unknown_field', ['rol']], JSON.stringify(role.json));
  assert.equal(await members(), after_, 'the role is as it was');
});

test("a client's feedback on a share link (no login): a misspelt key is refused and nothing is stored", { skip }, async () => {
  const before_ = await members();
  const res = await fetch(base + '/api/share/no-such-token/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ authorName: 'Kund', content: 'Bra', pasword: 'x' }) });
  const json = await res.json() as any;
  assert.deepEqual([res.status, json.code, json.fields], [400, 'unknown_field', ['pasword']]);
  assert.equal(await members(), before_);
  // Login is public too: a misspelt key is named before the password is looked at.
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: owner[1], password: 'x', remember: true }) });
  assert.deepEqual([login.status, (await login.json() as any).fields], [400, ['remember']]);
});

test('who may not touch the project is told that, not which fields it has', { skip }, async () => {
  const stranger = await fetch(base + `/api/projects/${ids.project}/stories`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'x', zz: 1 }) });
  assert.equal(stranger.status, 401);
  const elsewhere = await call('POST', `/projects/${randomUUID()}/stories`, { name: 'x', zz: 1 });
  assert.ok([403, 404].includes(elsewhere.status), `a project that is not the caller's: ${elsewhere.status}`);
});

test('a custom model: a misspelt key is refused before the address is looked at or anything is stored', { skip }, async () => {
  const before_ = await state();
  const refused = await call('POST', `/workspaces/${ids.workspace}/custom-models`, { name: 'M', modelId: 'm', baseUrl: 'https://models.example.org/v1', apiKey: 'not-a-real-key', modelID: 'x' });
  assert.deepEqual([refused.status, refused.json?.code, refused.json?.fields], [400, 'unknown_field', ['modelID']]);
  assert.equal(await state(), before_);
});

test('a nested unknown key is named with its place', { skip }, async () => {
  const refused = await call('PATCH', `/shots/${ids.shot}`, { duration: 3, restoreTracks: { clipTrack: {} } });
  assert.deepEqual([refused.status, refused.json?.fields], [400, ['restoreTracks.clipTrack']]);
});
