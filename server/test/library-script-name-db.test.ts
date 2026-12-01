/**
 * A library entry's "Name in the Screenplay" (`scriptName`, 2026-12-01;
 * lib/script-name.ts, migration 0013, docs/api-reference.md "Library", docs/PROJECT-PACKAGE.md
 * "library"), against a real database, through the real library, package and policy routes:
 *
 *  - characters, locations and props: POST and PATCH take it (trimmed; '' or null clears it;
 *    at most 200 characters, one line), GET returns it, null when there is none; a PATCH
 *    without it leaves it as it is; two entries may have the same one; a row from before the
 *    field (made without it) reads null and can be changed;
 *  - the project package carries it: written only when set (an account's address alone is no
 *    name and is left out), restored by the import, the same project.json when exported again;
 *  - a package from before (library entries without it) imports, every entry without one.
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
const cwd = tempDir('script-name-test');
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
const { sessionServerInfo } = await import('../src/lib/auto-analyze.js');
const { SCRIPT_NAME_MAX } = await import('../src/lib/script-name.js');

const run = randomUUID().slice(0, 8);
const id = () => randomUUID();
const ids = { owner: id(), wsA: id(), wsB: id(), routes: id(), project: id() };
const email = `owner-${run}@scriptname.test`;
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

/** The package with its project.json changed by `edit`, the checksum made right. */
async function repackaged(bytes: Buffer, edit: (project: any) => void): Promise<Buffer> {
  const entries = await entriesOf(bytes);
  const project = JSON.parse(entries.get('project.json')!.toString('utf8'));
  const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'));
  edit(project);
  const projectBytes = Buffer.from(JSON.stringify(project, null, 1) + '\n', 'utf8');
  manifest.projectSha256 = sha(projectBytes);
  entries.set('project.json', projectBytes);
  entries.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 1) + '\n', 'utf8'));
  return zipOf(entries);
}

/** The project's library as the app reads it: `[name, scriptName]` per list. */
async function namesOf(projectId: string) {
  const out: Record<string, [string, string | null][]> = {};
  for (const list of ['characters', 'locations', 'props']) {
    out[list] = (await json('GET', `/projects/${projectId}/${list}`)).data.map((e: any) => {
      assert.ok('scriptName' in e, `GET /projects/:id/${list} returns scriptName`);
      return [e.name, e.scriptName];
    });
  }
  return out;
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email, passwordHash: 'x', name: 'Person owner' });
  await db.insert(S.workspaces).values([
    { id: ids.wsA, name: 'Studio A', slug: `scriptname-a-${run}`, ownerId: ids.owner },
    { id: ids.wsB, name: 'Studio B', slug: `scriptname-b-${run}`, ownerId: ids.owner },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.wsA, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.wsB, userId: ids.owner, role: 'owner' },
  ]);
  await db.insert(S.projects).values([
    { id: ids.routes, workspaceId: ids.wsA, name: 'Routes', createdById: ids.owner },
    { id: ids.project, workspaceId: ids.wsA, name: 'Gangsta Bossa', createdById: ids.owner },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.routes, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
  ]);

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
  await db.delete(S.assets).where(inArray(S.assets.workspaceId, [ids.wsA, ids.wsB]));
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.wsA, ids.wsB]));
  await db.delete(S.users).where(eq(S.users.id, ids.owner));
  await (db as any).$client.end?.();
});

const KINDS = [
  { list: 'characters', one: 'characters', table: () => S.characters, name: 'Otávio "O Cobra" Valente', script: 'COBRA' },
  { list: 'locations', one: 'locations', table: () => S.locations, name: 'The rooftop supper club, Copacabana 1962', script: 'SUPPER CLUB – ROOFTOP' },
  { list: 'props', one: 'props', table: () => S.props, name: 'The silver cigarette case', script: 'CIGARETTE CASE' },
] as const;

for (const kind of KINDS) {
  test(`${kind.list}: POST, PATCH and GET take and return scriptName, with and without it, and clear it`, { skip }, async () => {
    const list = `/projects/${ids.routes}/${kind.list}`;
    const scriptNameOf = async (entryId: string) => (await json('GET', list)).data.find((e: any) => e.id === entryId).scriptName;

    // Without the field: null, in the answer and in GET.
    const plain = (await json('POST', list, { name: `${kind.name} (plain)` }, 201)).data;
    assert.equal(plain.scriptName, null, 'POST without scriptName answers null');
    assert.equal(await scriptNameOf(plain.id), null, 'GET says null');

    // With it: trimmed, not changed otherwise (no guessing, no upper-casing).
    const made = (await json('POST', list, { name: kind.name, description: 'd', scriptName: `  ${kind.script}  ` }, 201)).data;
    assert.equal(made.scriptName, kind.script, 'POST stores it trimmed');
    assert.equal(await scriptNameOf(made.id), kind.script, 'GET returns it');
    const lower = (await json('POST', list, { name: `${kind.name} (lower)`, scriptName: 'Cobra jr.' }, 201)).data;
    assert.equal(lower.scriptName, 'Cobra jr.', 'kept as typed');
    // POST with '' or null: none.
    assert.equal((await json('POST', list, { name: `${kind.name} (empty)`, scriptName: '' }, 201)).data.scriptName, null);
    assert.equal((await json('POST', list, { name: `${kind.name} (null)`, scriptName: null }, 201)).data.scriptName, null);
    // Not unique: a second entry may say the same.
    assert.equal((await json('POST', list, { name: `${kind.name} (twin)`, scriptName: kind.script }, 201)).data.scriptName, kind.script);

    // A PATCH without the field leaves it.
    assert.equal((await json('PATCH', `/${kind.one}/${made.id}`, { description: 'changed' })).data.scriptName, kind.script);
    assert.equal(await scriptNameOf(made.id), kind.script);
    // A PATCH sets it, on an entry that had none too.
    assert.equal((await json('PATCH', `/${kind.one}/${made.id}`, { scriptName: 'DAMA ' })).data.scriptName, 'DAMA');
    assert.equal((await json('PATCH', `/${kind.one}/${plain.id}`, { scriptName: kind.script })).data.scriptName, kind.script);
    assert.equal(await scriptNameOf(plain.id), kind.script);

    // Refused: too long, more than one line, not a string. Nothing is changed.
    const longest = 'X'.repeat(SCRIPT_NAME_MAX);
    assert.equal((await json('PATCH', `/${kind.one}/${made.id}`, { scriptName: longest })).data.scriptName, longest, `${SCRIPT_NAME_MAX} characters are taken`);
    for (const bad of ['X'.repeat(SCRIPT_NAME_MAX + 1), 'COBRA\nDAMA', 'COBRA\tDAMA', 42, ['COBRA']]) {
      const answer = await json('PATCH', `/${kind.one}/${made.id}`, { scriptName: bad }, 400);
      assert.equal(answer.code, 'validation_failed', JSON.stringify(bad));
      assert.equal(await scriptNameOf(made.id), longest, `${JSON.stringify(bad)} changed nothing`);
    }
    await json('POST', list, { name: 'Refused', scriptName: 'Y'.repeat(SCRIPT_NAME_MAX + 1) }, 400);

    // Cleared: '' (also only spaces) and null.
    assert.equal((await json('PATCH', `/${kind.one}/${made.id}`, { scriptName: '' })).data.scriptName, null, "'' clears it");
    assert.equal(await scriptNameOf(made.id), null);
    await json('PATCH', `/${kind.one}/${made.id}`, { scriptName: kind.script });
    assert.equal((await json('PATCH', `/${kind.one}/${made.id}`, { scriptName: '   ' })).data.scriptName, null, 'spaces only clear it');
    await json('PATCH', `/${kind.one}/${made.id}`, { scriptName: kind.script });
    assert.equal((await json('PATCH', `/${kind.one}/${made.id}`, { scriptName: null })).data.scriptName, null, 'null clears it');
    assert.equal(await scriptNameOf(made.id), null);

    // A row from before the field (made without naming it, as old data is): null, and it can be changed.
    const [old] = await db.insert(kind.table()).values({ projectId: ids.routes, name: `${kind.name} (old)` }).returning();
    assert.equal(await scriptNameOf(old.id), null);
    assert.equal((await json('PATCH', `/${kind.one}/${old.id}`, { name: `${kind.name} (old, renamed)` })).data.scriptName, null);
    assert.equal((await json('PATCH', `/${kind.one}/${old.id}`, { scriptName: kind.script })).data.scriptName, kind.script);
  });
}

test('GET /api/auth/me says server.libraryScriptName', () => {
  assert.equal(sessionServerInfo({}).libraryScriptName, true);
});

let first: Buffer;
let firstText = '';

test('the project package carries scriptName: written when set, restored by the import, the same project.json again', { skip }, async () => {
  await json('POST', `/projects/${ids.project}/characters`, { name: 'Otávio "O Cobra" Valente', scriptName: 'COBRA' }, 201);
  await json('POST', `/projects/${ids.project}/characters`, { name: 'A Dama', description: 'In black lace' }, 201);
  await json('POST', `/projects/${ids.project}/locations`, { name: 'The rooftop supper club, Copacabana 1962', scriptName: 'SUPPER CLUB – ROOFTOP' }, 201);
  // An account's address and nothing else is no name in the screenplay: left out of the package.
  await json('POST', `/projects/${ids.project}/props`, { name: 'The silver cigarette case', scriptName: email }, 201);

  first = await exportPackage(ids.project);
  const entries = await entriesOf(first);
  const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'));
  firstText = entries.get('project.json')!.toString('utf8');
  const lib = JSON.parse(firstText).library;
  assert.equal(manifest.formatVersion, 1, 'an optional field: the format version stays 1');
  assert.deepEqual(lib.characters.map((c: any) => [c.id, c.name, c.scriptName]), [
    ['character-1', 'A Dama', undefined], ['character-2', 'Otávio "O Cobra" Valente', 'COBRA'],
  ]);
  assert.ok(!('scriptName' in lib.characters[0]), 'written only when set');
  assert.deepEqual(lib.locations.map((l: any) => l.scriptName), ['SUPPER CLUB – ROOFTOP']);
  assert.ok(!('scriptName' in lib.props[0]), 'an address alone is left out');
  assert.equal(manifest.omitted.libraryEntries, 0, 'the entry itself travels');
  assert.doesNotMatch(firstText, new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no account address in the package');

  const { answer, job } = await importPackage(ids.wsB, first);
  assert.deepEqual(job.result.ignoredFields, []);
  assert.deepEqual(answer.data.package.library, { characters: 2, locations: 1, props: 1, states: 0, skipped: [], droppedReferences: 0 });
  assert.deepEqual(await namesOf(job.result.projectId), {
    characters: [['A Dama', null], ['Otávio "O Cobra" Valente', 'COBRA']],
    locations: [['The rooftop supper club, Copacabana 1962', 'SUPPER CLUB – ROOFTOP']],
    props: [['The silver cigarette case', null]],
  });
  const again = await entriesOf(await exportPackage(job.result.projectId));
  assert.equal(again.get('project.json')!.toString('utf8'), firstText, 'exported again: the same project.json');
});

test('a package from before scriptName (entries without it) imports, every entry without one', { skip }, async () => {
  assert.ok(first, 'the round trip ran first');
  const old = await repackaged(first, (project) => {
    for (const list of ['characters', 'locations', 'props']) for (const e of project.library[list]) delete e.scriptName;
  });
  assert.doesNotMatch((await entriesOf(old)).get('project.json')!.toString('utf8'), /scriptName/);
  const { answer, job } = await importPackage(ids.wsB, old);
  assert.deepEqual(job.result.ignoredFields, []);
  assert.deepEqual(answer.data.package.library.skipped, []);
  assert.deepEqual(await namesOf(job.result.projectId), {
    characters: [['A Dama', null], ['Otávio "O Cobra" Valente', null]],
    locations: [['The rooftop supper club, Copacabana 1962', null]],
    props: [['The silver cigarette case', null]],
  });
  // An entry whose scriptName is not what the format says is skipped and said, like one with a bad name.
  const bad = await repackaged(first, (project) => { project.library.locations[0].scriptName = ''; });
  const { answer: badAnswer } = await importPackage(ids.wsB, bad);
  assert.deepEqual(badAnswer.data.package.library.skipped, [{ kind: 'location', id: 'location-1', name: 'The rooftop supper club, Copacabana 1962', reason: 'schema' }]);
  assert.equal(badAnswer.data.package.library.characters, 2);
});
