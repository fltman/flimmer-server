/**
 * Revoking ONE share link (`DELETE /api/share/:token`) and listing a project's links
 * (`GET /api/projects/:projectId/share-links`), through the real router, auth and policy:
 *
 *  - the person who made the link may revoke it, and so may the project's owner;
 *  - another editor and a viewer are refused (403) and the link still works;
 *  - a caller who is no member of the project gets the same 404 as for an unknown token,
 *    and a caller without a login 401;
 *  - after revoking, the link answers exactly as a link that never existed (page data and
 *    feedback), and revoking it again is 404;
 *  - the list: the owner sees every link, an editor only their own, a viewer none (403).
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
process.chdir(tempDir('share-revoke-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { generateAccessToken } = await import('../src/middleware/auth.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: shareRoutes } = await import('../src/routes/share.js');

const run = randomUUID().slice(0, 8);
const people = ['owner', 'maker', 'editor', 'viewer', 'outsider'] as const;
type Who = typeof people[number];
const ids = { ...Object.fromEntries(people.map((who) => [who, randomUUID()])) as Record<Who, string>, workspace: randomUUID(), project: randomUUID(), other: randomUUID() };
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@share-revoke.test` });
let base = '';
let server: http.Server | undefined;

async function call(method: string, path_: string, who: Who | null, body?: unknown) {
  const res = await fetch(base + '/api' + path_, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${token(who)}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
async function link(who: Who, extra: Record<string, unknown> = {}): Promise<string> {
  const made = await call('POST', '/share', who, { projectId: ids.project, ...extra });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return made.json.data.token as string;
}
const page = (shareToken: string) => call('GET', `/share/${shareToken}`, null);

before(async () => {
  if (skip) return;
  await db.insert(S.users).values(people.map((who) => ({ id: ids[who], email: `${who}-${run}@share-revoke.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Share', slug: `share-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values((['owner', 'maker', 'editor', 'viewer'] as const).map((who) => ({ workspaceId: ids.workspace, userId: ids[who], role: who === 'owner' ? 'owner' as const : who === 'viewer' ? 'viewer' as const : 'editor' as const })));
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: 'Projekt', createdById: ids.owner },
    { id: ids.other, workspaceId: ids.workspace, name: 'Annat', createdById: ids.owner },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' }, { projectId: ids.project, userId: ids.maker, role: 'editor' },
    { projectId: ids.project, userId: ids.editor, role: 'editor' }, { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
    { projectId: ids.other, userId: ids.owner, role: 'owner' },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', strictBodies({ publicOnly: true }));
  app.use('/api', shareRoutes);   // as index.ts: before the policy; its own routes run it inline
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.shareLinks).where(inArray(S.shareLinks.projectId, [ids.project, ids.other]));
  await db.delete(S.clientFeedback).where(inArray(S.clientFeedback.projectId, [ids.project, ids.other]));
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, people.map((who) => ids[who])));
  await db.delete(S.users).where(inArray(S.users.id, people.map((who) => ids[who])));
  await (db as any).$client.end();
});

test('another editor, a viewer, an outsider and a caller without a login cannot revoke; the link still works', { skip }, async () => {
  const shareToken = await link('maker');
  assert.equal((await page(shareToken)).status, 200);
  const unknown = await call('DELETE', `/share/${randomUUID()}`, 'owner');
  assert.equal(unknown.status, 404);

  const editor = await call('DELETE', `/share/${shareToken}`, 'editor');
  assert.equal(editor.status, 403, JSON.stringify(editor.json));
  assert.match(editor.json.error, /made the link or the project owner/);
  const viewer = await call('DELETE', `/share/${shareToken}`, 'viewer');
  assert.equal(viewer.status, 403);
  // No member of the project: the same answer as for a token that does not exist.
  const outsider = await call('DELETE', `/share/${shareToken}`, 'outsider');
  assert.equal(outsider.status, 404);
  assert.deepEqual(outsider.json, unknown.json);
  assert.equal((await call('DELETE', `/share/${shareToken}`, null)).status, 401);

  assert.equal((await page(shareToken)).status, 200, 'a refused revoke removed the link');
  assert.equal((await db.select().from(S.shareLinks).where(eq(S.shareLinks.token, shareToken))).length, 1);
});

test('the maker revokes their link: it then answers as a link that never existed', { skip }, async () => {
  const shareToken = await link('maker', { password: 'hemligt' });
  const never = randomUUID();
  assert.equal((await call('GET', `/share/${shareToken}`, null)).status, 401, 'the password is asked for while the link exists');
  await call('POST', `/share/${shareToken}/feedback`, null, { authorName: 'Kund', content: 'Bra', password: 'hemligt' });

  const revoked = await call('DELETE', `/share/${shareToken}`, 'maker');
  assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
  assert.deepEqual(revoked.json, { data: { token: shareToken, revoked: true } });

  for (const path_ of ['', '?password=hemligt']) {
    const gone = await call('GET', `/share/${shareToken}${path_}`, null);
    const neverWas = await call('GET', `/share/${never}${path_}`, null);
    assert.equal(gone.status, 404);
    assert.deepEqual(gone.json, neverWas.json);
  }
  const feedback = await call('POST', `/share/${shareToken}/feedback`, null, { authorName: 'Kund', content: 'Hej', password: 'hemligt' });
  assert.equal(feedback.status, (await call('POST', `/share/${never}/feedback`, null, { authorName: 'Kund', content: 'Hej' })).status);
  assert.equal(feedback.status, 404);
  assert.equal((await call('GET', `/share/${shareToken}/feedback`, null)).status, 404);
  // Revoking again: there is nothing to revoke.
  assert.equal((await call('DELETE', `/share/${shareToken}`, 'maker')).status, 404);
  // What the client wrote through the link stays with the project.
  const kept = await db.select().from(S.clientFeedback).where(eq(S.clientFeedback.shareToken, shareToken));
  assert.equal(kept.length, 1);
});

test('the project owner revokes a link somebody else made; only that link goes', { skip }, async () => {
  const first = await link('maker'), second = await link('maker'), own = await link('owner');
  const revoked = await call('DELETE', `/share/${first}`, 'owner');
  assert.equal(revoked.status, 200);
  assert.equal((await page(first)).status, 404);
  assert.equal((await page(second)).status, 200);
  assert.equal((await page(own)).status, 200);
  // The maker cannot revoke the owner's link.
  assert.equal((await call('DELETE', `/share/${own}`, 'maker')).status, 403);
});

test('the maker may still revoke their own link after becoming a viewer', { skip }, async () => {
  const shareToken = await link('maker');
  await db.update(S.projectMembers).set({ role: 'viewer' }).where(eq(S.projectMembers.userId, ids.maker));
  try {
    assert.equal((await call('DELETE', `/share/${shareToken}`, 'maker')).status, 200);
    assert.equal((await page(shareToken)).status, 404);
  } finally {
    await db.update(S.projectMembers).set({ role: 'editor' }).where(eq(S.projectMembers.userId, ids.maker));
  }
});

test('the list: the owner sees every link of the project, an editor their own, a viewer none', { skip }, async () => {
  await db.delete(S.shareLinks).where(eq(S.shareLinks.projectId, ids.project));
  const makers = await link('maker', { password: 'x', expiresInDays: 7 }), owners = await link('owner');
  const elsewhere = (await call('POST', '/share', 'owner', { projectId: ids.other })).json.data.token as string;

  const asOwner = await call('GET', `/projects/${ids.project}/share-links`, 'owner');
  assert.equal(asOwner.status, 200);
  assert.deepEqual(asOwner.json.data.map((l: any) => l.token).sort(), [makers, owners].sort());
  const row = asOwner.json.data.find((l: any) => l.token === makers);
  assert.deepEqual({ url: row.url, hasPassword: row.hasPassword, expired: row.expired, createdById: row.createdById, createdByName: row.createdByName, mine: row.mine },
    { url: `/shared/${makers}`, hasPassword: true, expired: false, createdById: ids.maker, createdByName: 'maker', mine: false });
  assert.ok(row.expiresAt && row.createdAt);
  assert.ok(!JSON.stringify(asOwner.json).includes('"password"'), 'the list never carries a password');
  assert.ok(!JSON.stringify(asOwner.json).includes(elsewhere), 'a link of another project is listed');

  const asMaker = await call('GET', `/projects/${ids.project}/share-links`, 'maker');
  assert.deepEqual(asMaker.json.data.map((l: any) => [l.token, l.mine]), [[makers, true]]);
  assert.deepEqual((await call('GET', `/projects/${ids.project}/share-links`, 'editor')).json.data, []);
  assert.equal((await call('GET', `/projects/${ids.project}/share-links`, 'viewer')).status, 403);
  assert.equal((await call('GET', `/projects/${ids.project}/share-links`, 'outsider')).status, 404, 'no role: the 404 of a project that does not exist');
  assert.equal((await call('GET', `/projects/${ids.project}/share-links`, null)).status, 401);
});
