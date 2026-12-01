/**
 * HDR in an SDR film (lib/hdr.ts): an HLG or PQ clip is tone-mapped to SDR in the render and
 * in the server's thumbnail, with BT.709 tags on what comes out; an SDR picture is converted to
 * BT.709's matrix and tagged the same way.
 *
 * The clips are REAL and tagged (test/fixtures/hdr/, made by make-hdr-samples.sh there with
 * ffmpeg, nothing fetched): 640x360, 3 s, 10-bit HEVC, BT.2020, a colour gradient, four neutral
 * steps and a bright disc; one HLG (ARIB STD-B67), one PQ (SMPTE ST 2084) mastered at 1000 nits.
 *
 * Measured, not looked at: the mean of each channel over the frame and a few points
 * (`POINTS`), against the numbers in test/fixtures/hdr/frames.json. The app's tests read the
 * same file (its preview and its thumbnail must give the same picture), so the numbers there
 * are the one reference for "the same tone mapping". With `FLIMMER_HDR_FRAMES_DIR` set, the
 * frames are also written there as PNG for a person to look at.
 *
 * Runs with the system's ffmpeg and with the app's (`FLIMMER_BUNDLED_FFMPEG_DIR`); a missing one is skipped with the reason.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { removeDir, tempDir } from './helpers/tmp.js';

const root = tempDir('hdr');
after(() => removeDir(root));
process.env.UPLOADS_DIR = path.join(root, 'uploads');
delete process.env.DATA_DIR; delete process.env.FLIMMER_MODE;
delete process.env.FFMPEG_PATH; delete process.env.FFPROBE_PATH;

const hdr = await import('../src/lib/hdr.js');
const caps = await import('../src/lib/ffmpeg-caps.js');
const { buildRenderPlan } = await import('../src/services/nle-render.js');
const { probeVideoColor } = await import('../src/services/video-color.js');
const { generateVideoThumbnail } = await import('../src/services/thumbnails.js');
const { checkUploadedFilm } = await import('../src/services/ffmpeg-exec.js');
const { default: sharp } = await import('sharp');

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'hdr');
const HLG = path.join(FIXTURES, 'hlg-gradient.mov');
const PQ = path.join(FIXTURES, 'pq-gradient.mov');
const REFERENCE = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'frames.json'), 'utf8')) as Reference;
const FRAMES_DIR = process.env.FLIMMER_HDR_FRAMES_DIR?.trim() || null;

/** Where the test picture has something to measure (x, y in the 640x360 frame). */
const POINTS: Record<string, [number, number]> = {
  disc: [520, 90], step1: [80, 315], step2: [240, 315], step3: [400, 315], step4: [560, 315], grey: [320, 135], red: [600, 200],
};
interface Stats { mean: [number, number, number]; points: Record<string, [number, number, number]> }
interface Reference {
  /** How close another path's frame must be: mean per channel, and each point per channel. */
  tolerance: { mean: number; point: number };
  hlg: Stats; pq: Stats;
  /** The same clips with no tone mapping (their code values read as SDR): what must NOT come out. */
  untouched: { hlg: Stats };
}

const which = (name: string) => { const r = spawnSync('/usr/bin/which', [name]); return r.status === 0 ? r.stdout.toString().trim() : ''; };
const BUNDLED = [
  process.env.FLIMMER_BUNDLED_FFMPEG_DIR ?? '',
].find((dir) => dir && fs.existsSync(path.join(dir, 'ffmpeg')) && fs.existsSync(path.join(dir, 'ffprobe'))) ?? null;
const TOOLS: { name: string; ffmpeg: string; ffprobe: string }[] = [
  ...(which('ffmpeg') && which('ffprobe') ? [{ name: 'system ffmpeg', ffmpeg: which('ffmpeg'), ffprobe: which('ffprobe') }] : []),
  ...(BUNDLED ? [{ name: 'the app\'s ffmpeg', ffmpeg: path.join(BUNDLED, 'ffmpeg'), ffprobe: path.join(BUNDLED, 'ffprobe') }] : []),
];

function withTool<T>(tool: { ffmpeg: string; ffprobe: string }, work: () => Promise<T>): Promise<T> {
  process.env.FFMPEG_PATH = tool.ffmpeg; process.env.FFPROBE_PATH = tool.ffprobe;
  caps.resetFfmpegCaps();
  return work().finally(() => { delete process.env.FFMPEG_PATH; delete process.env.FFPROBE_PATH; caps.resetFfmpegCaps(); });
}

/** Mean per channel and the points of an RGB frame (`width` x `height`, 3 bytes a pixel); points scaled from 640x360. */
function statsOf(data: Buffer, width: number, height: number, channels = 3): Stats {
  const sum = [0, 0, 0];
  for (let i = 0; i < width * height; i++) for (let c = 0; c < 3; c++) sum[c] += data[i * channels + c];
  const n = width * height;
  const points: Stats['points'] = {};
  for (const [name, [x, y]] of Object.entries(POINTS)) {
    const at = (Math.round((y * height) / 360) * width + Math.round((x * width) / 640)) * channels;
    points[name] = [data[at], data[at + 1], data[at + 2]];
  }
  return { mean: sum.map((s) => Math.round((s / n) * 10) / 10) as Stats['mean'], points };
}

function assertClose(got: Stats, want: Stats, tolerance: Reference['tolerance'], what: string): void {
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(got.mean[c] - want.mean[c]) <= tolerance.mean, `${what}: mean ${got.mean} against ${want.mean}`);
  for (const name of Object.keys(POINTS)) for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(got.points[name][c] - want.points[name][c]) <= tolerance.point, `${what}: ${name} ${got.points[name]} against ${want.points[name]}`);
  }
}

/** One frame of a film as RGB, decoded by `ffmpeg` with the film's own tags. */
function frameAt(ffmpeg: string, file: string, seconds: number): { data: Buffer; width: number; height: number } {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-ss', String(seconds), '-i', file, '-frames:v', '1', '-vf', 'format=rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, r.stderr.toString());
  const size = spawnSync(ffmpeg.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).stdout.toString().trim().split(',').map(Number);
  return { data: r.stdout, width: size[0], height: size[1] };
}

async function savePng(name: string, frame: { data: Buffer; width: number; height: number }): Promise<void> {
  if (!FRAMES_DIR) return;
  fs.mkdirSync(FRAMES_DIR, { recursive: true });
  await sharp(frame.data, { raw: { width: frame.width, height: frame.height, channels: 3 } }).png().toFile(path.join(FRAMES_DIR, name));
}

const tags = (ffprobe: string, file: string) => spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
  'stream=color_primaries,color_transfer,color_space,color_range', '-of', 'default=nw=1', file]).stdout.toString().trim().split('\n').sort();
const SDR = ['color_primaries=bt709', 'color_range=tv', 'color_space=bt709', 'color_transfer=bt709'];

// MARK: - The rules

test('HLG and PQ are known by their transfer; everything else is SDR', () => {
  assert.equal(hdr.hdrKindOf('arib-std-b67'), 'hlg');
  assert.equal(hdr.hdrKindOf('smpte2084'), 'pq');
  for (const other of ['bt709', 'smpte170m', 'bt2020-10', 'unknown', '', null, undefined]) assert.equal(hdr.hdrKindOf(other), null, String(other));
});

test('a stream\'s colour: tags, range, height and PQ\'s mastering display from the stream or its first frame', () => {
  const pq = hdr.colorFromProbe(JSON.stringify({
    streams: [{ color_transfer: 'smpte2084', color_primaries: 'bt2020', color_space: 'bt2020nc', color_range: 'tv', height: 2160 }],
    frames: [{ side_data_list: [{ side_data_type: 'Mastering display metadata', max_luminance: '10000000/10000' }, { side_data_type: 'Content light level metadata', max_content: 4000 }] }],
  }));
  assert.deepEqual(pq, { transfer: 'smpte2084', primaries: 'bt2020', matrix: 'bt2020nc', range: 'tv', height: 2160, hdr: 'pq', masteringPeak: 1000 });
  const sdr = hdr.colorFromProbe(JSON.stringify({ streams: [{ color_transfer: 'unknown', color_space: 'unknown', height: 360 }] }));
  assert.deepEqual(sdr, { transfer: null, primaries: null, matrix: null, range: null, height: 360, hdr: null, masteringPeak: null });
  assert.equal(hdr.colorFromProbe('{"streams":[]}'), null, 'no video stream');
  assert.equal(hdr.colorFromProbe('not json'), null);
});

test('an untagged video is read as a player reads it: BT.709 from 720 lines, BT.601 below; a tag wins', () => {
  const color = (over: Partial<import('../src/lib/hdr.js').VideoColor>) => ({ transfer: null, primaries: null, matrix: null, range: null, height: null, hdr: null, masteringPeak: null, ...over });
  assert.equal(hdr.inputMatrix(color({ height: 1080 })), 'bt709');
  assert.equal(hdr.inputMatrix(color({ height: 720 })), 'bt709');
  assert.equal(hdr.inputMatrix(color({ height: 480 })), 'smpte170m');
  assert.equal(hdr.inputMatrix(color({ height: 480, matrix: 'bt709' })), 'bt709');
  assert.equal(hdr.inputMatrix(color({ matrix: 'bt2020nc' })), 'bt2020', 'scale calls it bt2020');
  assert.equal(hdr.inputMatrix(color({ hdr: 'hlg', transfer: 'arib-std-b67' })), 'bt2020', 'HDR without a matrix tag is BT.2020');
  assert.equal(hdr.inputMatrix(null), 'bt709');
});

test('the scale options: a still to BT.709, an SDR video read with its matrix, HLG and PQ tone-mapped, nothing tone-mapped without colour management', () => {
  const hlg = { transfer: 'arib-std-b67', primaries: 'bt2020', matrix: 'bt2020nc', range: 'tv' as const, height: 2160, hdr: 'hlg' as const, masteringPeak: null };
  const pq = { ...hlg, transfer: 'smpte2084', hdr: 'pq' as const, masteringPeak: 1000 };
  const sdr = { transfer: 'bt709', primaries: 'bt709', matrix: 'bt709', range: 'pc' as const, height: 1080, hdr: null, masteringPeak: null };
  // An SDR picture's primaries and transfer are taken as BT.709 and written on each frame (nothing converted).
  assert.equal(hdr.sdrColorOptions('still', null, true), 'in_primaries=bt709:in_transfer=bt709:out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv');
  assert.equal(hdr.sdrColorOptions('video', sdr, true), 'in_primaries=bt709:in_transfer=bt709:in_color_matrix=bt709:in_range=pc:out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv');
  assert.equal(hdr.sdrColorOptions('still', null, false), 'out_color_matrix=bt709:out_range=tv', 'an older ffmpeg: the matrix only, the tags from the output options');
  assert.equal(hdr.sdrColorOptions('video', hlg, true),
    'in_primaries=bt2020:in_transfer=arib-std-b67:in_color_matrix=bt2020:in_range=tv:out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv:intent=perceptual');
  assert.equal(hdr.sdrColorOptions('video', pq, true),
    'in_primaries=bt2020:in_transfer=smpte2084:in_color_matrix=bt2020:in_range=tv:out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv:intent=perceptual', 'PQ the same way');
  assert.equal(hdr.sdrColorOptions('video', hlg, false), 'in_color_matrix=bt2020:in_range=tv:out_color_matrix=bt709:out_range=tv', 'an older ffmpeg: the matrix only');
  assert.match(hdr.sdrColorOptions('video', hlg, true, 'pc'), /out_range=pc:intent=perceptual$/, 'a thumbnail is full range');
});

test('colour management is known from ffmpeg\'s help for scale', () => {
  const eight = 'in_transfer <int>\n   out_transfer      <int>  ..FV\nSWScaler AVOptions:\n  -intent            <int>        E..V.......\n     perceptual      0            E..V....... perceptual tone mapping\n';
  assert.equal(caps.parseToneMapCaps(eight), true);
  assert.equal(caps.parseToneMapCaps('   out_color_matrix  <int>\n  -sws_flags <flags>\n'), false, 'ffmpeg 7: no transfer, no intent');
  assert.equal(caps.parseToneMapCaps(''), false, 'no help at all');
  assert.equal(caps.chooseEncoders(['libx264']).toneMap, true, 'a list of encoders given: a current ffmpeg is assumed');
  assert.equal(caps.chooseEncoders(['libx264'], { exactEnd: true, movieTimescale: true, toneMap: false }).toneMap, false);
});

test('the render plan: each picture to SDR BT.709, HDR tone-mapped, and the file tagged BT.709', () => {
  const hlg = hdr.parseVideoColor({ color_transfer: 'arib-std-b67', color_primaries: 'bt2020', color_space: 'bt2020nc', color_range: 'tv', height: 360 });
  const manifest = {
    width: 640, height: 360, rate: { num: 25, den: 1 }, codec: 'h264' as const, audioTracks: [],
    segments: [
      { sourcePath: '/m/hlg.mov', type: 'video' as const, duration: 1, color: hlg },
      { sourcePath: '/m/still.png', type: 'image' as const, duration: 1 },
      { sourcePath: '', type: 'black' as const, duration: 1 },
    ],
  };
  for (const encoders of [{ h264: 'libx264' as const, aac: 'aac' as const }, { h264: 'h264_videotoolbox' as const, aac: 'aac_at' as const }]) {
    const plan = buildRenderPlan(manifest, '/out/film.mp4', encoders);
    assert.match(plan.filterComplex, /\[0:v\]setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease:in_primaries=bt2020:in_transfer=arib-std-b67:.*:intent=perceptual,pad=/);
    const still = 'in_primaries=bt709:in_transfer=bt709:out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv';
    assert.ok(plan.filterComplex.includes(`[1:v]scale=640:360:force_original_aspect_ratio=decrease:${still},pad=`), plan.filterComplex);
    assert.ok(plan.filterComplex.includes(`[2:v]scale=640:360:force_original_aspect_ratio=decrease:${still},pad=`));
    const args = plan.args.join(' ');
    assert.ok(args.includes('-color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv'), `${encoders.h264}: SDR tags (${args})`);
    if (plan.fallbackArgs) assert.ok(plan.fallbackArgs.join(' ').includes('-colorspace bt709'), 'the fallback too');
  }
  const prores = buildRenderPlan({ ...manifest, codec: 'prores422' }, '/out/film.mov', { h264: null, aac: null });
  assert.ok(prores.args.join(' ').includes('-c:v prores_ks -profile:v 2 -pix_fmt yuv422p10le -color_primaries bt709'));
  const old = buildRenderPlan(manifest, '/out/film.mp4', { h264: 'libx264', aac: 'aac', toneMap: false });
  assert.doesNotMatch(old.filterComplex, /intent=|in_transfer=/, 'an ffmpeg without colour management is not asked for it');
  assert.ok(old.args.join(' ').includes('-colorspace bt709'));
});

// MARK: - Real files

test('the HLG and PQ test clips are what they say: 10-bit HEVC, BT.2020, ARIB STD-B67 / SMPTE ST 2084, PQ mastered at 1000 nits', { skip: TOOLS.length ? false : 'no ffmpeg' }, async () => {
  for (const tool of TOOLS) {
    await withTool(tool, async () => {
      const hlg = await probeVideoColor(HLG);
      const pq = await probeVideoColor(PQ);
      assert.deepEqual(hlg, { transfer: 'arib-std-b67', primaries: 'bt2020', matrix: 'bt2020nc', range: 'tv', height: 360, hdr: 'hlg', masteringPeak: null }, tool.name);
      assert.deepEqual(pq, { transfer: 'smpte2084', primaries: 'bt2020', matrix: 'bt2020nc', range: 'tv', height: 360, hdr: 'pq', masteringPeak: 1000 }, tool.name);
      const probe = spawnSync(tool.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,profile,pix_fmt', '-of', 'csv=p=0', HLG]).stdout.toString().trim();
      assert.equal(probe, 'hevc,Main 10,yuv420p10le');
      // The upload's check reads the same: the asset will say `metadata.hdr`.
      assert.equal(checkUploadedFilm(HLG, 'video/quicktime')?.hdr, 'hlg', tool.name);
      assert.equal(checkUploadedFilm(PQ, 'video/quicktime')?.hdr, 'pq', tool.name);
    });
  }
});

test('a render with an HLG and a PQ clip is SDR: BT.709 tags, and each frame tone-mapped to the reference numbers, with each ffmpeg', { skip: TOOLS.length ? false : 'no ffmpeg', timeout: 120_000 }, async (t) => {
  let rendered = 0;
  for (const tool of TOOLS) {
    await withTool(tool, async () => {
      const own = caps.ffmpegCaps();
      if (!own.toneMap) { t.diagnostic(`${tool.name}: no colour management in scale (older than ffmpeg 8): renders as before, untouched`); return; }
      if (!own.h264) { t.diagnostic(`${tool.name}: no H.264 encoder`); return; }
      const film = path.join(root, `film-${rendered}.mp4`);
      const plan = buildRenderPlan({
        width: 640, height: 360, rate: { num: 25, den: 1 }, codec: 'h264', audioTracks: [],
        segments: [
          { sourcePath: HLG, type: 'video', duration: 1, color: await probeVideoColor(HLG) },
          { sourcePath: PQ, type: 'video', duration: 1, color: await probeVideoColor(PQ) },
        ],
      }, film, own);
      const run = spawnSync(tool.ffmpeg, ['-loglevel', 'error', ...plan.args]);
      assert.equal(run.status, 0, `${tool.name}: ${run.stderr.toString().slice(-600)}`);
      assert.deepEqual(tags(tool.ffprobe, film), SDR, `${tool.name}: the film is tagged SDR`);
      const label = tool.name === 'system ffmpeg' ? 'system' : 'app';
      const hlgFrame = frameAt(tool.ffmpeg, film, 0.5);
      const pqFrame = frameAt(tool.ffmpeg, film, 1.5);
      const hlg = statsOf(hlgFrame.data, hlgFrame.width, hlgFrame.height);
      const pq = statsOf(pqFrame.data, pqFrame.width, pqFrame.height);
      t.diagnostic(`${tool.name}, render (${own.h264}): HLG ${JSON.stringify(hlg)}; PQ ${JSON.stringify(pq)}`);
      assertClose(hlg, REFERENCE.hlg, REFERENCE.tolerance, `${tool.name}, render, HLG`);
      assertClose(pq, REFERENCE.pq, REFERENCE.tolerance, `${tool.name}, render, PQ`);
      // Not the untouched picture: reference white well below where the code values put it.
      assert.ok(REFERENCE.untouched.hlg.points.step4[1] - hlg.points.step4[1] >= 10, `${tool.name}: HLG reference white is tone-mapped (${hlg.points.step4})`);
      await savePng(`render-hlg-${label}.png`, hlgFrame);
      await savePng(`render-pq-${label}.png`, pqFrame);
      rendered += 1;
    });
  }
  if (rendered === 0) t.diagnostic('no ffmpeg here could tone-map: nothing rendered');
});

test('the server\'s thumbnail of an HLG and a PQ clip is the same SDR picture, with each ffmpeg', { skip: TOOLS.length ? false : 'no ffmpeg', timeout: 60_000 }, async (t) => {
  for (const tool of TOOLS) {
    await withTool(tool, async () => {
      if (!caps.ffmpegCaps().toneMap) { t.diagnostic(`${tool.name}: no colour management`); return; }
      const label = tool.name === 'system ffmpeg' ? 'system' : 'app';
      for (const [kind, file] of [['hlg', HLG], ['pq', PQ]] as const) {
        const thumb = await generateVideoThumbnail(file, `hdr-${kind}-${label}`);
        assert.match(thumb ?? '', /\.webp$/, `${tool.name}: a thumbnail`);
        const { data, info } = await sharp(path.join(process.env.UPLOADS_DIR!, thumb!.replace(/^\/uploads\//, ''))).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        assert.equal(info.width, 400);
        assert.ok(Math.abs(info.height - 225) <= 1, `${info.height}`);
        const stats = statsOf(data, info.width, info.height);
        t.diagnostic(`${tool.name}, thumbnail, ${kind}: ${JSON.stringify(stats)}`);
        // The thumbnail is WebP (lossy) and a third smaller: the mean is held as close as the
        // render's, the points a little looser.
        assertClose(stats, REFERENCE[kind], { mean: REFERENCE.tolerance.mean, point: REFERENCE.tolerance.point + 4 }, `${tool.name}, thumbnail, ${kind}`);
        await savePng(`server-thumbnail-${kind}-${label}.png`, { data, width: info.width, height: info.height });
      }
    });
  }
});

test('a still\'s red stays red: converted with BT.709\'s matrix, under BT.709\'s tags', { skip: TOOLS.length ? false : 'no ffmpeg', timeout: 60_000 }, async (t) => {
  const system = TOOLS[0];
  // A red still and the same red as an untagged H.264 clip (made the way a player reads it, BT.709).
  const still = path.join(root, 'red.png');
  await sharp({ create: { width: 64, height: 36, channels: 3, background: { r: 255, g: 32, b: 0 } } }).png().toFile(still);
  for (const tool of TOOLS) {
    await withTool(tool, async () => {
      const own = caps.ffmpegCaps();
      if (!own.h264) { t.diagnostic(`${tool.name}: no H.264 encoder`); return; }
      const film = path.join(root, `still-${tool.name.length}.mp4`);
      const plan = buildRenderPlan({ width: 64, height: 36, rate: { num: 25, den: 1 }, codec: 'h264', audioTracks: [],
        segments: [{ sourcePath: still, type: 'image', duration: 0.4 }] }, film, own);
      assert.equal(spawnSync(tool.ffmpeg, ['-loglevel', 'error', ...plan.args]).status, 0);
      assert.deepEqual(tags(system.ffprobe, film), SDR);
      const frame = frameAt(system.ffmpeg, film, 0.2);
      const [r, g, b] = [frame.data[(18 * 64 + 32) * 3], frame.data[(18 * 64 + 32) * 3 + 1], frame.data[(18 * 64 + 32) * 3 + 2]];
      // Before: BT.601's coefficients under a file every player reads as BT.709 (about 255, 52, 0).
      assert.ok(r >= 245 && Math.abs(g - 32) <= 8 && b <= 10, `${tool.name}: the still's red read back as BT.709 is (${r}, ${g}, ${b})`);
    });
  }
});
