/**
 * Automatic image analysis through the real routes, auth and policy: which uploads start one
 * (`POST /api/assets/upload` with and without `autoAnalyze`), and where a client learns that a
 * server has it on (`GET /api/auth/me`, never an unauthenticated answer).
 *
 * The analysis itself is replaced (`autoAnalyzeDefaults.analyze`) and the provider key is
 * empty: nothing here can reach a provider. The replacement is called before the route
 * answers, so the tests count calls without waiting for anything.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. Uploads go to a temporary
 * working directory, not the checkout.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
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

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
const cwd = tempDir('auto-analyze-test');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { healthBody } = await import('../src/lib/server-info.js');
const { autoAnalyzeDeclined, sessionServerInfo } = await import('../src/lib/auto-analyze.js');
const { autoAnalyzeDefaults } = await import('../src/services/vision-analyze.js');
const { default: authRoutes } = await import('../src/routes/auth.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID() };
const token = generateAccessToken({ userId: ids.owner, email: `owner-${run}@analyze.test` });

/** The asset ids the replaced analysis was started for. */
const analysed: string[] = [];
autoAnalyzeDefaults.analyze = async (assetId: string) => { analysed.push(assetId); };

let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@analyze.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Analyze test', slug: `analyze-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  const app = express();
  app.use(express.json());
  app.get('/health', (_req, res) => { res.json(healthBody()); });   // as index.ts
  app.use('/api/auth', authRoutes);
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', assetRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  analysed.length = 0;
  process.env.AUTO_ANALYZE_UPLOADS = 'true';
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(eq(S.users.id, ids.owner));
  }
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

// Not a picture a decoder would take: the route stores what it is sent, and no thumbnail is
// written for it. Whether an analysis starts does not depend on the bytes.
const BYTES = Buffer.from('not really a PNG');

/** One upload of `images` pictures; `fields` are multipart text fields (a value may repeat). */
async function upload(opts: { query?: string; fields?: [string, string][]; images?: number; type?: string } = {}) {
  const form = new FormData();
  form.append('workspaceId', ids.workspace);
  for (const [name, value] of opts.fields ?? []) form.append(name, value);
  for (let i = 0; i < (opts.images ?? 1); i++) form.append('files', new Blob([BYTES], { type: opts.type ?? 'image/png' }), `p${i}.png`);
  const res = await fetch(`${base}/api/assets/upload${opts.query ?? ''}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  const json = await res.json().catch(() => null) as any;
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.data.length, opts.images ?? 1);
  return analysed.splice(0).length;
}

test('with AUTO_ANALYZE_UPLOADS=true, an upload without the parameter starts one analysis per image', { skip }, async () => {
  assert.equal(await upload(), 1);
  assert.equal(await upload({ images: 3 }), 3);
  // The ids are the uploaded assets' own.
  await upload({ images: 2 });
  const rows = await db.select({ id: S.assets.id }).from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  assert.equal(rows.length, 6);
});

test('autoAnalyze=0 or false, as a query parameter or a multipart field, starts no analysis', { skip }, async () => {
  for (const off of ['0', 'false', 'FALSE', ' False ']) {
    assert.equal(await upload({ query: `?autoAnalyze=${encodeURIComponent(off)}` }), 0, `query ${off}`);
    assert.equal(await upload({ fields: [['autoAnalyze', off]] }), 0, `field ${off}`);
  }
  assert.equal(await upload({ query: '?autoAnalyze=0', images: 3 }), 0, 'every image of the upload');
});

test('every other value leaves the setting in charge: 1, true, yes and an empty value analyse as before', { skip }, async () => {
  for (const other of ['1', 'true', 'yes', '', 'no', 'off', '00']) {
    assert.equal(await upload({ query: `?autoAnalyze=${other}` }), 1, `query "${other}"`);
    assert.equal(await upload({ fields: [['autoAnalyze', other]] }), 1, `field "${other}"`);
  }
  assert.equal(await upload({ query: '?autoAnalyze[x]=0' }), 1, 'not a plain value');
});

test('a repeated parameter: one 0 or false is enough, in either place', { skip }, async () => {
  assert.equal(await upload({ query: '?autoAnalyze=1&autoAnalyze=0' }), 0);
  assert.equal(await upload({ query: '?autoAnalyze=0&autoAnalyze=true' }), 0);
  assert.equal(await upload({ fields: [['autoAnalyze', 'true'], ['autoAnalyze', 'false']] }), 0);
  assert.equal(await upload({ query: '?autoAnalyze=1', fields: [['autoAnalyze', '0']] }), 0);
  assert.equal(await upload({ query: '?autoAnalyze=0', fields: [['autoAnalyze', '1']] }), 0);
  assert.equal(await upload({ query: '?autoAnalyze=1&autoAnalyze=true', fields: [['autoAnalyze', 'yes']] }), 1);
});

test('the parameter cannot turn analysis on: with the setting off nothing is analysed, whatever is sent', { skip }, async () => {
  for (const setting of ['', 'false', '1', 'yes']) {
    process.env.AUTO_ANALYZE_UPLOADS = setting;
    assert.equal(await upload(), 0, `setting "${setting}"`);
    for (const value of ['1', 'true', 'yes', '', '0', 'false']) {
      assert.equal(await upload({ query: `?autoAnalyze=${value}` }), 0, `setting "${setting}", query "${value}"`);
      assert.equal(await upload({ fields: [['autoAnalyze', value]] }), 0, `setting "${setting}", field "${value}"`);
    }
  }
});

test('what counts as declining is the same everywhere it is read', () => {
  for (const off of ['0', 'false', 'False', ' 0 ']) assert.equal(autoAnalyzeDeclined(off), true, off);
  for (const other of [undefined, null, '', '1', 'true', 'yes', 0, false, {}, { a: '0' }]) assert.equal(autoAnalyzeDeclined(other), false, String(other));
  assert.equal(autoAnalyzeDeclined(undefined, ['1', '0']), true);
  assert.equal(autoAnalyzeDeclined(['1'], 'true'), false);
  assert.equal(autoAnalyzeDeclined(), false);
});

test('GET /api/auth/me tells a signed-in client whether the server analyses new images', { skip }, async () => {
  const me = async () => {
    const res = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    // hdrToSdr is this machine's ffmpeg's answer (lib/hdr.ts): a yes or a no, never missing.
    assert.equal(typeof body.server.hdrToSdr, 'boolean');
    delete body.server.hdrToSdr;
    return body;
  };
  // Where the pictures go and at what price, only when it is on: OpenRouter's Gemini 2.5 Flash,
  // whose price per call is unknown (billed per token), so the app says "okänt pris".
  // The server of this test has no OpenRouter key: `key: 'none'` (a workspace may choose its own).
  const BY = { serviceId: 'openrouter', service: 'OpenRouter', model: 'google/gemini-2.5-flash', modelName: 'Gemini 2.5 Flash', price: null, key: 'none', ownKeyByChoice: true };
  const on = await me();
  assert.deepEqual(on.server, { autoAnalyze: true, autoAnalyzeBy: BY, structureTrash: true, projectTrash: true, audioClipMute: true, audioWavUpload: true, transcripts: true, jobCancel: true, redoIds: true, redoKeepsFiles: true, takeGroups: true, clonedVoice: true, relinkTakes: true, takeGroupBatch: true, workspaceScopedProjects: true, invites: true, audioAnalysisAsks: true, copilotClientTurnId: true, toolRunIds: true, radioPlayResume: true, libraryScriptName: true, workflowCancel: true, suggestionRunIds: true });
  assert.equal(on.data.id, ids.owner);
  assert.deepEqual(Object.keys(on).sort(), ['data', 'server']);
  for (const setting of ['', 'false', '1']) {
    process.env.AUTO_ANALYZE_UPLOADS = setting;
    assert.deepEqual((await me()).server, { autoAnalyze: false, structureTrash: true, projectTrash: true, audioClipMute: true, audioWavUpload: true, transcripts: true, jobCancel: true, redoIds: true, redoKeepsFiles: true, takeGroups: true, clonedVoice: true, relinkTakes: true, takeGroupBatch: true, workspaceScopedProjects: true, invites: true, audioAnalysisAsks: true, copilotClientTurnId: true, toolRunIds: true, radioPlayResume: true, libraryScriptName: true, workflowCancel: true, suggestionRunIds: true }, `setting "${setting}"`);
  }
  assert.deepEqual(sessionServerInfo({ AUTO_ANALYZE_UPLOADS: 'true' }), { autoAnalyze: true, autoAnalyzeBy: BY, structureTrash: true, projectTrash: true, audioClipMute: true, audioWavUpload: true, transcripts: true, jobCancel: true, redoIds: true, redoKeepsFiles: true, takeGroups: true, clonedVoice: true, relinkTakes: true, takeGroupBatch: true, workspaceScopedProjects: true, invites: true, audioAnalysisAsks: true, copilotClientTurnId: true, toolRunIds: true, radioPlayResume: true, libraryScriptName: true });
  assert.deepEqual(sessionServerInfo({}), { autoAnalyze: false, structureTrash: true, projectTrash: true, audioClipMute: true, audioWavUpload: true, transcripts: true, jobCancel: true, redoIds: true, redoKeepsFiles: true, takeGroups: true, clonedVoice: true, relinkTakes: true, takeGroupBatch: true, workspaceScopedProjects: true, invites: true, audioAnalysisAsks: true, copilotClientTurnId: true, toolRunIds: true, radioPlayResume: true, libraryScriptName: true }, 'and the server says that it has the structure trash');
});

test('nobody who is not signed in learns it: /health and a refused /api/auth/me say nothing new', { skip }, async () => {
  const health = await (await fetch(`${base}/health`)).json() as any;
  assert.deepEqual(Object.keys(health).sort(), ['mode', 'name', 'status', 'timestamp', 'version']);
  assert.doesNotMatch(JSON.stringify(health), /analy/i);
  for (const headers of [{}, { Authorization: 'Bearer not-a-token' }] as Record<string, string>[]) {
    const res = await fetch(`${base}/api/auth/me`, { headers });
    assert.equal(res.status, 401);
    const text = await res.text();
    assert.doesNotMatch(text, /analy|"server"/i);
  }
  // The sign-in answers are given before there is a session: nothing there either.
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `owner-${run}@analyze.test`, password: 'wrong-password' }) });
  assert.doesNotMatch(await login.text(), /analy|"server"/i);
});
