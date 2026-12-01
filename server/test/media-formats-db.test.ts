/**
 * Which media formats the server opens, on REAL files made here with this machine's ffmpeg,
 * through the places a file reaches ffmpeg: the sound upload (converted to WAV), the picture
 * and film upload (a film gets a thumbnail), a render input, and the probes.
 *
 * The input guard (`services/ffmpeg-exec.ts`: `-protocol_whitelist file` and a list of real
 * container formats) must not cost anyone a format they bring: every container below opens
 * under it. What it must refuse (a list of other files, a script) is refused, and a refusal
 * names the file's format and says what to do (`415 media_format_refused`).
 *
 * Skipped, with the reason, when there is no ffmpeg; a format whose encoder this ffmpeg lacks
 * is reported and left out. The routes need a SEPARATE test database (never `videoproducer`);
 * see `tracks-db.test.ts`. No provider, no network: nothing here is fetched.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import sharp from 'sharp';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

// No answer of this file's server may name the server's folders (helpers/no-server-paths.ts).
const serverPaths = guardServerPaths();
after(() => serverPaths.assertClean());

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skipDb = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skipDb ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
delete process.env.DATA_DIR; delete process.env.UPLOADS_DIR; delete process.env.FLIMMER_MODE;
const cwd = tempDir('media-formats');
process.chdir(cwd);
const media = path.join(cwd, 'media');
const out = path.join(cwd, 'out');
fs.mkdirSync(media); fs.mkdirSync(out);

const { runMedia, guardedArgs, mediaBinary, refusedFormat, MediaFormatRefusedError, INPUT_FORMATS, ffmpegStatus } = await import('../src/services/ffmpeg-exec.js');
const { generateVideoThumbnail } = await import('../src/services/thumbnails.js');
const { hasAudioStream } = await import('../src/services/nle-render.js');

const found = (name: string) => spawnSync('/usr/bin/which', [name]).status === 0;
const noFfmpeg = !ffmpegStatus().available || !found('ffmpeg') || !found('ffprobe') ? 'no ffmpeg/ffprobe on PATH' : false;
const listed = (flag: string) => (noFfmpeg ? '' : spawnSync('ffmpeg', ['-hide_banner', flag]).stdout.toString());
const encoders = new Set(listed('-encoders').split('\n').map((line) => line.trim().split(/\s+/)[1]).filter(Boolean));
const demuxers = new Set(listed('-demuxers').split('\n').slice(4).flatMap((line) => (line.trim().split(/\s+/)[1] ?? '').split(',')).filter(Boolean));
const aac = encoders.has('aac_at') ? 'aac_at' : 'aac';

// MARK: - The samples

type Kind = 'film' | 'sound' | 'picture';
interface Sample { name: string; kind: Kind; demuxer: string; needs: string[]; args: string[] }
const FILM = ['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=24:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest'];
const TONE = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2'];
const STILL = ['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=1:duration=1', '-frames:v', '1'];
const h264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', aac];
const film = (name: string, demuxer: string, needs: string[], ...codec: string[]): Sample => ({ name, kind: 'film', demuxer, needs, args: [...FILM, ...codec] });
const sound = (name: string, demuxer: string, needs: string[], ...codec: string[]): Sample => ({ name, kind: 'sound', demuxer, needs, args: [...TONE, ...codec] });
const picture = (name: string, demuxer: string, needs: string[] = []): Sample => ({ name, kind: 'picture', demuxer, needs, args: STILL });

/** Every container a person plausibly brings; each must open under the guard. */
const SAMPLES: Sample[] = [
  film('h264.mp4', 'mov', ['libx264'], ...h264),
  film('h264.mov', 'mov', ['libx264'], ...h264),
  film('h264.m4v', 'mov', ['libx264'], ...h264),
  film('h264.3gp', 'mov', ['libx264'], ...h264),
  film('prores.mov', 'mov', ['prores_ks'], '-c:v', 'prores_ks', '-c:a', 'pcm_s16le'),
  film('h264.mkv', 'matroska', ['libx264'], ...h264),
  film('vp9.mkv', 'matroska', ['libvpx-vp9', 'libopus'], '-c:v', 'libvpx-vp9', '-b:v', '200k', '-c:a', 'libopus'),
  film('vp9.webm', 'matroska', ['libvpx-vp9', 'libopus'], '-c:v', 'libvpx-vp9', '-b:v', '200k', '-c:a', 'libopus'),
  film('vp8.webm', 'matroska', ['libvpx', 'libvorbis'], '-c:v', 'libvpx', '-b:v', '200k', '-c:a', 'libvorbis'),
  film('mpeg4.avi', 'avi', ['mpeg4', 'libmp3lame'], '-c:v', 'mpeg4', '-c:a', 'libmp3lame'),
  film('wmv2.wmv', 'asf', ['wmv2', 'wmav2'], '-c:v', 'wmv2', '-c:a', 'wmav2'),
  // Short groups of pictures: the thumbnail is taken at 0.5 s, and in a transport stream ffmpeg
  // finds no picture there when the stream's only key frame is its first (so with or without the guard).
  film('h264.ts', 'mpegts', ['libx264'], ...h264, '-g', '6', '-bf', '0', '-f', 'mpegts'),
  film('mpeg2.mpg', 'mpeg', ['mpeg2video', 'mp2'], '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpeg'),
  film('h264.flv', 'flv', ['libx264'], ...h264),
  film('theora.ogv', 'ogg', ['libtheora', 'libvorbis'], '-c:v', 'libtheora', '-c:a', 'libvorbis'),
  sound('vorbis.ogg', 'ogg', ['libvorbis'], '-c:a', 'libvorbis'),
  sound('opus.opus', 'ogg', ['libopus'], '-c:a', 'libopus'),
  sound('flac.flac', 'flac', ['flac'], '-c:a', 'flac'),
  sound('pcm.aiff', 'aiff', [], '-c:a', 'pcm_s16be'),
  sound('pcm.wav', 'wav', [], '-c:a', 'pcm_s16le'),
  sound('rf64.wav', 'wav', [], '-c:a', 'pcm_s16le', '-rf64', 'always'),
  sound('pcm.w64', 'w64', [], '-c:a', 'pcm_s16le', '-f', 'w64'),
  sound('mp3.mp3', 'mp3', ['libmp3lame'], '-c:a', 'libmp3lame'),
  sound('aac.m4a', 'mov', [aac], '-c:a', aac),
  sound('alac.m4a', 'mov', ['alac'], '-c:a', 'alac'),
  sound('aac.aac', 'aac', [aac], '-c:a', aac, '-f', 'adts'),
  sound('ac3.ac3', 'ac3', ['ac3'], '-c:a', 'ac3'),
  sound('pcm.caf', 'caf', [], '-c:a', 'pcm_s16le'),
  sound('wma.wma', 'asf', ['wmav2'], '-c:a', 'wmav2'),
  sound('opus.mka', 'matroska', ['libopus'], '-c:a', 'libopus', '-f', 'matroska'),
  picture('still.png', 'png_pipe'), picture('still.jpg', 'image2', ['mjpeg']), picture('still.tiff', 'tiff_pipe', ['tiff']), picture('still.bmp', 'bmp_pipe', ['bmp']),
];
/** Real media in formats that are NOT on the list: accepted before the guard, refused now, by name. */
const UNLISTED: Sample[] = [
  sound('pcm.au', 'au', [], '-c:a', 'pcm_s16be', '-f', 'au'),
  film('h264.nut', 'nut', ['libx264'], ...h264, '-f', 'nut'),
];

const made = new Map<string, string>();
const left: string[] = [];
function make(sample: Sample): string | null {
  if (made.has(sample.name)) return made.get(sample.name)!;
  if (sample.needs.some((encoder) => !encoders.has(encoder)) || !demuxers.has(sample.demuxer)) { left.push(sample.name); return null; }
  const file = path.join(media, sample.name);
  // The server's own `-f lavfi` inputs are not file inputs, so this is how the server itself would call it.
  const r = spawnSync(mediaBinary('ffmpeg'), guardedArgs('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...sample.args, file]), { encoding: 'utf8' });
  if (r.status !== 0) { left.push(`${sample.name} (${r.stderr.trim().split('\n').pop()})`); return null; }
  made.set(sample.name, file);
  return file;
}
const probe = (file: string, entries: string) => runMedia('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'default=nw=1:nk=1', file], 15000).toString().trim();
/** The same call WITHOUT the guard: what the server did before 2026-11-16. */
const unguarded = (bin: 'ffmpeg' | 'ffprobe', args: string[]) => spawnSync(mediaBinary(bin), args, { encoding: 'utf8' });

// MARK: - ffmpeg itself

test('every container a person brings opens under the guard: probed, converted, thumbnailed and read as a render input', { skip: noFfmpeg }, async (t) => {
  const opened: string[] = [];
  for (const sample of SAMPLES) {
    const file = make(sample);
    if (!file) continue;
    assert.equal(refusedFormat(file), null, `${sample.name} is not refused`);
    assert.ok(probe(file, 'format=format_name').split(',').includes(sample.demuxer), `${sample.name} is read by the ${sample.demuxer} demuxer`);
    if (sample.kind !== 'picture') {
      // routes/audio.ts: the length, and the conversion to WAV on upload.
      const seconds = Number(probe(file, 'format=duration'));
      assert.ok(seconds > 1.5 && seconds < 2.6, `${sample.name}: ${seconds} s`);
      const wav = path.join(out, `${sample.name}.wav`);
      runMedia('ffmpeg', ['-v', 'error', '-y', '-i', file, '-c:a', 'pcm_s16le', wav], 60000);
      assert.ok(Number(probe(wav, 'format=duration')) > 1.5, `${sample.name} became a WAV with its sound`);
      assert.equal(await hasAudioStream(file), true, `${sample.name}: the render's probe finds the sound`);
    }
    if (sample.kind === 'film') {
      // services/thumbnails.ts, as the upload route calls it.
      const thumb = await generateVideoThumbnail(file, `thumb-${sample.name}`);
      assert.match(thumb ?? '', /^\/uploads\/thumbs\/.+\.webp$/, `${sample.name} got a thumbnail`);
      assert.equal((await sharp(path.join(cwd, thumb!)).metadata()).width, 400);
      runMedia('ffmpeg', ['-v', 'error', '-y', '-i', file, '-t', '0.5', '-map', '0:v:0', '-f', 'null', '-'], 60000);   // a film input of the render
    }
    if (sample.kind === 'picture') {
      // services/nle-render.ts: a picture input of the render.
      runMedia('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-framerate', '24', '-t', '0.5', '-i', file, '-f', 'null', '-'], 60000);
    }
    opened.push(sample.name);
  }
  // WebP comes from sharp here (this ffmpeg may have no WebP encoder): it is a render input too.
  const webp = path.join(media, 'still.webp');
  await sharp({ create: { width: 160, height: 120, channels: 3, background: '#336699' } }).webp().toFile(webp);
  runMedia('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-framerate', '24', '-t', '0.5', '-i', webp, '-f', 'null', '-'], 60000);
  t.diagnostic(`opened under the guard: ${opened.join(', ')}, still.webp`);
  if (left.length) t.diagnostic(`left out (this ffmpeg cannot make them): ${left.join(', ')}`);
  // The formats the app's own pickers offer must never be among the ones left out here.
  for (const must of ['h264.mp4', 'pcm.wav', 'pcm.aiff', 'flac.flac', 'still.png', 'still.jpg']) assert.ok(opened.includes(must), `${must} was tested`);
});

test('what is not on the list is refused by name: real media in an unlisted format, a list of other files, a script', { skip: noFfmpeg }, () => {
  for (const sample of UNLISTED) {
    const file = make(sample);
    if (!file) continue;
    // Before the guard this opened; that is the change of behaviour, and it is said by name.
    assert.equal(unguarded('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name', '-of', 'default=nw=1:nk=1', file]).stdout.trim(), sample.demuxer);
    assert.equal(refusedFormat(file), sample.demuxer, sample.name);
    assert.ok(!INPUT_FORMATS.split(',').includes(sample.demuxer));
  }
  const wav = make(SAMPLES.find((s) => s.name === 'pcm.wav')!)!;
  const lists: [string, string, string][] = [
    ['list.wav', `ffconcat version 1.0\nfile '${wav}'\nfile '${wav}'\n`, 'concat'],
    ['meta.mp3', ';FFMETADATA1\ntitle=x\n', 'ffmetadata'],
    ['subs.mp4', '1\n00:00:00,000 --> 00:00:01,000\nhej\n\n', 'srt'],
  ];
  for (const [name, content, format] of lists) {
    if (!demuxers.has(format)) continue;
    const file = path.join(media, name);
    fs.writeFileSync(file, content);
    assert.equal(refusedFormat(file), format, name);
  }
  // Something ffmpeg does not know at all.
  const noise = path.join(media, 'noise.mp3');
  fs.writeFileSync(noise, 'this is not media, whatever its name says\n'.repeat(40));
  assert.equal(refusedFormat(noise), 'unknown');
  assert.equal(refusedFormat(path.join(media, 'missing.mp4')), 'unknown');

  // The refusal's words: the file, its format, and what to do.
  const err = new MediaFormatRefusedError('au', 'röst.au');
  assert.deepEqual([err.status, err.code, err.format], [415, 'media_format_refused', 'au']);
  assert.match(err.message, /^"röst\.au" is Sun AU sound, which this server does not open\. Convert it to MP4 or MOV \(film\), or to WAV, MP3, M4A or FLAC \(sound\), and add it again\.$/);
  assert.match(new MediaFormatRefusedError('concat').message, /^The file is an ffmpeg concat script \(a list of other files\), which this server does not open\./);
  assert.match(new MediaFormatRefusedError('wv').message, /WavPack/);
  assert.match(new MediaFormatRefusedError('xyz').message, /in the format "xyz"/);
  assert.match(new MediaFormatRefusedError('unknown', 'x.mp3').message, /^"x\.mp3" is not a film, sound or picture file that this server can read\./);
});

test('the list names only real demuxers of single files, and none that opens other files or any file', { skip: noFfmpeg }, () => {
  const list = INPUT_FORMATS.split(',');
  assert.equal(new Set(list).size, list.length, 'no name twice');
  for (const dangerous of ['concat', 'hls', 'applehttp', 'dash', 'imf', 'webm_dash_manifest', 'sdp', 'rtsp', 'rtp', 'sap', 'lavfi', 'ffmetadata',
    'tedcaptions', 'srt', 'ass', 'webvtt', 'tty', 'bin', 'xbin', 'adf', 'idf', 'data', 'rawvideo', 's16le', 'mpjpeg', 'live_flv']) {
    assert.ok(!list.includes(dangerous), dangerous);
  }
  // A name that this ffmpeg does not have would be a typing error that silently refuses a format.
  const aliases = new Set(['mp4', 'm4a', '3gp', '3g2', 'mj2', 'webm']);   // spelled in the names of `mov` and `matroska`
  for (const name of list) assert.ok(demuxers.has(name) || aliases.has(name), `${name} is a demuxer of this ffmpeg`);
});

// MARK: - The upload routes

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { UPLOADS_ROOT } = await import('../src/lib/paths.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID(), project: randomUUID() };
const token = generateAccessToken({ userId: ids.owner, email: `owner-${run}@formats.test` });
let base = '';
let server: http.Server | undefined;
const skip = skipDb || noFfmpeg;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@formats.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Formats', slug: `formats-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Formats', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', assetRoutes);
  app.use('/api', audioRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project)).catch(() => undefined);
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(inArray(S.users.id, [ids.owner]));
  }
  process.chdir(path.join(cwd, '..'));
  removeDir(cwd);
});

async function send(route: string, field: string, file: string, type: string, name: string, extra: Record<string, string> = {}) {
  const form = new FormData();
  form.append(field, new Blob([fs.readFileSync(file)], { type }), name);
  for (const [key, value] of Object.entries(extra)) form.append(key, value);
  const res = await fetch(`${base}/api${route}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
const filesIn = (folder: string) => (fs.existsSync(path.join(UPLOADS_ROOT, folder)) ? listDir(path.join(UPLOADS_ROOT, folder)).filter((n) => !n.startsWith('.')) : []);

test('sound upload: every sound format is converted to WAV; an unlisted or unreadable one is refused by name and nothing is kept', { skip }, async () => {
  const route = `/projects/${ids.project}/audio/upload`;
  // What the Flimmer app offers (MP3, WAV, M4A, AAC, Ogg, FLAC, AIFF), and what another client can send.
  const types: Record<string, string> = { '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.aiff': 'audio/aiff', '.wav': 'audio/wav', '.w64': 'audio/x-w64',
    '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ac3': 'audio/ac3', '.caf': 'audio/x-caf', '.wma': 'audio/x-ms-wma', '.mka': 'audio/x-matroska' };
  for (const sample of SAMPLES.filter((s) => s.kind === 'sound')) {
    const file = make(sample);
    if (!file) continue;
    const res = await send(route, 'file', file, types[path.extname(sample.name)], sample.name);
    assert.equal(res.status, 200, `${sample.name}: ${res.text}`);
    assert.match(res.json.data.url, /^\/uploads\/audio\/.+\.wav$/, `${sample.name} is stored as WAV`);
    assert.ok(res.json.data.duration > 1.5 && res.json.data.duration < 2.6, `${sample.name}: ${res.json.data.duration} s`);
    assert.ok(res.json.data.waveform.length > 10, `${sample.name} has a waveform`);
  }
  const kept = filesIn('audio').length;

  const refusals: [string, string, string, RegExp][] = [];
  const au = make(UNLISTED[0]);
  if (au) refusals.push([au, 'röst.au', 'au', /^"röst\.au" is Sun AU sound, which this server does not open\. Convert it to/]);
  const script = path.join(media, 'script.mp3');
  fs.writeFileSync(script, `ffconcat version 1.0\nfile '${make(SAMPLES.find((s) => s.name === 'pcm.wav')!)}'\n`);
  refusals.push([script, 'lista.mp3', 'concat', /an ffmpeg concat script \(a list of other files\)/]);
  const noise = path.join(media, 'noise.mp3');
  fs.writeFileSync(noise, 'this is not media, whatever its name says\n'.repeat(40));
  refusals.push([noise, 'brus.mp3', 'unknown', /^"brus\.mp3" is not a film, sound or picture file that this server can read\./]);
  for (const [file, name, format, words] of refusals) {
    const res = await send(route, 'file', file, 'audio/mpeg', name);
    assert.deepEqual([res.status, res.json?.code, res.json?.format], [415, 'media_format_refused', format], `${name}: ${res.text}`);
    assert.match(res.json.error, words);
    assert.match(res.json.error, /and add it again\.$/);
  }
  assert.equal(filesIn('audio').length, kept, 'nothing of a refused upload is left in uploads/audio');
  const rows = await db.select().from(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project));
  assert.ok(!rows.some((row) => /röst|lista|brus/.test(row.originalName ?? '')), 'and no track was made of one');
});

test('film upload: MP4, MOV and WebM under their own types get a thumbnail; another listed container under one of them is refused as the wrong container, an unlisted one by name', { skip }, async () => {
  const fields = { workspaceId: ids.workspace, projectId: ids.project };
  // The route takes video/mp4, video/quicktime and video/webm, and the file must be that
  // container (services/ffmpeg-exec.ts, `FILM_CONTAINERS`). Until 2026-11-16 the first and
  // the last took anything ffmpeg reads: a Matroska file sent as `video/mp4` was accepted.
  const TYPES: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', '3gp': 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
  for (const name of ['h264.mp4', 'h264.m4v', 'h264.3gp', 'h264.mov', 'vp9.webm', 'vp8.webm']) {
    const file = make(SAMPLES.find((s) => s.name === name)!);
    if (!file) continue;
    const res = await send('/assets/upload', 'files', file, TYPES[name.split('.').pop()!], name, fields);
    assert.equal(res.status, 200, `${name}: ${res.text}`);
  }
  const taken = filesIn('user').length;
  for (const [name, is] of [['h264.mkv', 'Matroska (MKV)'], ['vp9.mkv', 'Matroska (MKV)'], ['mpeg4.avi', 'AVI'], ['wmv2.wmv', 'Windows Media (ASF/WMV)'], ['h264.ts', 'an MPEG transport stream'], ['vp9.webm', 'WebM']] as const) {
    const file = make(SAMPLES.find((s) => s.name === name)!);
    if (!file) continue;
    const res = await send('/assets/upload', 'files', file, 'video/mp4', name, fields);
    assert.deepEqual([res.status, res.json?.code, res.json?.reason], [415, 'film_not_readable', 'wrong_container'], `${name}: ${res.text}`);
    assert.ok(String(res.json.error).includes(`(it is ${is}, sent as MP4)`), `${name}: ${res.json.error}`);
  }
  assert.equal(filesIn('user').length, taken, 'nothing of a refused upload is left in uploads/user');
  // The thumbnails are made after the answer: wait for the rows to have them (no fixed sleep).
  const rows = async () => db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
  for (let n = 0; n < 600 && (await rows()).some((row) => !row.thumbnailUrl); n++) await new Promise((r) => setImmediate(r)).then(() => new Promise((r) => setTimeout(r, 50)));
  for (const row of await rows()) assert.match(row.thumbnailUrl ?? '', /^\/uploads\/thumbs\//, `${row.filename} has a thumbnail`);
  const kept = filesIn('user').length;

  const nut = make(UNLISTED[1]);
  if (nut) {
    const res = await send('/assets/upload', 'files', nut, 'video/mp4', 'film.nut', fields);
    assert.deepEqual([res.status, res.json?.code, res.json?.format], [415, 'media_format_refused', 'nut'], res.text);
    assert.match(res.json.error, /^"film\.nut" is a NUT file, which this server does not open\. Convert it to MP4 or MOV \(film\)/);
  }
  const playlist = path.join(media, 'playlist.mp4');
  fs.writeFileSync(playlist, `ffconcat version 1.0\nfile '${make(SAMPLES.find((s) => s.name === 'h264.mp4')!)}'\n`);
  const res = await send('/assets/upload', 'files', playlist, 'video/mp4', 'lista.mp4', fields);
  assert.deepEqual([res.status, res.json?.code, res.json?.format], [415, 'media_format_refused', 'concat'], res.text);
  assert.equal(filesIn('user').length, kept, 'nothing of a refused upload is left in uploads/user');
  assert.ok(!(await rows()).some((row) => /nut|lista/.test(row.filename)), 'and no asset was made of one');
});
