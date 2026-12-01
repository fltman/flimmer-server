/**
 * A rendered film's sound and picture have the same length, to the sample. So has a lip-sync
 * clip, which is cut with the same parts.
 *
 * What "the same length" means in an MP4 or QuickTime file with AAC. AAC is coded in frames
 * of 1024 samples, with silence the encoder adds before the sound (priming: 2112 samples
 * from AudioToolbox, 1024 from ffmpeg's own encoder) and after it (to fill the last frame).
 * The file says which part is the film: the first packet starts before zero, the last
 * packet's duration is cut at the film's end, and the track's edit list (what QuickTime and
 * AVFoundation follow) names exactly that span. So the claim tested here is about the
 * PRESENTED sound: the audio stream starts at 0 and its duration is the film's length in
 * 48 kHz samples exactly (`plan.totalSamples`), and that is the picture's duration to within
 * the bound of the film's rate.
 *
 * The bound per rate. The sound is a whole number of samples; the picture ends after a whole
 * number of frames. A frame at 48 kHz is
 *     24 fps: 2000 samples    25: 1920    30: 1600    50: 960    60: 800    23.976: 2002
 * all whole numbers, so at those rates the picture's end IS a sample and the difference is 0.
 * At 29.97 a frame is 1601.6 samples: n frames end at a sample plus 0, 0.2, 0.4, 0.6 or 0.8,
 * and the nearest sample is at most 0.4 away. That is the worst there is, at any length.
 * (The test allows 0.03 more: ffprobe prints the picture's duration in microseconds, and half
 * a microsecond is 0.024 samples.) A shorter frame (960 samples at 50 fps, 800 at 60) does
 * not loosen this: nothing is rounded to a frame, only to a sample.
 * With PCM there is no padding and the decoded sample count is the same number.
 *
 * What is NOT claimed: a decoder that ignores the last packet's duration (ffmpeg writing raw
 * PCM does) returns that packet in full, so up to 1023 samples of the encoder's padding
 * follow the film's last sample. That is inherent in AAC, and the same for both encoders.
 *
 * Runs against the ffmpeg in `FFMPEG_PATH`/`FFPROBE_PATH` (else the one on PATH), and
 * against every folder in `FLIMMER_TEST_FFMPEG_DIRS` (colon-separated; each with `ffmpeg`
 * and `ffprobe`, e.g. the app's `Vendor/ffmpeg`). For each: its own choice of encoders, and
 * each other AAC and H.264 encoder it has, forced. Skipped, with the reason, when there is
 * no ffmpeg or it lacks what a case needs. Nothing here depends on timing: every number is
 * read from the files.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { chooseEncoders, h264Args, parseEncoderList, parseMuxCaps, type EncoderCaps } from '../src/lib/ffmpeg-caps.js';
import { finalTrimArgs, lipsyncFrames, parseClipProbe } from '../src/lib/lipsync-args.js';
import { filmSamples } from '../src/lib/render-filters.js';
import { buildRenderPlan, type RenderManifest } from '../src/services/nle-render.js';
import type { FrameRate } from '../src/lib/frame-rate.js';
import { removeDir, tempDir } from './helpers/tmp.js';

const root = tempDir('render-length');
after(() => removeDir(root));

interface Tools { name: string; ffmpeg: string; ffprobe: string }

function tools(): Tools[] {
  const found: Tools[] = [];
  const which = (name: string) => { const r = spawnSync('/usr/bin/which', [name]); return r.status === 0 ? r.stdout.toString().trim() : ''; };
  const ffmpeg = process.env.FFMPEG_PATH?.trim() || which('ffmpeg');
  const ffprobe = process.env.FFPROBE_PATH?.trim() || which('ffprobe');
  if (ffmpeg && ffprobe && fs.existsSync(ffmpeg) && fs.existsSync(ffprobe)) found.push({ name: ffmpeg, ffmpeg, ffprobe });
  for (const dir of (process.env.FLIMMER_TEST_FFMPEG_DIRS ?? '').split(':').filter(Boolean)) {
    const pair = { name: dir, ffmpeg: path.join(dir, 'ffmpeg'), ffprobe: path.join(dir, 'ffprobe') };
    if (fs.existsSync(pair.ffmpeg) && fs.existsSync(pair.ffprobe) && !found.some((t) => t.ffmpeg === pair.ffmpeg)) found.push(pair);
  }
  return found;
}

const text = (bin: string, args: string[]) => { const r = spawnSync(bin, args, { maxBuffer: 1 << 26 }); return r.status === 0 ? r.stdout.toString() : ''; };

/** What this ffmpeg can do, asked the way the server asks (lib/ffmpeg-caps.ts). */
function capsOf(t: Tools): EncoderCaps {
  const help = (topic: string) => text(t.ffmpeg, ['-hide_banner', '-h', topic]);
  return chooseEncoders(parseEncoderList(text(t.ffmpeg, ['-hide_banner', '-encoders'])),
    parseMuxCaps({ noise: help('bsf=noise'), setts: help('bsf=setts'), mp4: help('muxer=mp4') }));
}

/** A 48 kHz stereo WAV: a tone that starts at once and runs to the end. Written without ffmpeg. */
function toneWav(file: string, seconds: number): void {
  const rate = 48000, frames = Math.round(seconds * rate), data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    // Two tones that never repeat within the file's length, so a position in it is unambiguous.
    const v = Math.round(9000 * Math.sin((2 * Math.PI * 441 * i) / rate) + 5000 * Math.sin((2 * Math.PI * 1237.3 * i) / rate + i * i * 1e-9));
    data.writeInt16LE(v, i * 4); data.writeInt16LE(v, i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 4, 28);
  head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, data]));
}

interface Measured {
  videoFrames: number; videoSeconds: number; videoStart: number;
  audioSamples: number; audioStart: number; audioPackets: { pts: number; duration: number }[];
  firstVideoPts: number[];
}

function measure(t: Tools, file: string): Measured {
  const json = (args: string[]) => JSON.parse(execFileSync(t.ffprobe, ['-v', 'error', ...args, '-of', 'json', file], { maxBuffer: 1 << 26 }).toString());
  const v = json(['-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=duration,start_time,nb_read_frames']).streams[0];
  const a = json(['-select_streams', 'a:0', '-show_entries', 'stream=duration_ts,start_pts,time_base,sample_rate,channels']).streams[0];
  assert.equal(a.time_base, '1/48000', 'the sound track counts in 48 kHz samples');
  assert.equal(Number(a.sample_rate), 48000);
  assert.equal(a.channels, 2);
  const packets = json(['-select_streams', 'a:0', '-show_entries', 'packet=pts,duration']).packets.map((p: { pts: number; duration: number }) => ({ pts: Number(p.pts), duration: Number(p.duration) }));
  const videoPts = json(['-select_streams', 'v:0', '-show_entries', 'packet=pts_time']).packets.map((p: { pts_time: string }) => Number(p.pts_time)).sort((x: number, y: number) => x - y);
  return {
    videoFrames: Number(v.nb_read_frames), videoSeconds: Number(v.duration), videoStart: Number(v.start_time),
    audioSamples: Number(a.duration_ts), audioStart: Number(a.start_pts), audioPackets: packets, firstVideoPts: videoPts,
  };
}

/** The first sound track decoded by ffmpeg, mono, 16 bit, 48 kHz. */
function decode(t: Tools, file: string): Int16Array {
  const raw = execFileSync(t.ffmpeg, ['-loglevel', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 1 << 28 });
  return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

/** How many samples later than `at` the sound `ref[from..to)` is found in `joined` (least squared difference). */
function lag(joined: Int16Array, ref: Int16Array, at: number, from: number, to: number, reach = 3000): number {
  let best = 0, bestError = Infinity;
  for (let shift = -reach; shift <= reach; shift++) {
    let error = 0;
    for (let k = from; k < to; k++) { const d = (joined[at + k + shift] ?? 0) - ref[k]; error += d * d; }
    if (error < bestError) { bestError = error; best = shift; }
  }
  return best;
}

/** How far a whole sample can be from the picture's end at `rate` (see the top of the file). */
function bound(rate: FrameRate): number {
  let worst = 0;
  // n frames end at n·den·48000/num samples; the fraction repeats with period num/gcd.
  for (let n = 1; n <= 2000; n++) { const exact = (n * rate.den * 48000) / rate.num; worst = Math.max(worst, Math.abs(exact - Math.round(exact))); }
  return Math.round(worst * 1000) / 1000;
}
/** ffprobe prints a duration in microseconds: half of one is 0.024 samples. */
const PRINTED = 0.03;

const RATES: [string, FrameRate, number, number][] = [
  // name, rate, a film whose length is a whole number of AAC frames, one whose length is not
  ['24', { num: 24, den: 1 }, 64, 49],                 // 64 frames = 128000 samples = 125 AAC frames
  ['23.976', { num: 24000, den: 1001 }, 512, 50],      // 512 frames = 1025024 samples = 1001 AAC frames
  ['25', { num: 25, den: 1 }, 64, 51],                 // 64 frames = 122880 samples = 120 AAC frames
  ['29.97', { num: 30000, den: 1001 }, 640, 61],       // 640 frames = 1025024 samples; 61 frames = 97697.6
  ['30', { num: 30, den: 1 }, 64, 61],                 // 64 frames = 102400 samples = 100 AAC frames
  ['50', { num: 50, den: 1 }, 96, 101],                // 96 frames = 92160 samples = 90 AAC frames
  ['60', { num: 60, den: 1 }, 96, 121],                // 96 frames = 76800 samples = 75 AAC frames
];

const all = tools();

test('a rendered film\'s sound and picture have the same length, to the sample', async (t) => {
  if (all.length === 0) { t.skip('no ffmpeg and ffprobe (set FFMPEG_PATH and FFPROBE_PATH, or install ffmpeg)'); return; }
  const wav = path.join(root, 'tone.wav');
  toneWav(wav, 23);
  let ran = 0;
  for (const tool of all) {
    const own = capsOf(tool);
    if (!own.exactEnd || !own.movieTimescale) { t.diagnostic(`${tool.name}: skipped, this ffmpeg has no noise=drop/setts bitstream filters or no -movie_timescale (older than 5.1): the server renders with it as before, without the exact end`); continue; }
    const has = (name: string) => own.encoders.has(name);
    if (!has('prores_ks') && !own.h264) { t.diagnostic(`${tool.name}: skipped, no H.264 or ProRes encoder`); continue; }
    // This ffmpeg's own choice, then every other AAC and H.264 encoder it has, forced.
    const variants: { label: string; caps: EncoderCaps; full: boolean }[] = [{ label: `${own.h264 ?? 'no h264'} + ${own.aac ?? 'no aac'}`, caps: own, full: true }];
    for (const aac of ['aac_at', 'aac'] as const) if (has(aac) && aac !== own.aac) variants.push({ label: `${own.h264} + ${aac} (forced)`, caps: { ...own, aac }, full: false });
    for (const h264 of ['libx264', 'h264_videotoolbox'] as const) if (has(h264) && h264 !== own.h264) variants.push({ label: `${h264} (forced) + ${own.aac}`, caps: { ...own, h264 }, full: false });

    for (const variant of variants) {
      const kinds: { name: string; ext: string; codec: RenderManifest['codec']; audioCodec: 'aac' | 'pcm'; need: boolean }[] = [
        { name: 'H.264 + AAC', ext: 'mp4', codec: 'h264', audioCodec: 'aac', need: !!variant.caps.h264 && !!variant.caps.aac },
        // The lossless outputs do not depend on the forced encoder: once per ffmpeg.
        { name: 'ProRes + PCM', ext: 'mov', codec: 'prores422', audioCodec: 'pcm', need: variant.full && has('prores_ks') },
        { name: 'ProRes + AAC', ext: 'mov', codec: 'prores422', audioCodec: 'aac', need: variant.full && has('prores_ks') && !!variant.caps.aac },
        { name: 'H.264 + PCM', ext: 'mp4', codec: 'h264', audioCodec: 'pcm', need: variant.full && !!variant.caps.h264 },
      ];
      for (const kind of kinds) {
        if (!kind.need) continue;
        const worst = { pad: 0, perRate: new Map<string, number>() };
        for (const [rateName, rate, whole, part] of RATES) for (const frames of [whole, part]) {
          const what = `${tool.name}, ${variant.label}, ${kind.name}, ${rateName} fps, ${frames} frames`;
          const file = path.join(root, `film-${ran++}.${kind.ext}`);
          const manifest: RenderManifest = {
            width: 160, height: 90, rate, codec: kind.codec, audioCodec: kind.audioCodec,
            segments: [{ sourcePath: '', type: 'black', duration: (frames * rate.den) / rate.num }],
            // Longer than the film, so the sound is cut by the film's end and not by the clip's.
            audioTracks: [{ sourcePath: wav, startTime: 0, endTime: 23, timelineOffset: 0, volume: 1 }],
          };
          const plan = buildRenderPlan(manifest, file, variant.caps);
          const run = spawnSync(tool.ffmpeg, ['-loglevel', 'error', ...plan.args]);
          assert.equal(run.status, 0, `${what}: ffmpeg failed: ${run.stderr.toString().slice(-400)}`);
          const m = measure(tool, file);
          const exact = (frames * rate.den * 48000) / rate.num;   // the picture's end, in samples (may be fractional)

          assert.equal(m.videoFrames, frames, `${what}: frames`);
          assert.equal(m.videoStart, 0, `${what}: the picture starts at 0`);
          assert.equal(m.audioStart, 0, `${what}: the sound starts at 0`);
          assert.equal(plan.totalSamples, Math.round(exact), `${what}: the plan's sample count`);
          // The sound track is exactly the film's length in samples …
          assert.equal(m.audioSamples, plan.totalSamples, `${what}: the sound track's length in samples`);
          // … which is the picture's length to within the rate's bound: 0 where a frame is a
          // whole number of samples, 0.4 at 29.97.
          const difference = Math.abs(m.audioSamples - m.videoSeconds * 48000);
          assert.ok(difference <= bound(rate) + PRINTED, `${what}: sound ${m.audioSamples} samples, picture ${(m.videoSeconds * 48000).toFixed(2)}: ${difference.toFixed(2)} samples apart (bound ${bound(rate)})`);
          assert.ok(Math.abs(m.audioSamples - exact) <= bound(rate) + 1e-9, `${what}: sound ${m.audioSamples} samples, ${frames} frames are ${exact}`);
          worst.perRate.set(rateName, Math.max(worst.perRate.get(rateName) ?? 0, Math.abs(m.audioSamples - exact)));
          // A length that is a whole number of AAC frames, and one that is not: both are here.
          if (frames === whole) assert.equal(plan.totalSamples % 1024, 0, `${what}: a whole number of AAC frames`);
          else assert.notEqual(plan.totalSamples % 1024, 0, `${what}: not a whole number of AAC frames`);

          // The packets say the same: they run on from one another and end at the film's end.
          const first = m.audioPackets[0], last = m.audioPackets[m.audioPackets.length - 1];
          for (let i = 1; i < m.audioPackets.length; i++) assert.equal(m.audioPackets[i].pts, m.audioPackets[i - 1].pts + m.audioPackets[i - 1].duration, `${what}: packet ${i} follows packet ${i - 1}`);
          assert.equal(last.pts + last.duration, plan.totalSamples, `${what}: the last packet ends at the film's end`);
          assert.ok(last.pts < plan.totalSamples && last.duration > 0, `${what}: no packet lies wholly after the end`);

          const decoded = decode(tool, file);
          if (kind.audioCodec === 'pcm') {
            assert.equal(first.pts, 0);
            assert.equal(decoded.length, plan.totalSamples, `${what}: decoded samples`);
          } else {
            assert.ok(first.pts === -2112 || first.pts === -1024, `${what}: priming of ${-first.pts} samples before 0`);
            // A plain decode returns the last AAC frame in full: the film, then less than one frame of padding.
            assert.ok(decoded.length >= plan.totalSamples && decoded.length < plan.totalSamples + 1024, `${what}: decoded ${decoded.length} samples for a film of ${plan.totalSamples}`);
            worst.pad = Math.max(worst.pad, decoded.length - plan.totalSamples);
          }
          // The tone runs to the very end: the last 10 ms are sound, not silence.
          let peak = 0;
          for (let i = plan.totalSamples - 480; i < plan.totalSamples; i++) peak = Math.max(peak, Math.abs(decoded[i]));
          assert.ok(peak > 3000, `${what}: the film's last 10 ms are heard (peak ${peak})`);

          // AudioToolbox's reading of the same file, where there is one (macOS).
          if (kind.ext === 'mp4' && kind.audioCodec === 'aac' && fs.existsSync('/usr/bin/afinfo')) {
            const info = text('/usr/bin/afinfo', [file]);
            const valid = /audio (\d+) valid frames \+ (\d+) priming \+ (\d+) remainder/.exec(info);
            assert.ok(valid, `${what}: afinfo reads the file`);
            assert.equal(Number(valid![1]), plan.totalSamples, `${what}: afinfo's valid frames`);
            assert.equal(Number(valid![2]), -first.pts, `${what}: afinfo's priming`);
          }
          fs.rmSync(file);
        }
        const apart = [...worst.perRate].map(([name, d]) => `${name}: ${Math.round(d * 100) / 100}`).join(', ');
        t.diagnostic(`${tool.name}: ${variant.label}, ${kind.name}: ${RATES.length * 2} films; sound's end from picture's end, in samples, worst per rate: ${apart}${kind.audioCodec === 'aac' ? `; a plain decode adds at most ${worst.pad} samples of the last AAC frame's padding` : ''}`);
      }
    }
  }
  if (ran === 0) t.skip(`no ffmpeg that can end a film exactly was found among: ${all.map((x) => x.name).join(', ')}`);
});

test('two rendered films joined: the second film\'s sound starts with its picture', async (t) => {
  if (all.length === 0) { t.skip('no ffmpeg and ffprobe (set FFMPEG_PATH and FFPROBE_PATH, or install ffmpeg)'); return; }
  const wav = path.join(root, 'join-tone.wav');
  toneWav(wav, 6);
  let ran = 0;
  for (const tool of all) {
    const caps = capsOf(tool);
    if (!caps.exactEnd || !caps.movieTimescale || !caps.h264 || !caps.aac) { t.diagnostic(`${tool.name}: skipped, it has no H.264 and AAC encoder, or cannot end a film exactly`); continue; }
    const concat = / concat /.test(text(tool.ffmpeg, ['-hide_banner', '-demuxers']));
    for (const [rateName, rate, , part] of RATES) {
      const dir = fs.mkdtempSync(path.join(root, 'join-'));
      const seconds = (frames: number) => (frames * rate.den) / rate.num;
      const film = (name: string, frames: number, offset: number) => {
        const file = path.join(dir, name);
        const plan = buildRenderPlan({
          width: 160, height: 90, rate, codec: 'h264', audioCodec: 'aac',
          segments: [{ sourcePath: '', type: 'black', duration: seconds(frames) }],
          audioTracks: [{ sourcePath: wav, startTime: offset, endTime: 6, timelineOffset: 0.25, volume: 1 }],
        }, file, caps);
        const run = spawnSync(tool.ffmpeg, ['-loglevel', 'error', ...plan.args]);
        assert.equal(run.status, 0, run.stderr.toString().slice(-400));
        return { file, frames, samples: plan.totalSamples };
      };
      const a = film('a.mp4', part, 0), b = film('b.mp4', part - 12, 1.7);
      const soundB = decode(tool, b.file);
      const what = `${tool.name}, ${caps.h264} + ${caps.aac}, ${rateName} fps`;

      // 1. A new render with the two films as its shots, each with its own sound.
      const joined = path.join(dir, 'rerender.mp4');
      const plan = buildRenderPlan({
        width: 160, height: 90, rate, codec: 'h264', audioCodec: 'aac',
        segments: [a, b].map((f) => ({ sourcePath: f.file, type: 'video' as const, duration: seconds(f.frames), includeVideoAudio: true })),
        audioTracks: [],
      }, joined, caps);
      const run = spawnSync(tool.ffmpeg, ['-loglevel', 'error', ...plan.args]);
      assert.equal(run.status, 0, run.stderr.toString().slice(-400));
      assert.equal(plan.totalSamples, a.samples + b.samples, `${what}: the joined film is as long as the two`);
      const m = measure(tool, joined);
      assert.equal(m.audioSamples, a.samples + b.samples);
      assert.equal(m.videoFrames, a.frames + b.frames);
      // Film b's tone (it starts 0.25 s into film b) is found exactly where film b's picture starts.
      const shift = lag(decode(tool, joined), soundB, a.samples, 11000, 15000);
      const picture = m.firstVideoPts[a.frames] * 48000;
      assert.ok(Math.abs(picture - a.samples) <= 1, `${what}: film b's picture starts at ${picture.toFixed(1)}, film a is ${a.samples} samples`);
      assert.equal(shift, 0, `${what}: re-render: film b's sound is ${shift} samples from its picture`);

      // 2. ffmpeg's concat demuxer with stream copy, where this ffmpeg has it. The copy
      // carries film b's priming packets into the stream, so film b starts one priming period
      // (2112 or 1024 samples) after film a ends: both its picture and its sound. They must
      // still start together.
      let concatNote = 'concat demuxer: not in this ffmpeg';
      if (concat) {
        const list = path.join(dir, 'list.txt'), out = path.join(dir, 'concat.mp4');
        fs.writeFileSync(list, `file '${a.file}'\nfile '${b.file}'\n`);
        const copy = spawnSync(tool.ffmpeg, ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movie_timescale', '240000', out]);
        assert.equal(copy.status, 0, copy.stderr.toString().slice(-400));
        const c = measure(tool, out), packetsA = measure(tool, a.file).audioPackets, packetsB = measure(tool, b.file).audioPackets;
        const priming = -packetsB[0].pts;
        // Where film b's sample 0 is presented in the joined track: from a packet a little way
        // into film b (the muxer nudges the timestamps of the first two, which overlap film
        // a's last packets), minus that packet's place in film b.
        assert.equal(c.audioPackets.length, packetsA.length + packetsB.length, `${what}: concat copy keeps every packet`);
        const soundStart = c.audioPackets[packetsA.length + 5].pts - packetsB[5].pts;
        const pictureStart = c.firstVideoPts[a.frames] * 48000;
        assert.ok(Math.abs(soundStart - pictureStart) <= 2, `${what}: concat copy: film b's sound at ${soundStart}, its picture at ${pictureStart.toFixed(1)}`);
        assert.ok(Math.abs(pictureStart - (a.samples + priming)) <= 2, `${what}: concat copy: film b starts ${pictureStart - a.samples} samples after film a ends (its priming is ${priming})`);
        concatNote = `concat copy: film b's sound ${(soundStart - pictureStart).toFixed(1)} samples from its picture, both ${priming} samples (film b's AAC priming) after film a ends`;
      }
      t.diagnostic(`${what}: re-render: film b's sound 0 samples from its picture; ${concatNote}`);
      ran++;
      removeDir(dir);
    }
  }
  if (ran === 0) t.skip(`no ffmpeg with H.264 and AAC that can end a film exactly among: ${all.map((x) => x.name).join(', ')}`);
});

/**
 * Lip sync. The provider's result is cut to the shot it was made for (`finalTrimArgs`), and
 * the right length there is: the fewest whole frames, at the clip's own rate, that cover the
 * shot (the shot's length exactly when the clip has the project's rate), with the sound
 * exactly those frames in 48 kHz samples. Only the local ffmpeg step runs here, on a
 * stand-in for the provider's result made with the same ffmpeg; no provider is called.
 */
test('a lip-sync clip is the shot\'s length in whole frames, and its sound ends with its picture', async (t) => {
  if (all.length === 0) { t.skip('no ffmpeg and ffprobe (set FFMPEG_PATH and FFPROBE_PATH, or install ffmpeg)'); return; }
  const wav = path.join(root, 'lipsync-tone.wav');
  toneWav(wav, 24);
  let ran = 0;
  for (const tool of all) {
    const own = capsOf(tool);
    if (!own.exactEnd || !own.movieTimescale) { t.diagnostic(`${tool.name}: skipped, this ffmpeg has no noise=drop/setts bitstream filters or no -movie_timescale (older than 5.1): lip sync cuts with it by frame and sample, without the exact end of the AAC track`); continue; }
    if (!own.h264 || !own.aac) { t.diagnostic(`${tool.name}: skipped, no H.264 or no AAC encoder (lip sync is refused with this ffmpeg before anything is sent)`); continue; }
    for (const aac of (['aac_at', 'aac'] as const).filter((name) => own.encoders.has(name))) {
      const worst = { pad: 0, perRate: new Map<string, number>() };
      let clips = 0;
      for (const [rateName, rate, whole, part] of RATES) {
        // The provider's result: a second more than the longest shot here, with sound that is NOT the
        // film's format (44.1 kHz mono), so the resampling is part of what is measured.
        const dir = fs.mkdtempSync(path.join(root, 'lipsync-'));
        const raw = path.join(dir, 'raw.mp4');
        const fps = rate.den === 1 ? String(rate.num) : `${rate.num}/${rate.den}`;
        const make = (file: string, seconds: number) => {
          const r = spawnSync(tool.ffmpeg, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-t', String(seconds), '-i', `color=c=gray:s=160x90:r=${fps}`, '-i', wav, '-t', String(seconds),
            ...h264Args(own.h264!, { crf: 23, preset: 'ultrafast', bitrateMbps: 1 }), '-c:a', aac, '-ar', '44100', '-ac', '1', file]);
          assert.equal(r.status, 0, `${tool.name}: the stand-in for the provider's result: ${r.stderr.toString().slice(-400)}`);
        };
        const probe = (file: string) => parseClipProbe(text(tool.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,r_frame_rate,avg_frame_rate', '-of', 'json', file]));

        const seconds = (frames: number) => (frames * rate.den) / rate.num;
        make(raw, Math.ceil(seconds(Math.max(whole, part))) + 1);
        const clip = probe(raw);
        assert.deepEqual(clip, { rate, hasAudio: true }, `${tool.name}, ${rateName}: the result's rate is read from the file`);
        const cases: { name: string; shot: number; frames: number; input: string }[] = [
          // A shot of whole frames at the clip's rate: a whole number of AAC frames, and not.
          { name: `${whole} frames`, shot: seconds(whole), frames: whole, input: raw },
          { name: `${part} frames`, shot: seconds(part), frames: part, input: raw },
          // A shot that is not on a frame of the clip's rate (the project has another rate):
          // the fewest frames that cover it.
          { name: `${part - 0.4} frames`, shot: seconds(part - 0.4), frames: part, input: raw },
        ];
        if (rateName === '25' || rateName === '29.97') {
          // The provider returned less than the shot: the last frame is held, the sound is
          // followed by silence, and the clip still has the shot's length.
          const short = path.join(dir, 'short.mp4');
          make(short, 1);
          cases.push({ name: `${part} frames from a result of 1 s`, shot: seconds(part), frames: part, input: short });
        }
        for (const c of cases) {
          const what = `${tool.name}, ${own.h264} + ${aac}, lip sync, ${rateName} fps, ${c.name}`;
          const file = path.join(dir, `clip-${clips}.mp4`);
          const samples = filmSamples(c.frames, rate);
          assert.equal(lipsyncFrames(c.shot, rate), c.frames, `${what}: frames for a shot of ${c.shot} s`);
          const command = finalTrimArgs(c.input, c.shot, file, own.h264!, aac, probe(c.input), own);
          const run = spawnSync(tool.ffmpeg, ['-loglevel', 'error', ...command.args.map(String)]);
          assert.equal(run.status, 0, `${what}: ffmpeg failed: ${run.stderr.toString().slice(-400)}`);
          const m = measure(tool, file);   // also: the sound is 48 kHz stereo, counted in samples
          const exact = (c.frames * rate.den * 48000) / rate.num;

          assert.equal(m.videoFrames, c.frames, `${what}: frames`);
          assert.equal(m.videoStart, 0, `${what}: the picture starts at 0`);
          assert.equal(m.audioStart, 0, `${what}: the sound starts at 0`);
          assert.equal(m.audioSamples, samples, `${what}: the sound track's length in samples`);
          const difference = Math.abs(m.audioSamples - m.videoSeconds * 48000);
          assert.ok(difference <= bound(rate) + PRINTED, `${what}: sound ${m.audioSamples} samples, picture ${(m.videoSeconds * 48000).toFixed(2)}: ${difference.toFixed(2)} samples apart (bound ${bound(rate)})`);
          worst.perRate.set(rateName, Math.max(worst.perRate.get(rateName) ?? 0, Math.abs(m.audioSamples - exact)));

          const first = m.audioPackets[0], last = m.audioPackets[m.audioPackets.length - 1];
          for (let i = 1; i < m.audioPackets.length; i++) assert.equal(m.audioPackets[i].pts, m.audioPackets[i - 1].pts + m.audioPackets[i - 1].duration, `${what}: packet ${i} follows packet ${i - 1}`);
          assert.equal(last.pts + last.duration, samples, `${what}: the last packet ends at the clip's end`);
          assert.ok(last.pts < samples && last.duration > 0, `${what}: no packet lies wholly after the end`);
          assert.ok(first.pts === -2112 || first.pts === -1024, `${what}: priming of ${-first.pts} samples before 0`);

          const decoded = decode(tool, file);
          assert.ok(decoded.length >= samples && decoded.length < samples + 1024, `${what}: decoded ${decoded.length} samples for a clip of ${samples}`);
          worst.pad = Math.max(worst.pad, decoded.length - samples);
          const peakOf = (from: number, to: number) => { let peak = 0; for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(decoded[i])); return peak; };
          if (c.input === raw) assert.ok(peakOf(samples - 480, samples) > 3000, `${what}: the clip's last 10 ms are heard`);
          else {
            assert.ok(peakOf(24000, 24480) > 3000, `${what}: the result's sound is there`);
            assert.ok(peakOf(samples - 480, samples) < 50, `${what}: silence after the result's sound ended`);
          }
          if (fs.existsSync('/usr/bin/afinfo')) {
            const valid = /audio (\d+) valid frames \+ (\d+) priming \+ (\d+) remainder/.exec(text('/usr/bin/afinfo', [file]));
            assert.ok(valid, `${what}: afinfo reads the file`);
            assert.equal(Number(valid![1]), samples, `${what}: afinfo's valid frames`);
            assert.equal(Number(valid![2]), -first.pts, `${what}: afinfo's priming`);
          }
          clips++; ran++;
        }

        // A result without sound: the picture alone, the same frames.
        if (rateName === '24') {
          const mute = path.join(dir, 'mute.mp4'), file = path.join(dir, 'mute-clip.mp4');
          const r = spawnSync(tool.ffmpeg, ['-loglevel', 'error', '-y', '-i', raw, '-an', '-c:v', 'copy', mute]);
          assert.equal(r.status, 0, r.stderr.toString().slice(-400));
          assert.deepEqual(probe(mute), { rate, hasAudio: false });
          const run = spawnSync(tool.ffmpeg, ['-loglevel', 'error', ...finalTrimArgs(mute, seconds(part), file, own.h264!, aac, probe(mute), own).args.map(String)]);
          assert.equal(run.status, 0, `${tool.name}: a result without sound: ${run.stderr.toString().slice(-400)}`);
          const streams = JSON.parse(text(tool.ffprobe, ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames', '-of', 'json', file])).streams;
          assert.deepEqual(streams.map((x: { codec_type: string }) => x.codec_type), ['video']);
          assert.equal(Number(streams[0].nb_read_frames), part);
        }
        removeDir(dir);
      }
      const apart = [...worst.perRate].map(([name, d]) => `${name}: ${Math.round(d * 100) / 100}`).join(', ');
      t.diagnostic(`${tool.name}: ${own.h264} + ${aac}, lip sync: ${clips} clips; sound's end from picture's end, in samples, worst per rate: ${apart}; a plain decode adds at most ${worst.pad} samples of the last AAC frame's padding`);
    }
  }
  if (ran === 0) t.skip(`no ffmpeg with H.264 and AAC that can end a clip exactly was found among: ${all.map((x) => x.name).join(', ')}`);
});
