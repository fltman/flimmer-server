/**
 * A MEDIA REFERENCE IN A REQUEST IS ONE OF THE CALLER'S OWN FILES (lib/own-media.ts,
 * lib/upload-owners.ts). Before, `ownMediaFile`/`readOwnMedia` took any file
 * in the uploads folder by its path: a signed-in user of one workspace who knew the path of
 * another workspace's picture could have it read, analysed, copied to the Photoshop folder or
 * sent to a provider, by every route that takes a reference.
 *
 * Two workspaces, each with its own user and a real uploaded file. Through the real routers
 * behind the real auth, policy and error handler, on the real database (PGlite):
 *
 *  - EVERY request field that names a media file (the list `ROUTES`, the same as
 *    test/own-media-callers.test.ts' `CALLS`): the outsider's request with the other
 *    workspace's real path, in every form (relative, absolute on this server, the old
 *    `localhost:3001` form, with a query) is 404, byte for byte the same answer (status,
 *    headers but the date, body) as for a file that is not there; and nothing happened: the
 *    disk was not asked about the file (every `fs` reader is watched), no file was written or
 *    copied, no row was made, nothing was sent anywhere. The owner's own request gets past the
 *    check (the file is read, and the route answers what it answers next: the key that is not
 *    there, the model that is not one, ComfyUI not connected, or 200).
 *  - The path attacks on every field, as the owner of the files (so that only the path rules
 *    decide): `..`, `%2e%2e`, `%2E%2E%2F`, double slashes, a link inside uploads that points out
 *    of it (a row of the owner names it), an absolute path, a `file:` URL, a full URL on another
 *    host, a query or fragment trick, a file that is not there and one a row names but is gone:
 *    all the same 404.
 *  - The registry: for every table in `FILE_REFERENCES`, a row of it makes the file reachable
 *    for whom the visibility rule says and nobody else (an editor outside the project, another workspace); a
 *    row of no project for its maker; a 3D model for the workspace; an avatar for whoever shares
 *    a workspace; script-chat attachments for nobody; the old absolute form and a JSON value
 *    match; `a.png` does not match `a.png2`; a project in the trash; a member removed is out
 *    at once.
 *
 * NO PAID PROVIDER IS REACHED: the provider transport and `fetch` are replaced by tripwires that
 * fail the test, the name lookup and every socket off this machine are refused
 * (helpers/no-network), no key is configured, and the generating routes get a model name that is
 * no model. No request sends allowPaid.
 *
 * Needs a SEPARATE test database (never `videoproducer`); with DB_DRIVER=pglite it is the
 * embedded one. Without it these tests are skipped.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';
import { forbidNetwork } from './helpers/no-network.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const FAKE_MODEL = 'test/not-a-model';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '', HEDRA_API_KEY: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', ANTHROPIC_API_KEY: '', XAI_API_KEY: '', BERGET_API_KEY: '', GRUNDEN_API_KEY: '',
  AUTO_ANALYZE_UPLOADS: '', LLM_PROVIDER: '', LLM_MODEL: '',
});
for (const name of ['COMFYUI_WS_URL', 'DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'PUBLIC_URL', 'API_URL', 'UPLOADS_ORIGINS', 'PORT', 'PSD_LINK_DIR', 'SERVER_ADMIN_EMAILS']) delete process.env[name];
const cwd = tempDir('own-media-access-test');
process.chdir(cwd);
const network = forbidNetwork();

// MARK: - Tripwires: nothing leaves the process

/** Everything that tried to go out. Empty at the end of every test. */
const outbound: string[] = [];
let ownPort = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const target = new URL(href);
  if (target.hostname === '127.0.0.1' && Number(target.port) === ownPort) return realFetch(input, init);
  outbound.push(`fetch ${target.host}`);
  throw new Error(`a test tried to reach ${target.host}`);
}) as typeof fetch;

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { replaceProviderTransportForTests } = await import('../src/lib/provider-hosts.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js');
const { default: workflowRoutes } = await import('../src/routes/workflows.js');
const { default: upscaleRoutes } = await import('../src/routes/upscale.js');
const { default: world3dRoutes } = await import('../src/routes/world3d.js');
const { default: paletteRoutes } = await import('../src/routes/palette.js');
const { default: psdLinkRoutes } = await import('../src/routes/psd-link.js');
const { default: comfyuiRoutes } = await import('../src/routes/comfyui.js');
const { LIPSYNC_MODELS } = await import('../src/lib/lipsync-models.js');
const { PORTRAIT_MODELS } = await import('../src/routes/generation/portrait.js');
const { FILE_REFERENCES } = await import('../src/lib/file-references.js');
const { UPLOAD_OWNERS, reachesUpload, uploadOwners, namesUpload } = await import('../src/lib/upload-owners.js');
const { resetPaidJobsForTests, paidJobsRunning } = await import('../src/services/paid-jobs.js');

const undoTransport = replaceProviderTransportForTests(async (address) => {
  outbound.push(`provider ${address}`);
  throw new Error('a test reached a provider');
});

// MARK: - Files

const { default: sharp } = await import('sharp');
const uploads = path.join(cwd, 'uploads');
const outside = tempDir('own-media-access-outside');
fs.mkdirSync(path.join(uploads, 'user'), { recursive: true });
fs.mkdirSync(path.join(uploads, 'psd-link'), { recursive: true });   // the Photoshop folder (the watcher makes it when it starts)
const name = (ext: string) => `${randomUUID()}.${ext}`;
/** Alice's (workspace A): a real picture and a film; Bob's (workspace B): a picture. */
const files = { aPng: name('png'), aMp4: name('mp4'), bPng: name('png'), link: name('png'), gone: name('png'), linkDir: `dir-${randomUUID()}` };
const at = (file: string) => `/uploads/user/${file}`;
const picture = (r: number) => sharp({ create: { width: 8, height: 8, channels: 3, background: { r, g: 60, b: 40 } } }).png().toBuffer();
fs.writeFileSync(path.join(uploads, 'user', files.aPng), await picture(200));
fs.writeFileSync(path.join(uploads, 'user', files.aMp4), 'a film: no route gets as far as decoding it');
fs.writeFileSync(path.join(uploads, 'user', files.bPng), await picture(20));
fs.writeFileSync(path.join(outside, 'secret.png'), await picture(90));
// A link inside uploads that leads out of it, and a folder that does (rows of Alice name both).
fs.symlinkSync(path.join(outside, 'secret.png'), path.join(uploads, 'user', files.link));
fs.symlinkSync(outside, path.join(uploads, 'user', files.linkDir));

/** Every file under uploads with its size: what a request may not have added or changed. */
const uploadsTree = () => listDir(uploads, { recursive: true }).sort().map((rel) => {
  const full = path.join(uploads, rel);
  const st = fs.lstatSync(full);
  return `${rel} ${st.isFile() ? st.size : st.isSymbolicLink() ? 'link' : 'dir'}`;
});

// MARK: - The disk, watched: who asks about Alice's files

const watched = [files.aPng, files.aMp4, files.link, files.gone, files.linkDir, 'secret.png'];
const touched: string[] = [];
const FS_READERS = ['readFileSync', 'readFile', 'statSync', 'stat', 'lstatSync', 'lstat', 'realpathSync', 'realpath', 'openSync', 'open',
  'existsSync', 'exists', 'accessSync', 'access', 'copyFileSync', 'copyFile', 'createReadStream', 'readlinkSync', 'cpSync'] as const;
const PROMISE_READERS = ['readFile', 'stat', 'lstat', 'realpath', 'open', 'access', 'copyFile', 'readlink', 'cp'] as const;
function watchDisk(): () => void {
  const note = (target: unknown) => {
    const text = typeof target === 'string' ? target : target instanceof URL ? target.pathname : Buffer.isBuffer(target) ? target.toString() : '';
    if (watched.some((w) => text.includes(w))) touched.push(text);
  };
  const undo: (() => void)[] = [];
  const wrap = (holder: any, key: string) => {
    const real = holder[key];
    if (typeof real !== 'function') return;
    const wrapped: any = function (this: unknown, ...args: unknown[]) { note(args[0]); return real.apply(this, args); };
    if (typeof real.native === 'function') wrapped.native = function (this: unknown, ...args: unknown[]) { note(args[0]); return real.native.apply(this, args); };
    holder[key] = wrapped;
    undo.push(() => { holder[key] = real; });
  };
  for (const key of FS_READERS) wrap(fs, key);
  for (const key of PROMISE_READERS) wrap(fs.promises, key);
  syncBuiltinESMExports();
  return () => { for (const u of undo.reverse()) u(); syncBuiltinESMExports(); };
}

// MARK: - Fixture: two workspaces, and in A the roles the visibility rule tells apart

const run = randomUUID().slice(0, 8);
const U = { alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), dave: randomUUID(), erin: randomUUID(), frank: randomUUID() };
type Person = keyof typeof U;
const W = { a: randomUUID(), b: randomUUID() };
const P = { a: randomUUID(), b: randomUUID(), trash: randomUUID() };
const T = { a: randomUUID(), b: randomUUID() };
/** Alice owns A and its project; Carol is an editor of A outside the project; Dave an admin of A; Erin an editor of A in the project. Bob owns B; Frank is a viewer of B. */
const who = {
  alice: { user: U.alice, workspace: W.a, project: P.a, track: T.a, ownPng: at(files.aPng) },
  bob: { user: U.bob, workspace: W.b, project: P.b, track: T.b, ownPng: at(files.bPng) },
};
type Side = typeof who.alice;
const token = (p: Person) => generateAccessToken({ userId: U[p], email: `${p}-${run}@own-media.test` });

let base = '';
let server: http.Server | undefined;

interface Answer { status: number; text: string; json: any; fingerprint: string }
async function call(p: Person, route: string, body: unknown): Promise<Answer> {
  const res = await fetch(`${base}/api${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token(p)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const headers = [...res.headers.entries()].filter(([k]) => k !== 'date').map(([k, v]) => `${k}: ${v}`).sort();
  return { status: res.status, text, json, fingerprint: [res.status, ...headers, text].join('\n') };
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((Object.keys(U) as Person[]).map((p) => ({ id: U[p], email: `${p}-${run}@own-media.test`, passwordHash: 'x', name: p })));
  await db.insert(S.workspaces).values([
    { id: W.a, name: 'A', slug: `own-media-a-${run}`, ownerId: U.alice },
    { id: W.b, name: 'B', slug: `own-media-b-${run}`, ownerId: U.bob },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: W.a, userId: U.alice, role: 'owner' }, { workspaceId: W.a, userId: U.carol, role: 'editor' },
    { workspaceId: W.a, userId: U.dave, role: 'admin' }, { workspaceId: W.a, userId: U.erin, role: 'editor' },
    { workspaceId: W.b, userId: U.bob, role: 'owner' }, { workspaceId: W.b, userId: U.frank, role: 'viewer' },
  ]);
  await db.insert(S.projects).values([
    { id: P.a, workspaceId: W.a, name: 'A film', createdById: U.alice },
    { id: P.b, workspaceId: W.b, name: 'B film', createdById: U.bob },
    { id: P.trash, workspaceId: W.a, name: 'In the trash', createdById: U.alice, deletedAt: new Date() },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: P.a, userId: U.alice, role: 'owner' }, { projectId: P.a, userId: U.erin, role: 'editor' },
    { projectId: P.b, userId: U.bob, role: 'owner' },
    { projectId: P.trash, userId: U.alice, role: 'owner' }, { projectId: P.trash, userId: U.erin, role: 'editor' },
  ]);
  // A sound in each project: the talking portrait's policy wants one of the caller's own.
  await db.insert(S.audioTracks).values([
    { id: T.a, projectId: P.a, filename: 'a.wav', originalName: 'a.wav', url: '/uploads/audio/a.wav' },
    { id: T.b, projectId: P.b, filename: 'b.wav', originalName: 'b.wav', url: '/uploads/audio/b.wav' },
  ]);
  // The files as uploads leave them: an asset of the project. The link and the gone file too.
  const asset = (workspaceId: string, projectId: string, createdById: string, file: string, type: 'image' | 'video' = 'image') => ({
    workspaceId, projectId, createdById, type, url: at(file), filename: file, mimeType: type === 'image' ? 'image/png' : 'video/mp4', fileSize: 1,
  });
  await db.insert(S.assets).values([
    asset(W.a, P.a, U.alice, files.aPng), asset(W.a, P.a, U.alice, files.aMp4, 'video'), asset(W.b, P.b, U.bob, files.bPng),
    asset(W.a, P.a, U.alice, files.link), asset(W.a, P.a, U.alice, files.gone), asset(W.a, P.a, U.alice, `${files.linkDir}/secret.png`),
  ]);

  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use('/api', requireAuth, policyMiddleware());   // as index.ts
  for (const routes of [generationRoutes, workflowRoutes, upscaleRoutes, world3dRoutes, paletteRoutes, psdLinkRoutes, comfyuiRoutes]) app.use('/api', routes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  ownPort = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${ownPort}`;
});

const consoleSaved = { log: console.log, warn: console.warn, error: console.error };
const quiet = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
const loud = () => Object.assign(console, consoleSaved);

after(async () => {
  undoTransport();
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    const ws = [W.a, W.b];
    await db.delete(S.asyncJobs).where(inArray(S.asyncJobs.workspaceId, ws)).catch(() => undefined);
    await db.delete(S.generationLog).where(inArray(S.generationLog.workspaceId, ws)).catch(() => undefined);
    await db.delete(S.promptHistory).where(inArray(S.promptHistory.workspaceId, ws)).catch(() => undefined);
    await db.delete(S.world3dModels).where(inArray(S.world3dModels.workspaceId, ws)).catch(() => undefined);
    await db.delete(S.assets).where(inArray(S.assets.workspaceId, ws));
    await db.delete(S.voiceovers).where(eq(S.voiceovers.projectId, P.a)).catch(() => undefined);
    await db.delete(S.referencePins).where(eq(S.referencePins.projectId, P.a)).catch(() => undefined);
    await db.delete(S.projects).where(inArray(S.projects.id, [P.a, P.b, P.trash]));
    await db.delete(S.workspaceMembers).where(inArray(S.workspaceMembers.workspaceId, ws));
    await db.delete(S.workspaces).where(inArray(S.workspaces.id, ws));
    await db.delete(S.users).where(inArray(S.users.id, Object.values(U)));
  }
  resetPaidJobsForTests();
  globalThis.fetch = realFetch;
  network.restore();
  process.chdir(path.join(cwd, '..'));
  removeDir(cwd);
  removeDir(outside);
});

// MARK: - Every field that names a media file

/** Every request field the media resolvers check (test/own-media-callers.test.ts `CALLS`), with the body for one reference. */
const ROUTES: { name: string; route: string; field: string; target: 'png' | 'mp4'; body: (w: Side, ref: string) => Record<string, unknown> }[] = [
  { name: 'image generation, a reference picture', route: '/ai/generate', field: 'referenceImageUrls[0]', target: 'png',
    body: (w, ref) => ({ prompt: 'a lighthouse', model: FAKE_MODEL, width: 512, height: 512, referenceImageUrls: [ref], workspaceId: w.workspace, projectId: w.project }) },
  { name: 'image generation, the second reference picture', route: '/ai/generate', field: 'referenceImageUrls[1]', target: 'png',
    body: (w, ref) => ({ prompt: 'a lighthouse', model: FAKE_MODEL, width: 512, height: 512, referenceImageUrls: [w.ownPng, ref], workspaceId: w.workspace, projectId: w.project }) },
  { name: 'video generation, the source picture', route: '/ai/generate-video', field: 'sourceImageUrl', target: 'png',
    body: (w, ref) => ({ prompt: 'the sea moves', model: FAKE_MODEL, sourceImageUrl: ref, width: 1280, height: 720, workspaceId: w.workspace, projectId: w.project }) },
  { name: 'lip sync, the film', route: '/ai/generate-lipsync', field: 'videoUrl', target: 'mp4',
    body: (w, ref) => ({ videoUrl: ref, audioSource: 'video', shotStartTime: 0, shotDuration: 2, model: LIPSYNC_MODELS[0], workspaceId: w.workspace, projectId: w.project }) },
  { name: 'talking portrait, the still', route: '/ai/generate-talking-portrait', field: 'imageUrl', target: 'png',
    body: (w, ref) => ({ imageUrl: ref, audioTrackId: w.track, shotStartTime: 0, shotDuration: 2, model: PORTRAIT_MODELS[0], workspaceId: w.workspace, projectId: w.project }) },
  { name: 'upscaling', route: '/ai/upscale', field: 'imageUrl', target: 'png',
    body: (w, ref) => ({ imageUrl: ref, scale: 2, workspaceId: w.workspace, projectId: w.project }) },
  { name: 'quick actions, the source picture', route: '/workflows/execute', field: 'sourceImageUrl', target: 'png',
    body: (w, ref) => ({ type: 'scene_coverage', sourcePrompt: 'a harbour', sourceImageUrl: ref, numVariants: 2, model: FAKE_MODEL, workspaceId: w.workspace, projectId: w.project }) },
  { name: '3D world, the picture it is made from', route: '/world3d/generate', field: 'imageUrls[0]', target: 'png',
    body: (w, ref) => ({ imageUrls: [ref], workspaceId: w.workspace, projectId: w.project }) },
  { name: '3D world, a further picture', route: '/world3d/generate', field: 'imageUrls[1]', target: 'png',
    body: (w, ref) => ({ imageUrls: [w.ownPng, ref], workspaceId: w.workspace, projectId: w.project }) },
  { name: 'palette from a picture', route: '/palette/extract', field: 'imageUrl', target: 'png',
    body: (_w, ref) => ({ imageUrl: ref, numColors: 3 }) },
  { name: 'Photoshop link', route: '/psd-link/send', field: 'imageUrl', target: 'png',
    body: (w, ref) => ({ nodeId: `node-${randomUUID()}`, imageUrl: ref, workspaceId: w.workspace }) },
  { name: 'ComfyUI', route: '/comfyui/send', field: 'imageUrl', target: 'png',
    body: (w, ref) => ({ imageUrl: ref, nodeId: 'node-1', workspaceId: w.workspace }) },
];
const victim = (r: typeof ROUTES[number]) => (r.target === 'png' ? files.aPng : files.aMp4);
/** The other workspace's real file, as a client may write it. */
const forms = (file: string) => [at(file), `uploads/user/${file}`, `${base}${at(file)}`, `http://localhost:3001${at(file)}`, `${at(file)}?v=2#t=1`];

const rowCounts = async () => {
  const ws = [W.a, W.b];
  const count = async (table: any, column: any) => (await db.select().from(table).where(inArray(column, ws))).length;
  return {
    generations: await count(S.generationLog, S.generationLog.workspaceId), jobs: await count(S.asyncJobs, S.asyncJobs.workspaceId),
    prompts: await count(S.promptHistory, S.promptHistory.workspaceId), assets: await count(S.assets, S.assets.workspaceId),
    models: await count(S.world3dModels, S.world3dModels.workspaceId),
  };
};

/** The answer to a file nobody has, for this route, field and caller: what every refusal must equal. */
const missingAnswer = async (p: 'alice' | 'bob', r: typeof ROUTES[number]) => {
  const res = await call(p, r.route, r.body(who[p], at(name(r.target))));
  assert.equal(res.status, 404, `${r.name}: ${res.text.slice(0, 200)}`);
  assert.deepEqual([res.json?.code, res.json?.what, res.json?.field], ['not_found', 'media', r.field], r.name);
  return res;
};

test('every field: the other workspace\'s real file is the same 404 as a file that is not there, and nothing is read, copied, written or sent', { skip }, async () => {
  quiet();
  try {
    const rowsBefore = await rowCounts();
    const treeBefore = uploadsTree();
    for (const r of ROUTES) {
      const missing = await missingAnswer('bob', r);
      touched.length = 0;
      const undo = watchDisk();
      const answers: [string, Answer][] = [];
      try {
        for (const ref of forms(victim(r))) answers.push([ref, await call('bob', r.route, r.body(who.bob, ref))]);
      } finally { undo(); }
      for (const [ref, res] of answers) {
        assert.equal(res.status, 404, `${r.name}, ${ref}: ${res.text.slice(0, 200)}`);
        assert.equal(res.fingerprint, missing.fingerprint, `${r.name}, ${ref}: the same answer, byte for byte, as a file that is not there`);
      }
      assert.deepEqual(touched, [], `${r.name}: the disk was not asked about the other workspace's file`);
    }
    assert.equal(paidJobsRunning(), 0);
    assert.deepEqual(await rowCounts(), rowsBefore, 'no generation, job, prompt, asset or 3D model was made');
    assert.deepEqual(uploadsTree(), treeBefore, 'no file was written, copied or changed (the Photoshop folder included)');
    assert.deepEqual(outbound, [], 'nothing was sent anywhere');
  } finally { loud(); }
});

test('every field: the owner\'s own file gets past the check, and is read', { skip }, async () => {
  quiet();
  try {
    for (const r of ROUTES) {
      touched.length = 0;
      const undo = watchDisk();
      let res: Answer;
      try { res = await call('alice', r.route, r.body(who.alice, at(victim(r)))); } finally { undo(); }
      assert.notEqual(res.status, 404, `${r.name}: ${res.text.slice(0, 200)}`);
      assert.notEqual(res.json?.code, 'not_found', r.name);
      assert.notEqual(res.json?.code, 'media_reference_refused', r.name);
      assert.ok(touched.some((t) => t.includes(victim(r))), `${r.name}: the file was read`);
      // What comes after the check, never a provider: no key, a model that is not one, ComfyUI not connected, or the work itself.
      assert.ok([200, 400, 422, 501, 503].includes(res.status), `${r.name}: ${res.status} ${res.text.slice(0, 200)}`);
      if (res.status === 400) assert.ok(['missing_key', 'unknown_model', 'comfyui_not_connected', 'needs_ffmpeg', 'missing_encoder'].includes(res.json?.code), `${r.name}: ${res.text.slice(0, 200)}`);
    }
    // The 3D worlds are made here, by the server: let them finish before the files are cleaned up.
    for (let i = 0; i < 200; i++) {
      const jobs = await db.select().from(S.asyncJobs).where(eq(S.asyncJobs.workspaceId, W.a));
      if (jobs.every((j) => j.status !== 'processing')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(outbound, [], 'nothing was sent anywhere');
  } finally { loud(); }
});

test('the path attacks on every field, by the owner of the files: all the same 404, and nothing is sent', { skip }, async () => {
  quiet();
  try {
    const own = at(files.aPng);
    const attacks: Record<string, string> = {
      '..': '/uploads/user/../user/' + files.aPng,
      '.. out of uploads': '/uploads/../../etc/passwd',
      '%2e%2e': `/uploads/user/%2e%2e/user/${files.aPng}`,
      '%2E%2E%2F': `/uploads/user/%2E%2E%2Fuser%2F${files.aPng}`,
      'a double slash': `/uploads//user/${files.aPng}`,
      'a double slash further on': `/uploads/user//${files.aPng}`,
      'a backslash': `/uploads/user\\..\\user\\${files.aPng}`,
      'a link out of uploads, named by a row of the owner': at(files.link),
      'a folder that links out of uploads, named by a row of the owner': at(`${files.linkDir}/secret.png`),
      'an absolute path on disk': path.join(uploads, 'user', files.aPng),
      'an absolute path outside': '/etc/passwd',
      'a file: URL': `file://${path.join(uploads, 'user', files.aPng)}`,
      'a full URL on another host': `https://elsewhere.example${own}`,
      'a protocol-relative URL': `//elsewhere.example${own}`,
      'the query is not the path': `${at(name('png'))}?${own}`,
      'the fragment is not the path': `${at(name('png'))}#/../${files.aPng}`,
      'a hidden name': `/uploads/user/.${files.aPng}`,
      'a file that is not there': at(name('png')),
      'a file a row names that is gone': at(files.gone),
    };
    for (const r of ROUTES) {
      const missing = await missingAnswer('alice', r);
      for (const [what, ref] of Object.entries(attacks)) {
        const res = await call('alice', r.route, r.body(who.alice, ref));
        assert.equal(res.fingerprint, missing.fingerprint, `${r.name}, ${what}: ${res.status} ${res.text.slice(0, 200)}`);
      }
    }
    assert.deepEqual(outbound, [], 'nothing was sent anywhere');
  } finally { loud(); }
});

// MARK: - The registry beside FILE_REFERENCES

test('every table of FILE_REFERENCES has its owners, and nothing else does', () => {
  assert.deepEqual(Object.keys(UPLOAD_OWNERS).sort(), FILE_REFERENCES.map((r) => r.table).sort());
});

test('a row of each table makes its file reachable for whom the visibility rule says, and for nobody else', { skip }, async () => {
  const story = randomUUID(); const scene = randomUUID(); const shot = randomUUID();
  await db.insert(S.stories).values({ id: story, projectId: P.a, name: 'story' });
  await db.insert(S.scenes).values({ id: scene, storyId: story, name: 'scene' });
  const f = (table: string) => `/uploads/registry/${table}-${run}.png`;
  await db.insert(S.assets).values({ workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: '/uploads/x.png', thumbnailUrl: f('assets'), filename: 'x', mimeType: 'image/png', fileSize: 1 });
  const [owner] = await db.insert(S.assets).values({ workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: '/uploads/y.png', filename: 'y', mimeType: 'image/png', fileSize: 1 }).returning();
  await db.insert(S.assetVersions).values({ assetId: owner.id, version: 2, url: f('asset_versions'), width: 1, height: 1 });
  await db.insert(S.canvasObjects).values({ id: `obj-${run}`, projectId: P.a, type: 'image', data: { nested: { src: `http://localhost:3001${f('canvas_objects')}?v=2` } } });
  await db.insert(S.canvasVersions).values({ sceneId: scene, name: 'v1', nodes: [{ data: { url: f('canvas_versions') } }], createdBy: U.alice });
  await db.update(S.projects).set({ thumbnailUrl: f('projects') }).where(eq(S.projects.id, P.a));
  await db.insert(S.shots).values({ id: shot, sceneId: scene, name: 'shot', thumbnailUrl: f('shots') });
  await db.insert(S.referencePins).values({ shotId: shot, sceneId: scene, projectId: P.a, type: 'image', title: 'pin', position: { column: 0, order: 0 }, url: f('reference_pins') });
  await db.insert(S.audioTracks).values({ projectId: P.a, filename: 'f.wav', originalName: 'f.wav', url: f('audio_tracks') });
  await db.insert(S.voiceovers).values({ projectId: P.a, url: f('voiceovers'), text: 'hej', voiceId: 'v', voiceName: 'v' });
  await db.insert(S.promptHistory).values({ workspaceId: W.a, projectId: P.a, userId: U.alice, prompt: 'p', model: FAKE_MODEL, provider: 'test', resultUrl: f('prompt_history') });
  await db.insert(S.asyncJobs).values({ id: `job-${run}`, kind: 'upscale', workspaceId: W.a, projectId: P.a, userId: U.alice, status: 'completed', resultUrl: f('async_jobs') });
  await db.insert(S.animatics).values({ projectId: P.a, name: 'animatic', timeline: [{ url: f('animatics') }] as any });
  await db.insert(S.radioPlays).values({ projectId: P.a, name: 'radio', segments: [{ audioUrl: f('radio_plays') }] as any });

  const reaches = async (file: string) => Object.fromEntries(await Promise.all((Object.keys(U) as Person[]).map(async (p) => [p, await reachesUpload(file, U[p])])));
  // A row of the project: its members (Alice, Erin), the workspace's owner and admin (Alice, Dave). Not Carol (an editor outside the project), not B.
  const PROJECT_ROW = { alice: true, bob: false, carol: false, dave: true, erin: true, frank: false };
  const tested = new Set<string>();
  for (const table of ['assets', 'asset_versions', 'canvas_objects', 'canvas_versions', 'projects', 'shots', 'reference_pins', 'audio_tracks', 'voiceovers', 'prompt_history', 'async_jobs', 'animatics', 'radio_plays']) {
    assert.deepEqual(await reaches(f(table)), PROJECT_ROW, table);
    assert.ok((await uploadOwners(f(table))).some((o) => o.table === table), `${table} names it`);
    tested.add(table);
  }

  // A row of no project: its maker (Carol), and the owner and admin; not another editor (Erin).
  for (const [table, insert] of [
    ['assets', () => db.insert(S.assets).values({ workspaceId: W.a, createdById: U.carol, type: 'image', url: f('assets-own'), filename: 'z', mimeType: 'image/png', fileSize: 1 })],
    ['prompt_history', () => db.insert(S.promptHistory).values({ workspaceId: W.a, userId: U.carol, prompt: 'p', model: FAKE_MODEL, provider: 'test', resultUrl: f('prompt_history-own') })],
    ['async_jobs', () => db.insert(S.asyncJobs).values({ id: `job-own-${run}`, kind: 'upscale', workspaceId: W.a, userId: U.carol, status: 'completed', resultUrl: f('async_jobs-own') })],
  ] as const) {
    await insert();
    assert.deepEqual(await reaches(f(`${table}-own`)), { alice: true, bob: false, carol: true, dave: true, erin: false, frank: false }, `${table} of no project`);
  }

  // A 3D model is the workspace's: every member of A.
  await db.insert(S.world3dModels).values({ id: `model-${run}`, workspaceId: W.a, filename: 'm.glb', originalName: 'm.glb', url: f('world3d_models'), format: 'glb', fileSize: 1 });
  assert.deepEqual(await reaches(f('world3d_models')), { alice: true, bob: false, carol: true, dave: true, erin: true, frank: false });
  tested.add('world3d_models');

  // An avatar: the user, and whoever shares a workspace with them.
  await db.update(S.users).set({ avatarUrl: f('users-carol') }).where(eq(S.users.id, U.carol));
  await db.update(S.users).set({ avatarUrl: f('users-frank') }).where(eq(S.users.id, U.frank));
  assert.deepEqual(await reaches(f('users-carol')), { alice: true, bob: false, carol: true, dave: true, erin: true, frank: false });
  assert.deepEqual(await reaches(f('users-frank')), { alice: false, bob: true, carol: false, dave: false, erin: false, frank: true });
  tested.add('users');

  // Script-chat attachments: nobody's by path, whatever names the file.
  const attachment = '/uploads/script-chat-attachments/notes.txt';
  await db.insert(S.assets).values({ workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'reference', url: attachment, filename: 'n', mimeType: 'text/plain', fileSize: 1 });
  assert.deepEqual(Object.values(await reaches(attachment)), [false, false, false, false, false, false]);
  assert.ok('never' in UPLOAD_OWNERS.script_chat_attachments);
  tested.add('script_chat_attachments');

  assert.deepEqual([...tested].sort(), Object.keys(UPLOAD_OWNERS).sort(), 'every table of the registry was tried');
});

test('the match is the whole path, in the stored forms; JSON values count; a file no row names is nobody\'s', { skip }, async () => {
  const f = (n: string) => `/uploads/match/${n}-${run}.png`;
  await db.insert(S.assets).values([
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: `${f('long')}2`, filename: 'l', mimeType: 'image/png', fileSize: 1 },
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: `http://localhost:3001${f('absolute')}?t=1`, filename: 'a', mimeType: 'image/png', fileSize: 1 },
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: `uploads/match/bare-${run}.png`, filename: 'b', mimeType: 'image/png', fileSize: 1 },
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: `https://cdn.elsewhere.example${f('cdn')}`, filename: 'c', mimeType: 'image/png', fileSize: 1 },
    { workspaceId: W.a, projectId: P.a, createdById: U.alice, type: 'image', url: `/uploads/match/with%20space-${run}.png`, filename: 's', mimeType: 'image/png', fileSize: 1 },
  ]);
  assert.equal(await reachesUpload(f('long'), U.erin), false, '`a.png` is not named by `a.png2`');
  assert.equal(await reachesUpload(`${f('long')}2`, U.erin), true);
  assert.equal(await reachesUpload(f('absolute'), U.erin), true, 'the old absolute form with a query');
  assert.equal(await reachesUpload(`/uploads/match/bare-${run}.png`, U.erin), true, 'uploads/… without the slash');
  assert.equal(await reachesUpload(f('cdn'), U.erin), false, 'another host\'s /uploads/ is not this server\'s file');
  assert.equal(await reachesUpload(`/uploads/match/with space-${run}.png`, U.erin), true, 'a stored name with an escaped space');
  assert.equal(await reachesUpload(f('nobody'), U.alice), false, 'a file no row names');
  // The text of a JSON column is compared by its values, not by a substring.
  assert.equal(namesUpload(JSON.stringify({ a: { b: [`${f('j')}#x`] } }), f('j'), true), true);
  assert.equal(namesUpload(JSON.stringify({ a: `see ${f('j')}` }), f('j'), true), false);
  assert.equal(namesUpload(JSON.stringify({ a: `${f('j')}x` }), f('j'), true), false);
});

test('a project in the trash: its members are out, the workspace\'s owner and admin are not; a member who is removed is out at once', { skip }, async () => {
  const file = `/uploads/trash/${run}.png`;
  await db.insert(S.assets).values({ workspaceId: W.a, projectId: P.trash, createdById: U.erin, type: 'image', url: file, filename: 't', mimeType: 'image/png', fileSize: 1 });
  assert.equal(await reachesUpload(file, U.erin), false);
  assert.equal(await reachesUpload(file, U.dave), true);
  assert.equal(await reachesUpload(file, U.alice), true);

  const kept = at(files.aPng);
  assert.equal(await reachesUpload(kept, U.erin), true);
  await db.delete(S.projectMembers).where(eq(S.projectMembers.userId, U.erin));
  assert.equal(await reachesUpload(kept, U.erin), false, 'no role is remembered');
  // Through a route too: the same 404 as a file that is not there.
  quiet();
  try {
    const r = ROUTES.find((x) => x.route === '/palette/extract')!;
    const missing = await call('erin', r.route, r.body(who.alice, at(name('png'))));
    const res = await call('erin', r.route, r.body(who.alice, kept));
    assert.equal(res.fingerprint, missing.fingerprint);
    assert.equal(res.status, 404);
  } finally { loud(); }
  assert.deepEqual(outbound, []);
  network.assertUntouched();
});
