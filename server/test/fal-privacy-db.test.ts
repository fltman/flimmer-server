/**
 * The fal privacy rules on the real routes and the real database (the rules themselves, on a
 * fake fal and without a database, are in fal-privacy.test.ts):
 *
 *  - `POST /ai/generate-lipsync` refuses a model that is not one of the three with a typed 400
 *    before a row is written or anything is sent;
 *  - the workspace's access mode for lip-sync uploads: `restricted` until an owner or admin
 *    says otherwise, only the two values, and any member can read it;
 *  - the record of uploaded files lives in `workspace_settings`, holds no key, is not sent to
 *    clients, and the sweep deletes what it lists with the workspace's own key;
 *  - a video whose result cannot be fetched to this server fails; no asset is made from the
 *    provider's address (the fallback that could leave a take pointing at fal's CDN);
 *  - a quick action stores its images on this server, never the provider's address.
 *
 * The real routers behind the real auth and policy. `fetch` to this test's own server passes;
 * to fal's hosts it is answered by the fake below; to anything else it is recorded and throws.
 * The key is obviously not a key. Nothing waits for time: a background job is waited for by
 * the count of paid jobs reaching zero.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite the tests are skipped.
 */
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { removeDir, tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

// No answer of this file's server may name the server's folders (helpers/no-server-paths.ts).
const serverPaths = guardServerPaths();
after(() => serverPaths.assertClean());

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const NOT_A_KEY = 'not-a-key-fal-0123456789';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '', LLM_PROVIDER: '', LLM_MODEL: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
delete process.env.FLIMMER_MODE;
const cwd = tempDir('fal-privacy-db-test');
process.chdir(cwd);

// MARK: - The fake fal

const RESULT_VIDEO = 'https://v3b.fal.media/files/b/9f8e7d6c/RESULTtoken_video.mp4';
const RESULT_IMAGE = 'https://v3b.fal.media/files/b/11112222/IMAGEtoken.png';
// A real 1×1 PNG: the quick action's result is a picture that can be stored.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const realFetch = globalThis.fetch;
const outbound: string[] = [];
const falSeen: { method: string; host: string; path: string; body: any; headers: Record<string, string> }[] = [];
let downloadStatus = 200;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = (async (input: any, init: any = {}) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname === '127.0.0.1') return realFetch(input, init);
  const method = String(init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
  let body: any = null;
  if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
  const record = () => falSeen.push({ method, host: target.host, path: target.pathname, body, headers });
  if (target.host === 'queue.fal.run' && method === 'POST') {
    record();
    const model = target.pathname.replace(/^\//, '');
    return json({ request_id: 'req-1', status_url: `https://queue.fal.run/${model}/requests/req-1/status`, response_url: `https://queue.fal.run/${model}/requests/req-1` });
  }
  if (target.host === 'queue.fal.run' && target.pathname.endsWith('/status')) { record(); return json({ status: 'COMPLETED' }); }
  if (target.host === 'queue.fal.run') { record(); return json({ video: { url: RESULT_VIDEO }, thumbnail_url: 'https://v3b.fal.media/files/b/9f8e7d6c/THUMBtoken.jpg' }); }
  if (target.host === 'fal.run' && method === 'POST') { record(); return json({ images: [{ url: RESULT_IMAGE, width: 1, height: 1, content_type: 'image/png' }] }); }
  if (target.host === 'api.fal.ai') { record(); return json({ prices: [] }); }
  if (target.host === 'rest.fal.ai' && target.pathname === '/storage/files/delete' && method === 'POST') { record(); return json({}); }
  if (target.host === 'v3b.fal.media' && method === 'GET') {
    record();
    if (downloadStatus !== 200) return new Response('gone', { status: downloadStatus });
    return new Response(new Uint8Array(PNG), { status: 200, headers: { 'Content-Type': 'image/png' } });
  }
  outbound.push(`${method} ${target.host}`);
  throw new Error(`a test tried to reach ${target.host}`);
}) as typeof fetch;

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { and, eq, like } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js');
const { default: workflowRoutes } = await import('../src/routes/workflows.js');
const ledgerModule = await import('../src/services/fal-upload-ledger.js');
const { dbFalUploadLedger, sweepLeftoverFalUploads, markFalJobRunning, FAL_UPLOAD_KEY_PREFIX, FAL_UPLOAD_ACCESS_KEY } = ledgerModule;
const { onPaidJobsChange, paidJobsRunning, resetPaidJobsForTests } = await import('../src/services/paid-jobs.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { UPLOADS_DIR } = await import('../src/services/file-download.js');

const restoreWait = replacePollWaitForTests(async () => {});
// A result's download and a custom endpoint go through `pinnedFetch`: answered by the fake above.
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch({ everyNameIsPublic: true });

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), editor: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), project: randomUUID() };
type Who = 'owner' | 'editor' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@falprivacy.test` });

let base = '';
let server: http.Server | undefined;

async function call(who: Who, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token(who)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json: parsed, text };
}

/** Resolves when no paid job is running (the background job of a route has finished). */
function paidJobsDone(): Promise<void> {
  if (paidJobsRunning() === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onPaidJobsChange((running) => { if (running === 0) { stop(); resolve(); } });
  });
}

const settings = async (who: Who = 'owner') => (await call(who, 'GET', `/workspaces/${ids.workspace}/settings`));
const generationRows = () => db.select().from(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
const assetRows = () => db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
const ledgerRows = () => db.select().from(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), like(S.workspaceSettings.key, `${FAL_UPLOAD_KEY_PREFIX}%`)));

const printed: string[] = [];
const consoleSaved = { log: console.log, warn: console.warn, error: console.error };
function collect(...args: unknown[]) { printed.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); }
function assertNoAddressOrKey(text: string, what: string) {
  for (const secret of ['/files/', 'RESULTtoken', 'IMAGEtoken', 'THUMBtoken', 'FILEtoken', NOT_A_KEY]) {
    assert.ok(!text.includes(secret), `${what} holds "${secret}": ${text.slice(0, 300)}`);
  }
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'editor', 'outsider'] as const).map((who) => ({
    id: ids[who], email: `${who}-${run}@falprivacy.test`, passwordHash: 'x', name: `${who} of the test`,
  })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'fal privacy test', slug: `falprivacy-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.editor, role: 'editor' },
  ]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'fal privacy', createdById: ids.owner });
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.editor, role: 'editor' },
  ]);
  await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: 'api_key:fal', value: NOT_A_KEY });
  // The media the requests name are the workspace's own: a reference pin of the project names each (lib/upload-owners.ts).
  await db.insert(S.referencePins).values([{ shotId: 'media-owner', sceneId: 'media-owner', projectId: ids.project, type: 'image', title: 'source', position: { column: 0, order: 0 }, url: '/uploads/generated/some-take.mp4' }, { shotId: 'media-owner', sceneId: 'media-owner', projectId: ids.project, type: 'image', title: 'source', position: { column: 0, order: 0 }, url: '/uploads/user/source.png' }]);

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());   // as index.ts
  app.use('/api', settingsRoutes);
  app.use('/api', generationRoutes);
  app.use('/api', workflowRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  outbound.length = 0; falSeen.length = 0; printed.length = 0; downloadStatus = 200;
  console.log = collect; console.warn = collect; console.error = collect;
});

afterEach(() => {
  Object.assign(console, consoleSaved);
  if (skip) return;
  assert.deepEqual(outbound, [], 'nothing was sent to a host other than the fake fal');
  assertNoAddressOrKey(printed.join('\n'), 'what was printed');
});

after(async () => {
  restoreWait(); restorePinned();
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.referencePins).where(eq(S.referencePins.projectId, ids.project));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceSettings).where(eq(S.workspaceSettings.workspaceId, ids.workspace));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    for (const who of ['owner', 'editor', 'outsider'] as const) await db.delete(S.users).where(eq(S.users.id, ids[who]));
  }
  resetPaidJobsForTests();
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

// MARK: - Tests

test('lip sync refuses a model that is not one of the three, before a row is written or anything is sent', { skip }, async () => {
  const body = (model: unknown) => ({
    videoUrl: '/uploads/generated/some-take.mp4', audioSource: 'video', shotStartTime: 0, shotDuration: 2,
    model, workspaceId: ids.workspace, projectId: ids.project,
  });
  for (const model of ['fal-ai/flux/dev', 'fal-ai/sync-lipsync/v3', 'someone/their-own-app', 'fal-ai/latentsync/../any/upload', '']) {
    const res = await call('editor', 'POST', '/ai/generate-lipsync', body(model));
    assert.equal(res.status, 400, `${model}: ${res.text}`);
    assert.deepEqual(res.json, { error: 'Unknown lip-sync model. Flimmer can run: fal-ai/sync-lipsync, fal-ai/sync-lipsync/v2, fal-ai/latentsync', code: 'unknown_lipsync_model' });
  }
  assert.deepEqual(await generationRows(), [], 'no generation was logged');
  assert.deepEqual(await ledgerRows(), [], 'nothing was uploaded');
  assert.deepEqual(falSeen, [], 'nothing was sent to fal');
  assert.equal(paidJobsRunning(), 0, 'no paid job was started');
  // Someone outside the workspace is refused by the policy, with the 404 of a workspace that does not exist.
  assert.equal((await call('outsider', 'POST', '/ai/generate-lipsync', body('fal-ai/latentsync'))).status, 404);
});

test('the access mode of lip-sync uploads is private until an owner or admin says otherwise, and only the two values exist', { skip }, async () => {
  for (const who of ['owner', 'editor'] as const) {
    const s = (await settings(who)).json.data;
    assert.equal(s.falUploadAccess, 'restricted', `${who} reads the default`);
    assert.deepEqual(s.lipsyncModels, ['fal-ai/sync-lipsync', 'fal-ai/sync-lipsync/v2', 'fal-ai/latentsync']);
  }
  const patch = (who: Who, falUploadAccess: unknown) => call(who, 'PATCH', `/workspaces/${ids.workspace}/settings`, { falUploadAccess });
  assert.equal((await patch('editor', 'public_expiring')).status, 403, 'an editor cannot change it');
  assert.equal((await settings()).json.data.falUploadAccess, 'restricted');

  for (const bad of ['public', 'allow', '', null, true, 'RESTRICTED']) {
    const res = await patch('owner', bad);
    assert.equal(res.status, 400, `${String(bad)}: ${res.text}`);
    assert.equal(res.json.code, 'invalid_fal_upload_access');
  }
  assert.equal((await settings()).json.data.falUploadAccess, 'restricted', 'a refused value changes nothing');

  assert.equal((await patch('owner', 'public_expiring')).status, 200);
  assert.equal((await settings('editor')).json.data.falUploadAccess, 'public_expiring');
  assert.equal(await ledgerModule.workspaceFalUploadAccess(ids.workspace), 'public_expiring');
  // A settings change that does not name it leaves it alone.
  assert.equal((await call('owner', 'PATCH', `/workspaces/${ids.workspace}/settings`, { defaultLipsyncModel: 'fal-ai/latentsync' })).status, 200);
  assert.equal((await settings()).json.data.falUploadAccess, 'public_expiring');

  assert.equal((await patch('owner', 'restricted')).status, 200);
  assert.equal((await settings()).json.data.falUploadAccess, 'restricted');
  const rows = await db.select().from(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, FAL_UPLOAD_ACCESS_KEY)));
  assert.deepEqual(rows, [], 'private is stored as no row');
  // A row with anything else in it reads as private.
  await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: FAL_UPLOAD_ACCESS_KEY, value: 'public' });
  assert.equal((await settings()).json.data.falUploadAccess, 'restricted');
  await db.delete(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, FAL_UPLOAD_ACCESS_KEY)));
});

test('the record of uploads is in the database without a key, is not sent to clients, and the sweep deletes what it lists', { skip }, async () => {
  const file = (n: number) => `https://v3b.fal.media/files/b/0a98f887/FILEtoken${n}_lipsync-video.mp4`;
  const record = (id: string, generationId: string, n: number) => ({
    id, workspaceId: ids.workspace, generationId, fileUrl: file(n), access: 'restricted' as const,
    uploadedAt: new Date().toISOString(), expiresAt: new Date().toISOString(), deleteAttempts: 0, lastError: null,
  });
  const a = randomUUID(), b = randomUUID(), c = randomUUID();
  await dbFalUploadLedger.add(record(a, 'gen-cut-off', 1));
  await dbFalUploadLedger.add(record(b, 'gen-cut-off', 2));
  await dbFalUploadLedger.add(record(c, 'gen-running', 3));
  await dbFalUploadLedger.noteFailure(a, 'fal answered 403');

  const rows = await ledgerRows();
  assert.equal(rows.length, 3);
  for (const row of rows) assert.ok(!row.value.includes(NOT_A_KEY), 'a row holds no key');
  const mine = (await dbFalUploadLedger.list()).filter((r) => r.workspaceId === ids.workspace);
  assert.deepEqual(mine.find((r) => r.id === a), { ...record(a, 'gen-cut-off', 1), uploadedAt: mine.find((r) => r.id === a)!.uploadedAt, expiresAt: mine.find((r) => r.id === a)!.expiresAt, deleteAttempts: 1, lastError: 'fal answered 403' });

  // Not in what a client is sent.
  const sent = await settings('editor');
  assert.ok(!sent.text.includes('FILEtoken') && !sent.text.includes('fal_upload:'), 'the settings answer names no uploaded file');

  // The server has just started: no job runs, except the one this test says is running.
  const notRunning = markFalJobRunning('gen-running');
  const swept = await sweepLeftoverFalUploads();
  assert.equal(swept.deleted, 2);
  assert.equal(swept.skipped, 1);
  const deleted = falSeen.filter((s) => s.host === 'rest.fal.ai' && s.path === '/storage/files/delete');
  assert.deepEqual(deleted.map((d) => d.body.file_url).sort(), [file(1), file(2)]);
  for (const d of deleted) assert.equal(d.headers.authorization, `Key ${NOT_A_KEY}`, 'with the workspace\'s own key, looked up again');
  assert.deepEqual((await ledgerRows()).map((r) => r.key), [`${FAL_UPLOAD_KEY_PREFIX}${c}`]);

  notRunning();
  assert.equal((await sweepLeftoverFalUploads()).deleted, 1);
  assert.deepEqual(await ledgerRows(), []);
});

test('a video whose result cannot be fetched fails; no asset is made from the provider\'s address', { skip }, async () => {
  downloadStatus = 403;
  const res = await call('editor', 'POST', '/ai/generate-video', {
    prompt: 'waves at dusk', model: 'fal-ai/wan-25-preview/text-to-video', width: 1280, height: 720, workspaceId: ids.workspace, projectId: ids.project,
  });
  assert.equal(res.status, 200, res.text);
  await paidJobsDone();
  const submit = falSeen.find((s) => s.host === 'queue.fal.run' && s.method === 'POST')!;
  assert.deepEqual(JSON.parse(submit.headers['x-fal-object-lifecycle-preference']), { expiration_duration_seconds: 86_400 });
  assert.equal(falSeen.filter((s) => s.host === 'v3b.fal.media').length, 3, 'the download was tried three times');

  const [log] = await generationRows();
  assert.equal(log.status, 'failed');
  assert.match(log.error ?? '', /could not be fetched to this server \(Download failed \(403\) from v3b\.fal\.media\), so nothing was stored/);
  assertNoAddressOrKey(JSON.stringify(log), 'the generation\'s row');
  assert.deepEqual(await assetRows(), [], 'no asset was made');
  await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
});

test('a quick action stores its images on this server, never the provider\'s address', { skip }, async () => {
  // The source picture is one of the server's own uploads (a media reference must be: lib/own-media.ts).
  fs.mkdirSync(join(cwd, 'uploads', 'user'), { recursive: true });
  fs.writeFileSync(join(cwd, 'uploads', 'user', 'source.png'), PNG);
  const types = await call('editor', 'GET', '/workflows/types');
  const type = (types.json?.data ?? [])[0]?.type ?? (types.json?.data ?? [])[0]?.id;
  assert.ok(type, `a workflow type: ${types.text.slice(0, 200)}`);
  const res = await call('editor', 'POST', '/workflows/execute', {
    type, sourceImageUrl: '/uploads/user/source.png', prompt: 'a lighthouse', workspaceId: ids.workspace, projectId: ids.project, numVariants: 2, model: 'fal-ai/flux/dev',   // a model that takes the source picture (FLUX Schnell takes none: refused)
  });
  assert.equal(res.status, 200, res.text);
  await paidJobsDone();
  const stored = await assetRows();
  assert.ok(stored.length >= 1, 'the images became assets');
  for (const asset of stored) {
    assert.match(asset.url, /\/uploads\/generated\/wf-/, 'the asset is this server\'s own file');
    assert.ok(fs.existsSync(join(UPLOADS_DIR, asset.filename!)), 'the file is on this server');
    assert.ok((asset.fileSize ?? 0) > 0);
  }
  assertNoAddressOrKey(JSON.stringify(stored), 'the assets');
  assertNoAddressOrKey(JSON.stringify(await generationRows()), 'the generation\'s row');
  for (const post of falSeen.filter((s) => s.host === 'fal.run')) {
    assert.deepEqual(JSON.parse(post.headers['x-fal-object-lifecycle-preference']), { expiration_duration_seconds: 86_400 });
  }
});
