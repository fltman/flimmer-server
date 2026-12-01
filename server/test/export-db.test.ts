/**
 * The editorial exports against a real database, through the real routers, auth and policy:
 * the order is the render's, deleted shots are left out, the package carries its media, and
 * an uploaded audio file's stored length never exceeds the file.
 *
 * Needs a SEPARATE test database (never `videoproducer`) with the schema pushed; see
 * `tracks-db.test.ts`. Without TEST_DATABASE_URL these tests are skipped. No AI provider.
 * Uploads go to a temporary working directory, not the checkout.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

// No answer of this file's server may name the server's folders (helpers/no-server-paths.ts).
const serverPaths = guardServerPaths();
after(() => serverPaths.assertClean());

/** unzip prints and writes non-ASCII names by the locale; the tests must not depend on the shell's. */
const UNZIP_ENV = { ...process.env, LC_ALL: 'en_US.UTF-8' };

// DB_DRIVER=pglite: the embedded database, in memory, migrated at import (no URL needed).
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
const cwd = tempDir('export-test');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { segmentFrames } = await import('../src/lib/render-filters.js');
const { loadPicture, plainMediaSrc } = await import('../src/services/exporters.js');
const { default: exportRoutes } = await import('../src/routes/export.js');
const { default: presetRoutes } = await import('../src/routes/export-presets.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');

const run = randomUUID().slice(0, 8);
const id = () => randomUUID();
const ids = {
  owner: id(), viewer: id(), outsider: id(), workspace: id(), project: id(),
  story: id(), story2: id(), sceneA: id(), sceneB: id(), sceneZ: id(),
  a1: id(), a2: id(), aDeleted: id(), b1: id(), b2: id(), z1: id(),
  still: id(), video: id(), clip1: id(), clip2: id(), track: id(),
};
type Who = 'owner' | 'viewer' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@export.test` });

let base = '';
let server: http.Server | undefined;

async function post(who: Who, path: string, body: unknown) {
  return fetch(base + '/api' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(who)}` },
    body: JSON.stringify(body),
  });
}

/** A mono 16-bit WAV with exactly `samples` samples. */
function wavFile(samples: number, rate = 44100): Buffer {
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / 20)), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'viewer', 'outsider'] as const).map((who) => ({
    id: ids[who], email: `${who}-${run}@export.test`, passwordHash: 'x', name: who,
  })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Export test', slug: `export-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Sjön i dimma', createdById: ids.owner });
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
  ]);
  // The second story sorts first by its scene's sortOrder alone; story order must win.
  await db.insert(S.stories).values([
    { id: ids.story, projectId: ids.project, name: 'Ett', sortOrder: 0 },
    { id: ids.story2, projectId: ids.project, name: 'Två', sortOrder: 1 },
  ]);
  await db.insert(S.scenes).values([
    { id: ids.sceneA, storyId: ids.story, name: 'A', sortOrder: 1 },
    { id: ids.sceneB, storyId: ids.story, name: 'B', sortOrder: 2 },
    { id: ids.sceneZ, storyId: ids.story2, name: 'Z', sortOrder: 0 },
  ]);
  // sortOrder restarts in every scene (the old exporters interleaved the scenes).
  await db.insert(S.shots).values([
    { id: ids.b2, sceneId: ids.sceneB, name: 'B2', sortOrder: 1, duration: 1.01 },
    { id: ids.a1, sceneId: ids.sceneA, name: 'A1', sortOrder: 0, duration: 0.34 },
    { id: ids.b1, sceneId: ids.sceneB, name: 'B1', sortOrder: 0, duration: null },
    { id: ids.aDeleted, sceneId: ids.sceneA, name: 'Raderad', sortOrder: 1, duration: 7, deletedAt: new Date() },
    { id: ids.a2, sceneId: ids.sceneA, name: 'A2', sortOrder: 2, duration: 2.5 },
    { id: ids.z1, sceneId: ids.sceneZ, name: 'Z1', sortOrder: 0, duration: 2 },
  ]);
  mkdirSync(join(cwd, 'uploads', 'user'), { recursive: true });
  writeFileSync(join(cwd, 'uploads', 'user', 'bild.png'), Buffer.from('not really a png'));
  writeFileSync(join(cwd, 'uploads', 'user', 'film.mp4'), Buffer.from('not really an mp4'));
  const asset = { workspaceId: ids.workspace, projectId: ids.project, createdById: ids.owner, fileSize: 1 };
  await db.insert(S.assets).values([
    { ...asset, id: ids.still, type: 'image', url: '/uploads/user/bild.png', filename: 'bild.png', mimeType: 'image/png', width: 800, height: 600 },
    { ...asset, id: ids.video, type: 'video', url: '/uploads/user/film.mp4', filename: 'film.mp4', mimeType: 'video/mp4' },
  ]);
  // A1: a still. A2: two clips (video with an in-point, then a clip without a take). B1, B2: no take.
  await db.insert(S.clips).values([
    { id: ids.clip2, shotId: ids.a2, name: 'Två', sortOrder: 1, duration: 1 },
    { id: ids.clip1, shotId: ids.a2, name: 'Ett', sortOrder: 0, duration: 1.5, clipStartOffset: 0.5 },
  ]);
  await db.insert(S.takes).values([
    { shotId: ids.a1, assetId: ids.still, version: 1, isSelected: true },
    { shotId: ids.a2, clipId: ids.clip1, assetId: ids.video, version: 1, isSelected: true },
    { shotId: ids.aDeleted, assetId: ids.still, version: 1, isSelected: true },
  ]);

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', exportRoutes);
  app.use('/api', presetRoutes);
  app.use('/api', audioRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  const people = [ids.owner, ids.viewer, ids.outsider];
  await db.delete(S.takes).where(inArray(S.takes.shotId, [ids.a1, ids.a2, ids.aDeleted])); // takes keep their assets alive
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, people));
  await db.delete(S.users).where(inArray(S.users.id, people));
  await (db as any).$client.end();
});

const spineOf = (xml: string) => [...xml.slice(xml.indexOf('<spine>')).matchAll(/\n {12}<(asset-clip|clip|gap) ([^>]*)>/g)].map((m) => ({
  tag: m[1],
  name: /name="([^"]*)"/.exec(m[2])![1],
  offset: Number(/offset="(\d+)/.exec(m[2])![1]),
  duration: Number(/duration="(\d+)/.exec(m[2])![1]),
  start: /start="(\d+)/.exec(m[2])?.[1],
}));

test('the FCPXML has the render\'s content list: same order, offsets and lengths; no deleted shot', { skip }, async () => {
  const res = await post('viewer', '/export/fcpxml', { projectId: ids.project });
  assert.equal(res.status, 200);
  const xml = await res.text();
  // What the render route concatenates (it maps exactly these segments to ffmpeg inputs).
  const { picture } = await loadPicture(ids.project, {}, (await import('../src/lib/own-media.js')).mediaCaller({ user: { userId: ids.owner }, get: () => undefined }));
  assert.deepEqual(picture.segments.map((s) => s.shot.name), ['A1', 'A2', 'A2', 'B1', 'B2', 'Z1']);
  const render = segmentFrames(picture.segments.map((s) => s.duration), 24);
  const spine = spineOf(xml);
  assert.deepEqual(spine.map((s) => [s.name, s.offset, s.duration]), picture.segments.map((s, i) => [s.shot.name, render[i].startFrame, render[i].frames]));
  assert.deepEqual(spine.map((s) => s.tag), ['clip', 'asset-clip', 'gap', 'gap', 'gap', 'gap']);
  assert.equal(spine[1].start, '12'); // the clip's in-point, 0.5 s
  assert.ok(!xml.includes('Raderad'));
  // Cumulative rounding: 0.34 s is 8 frames, and the next cut is at round(2.84 × 24) = 68.
  assert.deepEqual(spine.slice(0, 4).map((s) => s.offset), [0, 8, 44, 68]);
  // A plain export names its media relative to itself, as the package does (below).
  assert.ok(xml.includes('<media-rep kind="original-media" src="media/film.mp4"/>'));
});

test('a story, or a list of scenes, narrows every format; the request sets frame rate and size', { skip }, async () => {
  const story = await (await post('owner', '/export/fcpxml', { projectId: ids.project, storyId: ids.story })).text();
  assert.deepEqual(spineOf(story).map((s) => s.name), ['A1', 'A2', 'A2', 'B1', 'B2']);
  const scene = await (await post('owner', '/export/edl', { projectId: ids.project, sceneIds: [ids.sceneB] })).text();
  assert.deepEqual(scene.split('\n').filter((l) => l.startsWith('* FROM')), ['* FROM CLIP NAME: B1', '* FROM CLIP NAME: B2']);
  const csv = await (await post('owner', '/export/csv', { projectId: ids.project })).text();
  assert.deepEqual(csv.split('\n').slice(1).map((l) => l.split('","').slice(0, 3).join('|').replace(/^"/, '')), ['A|1|A1', 'A|2|A2', 'B|3|B1', 'B|4|B2', 'Z|5|Z1']);
  const davinci = await (await post('owner', '/export/davinci', { projectId: ids.project, fps: 25, width: 1280, height: 720 })).text();
  assert.ok(davinci.includes('<timebase>25</timebase>') && davinci.includes('<width>1280</width>'));
  assert.equal([...davinci.matchAll(/<pathurl>/g)].length, 2);
  const fcp25 = await (await post('owner', '/export/fcpxml', { projectId: ids.project, fps: 25, width: 1280, height: 720 })).text();
  assert.ok(fcp25.includes('<format id="r1" name="FFVideoFormat720p25" frameDuration="1/25s" width="1280" height="720"/>'));
  assert.equal((await post('owner', '/export/fcpxml', { projectId: ids.project, fps: 0 })).status, 400);
});

test('file names keep the project\'s letters; outsiders get nothing', { skip }, async () => {
  const expected: Record<string, [string, string]> = {
    fcpxml: ['Sjon_i_dimma.fcpxml', 'Sj%C3%B6n_i_dimma.fcpxml'], edl: ['Sjon_i_dimma.edl', 'Sj%C3%B6n_i_dimma.edl'],
    csv: ['Sjon_i_dimma_shots.csv', 'Sj%C3%B6n_i_dimma_shots.csv'], davinci: ['Sjon_i_dimma_resolve.xml', 'Sj%C3%B6n_i_dimma_resolve.xml'],
    'fcpxml-package': ['Sjon_i_dimma_fcpxml.zip', 'Sj%C3%B6n_i_dimma_fcpxml.zip'],
  };
  for (const [format, [ascii, encoded]] of Object.entries(expected)) {
    const res = await post('viewer', `/export/${format}`, { projectId: ids.project });
    assert.equal(res.status, 200, format);
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
    await res.arrayBuffer();
    const refused = await post('outsider', `/export/${format}`, { projectId: ids.project });
    assert.ok(refused.status === 403 || refused.status === 404, `${format}: outsider got ${refused.status}`);
  }
  assert.equal((await post('owner', '/export/fcpxml', { projectId: randomUUID() })).status, 404);
});

test('an uploaded audio file is stored with its real length, and its clip never runs past the file', { skip }, async () => {
  // 161 369 samples at 44.1 kHz: 3.65916 s (it used to be stored as 3.7).
  const real = 161369 / 44100;
  const form = new FormData();
  form.append('file', new Blob([wavFile(161369)], { type: 'audio/wav' }), 'rost.wav');
  const res = await fetch(`${base}/api/projects/${ids.project}/audio/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token('owner')}` }, body: form });
  assert.equal(res.status, 200);
  const clip = (await res.json() as any).data;
  assert.equal(clip.duration, 3.659);
  const [row] = await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, clip.id));
  assert.ok(row.duration <= real && row.endTime <= real, `stored ${row.duration}/${row.endTime}, file ${real}`);
  assert.ok(real - row.endTime < 0.002);
  await db.update(S.audioTracks).set({ timelineOffset: 1, volume: 0.5 }).where(eq(S.audioTracks.id, clip.id));

  const xml = await (await post('owner', '/export/fcpxml', { projectId: ids.project })).text();
  const audio = /<asset-clip ref="\w+" lane="-1" offset="(\d+)\/24s" name="rost\.wav" start="0s" duration="(\d+)\/24s" audioRole="([^"]*)">\s*<adjust-volume amount="([^"]+)"/.exec(xml);
  assert.ok(audio, 'the clip is a connected clip in lane -1:\n' + xml.slice(xml.indexOf('<spine>')));
  // Free at 1 s: inside A2's first clip (frames 8–44, source in-point 12): 12 + (24 − 8).
  assert.deepEqual([audio[1], audio[2], audio[4]], ['28', String(Math.floor(real * 24)), '-6.02dB']);
  assert.ok(audio[3].length > 0, 'the track has a name');
  assert.ok(xml.includes(`<md key="com.brattoo.flimmer.clipId" value="${clip.id}"/>`));
  assert.ok(xml.includes('<md key="com.brattoo.flimmer.exportVersion" value="2"/>'));
  // ffprobe read the real file: the asset is as long as the file, in its sample rate.
  assert.ok(xml.includes('duration="161369/44100s" hasAudio="1" audioSources="1" audioChannels="1" audioRate="44100"'));
});

test('no export a user takes away names the server\'s folders: the plain FCPXML, the DaVinci XML, the EDL, the CSV and the package\'s FCPXML', { skip }, async () => {
  const folders = [process.cwd(), realpathSync(process.cwd()), join(process.cwd(), 'uploads'), encodeURI(process.cwd())];
  const bodies: Record<string, string> = {};
  for (const format of ['fcpxml', 'davinci', 'edl', 'csv']) {
    const res = await post('viewer', `/export/${format}`, { projectId: ids.project });
    assert.equal(res.status, 200, format);
    bodies[format] = await res.text();
  }
  const zip = Buffer.from(await (await post('viewer', '/export/fcpxml-package', { projectId: ids.project })).arrayBuffer());
  bodies.package = zip.toString('latin1');   // the FCPXML and missing-media.txt are stored as text
  for (const [format, body] of Object.entries(bodies)) {
    for (const folder of folders) assert.ok(!body.includes(folder), `${format} names ${folder}`);
    assert.ok(!/file:\/\//.test(body), `${format} has a file:// address`);
    assert.ok(!/["'>]\/(Users|private|var|srv|home|Volumes|tmp)\//.test(body), `${format} has an absolute path`);
  }
  // The plain FCPXML and the DaVinci XML name the same files as the package holds.
  const plain = [...bodies.fcpxml.matchAll(/<media-rep kind="original-media" src="([^"]+)"/g)].map((m) => m[1]).sort();
  const pathurls = [...bodies.davinci.matchAll(/<pathurl>([^<]+)<\/pathurl>/g)].map((m) => m[1]).sort();
  assert.ok(plain.length >= 2 && plain.every((src) => /^media\/[^/]+$/.test(src)), plain.join(' '));
  assert.ok(pathurls.length >= 2 && pathurls.every((src) => /^media\/[^/]+$/.test(src)), pathurls.join(' '));
  assert.ok(plain.includes('media/film.mp4') && pathurls.includes('media/film.mp4'));
});

test('the names a plain export gives its media: media/<name>, two files of one name told apart; in local mode the file on the user\'s own Mac', () => {
  const server = plainMediaSrc(false);
  const a = join(process.cwd(), 'uploads', 'user', 'film one.mp4');
  const b = join(process.cwd(), 'uploads', 'generated', 'film one.mp4');
  assert.equal(server(a), 'media/film%20one.mp4');
  assert.equal(server(b), 'media/film%20one-2.mp4');
  assert.equal(server(a), 'media/film%20one.mp4');
  for (const src of [server(a), server(b)]) assert.ok(!src.includes(process.cwd()) && !src.startsWith('file:') && !src.startsWith('/'));
  assert.ok(plainMediaSrc(true)(a).startsWith('file:///'));
});

test('the package is a zip with the FCPXML and media/, referenced by relative URL', { skip }, async () => {
  const res = await post('viewer', '/export/fcpxml-package', { projectId: ids.project });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  const zip = Buffer.from(await res.arrayBuffer());
  assert.equal(String(zip.length), res.headers.get('content-length'));
  const out = join(cwd, 'package');
  writeFileSync(join(cwd, 'package.zip'), zip);
  execFileSync('unzip', ['-q', join(cwd, 'package.zip'), '-d', out], { stdio: 'pipe', env: UNZIP_ENV });
  const names = execFileSync('unzip', ['-Z1', join(cwd, 'package.zip')], { env: UNZIP_ENV }).toString().trim().split('\n').map((n) => n.normalize('NFC'));
  assert.equal(names[0], 'Sjön_i_dimma.fcpxml');
  assert.deepEqual(names.slice(1, 3), ['media/bild.png', 'media/film.mp4']);
  assert.equal(names.length, 4); // + the uploaded wav
  const xml = readFileSync(join(out, names[0].normalize('NFC')), 'utf8');
  const srcs = [...xml.matchAll(/<media-rep kind="original-media" src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(srcs.sort(), names.slice(1).sort());
  for (const src of srcs) assert.ok(readFileSync(join(out, src)).length > 0);
  assert.equal(readFileSync(join(out, 'media/film.mp4'), 'utf8'), 'not really an mp4');
});

test('the package carries the story\'s subtitles as <name>.srt when the app sends them; anything that is not SRT is refused', { skip }, async () => {
  const srt = '1\n00:00:01,000 --> 00:00:02,500\nGod morgon.\n\n2\n00:00:03,000 --> 00:00:04,000\nBåten går.\n';
  const res = await post('viewer', '/export/fcpxml-package', { projectId: ids.project, subtitles: srt });
  assert.equal(res.status, 200);
  writeFileSync(join(cwd, 'subs.zip'), Buffer.from(await res.arrayBuffer()));
  const names = execFileSync('unzip', ['-Z1', join(cwd, 'subs.zip')], { env: UNZIP_ENV }).toString().trim().split('\n').map((n) => n.normalize('NFC'));
  assert.deepEqual(names.slice(0, 2), ['Sjön_i_dimma.fcpxml', 'Sjön_i_dimma.srt'], names.join(' '));
  const out = join(cwd, 'subs');
  execFileSync('unzip', ['-q', join(cwd, 'subs.zip'), '-d', out], { stdio: 'pipe', env: UNZIP_ENV });
  assert.equal(readFileSync(join(out, 'Sjön_i_dimma.srt'.normalize('NFC')), 'utf8'), srt);
  for (const bad of ['', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHej\n', '1\n00:00:01 --> 00:00:02\nHej\n', srt.repeat(Math.ceil(901 * 1024 / srt.length))]) {
    const refused = await post('viewer', '/export/fcpxml-package', { projectId: ids.project, subtitles: bad });
    // Too large is refused by the schema (400) or, above the body limit, before it (413).
    assert.ok([400, 413].includes(refused.status), `refused (${refused.status}): ${bad.slice(0, 30)}`);
  }
  // Without subtitles: no .srt, as before.
  const plain = await post('viewer', '/export/fcpxml-package', { projectId: ids.project });
  writeFileSync(join(cwd, 'plain.zip'), Buffer.from(await plain.arrayBuffer()));
  assert.ok(!execFileSync('unzip', ['-Z1', join(cwd, 'plain.zip')], { env: UNZIP_ENV }).toString().includes('.srt'));
});

test('batch export uses the same builders (one file per scene)', { skip }, async () => {
  const res = await post('owner', `/projects/${ids.project}/batch-export`, { presetId: 'builtin-youtube', sceneIds: [ids.sceneB] });
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  const result = body.data.exports[0];
  assert.equal(result.status, 'success');
  const xml = readFileSync(join(cwd, result.url), 'utf8');
  assert.deepEqual(spineOf(xml).map((s) => [s.tag, s.name]), [['gap', 'B1'], ['gap', 'B2']]);
});
