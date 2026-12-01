/**
 * `npm run fetch-home` (services/fetch-home.ts) on the real database (PGlite) against a made-up
 * fal CDN: the dry run changes and fetches nothing; `--apply` fetches only from a provider's
 * result host, without a key, following no redirect, checks that a picture is a picture and a
 * film a film, never writes over a file that is there, points the asset at the local file and
 * deletes nothing. Assets in the trash, files that are there and addresses on other hosts are
 * left alone.
 *
 * Needs a SEPARATE test database (never `videoproducer`); PGlite under `test:bare`. Nothing
 * leaves the process.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const noDb: string | false = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: noDb ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
  FAL_KEY: '', FAL_API_KEY: '', OPENAI_API_KEY: '', OPENROUTER_API_KEY: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
delete process.env.FLIMMER_MODE;
const cwd = tempDir('fetch-home-db-test');
process.chdir(cwd);
fs.mkdirSync(join(cwd, 'uploads', 'generated'), { recursive: true });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
let film = Buffer.alloc(0);
let noFfmpeg: string | false = false;
try {
  const filmPath = join(cwd, 'made-film.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=1', '-pix_fmt', 'yuv420p', filmPath], { stdio: 'ignore' });
  film = fs.readFileSync(filmPath);
  fs.rmSync(filmPath);
} catch {
  noFfmpeg = 'no ffmpeg here';
}

// MARK: - The made-up CDN

const sentTo: string[] = [];
const headersSeen: Array<Record<string, string>> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  sentTo.push(`${String(init.method ?? 'GET').toUpperCase()} ${target.host}${target.pathname}`);
  headersSeen.push({ ...(init.headers ?? {}) });
  const p = target.pathname;
  if (target.host.endsWith('fal.media')) {
    if (p.endsWith('/gone.png')) return new Response('not here', { status: 404 });
    if (p.endsWith('/moved.png')) return new Response(null, { status: 302, headers: { Location: 'https://evil.example/elsewhere.png' } });
    if (p.endsWith('/text.png')) return new Response('this is not a picture', { status: 200 });
    if (p.endsWith('/text.mp4')) return new Response('this is not a film', { status: 200 });
    if (p.endsWith('.mp4')) return new Response(new Uint8Array(film), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
    return new Response(new Uint8Array(PNG), { status: 200, headers: { 'Content-Type': 'image/png' } });
  }
  throw new Error(`a test tried to reach ${target.host}`);
}) as typeof fetch;

const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { fetchHome, fetchHomeLines, parseFetchHomeArgs } = await import('../src/services/fetch-home.js');
const { resultHostOf } = await import('../src/lib/provider-hosts.js');
const { uploadsDir } = await import('../src/lib/paths.js');
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch({ everyNameIsPublic: true });

const run = randomUUID().slice(0, 8);
const ids = { user: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(), scene: randomUUID(), shot: randomUUID() };
const A = {
  providerUrl: randomUUID(), metadataSource: randomUUID(), present: randomUUID(), noSource: randomUUID(), otherHost: randomUUID(),
  notAFilm: randomUUID(), gone: randomUUID(), alreadyThere: randomUUID(), redirect: randomUUID(), trashed: randomUUID(),
  notAPicture: randomUUID(), goodFilm: randomUUID(),
};
const gen = (name: string) => join(uploadsDir('generated'), name);
const fal = (name: string) => `https://v3b.fal.media/files/b/made/${name}`;
const BEFORE_THERE = Buffer.from('a file that was already there');

before(async () => {
  if (noDb) return;
  await db.insert(S.users).values({ id: ids.user, email: `owner-${run}@fetch-home.test`, passwordHash: 'x', name: 'Owner of the test' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'fetch-home test', slug: `fetch-${run}`, ownerId: ids.user });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'fetch-home', createdById: ids.user });
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Story' });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Scene' });
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.scene, name: '1A' });
  const asset = (id: string, type: 'image' | 'video', assetUrl: string, extra: Record<string, unknown> = {}) => ({
    id, workspaceId: ids.workspace, projectId: ids.project, type, url: assetUrl, filename: `made-up-${id.slice(0, 4)}`, mimeType: type === 'image' ? 'image/png' : 'video/mp4', fileSize: 0, createdById: ids.user, ...extra,
  });
  fs.writeFileSync(gen('present.png'), PNG);
  fs.writeFileSync(gen(`fetched-${A.alreadyThere}.png`), BEFORE_THERE);
  await db.insert(S.assets).values([
    asset(A.providerUrl, 'image', fal('a.png')),
    asset(A.metadataSource, 'image', '/uploads/generated/b-lost.png', { metadata: { upscaleJobId: 'up-1', providerUrl: 'https://v3.fal.media/files/b/made/b.png' } }),
    asset(A.present, 'image', '/uploads/generated/present.png', { metadata: { providerUrl: fal('present.png') } }),
    asset(A.noSource, 'image', '/uploads/generated/lost-for-good.png'),
    asset(A.otherHost, 'image', 'https://storage.example.org/files/e.png'),
    asset(A.notAFilm, 'video', 'https://fal.media/files/text.mp4'),
    asset(A.gone, 'image', fal('gone.png')),
    asset(A.alreadyThere, 'image', fal('h.png')),
    asset(A.redirect, 'image', fal('moved.png')),
    asset(A.trashed, 'image', fal('trashed.png'), { deletedAt: new Date() }),
    asset(A.notAPicture, 'image', fal('text.png')),
    asset(A.goodFilm, 'video', fal('good.mp4')),
  ]);
  await db.insert(S.takes).values([
    { shotId: ids.shot, assetId: A.providerUrl, version: 1, isSelected: true },
    { shotId: ids.shot, assetId: A.providerUrl, version: 2, isSelected: false },
    { shotId: ids.shot, assetId: A.metadataSource, version: 3, isSelected: false },
  ]);
});

after(async () => {
  restorePinned();
  if (!noDb) {
    await db.delete(S.takes).where(eq(S.takes.shotId, ids.shot));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(eq(S.users.id, ids.user));
  }
  globalThis.fetch = realFetch;
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

const row = async (id: string) => (await db.select().from(S.assets).where(eq(S.assets.id, id)))[0];
const generated = () => listDir(uploadsDir('generated')).sort();

test('a result host is exactly one of the listed hosts, https, no port, no user', () => {
  assert.deepEqual(resultHostOf('https://v3b.fal.media/files/x.png'), { provider: 'fal', host: 'v3b.fal.media' });
  assert.deepEqual(resultHostOf('https://fal.media/files/x.png'), { provider: 'fal', host: 'fal.media' });
  for (const no of ['http://v3b.fal.media/x.png', 'https://v3b.fal.media:8443/x.png', 'https://u:p@v3b.fal.media/x.png',
    'https://v3b.fal.media.evil.example/x.png', 'https://evil.example/v3b.fal.media/x.png', 'https://queue.fal.run/x', '/uploads/x.png', 42]) {
    assert.equal(resultHostOf(no), null, String(no));
  }
});

test('the arguments: dry unless --apply', () => {
  assert.deepEqual(parseFetchHomeArgs([]), { apply: false, json: false });
  assert.deepEqual(parseFetchHomeArgs(['--apply', '--limit', '5']), { apply: true, json: false, limit: 5 });
  assert.ok('error' in parseFetchHomeArgs(['--limit', '0']));
  assert.ok('error' in parseFetchHomeArgs(['--workspace', 'not-an-id']));
  assert.ok('error' in parseFetchHomeArgs(['--force']));
});

test('the dry run lists what could be fetched, per provider and in all, and fetches and changes nothing', { skip: noDb }, async () => {
  const filesBefore = generated();
  const report = await fetchHome({ workspaceId: ids.workspace });
  assert.equal(report.applied, false);
  // fal: the provider url, the metadata address, not-a-film, gone, already-there, redirect, not-a-picture, the good film.
  assert.deepEqual(report.providers, [{ provider: 'fal', assets: 8, takes: 3, fetched: 0, failed: 0 }]);
  assert.deepEqual(report.total, { assets: 8, takes: 3, fetched: 0, failed: 0 });
  assert.deepEqual(report.otherHosts, [{ host: 'storage.example.org', assets: 1 }]);
  assert.equal(report.noSource, 1);
  assert.deepEqual(sentTo, [], 'nothing was fetched');
  assert.deepEqual(generated(), filesBefore, 'no file was written');
  assert.equal((await row(A.providerUrl)).url, fal('a.png'), 'no row was changed');
  const text = fetchHomeLines(report).join('\n');
  assert.match(text, /dry run/);
  assert.match(text, /fal: 8 asset\(s\), used by 3 take\(s\)/);
  assert.ok(!text.includes('https://') && !text.includes('made-up-'), 'no address and no file name is printed');
});

test('--apply fetches, checks and points the assets at their files; never over a file that is there; deletes nothing', { skip: noDb }, async () => {
  sentTo.length = 0; headersSeen.length = 0;
  const rowsBefore = (await db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace))).length;
  const report = await fetchHome({ workspaceId: ids.workspace, apply: true });
  const failed = Object.fromEntries(report.failures.map((f) => [f.reason, f.assets.sort()]));

  // A provider address in `url`: a new file under generated/, and the asset points at it.
  const a = await row(A.providerUrl);
  assert.equal(a.url, `/uploads/generated/fetched-${A.providerUrl}.png`);
  assert.deepEqual(fs.readFileSync(gen(`fetched-${A.providerUrl}.png`)), PNG);
  assert.equal(a.fileSize, PNG.length);
  assert.equal((a.metadata as any).fetchedHome.host, 'v3b.fal.media');
  assert.ok(!JSON.stringify(a).includes('fal.media/files'), 'the provider address is not kept anywhere new');
  // A missing own file with the address in metadata: the file comes back under its own name.
  const b = await row(A.metadataSource);
  assert.equal(b.url, '/uploads/generated/b-lost.png');
  assert.deepEqual(fs.readFileSync(gen('b-lost.png')), PNG);
  assert.equal((b.metadata as any).upscaleJobId, 'up-1', 'the rest of the metadata stays');

  // Never over a file that is there.
  assert.deepEqual(failed.already_there, [A.alreadyThere]);
  assert.deepEqual(fs.readFileSync(gen(`fetched-${A.alreadyThere}.png`)), BEFORE_THERE);
  assert.equal((await row(A.alreadyThere)).url, fal('h.png'));
  // What the answer is, checked like a new generation's; nothing of a refused one is left.
  assert.deepEqual(failed.not_a_picture, [A.notAPicture]);
  assert.deepEqual(failed[noFfmpeg ? 'cannot_check_film' : 'not_a_film'], noFfmpeg ? [A.goodFilm, A.notAFilm].sort() : [A.notAFilm]);
  assert.deepEqual(failed.not_found, [A.gone]);
  // A redirect points at something else: not followed.
  assert.deepEqual(failed.redirect, [A.redirect]);
  assert.ok(!sentTo.some((s) => s.includes('evil.example')), 'the redirect\'s target was not fetched');
  if (!noFfmpeg) {
    const g = await row(A.goodFilm);
    assert.equal(g.url, `/uploads/generated/fetched-${A.goodFilm}.mp4`);
    assert.deepEqual(fs.readFileSync(gen(`fetched-${A.goodFilm}.mp4`)), film);
  }
  for (const id of [A.notAPicture, A.notAFilm, A.gone, A.redirect]) {
    assert.ok(!fs.existsSync(gen(`fetched-${id}.png`)) && !fs.existsSync(gen(`fetched-${id}.mp4`)), `no file for ${id}`);
  }
  assert.ok(!generated().some((n) => n.includes('.part')), 'no temporary file is left');

  // Only the CDN, without any key; the trash, the file that is there and the other host untouched.
  assert.ok(sentTo.every((s) => s.startsWith('GET ') && /fal\.media\//.test(s)), sentTo.join(', '));
  assert.ok(headersSeen.every((h) => !Object.keys(h).some((k) => /authorization|key/i.test(k))), 'no key was sent');
  assert.ok(!sentTo.some((s) => s.includes('trashed') || s.includes('present') || s.includes('storage.example.org')));
  assert.equal((await row(A.trashed)).url, fal('trashed.png'));
  assert.equal((await db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace))).length, rowsBefore, 'no row was deleted');
  assert.equal((await db.select().from(S.takes).where(eq(S.takes.shotId, ids.shot))).length, 3, 'the takes are as they were');

  const fetched = noFfmpeg ? 2 : 3;
  assert.deepEqual(report.total, { assets: 8, takes: 3, fetched, failed: 8 - fetched });

  // Again: what came back is not looked for again; the rest is listed once more.
  sentTo.length = 0;
  const again = await fetchHome({ workspaceId: ids.workspace });
  assert.equal(again.total.assets, 8 - fetched);
  assert.deepEqual(sentTo, []);
});
