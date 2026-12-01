/**
 * A project goes to the trash and comes back (services/project-trash.ts), through the real
 * routers, auth and policy on a real database:
 *
 *  - who: the project's owner, and an admin of its workspace (who need not be a member of the
 *    project); an editor and a viewer of the project are refused (403), a stranger gets 404;
 *  - what the confirmation is told goes with it (`delete-preview`): stories, scenes, shots,
 *    assets, share links, counted without what is already in a trash of its own;
 *  - in the trash: the project is in no project list, every route that names it or anything
 *    in it answers 404 (also for its owner), its assets are in no asset list or search;
 *    nothing in the project is changed, EXCEPT that its share links are revoked: each answers
 *    exactly as an unknown link, and the confirmation was told how many;
 *  - the workspace's statistics, generation list, prompt history, activity and each user's
 *    notifications leave out what belongs to it, and the audit-trail export does not;
 *  - the workspace's trash lists it for the owner and the admin, with the counts; an editor
 *    sees nothing there;
 *  - restore: everything is as it was and shown again, but the share links stay revoked: the old
 *    link answers as unknown for good, and a new one can be made;
 *  - the listing command (`purge:projects`) only lists, also with `--apply`.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No network, no provider.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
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
process.chdir(tempDir('project-trash-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { projectRole, projectIdOf } = await import('../src/services/access.js');
const { purgeProjectsLines, allTrashedProjects } = await import('../src/services/project-trash.js');
const { default: shareRoutes } = await import('../src/routes/share.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');
const { default: searchRoutes } = await import('../src/routes/search.js');
const { default: analyticsRoutes } = await import('../src/routes/analytics.js');
const { default: generationRoutes } = await import('../src/routes/generation/history.js');
const { default: promptRoutes } = await import('../src/routes/prompt-history.js');
const { default: notificationRoutes } = await import('../src/routes/notifications.js');

const run = randomUUID().slice(0, 8);
const people = ['owner', 'admin', 'editor', 'viewer', 'outsider'] as const;
type Who = typeof people[number];
const ids = {
  ...Object.fromEntries(people.map((who) => [who, randomUUID()])) as Record<Who, string>,
  workspace: randomUUID(), project: randomUUID(), other: randomUUID(),
  story: randomUUID(), trashedStory: randomUUID(), sceneA: randomUUID(), sceneB: randomUUID(), trashedScene: randomUUID(),
  shot1: randomUUID(), shot2: randomUUID(), trashedShot: randomUUID(),
  asset: randomUUID(), trashedAsset: randomUUID(), otherAsset: randomUUID(), freeAsset: randomUUID(),
  gen: randomUUID(), otherGen: randomUUID(), freeGen: randomUUID(),
};
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@project-trash.test` });
let base = '';
let server: http.Server | undefined;
let shareToken = '';

async function call(method: string, path_: string, who: Who | null, body?: unknown) {
  const res = await fetch(base + '/api' + path_, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${token(who)}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
const listed = async (who: Who) => ((await call('GET', `/workspaces/${ids.workspace}/projects`, who)).json.data as any[]).map((p) => p.id).sort();
const assetIds = async (path_: string) => {
  const answer = await call('GET', path_, 'owner');
  assert.equal(answer.status, 200, `${path_}: ${answer.status} ${JSON.stringify(answer.json)}`);
  return (answer.json.data as any[]).map((a) => a.id).sort();
};
/** Every row of the project, to see that the trash changes nothing in it. */
async function snapshot() {
  const stories = await db.select().from(S.stories).where(eq(S.stories.projectId, ids.project));
  const scenes = await db.select().from(S.scenes).where(inArray(S.scenes.storyId, [ids.story, ids.trashedStory]));
  const shots = await db.select().from(S.shots).where(inArray(S.shots.sceneId, [ids.sceneA, ids.sceneB, ids.trashedScene]));
  const assets = await db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  const links = await db.select().from(S.shareLinks).where(eq(S.shareLinks.projectId, ids.project));
  const members = await db.select().from(S.projectMembers).where(eq(S.projectMembers.projectId, ids.project));
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  return JSON.stringify({ stories: stories.sort(byId), scenes: scenes.sort(byId), shots: shots.sort(byId), assets: assets.sort(byId), links, members: members.sort(byId) });
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values(people.map((who) => ({ id: ids[who], email: `${who}-${run}@project-trash.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Trash', slug: `ptrash-${run}`, ownerId: ids.admin });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.admin, role: 'admin' }, { workspaceId: ids.workspace, userId: ids.owner, role: 'editor' },
    { workspaceId: ids.workspace, userId: ids.editor, role: 'editor' }, { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: 'Filmen', createdById: ids.owner },
    { id: ids.other, workspaceId: ids.workspace, name: 'En annan', createdById: ids.owner },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' }, { projectId: ids.project, userId: ids.editor, role: 'editor' },
    { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
    { projectId: ids.other, userId: ids.owner, role: 'owner' }, { projectId: ids.other, userId: ids.editor, role: 'editor' },
  ]);
  const gone = new Date('2026-11-01T10:00:00Z');
  await db.insert(S.stories).values([
    { id: ids.story, projectId: ids.project, name: 'Story' },
    { id: ids.trashedStory, projectId: ids.project, name: 'Redan borta', deletedAt: gone },
  ]);
  await db.insert(S.scenes).values([
    { id: ids.sceneA, storyId: ids.story, name: 'A', sortOrder: 0 }, { id: ids.sceneB, storyId: ids.story, name: 'B', sortOrder: 1 },
    { id: ids.trashedScene, storyId: ids.story, name: 'Borta', sortOrder: 2, deletedAt: gone },
  ]);
  await db.insert(S.shots).values([
    { id: ids.shot1, sceneId: ids.sceneA, name: '1A' }, { id: ids.shot2, sceneId: ids.sceneB, name: '2A' },
    { id: ids.trashedShot, sceneId: ids.sceneA, name: 'Borta', deletedAt: gone },
  ]);
  const asset = (id: string, projectId: string | null, filename: string, extra: Record<string, unknown> = {}) => ({
    id, workspaceId: ids.workspace, projectId, type: 'image' as const, filename, mimeType: 'image/png', fileSize: 10, url: `/uploads/user/${id}.png`, createdById: ids.owner, ...extra,
  });
  await db.insert(S.assets).values([
    asset(ids.asset, ids.project, 'filmens-bild.png'), asset(ids.trashedAsset, ids.project, 'filmens-borta.png', { deletedAt: gone }),
    asset(ids.otherAsset, ids.other, 'annans-bild.png'), asset(ids.freeAsset, null, 'fri-bild.png'),
  ] as any);
  const app = express();
  app.use(express.json());
  app.use('/api', strictBodies({ publicOnly: true }));
  app.use('/api', shareRoutes);
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  for (const router of [projectRoutes, assetRoutes, searchRoutes, analyticsRoutes, generationRoutes, promptRoutes, notificationRoutes]) app.use('/api', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const made = await call('POST', '/share', 'owner', { projectId: ids.project, password: 'hemligt' });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  shareToken = made.json.data.token;
  // One link that has run out: not counted among those that stop working.
  await db.insert(S.shareLinks).values({ token: randomUUID(), projectId: ids.project, createdById: ids.owner, expiresAt: gone });
  // What the workspace's lists show: one of each for the project, for another project, and for no project.
  const gen = (id: string, projectId: string | null, cost: number) => ({ id, workspaceId: ids.workspace, userId: ids.owner, provider: 'fal', model: 'm', prompt: `gen ${id}`, cost, status: 'completed', projectId });
  await db.insert(S.generationLog).values([gen(ids.gen, ids.project, 1), gen(ids.otherGen, ids.other, 2), gen(ids.freeGen, null, 4)]);
  const prompt = (projectId: string | null, text: string) => ({ workspaceId: ids.workspace, projectId, userId: ids.owner, prompt: text, model: 'm', provider: 'fal' });
  await db.insert(S.promptHistory).values([prompt(ids.project, 'filmens prompt'), prompt(ids.other, 'annans prompt'), prompt(null, 'fri prompt')]);
  const activity = (action: string, targetType: string | null, targetId: string | null) => ({ workspaceId: ids.workspace, userId: ids.owner, action, targetType, targetId });
  await db.insert(S.activityLog).values([
    activity('a-project', 'project', ids.project), activity('a-asset', 'asset', ids.asset), activity('a-shot', 'shot', ids.shot1),
    activity('a-scene', 'scene', ids.sceneA), activity('a-story', 'story', ids.story),
    activity('b-project', 'project', ids.other), activity('b-asset', 'asset', ids.otherAsset), activity('b-free', 'asset', ids.freeAsset), activity('b-none', null, null),
  ]);
  const note = (title: string, extra: Record<string, unknown>) => ({ userId: ids.owner, workspaceId: ids.workspace, type: 'system', title, message: '', ...extra });
  await db.insert(S.notifications).values([
    note('n-generation', { metadata: { generationId: ids.gen } }), note('n-shot', { metadata: { commentId: randomUUID(), targetType: 'shot', targetId: ids.shot1 } }),
    note('n-scene', { metadata: { targetType: 'scene', targetId: ids.sceneA } }), note('n-asset', { metadata: { targetType: 'asset', targetId: ids.asset } }),
    note('n-project', { metadata: { projectId: ids.project } }), note('n-link', { link: `/projects/${ids.project}/canvas` }),
    note('m-other-generation', { metadata: { generationId: ids.otherGen } }), note('m-other-link', { link: `/projects/${ids.other}` }),
    note('m-free-asset', { metadata: { targetType: 'asset', targetId: ids.freeAsset } }), note('m-nothing', {}),
    note('m-junk', { link: 'not a link', metadata: { projectId: 42, targetType: 'shot', targetId: 'x' } }),
  ] as any);
});

/** What the workspace's lists show the owner, in one object to compare before, in the trash, and after. */
async function shown() {
  const data = async (route: string) => {
    const answer = await call('GET', route, 'owner');
    assert.equal(answer.status, 200, `${route}: ${answer.status} ${JSON.stringify(answer.json)}`);
    return answer.json;
  };
  const ws = `/workspaces/${ids.workspace}`;
  const overview = (await data(`${ws}/analytics/overview`)).data;
  const models = (await data(`${ws}/analytics/models`)).data;
  const users = (await data(`${ws}/analytics/users`)).data;
  const activity = await data(`${ws}/activity?limit=100`);
  const generations = (await data(`${ws}/generations`)).data;
  const prompts = await data(`${ws}/prompt-history`);
  const notes = await data(`${ws}/notifications?limit=100`);
  return {
    overview: [overview.totalAssets, overview.totalGenerations, overview.totalCost, overview.generationsThisWeek],
    models: models.map((m: any) => [m.count, m.totalCost]), users: users.map((u: any) => [u.count, u.totalCost]),
    activity: activity.data.map((a: any) => a.action).filter((a: string) => /^[ab]-/.test(a)).sort(), activityTotal: activity.pagination?.total ?? activity.total,
    generations: generations.map((g: any) => g.id).sort(), prompts: prompts.data.map((e: any) => e.prompt).sort(), promptTotal: prompts.pagination.total,
    notifications: notes.data.map((n: any) => n.title).sort(), notificationTotal: notes.pagination.total, unread: notes.unreadCount,
  };
}
let shownBefore: Awaited<ReturnType<typeof shown>>;

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
  await db.delete(S.shareLinks).where(inArray(S.shareLinks.projectId, [ids.project, ids.other]));
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, people.map((who) => ids[who])));
  await db.delete(S.users).where(inArray(S.users.id, people.map((who) => ids[who])));
  await (db as any).$client.end();
});

const expected = { stories: 1, scenes: 2, shots: 2, assets: 1, shareLinks: 1, members: 3 };
/** Once it is in the trash its links are gone, and they stay gone after a restore. */
const inTrash = { ...expected, shareLinks: 0 };

test('the confirmation is told what goes with the project; only the owner and the workspace admin may ask', { skip }, async () => {
  for (const who of ['owner', 'admin'] as const) {
    const preview = await call('GET', `/projects/${ids.project}/delete-preview`, who);
    assert.equal(preview.status, 200, `${who}: ${JSON.stringify(preview.json)}`);
    // `revokesShareLinks`: the links that stop working for good. `trash`: nothing empties it by itself.
    assert.deepEqual(preview.json.data, {
      id: ids.project, name: 'Filmen', contents: expected, revokesShareLinks: 1,
      trash: { automaticEmptying: false, emptiedBy: 'server_operator' },
    });
  }
  assert.equal((await call('GET', `/projects/${ids.project}/delete-preview`, 'editor')).status, 403);
  assert.equal((await call('GET', `/projects/${ids.project}/delete-preview`, 'viewer')).status, 403);
  assert.equal((await call('GET', `/projects/${ids.project}/delete-preview`, 'outsider')).status, 404);
  assert.equal((await call('GET', `/projects/${ids.project}/delete-preview`, null)).status, 401);
});

test('an editor, a viewer and a stranger cannot put the project in the trash', { skip }, async () => {
  const before_ = await snapshot();
  const editor = await call('DELETE', `/projects/${ids.project}`, 'editor');
  assert.equal(editor.status, 403, JSON.stringify(editor.json));
  assert.match(editor.json.error, /owner/i);
  assert.equal((await call('DELETE', `/projects/${ids.project}`, 'viewer')).status, 403);
  assert.equal((await call('DELETE', `/projects/${ids.project}`, 'outsider')).status, 404);
  assert.equal((await call('DELETE', `/projects/${ids.project}`, null)).status, 401);
  assert.equal((await call('DELETE', `/projects/${randomUUID()}`, 'owner')).status, 404);
  assert.equal(await snapshot(), before_);
  assert.deepEqual(await listed('owner'), [ids.other, ids.project].sort());
  // A body is refused like on every route.
  const withBody = await call('POST', `/projects/${ids.project}/restore`, 'owner', { force: true });
  assert.equal(withBody.status, 400);
  assert.equal(withBody.json.code, 'unknown_field');
});

test('in the trash: gone from lists, search and every route; its share links are revoked, nothing else inside is changed', { skip }, async () => {
  const before_ = await snapshot();
  shownBefore = await shown();
  assert.equal(shownBefore.generations.length, 3);
  assert.equal(shownBefore.notifications.length, 11);
  assert.deepEqual(await assetIds(`/workspaces/${ids.workspace}/assets`), [ids.asset, ids.freeAsset, ids.otherAsset].sort());
  // The password goes in the body (never in the address: lib/share-password.ts).
  assert.equal((await call('POST', `/share/${shareToken}/open`, null, { password: 'hemligt' })).status, 200);

  const deleted = await call('DELETE', `/projects/${ids.project}`, 'owner');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  assert.equal(deleted.json.data.id, ids.project);
  // The one link that worked was revoked (the one that had run out went with it, uncounted).
  assert.equal(deleted.json.data.revokedShareLinks, 1);
  assert.deepEqual(deleted.json.data.contents, inTrash);
  assert.equal(deleted.json.data.deletedByName, 'owner');
  assert.ok(deleted.json.data.deletedAt);

  // Nothing in the project was touched but the project's own mark, and its share links: gone.
  assert.deepEqual(JSON.parse(await snapshot()), { ...JSON.parse(before_), links: [] });
  const [row] = await db.select().from(S.projects).where(eq(S.projects.id, ids.project));
  assert.ok(row.deletedAt && row.deletedById === ids.owner);

  for (const who of ['owner', 'editor', 'viewer'] as const) assert.ok(!(await listed(who)).includes(ids.project), `${who} still has it in the list`);
  assert.deepEqual(await listed('owner'), [ids.other]);
  // Every route that names it, or something in it: 404, for its owner too.
  for (const [method, path_, body] of [
    ['GET', `/projects/${ids.project}`], ['PATCH', `/projects/${ids.project}`, { name: 'Nytt' }], ['GET', `/projects/${ids.project}/members`],
    ['GET', `/projects/${ids.project}/trash`], ['POST', `/projects/${ids.project}/stories`, { name: 'Ny' }], ['GET', `/scenes/${ids.sceneA}`],
    ['POST', `/scenes/${ids.sceneA}/shots`, { name: 'Ny' }], ['PATCH', `/shots/${ids.shot1}`, { name: 'Ny' }], ['DELETE', `/shots/${ids.shot1}`],
    ['POST', `/stories/${ids.trashedStory}/restore`], ['GET', `/projects/${ids.project}/share-links`], ['GET', `/projects/${ids.project}/delete-preview`],
  ] as [string, string, unknown?][]) {
    const answer = await call(method, path_, 'owner', body);
    assert.equal(answer.status, 404, `${method} ${path_}: ${answer.status} ${JSON.stringify(answer.json)}`);
  }
  assert.equal(await projectRole(ids.project, ids.owner), null, 'a live connection is dropped at its next role check');
  assert.equal(await projectIdOf('shot', ids.shot1), null);
  assert.equal(await projectIdOf('project', ids.other), ids.other);
  assert.equal((await call('POST', '/share', 'owner', { projectId: ids.project })).status, 404, 'a new link for a project in the trash');
  assert.equal((await call('DELETE', `/projects/${ids.project}`, 'owner')).status, 404, 'already in the trash');

  // Its assets are hidden with it; the others are not.
  assert.deepEqual(await assetIds(`/workspaces/${ids.workspace}/assets`), [ids.freeAsset, ids.otherAsset].sort());
  assert.deepEqual(await assetIds(`/workspaces/${ids.workspace}/search?q=bild`), [ids.freeAsset, ids.otherAsset].sort());
  assert.equal((await call('GET', `/workspaces/${ids.workspace}/assets?projectId=${ids.project}`, 'owner')).status, 404, 'asking for the assets of the project in the trash');

  // The share link: exactly as a link that never existed, with and without the password.
  const never = randomUUID();
  for (const suffix of ['', '?password=hemligt']) {
    const gone = await call('GET', `/share/${shareToken}${suffix}`, null);
    const neverWas = await call('GET', `/share/${never}${suffix}`, null);
    assert.equal(gone.status, 404);
    assert.deepEqual(gone.json, neverWas.json);
  }
  const goneOpened = await call('POST', `/share/${shareToken}/open`, null, { password: 'hemligt' });
  assert.equal(goneOpened.status, 404);
  assert.deepEqual(goneOpened.json, (await call('POST', `/share/${never}/open`, null, { password: 'hemligt' })).json);
  const feedback = await call('POST', `/share/${shareToken}/feedback`, null, { authorName: 'Kund', content: 'Hej', password: 'hemligt' });
  assert.equal(feedback.status, 404);
  assert.deepEqual(feedback.json, (await call('POST', `/share/${never}/feedback`, null, { authorName: 'Kund', content: 'Hej' })).json);
  assert.equal((await call('GET', `/share/${shareToken}/feedback`, null)).status, 404);
  // The links are revoked: no row is kept for a restore to bring back.
  assert.equal((await db.select().from(S.shareLinks).where(eq(S.shareLinks.projectId, ids.project))).length, 0);
  assert.equal((await db.select().from(S.shareLinks).where(eq(S.shareLinks.projectId, ids.other))).length, 0, 'the other project had none');
});

test('in the trash: the statistics, the generation list, prompt history, activity and notifications leave it out; the audit export does not', { skip }, async () => {
  const now = await shown();
  // One asset, one generation ($1 of 7) and one prompt fewer; the other project's and the free ones stay.
  assert.deepEqual(now.overview, [shownBefore.overview[0] - 1, 2, 6, 2]);
  assert.deepEqual(shownBefore.overview.slice(1), [3, 7, 3]);
  assert.deepEqual([now.models, now.users], [[[2, 6]], [[2, 6]]]);
  assert.deepEqual(now.generations, [ids.freeGen, ids.otherGen].sort());
  assert.deepEqual([now.prompts, now.promptTotal], [['annans prompt', 'fri prompt'], 2]);
  assert.deepEqual(now.activity, ['b-asset', 'b-free', 'b-none', 'b-project']);
  assert.equal(shownBefore.activityTotal - now.activityTotal, 5);
  // A notification that names the project, or a generation, a shot, a scene or an asset of it.
  assert.deepEqual(now.notifications, ['m-free-asset', 'm-junk', 'm-nothing', 'm-other-generation', 'm-other-link']);
  assert.deepEqual([now.notificationTotal, now.unread], [5, 5]);
  assert.deepEqual([shownBefore.notificationTotal, shownBefore.unread], [11, 11]);
  // One of its generations by id: as unknown.
  assert.equal((await call('GET', `/generations/${ids.gen}`, 'owner')).status, 404);
  assert.equal((await call('GET', `/generations/${ids.gen}/provenance`, 'owner')).status, 404);
  assert.equal((await call('GET', `/generations/${ids.otherGen}`, 'owner')).status, 200);
  // The audit trail is the record of what was sent and paid for: whole.
  const audit = await call('GET', `/workspaces/${ids.workspace}/generations/export/json`, 'owner');
  assert.deepEqual(audit.json.data.map((g: any) => g.id).sort(), [ids.gen, ids.otherGen, ids.freeGen].sort());
});

test('the workspace trash lists it for the owner and the admin; the listing command only lists', { skip }, async () => {
  for (const who of ['owner', 'admin'] as const) {
    const trash = await call('GET', `/workspaces/${ids.workspace}/trash/projects`, who);
    assert.equal(trash.status, 200, JSON.stringify(trash.json));
    assert.deepEqual(trash.json.data.map((p: any) => [p.id, p.name, p.deletedByName, p.contents]), [[ids.project, 'Filmen', 'owner', inTrash]]);
  }
  assert.deepEqual((await call('GET', `/workspaces/${ids.workspace}/trash/projects`, 'editor')).json.data, []);
  assert.deepEqual((await call('GET', `/workspaces/${ids.workspace}/trash/projects`, 'viewer')).json.data, []);
  assert.equal((await call('GET', `/workspaces/${ids.workspace}/trash/projects`, 'outsider')).status, 404, 'no role in the workspace: the 404 of one that does not exist');

  const all = (await allTrashedProjects()).filter((p) => p.id === ids.project);
  assert.equal(all.length, 1);
  const now = new Date();
  const lines = purgeProjectsLines(all, { olderThanMs: 0, now, apply: false });
  assert.match(lines[0], new RegExp(`${ids.project}  "Filmen"  1 stories, 2 scenes, 2 shots, 1 assets, 0 share links  \\(by owner\\)`));
  assert.equal(lines.at(-1), '1 project in the trash (1 in all). Nothing was changed.');
  assert.deepEqual(purgeProjectsLines(all, { olderThanMs: 86_400_000, now, apply: false }), ['0 projects in the trash for that long (1 in all). Nothing was changed.']);
  const applied = purgeProjectsLines(all, { olderThanMs: 0, now, apply: true });
  assert.match(applied.at(-1)!, /not built\. Nothing was removed/);
  assert.equal((await db.select().from(S.projects).where(eq(S.projects.id, ids.project))).length, 1);
});

test('restore: refused for an editor and a viewer; by the admin everything is as it was and shown again, and the share link stays revoked', { skip }, async () => {
  const before_ = await snapshot();
  assert.equal((await call('POST', `/projects/${ids.project}/restore`, 'editor')).status, 403);
  assert.equal((await call('POST', `/projects/${ids.project}/restore`, 'viewer')).status, 403);
  assert.equal((await call('POST', `/projects/${ids.project}/restore`, 'outsider')).status, 404);
  assert.equal((await call('GET', `/projects/${ids.project}`, 'owner')).status, 404, 'a refused restore restored it');

  const restored = await call('POST', `/projects/${ids.project}/restore`, 'admin');
  assert.equal(restored.status, 200, JSON.stringify(restored.json));
  assert.deepEqual(restored.json.data, { id: ids.project, name: 'Filmen', contents: inTrash });

  assert.equal(await snapshot(), before_);
  const [row] = await db.select().from(S.projects).where(eq(S.projects.id, ids.project));
  assert.equal(row.deletedAt, null);
  assert.equal(row.deletedById, null);
  assert.deepEqual(await listed('owner'), [ids.other, ids.project].sort());
  assert.ok((await listed('viewer')).includes(ids.project));
  const project = await call('GET', `/projects/${ids.project}`, 'owner');
  assert.equal(project.status, 200);
  assert.deepEqual(project.json.data.stories.map((s: any) => s.id), [ids.story], 'what was in the story trash is still there');
  assert.equal(await projectRole(ids.project, ids.editor), 'editor');
  assert.deepEqual(await assetIds(`/workspaces/${ids.workspace}/assets`), [ids.asset, ids.freeAsset, ids.otherAsset].sort());
  assert.deepEqual((await call('GET', `/workspaces/${ids.workspace}/trash/projects`, 'admin')).json.data, []);
  // The statistics, the lists and the notifications show it again, exactly as before.
  assert.deepEqual(await shown(), shownBefore);
  assert.equal((await call('GET', `/generations/${ids.gen}`, 'owner')).status, 200);
  // The old link does NOT work again: it answers as a link that never was, with and without its password.
  const never = randomUUID();
  for (const suffix of ['', '?password=hemligt']) {
    const old = await call('GET', `/share/${shareToken}${suffix}`, null);
    assert.equal(old.status, 404, 'the revoked link came back with the restore');
    assert.deepEqual(old.json, (await call('GET', `/share/${never}${suffix}`, null)).json);
  }
  assert.equal((await call('POST', `/share/${shareToken}/open`, null, { password: 'hemligt' })).status, 404);
  assert.deepEqual((await call('GET', `/projects/${ids.project}/share-links`, 'owner')).json.data, []);
  // A new link is made after, and works; the preview counts it.
  const made = await call('POST', '/share', 'owner', { projectId: ids.project });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.notEqual(made.json.data.token, shareToken);
  assert.equal((await call('GET', `/share/${made.json.data.token}`, null)).status, 200);
  assert.equal((await call('GET', `/projects/${ids.project}/delete-preview`, 'owner')).json.data.revokesShareLinks, 1);
  // Not in the trash: nothing to restore.
  assert.equal((await call('POST', `/projects/${ids.project}/restore`, 'owner')).status, 409);
});

test('the workspace admin, who is no member of the project, may put it in the trash too', { skip }, async () => {
  const deleted = await call('DELETE', `/projects/${ids.project}`, 'admin');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  assert.equal(deleted.json.data.deletedByName, 'admin');
  assert.equal(deleted.json.data.revokedShareLinks, 1, 'the link made after the first restore');
  assert.equal((await call('POST', `/projects/${ids.project}/restore`, 'owner')).status, 200);
});
