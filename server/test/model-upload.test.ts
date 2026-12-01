/**
 * 3D model uploads are judged by their content, through the real routers, auth and policy
 * (`POST /api/world3d/upload`), and what is kept is served from `/uploads` as a model, never as
 * a page. `/api/assets/upload` takes pictures and video only, and stores them under an
 * extension of its own choosing.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No AI provider. Uploads go to
 * a temporary working directory, not the checkout.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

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
  // The route's size limit, small enough to cross in a test.
  WORLD3D_MAX_UPLOAD_MB: '1',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
const cwd = tempDir('model-upload-test');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { uploadsStatic } = await import('../src/lib/uploads-static.js');
const { UPLOADS_ROOT } = await import('../src/lib/paths.js');
const { GLTF_JSON_MAX_BYTES, externalUris } = await import('../src/lib/model-check.js');
const { default: world3dRoutes } = await import('../src/routes/world3d.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), viewer: randomUUID(), outsider: randomUUID(), workspace: randomUUID() };
type Who = 'owner' | 'viewer' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@model.test` });
const MODEL_DIR = join(UPLOADS_ROOT, '3d-models');

let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'viewer', 'outsider'] as const).map((who) => ({
    id: ids[who], email: `${who}-${run}@model.test`, passwordHash: 'x', name: who,
  })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Model test', slug: `model-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/uploads', ...uploadsStatic(UPLOADS_ROOT));   // as index.ts
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', assetRoutes);
  app.use('/api', world3dRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.world3dModels).where(eq(S.world3dModels.workspaceId, ids.workspace));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(inArray(S.users.id, [ids.owner, ids.viewer, ids.outsider]));
  }
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

// MARK: - One triangle, as glTF

const BIN = Buffer.alloc(36);
[0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => BIN.writeFloatLE(v, i * 4));

function gltfJson(bufferUri?: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    buffers: [bufferUri === undefined ? { byteLength: 36 } : { byteLength: 36, uri: bufferUri }],
    ...extra,
  };
}
const DATA_URI = `data:application/octet-stream;base64,${BIN.toString('base64')}`;

/** A GLB around `json` (any text) and the triangle. */
function glb(json: string | Record<string, unknown> = gltfJson(), opts: { version?: number; chunkType?: string } = {}): Buffer {
  let j = Buffer.from(typeof json === 'string' ? json : JSON.stringify(json));
  j = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12);
  head.write('glTF', 0); head.writeUInt32LE(opts.version ?? 2, 4); head.writeUInt32LE(12 + 8 + j.length + 8 + BIN.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(j.length, 0); jh.write(opts.chunkType ?? 'JSON', 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(BIN.length, 0); bh.write('BIN\0', 4);
  return Buffer.concat([head, jh, j, bh, BIN]);
}

const HTML = '<!doctype html><html><body><script>alert(document.domain)</script></body></html>';

async function upload(name: string, content: Buffer | string, opts: { who?: Who; type?: string; workspaceId?: string | null } = {}) {
  const form = new FormData();
  if (opts.workspaceId !== null) form.append('workspaceId', opts.workspaceId ?? ids.workspace);
  form.append('file', new Blob([content], { type: opts.type ?? 'application/octet-stream' }), name);
  const res = await fetch(`${base}/api/world3d/upload`, {
    method: 'POST', headers: { Authorization: `Bearer ${token(opts.who ?? 'owner')}` }, body: form,
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

const stored = () => (existsSync(MODEL_DIR) ? listDir(MODEL_DIR).filter((f) => f !== 'jobs').sort() : []);

/** Refused with a 400 and this code, and nothing left on disk or in the library. */
async function refused(name: string, content: Buffer | string, code: string, type?: string) {
  const before = stored();
  const r = await upload(name, content, { type });
  assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, code, `${name}: ${JSON.stringify(r.json)}`);
  assert.equal(typeof r.json.error, 'string');
  assert.deepEqual(stored(), before, `${name}: the refused file was left in uploads`);
}

// MARK: - Accepted

test('a GLB and a self-contained glTF are stored under a generated name and served as models', { skip }, async () => {
  for (const [name, content, format, type] of [
    ['Triangel åäö.glb', glb(), 'glb', 'model/gltf-binary'],
    ['tri.gltf', JSON.stringify(gltfJson(DATA_URI)), 'gltf', 'model/gltf+json'],
    // The claimed MIME type is not what decides.
    ['TRI.GLB', glb(), 'glb', 'model/gltf-binary'],
  ] as const) {
    const r = await upload(name, content, { type: name === 'TRI.GLB' ? 'text/html' : type });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const model = r.json.data;
    assert.equal(model.originalName, name);
    assert.equal(model.format, format);
    assert.match(model.url, new RegExp(`^/uploads/3d-models/[0-9a-f-]{36}\\.${format}$`));
    const file = await fetch(base + model.url);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), type);
    assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(content));
    const [row] = await db.select().from(S.world3dModels).where(eq(S.world3dModels.id, model.id));
    assert.equal(row.url, model.url);
  }
  const list = await (await fetch(`${base}/api/world3d/models?workspaceId=${ids.workspace}`, { headers: { Authorization: `Bearer ${token('owner')}` } })).json() as any;
  assert.deepEqual(list.data.map((m: any) => m.originalName).sort(), ['TRI.GLB', 'Triangel åäö.glb', 'tri.gltf']);
});

test('a GLB with bytes after its declared length, and a glTF with a byte order mark, are accepted', { skip }, async () => {
  assert.equal((await upload('padded.glb', Buffer.concat([glb(), Buffer.alloc(3)]))).status, 200);
  assert.equal((await upload('bom.gltf', '﻿' + JSON.stringify(gltfJson(DATA_URI)))).status, 200);
});

test('the other formats: PLY and USDZ by their signature, OBJ and splat as they come', { skip }, async () => {
  const ply = 'ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n';
  const r = await upload('scan.ply', ply);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await upload('scene.usdz', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)]))).status, 200);
  const obj = await upload('mesh.obj', 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  assert.equal(obj.status, 200);
  const served = await fetch(base + obj.json.data.url);
  assert.equal(served.headers.get('content-type'), 'model/obj');
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  await refused('scan.ply', HTML, 'model_not_ply');
  await refused('scene.usdz', HTML, 'model_not_usdz');
});

// MARK: - Refused

test('GLB: wrong magic, HTML renamed, wrong version, truncated header and truncated file', { skip }, async () => {
  const good = glb();
  const wrongMagic = Buffer.from(good); wrongMagic.write('glTX', 0);
  await refused('magic.glb', wrongMagic, 'model_not_glb');
  await refused('page.glb', HTML, 'model_not_glb');
  await refused('page.glb', HTML, 'model_not_glb', 'model/gltf-binary');   // the claimed type does not help
  await refused('png.glb', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 'model_not_glb');
  await refused('empty.glb', Buffer.alloc(0), 'model_not_glb');
  await refused('v1.glb', glb(gltfJson(), { version: 1 }), 'model_version');
  await refused('header-only.glb', good.subarray(0, 12), 'model_truncated');
  await refused('short-header.glb', good.subarray(0, 8), 'model_not_glb');
  await refused('cut.glb', good.subarray(0, good.length - 10), 'model_truncated');
  await refused('cut-in-json.glb', good.subarray(0, 60), 'model_truncated');
  const longChunk = Buffer.from(good); longChunk.writeUInt32LE(good.length, 12);
  await refused('chunk-past-end.glb', longChunk, 'model_truncated');
  await refused('bin-first.glb', glb(gltfJson(), { chunkType: 'BIN\0' }), 'model_not_glb');
});

test('GLB: the JSON chunk must be glTF 2', { skip }, async () => {
  await refused('html-inside.glb', glb(HTML), 'model_not_gltf');
  await refused('array.glb', glb('[1, 2, 3]'), 'model_not_gltf');
  await refused('no-asset.glb', glb('{"scenes": []}'), 'model_not_gltf');
  await refused('v1-json.glb', glb(gltfJson(undefined, { asset: { version: '1.0' } })), 'model_version');
});

test('glTF: must be JSON with asset.version 2.x', { skip }, async () => {
  await refused('page.gltf', HTML, 'model_not_gltf');
  await refused('page.gltf', HTML, 'model_not_gltf', 'model/gltf+json');
  await refused('binary.gltf', glb(), 'model_not_gltf');
  await refused('null.gltf', 'null', 'model_not_gltf');
  await refused('no-version.gltf', JSON.stringify({ asset: {} }), 'model_not_gltf');
  await refused('number-version.gltf', JSON.stringify({ asset: { version: 2 } }), 'model_not_gltf');
  await refused('v1.gltf', JSON.stringify(gltfJson(DATA_URI, { asset: { version: '1.0' } })), 'model_version');
  await refused('cut.gltf', JSON.stringify(gltfJson(DATA_URI)).slice(0, 80), 'model_not_gltf');
});

test('glTF: a file that points to separate buffers or textures is refused, and the answer names them', { skip }, async () => {
  const before = stored();
  const r = await upload('scene.gltf', JSON.stringify(gltfJson('scene.bin', { images: [{ uri: 'wood.png' }, { uri: DATA_URI }, { uri: 'https://example.com/a.png' }] })));
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'gltf_external_files');
  assert.match(r.json.error, /scene\.bin, wood\.png, https:\/\/example\.com\/a\.png/);
  assert.match(r.json.error, /GLB/);
  assert.deepEqual(stored(), before);
  await refused('outside.glb', glb(gltfJson(undefined, { images: [{ uri: 'wood.png' }] })), 'gltf_external_files');
  assert.deepEqual(externalUris(gltfJson('a.bin', { images: [{ uri: 'a.bin' }, { bufferView: 0 }, { uri: 'DATA:image/png;base64,AA==' }] })), ['a.bin']);
  assert.deepEqual(externalUris(gltfJson(DATA_URI)), []);
  // A GLB keeps its data in its own chunk.
  assert.deepEqual(externalUris(gltfJson()), []);
});

test('size: over the route\'s limit is a 413; a .gltf over its own limit is refused', { skip }, async () => {
  const before = stored();
  const big = Buffer.concat([glb(), Buffer.alloc(1024 * 1024)]);   // limit is 1 MB in this test
  const r = await upload('big.glb', big);
  assert.equal(r.status, 413, JSON.stringify(r.json));
  assert.equal(r.json.code, 'model_too_large');
  assert.match(r.json.error, /1 MB/);
  assert.deepEqual(stored(), before, 'the oversized upload was removed');
  assert.equal(GLTF_JSON_MAX_BYTES, 64 * 1024 * 1024);
});

test('other names are refused before anything is stored, with a 400', { skip }, async () => {
  const before = stored();
  for (const name of ['page.html', 'model.glb.html', 'script.js', 'noext', 'picture.svg']) {
    const r = await upload(name, glb());
    assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, 'model_format');
  }
  assert.deepEqual(stored(), before);
});

test('who may upload: not a viewer, not an outsider, not without a workspace; their files are removed', { skip }, async () => {
  const before = stored();
  assert.equal((await upload('tri.glb', glb(), { who: 'viewer' })).status, 403);
  assert.equal((await upload('tri.glb', glb(), { who: 'outsider' })).status, 404, 'no role: the 404 of a workspace that does not exist');
  assert.notEqual((await upload('tri.glb', glb(), { workspaceId: null })).status, 200);
  const anonymous = new FormData();
  anonymous.append('workspaceId', ids.workspace);
  anonymous.append('file', new Blob([glb()]), 'tri.glb');
  assert.equal((await fetch(`${base}/api/world3d/upload`, { method: 'POST', body: anonymous })).status, 401);
  // The refusal's clean-up runs when the response has finished.
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 50 && stored().length !== before.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(stored(), before);
});

// MARK: - /api/assets/upload

async function uploadAsset(name: string, content: Buffer | string, type: string) {
  const form = new FormData();
  form.append('workspaceId', ids.workspace);
  form.append('files', new Blob([content], { type }), name);
  const res = await fetch(`${base}/api/assets/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token('owner')}` }, body: form });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

test('/assets/upload does not take models: a GLB or glTF there is refused, whatever it claims to be', { skip }, async () => {
  for (const [name, content, type] of [
    ['tri.glb', glb(), 'model/gltf-binary'],
    ['tri.gltf', JSON.stringify(gltfJson(DATA_URI)), 'model/gltf+json'],
    ['tri.glb', glb(), 'application/octet-stream'],
  ] as const) {
    const r = await uploadAsset(name, content, type);
    // Refused by name, with the type it was sent as (it used to be dropped: "No files provided").
    assert.equal(r.status, 415, JSON.stringify(r.json));
    assert.equal(r.json.code, 'unsupported_file_type');
    assert.deepEqual([r.json.fileName, r.json.mimeType], [name, type]);
  }
});

test('/assets/upload names the stored file from the accepted type: "page.html" sent as a PNG is never served as a page', { skip }, async () => {
  for (const name of ['page.html', 'page.svg', 'page.glb', 'page']) {
    const r = await uploadAsset(name, HTML, 'image/png');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const file = r.json.data[0];
    assert.match(file.url, /^\/uploads\/user\/[0-9a-f-]{36}\.png$/);
    assert.equal(file.filename, name);
    const served = await fetch(base + file.url);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.equal((await uploadAsset('page.html', HTML, 'text/html')).status, 415);
});
