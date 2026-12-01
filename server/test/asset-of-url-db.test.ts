/**
 * GET /api/assets/of-url against a real database: the asset an edited image's versions belong
 * to, also when the history was already split across the assets its uploads made.
 *
 * Needs a SEPARATE test database (never `videoproducer`), with the schema pushed:
 *   createdb flimmer_assets_test
 *   DATABASE_URL=postgresql://…/flimmer_assets_test npx --no drizzle-kit push --force
 *   TEST_DATABASE_URL=postgresql://…/flimmer_assets_test npm test
 * Without TEST_DATABASE_URL these tests are skipped. Every run seeds its own users, workspaces
 * and assets and deletes them afterwards. No AI provider and no uploads.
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
  PORT: '3999',
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
// Routers create upload folders in the working directory: keep them out of the checkout.
process.chdir(tempDir('assets-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = {
  owner: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), foreign: randomUUID(),
  original: randomUUID(), up1: randomUUID(), up2: randomUUID(), up3: randomUUID(), foreignAsset: randomUUID(), lone: randomUUID(),
};
type Who = 'owner' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@assets.test` });
const u = (name: string) => `/uploads/user/${run}-${name}.png`;

let base = '';
let server: http.Server | undefined;

async function call(who: Who, path: string) {
  const res = await fetch(base + '/api' + path, { headers: { Authorization: `Bearer ${token(who)}` } });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
const ofUrl = (who: Who, mediaUrl: string) => call(who, `/assets/of-url?url=${encodeURIComponent(mediaUrl)}`);

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
function asset(id: string, workspaceId: string, mediaUrl: string, source: string) {
  return { id, workspaceId, type: 'image' as const, url: mediaUrl, filename: 'x.png', mimeType: 'image/png', fileSize: 1,
    width: 10, height: 10, metadata: { source }, createdById: ids.owner };
}
function version(assetId: string, n: number, mediaUrl: string, s: number, meta: Record<string, unknown>) {
  return { assetId, version: n, url: mediaUrl, width: 10, height: 10, metadata: meta, createdAt: at(s) };
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'outsider'] as const).map((who) => ({
    id: ids[who], email: `${who}-${run}@assets.test`, passwordHash: 'x', name: who,
  })));
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Assets test', slug: `assets-${run}`, ownerId: ids.owner },
    { id: ids.foreign, name: 'Foreign', slug: `assets-foreign-${run}`, ownerId: ids.outsider },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.foreign, userId: ids.outsider, role: 'owner' },
  ]);
  // The original image, then three saves from a linked editor, each uploaded (an asset each).
  await db.insert(S.assets).values([
    asset(ids.original, ids.workspace, u('orig'), 'generation'),
    asset(ids.up1, ids.workspace, u('v1'), 'upload'),
    asset(ids.up2, ids.workspace, u('v2'), 'upload'),
    asset(ids.up3, ids.workspace, u('v3'), 'upload'),
    asset(ids.lone, ids.workspace, u('lone'), 'upload'),
    // Someone else's asset claims v1 as a version too: never visible to the owner.
    { ...asset(ids.foreignAsset, ids.foreign, u('foreign'), 'upload'), createdById: ids.outsider },
  ]);
  await db.insert(S.assetVersions).values([
    version(ids.foreignAsset, 1, u('v1'), 1, { source: 'original' }),
    // First session: the original and two saves on the original asset.
    version(ids.original, 1, u('orig'), 2, { source: 'original' }),
    version(ids.original, 2, u('v1'), 3, { editedIn: 'glimmer' }),
    version(ids.original, 3, u('v2'), 4, { editedIn: 'glimmer' }),
    // After a restart, an older client looked the node's URL (v2) up and recorded on up2.
    version(ids.up2, 1, u('v2'), 5, { source: 'original' }),
    version(ids.up2, 2, u('v3'), 6, { editedIn: 'glimmer' }),
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', assetRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  const people = [ids.owner, ids.outsider];
  const assetIds = [ids.original, ids.up1, ids.up2, ids.up3, ids.lone, ids.foreignAsset];
  await db.delete(S.assetVersions).where(inArray(S.assetVersions.assetId, assetIds));
  await db.delete(S.assets).where(inArray(S.assets.id, assetIds));
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.foreign]));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, people));
  await db.delete(S.users).where(inArray(S.users.id, people));
  await (db as any).$client.end();
});

// MARK: - Tests

test('a version URL belongs to the asset it is a version of, not to the asset its upload made', { skip }, async () => {
  const r = await ofUrl('owner', u('v1'));
  assert.equal(r.status, 200);
  assert.equal(r.json.data.id, ids.original);
  assert.equal(r.json.via, 'version');
  // /assets/lookup still answers with the upload's own asset.
  const lookup = await call('owner', `/assets/lookup?url=${encodeURIComponent(u('v1'))}`);
  assert.equal(lookup.json.data.id, ids.up1);
});

test('a history split across uploads is followed back to the original asset', { skip }, async () => {
  for (const name of ['v2', 'v3']) {
    const r = await ofUrl('owner', u(name));
    assert.equal(r.status, 200, name);
    assert.equal(r.json.data.id, ids.original, name);
  }
  // In any stored form: the server's own origin, or without the leading slash.
  assert.equal((await ofUrl('owner', `http://localhost:3999${u('v3')}`)).json.data.id, ids.original);
  assert.equal((await ofUrl('owner', u('v2').slice(1))).json.data.id, ids.original);
});

test('the original URL, and a URL without versions, is the asset with that URL', { skip }, async () => {
  const orig = await ofUrl('owner', u('orig'));
  assert.equal(orig.json.data.id, ids.original);
  assert.equal(orig.json.via, 'url');
  const lone = await ofUrl('owner', u('lone'));
  assert.equal(lone.json.data.id, ids.lone);
  assert.equal(lone.json.via, 'url');
});

test('only assets in the caller’s workspaces; unknown and missing URLs', { skip }, async () => {
  // The outsider sees their own asset that has v1 as a version, never the owner's.
  const theirs = await ofUrl('outsider', u('v1'));
  assert.equal(theirs.json.data.id, ids.foreignAsset);
  assert.equal((await ofUrl('outsider', u('v3'))).status, 404);
  assert.equal((await ofUrl('owner', u('nothing'))).status, 404);
  assert.equal((await call('owner', '/assets/of-url')).status, 400);
  // The route does not shadow /assets/:assetId.
  assert.equal((await call('owner', `/assets/${ids.lone}`)).json.data.id, ids.lone);
});
