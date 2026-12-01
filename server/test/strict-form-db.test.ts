/**
 * The seven form routes (uploads, read by multer) refuse an unknown TEXT field by name, and the
 * file that came with the refused form is not kept: not on disk and not in the database.
 *
 * Multer reads a form after the one middleware (`strictBodies`) has run, so each form route
 * declares its text fields with `declareForm` and places the check after multer and after the
 * policy's `afterUpload`. Through the real routers, auth and policy, per route:
 *
 *  - a valid file with a misspelt text field → 400 `unknown_field` with the name and the
 *    known fields, one log line `unknown_field: POST <path> refused <name>`, and the uploads
 *    folder and the tables are exactly as before;
 *  - the same form without the misspelt field is not refused for its fields (the app's own
 *    fields, SparkKit: assets `workspaceId`, `projectId`, `autoAnalyze`; audio `sceneId`,
 *    `sourceTrackId`, `trackId`, `timelineOffset`; model `workspaceId`; the others none);
 *  - a caller without access is told that (403/404), not the field's name, and no file is kept.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No network, no provider.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, tempDir } from './helpers/tmp.js';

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
process.chdir(tempDir('strict-form-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { UPLOADS_ROOT } = await import('../src/lib/paths.js');
const { strictBodies, bodyDeclarations, isForm, uploadedPathsOf } = await import('../src/lib/strict-body.js');
const { default: authRoutes } = await import('../src/routes/auth.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');
const { default: scriptChatRoutes } = await import('../src/routes/script-chat.js');
const { default: scriptBreakdownRoutes } = await import('../src/routes/script-breakdown.js');
const { default: world3dRoutes } = await import('../src/routes/world3d.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), project: randomUUID(), script: randomUUID() };
type Who = 'owner' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@strict-form.test` });
let base = '';
let server: http.Server | undefined;
const warnings: string[] = [];
const realWarn = console.warn;

// A 1×1 PNG, a short WAV (44-byte header and silence) and a triangle as binary glTF.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
function wav(): Buffer {
  const samples = 800, header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples * 2, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24); header.writeUInt32LE(16000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(samples * 2, 40);
  return Buffer.concat([header, Buffer.alloc(samples * 2)]);
}
function glb(): Buffer {
  const bin = Buffer.alloc(36);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => bin.writeFloatLE(v, i * 4));
  let json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }], buffers: [{ byteLength: 36 }],
  }));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12);
  head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(json.length, 0); jh.write('JSON', 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(bin.length, 0); bh.write('BIN\0', 4);
  return Buffer.concat([head, jh, json, bh, bin]);
}

interface Form {
  /** As declared (under /api). */
  route: string;
  path: () => string;
  fileField: string;
  file: [name: string, content: Buffer | string, type: string];
  /** The text fields the app sends. */
  fields: () => Record<string, string>;
  /** Whether the route's policy can refuse an outsider (the avatar is the caller's own). */
  guarded: boolean;
}
const FORMS: Form[] = [
  { route: 'POST /assets/upload', path: () => '/assets/upload', fileField: 'files', file: ['bild.png', PNG, 'image/png'],
    fields: () => ({ workspaceId: ids.workspace, projectId: ids.project, autoAnalyze: '0' }), guarded: true },
  { route: 'POST /auth/avatar', path: () => '/auth/avatar', fileField: 'avatar', file: ['jag.png', PNG, 'image/png'], fields: () => ({}), guarded: false },
  { route: 'POST /projects/:projectId/audio/upload', path: () => `/projects/${ids.project}/audio/upload`, fileField: 'file', file: ['ton.wav', wav(), 'audio/wav'],
    fields: () => ({ timelineOffset: '1.5' }), guarded: true },
  { route: 'POST /projects/:projectId/script-chat/attachments', path: () => `/projects/${ids.project}/script-chat/attachments`, fileField: 'file',
    file: ['anteckning.txt', 'En rad text.', 'text/plain'], fields: () => ({}), guarded: true },
  { route: 'POST /scripts/:scriptId/import', path: () => `/scripts/${ids.script}/import`, fileField: 'file',
    file: ['manus.fountain', 'INT. KÖK - DAG\n\nEn kopp står på bordet.\n', 'text/plain'], fields: () => ({}), guarded: true },
  { route: 'POST /scripts/:scriptId/import/preview', path: () => `/scripts/${ids.script}/import/preview`, fileField: 'file',
    file: ['manus.fountain', 'INT. KÖK - DAG\n\nEn kopp står på bordet.\n', 'text/plain'], fields: () => ({}), guarded: true },
  { route: 'POST /world3d/upload', path: () => '/world3d/upload', fileField: 'file', file: ['tri.glb', glb(), 'model/gltf-binary'],
    fields: () => ({ workspaceId: ids.workspace }), guarded: true },
];

async function send(form: Form, extra: Record<string, string> = {}, who: Who = 'owner', fileFirst = false) {
  const body = new FormData();
  const [name, content, type] = form.file;
  const addFile = () => body.append(form.fileField, new Blob([content], { type }), name);
  if (fileFirst) addFile();
  for (const [key, value] of Object.entries({ ...form.fields(), ...extra })) body.append(key, value);
  if (!fileFirst) addFile();
  const res = await fetch(`${base}/api${form.path()}`, { method: 'POST', headers: { Authorization: `Bearer ${token(who)}` }, body });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

/** Every file under the uploads folder. */
function onDisk(dir = UPLOADS_ROOT): string[] {
  if (!fs.existsSync(dir)) return [];
  return listDir(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? onDisk(join(dir, entry.name)) : [join(dir, entry.name)]).sort();
}
/** Everything a form route could have stored. */
async function stored() {
  const assets = await db.select({ id: S.assets.id }).from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  const audio = await db.select({ id: S.audioTracks.id }).from(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project));
  const attachments = await db.select({ id: S.scriptChatAttachments.id }).from(S.scriptChatAttachments).where(eq(S.scriptChatAttachments.projectId, ids.project));
  const models = await db.select({ id: S.world3dModels.id }).from(S.world3dModels).where(eq(S.world3dModels.workspaceId, ids.workspace));
  const [script] = await db.select({ content: S.scripts.content, format: S.scripts.format }).from(S.scripts).where(eq(S.scripts.id, ids.script));
  const users = await db.select({ id: S.users.id, avatarUrl: S.users.avatarUrl }).from(S.users).where(inArray(S.users.id, [ids.owner, ids.outsider]));
  return JSON.stringify({ assets: assets.length, audio: audio.length, attachments: attachments.length, models: models.length, script, users: users.sort((a, b) => a.id.localeCompare(b.id)) });
}
/** A refused file is removed when the answer is finished; wait for that event's result, not a time. */
async function settled(before: string[]) {
  for (let i = 0; i < 200 && onDisk().join('|') !== before.join('|'); i++) await new Promise((r) => setTimeout(r, 10));
  return onDisk();
}

before(async () => {
  if (skip) return;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  await db.insert(S.users).values((['owner', 'outsider'] as const).map((who) => ({ id: ids[who], email: `${who}-${run}@strict-form.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Forms', slug: `forms-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Projekt', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  await db.insert(S.scripts).values({ id: ids.script, projectId: ids.project, name: 'Manus', content: 'ORIGINAL' });
  const app = express();
  app.use(express.json());
  app.use('/api', strictBodies({ publicOnly: true }));   // as index.ts
  app.use('/api/auth', authRoutes);
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  for (const router of [assetRoutes, audioRoutes, scriptChatRoutes, scriptBreakdownRoutes, world3dRoutes]) app.use('/api', router);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  console.warn = realWarn;
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.activityLog).where(eq(S.activityLog.userId, ids.owner));
  await db.delete(S.users).where(inArray(S.users.id, [ids.owner, ids.outsider]));
  await (db as any).$client.end();
});

test('the seven form routes are the ones declared as forms, with the text fields the app sends', () => {
  const declared = bodyDeclarations().filter((d) => isForm(d.spec));
  const listed = (route: string) => declared.find((d) => `${d.method} ${d.path}` === route);
  for (const route of FORMS.map((f) => f.route)) assert.ok(listed(route), `${route} is not declared as a form`);
  const fields = Object.fromEntries(declared.map((d) => [`${d.method} ${d.path}`, isForm(d.spec) ? [...d.spec.form].sort() : []]));
  assert.deepEqual(fields, {
    'POST /assets/upload': ['autoAnalyze', 'projectId', 'workspaceId'],
    'POST /auth/avatar': [],
    'POST /projects/:projectId/audio/upload': ['sceneId', 'sourceTrackId', 'timelineOffset', 'trackId'],
    'POST /projects/:projectId/script-chat/attachments': [],
    'POST /scripts/:scriptId/import': [],
    'POST /scripts/:scriptId/import/preview': [],
    'POST /world3d/upload': ['workspaceId'],
  });
  // What multer wrote for a request, in each of its three shapes.
  assert.deepEqual(uploadedPathsOf({ file: { path: '/a' } }), ['/a']);
  assert.deepEqual(uploadedPathsOf({ files: [{ path: '/a' }, {}, { path: '/b' }] }), ['/a', '/b']);
  assert.deepEqual(uploadedPathsOf({ files: { one: [{ path: '/a' }], two: [{ path: '/b' }] } }), ['/a', '/b']);
  assert.deepEqual(uploadedPathsOf({}), []);
});

for (const form of FORMS) {
  test(`${form.route}: an unknown text field is refused by name and the file is gone`, { skip }, async () => {
    const disk = onDisk(), rows = await stored();
    for (const fileFirst of [false, true]) {
      warnings.length = 0;
      const refused = await send(form, { projektId: ids.project }, 'owner', fileFirst);
      assert.equal(refused.status, 400, JSON.stringify(refused.json));
      assert.equal(refused.json.code, 'unknown_field');
      assert.deepEqual(refused.json.fields, ['projektId']);
      assert.match(refused.json.error, /^Unknown field: projektId\./);
      const known = Object.keys(form.fields());
      if (known.length) for (const name of known) assert.ok(refused.json.error.includes(name), `${refused.json.error} does not name ${name}`);
      // The same line as the middleware writes, with the names only.
      const where = form.path();
      assert.deepEqual(warnings.filter((line) => line.startsWith('unknown_field:')), [`unknown_field: POST ${where} refused projektId`]);
      assert.ok(!warnings.join('\n').includes(ids.project + ' ') || where.includes(ids.project), 'a value was logged');
      assert.deepEqual(await settled(disk), disk, 'the refused file was left in uploads');
      assert.equal(await stored(), rows, 'the refused form stored something');
    }
    // Two unknown fields are both named, sorted.
    const two = await send(form, { zeta: '1', alfa: '2' });
    assert.deepEqual(two.json?.fields, ['alfa', 'zeta']);
    assert.deepEqual(await settled(disk), disk);
  });

  if (form.guarded) {
    test(`${form.route}: a caller without access is told that, not the field's name`, { skip }, async () => {
      const disk = onDisk(), rows = await stored();
      const answer = await send(form, { projektId: ids.project }, 'outsider');
      assert.ok([403, 404].includes(answer.status), `status ${answer.status}`);
      assert.notEqual(answer.json?.code, 'unknown_field');
      assert.deepEqual(await settled(disk), disk, 'the refused file was left in uploads');
      assert.equal(await stored(), rows);
    });
  }
}

/** The form with the file in another field, or another file. */
async function sendFile(form: Form, fileField: string, file: Form['file'] = form.file, who: Who = 'owner') {
  const body = new FormData();
  for (const [key, value] of Object.entries(form.fields())) body.append(key, value);
  body.append(fileField, new Blob([file[1]], { type: file[2] }), file[0]);
  const res = await fetch(`${base}/api${form.path()}`, { method: 'POST', headers: { Authorization: `Bearer ${token(who)}` }, body });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

// What multer itself refuses is the client's fault with a name, never a 500 (lib/form-upload.ts).
for (const form of FORMS) {
  test(`${form.route}: a misspelt FILE field is refused by name (400 unknown_field), not a 500`, { skip }, async () => {
    const disk = onDisk(), rows = await stored();
    warnings.length = 0;
    const refused = await sendFile(form, 'fil');
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    assert.equal(refused.json.code, 'unknown_field');
    assert.deepEqual(refused.json.fields, ['fil']);
    assert.deepEqual(refused.json.fileFields, [form.fileField]);
    assert.equal(refused.json.error, `Unknown field: fil. The file is sent in the field "${form.fileField}".`);
    assert.deepEqual(warnings.filter((line) => line.startsWith('unknown_field:')), [`unknown_field: POST ${form.path()} refused fil`]);
    assert.deepEqual(await settled(disk), disk, 'the refused file was left in uploads');
    assert.equal(await stored(), rows, 'the refused form stored something');
  });
}

const WRONG_TYPE: Record<string, { file: Form['file']; status: number; code: string; names: RegExp }> = {
  'POST /assets/upload': { file: ['anteckning.txt', 'text', 'text/plain'], status: 415, code: 'unsupported_file_type', names: /"anteckning\.txt" was sent as text\/plain\. This takes pictures and films \(.*image\/png/ },
  'POST /auth/avatar': { file: ['jag.txt', 'text', 'text/plain'], status: 415, code: 'unsupported_file_type', names: /"jag\.txt" was sent as text\/plain\. This takes a picture \(image\/png, image\/jpeg, image\/webp, image\/gif\)/ },
  'POST /projects/:projectId/audio/upload': { file: ['ton.bin', wav(), 'application/octet-stream'], status: 415, code: 'unsupported_file_type', names: /"ton\.bin" was sent as application\/octet-stream\. This takes audio files/ },
  // The model route answers by the file's extension, with its own code (the app reads it).
  'POST /world3d/upload': { file: ['tri.txt', glb(), 'text/plain'], status: 400, code: 'model_format', names: /Unsupported 3D format: \.txt/ },
};
for (const form of FORMS.filter((f) => WRONG_TYPE[f.route])) {
  const wrong = WRONG_TYPE[form.route];
  test(`${form.route}: a file of a type it does not take is refused by name (${wrong.status} ${wrong.code}), not a 500`, { skip }, async () => {
    const disk = onDisk(), rows = await stored();
    const refused = await sendFile(form, form.fileField, wrong.file);
    assert.equal(refused.status, wrong.status, JSON.stringify(refused.json));
    assert.equal(refused.json.code, wrong.code);
    assert.match(refused.json.error, wrong.names);
    if (wrong.code === 'unsupported_file_type') {
      assert.deepEqual([refused.json.field, refused.json.fileName, refused.json.mimeType], [form.fileField, wrong.file[0], wrong.file[2]]);
    }
    assert.deepEqual(await settled(disk), disk, 'the refused file was left in uploads');
    assert.equal(await stored(), rows, 'the refused form stored something');
  });
}

test('a file over the limit is 413 with the limit, too many files 400, and a failure that is not the request\'s is not answered here', { skip }, async () => {
  const { uploadRefusal, UnsupportedFileType } = await import('../src/lib/form-upload.js');
  const { MulterError } = (await import('multer')).default;
  const options = { fileFields: ['file'], maxBytes: 5 * 1024 * 1024 };
  assert.deepEqual(uploadRefusal(new MulterError('LIMIT_FILE_SIZE', 'file'), options),
    { status: 413, body: { error: 'The file is larger than 5 MB.', code: 'file_too_large', maxBytes: 5 * 1024 * 1024, field: 'file' } });
  assert.deepEqual(uploadRefusal(new MulterError('LIMIT_UNEXPECTED_FILE', 'file'), options),
    { status: 400, body: { error: 'Too many files in the field "file".', code: 'upload_refused', field: 'file' } });
  assert.equal(uploadRefusal(new MulterError('LIMIT_FIELD_COUNT'), options)?.status, 400);
  assert.equal(uploadRefusal(new UnsupportedFileType('file', 'a.txt', 'text/plain', 'sound'), options)?.status, 415);
  assert.equal(uploadRefusal(new Error('ENOSPC: no space left on device'), options), null);
  // Through a real route: an avatar of 5 MB and one byte.
  const avatar = FORMS.find((f) => f.route === 'POST /auth/avatar')!;
  const disk = onDisk();
  const big = await sendFile(avatar, 'avatar', ['stor.png', Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]), 'image/png']);
  assert.equal(big.status, 413, JSON.stringify(big.json));
  assert.deepEqual([big.json.code, big.json.error, big.json.maxBytes], ['file_too_large', 'The file is larger than 5 MB.', 5 * 1024 * 1024]);
  assert.deepEqual(await settled(disk), disk, 'the refused file was left in uploads');
  // Twenty-one pictures where twenty are taken.
  const assets = FORMS.find((f) => f.route === 'POST /assets/upload')!;
  const body = new FormData();
  for (const [key, value] of Object.entries(assets.fields())) body.append(key, value);
  for (let i = 0; i < 21; i++) body.append('files', new Blob([PNG], { type: 'image/png' }), `bild-${i}.png`);
  const many = await fetch(`${base}/api${assets.path()}`, { method: 'POST', headers: { Authorization: `Bearer ${token('owner')}` }, body });
  assert.equal(many.status, 400);
  assert.equal((await many.json() as any).code, 'upload_refused');
  assert.deepEqual(await settled(disk), disk, 'the refused files were left in uploads');
});

// Last: what these store (and the thumbnails made a moment later) must not move the ground
// under the refusals above.
for (const form of FORMS) {
  test(`${form.route}: the app's own form is not refused for its fields`, { skip }, async () => {
    const answer = await send(form);
    assert.notEqual(answer.json?.code, 'unknown_field', JSON.stringify(answer.json));
    assert.notEqual(answer.status, 401);
    assert.notEqual(answer.status, 403);
  });
}
