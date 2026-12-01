/**
 * Whose key the AUTOMATIC image analysis runs on (services/workspace-keys.ts rule 4,
 * services/vision-analyze.ts `autoAnalysisKey`), through the real analysis and the real
 * settings routes behind the real auth and policy:
 *
 *  - the server's own key, also when the workspace has a key of its own stored;
 *  - no server key and the workspace has not chosen its own: nothing is analysed, no provider
 *    is asked, no paid job runs, the asset is unchanged;
 *  - the workspace's owner or an administrator chose "Använd vår nyckel för automatisk
 *    bildanalys" (`autoAnalyzeOwnKey`): the workspace's own key, not the server's;
 *  - the choice is off by default, only an owner or administrator can change it (403 for an
 *    editor), and `GET …/settings` says whose key it runs on.
 *
 * No provider is reached: every provider request goes to the test's own transport
 * (`replaceProviderTransportForTests`), which records the key it was sent with and answers as a
 * vision model would. The keys are obviously not keys.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { removeDir, tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

const serverPaths = guardServerPaths();
after(() => serverPaths.assertClean());

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const SERVER_KEY = 'not-a-key-server-openrouter';
const WORKSPACE_KEY = 'not-a-key-workspace-openrouter';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: 'true', LLM_PROVIDER: '', LLM_MODEL: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
delete process.env.FLIMMER_MODE;
const cwd = tempDir('auto-analysis-key-test');
process.chdir(cwd);

// Nothing but this test's own server may be fetched.
const realFetch = globalThis.fetch;
const outbound: string[] = [];
globalThis.fetch = (async (input: any, init: any) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname === '127.0.0.1') return realFetch(input, init);
  outbound.push(target.host);
  throw new Error(`a test tried to reach ${target.host}`);
}) as typeof fetch;

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { and, eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');
const { replaceProviderTransportForTests } = await import('../src/lib/provider-hosts.js');
const { writeWorkspaceKey } = await import('../src/services/secret-store.js');
const vision = await import('../src/services/vision-analyze.js');
const { onPaidJobsChange } = await import('../src/services/paid-jobs.js');

/** Every provider request: where, and with which key. */
const asked: { host: string; key: string }[] = [];
const restoreTransport = replaceProviderTransportForTests(async (input, init) => {
  const headers = new Headers(init?.headers);
  asked.push({ host: new URL(input).host, key: (headers.get('authorization') ?? '').replace(/^Bearer /, '') });
  return new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: '{"description":"En katt på en kaj.","keywords":["katt","kaj"]}' } }],
    usage: { prompt_tokens: 10, completion_tokens: 10 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
});
let paidJobsSeen = 0;
const stopWatching = onPaidJobsChange((running: number) => { if (running > 0) paidJobsSeen++; });

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), admin: randomUUID(), editor: randomUUID(), workspace: randomUUID() };
type Who = 'owner' | 'admin' | 'editor';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@autokey.test` });

let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  for (const who of ['owner', 'admin', 'editor'] as const) {
    await db.insert(S.users).values({ id: ids[who], email: `${who}-${run}@autokey.test`, passwordHash: 'x', name: who });
  }
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Auto key', slug: `autokey-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.admin, role: 'admin' },
    { workspaceId: ids.workspace, userId: ids.editor, role: 'editor' },
  ]);
  // The workspace has a key of its own stored: it must not be used unless chosen.
  await writeWorkspaceKey(ids.workspace, 'openrouter', WORKSPACE_KEY);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', settingsRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  asked.length = 0;
  paidJobsSeen = 0;
  process.env.OPENROUTER_API_KEY = '';
  if (!skip) await db.delete(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, vision.AUTO_ANALYZE_OWN_KEY)));
});

after(async () => {
  restoreTransport();
  stopWatching();
  globalThis.fetch = realFetch;
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.workspaceSettings).where(eq(S.workspaceSettings.workspaceId, ids.workspace));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    for (const who of ['owner', 'admin', 'editor'] as const) await db.delete(S.users).where(eq(S.users.id, ids[who]));
  }
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

async function call(who: Who, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method, headers: { Authorization: `Bearer ${token(who)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
const autoAnalysis = async (who: Who = 'editor') => (await call(who, 'GET', `/workspaces/${ids.workspace}/settings`)).json?.data?.autoAnalysis;

/** A new picture of the workspace, analysed as an upload is: the real automatic path. */
async function analyseNewPicture() {
  const id = randomUUID();
  await db.insert(S.assets).values({ id, workspaceId: ids.workspace, type: 'image', url: PNG, filename: 'p.png', mimeType: 'image/png', fileSize: 1, createdById: ids.owner });
  await vision.analyzeAndUpdateAsset(id, PNG, ids.workspace, { automatic: true });
  const row = await db.query.assets.findFirst({ where: eq(S.assets.id, id) });
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

test('with a server key: the automatic analysis runs on the SERVER\'s key, also when the workspace has its own stored', { skip }, async () => {
  process.env.OPENROUTER_API_KEY = SERVER_KEY;
  assert.equal(await vision.autoAnalysisKey(ids.workspace), 'server');
  const meta = await analyseNewPicture();
  assert.deepEqual(asked, [{ host: 'openrouter.ai', key: SERVER_KEY }]);
  assert.equal(meta.aiDescription, 'En katt på en kaj.');
  assert.deepEqual(await autoAnalysis(), { on: true, ownKey: false, key: 'server' });
});

test('no server key and the workspace has not chosen its own: nothing is analysed, no provider is asked, nothing is charged', { skip }, async () => {
  assert.equal(await vision.autoAnalysisKey(ids.workspace), 'none');
  const meta = await analyseNewPicture();
  assert.deepEqual(asked, [], 'no provider request at all');
  assert.equal(paidJobsSeen, 0, 'no paid job ran');
  assert.equal(meta.aiDescription, undefined, 'the asset is as it was');
  assert.deepEqual(outbound, []);
  assert.deepEqual(await autoAnalysis(), { on: true, ownKey: false, key: 'none' });
});

test('the workspace chose its own key: its key is used, not the server\'s', { skip }, async () => {
  assert.equal((await call('owner', 'PATCH', `/workspaces/${ids.workspace}/settings`, { autoAnalyzeOwnKey: true })).status, 200);
  for (const serverKey of ['', SERVER_KEY]) {
    process.env.OPENROUTER_API_KEY = serverKey;
    asked.length = 0;
    assert.equal(await vision.autoAnalysisKey(ids.workspace), 'workspace', `server key "${serverKey}"`);
    const meta = await analyseNewPicture();
    assert.deepEqual(asked, [{ host: 'openrouter.ai', key: WORKSPACE_KEY }], `server key "${serverKey}"`);
    assert.equal(meta.aiDescription, 'En katt på en kaj.');
    assert.deepEqual(await autoAnalysis(), { on: true, ownKey: true, key: 'workspace' });
  }
});

test('"Använd vår nyckel för automatisk bildanalys" is off by default, and only an owner or administrator changes it', { skip }, async () => {
  for (const who of ['owner', 'admin', 'editor'] as const) assert.equal((await autoAnalysis(who)).ownKey, false, `${who} reads the default`);
  const patch = (who: Who, value: unknown) => call(who, 'PATCH', `/workspaces/${ids.workspace}/settings`, { autoAnalyzeOwnKey: value });
  const refused = await patch('editor', true);
  assert.equal(refused.status, 403, refused.text);
  assert.equal(refused.json.code, 'admin_required');
  assert.equal((await autoAnalysis()).ownKey, false, 'an editor changed nothing');
  for (const bad of ['true', 1, null, 'yes', {}]) {
    const res = await patch('owner', bad);
    assert.equal(res.status, 400, `${JSON.stringify(bad)}: ${res.text}`);
    assert.equal(res.json.code, 'invalid_auto_analyze_own_key');
  }
  assert.equal((await autoAnalysis()).ownKey, false, 'a refused value changes nothing');
  assert.equal((await patch('admin', true)).status, 200, 'an administrator may');
  assert.equal((await autoAnalysis('editor')).ownKey, true, 'every member reads it');
  assert.equal((await patch('owner', false)).status, 200);
  assert.equal((await autoAnalysis()).ownKey, false);
  const rows = await db.select().from(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, vision.AUTO_ANALYZE_OWN_KEY)));
  assert.deepEqual(rows, [], 'off is stored as no row');
  // A settings change that does not name it leaves it alone.
  assert.equal((await patch('owner', true)).status, 200);
  assert.equal((await call('owner', 'PATCH', `/workspaces/${ids.workspace}/settings`, { name: 'Auto key' })).status, 200);
  assert.equal((await autoAnalysis()).ownKey, true);
});

test('analysis a user asks for is not this rule: it still runs on the workspace\'s key, else the server\'s', { skip }, async () => {
  process.env.OPENROUTER_API_KEY = SERVER_KEY;
  await vision.analyzeImage(PNG, ids.workspace);
  assert.deepEqual(asked, [{ host: 'openrouter.ai', key: WORKSPACE_KEY }]);
});
