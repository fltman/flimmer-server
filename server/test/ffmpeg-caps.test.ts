/**
 * The server asks for encoders by what the ffmpeg at hand has (lib/ffmpeg-caps.ts):
 * the choice from fake encoder lists, the arguments for each choice, the render's and lip
 * sync's command lines, and one real render that runs only when an ffmpeg with the needed
 * encoders is installed.
 *
 *   npx --no tsx --test test/ffmpeg-caps.test.ts                               # the ffmpeg on PATH
 *   FFMPEG_PATH=…/ffmpeg FFPROBE_PATH=…/ffprobe npx --no tsx --test test/ffmpeg-caps.test.ts   # another one
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  aacArgs, aacEncoder, chooseEncoders, ffmpegCaps, parseMuxCaps, h264Args, h264Encoder, h264FallbackArgs, keyframeInterval,
  MissingEncoderError, parseEncoderList, resetFfmpegCaps, VIDEOTOOLBOX_QUALITY, videoToolboxFallbackKbps,
} from '../src/lib/ffmpeg-caps.js';
import { finalTrimArgs, lipsyncFrames, parseClipProbe, trimVideoArgs } from '../src/lib/lipsync-args.js';
import { errorBody } from '../src/lib/http-errors.js';
import { isVideoToolboxOpenFailure } from '../src/services/ffmpeg-exec.js';
import { removeDir, tempDir } from './helpers/tmp.js';

// The render module makes its output folder when it is loaded: give it one of our own.
const SCRATCH = tempDir('ffmpeg-caps');
process.env.UPLOADS_DIR ??= path.join(SCRATCH, 'uploads');
process.on('exit', () => removeDir(SCRATCH));
const render = await import('../src/services/nle-render.js');

// MARK: - Fake encoder lists (the format of `ffmpeg -hide_banner -encoders`)

const LEGEND = `Encoders:
 V..... = Video
 A..... = Audio
 S..... = Subtitle
 .F.... = Frame-level multithreading
 ..S... = Slice-level multithreading
 ...X.. = Codec is experimental
 ....B. = Supports draw_horiz_band
 .....D = Supports direct rendering method 1
 ------
`;
/** A full build, as Homebrew's: libx264, both AAC encoders, VideoToolbox. */
const FULL = LEGEND + ` V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D libx264rgb           libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 RGB (codec h264)
 V....D h264_videotoolbox    VideoToolbox H.264 Encoder (codec h264)
 VFS... prores_ks            Apple ProRes (iCodec Pro) (codec prores)
 A....D aac                  AAC (Advanced Audio Coding)
 A....D aac_at               aac (AudioToolbox) (codec aac)
 A....D pcm_s16le            PCM signed 16-bit little-endian
`;
/** The build the app bundles: no libx264, no `aac`. */
const BUNDLED = LEGEND + ` V....D h264_videotoolbox    VideoToolbox H.264 Encoder (codec h264)
 V....D hevc_videotoolbox    VideoToolbox H.265 Encoder (codec hevc)
 VFS... prores_ks            Apple ProRes (iCodec Pro) (codec prores)
 A..... aac_at               aac (AudioToolbox) (codec aac)
 A....D pcm_s16le            PCM signed 16-bit little-endian
`;
/** A Linux build: libx264 and ffmpeg's own AAC, no Apple encoders. */
const LINUX = LEGEND + ` V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 A....D aac                  AAC (Advanced Audio Coding)
 A....D pcm_s16le            PCM signed 16-bit little-endian
`;
/** A build with neither. */
const BARE = LEGEND + ` VFS... prores_ks            Apple ProRes (iCodec Pro) (codec prores)
 A....D pcm_s16le            PCM signed 16-bit little-endian
`;

test('the encoder list is read after the legend, names only', () => {
  assert.deepEqual([...parseEncoderList(BUNDLED)], ['h264_videotoolbox', 'hevc_videotoolbox', 'prores_ks', 'aac_at', 'pcm_s16le']);
  // The legend's own lines (" V..... = Video") are not encoders.
  assert.equal(parseEncoderList(LEGEND).size, 0);
  assert.equal(parseEncoderList('').size, 0);
  assert.ok(parseEncoderList(FULL).has('libx264rgb'));
});

test('H.264: libx264 when the ffmpeg has it, else VideoToolbox; AAC: the system encoder when present, else ffmpeg\'s', () => {
  const pick = (text: string) => { const c = chooseEncoders(parseEncoderList(text)); return [c.h264, c.aac]; };
  assert.deepEqual(pick(FULL), ['libx264', 'aac_at'], 'a server with a full build keeps libx264');
  assert.deepEqual(pick(BUNDLED), ['h264_videotoolbox', 'aac_at']);
  assert.deepEqual(pick(LINUX), ['libx264', 'aac']);
  assert.deepEqual(pick(BARE), [null, null]);
});

test('a format without an encoder is a typed error that names what was looked for', () => {
  const caps = chooseEncoders(parseEncoderList(BARE));
  assert.throws(() => h264Encoder(caps), (err: unknown) => {
    assert.ok(err instanceof MissingEncoderError);
    assert.equal(err.status, 501);
    assert.equal(err.format, 'H.264');
    assert.deepEqual(err.lookedFor, ['libx264', 'h264_videotoolbox']);
    assert.match(err.message, /libx264, h264_videotoolbox/);
    assert.deepEqual(errorBody(err), { error: err.message, code: 'missing_encoder', requirement: 'ffmpeg' });
    return true;
  });
  assert.throws(() => aacEncoder(caps), (err: unknown) => err instanceof MissingEncoderError && err.format === 'AAC' && /aac_at, aac/.test(err.message));
  // One missing does not take the other with it.
  const noAac = chooseEncoders(['libx264']);
  assert.equal(h264Encoder(noAac), 'libx264');
  assert.throws(() => aacEncoder(noAac), MissingEncoderError);
});

test('FLIMMER_FFMPEG_ENCODERS replaces what ffmpeg says, and the answer is cached per value', () => {
  const before = process.env.FLIMMER_FFMPEG_ENCODERS;
  try {
    process.env.FLIMMER_FFMPEG_ENCODERS = 'h264_videotoolbox, aac_at ,prores_ks';
    resetFfmpegCaps();
    const caps = ffmpegCaps();
    assert.deepEqual([caps.h264, caps.aac], ['h264_videotoolbox', 'aac_at']);
    assert.equal(ffmpegCaps(), caps, 'the same object: asked once');
    process.env.FLIMMER_FFMPEG_ENCODERS = 'libx264,aac';
    assert.deepEqual([ffmpegCaps().h264, ffmpegCaps().aac], ['libx264', 'aac'], 'a changed override is noticed');
    process.env.FLIMMER_FFMPEG_ENCODERS = 'prores_ks';
    assert.throws(() => h264Encoder(), MissingEncoderError);
  } finally {
    if (before === undefined) delete process.env.FLIMMER_FFMPEG_ENCODERS; else process.env.FLIMMER_FFMPEG_ENCODERS = before;
    resetFfmpegCaps();
  }
});

// MARK: - Arguments

test('libx264 keeps its preset and CRF (or the bitrate that was asked for)', () => {
  assert.deepEqual(h264Args('libx264', { crf: 18, preset: 'medium' }),
    ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p']);
  assert.deepEqual(h264Args('libx264', { crf: 23, preset: 'ultrafast' }),
    ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p']);
  assert.deepEqual(h264Args('libx264', { crf: 18, preset: 'medium', bitrateMbps: 12 }),
    ['-c:v', 'libx264', '-preset', 'medium', '-b:v', '12M', '-pix_fmt', 'yuv420p']);
  assert.equal(h264FallbackArgs('libx264', { crf: 18, preset: 'medium' }), null);
});

test('VideoToolbox gets constant quality, software allowed, High profile, a keyframe every two seconds, yuv420p', () => {
  assert.deepEqual(h264Args('h264_videotoolbox', { crf: 18, preset: 'medium', fps: 24, width: 1920, height: 1080 }),
    ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-q:v', '80', '-g', '48', '-pix_fmt', 'yuv420p']);
  assert.deepEqual(h264Args('h264_videotoolbox', { crf: 23, preset: 'ultrafast' }),
    ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-q:v', '65', '-g', '60', '-pix_fmt', 'yuv420p']);
  assert.deepEqual(VIDEOTOOLBOX_QUALITY, { 18: 80, 23: 65 });
  // A bitrate that was asked for is used as it is, and then there is nothing to fall back to.
  const fixed = { crf: 18 as const, preset: 'medium' as const, bitrateMbps: 8, fps: 30000 / 1001 };
  assert.deepEqual(h264Args('h264_videotoolbox', fixed),
    ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-b:v', '8M', '-g', '60', '-pix_fmt', 'yuv420p']);
  assert.equal(h264FallbackArgs('h264_videotoolbox', fixed), null);
  // No preset or CRF ever reaches VideoToolbox.
  for (const args of [h264Args('h264_videotoolbox', { crf: 18, preset: 'fast' }), h264FallbackArgs('h264_videotoolbox', { crf: 18, preset: 'fast' })!]) {
    assert.ok(!args.includes('-preset') && !args.includes('-crf') && !args.includes('libx264'));
  }
});

test('the fallback for VideoToolbox without constant quality is a bitrate from the frame size and rate', () => {
  const film = { crf: 18 as const, preset: 'medium' as const, fps: 24, width: 1920, height: 1080 };
  assert.equal(videoToolboxFallbackKbps(film), 9953);
  assert.deepEqual(h264FallbackArgs('h264_videotoolbox', film),
    ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-b:v', '9953k', '-g', '48', '-pix_fmt', 'yuv420p']);
  assert.equal(videoToolboxFallbackKbps({ crf: 23, preset: 'ultrafast' }), 6221, 'unknown size: 1080p30, an intermediate file');
  assert.equal(videoToolboxFallbackKbps({ ...film, width: 160, height: 90 }), 1000, 'never below 1 Mbit/s');
  assert.equal(videoToolboxFallbackKbps({ ...film, width: 7680, height: 4320, fps: 60 }), 80000, 'never above 80 Mbit/s');
  assert.equal(keyframeInterval(24000 / 1001), 48);
  assert.equal(keyframeInterval(undefined), 60);
  assert.equal(keyframeInterval(0.2), 1);
});

test('a refused VideoToolbox encoder is recognised in ffmpeg\'s output, other failures are not', () => {
  assert.ok(isVideoToolboxOpenFailure(`[h264_videotoolbox @ 0x76b4c24000] Error setting bitrate property: -12900
[vost#0:0/h264_videotoolbox @ 0x76b5028000] [enc:h264_videotoolbox @ 0x76b501c000] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.`));
  assert.ok(!isVideoToolboxOpenFailure('[in#0 @ 0x1] Error opening input: No such file or directory\nError opening input file x.mp4.'));
  assert.ok(!isVideoToolboxOpenFailure('[libx264 @ 0x1] Error while opening encoder - maybe incorrect parameters'));
});

test('AAC at the requested bitrate, by either encoder', () => {
  assert.deepEqual(aacArgs('aac_at', 192), ['-c:a', 'aac_at', '-b:a', '192k']);
  assert.deepEqual(aacArgs('aac', 128), ['-c:a', 'aac', '-b:a', '128k']);
});

// MARK: - The render's command line

const manifest = (over: Record<string, unknown> = {}) => ({
  width: 1280, height: 720, rate: { num: 24, den: 1 }, codec: 'h264' as const,
  segments: [{ sourcePath: '/m/a.png', type: 'image' as const, duration: 2 }],
  audioTracks: [{ sourcePath: '/m/a.wav', startTime: 0, endTime: 2, timelineOffset: 0, volume: 1 }],
  ...over,
});
// Two seconds at 24 fps are 96000 samples: where an AAC track is ended (lib/render-filters.ts).
const END = ['-bsf:a', 'noise=drop=gte(pts\\,96000),setts=duration=min(DURATION\\,96000-PTS)'];
const TS = ['-movie_timescale', '240000'];
// The film is SDR BT.709 and says so, whatever encodes it (lib/hdr.ts).
const TAGS = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];
const tail = (args: string[]) => args.slice(args.lastIndexOf('[aout]') + 1 || args.lastIndexOf('[vout]') + 1);

test('the render names the encoders it was given, and nothing else changes between them', () => {
  const x264 = render.buildRenderPlan(manifest(), '/out/film.mp4', { h264: 'libx264', aac: 'aac' });
  assert.deepEqual(tail(x264.args), ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', ...TAGS, '-c:a', 'aac', '-b:a', '192k', ...END, '-r', '24', ...TS, '/out/film.mp4']);
  assert.equal(x264.fallbackArgs, null);

  const vt = render.buildRenderPlan(manifest(), '/out/film.mp4', { h264: 'h264_videotoolbox', aac: 'aac_at' });
  assert.deepEqual(tail(vt.args), ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-q:v', '80', '-g', '48', '-pix_fmt', 'yuv420p', ...TAGS,
    '-c:a', 'aac_at', '-b:a', '192k', ...END, '-r', '24', ...TS, '/out/film.mp4']);
  assert.deepEqual(tail(vt.fallbackArgs!), ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-b:v', '4424k', '-g', '48', '-pix_fmt', 'yuv420p', ...TAGS,
    '-c:a', 'aac_at', '-b:a', '192k', ...END, '-r', '24', ...TS, '/out/film.mp4']);
  // Inputs, filter graph and maps are the same whatever encodes them.
  assert.deepEqual(vt.graphArgs, x264.graphArgs);
  assert.deepEqual(vt.args.slice(0, vt.graphArgs.length), vt.graphArgs);

  const mixed = render.buildRenderPlan(manifest({ videoBitrate: 20, audioBitrate: 256, rate: { num: 30000, den: 1001 } }), '/out/f.mp4', { h264: 'h264_videotoolbox', aac: 'aac' });
  assert.deepEqual(tail(mixed.args), ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-b:v', '20M', '-g', '60', '-pix_fmt', 'yuv420p', ...TAGS,
    '-c:a', 'aac', '-b:a', '256k', '-bsf:a', 'noise=drop=gte(pts\\,96096),setts=duration=min(DURATION\\,96096-PTS)', '-r', '30000/1001', ...TS, '/out/f.mp4']);
  assert.equal(mixed.fallbackArgs, null);
});

test('an ffmpeg without the filters for an exact end renders as before', () => {
  const old = render.buildRenderPlan(manifest(), '/out/film.mp4', { h264: 'libx264', aac: 'aac', exactEnd: false, movieTimescale: false });
  assert.deepEqual(tail(old.args), ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', ...TAGS, '-c:a', 'aac', '-b:a', '192k', '-r', '24', '/out/film.mp4']);
  // The mix is still cut to the sample.
  assert.match(old.filterComplex, /atrim=end_sample=96000\[aout\]$/);
  assert.equal(old.totalSamples, 96000);
});

test('what ffmpeg says about its bitstream filters and muxer decides the exact end', () => {
  const current = { noise: 'noise AVOptions:\n  -amount  <string>\n  -drop              <string>     ...VA...B..\n  -dropamount <int>', setts: 'setts AVOptions:\n  -ts <string>\n  -duration          <string>     ...VAS..B.. (default "DURATION")', mp4: '  -movie_timescale   <int>        E.......... set movie timescale' };
  assert.deepEqual(parseMuxCaps(current), { exactEnd: true, movieTimescale: true });
  // ffmpeg 4.4: noise only has dropamount, the muxer has no movie timescale.
  assert.deepEqual(parseMuxCaps({ ...current, noise: 'noise AVOptions:\n  -amount <int>\n  -dropamount        <int>', mp4: '  -movflags <flags>' }), { exactEnd: false, movieTimescale: false });
  assert.deepEqual(parseMuxCaps({ noise: '', setts: '', mp4: '' }), { exactEnd: false, movieTimescale: false });
  assert.deepEqual(chooseEncoders(['aac']).exactEnd, true, 'a list of encoders alone assumes a current ffmpeg');
});

test('ProRes and PCM need neither encoder; H.264 and AAC without one are refused with the typed error', () => {
  const none = { h264: null, aac: null };
  const prores = render.buildRenderPlan(manifest({ codec: 'prores422', audioCodec: 'pcm' }), '/out/film.mov', none);
  assert.deepEqual(tail(prores.args), ['-c:v', 'prores_ks', '-profile:v', '2', '-pix_fmt', 'yuv422p10le', ...TAGS, '-c:a', 'pcm_s16le', '-r', '24', ...TS, '/out/film.mov']);
  const p4444 = render.buildRenderPlan(manifest({ codec: 'prores4444', audioCodec: 'pcm', audioTracks: [] }), '/out/film.mov', none);
  assert.deepEqual(tail(p4444.args), ['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', ...TAGS, '-r', '24', ...TS, '/out/film.mov']);
  assert.throws(() => render.buildRenderPlan(manifest(), '/o.mp4', none), (e: unknown) => e instanceof MissingEncoderError && e.format === 'H.264');
  assert.throws(() => render.buildRenderPlan(manifest({ codec: 'prores422' }), '/o.mov', none), (e: unknown) => e instanceof MissingEncoderError && e.format === 'AAC');
  // H.264 without sound needs no AAC encoder.
  assert.doesNotThrow(() => render.buildRenderPlan(manifest({ audioTracks: [] }), '/o.mp4', { h264: 'libx264', aac: null }));
});

test('no encoder is named anywhere but in lib/ffmpeg-caps.ts', () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  for (const file of ['../src/services/nle-render.ts', '../src/routes/generation/lipsync.ts', '../src/lib/lipsync-args.ts', '../src/routes/export.ts', '../src/routes/audio.ts']) {
    const code = strip(fs.readFileSync(new URL(file, import.meta.url), 'utf8'));
    assert.doesNotMatch(code, /['"`](libx264|h264_videotoolbox|aac_at)['"`]/, file);
    assert.doesNotMatch(code, /'-c:a',\s*'aac'/, file);
  }
});

// MARK: - Lip sync's command lines

test('lip sync trims with the encoder at hand: the intermediate at CRF 23, the finished clip at CRF 18 with AAC', () => {
  const vf = "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease,tpad=stop_duration=30:stop_mode=clone";
  assert.deepEqual(trimVideoArgs('/m/v.mp4', 1.25, 4, '/o/t.mp4', 'libx264').args,
    ['-y', '-i', '/m/v.mp4', '-ss', 1.25, '-vf', vf, '-t', 4, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-an', '/o/t.mp4']);
  const vt = trimVideoArgs('/m/v.mp4', 0, 4, '/o/t.mp4', 'h264_videotoolbox');
  assert.deepEqual(vt.args,
    ['-y', '-i', '/m/v.mp4', '-vf', vf, '-t', 4, '-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-q:v', '65', '-g', '60', '-pix_fmt', 'yuv420p', '-an', '/o/t.mp4']);
  assert.deepEqual(vt.fallbackArgs,
    ['-y', '-i', '/m/v.mp4', '-vf', vf, '-t', 4, '-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-b:v', '6221k', '-g', '60', '-pix_fmt', 'yuv420p', '-an', '/o/t.mp4']);

  assert.deepEqual(finalTrimArgs('/m/raw.mp4', 3.5, '/o/l.mp4', 'libx264', 'aac').args,
    ['-y', '-i', '/m/raw.mp4', '-t', 3.5, '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '/o/l.mp4']);
  assert.deepEqual(finalTrimArgs('/m/raw.mp4', 3.5, '/o/l.mp4', 'h264_videotoolbox', 'aac_at').args,
    ['-y', '-i', '/m/raw.mp4', '-t', 3.5, '-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-q:v', '80', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac_at', '-b:a', '192k', '/o/l.mp4']);
});

test('lip sync cuts the finished clip by frame and by sample when the result\'s rate is known', () => {
  // 3.5 s at 25 fps: 88 frames (the fewest that cover it), 168960 samples at 48 kHz.
  const clip = { rate: { num: 25, den: 1 }, hasAudio: true };
  const graph = '[0:v]setpts=PTS-STARTPTS,fps=25,tpad=stop_mode=clone:stop=-1,trim=end_frame=88,setpts=PTS-STARTPTS[vout];\n'
    + '[0:a]aresample=48000,atrim=start_sample=0:end_sample=168960,asetpts=PTS-STARTPTS,volume=1[sound];\n'
    + 'anullsrc=r=48000:cl=stereo,atrim=end_sample=168960[silence];\n'
    + '[silence][sound]amix=inputs=2:duration=longest:normalize=0,aformat=sample_rates=48000:channel_layouts=stereo,atrim=end_sample=168960[aout]';
  const end = ['-bsf:a', 'noise=drop=gte(pts\\,168960),setts=duration=min(DURATION\\,168960-PTS)'];
  assert.deepEqual(finalTrimArgs('/m/raw.mp4', 3.5, '/o/l.mp4', 'libx264', 'aac', clip).args,
    ['-y', '-i', '/m/raw.mp4', '-filter_complex', graph, '-map', '[vout]', '-map', '[aout]',
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', ...end, '-r', '25', '-movie_timescale', '240000', '/o/l.mp4']);
  const vt = finalTrimArgs('/m/raw.mp4', 3.5, '/o/l.mp4', 'h264_videotoolbox', 'aac_at', clip);
  assert.deepEqual(vt.args.slice(9), ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-profile:v', 'high', '-q:v', '80', '-g', '50', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac_at', '-b:a', '192k', ...end, '-r', '25', '-movie_timescale', '240000', '/o/l.mp4']);
  assert.ok(vt.fallbackArgs?.includes('-b:v'));
  // An ffmpeg older than 5.1: the same graph, without the bitstream filters and the timescale.
  const old = finalTrimArgs('/m/raw.mp4', 3.5, '/o/l.mp4', 'libx264', 'aac', clip, { exactEnd: false, movieTimescale: false }).args;
  assert.deepEqual(old.slice(4, 5), [graph]);
  assert.ok(!old.includes('-bsf:a') && !old.includes('-movie_timescale'));
  // A result without sound: the picture alone.
  const mute = finalTrimArgs('/m/raw.mp4', 2, '/o/l.mp4', 'libx264', 'aac', { rate: { num: 24000, den: 1001 }, hasAudio: false }).args;
  assert.deepEqual(mute, ['-y', '-i', '/m/raw.mp4', '-filter_complex', '[0:v]setpts=PTS-STARTPTS,fps=24000/1001,tpad=stop_mode=clone:stop=-1,trim=end_frame=48,setpts=PTS-STARTPTS[vout]',
    '-map', '[vout]', '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', '24000/1001', '-movie_timescale', '240000', '/o/l.mp4']);
});

test('a lip-sync clip\'s frames: the shot\'s own when it is on a frame, else the fewest that cover it', () => {
  assert.equal(lipsyncFrames(2, { num: 24, den: 1 }), 48);
  assert.equal(lipsyncFrames(49 / 24, { num: 24, den: 1 }), 49);            // a shot of 49 frames, as stored (seconds)
  assert.equal(lipsyncFrames(50 * 1001 / 24000, { num: 24000, den: 1001 }), 50);
  assert.equal(lipsyncFrames(61 * 1001 / 30000, { num: 30000, den: 1001 }), 61);
  for (let n = 1; n <= 3000; n++) for (const r of [{ num: 24, den: 1 }, { num: 24000, den: 1001 }, { num: 30000, den: 1001 }, { num: 60, den: 1 }]) assert.equal(lipsyncFrames(n * r.den / r.num, r), n);
  assert.equal(lipsyncFrames(49 / 24, { num: 30, den: 1 }), 62);            // 61.25 frames at the clip's 30 fps
  assert.equal(lipsyncFrames(0.001, { num: 25, den: 1 }), 1);
  assert.equal(lipsyncFrames(0, { num: 25, den: 1 }), 1);
});

test('the provider\'s result is probed for its rate and its sound', () => {
  const probe = (streams: unknown[]) => parseClipProbe(JSON.stringify({ streams }));
  assert.deepEqual(probe([{ codec_type: 'video', r_frame_rate: '25/1', avg_frame_rate: '25/1' }, { codec_type: 'audio', r_frame_rate: '0/0', avg_frame_rate: '0/0' }]), { rate: { num: 25, den: 1 }, hasAudio: true });
  assert.deepEqual(probe([{ codec_type: 'audio' }, { codec_type: 'video', r_frame_rate: '30000/1001', avg_frame_rate: '2997/100' }]), { rate: { num: 30000, den: 1001 }, hasAudio: true });
  assert.deepEqual(probe([{ codec_type: 'video', r_frame_rate: '48000/2002', avg_frame_rate: '0/0' }]), { rate: { num: 24000, den: 1001 }, hasAudio: false });
  // A variable-rate file reports its time base as the rate: the average is used.
  assert.deepEqual(probe([{ codec_type: 'video', r_frame_rate: '90000/1', avg_frame_rate: '30/1' }]).rate, { num: 30, den: 1 });
  // Nothing usable: no rate, and the clip is cut the old way (by time).
  assert.equal(probe([{ codec_type: 'video', r_frame_rate: '0/0', avg_frame_rate: '0/0' }]).rate, null);
  assert.equal(probe([{ codec_type: 'audio' }]).rate, null);
  assert.deepEqual(parseClipProbe('not json'), { rate: null, hasAudio: false });
});

// MARK: - A real render

const FFMPEG = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH?.trim() || 'ffprobe';

/** Why the real render cannot run here, or null. */
function cannotRender(): string | null {
  if (spawnSync(FFMPEG, ['-version']).status !== 0 || spawnSync(FFPROBE, ['-version']).status !== 0) return `no ffmpeg/ffprobe (${FFMPEG})`;
  const filters = spawnSync(FFMPEG, ['-hide_banner', '-filters']).stdout.toString();
  const formats = spawnSync(FFMPEG, ['-hide_banner', '-formats']).stdout.toString();
  if (!/ testsrc2 /.test(filters) || !/ lavfi /.test(formats)) return 'this ffmpeg has no lavfi/testsrc2 to make a test video with';
  return null;
}

function wav(file: string, seconds: number, hz: number): void {
  const rate = 48000, n = Math.round(seconds * rate), data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 12000), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}

interface Probed { video: Record<string, string>; audio: Record<string, string> }
function probe(file: string): Probed {
  const json = JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-count_frames', '-show_entries',
    'stream=codec_type,codec_name,pix_fmt,width,height,nb_read_frames,duration,sample_rate,channels,avg_frame_rate', '-of', 'json', file]).toString());
  const of = (type: string) => json.streams.find((s: Record<string, string>) => s.codec_type === type) ?? {};
  return { video: of('video'), audio: of('audio') };
}

/** Renders a small film (a still, a video with sound, black, two audio clips) and checks the file. */
async function renderAndCheck(dir: string, name: string, rate: { num: number; den: number }): Promise<Probed> {
  const { default: sharp } = await import('sharp');
  const still = path.join(dir, 'still.png'), clip = path.join(dir, 'clip.mp4'), tone = path.join(dir, 'tone.wav');
  if (!fs.existsSync(still)) await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 90, b: 30 } } }).png().toFile(still);
  if (!fs.existsSync(tone)) wav(tone, 3, 440);
  if (!fs.existsSync(clip)) {
    // A source video with sound, encoded with whatever this ffmpeg has.
    const caps = ffmpegCaps();
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=3', '-i', tone,
      ...h264Args(h264Encoder(caps), { crf: 23, preset: 'ultrafast', bitrateMbps: 2 }), ...aacArgs(aacEncoder(caps), 128), '-shortest', clip]);
  }
  const out = path.join(dir, `${name}.mp4`);
  await render.renderTimeline({
    width: 640, height: 360, rate, codec: 'h264', audioCodec: 'aac', audioBitrate: 128,
    segments: [
      { sourcePath: still, type: 'image', duration: 1.5 },
      { sourcePath: clip, type: 'video', duration: 2, sourceStart: 0.5, includeVideoAudio: true, videoAudioVolume: 0.5 },
      { sourcePath: '', type: 'black', duration: 0.5 },
    ],
    audioTracks: [
      { sourcePath: tone, startTime: 0.2, endTime: 2.2, timelineOffset: 0.4, volume: 0.6, fadeIn: 0.3, fadeOut: 0.3 },
      { sourcePath: tone, startTime: 0, endTime: 1, timelineOffset: 2.6, volume: 1 },
    ],
  }, out);
  const got = probe(out);
  const frames = render.segmentFrames([1.5, 2, 0.5], rate).reduce((n: number, s: { frames: number }) => n + s.frames, 0);
  const seconds = (frames * rate.den) / rate.num;
  assert.equal(got.video.codec_name, 'h264');
  assert.equal(got.video.pix_fmt, 'yuv420p');
  assert.equal(`${got.video.width}x${got.video.height}`, '640x360');
  assert.equal(Number(got.video.nb_read_frames), frames, 'exactly the film\'s frames');
  assert.equal(got.video.avg_frame_rate, rate.den === 1 ? `${rate.num}/1` : `${rate.num}/${rate.den}`);
  assert.ok(Math.abs(Number(got.video.duration) - seconds) < 0.001, `picture ${got.video.duration} s, film ${seconds} s`);
  assert.equal(got.audio.codec_name, 'aac');
  assert.equal(got.audio.sample_rate, '48000');
  assert.equal(Number(got.audio.channels), 2);
  // The sound is as long as the film, to within one AAC frame (1024 samples).
  assert.ok(Math.abs(Number(got.audio.duration) - seconds) <= 1024 / 48000 + 0.001, `sound ${got.audio.duration} s, film ${seconds} s`);
  return got;
}

test('a real render with the ffmpeg at hand: H.264 + AAC, exact frames, sound as long as the film', async (t) => {
  const why = cannotRender();
  if (why) { t.skip(why); return; }
  resetFfmpegCaps();
  const caps = ffmpegCaps();
  if (!caps.h264 || !caps.aac) { t.skip(`this ffmpeg has no H.264 or AAC encoder (h264: ${caps.h264}, aac: ${caps.aac})`); return; }
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'real-'));
  await renderAndCheck(dir, `film-${caps.h264}-24`, { num: 24, den: 1 });
  await renderAndCheck(dir, `film-${caps.h264}-23976`, { num: 24000, den: 1001 });
  await renderAndCheck(dir, `film-${caps.h264}-2997`, { num: 30000, den: 1001 });
  t.diagnostic(`rendered with ${caps.h264} + ${caps.aac}`);
});

test('a real render through VideoToolbox and AudioToolbox, and through Apple\'s software encoder', async (t) => {
  const why = cannotRender();
  if (why) { t.skip(why); return; }
  const has = parseEncoderList(spawnSync(FFMPEG, ['-hide_banner', '-encoders']).stdout.toString());
  if (!has.has('h264_videotoolbox') || !has.has('aac_at')) { t.skip('this ffmpeg has no h264_videotoolbox/aac_at (not a Mac build)'); return; }
  const before = { list: process.env.FLIMMER_FFMPEG_ENCODERS, sw: process.env.FLIMMER_VIDEOTOOLBOX_SOFTWARE };
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'vt-'));
  try {
    process.env.FLIMMER_FFMPEG_ENCODERS = 'h264_videotoolbox,aac_at';
    resetFfmpegCaps();
    await renderAndCheck(dir, 'film-videotoolbox', { num: 24, den: 1 });
    // The software encoder refuses constant quality: the render must come through anyway,
    // on its second attempt, with a bitrate.
    process.env.FLIMMER_VIDEOTOOLBOX_SOFTWARE = '1';
    const direct = spawnSync(FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=1',
      ...h264Args('h264_videotoolbox', { crf: 18, preset: 'medium', fps: 24 }), path.join(dir, 'direct.mp4')]);
    if (direct.status === 0) t.diagnostic('this Mac\'s software encoder accepts constant quality; the fallback was not needed');
    else assert.ok(isVideoToolboxOpenFailure(direct.stderr.toString()), 'the refusal is the one the fallback recognises');
    await renderAndCheck(dir, 'film-videotoolbox-software', { num: 24, den: 1 });
  } finally {
    for (const [key, value] of [['FLIMMER_FFMPEG_ENCODERS', before.list], ['FLIMMER_VIDEOTOOLBOX_SOFTWARE', before.sw]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    resetFfmpegCaps();
  }
});
