/**
 * The asset trash against a real database: DELETE /api/assets/:id is refused (409
 * `asset_in_use`) for every kind of use, trashes and restores, hides a trashed asset from the
 * lists, search, lookup and versions; and `purgeAssets` (npm run purge:assets) honours the age
 * and --dry-run, never deletes a file another row refers to, skips an asset that is in use
 * again, and logs every deleted file.
 *
 * Needs a SEPARATE test database (never `videoproducer`), with the schema pushed:
 *   createdb flimmer_trash_test
 *   DATABASE_URL=postgresql://…/flimmer_trash_test npx --no drizzle-kit push --force
 *   TEST_DATABASE_URL=postgresql://…/flimmer_trash_test npm test
 * Without TEST_DATABASE_URL these tests are skipped. Every run seeds its own rows and removes
 * them; files are only ever written and deleted in a temporary folder. No AI provider.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { removeDir, tempDir } from './helpers/tmp.js';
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
  PORT: '3999',
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
// Routers create upload folders in the working directory, and the purge deletes files in
// `<cwd>/uploads`: a temporary folder, never the checkout.
const WORK = tempDir('trash-test');
process.chdir(WORK);
const UPLOADS = path.join(WORK, 'uploads');

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: assetRoutes, assetsWithUrl, sameMediaUrl } = await import('../src/routes/assets.js');
const { default: versionRoutes } = await import('../src/routes/asset-versions.js');
const { default: searchRoutes } = await import('../src/routes/search.js');
const { purgeAssets, parseAge, localFile } = await import('../src/services/asset-purge.js');
const { mediaKey } = await import('../src/services/asset-usage.js');

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = {
  owner: randomUUID(), viewer: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(),
  scene: randomUUID(), shot: randomUUID(), character: randomUUID(), location: randomUUID(),
};
type Who = 'owner' | 'viewer';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@trash.test` });
const u = (name: string) => `/uploads/user/${run}-${name}.png`;
const created = { assets: [] as string[], canvas: [] as string[] };

let base = '';
let server: http.Server | undefined;

async function call(who: Who, method: string, p: string, body?: unknown) {
  const res = await fetch(base + '/api' + p, {
    method, headers: { Authorization: `Bearer ${token(who)}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

async function newAsset(name: string, extra: Partial<typeof S.assets.$inferInsert> = {}) {
  const id = randomUUID();
  await db.insert(S.assets).values({ id, workspaceId: ids.workspace, projectId: ids.project, type: 'image', url: u(name),
    filename: `${run}-${name}.png`, mimeType: 'image/png', fileSize: 1, width: 10, height: 10,
    metadata: { source: 'upload', prompt: `trashtest-${run}` }, createdById: ids.owner, ...extra });
  created.assets.push(id);
  return id;
}

async function canvasNode(data: Record<string, unknown>) {
  const id = `trash-${run}-${created.canvas.length}`;
  await db.insert(S.canvasObjects).values({ id, projectId: ids.project, type: 'image', data });
  created.canvas.push(id);
  return id;
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'viewer'] as const).map((who) => ({
    id: ids[who], email: `${who}-${run}@trash.test`, passwordHash: 'x', name: who,
  })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Trash test', slug: `trash-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Trash project', createdById: ids.owner });
  // The viewer is a viewer of the project too: an asset of a project they are not in is 404 for
  // them, and this file is about what a viewer's ROLE may do.
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.viewer, role: 'viewer' });
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Story' });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Scene' });
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.scene, name: '1A' });
  await db.insert(S.characters).values({ id: ids.character, projectId: ids.project, name: 'Anna' });
  await db.insert(S.locations).values({ id: ids.location, projectId: ids.project, name: 'Pier' });

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', assetRoutes);
  app.use('/api', versionRoutes);
  app.use('/api', searchRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    const assetIds = created.assets;
    const p = ids.project;
    await db.delete(S.canvasObjects).where(eq(S.canvasObjects.projectId, p));
    await db.delete(S.takes).where(eq(S.takes.shotId, ids.shot));
    await db.delete(S.referencePins).where(eq(S.referencePins.projectId, p));
    await db.delete(S.entityStates).where(inArray(S.entityStates.entityId, [ids.character, ids.location]));
    await db.delete(S.sceneCharacters).where(eq(S.sceneCharacters.sceneId, ids.scene));
    await db.delete(S.scoutReports).where(eq(S.scoutReports.projectId, p));
    await db.delete(S.moodBoards).where(eq(S.moodBoards.projectId, p));
    await db.delete(S.radioPlays).where(eq(S.radioPlays.projectId, p));
    await db.delete(S.animatics).where(eq(S.animatics.projectId, p));
    if (assetIds.length > 0) {
      await db.delete(S.assetVersions).where(inArray(S.assetVersions.assetId, assetIds));
      await db.delete(S.assets).where(inArray(S.assets.id, assetIds));
    }
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace)); // cascades the project and its tree
    await db.delete(S.activityLog).where(inArray(S.activityLog.userId, [ids.owner, ids.viewer]));
    await db.delete(S.users).where(inArray(S.users.id, [ids.owner, ids.viewer]));
    await (db as any).$client.end();
  }
  removeDir(WORK);
});

// MARK: - Refused while in use

/** Each kind of use: make it for a new asset, and take it away again. */
const uses: { kind: string; make: (assetId: string, name: string) => Promise<() => Promise<void>> }[] = [
  { kind: 'canvasNode', make: async (a) => { // data.assetId
    const n = await canvasNode({ assetId: a, url: 'https://example.com/other.png' });
    return async () => { await db.delete(S.canvasObjects).where(eq(S.canvasObjects.id, n)); };
  } },
  { kind: 'canvasNode', make: async (_a, name) => { // the URL, stored with the server's origin
    const n = await canvasNode({ url: `http://localhost:3001${u(name)}` });
    return async () => { await db.delete(S.canvasObjects).where(eq(S.canvasObjects.id, n)); };
  } },
  { kind: 'canvasNode', make: async (a, name) => { // the thumbnail of one of its versions
    await db.insert(S.assetVersions).values({ assetId: a, version: 1, url: u(`${name}-v1`), thumbnailUrl: u(`${name}-v1t`), width: 1, height: 1 });
    const n = await canvasNode({ url: 'https://example.com/x.png', thumbnailUrl: u(`${name}-v1t`).slice(1) });
    return async () => { await db.delete(S.canvasObjects).where(eq(S.canvasObjects.id, n)); };
  } },
  { kind: 'take', make: async (a) => {
    const [t] = await db.insert(S.takes).values({ shotId: ids.shot, assetId: a, version: 1 }).returning();
    return async () => { await db.delete(S.takes).where(eq(S.takes.id, t.id)); };
  } },
  { kind: 'shotReference', make: async (_a, name) => {
    const [r] = await db.insert(S.referencePins).values({ shotId: ids.shot, sceneId: ids.scene, projectId: ids.project, type: 'image',
      url: u(name), title: 'ref', position: { column: 0, order: 0 } }).returning();
    return async () => { await db.delete(S.referencePins).where(eq(S.referencePins.id, r.id)); };
  } },
  { kind: 'projectImage', make: async (_a, name) => {
    await db.update(S.projects).set({ thumbnailUrl: u(name) }).where(eq(S.projects.id, ids.project));
    return async () => { await db.update(S.projects).set({ thumbnailUrl: null }).where(eq(S.projects.id, ids.project)); };
  } },
  { kind: 'shot', make: async (_a, name) => {
    await db.update(S.shots).set({ thumbnailUrl: u(name) }).where(eq(S.shots.id, ids.shot));
    return async () => { await db.update(S.shots).set({ thumbnailUrl: null }).where(eq(S.shots.id, ids.shot)); };
  } },
  { kind: 'character', make: async (a) => {
    await db.update(S.characters).set({ referenceAssetIds: [a] }).where(eq(S.characters.id, ids.character));
    return async () => { await db.update(S.characters).set({ referenceAssetIds: [] }).where(eq(S.characters.id, ids.character)); };
  } },
  { kind: 'location', make: async (a) => {
    await db.update(S.locations).set({ referenceAssetIds: [randomUUID(), a] }).where(eq(S.locations.id, ids.location));
    return async () => { await db.update(S.locations).set({ referenceAssetIds: [] }).where(eq(S.locations.id, ids.location)); };
  } },
  { kind: 'prop', make: async (a) => {
    const [p] = await db.insert(S.props).values({ projectId: ids.project, name: 'Lamp', referenceAssetIds: [a] }).returning();
    return async () => { await db.delete(S.props).where(eq(S.props.id, p.id)); };
  } },
  { kind: 'entityState', make: async (a) => {
    const [s] = await db.insert(S.entityStates).values({ entityType: 'character', entityId: ids.character, label: 'Wet', referenceAssetIds: [a] }).returning();
    return async () => { await db.delete(S.entityStates).where(eq(S.entityStates.id, s.id)); };
  } },
  { kind: 'moodBoard', make: async (a) => {
    const [m] = await db.insert(S.moodBoards).values({ projectId: ids.project, name: 'Mood', imageAssetIds: [a], createdById: ids.owner }).returning();
    return async () => { await db.delete(S.moodBoards).where(eq(S.moodBoards.id, m.id)); };
  } },
  { kind: 'sceneCostume', make: async (a) => {
    const [c] = await db.insert(S.sceneCharacters).values({ sceneId: ids.scene, characterId: ids.character, costumeAssetIds: [a] }).returning();
    return async () => { await db.delete(S.sceneCharacters).where(eq(S.sceneCharacters.id, c.id)); };
  } },
  { kind: 'scoutReport', make: async (a) => {
    const [r] = await db.insert(S.scoutReports).values({ locationId: ids.location, projectId: ids.project, photoAssetIds: [a] }).returning();
    return async () => { await db.delete(S.scoutReports).where(eq(S.scoutReports.id, r.id)); };
  } },
  { kind: 'radioPlay', make: async (a) => {
    const [r] = await db.insert(S.radioPlays).values({ projectId: ids.project, name: 'Radio', audioAssetId: a }).returning();
    return async () => { await db.delete(S.radioPlays).where(eq(S.radioPlays.id, r.id)); };
  } },
  { kind: 'animatic', make: async (a) => {
    const [r] = await db.insert(S.animatics).values({ projectId: ids.project, name: 'Animatic', videoAssetId: a }).returning();
    return async () => { await db.delete(S.animatics).where(eq(S.animatics.id, r.id)); };
  } },
  { kind: 'assetVersion', make: async (_a, name) => { // a save, recorded as a version of the original
    const original = await newAsset(`${name}-original`);
    const [v] = await db.insert(S.assetVersions).values({ assetId: original, version: 2, url: u(name), width: 1, height: 1,
      metadata: { editedIn: 'glimmer' } }).returning();
    return async () => { await db.delete(S.assetVersions).where(eq(S.assetVersions.id, v.id)); };
  } },
];

test('DELETE is refused with 409 asset_in_use for every kind of use, and allowed once the use is gone', { skip }, async () => {
  for (const [i, use] of uses.entries()) {
    const name = `use-${i}-${use.kind}`;
    const id = await newAsset(name);
    const remove = await use.make(id, name);
    const refused = await call('owner', 'DELETE', `/assets/${id}`);
    assert.equal(refused.status, 409, `${name}: ${JSON.stringify(refused.json)}`);
    assert.equal(refused.json.error, 'asset_in_use');
    assert.deepEqual(refused.json.usedBy.map((x: any) => x.kind), [use.kind], name);
    assert.equal(typeof refused.json.usedBy[0].id, 'string');
    // Still there, visible.
    assert.equal((await call('owner', 'GET', `/assets/${id}`)).status, 200, name);
    await remove();
    const ok = await call('owner', 'DELETE', `/assets/${id}`);
    assert.equal(ok.status, 200, `${name} after removing the use: ${JSON.stringify(ok.json)}`);
  }
});

test('the refusal lists every use, a canvas node with where it is', { skip }, async () => {
  const id = await newAsset('many');
  const n1 = await canvasNode({ assetId: id });
  const n2 = await canvasNode({ url: u('many') });
  await db.insert(S.takes).values({ shotId: ids.shot, assetId: id, version: 1 });
  const r = await call('owner', 'DELETE', `/assets/${id}`);
  assert.equal(r.status, 409);
  const nodes = r.json.usedBy.filter((x: any) => x.kind === 'canvasNode');
  assert.deepEqual(nodes.map((x: any) => x.id).sort(), [n1, n2].sort());
  assert.equal(nodes[0].projectId, ids.project);
  assert.equal(r.json.usedBy.filter((x: any) => x.kind === 'take').length, 1);
  // A node that only once showed it (previousUrl) is no use.
  await db.delete(S.canvasObjects).where(inArray(S.canvasObjects.id, [n1, n2]));
  await db.delete(S.takes).where(eq(S.takes.assetId, id));
  await canvasNode({ url: u('other'), previousUrl: u('many') });
  assert.equal((await call('owner', 'DELETE', `/assets/${id}`)).status, 200);
});

// MARK: - Trash, restore, hidden

test('delete and restore: the asset goes to the trash and comes back; both only once', { skip }, async () => {
  const id = await newAsset('cycle');
  const del = await call('owner', 'DELETE', `/assets/${id}`);
  assert.equal(del.status, 200);
  assert.equal(del.json.data.id, id);
  assert.ok(del.json.data.deletedAt);
  assert.deepEqual(del.json.data.restore, { method: 'POST', path: `/api/assets/${id}/restore` });
  const [row] = await db.select({ deletedAt: S.assets.deletedAt }).from(S.assets).where(eq(S.assets.id, id));
  assert.ok(row.deletedAt instanceof Date, 'soft: the row is still there');
  assert.equal((await call('owner', 'DELETE', `/assets/${id}`)).status, 404, 'already in the trash');
  const restored = await call('owner', 'POST', `/assets/${id}/restore`);
  assert.equal(restored.status, 200);
  assert.equal(restored.json.data.deletedAt, null);
  assert.equal((await call('owner', 'POST', `/assets/${id}/restore`)).json.error, 'Asset not in the trash');
  assert.equal((await call('owner', 'GET', `/assets/${id}`)).status, 200);
});

test('a viewer may neither trash nor restore', { skip }, async () => {
  const id = await newAsset('viewer');
  assert.equal((await call('viewer', 'DELETE', `/assets/${id}`)).status, 403);
  assert.equal((await call('owner', 'DELETE', `/assets/${id}`)).status, 200);
  assert.equal((await call('viewer', 'POST', `/assets/${id}/restore`)).status, 403);
  assert.equal((await call('owner', 'POST', `/assets/${id}/restore`)).status, 200);
});

test('a trashed asset is hidden from lists, search, lookup, of-url and versions, and shown in the trash', { skip }, async () => {
  const id = await newAsset('hidden');
  await db.insert(S.assetVersions).values({ assetId: id, version: 1, url: u('hidden'), width: 1, height: 1, metadata: { source: 'original' } });
  const visible = async () => {
    const list = await call('owner', 'GET', `/workspaces/${ids.workspace}/assets?limit=200`);
    const filtered = await call('owner', 'GET', `/workspaces/${ids.workspace}/assets?q=${run}-hidden`);
    const search = await call('owner', 'GET', `/workspaces/${ids.workspace}/assets/search?q=${run}-hidden`);
    const fullSearch = await call('owner', 'GET', `/workspaces/${ids.workspace}/search?q=${run}-hidden`);
    const lookup = await call('owner', 'GET', `/assets/lookup?url=${encodeURIComponent(u('hidden'))}`);
    const ofUrl = await call('owner', 'GET', `/assets/of-url?url=${encodeURIComponent(u('hidden'))}`);
    const one = await call('owner', 'GET', `/assets/${id}`);
    const versions = await call('owner', 'GET', `/assets/${id}/versions`);
    const trash = await call('owner', 'GET', `/workspaces/${ids.workspace}/assets/trash`);
    return {
      list: list.json.data.some((a: any) => a.id === id),
      filtered: filtered.json.data.some((a: any) => a.id === id),
      search: search.json.data.some((a: any) => a.id === id),
      fullSearch: fullSearch.json.data.some((a: any) => a.id === id),
      lookup: lookup.status === 200 && lookup.json.data.id === id,
      ofUrl: ofUrl.status === 200 && ofUrl.json.data.id === id,
      one: one.status === 200,
      versions: versions.status === 200 && versions.json.data.length === 1,
      inTrash: trash.json.data.some((a: any) => a.id === id && a.deletedAt),
    };
  };
  const shown = { list: true, filtered: true, search: true, fullSearch: true, lookup: true, ofUrl: true, one: true, versions: true, inTrash: false };
  assert.deepEqual(await visible(), shown);
  assert.equal((await call('owner', 'DELETE', `/assets/${id}`)).status, 200);
  assert.deepEqual(await visible(), { list: false, filtered: false, search: false, fullSearch: false, lookup: false, ofUrl: false, one: false,
    versions: false, inTrash: true });
  // Nothing can be added to a trashed asset's history either.
  assert.equal((await call('owner', 'POST', `/assets/${id}/versions`, { url: u('hidden-v2'), width: 1, height: 1 })).status, 404);
  assert.equal((await call('owner', 'POST', `/assets/${id}/restore`)).status, 200);
  assert.deepEqual(await visible(), shown);
});

// MARK: - Purge

function writeFile(url: string, bytes = 5): string {
  const file = localFile(url, UPLOADS)!;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 1));
  return file;
}
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);
const trashedAt = (id: string, when: Date) => db.update(S.assets).set({ deletedAt: when }).where(eq(S.assets.id, id));

test('ages, media keys and local files', () => {
  assert.equal(parseAge('30d'), 30 * 86_400_000);
  assert.equal(parseAge('12h'), 12 * 3_600_000);
  assert.equal(parseAge('45m'), 45 * 60_000);
  assert.equal(parseAge('90s'), 90_000);
  assert.equal(parseAge('7'), 7 * 86_400_000);
  assert.equal(parseAge('soon'), null);
  assert.equal(mediaKey('http://localhost:3001/uploads/user/a.png?x=1'), '/uploads/user/a.png');
  assert.equal(mediaKey('uploads/user/a.png'), '/uploads/user/a.png');
  assert.equal(mediaKey('https://fal.media/a.png'), 'https://fal.media/a.png');
  assert.equal(localFile('/uploads/user/a.png', '/srv/up'), '/srv/up/user/a.png');
  assert.equal(localFile('/uploads/../../etc/passwd', '/srv/up'), null, 'never outside the uploads folder');
  assert.equal(localFile('https://fal.media/a.png', '/srv/up'), null);
  assert.equal(localFile('/uploads/.purge-log/purge-x.jsonl', '/srv/up'), null, 'never the purge logs');
});

test('purge: dry run, age, shared files kept, an asset in use again skipped, every deleted file logged', { skip }, async () => {
  // P1: old, unused; its file, thumbnail and a version file go.
  const p1 = await newAsset('p1', { thumbnailUrl: `/uploads/thumbs/${run}-p1.webp` });
  await db.insert(S.assetVersions).values({ assetId: p1, version: 1, url: u('p1-v2'), width: 1, height: 1 });
  const p1Files = [writeFile(u('p1'), 11), writeFile(`/uploads/thumbs/${run}-p1.webp`, 3), writeFile(u('p1-v2'), 7)];
  // P2: trashed yesterday: too young for 30d.
  const p2 = await newAsset('p2');
  const p2File = writeFile(u('p2'));
  // P3: old, but its file is also another (active) asset's: the row goes, the file stays.
  const p3 = await newAsset('p3', { url: u('shared') });
  const sharer = await newAsset('sharer', { url: u('shared') });
  const sharedFile = writeFile(u('shared'));
  // P3b: old, its file is on a saved canvas version (a reference that is no "use"): kept.
  const p3b = await newAsset('p3b');
  const p3bFile = writeFile(u('p3b'));
  const [cv] = await db.insert(S.canvasVersions).values({ sceneId: ids.scene, name: 'v', nodes: [{ id: 'n', data: { url: u('p3b') } }], createdBy: ids.owner }).returning();
  // P4: old, but a canvas node uses it again (added after it was trashed): skipped.
  const p4 = await newAsset('p4');
  const p4File = writeFile(u('p4'));
  // P5: old, with an external URL: the row goes, nothing on disk is touched.
  const p5 = await newAsset('p5', { url: 'https://example.com/never-here.png' });

  await trashedAt(p1, daysAgo(40));
  await trashedAt(p2, daysAgo(1));
  await trashedAt(p3, daysAgo(31));
  await trashedAt(p3b, daysAgo(31));
  await trashedAt(p4, daysAgo(60));
  await trashedAt(p5, daysAgo(35));
  await canvasNode({ assetId: p4 });
  const mine = new Set([p1, p2, p3, p3b, p4, p5]);
  const exists = (id: string) => db.select({ id: S.assets.id }).from(S.assets).where(eq(S.assets.id, id)).then((r) => r.length === 1);

  // Dry run: lists, deletes nothing, writes no log.
  const dry = await purgeAssets({ olderThanMs: parseAge('30d')!, dryRun: true, uploadsDir: UPLOADS });
  assert.equal(dry.logFile, null);
  assert.deepEqual(dry.purged.filter((id) => mine.has(id)).sort(), [p1, p3, p3b, p5].sort());
  assert.deepEqual(dry.files.filter((f) => f.assetId === p1).map((f) => f.path).sort(), [...p1Files].sort());
  for (const f of [...p1Files, p2File, sharedFile, p3bFile, p4File]) assert.ok(fs.existsSync(f), `dry run kept ${f}`);
  for (const id of mine) assert.ok(await exists(id), 'dry run kept every row');
  assert.equal(fs.existsSync(path.join(UPLOADS, '.purge-log')), false);

  // For real, into a given log file.
  const logFile = path.join(WORK, 'purge.jsonl');
  const report = await purgeAssets({ olderThanMs: parseAge('30d')!, uploadsDir: UPLOADS, logFile });
  assert.equal(report.logFile, logFile);
  assert.deepEqual(report.purged.filter((id) => mine.has(id)).sort(), [p1, p3, p3b, p5].sort());
  assert.deepEqual(report.skipped.filter((s) => mine.has(s.assetId)).map((s) => [s.assetId, s.usedBy[0].kind]), [[p4, 'canvasNode']]);
  for (const f of p1Files) assert.equal(fs.existsSync(f), false, `deleted ${f}`);
  for (const f of [p2File, sharedFile, p3bFile, p4File]) assert.ok(fs.existsSync(f), `kept ${f}`);
  assert.equal(await exists(p1), false);
  assert.equal(await exists(p3), false);
  assert.equal(await exists(p5), false);
  assert.ok(await exists(p2), 'too young');
  assert.ok(await exists(p4), 'in use: stays in the trash');
  assert.ok(await exists(sharer));
  assert.equal((await db.select().from(S.assetVersions).where(eq(S.assetVersions.assetId, p1))).length, 0, 'its versions went too');

  // The log: one line per deleted file (path, size, asset id, timestamp), and the rest.
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].event, 'purge-started');
  assert.equal(lines.at(-1).event, 'purge-finished');
  const deleted = lines.filter((l) => l.event === 'file-deleted' && mine.has(l.assetId));
  assert.deepEqual(deleted.map((l) => [l.path, l.size, l.assetId]).sort(),
    [[p1Files[0], 11, p1], [p1Files[1], 3, p1], [p1Files[2], 7, p1]].sort());
  for (const l of deleted) assert.ok(!Number.isNaN(Date.parse(l.timestamp)));
  assert.deepEqual(lines.filter((l) => l.event === 'skipped' && mine.has(l.assetId)).map((l) => [l.assetId, l.reason]), [[p4, 'asset_in_use']]);
  assert.deepEqual(lines.filter((l) => l.event === 'file-kept' && mine.has(l.assetId)).map((l) => [l.path, l.reason]).sort(),
    [[sharedFile, 'shared'], [p3bFile, 'shared']].sort());
  assert.deepEqual(lines.filter((l) => l.event === 'asset-purged' && mine.has(l.assetId)).map((l) => l.assetId).sort(), [p1, p3, p3b, p5].sort());

  // The default log goes next to the uploads, in a dot folder; a second run finds nothing of ours.
  const again = await purgeAssets({ olderThanMs: parseAge('30d')!, uploadsDir: UPLOADS, now: new Date() });
  assert.match(again.logFile!, /\/uploads\/\.purge-log\/purge-.*\.jsonl$/);
  assert.ok(fs.existsSync(again.logFile!));
  assert.deepEqual(again.purged.filter((id) => mine.has(id)), []);
  // Once the sharer is gone too, its purge takes the shared file.
  await trashedAt(sharer, daysAgo(31));
  const last = await purgeAssets({ olderThanMs: parseAge('30d')!, uploadsDir: UPLOADS });
  assert.ok(last.purged.includes(sharer));
  assert.equal(fs.existsSync(sharedFile), false);
  await db.delete(S.canvasVersions).where(eq(S.canvasVersions.id, cv.id));

});

test('purge: the first-frame picture of an animated still goes with its file, and only with it', { skip }, async () => {
  // What services/still-frame.ts writes for an animated GIF or PNG used as a still:
  // thumbs/<the file's name without its extension>.first-frame.png. No row names it.
  const frameOf = (url: string) => `/uploads/thumbs/${path.basename(url).replace(/\.[^.]*$/, '')}.first-frame.png`;
  assert.equal(frameOf(u('x')), `/uploads/thumbs/${run}-x.first-frame.png`);
  // F1: old, unused, with a version: the first frames of its file and of its version's file go.
  const f1 = await newAsset('ff1');
  await db.insert(S.assetVersions).values({ assetId: f1, version: 1, url: u('ff1-v2'), width: 1, height: 1 });
  const f1Files = [writeFile(u('ff1'), 11), writeFile(u('ff1-v2'), 7)];
  const f1Frames = [writeFile(frameOf(u('ff1')), 4), writeFile(frameOf(u('ff1-v2')), 6)];
  // F2: old, but its file is another (active) asset's too: the file stays, and so does its first frame.
  const f2 = await newAsset('ff2', { url: u('ff-shared') });
  const sharer = await newAsset('ff-sharer', { url: u('ff-shared') });
  const sharedFile = writeFile(u('ff-shared'));
  const sharedFrame = writeFile(frameOf(u('ff-shared')));
  // F3: old; its file is gone from the disk already, its first frame is not: the frame goes.
  const f3 = await newAsset('ff3');
  const f3Frame = writeFile(frameOf(u('ff3')), 9);
  // F4: not in the trash: nothing of it is touched.
  await newAsset('ff4');
  const f4Files = [writeFile(u('ff4')), writeFile(frameOf(u('ff4')))];
  // An ordinary thumbnail that merely has a similar name is not a first frame.
  const lookalike = writeFile(`/uploads/thumbs/${run}-ff1.webp`);
  await trashedAt(f1, daysAgo(40));
  await trashedAt(f2, daysAgo(40));
  await trashedAt(f3, daysAgo(40));
  const mine = new Set([f1, f2, f3]);

  const dry = await purgeAssets({ olderThanMs: parseAge('30d')!, dryRun: true, uploadsDir: UPLOADS });
  assert.deepEqual(dry.files.filter((f) => mine.has(f.assetId)).map((f) => [f.path, f.size, f.derivedFrom ?? null]).sort(), [
    [f1Files[0], 11, null], [f1Files[1], 7, null], [f1Frames[0], 4, u('ff1')], [f1Frames[1], 6, u('ff1-v2')], [f3Frame, 9, u('ff3')],
  ].sort(), 'the dry run says which first frames would go, and from what');
  for (const f of [...f1Files, ...f1Frames, sharedFile, sharedFrame, f3Frame, ...f4Files, lookalike]) assert.ok(fs.existsSync(f), `the dry run kept ${f}`);

  const logFile = path.join(WORK, 'purge-first-frames.jsonl');
  const report = await purgeAssets({ olderThanMs: parseAge('30d')!, uploadsDir: UPLOADS, logFile });
  assert.deepEqual(report.purged.filter((id) => mine.has(id)).sort(), [f1, f2, f3].sort());
  for (const f of [...f1Files, ...f1Frames, f3Frame]) assert.equal(fs.existsSync(f), false, `deleted ${f}`);
  for (const f of [sharedFile, sharedFrame, ...f4Files, lookalike]) assert.ok(fs.existsSync(f), `kept ${f}`);
  // Every deleted first frame is in the log, with the file it was made from.
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.filter((l) => l.event === 'file-deleted' && l.derivedFrom && mine.has(l.assetId)).map((l) => [l.path, l.size, l.assetId, l.derivedFrom]).sort(),
    [[f1Frames[0], 4, f1, u('ff1')], [f1Frames[1], 6, f1, u('ff1-v2')], [f3Frame, 9, f3, u('ff3')]].sort());
  assert.deepEqual(lines.filter((l) => l.event === 'file-kept' && mine.has(l.assetId)).map((l) => [l.path, l.reason]).sort(),
    [[sharedFile, 'shared'], [localFile(u('ff3'), UPLOADS), 'missing']].sort());

  // Once the sharer is purged too, the shared file's first frame goes with the file.
  await trashedAt(sharer, daysAgo(31));
  const last = await purgeAssets({ olderThanMs: parseAge('30d')!, uploadsDir: UPLOADS });
  assert.ok(last.purged.includes(sharer));
  assert.deepEqual([fs.existsSync(sharedFile), fs.existsSync(sharedFrame)], [false, false]);
  for (const f of f4Files) assert.ok(fs.existsSync(f), 'an asset that is not in the trash keeps its first frame');
  fs.rmSync(lookalike);
});

// MARK: - Old absolute own addresses (lib/own-address.ts)

const OLD_ORIGINS = ['http://localhost:3001', 'http://127.0.0.1:3001', 'http://localhost', 'http://[::1]:52011'];

test('purge: a file referenced only by an old absolute address is NOT unreferenced, in every column the purge reads', { skip }, async () => {
  // Each trashed asset's file is named by exactly one other row, and only by an absolute address
  // of the kind older code stored. None of these rows is a "use" of the asset (services/asset-usage.ts
  // would skip the asset instead), so it is the file reference check alone that must keep the file.
  const abs = (name: string, origin = OLD_ORIGINS[0]) => `${origin}${u(name)}`;
  const keep: Record<string, string> = {};
  const trashed: string[] = [];
  const old = async (name: string) => { const id = await newAsset(name); trashed.push(id); await trashedAt(id, daysAgo(40)); keep[name] = writeFile(u(name)); return id; };

  await old('abs-asset');                                    // another asset's url
  await newAsset('abs-asset-sharer', { url: abs('abs-asset') });
  await old('abs-thumb');                                    // another asset's thumbnail, on another loopback name
  await newAsset('abs-thumb-sharer', { thumbnailUrl: abs('abs-thumb', OLD_ORIGINS[1]) });
  await old('abs-version');                                  // a version of another asset
  const versioned = await newAsset('abs-versioned');
  await db.insert(S.assetVersions).values({ assetId: versioned, version: 2, url: abs('abs-version', OLD_ORIGINS[2]), width: 1, height: 1 });
  await old('abs-canvasversion');                            // a saved canvas version, nested in JSON
  const [cv] = await db.insert(S.canvasVersions).values({ sceneId: ids.scene, name: 'abs', createdBy: ids.owner,
    nodes: [{ id: 'n', data: { layers: [{ items: [{ url: abs('abs-canvasversion', OLD_ORIGINS[3]) }] }] } }] }).returning();
  await old('abs-pin');                                      // a reference pin's thumbnail
  await db.insert(S.referencePins).values({ shotId: `abs-${run}`, sceneId: ids.scene, projectId: ids.project, type: 'url', title: 'pin',
    url: 'https://example.com/page', thumbnailUrl: abs('abs-pin'), position: { column: 0, order: 0 } });
  // The control: nothing names this one, in any form. It goes.
  await old('abs-nobody');
  // And an asset that was itself stored with an absolute address: its file is found and removed.
  const selfAbs = await newAsset('abs-self', { url: abs('abs-self') });
  await trashedAt(selfAbs, daysAgo(40));
  const selfFile = writeFile(u('abs-self'));

  const dry = await purgeAssets({ olderThanMs: parseAge('30d')!, dryRun: true, uploadsDir: UPLOADS });
  const mine = new Set([...trashed, selfAbs]);
  const dryFiles = dry.files.filter((f) => mine.has(f.assetId)).map((f) => f.path).sort();
  assert.deepEqual(dryFiles, [keep['abs-nobody'], selfFile].sort(), 'only the two files nobody names would go');

  const report = await purgeAssets({ olderThanMs: parseAge('30d')!, uploadsDir: UPLOADS, logFile: path.join(WORK, 'abs-purge.jsonl') });
  for (const name of ['abs-asset', 'abs-thumb', 'abs-version', 'abs-canvasversion', 'abs-pin']) {
    assert.ok(fs.existsSync(keep[name]), `${name}: a file named only by an absolute address was kept`);
    // Three are kept by the file reference check itself; a version of another asset and a
    // reference pin are "uses" (the asset stays in the trash, with its file).
    const how = report.kept.some((k) => k.path === keep[name] && k.reason === 'shared') ? 'shared' : 'in use';
    assert.equal(how, ['abs-version', 'abs-pin'].includes(name) ? 'in use' : 'shared', name);
  }
  assert.equal(fs.existsSync(keep['abs-nobody']), false, 'the control was removed');
  assert.equal(fs.existsSync(selfFile), false, 'an asset stored with an absolute address has its file removed');
  fs.rmSync(path.join(WORK, 'abs-purge.jsonl'), { force: true });
  await db.delete(S.canvasVersions).where(eq(S.canvasVersions.id, cv.id));
  await db.delete(S.referencePins).where(eq(S.referencePins.shotId, `abs-${run}`));
});

test('an asset is found by its address whatever origin either side was stored with; a provider\'s address is only itself', { skip }, async () => {
  const stored = await newAsset('lookup-abs', { url: `http://localhost:3001${u('lookup-abs')}` });
  const relative = await newAsset('lookup-rel');
  const cdn = await newAsset('lookup-cdn', { url: `https://cdn.example${u('lookup-cdn')}` });
  for (const asked of [u('lookup-abs'), u('lookup-abs').slice(1), `http://localhost:3001${u('lookup-abs')}`, `http://127.0.0.1:4000${u('lookup-abs')}`, `${u('lookup-abs')}?v=2`]) {
    assert.deepEqual((await assetsWithUrl(asked)).map((a) => a.id), [stored], asked);
    const res = await call('owner', 'GET', `/assets/lookup?url=${encodeURIComponent(asked)}`);
    assert.deepEqual([res.status, res.json?.data?.id], [200, stored], asked);
  }
  for (const asked of [u('lookup-rel'), `http://localhost:3001${u('lookup-rel')}`, `http://[::1]${u('lookup-rel')}`]) {
    assert.deepEqual((await assetsWithUrl(asked)).map((a) => a.id), [relative], asked);
  }
  // A provider's address with the same path is another thing, in both directions.
  assert.deepEqual((await assetsWithUrl(`https://cdn.example${u('lookup-cdn')}`)).map((a) => a.id), [cdn]);
  assert.deepEqual((await assetsWithUrl(`https://cdn.example${u('lookup-rel')}`)).map((a) => a.id).filter((id) => id === relative), [relative],
    'as before: an absolute address is also asked for by its path');
  assert.deepEqual((await assetsWithUrl(`http://localhost:3001${u('lookup-cdn')}`)).map((a) => a.id), [], 'an own address does not find a provider\'s');
  assert.equal(sameMediaUrl('http://localhost:3001/uploads/a.png', '/uploads/a.png'), true);
  assert.equal(sameMediaUrl('/uploads/a.png', 'http://127.0.0.1:9/uploads/a.png?x=1'), true);
  assert.equal(sameMediaUrl('https://cdn.example/uploads/a.png', 'http://localhost/uploads/a.png'), false);
  assert.equal(sameMediaUrl('http://user@localhost/uploads/a.png', '/uploads/a.png'), false);
});
