/**
 * The project package carries the library (docs/PROJECT-PACKAGE.md "library"):
 * the project's characters, locations and props, with their looks (entity states) and the
 * pictures their references point at, against a real database, through the real package,
 * library and policy routes.
 *
 * Found while filming: a package imported on another Mac had no characters, so a prompt's
 * "@A Dama" had nothing behind it. The tests:
 *
 *  - the round trip: a character with two references (one a workspace asset that only the
 *    library names) and a look, a location and a prop; exported, imported into a fresh project
 *    in another workspace, and read back through the library's own routes: names,
 *    descriptions, references pointing at the imported assets (with the same bytes), the looks;
 *    a picture used by the library, a look and the canvas travels once; exported again, the
 *    same project.json;
 *  - a package from before (no `library`, counts without it) still imports, with no library;
 *  - an entry or a look that cannot be restored is skipped and said, a reference to an asset
 *    that is not in the package is left out and counted, a field of a newer Flimmer is named,
 *    and the import is done with the rest.
 *
 * The database: DB_DRIVER=pglite (the embedded one) or a SEPARATE Postgres test database in
 * TEST_DATABASE_URL (never `videoproducer`); skipped without either. No AI provider, no network.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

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
const cwd = tempDir('package-library-test');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: packageRoutes } = await import('../src/routes/project-package.js');
const { default: libraryRoutes } = await import('../src/routes/library.js');
const { planZip, writeZip } = await import('../src/lib/zip.js');
const { readZipDirectory, readZipEntryBuffer } = await import('../src/lib/zip-read.js');
const { resetPackageJobs } = await import('../src/services/project-package/jobs.js');
const { uploadsFileForPath } = await import('../src/lib/paths.js');

const run = randomUUID().slice(0, 8);
const id = () => randomUUID();
const ids = {
  owner: id(), wsA: id(), wsB: id(), project: id(),
  face: id(), profile: id(), wedding: id(), trashed: id(), node: id(),
};
const email = `owner-${run}@package.test`;
const token = generateAccessToken({ userId: ids.owner, email });

let base = '';
let server: http.Server | undefined;

async function call(method: string, p: string, body?: Buffer | unknown, type = 'application/json') {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let payload: BodyInit | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = type;
    payload = Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body);
  }
  return fetch(base + '/api' + p, { method, headers, body: payload });
}

async function json(method: string, p: string, body?: unknown, status = 200): Promise<any> {
  const res = await call(method, p, body);
  const text = await res.text();
  assert.equal(res.status, status, `${method} ${p}: ${text}`);
  return JSON.parse(text);
}

async function settle(jobId: string): Promise<any> {
  for (let i = 0; i < 400; i++) {
    const { data } = await json('GET', `/project-packages/${jobId}`);
    if (['done', 'failed', 'canceled'].includes(data.job.status)) return data.job;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('the job did not finish');
}

async function exportPackage(projectId: string): Promise<Buffer> {
  const { data } = await json('POST', `/projects/${projectId}/package`, undefined, 202);
  const job = await settle(data.job.id);
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  const file = await call('GET', job.result.download.replace(/^\/api/, ''));
  assert.equal(file.status, 200);
  return Buffer.from(await file.arrayBuffer());
}

async function importPackage(workspaceId: string, bytes: Buffer): Promise<{ answer: any; job: any }> {
  const res = await call('POST', `/projects/import-package?workspaceId=${workspaceId}`, bytes, 'application/zip');
  const answer = await res.json() as any;
  assert.equal(res.status, 202, JSON.stringify(answer));
  const job = await settle(answer.data.job.id);
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  return { answer, job };
}

async function entriesOf(bytes: Buffer): Promise<Map<string, Buffer>> {
  const file = path.join(tempDir('read'), 'p.zip');
  fs.writeFileSync(file, bytes);
  const out = new Map<string, Buffer>();
  for (const e of await readZipDirectory(file, { maxEntries: 100000 })) out.set(e.name, await readZipEntryBuffer(file, e, 1 << 30));
  return out;
}

async function zipOf(entries: Map<string, Buffer>): Promise<Buffer> {
  const planned = await planZip([...entries].map(([name, data]) => ({ name, data })));
  const chunks: Buffer[] = [];
  const sink = new (await import('node:stream')).Writable({ write(chunk, _e, done) { chunks.push(Buffer.from(chunk)); done(); } });
  await writeZip(sink, planned);
  return Buffer.concat(chunks);
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The package with its project.json (and manifest) changed by `edit`, the checksum made right. */
async function repackaged(bytes: Buffer, edit: (project: any, manifest: any) => void): Promise<Buffer> {
  const entries = await entriesOf(bytes);
  const project = JSON.parse(entries.get('project.json')!.toString('utf8'));
  const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'));
  edit(project, manifest);
  const projectBytes = Buffer.from(JSON.stringify(project, null, 1) + '\n', 'utf8');
  manifest.projectSha256 = sha(projectBytes);
  entries.set('project.json', projectBytes);
  entries.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 1) + '\n', 'utf8'));
  return zipOf(entries);
}

const png = (n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`reference ${n} `.repeat(40))]);
const pictures = { face: png(1), profile: png(2), wedding: png(3), trashed: png(4) };
const fileOf = (name: keyof typeof pictures) => path.join(cwd, 'uploads', 'user', `${name}.png`);

/** The project's library as the app reads it (the library's own routes), with states. */
async function libraryOf(projectId: string) {
  const out: Record<string, any[]> = {};
  for (const list of ['characters', 'locations', 'props']) out[list] = (await json('GET', `/projects/${projectId}/${list}`)).data;
  return out;
}

/** The bytes of the file of each asset id, all of which must be assets of `projectId`. */
async function picturesOf(projectId: string, assetIds: string[]): Promise<string[]> {
  if (!assetIds.length) return [];
  const rows = await db.select().from(S.assets).where(inArray(S.assets.id, assetIds));
  assert.equal(rows.length, new Set(assetIds).size, 'every reference is an asset that is there');
  for (const r of rows) assert.equal(r.projectId, projectId, 'a reference points at an asset of the imported project');
  const byId = new Map(rows.map((r) => [r.id, r]));
  return assetIds.map((a) => sha(fs.readFileSync(uploadsFileForPath(byId.get(a)!.url)!)));
}

before(async () => {
  if (skip) return;
  for (const [name, bytes] of Object.entries(pictures)) {
    fs.mkdirSync(path.dirname(fileOf(name as keyof typeof pictures)), { recursive: true });
    fs.writeFileSync(fileOf(name as keyof typeof pictures), bytes);
  }
  await db.insert(S.users).values({ id: ids.owner, email, passwordHash: 'x', name: 'Person owner' });
  await db.insert(S.workspaces).values([
    { id: ids.wsA, name: 'Studio A', slug: `pkglib-a-${run}`, ownerId: ids.owner },
    { id: ids.wsB, name: 'Studio B', slug: `pkglib-b-${run}`, ownerId: ids.owner },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.wsA, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.wsB, userId: ids.owner, role: 'owner' },
  ]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.wsA, name: 'Blood on the Linen', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  const asset = (key: 'face' | 'profile' | 'wedding' | 'trashed', projectId: string | null, extra: Record<string, unknown> = {}) => ({
    id: ids[key], workspaceId: ids.wsA, projectId, createdById: ids.owner, type: 'image' as const, url: `/uploads/user/${key}.png`,
    filename: `${key}.png`, mimeType: 'image/png', fileSize: pictures[key].length, width: 512, height: 512, ...extra,
  });
  await db.insert(S.assets).values([
    asset('face', ids.project, { createdAt: new Date('2026-11-30T10:00:00Z') }),
    // A workspace asset (no project) that only the library names: it travels because of it.
    asset('profile', null, { createdAt: new Date('2026-11-30T10:01:00Z') }),
    asset('wedding', ids.project, { createdAt: new Date('2026-11-30T10:02:00Z') }),
    asset('trashed', ids.project, { deletedAt: new Date() }),
  ]);
  // The face is on the canvas too: one file in the package for the canvas, the library and the look.
  await db.insert(S.canvasObjects).values({ id: ids.node, projectId: ids.project, type: 'image', x: 0, y: 0, width: 512, height: 512, zIndex: 0,
    data: { url: '/uploads/user/face.png', assetId: ids.face, prompt: '@A Dama at the window' } });

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', packageRoutes);
  app.use('/api', libraryRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  resetPackageJobs();
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  const projectIds = (await db.select({ id: S.projects.id }).from(S.projects).where(inArray(S.projects.workspaceId, [ids.wsA, ids.wsB]))).map((p) => p.id);
  if (projectIds.length) {
    const entityIds: string[] = [];
    for (const table of [S.characters, S.locations, S.props]) {
      entityIds.push(...(await db.select({ id: table.id }).from(table).where(inArray(table.projectId, projectIds))).map((r) => r.id));
    }
    if (entityIds.length) await db.delete(S.entityStates).where(inArray(S.entityStates.entityId, entityIds));
    await db.delete(S.assets).where(inArray(S.assets.workspaceId, [ids.wsA, ids.wsB]));
  }
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.wsA, ids.wsB]));
  await db.delete(S.users).where(eq(S.users.id, ids.owner));
  await (db as any).$client.end?.();
});

let first: Buffer;
const made: Record<string, string> = {};

test('the round trip carries the library: entries, references to the imported assets, and looks', { skip }, async () => {
  // The library, made through its own routes (as the app makes it).
  const dama = (await json('POST', `/projects/${ids.project}/characters`, {
    name: 'A Dama', description: 'The lady of the house, in black lace', referenceAssetIds: [ids.face, ids.profile],
  }, 201)).data;
  made.character = dama.id;
  await json('POST', `/characters/${dama.id}/states`, {
    label: 'Wedding day', description: 'White linen, the veil up', referenceAssetIds: [ids.wedding, ids.face],
  }, 201);
  const house = (await json('POST', `/projects/${ids.project}/locations`, {
    name: 'The manor house', description: 'Stone, ivy, one lit window', referenceAssetIds: [ids.face],
  }, 201)).data;
  await json('POST', `/projects/${ids.project}/props`, { name: 'The bloodied sheet', description: 'Linen, stained' }, 201);
  // A reference to an asset in the trash (written straight into the row): it does not travel.
  await db.update(S.locations).set({ referenceAssetIds: [ids.face, ids.trashed] }).where(eq(S.locations.id, house.id));

  first = await exportPackage(ids.project);
  const entries = await entriesOf(first);
  const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'));
  const text = entries.get('project.json')!.toString('utf8');
  const project = JSON.parse(text);
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'no database id in the package');
  assert.doesNotMatch(text, /\/uploads\//, 'no server path in the package');
  assert.equal(manifest.formatVersion, 1, 'the library is an optional field: the format version stays 1');
  assert.equal(manifest.counts.characters, 1);
  assert.equal(manifest.counts.locations, 1);
  assert.equal(manifest.counts.props, 1);
  assert.equal(manifest.omitted.libraryEntries, 0);
  assert.equal(manifest.omitted.references, 1, 'the trashed reference, left out and counted');
  // Each picture once: face (canvas, character, look, location), profile, wedding; not the trashed one.
  assert.deepEqual(manifest.media.map((m: any) => m.sha256).sort(), [pictures.face, pictures.profile, pictures.wedding].map(sha).sort());
  const assetOf = (local: string) => project.assets.find((a: any) => a.id === local);
  const shaOf = (local: string) => assetOf(local).file.replace(/^media\/([0-9a-f]+)\..*$/, '$1');
  const lib = project.library;
  assert.ok(lib, 'project.json has the library');
  assert.equal(lib.characters.length, 1);
  const c = lib.characters[0];
  assert.equal(c.id, 'character-1');
  assert.equal(c.name, 'A Dama');
  assert.equal(c.description, 'The lady of the house, in black lace');
  assert.deepEqual(c.references.map(shaOf), [sha(pictures.face), sha(pictures.profile)]);
  assert.deepEqual(c.states.map((s: any) => [s.id, s.label, s.description, s.sortOrder]), [['state-1', 'Wedding day', 'White linen, the veil up', 0]]);
  assert.deepEqual(c.states[0].references.map(shaOf), [sha(pictures.wedding), sha(pictures.face)]);
  assert.deepEqual(lib.locations.map((l: any) => [l.id, l.name, l.references.map(shaOf)]), [['location-1', 'The manor house', [sha(pictures.face)]]]);
  assert.deepEqual(lib.props.map((p: any) => [p.id, p.name, p.description, p.references, p.states]), [['prop-1', 'The bloodied sheet', 'Linen, stained', [], []]]);

  // Into a fresh project in another workspace.
  const { answer, job } = await importPackage(ids.wsB, first);
  assert.deepEqual(answer.data.package.library, { characters: 1, locations: 1, props: 1, states: 1, skipped: [], droppedReferences: 0 });
  assert.deepEqual(job.result.library, answer.data.package.library);
  assert.deepEqual(job.result.ignoredFields, []);
  const imported = job.result.projectId;
  made.imported = imported;
  assert.notEqual(imported, ids.project);

  const back = await libraryOf(imported);
  assert.equal(back.characters.length, 1);
  const dama2 = back.characters[0];
  assert.notEqual(dama2.id, dama.id, 'a new row');
  assert.equal(dama2.name, 'A Dama');
  assert.equal(dama2.description, 'The lady of the house, in black lace');
  assert.equal(dama2.referenceAssetIds.length, 2);
  for (const r of dama2.referenceAssetIds) assert.ok(![ids.face, ids.profile].includes(r), 'the references are the imported assets, not the old ones');
  assert.deepEqual(await picturesOf(imported, dama2.referenceAssetIds), [sha(pictures.face), sha(pictures.profile)]);
  assert.equal(dama2.states.length, 1);
  const look = dama2.states[0];
  assert.equal(look.entityType, 'character');
  assert.equal(look.entityId, dama2.id);
  assert.equal(look.label, 'Wedding day');
  assert.equal(look.description, 'White linen, the veil up');
  assert.deepEqual(await picturesOf(imported, look.referenceAssetIds), [sha(pictures.wedding), sha(pictures.face)]);
  assert.equal(look.referenceAssetIds[1], dama2.referenceAssetIds[0], 'the face is one imported asset for the character and its look');
  // The look is also read by its own route.
  assert.deepEqual((await json('GET', `/characters/${dama2.id}/states`)).data.map((s: any) => s.id), [look.id]);
  assert.deepEqual(back.locations.map((l: any) => [l.name, l.description, l.referenceAssetIds.length, l.states.length]), [['The manor house', 'Stone, ivy, one lit window', 1, 0]]);
  assert.equal(back.locations[0].referenceAssetIds[0], dama2.referenceAssetIds[0]);
  assert.deepEqual(back.props.map((p: any) => [p.name, p.description, p.referenceAssetIds, p.states]), [['The bloodied sheet', 'Linen, stained', [], []]]);
  // The canvas node and the library share the one imported face.
  const [node] = await db.select().from(S.canvasObjects).where(eq(S.canvasObjects.projectId, imported));
  assert.equal((node.data as any).assetId, dama2.referenceAssetIds[0]);

  // Exported again: the same project.json (the library in the same order, with the same local ids).
  const again = await entriesOf(await exportPackage(imported));
  assert.equal(again.get('project.json')!.toString('utf8'), text);
});

test('a package from before the library (no `library`, counts without it) still imports, with no library', { skip }, async () => {
  assert.ok(first, 'the round trip ran first');
  const old = await repackaged(first, (project, manifest) => {
    delete project.library;
    for (const k of ['characters', 'locations', 'props']) delete manifest.counts[k];
    manifest.omitted.libraryEntries = 3; // what an older server said: not carried
  });
  const { answer, job } = await importPackage(ids.wsB, old);
  assert.deepEqual(job.result.ignoredFields, []);
  assert.deepEqual(answer.data.package.library, { characters: 0, locations: 0, props: 0, states: 0, skipped: [], droppedReferences: 0 });
  const back = await libraryOf(job.result.projectId);
  assert.deepEqual([back.characters.length, back.locations.length, back.props.length], [0, 0, 0]);
  // The rest of the project is there.
  const nodes = await db.select().from(S.canvasObjects).where(eq(S.canvasObjects.projectId, job.result.projectId));
  assert.equal(nodes.length, 1);
});

test('a library entry or look that cannot be restored is skipped and said; the import is done with the rest', { skip }, async () => {
  assert.ok(first, 'the round trip ran first');
  const damaged = await repackaged(first, (project) => {
    const lib = project.library;
    lib.characters[0].voice = 'a field of a newer Flimmer';              // named, left out
    lib.characters[0].references.push('asset-999');                     // no such asset: left out, counted
    lib.characters[0].states.push({ id: 'state-2', label: '', description: null, sortOrder: 1, references: [] }); // no label: skipped
    lib.characters.push({ id: 'character-2', description: 'no name', references: [], states: [], defaultCostume: null, notes: null }); // skipped
    lib.characters.push({ ...lib.characters[0], name: 'Twin', states: [] }); // id used twice: skipped
    lib.locations[0].references = 'asset-1';                            // not a list: left out, counted
    lib.props = 'not a list';                                           // every prop skipped, said once
  });
  const { answer, job } = await importPackage(ids.wsB, damaged);
  assert.deepEqual(job.result.ignoredFields, ['library.characters.*.voice']);
  const report = answer.data.package.library;
  assert.deepEqual(report.skipped, [
    { kind: 'state', id: 'state-2', name: '', reason: 'schema' },
    { kind: 'character', id: 'character-2', reason: 'schema' },
    { kind: 'character', id: 'character-1', name: 'Twin', reason: 'duplicate_id' },
    { kind: 'prop', reason: 'schema' },
  ]);
  assert.equal(report.droppedReferences, 2);
  assert.deepEqual([report.characters, report.locations, report.props, report.states], [1, 1, 0, 1]);
  const back = await libraryOf(job.result.projectId);
  assert.deepEqual(back.characters.map((c: any) => [c.name, c.referenceAssetIds.length, c.states.map((s: any) => s.label)]), [['A Dama', 2, ['Wedding day']]]);
  assert.deepEqual(back.locations.map((l: any) => [l.name, l.referenceAssetIds]), [['The manor house', []]]);
  assert.deepEqual(back.props, []);
});
