/**
 * Films and animated pictures through the upload route and the render, on REAL files made
 * here with this machine's ffmpeg:
 *
 *  1. A file that is no film is refused AT UPLOAD (`415 film_not_readable`, with a reason),
 *     and nothing of it is kept: cut short, text under a film's name, empty, sound without a
 *     picture, another container than its type says (MP4, MOV and WebM are each held to
 *     theirs; a QuickTime file sent as MP4 is taken and stored as MOV). A real film is taken.
 *  2. MOV (`video/quicktime`), as an iPhone and a screen recording make it: H.264, HEVC,
 *     10-bit HEVC tagged as HLG, ProRes, and a clip with a rotation (a phone held upright).
 *     Each is accepted, stored as `.mov` whatever the client called it, gets a thumbnail, and
 *     a render with it is a film with the clip in it, upright; with the system's ffmpeg AND
 *     with the one the Flimmer app carries (see `BUNDLED` below; skipped with the reason
 *     when it is not on this machine).
 *  3. An animated GIF or PNG as a shot's still: the film shows its FIRST frame, in the render
 *     (both ffmpegs) and in the exports, whose package carries that frame as a PNG.
 *
 * Nobody looks at a picture here: "upright" and "the first frame" are measured (where the
 * black bars are, PSNR against the extracted frame), and colour is reported as the output's
 * pixel format and tags only.
 *
 * The routes need a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`.
 * No provider, no network: nothing here is fetched.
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

/** The ffmpeg the Flimmer app carries: a folder with `ffmpeg` and `ffprobe` in it. */
const BUNDLED = [
  process.env.FLIMMER_BUNDLED_FFMPEG_DIR ?? '',
].find((dir) => dir && fs.existsSync(path.join(dir, 'ffmpeg')) && fs.existsSync(path.join(dir, 'ffprobe'))) ?? null;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skipDb ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
delete process.env.DATA_DIR; delete process.env.UPLOADS_DIR; delete process.env.FLIMMER_MODE;
delete process.env.FFMPEG_PATH; delete process.env.FFPROBE_PATH;
const cwd = tempDir('film-upload');
process.chdir(cwd);
const media = path.join(cwd, 'media');
const out = path.join(cwd, 'out');
fs.mkdirSync(media); fs.mkdirSync(out);

const { checkUploadedFilm, ebmlDocType, FilmNotReadableError, MediaFormatRefusedError, ffmpegStatus } = await import('../src/services/ffmpeg-exec.js');
const { generateVideoThumbnail } = await import('../src/services/thumbnails.js');
const { renderTimeline } = await import('../src/services/nle-render.js');
const { resetFfmpegCaps } = await import('../src/lib/ffmpeg-caps.js');
const { isAnimatedPicture, stillForFilm } = await import('../src/services/still-frame.js');
const { planPicture, buildFcpXml, buildEdl, TIMELINE_DEFAULTS } = await import('../src/lib/timeline-export.js');
const { useFirstFrames, packageEntries } = await import('../src/services/exporters.js');
const { purgeAssets } = await import('../src/services/asset-purge.js');

const which = (name: string) => { const r = spawnSync('/usr/bin/which', [name]); return r.status === 0 ? r.stdout.toString().trim() : null; };
const SYSTEM = { ffmpeg: which('ffmpeg'), ffprobe: which('ffprobe') };
const noFfmpeg = !ffmpegStatus().available || !SYSTEM.ffmpeg || !SYSTEM.ffprobe ? 'no ffmpeg/ffprobe on PATH' : false;
const encoders = new Set((noFfmpeg ? '' : spawnSync(SYSTEM.ffmpeg!, ['-hide_banner', '-encoders']).stdout.toString()).split('\n').map((line) => line.trim().split(/\s+/)[1]).filter(Boolean));
const aac = encoders.has('aac_at') ? 'aac_at' : 'aac';

// MARK: - The samples (made with the system's ffmpeg; the measuring is done with it too)

const sys = (args: string[]) => spawnSync(SYSTEM.ffmpeg!, ['-hide_banner', '-v', 'error', '-y', ...args], { encoding: 'utf8' });
const FILM = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest'];
const made = new Map<string, string | null>();
/** Makes `name` once; null (with the reason kept) when this ffmpeg cannot. */
const notMade: string[] = [];
function make(name: string, needs: string[], args: string[]): string | null {
  if (made.has(name)) return made.get(name)!;
  const file = path.join(media, name);
  let result: string | null = file;
  if (needs.some((encoder) => !encoders.has(encoder))) { notMade.push(`${name} (no ${needs.filter((e) => !encoders.has(e)).join(', ')} encoder)`); result = null; }
  else {
    const r = sys([...args, file]);
    if (r.status !== 0) { notMade.push(`${name} (${r.stderr.trim().split('\n').pop()})`); result = null; }
  }
  made.set(name, result);
  return result;
}
const h264Mp4 = () => make('valid.mp4', ['libx264'], [...FILM, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', aac]);
const h264Mov = () => make('h264.mov', ['libx264'], [...FILM, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', aac]);
const MOVS: { name: string; what: string; rotated?: boolean; file: () => string | null }[] = [
  { name: 'h264.mov', what: 'H.264', file: h264Mov },
  { name: 'hevc.mov', what: 'HEVC (8-bit)', file: () => make('hevc.mov', ['hevc_videotoolbox'], [...FILM, '-c:v', 'hevc_videotoolbox', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p', '-c:a', aac]) },
  { name: 'hevc10-hlg.mov', what: 'HEVC 10-bit, tagged BT.2020/HLG', file: () => make('hevc10-hlg.mov', ['hevc_videotoolbox'], [...FILM, '-c:v', 'hevc_videotoolbox', '-tag:v', 'hvc1', '-profile:v', 'main10', '-pix_fmt', 'p010le', '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-c:a', aac]) },
  { name: 'prores.mov', what: 'ProRes 422', file: () => make('prores.mov', ['prores_ks'], [...FILM, '-c:v', 'prores_ks', '-profile:v', '2', '-pix_fmt', 'yuv422p10le', '-c:a', 'pcm_s16le']) },
  // A phone held upright stores the frames lying down, with a rotation to show them by.
  { name: 'rotated-h264.mov', what: 'H.264, rotated 90° (portrait)', rotated: true, file: () => (h264Mov() ? make('rotated-h264.mov', [], ['-display_rotation:v:0', '-90', '-i', h264Mov()!, '-c', 'copy']) : null) },
  { name: 'rotated-hevc.mov', what: 'HEVC, rotated 90° (portrait)', rotated: true, file: () => (MOVS[1].file() ? make('rotated-hevc.mov', [], ['-display_rotation:v:0', '-90', '-i', MOVS[1].file()!, '-c', 'copy']) : null) },
];
const ANIMATION = ['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=5:duration=2'];   // every frame differs (a counter and a moving bar)
const gif = () => make('animated.gif', ['gif'], ANIMATION);
const apng = () => make('animated.png', ['apng'], [...ANIMATION, '-plays', '0', '-f', 'apng']);

const probeWith = (ffprobe: string, file: string, entries: string, extra: string[] = []) =>
  spawnSync(ffprobe, ['-v', 'error', ...extra, '-select_streams', 'v:0', '-show_entries', entries, '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' }).stdout.trim().split('\n');
/** One frame of `file` as raw RGB, by the system's ffmpeg. `frame`: its number. */
async function frameOf(file: string, frame: number, name: string): Promise<{ data: Buffer; width: number; height: number; png: string }> {
  const png = path.join(out, `${name}.png`);
  const r = sys(['-i', file, '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1', '-update', '1', png]);
  assert.equal(r.status, 0, `frame ${frame} of ${path.basename(file)}: ${r.stderr}`);
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, png };
}
function psnr(a: Buffer, b: Buffer): number {
  assert.equal(a.length, b.length, 'the two pictures are the same size');
  let sum = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d; }
  return sum === 0 ? Infinity : 10 * Math.log10((255 * 255) / (sum / a.length));
}
/** The mean brightness (0–255) of a column band of an RGB frame. */
function meanOf(frame: { data: Buffer; width: number; height: number }, fromX: number, toX: number): number {
  let sum = 0, n = 0;
  for (let y = 0; y < frame.height; y++) for (let x = fromX; x < toX; x++) for (let c = 0; c < 3; c++) { sum += frame.data[(y * frame.width + x) * 3 + c]; n++; }
  return sum / n;
}

/** Runs `work` with the server using this ffmpeg (as the app's helper is started with its own). */
async function withFfmpeg<T>(tool: { ffmpeg: string; ffprobe: string } | null, work: () => Promise<T>): Promise<T> {
  const before = { ffmpeg: process.env.FFMPEG_PATH, ffprobe: process.env.FFPROBE_PATH };
  if (tool) { process.env.FFMPEG_PATH = tool.ffmpeg; process.env.FFPROBE_PATH = tool.ffprobe; }
  resetFfmpegCaps();
  try { return await work(); } finally {
    if (before.ffmpeg === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = before.ffmpeg;
    if (before.ffprobe === undefined) delete process.env.FFPROBE_PATH; else process.env.FFPROBE_PATH = before.ffprobe;
    resetFfmpegCaps();
  }
}
const TOOLS: { name: string; tool: { ffmpeg: string; ffprobe: string } | null }[] = [
  { name: 'system ffmpeg', tool: null },
  ...(BUNDLED ? [{ name: 'the app\'s ffmpeg', tool: { ffmpeg: path.join(BUNDLED, 'ffmpeg'), ffprobe: path.join(BUNDLED, 'ffprobe') } }] : []),
];

// MARK: - The upload route

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { UPLOADS_ROOT } = await import('../src/lib/paths.js');
const { default: assetRoutes } = await import('../src/routes/assets.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID(), project: randomUUID() };
const token = generateAccessToken({ userId: ids.owner, email: `owner-${run}@film.test` });
let base = '';
let server: http.Server | undefined;
const skip = skipDb || noFfmpeg;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@film.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Film', slug: `film-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Film', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', assetRoutes);
  server = app.listen(0, '127.0.0.1');
  // Node closes a kept-alive connection that has been idle for 5 s. Making a film with ffmpeg
  // between two requests can take that long on a busy machine, and a request sent on the
  // connection just as the server closes it fails with ECONNRESET (seen 16 November 2026: this
  // file failed in a full run and passed alone). No idle timeout: the connection is either
  // open or closed by `closeAllConnections` at the end, never closing under a request.
  server.keepAliveTimeout = 0;
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.users).where(inArray(S.users.id, [ids.owner]));
  }
  removeDir(cwd);
});

const stored = () => { try { return listDir(path.join(UPLOADS_ROOT, 'user')).sort(); } catch { return []; } };
async function upload(bytes: Buffer, name: string, type: string): Promise<{ status: number; body: any }> {
  const form = new FormData();
  form.append('workspaceId', ids.workspace);
  form.append('projectId', ids.project);
  form.append('files', new Blob([new Uint8Array(bytes)], { type }), name);
  const res = await fetch(`${base}/api/assets/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const assetRows = () => db.select().from(S.assets).where(eq(S.assets.workspaceId, ids.workspace));

test('a file that is no film is refused at upload with a reason, and nothing of it is kept', { skip }, async () => {
  const valid = fs.readFileSync(h264Mp4()!);
  const audioOnly = make('audio-only.mp4', [], ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', aac])!;
  const webm = encoders.has('libvpx-vp9') ? make('vp9.webm', ['libvpx-vp9'], ['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=24:duration=1', '-c:v', 'libvpx-vp9', '-b:v', '200k']) : null;
  const cases: { name: string; bytes: Buffer; type: string; reason: string; says: RegExp }[] = [
    // ffmpeg writes an MP4's index (`moov`) last: half the file has none, and nothing can be read.
    { name: 'cut-short.mp4', bytes: valid.subarray(0, Math.floor(valid.length / 2)), type: 'video/mp4', reason: 'unreadable', says: /could not be read as a film: it is empty, cut short or not a film file/ },
    { name: 'notes.mp4', bytes: Buffer.from('this is a text file, whatever its name says\n'.repeat(40)), type: 'video/mp4', reason: 'unreadable', says: /could not be read as a film/ },
    { name: 'empty.mp4', bytes: Buffer.alloc(0), type: 'video/mp4', reason: 'unreadable', says: /could not be read as a film/ },
    { name: 'empty.mov', bytes: Buffer.alloc(0), type: 'video/quicktime', reason: 'unreadable', says: /could not be read as a film/ },
    { name: 'röst.mp4', bytes: fs.readFileSync(audioOnly), type: 'video/mp4', reason: 'no_picture', says: /^"röst\.mp4" has sound but no picture, so it is not a film\. Add it as sound instead/ },
    ...(webm ? [{ name: 'really-webm.mov', bytes: fs.readFileSync(webm), type: 'video/quicktime', reason: 'wrong_container', says: /is not the kind of film file its name says \(it is WebM, sent as QuickTime \(MOV\)\)/ }] : []),
  ];
  const before = stored();
  for (const c of cases) {
    const res = await upload(c.bytes, c.name, c.type);
    assert.equal(res.status, 415, `${c.name}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, 'film_not_readable', c.name);
    assert.equal(res.body.reason, c.reason, c.name);
    assert.match(res.body.error, c.says, c.name);
    assert.deepEqual(stored(), before, `${c.name}: the stored file was removed`);
  }
  assert.equal((await assetRows()).length, 0, 'no asset was made of any of them');

  // One bad file refuses the whole request: the good one beside it is not kept either.
  const form = new FormData();
  form.append('workspaceId', ids.workspace);
  form.append('files', new Blob([new Uint8Array(valid)], { type: 'video/mp4' }), 'good.mp4');
  form.append('files', new Blob([new Uint8Array(0)], { type: 'video/mp4' }), 'empty.mp4');
  const both = await fetch(`${base}/api/assets/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  assert.equal(both.status, 415);
  assert.deepEqual(stored(), before);
  assert.equal((await assetRows()).length, 0);

  // "Not readable as a film" is another answer than "a format that is not accepted".
  if (encoders.has('libx264')) {
    const nut = make('h264.nut', ['libx264'], [...FILM, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', aac, '-f', 'nut'])!;
    const res = await upload(fs.readFileSync(nut), 'film.mp4', 'video/mp4');
    assert.deepEqual([res.status, res.body.code, res.body.format], [415, 'media_format_refused', 'nut']);
    assert.deepEqual(stored(), before);
  }

  // A real film is taken, as before.
  const ok = await upload(valid, 'film.mp4', 'video/mp4');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.match(ok.body.data[0].url, /^\/uploads\/user\/[0-9a-f-]{36}\.mp4$/);
  assert.equal(stored().length, before.length + 1);

  // The check itself, without the route: the errors are typed.
  assert.throws(() => checkUploadedFilm(path.join(media, 'missing.mp4'), 'video/mp4'), FilmNotReadableError);
  assert.throws(() => checkUploadedFilm(audioOnly, 'video/mp4', 'x.mp4'), (err: any) => err instanceof FilmNotReadableError && err.status === 415 && err.reason === 'no_picture');
  assert.ok(!(new FilmNotReadableError('unreadable') instanceof MediaFormatRefusedError));
});

test('a cut-short film whose index is at the front is still readable, and is taken', { skip }, async () => {
  // `-movflags +faststart` (what phones and exporters usually write): the stream table is
  // first, so ffmpeg reads what is there. Refusing it would refuse a film that plays.
  const fast = make('faststart.mp4', ['libx264'], [...FILM, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', aac, '-movflags', '+faststart'])!;
  const bytes = fs.readFileSync(fast);
  const res = await upload(bytes.subarray(0, Math.floor(bytes.length / 2)), 'half.mp4', 'video/mp4');
  assert.equal(res.status, 200, JSON.stringify(res.body));
});

// MARK: - The container must be the one the type says

test('MP4, MOV and WebM are each held to their container; real files of each kind are taken, and a QuickTime file sent as MP4 is stored as MOV', { skip, timeout: 300_000 }, async (t) => {
  const H264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', aac];
  const SMALL = ['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=24:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-shortest'];
  const av1 = ['libsvtav1', 'libaom-av1'].find((e) => encoders.has(e));
  /** [the file, the type it is sent as, the extension it is stored under]. */
  const taken: [string, string | null, string, string][] = [
    ['MP4 (isom)', h264Mp4(), 'video/mp4', 'mp4'],
    ['MP4 with its index at the front', make('faststart.mp4', ['libx264'], [...FILM, ...H264, '-movflags', '+faststart']), 'video/mp4', 'mp4'],
    ['MP4 with the brand mp42 (what a phone writes)', make('mp42.mp4', ['libx264'], [...SMALL, ...H264, '-brand', 'mp42']), 'video/mp4', 'mp4'],
    ['fragmented MP4 (iso5)', make('fragmented.mp4', ['libx264'], [...SMALL, ...H264, '-movflags', '+frag_keyframe+empty_moov+default_base_moof']), 'video/mp4', 'mp4'],
    ['fragmented MP4 (CMAF/DASH)', make('cmaf.mp4', ['libx264'], [...SMALL, ...H264, '-movflags', '+dash+frag_keyframe']), 'video/mp4', 'mp4'],
    ['M4V', make('film.m4v', ['libx264'], [...SMALL, ...H264]), 'video/mp4', 'mp4'],
    ['3GP', make('phone.3gp', ['libx264'], [...SMALL, ...H264]), 'video/mp4', 'mp4'],
    ['WebM, VP9 and Opus', make('vp9-opus.webm', ['libvpx-vp9', 'libopus'], [...SMALL, '-c:v', 'libvpx-vp9', '-b:v', '200k', '-c:a', 'libopus']), 'video/webm', 'webm'],
    ['WebM, VP8 and Vorbis', make('vp8-vorbis.webm', ['libvpx', 'libvorbis'], [...SMALL, '-c:v', 'libvpx', '-b:v', '200k', '-c:a', 'libvorbis']), 'video/webm', 'webm'],
    ['WebM, AV1 and Opus', av1 ? make('av1-opus.webm', [av1, 'libopus'], [...SMALL, '-c:v', av1, ...(av1 === 'libaom-av1' ? ['-cpu-used', '8'] : []), '-b:v', '200k', '-c:a', 'libopus']) : null, 'video/webm', 'webm'],
    ['WebM as a live recording writes it (no length, no index)', make('live.webm', ['libvpx-vp9', 'libopus'], [...SMALL, '-c:v', 'libvpx-vp9', '-b:v', '200k', '-c:a', 'libopus', '-f', 'webm', '-live', '1']), 'video/webm', 'webm'],
    ['MOV', h264Mov(), 'video/quicktime', 'mov'],
    // As before: the same family, and AVFoundation reads both.
    ['MP4 sent as MOV', h264Mp4(), 'video/quicktime', 'mov'],
  ];
  const mkv = make('h264.mkv', ['libx264'], [...SMALL, ...H264]);
  const vp9Mkv = make('vp9.mkv', ['libvpx-vp9', 'libopus'], [...SMALL, '-c:v', 'libvpx-vp9', '-b:v', '200k', '-c:a', 'libopus']);
  const webm = taken[7][1];
  const refusedCases: [string, string | null, string, string][] = [
    ['MKV as MP4', mkv, 'video/mp4', 'Matroska (MKV), sent as MP4'],
    ['MKV with WebM\'s codecs as WebM', vp9Mkv, 'video/webm', 'Matroska (MKV), sent as WebM'],
    ['MP4 as WebM', h264Mp4(), 'video/webm', 'MP4, sent as WebM'],
    ['MOV as WebM', h264Mov(), 'video/webm', 'QuickTime (MOV), sent as WebM'],
    ['WebM as MP4', webm, 'video/mp4', 'WebM, sent as MP4'],
    ['WebM as MOV', webm, 'video/quicktime', 'WebM, sent as QuickTime (MOV)'],
    ['AVI as MP4', make('mpeg4.avi', ['mpeg4'], [...SMALL, '-c:v', 'mpeg4', '-an']), 'video/mp4', 'AVI, sent as MP4'],
  ];

  const before = stored();
  const rowsBefore = (await assetRows()).length;
  for (const [what, file, type, is] of refusedCases) {
    if (!file) continue;
    const res = await upload(fs.readFileSync(file), 'film.mp4', type);
    assert.deepEqual([res.status, res.body?.code, res.body?.reason], [415, 'film_not_readable', 'wrong_container'], `${what}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error, `"film.mp4" is not the kind of film file its name says (it is ${is}). Export it again as MP4 or MOV, and add it again.`, what);
    assert.deepEqual(stored(), before, `${what}: nothing of it is kept`);
  }
  assert.equal((await assetRows()).length, rowsBefore, 'no asset was made of a refused file');

  let n = 0;
  for (const [what, file, type, extension] of taken) {
    if (!file) continue;
    const res = await upload(fs.readFileSync(file), 'film.bin', type);
    assert.equal(res.status, 200, `${what}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.data[0].url, new RegExp(`^/uploads/user/[0-9a-f-]{36}\\.${extension}$`), what);
    assert.equal(res.body.data[0].mimeType, type, what);
    n++;
  }
  assert.ok(n >= 3, 'real files were tried');

  // A QuickTime file under the MP4 type (a .mov renamed to .mp4): taken, and stored as what it is.
  if (h264Mov()) {
    const count = stored().length;
    const res = await upload(fs.readFileSync(h264Mov()!), 'renamed.mp4', 'video/mp4');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.data[0].url, /^\/uploads\/user\/[0-9a-f-]{36}\.mov$/);
    assert.equal(res.body.data[0].mimeType, 'video/quicktime');
    assert.equal(res.body.data[0].filename, 'renamed.mp4', 'the name the person gave it is kept as the name');
    const [row] = (await assetRows()).filter((a) => a.url === res.body.data[0].url);
    assert.deepEqual([row.type, row.mimeType], ['video', 'video/quicktime']);
    const name = path.basename(res.body.data[0].url);
    assert.ok(fs.existsSync(path.join(UPLOADS_ROOT, 'user', name)), 'the file is there under .mov');
    assert.ok(!fs.existsSync(path.join(UPLOADS_ROOT, 'user', name.replace(/\.mov$/, '.mp4'))), 'and not under .mp4 as well');
    assert.equal(stored().length, count + 1);
  }

  // Each film that was taken gets its thumbnail (made after the answer: waited for, not slept for).
  const waiting = () => assetRows().then((rows) => rows.filter((row) => !row.thumbnailUrl));
  for (const deadline = Date.now() + 120_000; (await waiting()).length > 0 && Date.now() < deadline;) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual((await waiting()).map((row) => `${row.filename} (${row.mimeType}, ${row.url})`), [], 'every film that was taken has a thumbnail');

  // The same answers from the ffprobe the Flimmer app carries.
  for (const { name, tool } of TOOLS) {
    await withFfmpeg(tool, async () => {
      for (const [what, file, type] of taken) {
        if (!file) continue;
        try { assert.ok(checkUploadedFilm(file, type, 'x'), `${what}, ${name}`); } catch (err) {
          // The app's ffmpeg reads fewer formats: a codec it does not have is not this rule's refusal.
          assert.ok(tool && !(err instanceof FilmNotReadableError && err.reason === 'wrong_container'), `${what}, ${name}: ${(err as Error).message}`);
          t.diagnostic(`${name} does not read ${what}: ${(err as Error).message}`);
        }
      }
      for (const [what, file, type] of refusedCases) {
        if (!file) continue;
        assert.throws(() => checkUploadedFilm(file, type, 'x'), (err: any) => (err instanceof FilmNotReadableError && err.reason === 'wrong_container') || (!!tool && (err instanceof MediaFormatRefusedError || err instanceof FilmNotReadableError)), `${what}, ${name}`);
      }
      if (h264Mov()) assert.deepEqual(checkUploadedFilm(h264Mov()!, 'video/mp4')?.storeAs, { mimeType: 'video/quicktime', extension: 'mov' }, name);
      if (h264Mp4()) assert.equal(checkUploadedFilm(h264Mp4()!, 'video/mp4')?.storeAs, null, name);
    });
  }

  // The DocType is read from the file's first bytes; a file that is not EBML has none.
  if (webm) assert.equal(ebmlDocType(webm), 'webm');
  if (mkv) assert.equal(ebmlDocType(mkv), 'matroska');
  assert.equal(ebmlDocType(h264Mp4()!), '');
  assert.equal(ebmlDocType(path.join(media, 'missing.webm')), '');
  if (notMade.length) t.diagnostic(`not made by this ffmpeg: ${notMade.join('; ')}`);
});

// MARK: - MOV

test('MOV: H.264, HEVC, 10-bit HEVC, ProRes and a rotated clip are accepted, stored as .mov, thumbnailed and rendered, with each ffmpeg', { skip, timeout: 600_000 }, async (t) => {
  const rows: string[] = [];
  for (const sample of MOVS) {
    const file = sample.file();
    if (!file) continue;
    // Whatever the client calls it, the stored name is `<uuid>.mov`, from the accepted type.
    const res = await upload(fs.readFileSync(file), sample.rotated ? 'IMG_0042.MOV' : 'page.html', 'video/quicktime');
    assert.equal(res.status, 200, `${sample.name}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.data[0].url, /^\/uploads\/user\/[0-9a-f-]{36}\.mov$/, sample.name);
    assert.equal(res.body.data[0].mimeType, 'video/quicktime');
    const storedPath = path.join(UPLOADS_ROOT, 'user', path.basename(res.body.data[0].url));
    const [asset] = (await assetRows()).filter((a) => a.url === res.body.data[0].url);
    assert.deepEqual([asset.type, asset.mimeType], ['video', 'video/quicktime']);
    // An HLG film says so, in the answer and on the asset; the others say nothing (lib/hdr.ts).
    // By what the file IS: ffmpeg 8 writes the tags of the frames, so a film made with
    // `-color_trc arib-std-b67` alone is not tagged HLG (the tagged clips are in hdr.test.ts).
    const hlg = probeWith(SYSTEM.ffprobe!, storedPath, 'stream=color_transfer')[0] === 'arib-std-b67';
    assert.equal(res.body.data[0].hdr, hlg ? 'hlg' : undefined, sample.name);
    assert.equal((asset.metadata as Record<string, unknown> | null)?.hdr, hlg ? 'hlg' : undefined, sample.name);
    const source = probeWith(SYSTEM.ffprobe!, storedPath, 'stream=codec_name,pix_fmt').join('/');

    for (const { name, tool } of TOOLS) {
      await withFfmpeg(tool, async () => {
        // The thumbnail, as the upload route makes it (awaited here; the route does not wait for it).
        const thumb = await generateVideoThumbnail(storedPath, `${randomUUID()}`);
        assert.match(thumb ?? '', /^\/uploads\/thumbs\/.+\.webp$/, `${sample.name}, ${name}: a thumbnail`);
        const thumbMeta = await sharp(path.join(UPLOADS_ROOT, thumb!.replace(/^\/uploads\//, ''))).metadata();
        assert.equal(thumbMeta.width, 400);
        if (sample.rotated) assert.ok(thumbMeta.height! > thumbMeta.width!, `${sample.name}, ${name}: the thumbnail is upright (${thumbMeta.width}x${thumbMeta.height})`);
        else assert.ok(thumbMeta.height! < thumbMeta.width!, `${sample.name}, ${name}: ${thumbMeta.width}x${thumbMeta.height}`);

        // The render: one second of the clip, with its sound, as a 1280x720 film at 24 fps.
        const film = path.join(out, `${sample.name}-${tool ? 'bundled' : 'system'}.mp4`);
        await renderTimeline({
          width: 1280, height: 720, rate: { num: 24, den: 1 }, codec: 'h264', audioCodec: 'aac',
          segments: [{ sourcePath: storedPath, type: 'video', duration: 1, includeVideoAudio: true }], audioTracks: [],
        }, film);
        const [codec, width, height, pixFmt, space, transfer, primaries, frames] = probeWith(SYSTEM.ffprobe!, film,
          'stream=codec_name,width,height,pix_fmt,color_space,color_transfer,color_primaries,nb_read_frames', ['-count_frames']);
        assert.deepEqual([codec, width, height, frames], ['h264', '1280', '720', '24'], `${sample.name}, ${name}`);
        // The clip is IN it: the middle of the frame is picture, not black; and a rotated
        // clip stands up, with black to its left and right.
        const frame = await frameOf(film, 12, `${sample.name}-${tool ? 'bundled' : 'system'}-frame`);
        assert.ok(meanOf(frame, 560, 720) > 40, `${sample.name}, ${name}: the picture is in the middle (${meanOf(frame, 560, 720).toFixed(1)})`);
        if (sample.rotated) assert.ok(meanOf(frame, 0, 380) < 6, `${sample.name}, ${name}: black beside an upright picture (${meanOf(frame, 0, 380).toFixed(1)})`);
        else assert.ok(meanOf(frame, 0, 380) > 40, `${sample.name}, ${name}: the picture fills the frame`);
        rows.push(`MOV | ${sample.what} | ${source} | ${fs.statSync(file).size} B | ${name} | thumbnail ${thumbMeta.width}x${thumbMeta.height} | render ${fs.statSync(film).size} B, ${frames} frames, ${pixFmt}, primaries ${primaries}, transfer ${transfer}, matrix ${space}`);
      });
    }
  }
  for (const row of rows) t.diagnostic(row);
  if (notMade.length) t.diagnostic(`not made by this ffmpeg: ${notMade.join('; ')}`);
  if (!BUNDLED) t.diagnostic('the app\'s ffmpeg was not found (FLIMMER_BUNDLED_FFMPEG_DIR): only the system ffmpeg was used');
  assert.ok(rows.some((r) => r.includes('H.264 |')), 'H.264 in MOV was tested');
});

test('a tagged HLG and a tagged PQ film: the upload says HDR, in the answer and on the asset', { skip }, async () => {
  for (const [name, kind] of [['hlg-gradient.mov', 'hlg'], ['pq-gradient.mov', 'pq']] as const) {
    const res = await upload(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'hdr', name)), name, 'video/quicktime');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data[0].hdr, kind);
    const [asset] = (await assetRows()).filter((a) => a.url === res.body.data[0].url);
    assert.equal((asset.metadata as Record<string, unknown>).hdr, kind);
    assert.equal((asset.metadata as Record<string, unknown>).source, 'upload');
  }
});

// MARK: - An animated picture as a still

test('an animated GIF or PNG is known by its content', { skip: noFfmpeg }, async () => {
  const plain = path.join(media, 'plain.png');
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#336699' } }).png().toFile(plain);
  const oneFrameGif = path.join(media, 'one.gif');
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#336699' } }).gif().toFile(oneFrameGif);
  const text = path.join(media, 'text.gif');
  fs.writeFileSync(text, 'GIF89a is how this text begins, and it is not a picture');
  assert.equal(isAnimatedPicture(plain), false);
  assert.equal(isAnimatedPicture(oneFrameGif), false, 'a GIF with one picture is a still');
  assert.equal(isAnimatedPicture(text), false);
  assert.equal(isAnimatedPicture(path.join(media, 'missing.gif')), false);
  if (gif()) assert.equal(isAnimatedPicture(gif()!), true);
  if (apng()) assert.equal(isAnimatedPicture(apng()!), true);
  // A plain still is its own still: nothing is written for it.
  assert.deepEqual(await stillForFilm(plain), { path: plain, animated: false });
});

test('an animated GIF or PNG as a still: the upload says so, and the render shows its first frame, with each ffmpeg', { skip, timeout: 600_000 }, async (t) => {
  for (const [make_, name, type] of [[gif, 'animated.gif', 'image/gif'], [apng, 'animated.png', 'image/png']] as const) {
    const file = make_();
    if (!file) continue;
    const res = await upload(fs.readFileSync(file), name, type);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const [asset] = (await assetRows()).filter((a) => a.url === res.body.data[0].url);
    assert.equal((asset.metadata as any).animated, true, `${name}: the asset says it is animated`);
    const storedPath = path.join(UPLOADS_ROOT, 'user', path.basename(res.body.data[0].url));

    // What the animation's frames are (extracted by the system's ffmpeg).
    const first = await frameOf(file, 0, `${name}-first`);
    const later = await frameOf(file, 6, `${name}-later`);
    assert.ok(psnr(first.data, later.data) < 25, 'the frames of the animation differ, so the test can tell them apart');

    const still = await stillForFilm(storedPath);
    assert.equal(still.animated, true);
    assert.match(still.path, /thumbs\/[0-9a-f-]{36}\.first-frame\.png$/);
    const stillPixels = await sharp(still.path).removeAlpha().raw().toBuffer();
    assert.ok(psnr(stillPixels, first.data) > 45, `${name}: the still is the first frame (${psnr(stillPixels, first.data).toFixed(1)} dB)`);
    assert.deepEqual(await stillForFilm(storedPath), still, 'made once');

    for (const { name: toolName, tool } of TOOLS) {
      await withFfmpeg(tool, async () => {
        const film = path.join(out, `${name}-${tool ? 'bundled' : 'system'}.mp4`);
        await renderTimeline({
          width: 320, height: 180, rate: { num: 24, den: 1 }, codec: 'h264',
          segments: [{ sourcePath: still.path, type: 'image', duration: 1.5 }], audioTracks: [],
        }, film);
        const [frames] = probeWith(SYSTEM.ffprobe!, film, 'stream=nb_read_frames', ['-count_frames']);
        assert.equal(frames, '36', `${name}, ${toolName}: 1.5 s at 24 fps`);
        // The first, a middle and the last frame of the film are all the animation's FIRST frame.
        for (const n of [0, 18, 35]) {
          const shown = await frameOf(film, n, `${name}-${tool ? 'bundled' : 'system'}-${n}`);
          const toFirst = psnr(shown.data, first.data), toLater = psnr(shown.data, later.data);
          // (H.264 at this size costs the test pattern's sharp edges some dB; the two are far apart.)
          assert.ok(toFirst > 22 && toFirst > toLater + 8, `${name}, ${toolName}, frame ${n}: the first frame (${toFirst.toFixed(1)} dB against it, ${toLater.toFixed(1)} dB against a later one)`);
        }
        t.diagnostic(`STILL | ${name} | ${toolName} | ${frames} frames | ${fs.statSync(film).size} B`);
      });
    }
  }
});

test('the first-frame picture of an uploaded animation: made again when it has gone missing, and removed when the asset is purged', { skip }, async () => {
  const file = gif() ?? apng();
  if (!file) return;
  const isGif = file.endsWith('.gif');
  const res = await upload(fs.readFileSync(file), isGif ? 'loop.gif' : 'loop.png', isGif ? 'image/gif' : 'image/png');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const storedPath = path.join(UPLOADS_ROOT, 'user', path.basename(res.body.data[0].url));
  const [asset] = (await assetRows()).filter((a) => a.url === res.body.data[0].url);
  const frame = path.join(UPLOADS_ROOT, 'thumbs', `${path.basename(storedPath).replace(/\.[^.]*$/, '')}.first-frame.png`);
  assert.equal(fs.existsSync(frame), false, 'nothing is written before a film needs it');
  assert.deepEqual(await stillForFilm(storedPath), { path: frame, animated: true });
  const made = fs.readFileSync(frame);

  // Missing (deleted by hand, lost by a sync tool): the next film makes it again, the same picture.
  fs.rmSync(frame);
  assert.deepEqual(await stillForFilm(storedPath), { path: frame, animated: true });
  assert.deepEqual((await sharp(frame).raw().toBuffer()), (await sharp(made).raw().toBuffer()), 'the same first frame');
  // Empty (a write that was cut off) is made again too.
  fs.writeFileSync(frame, '');
  await stillForFilm(storedPath);
  assert.ok(fs.statSync(frame).size > 0);

  // Into the trash: the first frame stays (the asset can be restored). Purged: it goes with the file.
  // The thumbnail is made after the upload's answer; it is waited for, so that nothing is written after the purge.
  for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
    if ((await assetRows()).find((a) => a.id === asset.id)?.thumbnailUrl) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const thumb = (await assetRows()).find((a) => a.id === asset.id)!.thumbnailUrl;
  assert.match(thumb ?? '', /^\/uploads\/thumbs\/.+\.webp$/);
  await db.update(S.assets).set({ deletedAt: new Date(Date.now() - 2 * 86_400_000) }).where(eq(S.assets.id, asset.id));
  assert.ok(fs.existsSync(frame));
  const young = await purgeAssets({ olderThanMs: 30 * 86_400_000, uploadsDir: UPLOADS_ROOT, dryRun: true });
  assert.ok(!young.purged.includes(asset.id));
  const report = await purgeAssets({ olderThanMs: 86_400_000, uploadsDir: UPLOADS_ROOT, logFile: path.join(out, 'purge.jsonl') });
  assert.ok(report.purged.includes(asset.id));
  assert.deepEqual(report.files.filter((f) => f.assetId === asset.id).map((f) => [f.path, f.derivedFrom ?? null]).sort(),
    [[storedPath, null], [frame, res.body.data[0].url], [path.join(UPLOADS_ROOT, thumb!.replace(/^\/uploads\//, '')), null]].sort());
  assert.deepEqual([fs.existsSync(storedPath), fs.existsSync(frame)], [false, false]);
});

test('an animated still in the exports: the FCPXML, the EDL and the package carry its first frame as a PNG', { skip: noFfmpeg }, async () => {
  const file = gif();
  if (!file) return;
  const scene = { id: 'scene-1', name: 'Scen', sortOrder: 0 };
  const shot = (id: string, name: string, source: string, mimeType: string) => ({
    id, sceneId: scene.id, name, duration: 2, sortOrder: Number(id.slice(-1)), createdAt: new Date('2026-11-16T10:00:00Z'),
    takes: [{ isSelected: true, asset: { url: source, filename: path.basename(source), mimeType, width: 320, height: 180 } }],
  });
  const plain = path.join(media, 'plain-still.png');
  await sharp({ create: { width: 320, height: 180, channels: 3, background: '#224466' } }).png().toFile(plain);
  const picture = planPicture([scene], [shot('shot-1', 'Rörlig', file, 'image/gif'), shot('shot-2', 'Stilla', plain, 'image/png')], (u) => u);
  await useFirstFrames(picture);
  const frame = picture.segments[0].sourcePath;
  assert.match(frame, /animated\.first-frame\.png$/);
  assert.equal(picture.segments[1].sourcePath, plain, 'an ordinary still is left as it is');
  assert.equal((await sharp(frame).metadata()).format, 'png');

  const model = {
    projectName: 'Film', format: { ...TIMELINE_DEFAULTS }, picture, audio: [],
    media: new Map(picture.segments.map((s) => [s.sourcePath, { duration: 0, hasVideo: true, hasAudio: false, width: 320, height: 180 }])),
    mediaSrc: (p: string) => `file://${p}`,
  };
  const xml = buildFcpXml(model);
  assert.match(xml, /animated\.first-frame\.png/);
  const sources = [...xml.matchAll(/src="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(sources.some((s) => s.endsWith('animated.first-frame.png')) && !sources.some((s) => s.endsWith('.gif')), `the FCPXML's media is the still, not the animation: ${sources.join(', ')}`);
  // The EDL has no paths: it names the user's file, and says what the still is.
  const edl = buildEdl(model);
  assert.match(edl, /\* SOURCE FILE: animated\.gif\n\* STILL: THE FIRST FRAME OF AN ANIMATED PICTURE\n/);
  assert.equal(edl.match(/FIRST FRAME OF AN ANIMATED PICTURE/g)?.length, 1, 'the ordinary still has no such line');
  const { entries, missing } = packageEntries(model, 'Film.fcpxml');
  assert.deepEqual(missing, []);
  assert.deepEqual(entries.map((e) => e.name).sort(), ['Film.fcpxml', 'media/animated.first-frame.png', 'media/plain-still.png']);
  fs.rmSync(frame, { force: true });
});
