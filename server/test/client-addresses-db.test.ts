/**
 * Addresses that come from a client, through the real routes, auth and policy
 * (lib/own-media.ts): every route that takes a media reference answers 404 `not_found`
 * (`what: "media"`, the field) for anything that is not one of the caller's own uploads, the
 * typed 400 `media_reference_refused` for an inline picture it does not take, and does nothing
 * else: no row, no job, no file, no call to a provider, no fetch. One of the caller's own files
 * (an asset of the workspace names it) is resolved to the file (also when given as an absolute
 * URL on the server's own host) and reaches the provider as bytes. Whose file it is, across
 * workspaces: test/own-media-access-db.test.ts.
 *
 * Also here: a custom model's endpoint (lib/outbound-address.ts).
 *
 * NO NETWORK. `fetch` to this test's own server passes; fal, a ComfyUI and a custom endpoint
 * are answered here; any other host fails the test. The name lookup is replaced. Keys are not
 * keys.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped.
 */
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';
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
// COMFYUI_WS_URL stays unset: with it the bridge connects by itself when it is loaded.
for (const name of ['COMFYUI_WS_URL', 'DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'PUBLIC_URL', 'API_URL', 'UPLOADS_ORIGINS', 'PORT', 'CUSTOM_MODEL_ALLOW_PRIVATE']) delete process.env[name];
const cwd = tempDir('client-addresses-test');
process.chdir(cwd);

// MARK: - Files: the server's own, and what must stay out of reach

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const uploads = path.join(cwd, 'uploads');
const outside = tempDir('client-addresses-outside');
fs.mkdirSync(path.join(uploads, 'user'), { recursive: true });
fs.mkdirSync(path.join(uploads, 'generated'), { recursive: true });
fs.writeFileSync(path.join(uploads, 'user', 'own.png'), PNG);
fs.writeFileSync(path.join(uploads, 'user', 'own.mp4'), 'not really a video: no route gets as far as reading it');
fs.writeFileSync(path.join(outside, 'secret.png'), PNG);
fs.symlinkSync(path.join(outside, 'secret.png'), path.join(uploads, 'user', 'link.png'));
fs.symlinkSync(outside, path.join(uploads, 'linkdir'));

// MARK: - The fakes

const RESULT_IMAGE = 'https://v3b.fal.media/files/b/11112222/IMAGEtoken.png';
const realFetch = globalThis.fetch;
/** Hosts a test reached that it must not: empty after every test. */
const outbound: string[] = [];
const seen: { method: string; host: string; path: string; body: any; redirect: unknown; form: FormData | null }[] = [];
let ownPort = 0;
let customAnswer: unknown = { data: [{ b64_json: PNG.toString('base64') }] };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = (async (input: any, init: any = {}) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const target = new URL(href);
  if (target.hostname === '127.0.0.1' && Number(target.port) === ownPort) return realFetch(input, init);
  const method = String(init.method ?? 'GET').toUpperCase();
  let body: any = null;
  if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
  const record = () => seen.push({ method, host: target.host, path: target.pathname, body, redirect: init.redirect, form: init.body instanceof FormData ? init.body : null });
  if (target.host === 'fal.run' && method === 'POST') { record(); return json({ images: [{ url: RESULT_IMAGE, width: 1, height: 1, content_type: 'image/png' }] }); }
  if (target.host === 'queue.fal.run' && method === 'POST') {
    record();
    const model = target.pathname.replace(/^\//, '');
    return json({ request_id: 'req-1', status_url: `https://queue.fal.run/${model}/requests/req-1/status`, response_url: `https://queue.fal.run/${model}/requests/req-1` });
  }
  if (target.host === 'queue.fal.run' && target.pathname.endsWith('/status')) { record(); return json({ status: 'COMPLETED' }); }
  if (target.host === 'queue.fal.run') { record(); return json({ image: { url: RESULT_IMAGE, width: 1, height: 1 }, video: { url: RESULT_IMAGE } }); }
  if (target.host === 'api.fal.ai') { record(); return json({ prices: [] }); }
  if (target.host === 'v3b.fal.media' && method === 'GET') { record(); return new Response(new Uint8Array(PNG), { status: 200, headers: { 'Content-Type': 'image/png' } }); }
  if (target.host === 'localhost:8188' && target.pathname === '/upload/image' && method === 'POST') { record(); return json({ name: 'flimmer-own.png', subfolder: '', type: 'input' }); }
  if (target.host === 'models.example' && method === 'POST') { record(); return json(customAnswer); }
  outbound.push(`${method} ${target.host}`);
  throw new Error(`a test tried to reach ${target.host}`);
}) as typeof fetch;

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js');
const { default: workflowRoutes } = await import('../src/routes/workflows.js');
const { default: upscaleRoutes } = await import('../src/routes/upscale.js');
const { default: world3dRoutes } = await import('../src/routes/world3d.js');
const { default: paletteRoutes } = await import('../src/routes/palette.js');
const { default: psdLinkRoutes } = await import('../src/routes/psd-link.js');
const { default: comfyuiRoutes } = await import('../src/routes/comfyui.js');
const { default: customModelRoutes } = await import('../src/routes/custom-models.js');
const { comfyuiBridge } = await import('../src/services/comfyui/bridge.js');
const { onPaidJobsChange, paidJobsRunning, resetPaidJobsForTests } = await import('../src/services/paid-jobs.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { replaceLookupForTests } = await import('../src/lib/outbound-address.js');
const { INLINE_IMAGE_LIMIT } = await import('../src/lib/own-media.js');

const restoreWait = replacePollWaitForTests(async () => {});
// A result's download and a custom endpoint go through `pinnedFetch`: answered by the fake above.
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch();
const looked: string[] = [];
const restoreLookup = replaceLookupForTests(async (host) => {
  looked.push(host);
  if (host === 'models.example') return [{ address: '93.184.216.34' }];
  if (host === 'loopback.example') return [{ address: '127.0.0.1' }];
  throw new Error('ENOTFOUND');
});

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), editor: randomUUID(), viewer: randomUUID(), workspace: randomUUID(), project: randomUUID() };
type Who = 'owner' | 'editor' | 'viewer';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@addresses.test` });

let base = '';
let server: http.Server | undefined;
/** Requests that reached the place a followed redirect would have led to. */
let forbiddenHits = 0;

async function call(who: Who, method: string, route: string, body?: unknown) {
  const res = await fetch(`${base}/api${route}`, {
    method,
    headers: { Authorization: `Bearer ${token(who)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json: parsed, text };
}

function paidJobsDone(): Promise<void> {
  if (paidJobsRunning() === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onPaidJobsChange((running) => { if (running === 0) { stop(); resolve(); } });
  });
}

const generationRows = () => db.select().from(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
const jobRows = () => db.select().from(S.asyncJobs).where(eq(S.asyncJobs.workspaceId, ids.workspace)).catch(() => []);
const assetRows = () => db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
const customRows = () => db.select().from(S.customModels).where(eq(S.customModels.workspaceId, ids.workspace));
const filesIn = (folder: string) => (fs.existsSync(path.join(uploads, folder)) ? listDir(path.join(uploads, folder)).sort() : []);

const consoleSaved = { log: console.log, warn: console.warn, error: console.error };

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'editor', 'viewer'] as const).map((who) => ({
    id: ids[who], email: `${who}-${run}@addresses.test`, passwordHash: 'x', name: `${who} of the test`,
  })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'addresses test', slug: `addresses-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.editor, role: 'editor' },
    { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'addresses', createdById: ids.owner });
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.editor, role: 'editor' },
    { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: 'api_key:fal', value: NOT_A_KEY });
  // The files are the workspace's: assets of its project name them (lib/upload-owners.ts).
  await db.insert(S.assets).values(['own.png', 'own.mp4', 'red.png'].map((file) => ({
    workspaceId: ids.workspace, projectId: ids.project, createdById: ids.owner, type: file.endsWith('.mp4') ? 'video' as const : 'image' as const,
    url: `/uploads/user/${file}`, filename: file, mimeType: file.endsWith('.mp4') ? 'video/mp4' : 'image/png', fileSize: 1,
  })));

  const app = express();
  app.use(express.json({ limit: '50mb' }));
  // What a followed redirect would reach. Nothing may.
  app.all('/forbidden-target', (_req, res) => { forbiddenHits += 1; res.json({ data: [{ b64_json: PNG.toString('base64') }] }); });
  app.all('/redirecting/v1/images/generations', (_req, res) => { res.redirect(307, '/forbidden-target'); });
  app.use('/api', requireAuth, policyMiddleware());   // as index.ts
  for (const routes of [generationRoutes, workflowRoutes, upscaleRoutes, world3dRoutes, paletteRoutes, psdLinkRoutes, comfyuiRoutes, customModelRoutes]) app.use('/api', routes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  ownPort = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${ownPort}`;
});

beforeEach(() => {
  outbound.length = 0; seen.length = 0; looked.length = 0; forbiddenHits = 0;
  customAnswer = { data: [{ b64_json: PNG.toString('base64') }] };
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
});

afterEach(() => {
  Object.assign(console, consoleSaved);
  if (skip) return;
  assert.deepEqual(outbound, [], 'nothing was sent to a host other than this test\'s own fakes');
});

after(async () => {
  restoreWait(); restoreLookup(); restorePinned();
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.asyncJobs).where(eq(S.asyncJobs.workspaceId, ids.workspace)).catch(() => undefined);
    await db.delete(S.generationLog).where(eq(S.generationLog.workspaceId, ids.workspace));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.customModels).where(eq(S.customModels.workspaceId, ids.workspace));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceSettings).where(eq(S.workspaceSettings.workspaceId, ids.workspace));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    for (const who of ['owner', 'editor', 'viewer'] as const) await db.delete(S.users).where(eq(S.users.id, ids[who]));
  }
  resetPaidJobsForTests();
  globalThis.fetch = realFetch;
  process.chdir(path.join(cwd, '..'));
  removeDir(cwd);
});

// MARK: - The routes and what must be refused

const inlinePng = `data:image/png;base64,${PNG.toString('base64')}`;

/** Every route that takes a media reference from a client: the body for a reference, and whether it takes inline pictures. */
const ROUTES: { name: string; route: string; field: string; inline: boolean; body: (ref: string) => Record<string, unknown> }[] = [
  { name: 'image generation (reference pictures)', route: '/ai/generate', field: 'referenceImageUrls[0]', inline: true,
    body: (ref) => ({ prompt: 'a lighthouse', model: 'fal-ai/flux/dev', width: 512, height: 512, referenceImageUrls: [ref], workspaceId: ids.workspace, projectId: ids.project }) },
  { name: 'video generation (source picture)', route: '/ai/generate-video', field: 'sourceImageUrl', inline: true,
    body: (ref) => ({ prompt: 'the sea moves', model: 'fal-ai/kling-video/v1/standard/image-to-video', sourceImageUrl: ref, width: 1280, height: 720, workspaceId: ids.workspace, projectId: ids.project }) },
  { name: 'lip sync (the video)', route: '/ai/generate-lipsync', field: 'videoUrl', inline: false,
    body: (ref) => ({ videoUrl: ref, audioSource: 'video', shotStartTime: 0, shotDuration: 2, model: 'fal-ai/sync-lipsync', workspaceId: ids.workspace, projectId: ids.project }) },
  { name: 'upscaling', route: '/ai/upscale', field: 'imageUrl', inline: true,
    body: (ref) => ({ imageUrl: ref, scale: 2, workspaceId: ids.workspace, projectId: ids.project }) },
  { name: 'quick actions (source picture)', route: '/workflows/execute', field: 'sourceImageUrl', inline: true,
    body: (ref) => ({ type: 'scene_coverage', sourcePrompt: 'a harbour', sourceImageUrl: ref, numVariants: 2, workspaceId: ids.workspace, projectId: ids.project }) },
  { name: '3D world from a picture', route: '/world3d/generate', field: 'imageUrls[0]', inline: false,
    body: (ref) => ({ imageUrls: [ref], workspaceId: ids.workspace, projectId: ids.project }) },
  { name: 'palette from a picture', route: '/palette/extract', field: 'imageUrl', inline: false,
    body: (ref) => ({ imageUrl: ref, numColors: 3 }) },
  { name: 'Photoshop link', route: '/psd-link/send', field: 'imageUrl', inline: false,
    body: (ref) => ({ nodeId: 'node-1', imageUrl: ref, workspaceId: ids.workspace }) },
  { name: 'ComfyUI', route: '/comfyui/send', field: 'imageUrl', inline: false,
    body: (ref) => ({ imageUrl: ref, nodeId: 'node-1', workspaceId: ids.workspace }) },
];

/** What a client must not be able to point the server, ffmpeg or a provider at. */
const refusedReferences = (): Record<string, string> => ({
  'a file: URL': 'file:///etc/passwd',
  'a file: URL of an upload': `file://${path.join(uploads, 'user', 'own.png')}`,
  'an absolute path outside uploads': '/etc/passwd',
  'an absolute path to the uploads folder on disk': path.join(uploads, 'user', 'own.png'),
  '..': '/uploads/../../etc/passwd',
  '.. after a folder': '/uploads/user/../../outside/secret.png',
  'encoded traversal (%2e%2e)': '/uploads/%2e%2e/%2e%2e/etc/passwd',
  'encoded traversal (%2f)': '/uploads/..%2f..%2fetc%2fpasswd',
  'encoded traversal on the server\'s own address': `${base}/uploads/%2e%2e/%2e%2e/etc/passwd`,
  'a backslash': '/uploads\\..\\..\\etc\\passwd',
  'a symlink out of uploads': '/uploads/user/link.png',
  'a symlinked folder out of uploads': '/uploads/linkdir/secret.png',
  // Loopback is the server's own (lib/own-address.ts), but only for a file under /uploads/.
  'loopback, not under uploads': 'http://127.0.0.1/a.png',
  'localhost on the old port, not under uploads': 'http://localhost:3001/etc/passwd',
  '[::1], another service': 'http://[::1]:8188/view?filename=x.png',
  'loopback with traversal': 'http://localhost:3001/uploads/../../etc/passwd',
  'loopback with encoded traversal': 'http://localhost:3001/uploads/%2e%2e/%2e%2e/etc/passwd',
  'loopback with user info': 'http://user:pw@localhost:3001/uploads/user/own.png',
  'loopback, a file that is not there': 'http://localhost:3001/uploads/user/missing.png',
  '10/8': 'http://10.0.0.5/a.png',
  '172.16/12': 'http://172.16.0.9/a.png',
  '192.168/16': 'http://192.168.1.1/a.png',
  'link-local': 'http://169.254.7.7/a.png',
  'the cloud metadata address': 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
  'a hostname that resolves to loopback': 'http://loopback.example/uploads/user/own.png',
  'a public address': 'https://example.com/a.png',
  'a public address that looks like an upload (and could redirect anywhere)': 'https://redirect.example/uploads/user/own.png',
  'the server\'s uploads on another host': 'http://flimmer.example/uploads/user/own.png',
  'the server\'s host as a user name': `http://127.0.0.1:${ownPort}@evil.example/uploads/user/own.png`,
  'ffmpeg\'s concat protocol': `concat:${path.join(uploads, 'user', 'own.mp4')}|/etc/passwd`,
  'ffmpeg\'s subfile protocol': 'subfile,,start,0,end,100,,:/etc/passwd',
  'an inline page': 'data:text/html;base64,PGI+aGk8L2I+',
  'an inline picture that is too large': `data:image/png;base64,${'A'.repeat(Math.ceil(INLINE_IMAGE_LIMIT / 3) * 4 + 400)}`,
  'a file that is not there': '/uploads/user/missing.png',
});

for (const target of ROUTES) {
  test(`${target.name}: anything but one of the caller's own uploads is the one 404 (an inline picture it does not take a typed 400), and nothing else happens`, { skip }, async () => {
    const before = { generated: filesIn('generated'), watch: filesIn('psd-link'), assets: (await assetRows()).length };
    const references = refusedReferences();
    if (!target.inline) references['an inline picture, where none is taken'] = inlinePng;
    const missing = await call('editor', 'POST', target.route, target.body('/uploads/user/missing.png'));
    for (const [what, ref] of Object.entries(references)) {
      const res = await call('editor', 'POST', target.route, target.body(ref));
      if (ref.startsWith('data:')) {
        assert.equal(res.status, 400, `${what}: ${res.text.slice(0, 200)}`);
        assert.equal(res.json?.code, 'media_reference_refused', `${what}: ${res.text.slice(0, 200)}`);
        assert.ok(typeof res.json.reason === 'string' && res.json.reason.length > 0, what);
      } else {
        // The same answer as a file that is not there (lib/own-media.ts).
        assert.equal(res.status, 404, `${what}: ${res.text.slice(0, 200)}`);
        assert.deepEqual([res.json?.code, res.json?.what], ['not_found', 'media'], `${what}: ${res.text.slice(0, 200)}`);
        assert.equal(res.text, missing.text, what);
      }
      assert.equal(res.json.field, target.field, what);
      // The reference is not repeated (it may be a picture, or hold a token).
      if (ref.length > 12) assert.ok(!res.text.includes(ref.slice(0, 40)), `${what}: the answer repeats the reference`);
    }
    await paidJobsDone();
    assert.deepEqual(seen, [], 'no provider, no ComfyUI, no download');
    assert.deepEqual(looked, [], 'no name was looked up');
    assert.equal(paidJobsRunning(), 0);
    assert.deepEqual(await generationRows(), [], 'no generation row');
    assert.deepEqual(await jobRows(), [], 'no job');
    assert.equal((await assetRows()).length, before.assets, 'no asset');
    assert.deepEqual(filesIn('generated'), before.generated, 'nothing was cut, converted or downloaded');
    assert.deepEqual(filesIn('psd-link'), before.watch, 'nothing was written for Photoshop');
  });
}

test('a viewer reaches none of the generating routes: 403 before the reference is looked at', { skip }, async () => {
  for (const target of ROUTES.filter((r) => r.route !== '/palette/extract')) {
    const res = await call('viewer', 'POST', target.route, target.body('http://169.254.169.254/latest/meta-data/'));
    assert.equal(res.status, 403, `${target.route}: ${res.text.slice(0, 200)}`);
  }
  // The palette is open to every signed-in user (it reads a picture and answers colours): the rule is the same there.
  const palette = await call('viewer', 'POST', '/palette/extract', { imageUrl: 'http://169.254.169.254/latest/meta-data/' });
  assert.deepEqual([palette.status, palette.json?.code], [404, 'not_found']);
  assert.deepEqual(seen, []);
});

// MARK: - The server's own files: resolved, and sent as bytes

test('the server\'s own upload, as a path or as an absolute URL on the server\'s own host, is read from disk and reaches fal as bytes', { skip }, async () => {
  // The forms in a library made while the server stored absolute addresses: the old port, any
  // loopback name. They are the same file, read from disk, and never fetched (any request to
  // another port than this test's own server fails the test).
  const stored = [
    'http://localhost:3001/uploads/user/own.png', `http://127.0.0.1:${ownPort + 1}/uploads/user/own.png`,
    'http://localhost/uploads/user/own.png', 'http://[::1]:3001/uploads/user/own.png',
  ];
  for (const ref of ['/uploads/user/own.png', `${base}/uploads/user/own.png`, ...stored, inlinePng]) {
    seen.length = 0;
    const res = await call('editor', 'POST', '/ai/generate', ROUTES[0].body(ref));
    assert.equal(res.status, 200, res.text);
    await paidJobsDone();
    const submit = seen.find((s) => s.host === 'fal.run');
    assert.ok(submit, `fal was called for ${ref.slice(0, 40)}`);
    assert.match(submit.body.image_url, /^data:image\/(jpeg|png);base64,/, 'bytes, not an address');
    assert.ok(!JSON.stringify(submit.body).includes('/uploads/'), 'no address of this server in what fal is sent');
    assert.ok(!seen.some((s) => s.host.startsWith('127.0.0.1')), 'the server did not fetch its own upload over HTTP');
  }
});

test('upscaling, video and quick actions send the picture as bytes too', { skip }, async () => {
  const upscale = await call('editor', 'POST', '/ai/upscale', ROUTES[3].body(`${base}/uploads/user/own.png`));
  assert.equal(upscale.status, 200, upscale.text);
  await paidJobsDone();
  assert.equal(seen.find((s) => s.host === 'queue.fal.run' && s.method === 'POST')?.body.image_url, inlinePng, 'the file\'s own bytes');

  seen.length = 0;
  const video = await call('editor', 'POST', '/ai/generate-video', ROUTES[1].body(`${base}/uploads/user/own.png`));
  assert.equal(video.status, 200, video.text);
  await paidJobsDone();
  assert.match(seen.find((s) => s.host === 'queue.fal.run' && s.method === 'POST')?.body.image_url ?? '', /^data:image\/jpeg;base64,/);

  seen.length = 0;
  const quick = await call('editor', 'POST', '/workflows/execute', ROUTES[4].body('/uploads/user/own.png'));
  assert.equal(quick.status, 200, quick.text);
  await paidJobsDone();
  const steps = seen.filter((s) => s.host === 'fal.run');
  assert.equal(steps.length, 2);
  for (const step of steps) assert.match(step.body.image_url, /^data:image\/jpeg;base64,/);

  for (const sent of seen) assert.ok(!JSON.stringify(sent.body ?? '').includes('127.0.0.1'), 'no address of this server went to a provider');
});

test('the palette reads the server\'s own file; ComfyUI is given bytes through its upload, never an address', { skip }, async () => {
  // A picture with something to see in it (the 1×1 one is transparent).
  const { default: sharp } = await import('sharp');
  await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toFile(path.join(uploads, 'user', 'red.png'));
  const palette = await call('viewer', 'POST', '/palette/extract', { imageUrl: `${base}/uploads/user/red.png`, numColors: 2 });
  assert.equal(palette.status, 200, palette.text);
  assert.ok(Array.isArray(palette.json.colors));

  // Not connected: the reference is still judged first (the matrix above), and one of the server's own is then told so.
  const send = await call('editor', 'POST', '/comfyui/send', ROUTES[8].body('/uploads/user/own.png'));
  assert.deepEqual([send.status, send.json?.error], [400, 'ComfyUI is not connected']);
  assert.deepEqual(seen, []);

  const name = await comfyuiBridge.uploadImage({ data: PNG, filename: 'flimmer-own.png', contentType: 'image/png' });
  assert.equal(name, 'flimmer-own.png');
  const upload = seen.find((s) => s.host === 'localhost:8188');
  assert.ok(upload?.form, 'a multipart upload');
  const part = upload.form.get('image') as File;
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), PNG);
});

// MARK: - ComfyUI: who may change the bridge, and who may queue a workflow

test('the shared ComfyUI bridge is changed only by a server administrator; without SERVER_ADMIN_EMAILS, by nobody through the API', { skip }, async () => {
  // The bridge itself is not exercised: what it was asked to do is recorded.
  const asked: string[] = [];
  const real = { connect: comfyuiBridge.connect, disconnect: comfyuiBridge.disconnect };
  comfyuiBridge.connect = (async (url?: string) => { asked.push(`connect ${url ?? '(the configured address)'}`); }) as typeof comfyuiBridge.connect;
  comfyuiBridge.disconnect = (() => { asked.push('disconnect'); }) as typeof comfyuiBridge.disconnect;
  const before = { admins: process.env.SERVER_ADMIN_EMAILS, hosts: process.env.COMFYUI_ALLOWED_HOSTS };
  delete process.env.COMFYUI_ALLOWED_HOSTS;
  const here = { url: 'ws://localhost:8188/ws' };
  try {
    // No administrators named: nobody, not even the owner of a workspace (every user owns one).
    delete process.env.SERVER_ADMIN_EMAILS;
    for (const who of ['owner', 'editor', 'viewer'] as const) {
      for (const [route, body] of [['/comfyui/connect', here], ['/comfyui/disconnect', undefined]] as const) {
        const res = await call(who, 'POST', route, body);
        assert.deepEqual([res.status, res.json?.code, res.json?.reason], [403, 'server_admin_required', 'no_server_admins'], `${who} ${route}`);
        assert.match(res.json.error, /SERVER_ADMIN_EMAILS is not set/);
      }
      const status = await call(who, 'GET', '/comfyui/status');
      assert.deepEqual([status.status, status.json.data.canChange, status.json.data.changeRefusal], [200, false, 'no_server_admins'], who);
    }
    process.env.SERVER_ADMIN_EMAILS = '   ,  ';   // nothing but separators is "not set"
    assert.equal((await call('owner', 'POST', '/comfyui/connect', here)).json?.reason, 'no_server_admins');
    assert.deepEqual(asked, []);

    // The editor of this workspace is the server's administrator (the address in another case):
    // the role in a workspace has nothing to do with it.
    process.env.SERVER_ADMIN_EMAILS = `someone-else@addresses.test, EDITOR-${run}@Addresses.Test`;
    for (const who of ['owner', 'viewer'] as const) {
      for (const [route, body] of [['/comfyui/connect', here], ['/comfyui/disconnect', undefined]] as const) {
        const res = await call(who, 'POST', route, body);
        assert.deepEqual([res.status, res.json?.code, res.json?.reason], [403, 'server_admin_required', 'not_server_admin'], `${who} ${route}`);
      }
      const status = await call(who, 'GET', '/comfyui/status');
      assert.deepEqual([status.json.data.canChange, status.json.data.changeRefusal], [false, 'not_server_admin'], who);
    }
    assert.deepEqual(asked, []);
    const status = await call('editor', 'GET', '/comfyui/status');
    assert.deepEqual([status.json.data.canChange, status.json.data.changeRefusal], [true, null]);
    assert.equal((await call('editor', 'POST', '/comfyui/connect', here)).status, 200);
    assert.equal((await call('editor', 'POST', '/comfyui/connect', {})).status, 200);
    assert.equal((await call('editor', 'POST', '/comfyui/disconnect')).status, 200);
    assert.deepEqual(asked, ['connect ws://localhost:8188/ws', 'connect (the configured address)', 'disconnect']);
    // The allowed hosts hold for an administrator too.
    for (const url of ['ws://10.0.0.5:8188/ws', 'ws://comfy.example/ws', 'http://localhost:8188/ws']) {
      const res = await call('editor', 'POST', '/comfyui/connect', { url });
      assert.equal(res.status, 400, url);
    }
    assert.equal(asked.length, 3);
  } finally {
    Object.assign(comfyuiBridge, real);
    if (before.admins === undefined) delete process.env.SERVER_ADMIN_EMAILS; else process.env.SERVER_ADMIN_EMAILS = before.admins;
    if (before.hosts !== undefined) process.env.COMFYUI_ALLOWED_HOSTS = before.hosts;
  }
});

test('a raw ComfyUI workflow is queued, sent or saved only by an owner, admin or editor of the workspace', { skip }, async () => {
  const workflow = { '1': { class_type: 'LoadImage', inputs: { image: '/etc/passwd' } } };
  const outsider = generateAccessToken({ userId: randomUUID(), email: `outsider-${run}@addresses.test` });
  const asOutsider = async (route: string, body: unknown) => (await fetch(`${base}/api${route}`, {
    method: 'POST', headers: { Authorization: `Bearer ${outsider}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).status;
  const queued: unknown[] = [];
  const realQueue = comfyuiBridge.queuePrompt;
  comfyuiBridge.queuePrompt = (async (...args: unknown[]) => { queued.push(args); throw new Error('not reached in this test'); }) as any;
  try {
    const requests: [string, unknown][] = [
      ['/comfyui/queue', { workflow, workspaceId: ids.workspace }],
      ['/comfyui/send', { imageUrl: '/uploads/user/own.png', nodeId: 'n1', workspaceId: ids.workspace, workflowJson: workflow }],
      ['/comfyui/workflows', { workspaceId: ids.workspace, name: 'raw', workflow }],
    ];
    for (const [route, body] of requests) {
      const viewer = await call('viewer', 'POST', route, body);
      assert.equal(viewer.status, 403, `a viewer: ${route}`);
      assert.match(viewer.json.error, /viewer/, 'the refusal names the role');
      assert.equal(await asOutsider(route, body), 404, `someone outside the workspace (no role: the 404 of a workspace that does not exist): ${route}`);
      // Without a workspace there is nothing to be a member of: refused, not let through.
      const { workspaceId: _dropped, ...withoutWorkspace } = body as Record<string, unknown>;
      assert.notEqual((await call('viewer', 'POST', route, withoutWorkspace)).status, 200, `no workspace: ${route}`);
    }
    // An editor gets past the policy: the answer is the route's own (ComfyUI is not connected here).
    const queue = await call('editor', 'POST', '/comfyui/queue', requests[0][1]);
    assert.deepEqual([queue.status, queue.json?.error], [400, 'ComfyUI is not connected']);
    const send = await call('editor', 'POST', '/comfyui/send', requests[1][1]);
    assert.deepEqual([send.status, send.json?.error], [400, 'ComfyUI is not connected']);
    assert.deepEqual(queued, [], 'nothing reached the bridge');
    assert.deepEqual(seen, []);
  } finally { comfyuiBridge.queuePrompt = realQueue; }
});

// MARK: - A custom model's endpoint

const customModel = (baseUrl: string) => ({ name: 'Own endpoint', modelId: 'some-image-model', baseUrl, apiKey: 'not-a-key-custom-0123456789' });

test('a custom model: only an owner or admin registers one, and not at this machine or a private network', { skip }, async () => {
  const route = `/workspaces/${ids.workspace}/custom-models`;
  for (const who of ['editor', 'viewer'] as const) assert.equal((await call(who, 'POST', route, customModel('https://models.example/v1'))).status, 403, who);
  for (const address of [
    'http://127.0.0.1:11434/v1', 'http://localhost:1234/v1', 'http://[::1]:8000/v1', 'http://10.0.0.5/v1', 'http://172.16.3.4/v1', 'http://192.168.1.10/v1',
    'http://169.254.169.254/latest/meta-data', 'https://loopback.example/v1', `${base}/redirecting/v1`,
  ]) {
    const res = await call('owner', 'POST', route, customModel(address));
    assert.deepEqual([res.status, res.json?.code], [400, 'endpoint_not_allowed'], `${address}: ${res.text}`);
  }
  assert.deepEqual(await customRows(), []);
  const ok = await call('owner', 'POST', route, customModel('https://models.example/v1'));
  assert.equal(ok.status, 201, ok.text);
  assert.deepEqual(seen, [], 'registering calls nothing');
});

test('a custom model is called without following redirects, and an address in its answer is held to the same rule', { skip }, async () => {
  const [registered] = await customRows();
  assert.ok(registered, 'the model the test before registered');
  const generate = (model: string) => call('editor', 'POST', '/ai/generate', { prompt: 'a lighthouse', model, width: 512, height: 512, workspaceId: ids.workspace, projectId: ids.project });
  const lastRow = async () => (await generationRows()).sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))[0];

  // The endpoint answers with the picture's bytes: stored.
  let res = await generate(`custom/${registered.id}`);
  assert.equal(res.status, 200, res.text);
  await paidJobsDone();
  const sent = seen.find((s) => s.host === 'models.example');
  assert.ok(sent);
  assert.equal(sent.redirect, 'manual', 'a redirect is handed back to pinnedFetch, which does not follow one for an endpoint');
  assert.equal((await lastRow()).status, 'completed', (await lastRow()).error ?? '');

  // The endpoint answers with an address on the server's own network: not fetched, the job fails.
  for (const address of ['http://169.254.169.254/latest/meta-data/x.png', 'http://127.0.0.1:9/x.png', 'http://loopback.example/x.png', 'file:///etc/passwd']) {
    customAnswer = { data: [{ url: address }] };
    res = await generate(`custom/${registered.id}`);
    assert.equal(res.status, 200, res.text);
    await paidJobsDone();
    assert.equal((await lastRow()).status, 'failed', address);
  }

  // A model registered before this rule, at an address that is no longer allowed: never called.
  const [old] = await db.insert(S.customModels).values({ workspaceId: ids.workspace, ...customModel('http://127.0.0.1:9/v1') }).returning();
  seen.length = 0;
  res = await generate(`custom/${old.id}`);
  assert.equal(res.status, 200, res.text);
  await paidJobsDone();
  assert.equal((await lastRow()).status, 'failed');
  assert.deepEqual(seen, []);

  // With the operator's switch a private endpoint is called, and its redirect is still not followed.
  process.env.CUSTOM_MODEL_ALLOW_PRIVATE = 'true';
  try {
    const [redirecting] = await db.insert(S.customModels).values({ workspaceId: ids.workspace, ...customModel(`${base}/redirecting/v1`) }).returning();
    res = await generate(`custom/${redirecting.id}`);
    assert.equal(res.status, 200, res.text);
    await paidJobsDone();
    assert.equal((await lastRow()).status, 'failed');
    assert.equal(forbiddenHits, 0, 'the redirect was not followed');
  } finally { delete process.env.CUSTOM_MODEL_ALLOW_PRIVATE; }
});
