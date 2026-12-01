import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audioTrackFilters, fitFades, segmentFrames } from '../src/lib/render-filters.js';
import { wavDataRange } from '../src/lib/wav.js';
import { readFileSync } from 'node:fs';
import { removeDir, tempDir } from './helpers/tmp.js';

test('fades that fit are kept, overlapping fades share a short clip in proportion', () => {
  assert.deepEqual(fitFades(1, 2, 10), { fadeIn: 1, fadeOut: 2 });
  assert.deepEqual(fitFades(2, 4, 3), { fadeIn: 1, fadeOut: 2 });
  assert.deepEqual(fitFades(-1, 9, 2), { fadeIn: 0, fadeOut: 2 });
  assert.deepEqual(fitFades(1, 1, 0), { fadeIn: 0, fadeOut: 0 });
});

test('audio filter: trim, fades in clip time, delay, volume', () => {
  const f = audioTrackFilters({ startTime: 1, endTime: 7, timelineOffset: 2.5, volume: 0.6, fadeIn: 2, fadeOut: 3 });
  assert.deepEqual(f, [
    'atrim=start=1:end=7',
    'asetpts=PTS-STARTPTS',
    'afade=t=in:st=0:d=2',
    'afade=t=out:st=3:d=3',
    'adelay=2500|2500',
    'volume=0.6',
  ]);
  // A 3 s clip with 2 s in and 4 s out: 1 s in, 2 s out starting at 1 s (the old filter
  // ran both fades over each other: in for 2 s and out from 0 s).
  assert.deepEqual(audioTrackFilters({ startTime: 0, endTime: 3, timelineOffset: 0, volume: 1, fadeIn: 2, fadeOut: 4 }),
    ['atrim=start=0:end=3', 'asetpts=PTS-STARTPTS', 'afade=t=in:st=0:d=1', 'afade=t=out:st=1:d=2', 'volume=1']);
  // No fades, no delay: nothing extra.
  assert.deepEqual(audioTrackFilters({ startTime: 0.1234, endTime: 2, timelineOffset: 0, volume: 1 }),
    ['atrim=start=0.123:end=2', 'asetpts=PTS-STARTPTS', 'volume=1']);
});

test('segment frames never drift on a long timeline', () => {
  // 100 shots of 2.55 s at 24 fps: 61.2 frames each. Rounding each on its own (61) would end
  // 20 frames early; cumulative rounding ends on the exact frame.
  const durations = Array(100).fill(2.55);
  const frames = segmentFrames(durations, 24);
  const total = frames.reduce((n, f) => n + f.frames, 0);
  assert.equal(total, Math.round(255 * 24));
  frames.forEach((f, i) => {
    assert.ok(Math.abs(f.startFrame / 24 - i * 2.55) <= 0.5 / 24 + 1e-9, `cut ${i} within half a frame`);
  });
  assert.deepEqual(segmentFrames([3, 2.5, 4], 25).map((f) => f.frames), [75, 63, 100]);
  assert.equal(segmentFrames([0.001], 24)[0].frames, 1, 'never an empty segment');
});

test('wav samples are found after extra chunks', () => {
  const chunk = (id: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(id, 0, 'ascii');
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const samples = Buffer.alloc(16, 7);
  const body = Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', Buffer.alloc(16)), chunk('LIST', Buffer.alloc(27, 1)), chunk('data', samples)]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(body.length, 4);
  const file = Buffer.concat([head, body]);
  const range = wavDataRange(file)!;
  assert.equal(range.end - range.start, 16);
  assert.ok(file.subarray(range.start, range.end).every((b) => b === 7));
  assert.equal(wavDataRange(Buffer.from('ID3 not a wav file')), null);
});

// MARK: - Tracks in the render

import { aacEndArgs, audioOutputFilter, filmSamples, mixClips } from '../src/lib/render-filters.js';

const mixInput = () => ({
  clips: [
    { id: 'a', url: '/a.wav', startTime: 0, endTime: 2, timelineOffset: 1, volume: 0.5, trackId: 'loud' },
    { id: 'b', url: '/b.wav', startTime: 0, endTime: 2, timelineOffset: 0, volume: 1, trackId: 'muted' },
    { id: 'c', url: '/c.wav', startTime: 0, endTime: 2, timelineOffset: 0, volume: 0.8, trackId: 'half', linkedShotId: 's2', clipRelativeOffset: 0.5 },
    { id: 'd', url: '/d.wav', startTime: 0, endTime: 2, timelineOffset: 0, volume: 1, trackId: 'half', linkedShotId: 'notInRender' },
    { id: 'e', url: '/e.wav', startTime: 0, endTime: 2, timelineOffset: 3, volume: 1, trackId: null },
  ],
  tracks: [{ id: 'loud', muted: false, volume: 1 }, { id: 'muted', muted: true, volume: 1 }, { id: 'half', muted: false, volume: 0.5 }],
  shotStarts: new Map([['s2', 4]]),
  resolvePath: (url: string) => `/local${url}`,
});

test('render mix: a muted track is silent, track volume multiplies clip volume, linked clips follow their shot', () => {
  const mixed = mixClips(mixInput());
  assert.deepEqual(mixed.map((m) => [m.id, m.timelineOffset, m.volume]), [
    ['a', 1, 0.5],
    ['c', 4.5, 0.4],
    ['e', 3, 1], // a clip without a track plays as before
  ]);
  assert.equal(mixed[0].sourcePath, '/local/a.wav');
  // Clips the client mutes (other stories) stay out too.
  assert.deepEqual(mixClips({ ...mixInput(), client: [{ id: 'a', muted: true }] }).map((m) => m.id), ['c', 'e']);
});

test('render mix: a take group of three is heard as its active take alone, and not at all when that one is muted too', () => {
  // As the database holds a group (lib/take-groups.ts): every member that is not active is muted.
  // The render reads only `muted`, never `takeActive`.
  const group = (activeMuted: boolean) => [
    { id: 'orig', url: '/orig.wav', startTime: 0, endTime: 2, timelineOffset: 1, volume: 1, trackId: 'loud', muted: true, takeGroupId: 'g', takeActive: false },
    { id: 'take1', url: '/take1.wav', startTime: 0, endTime: 2, timelineOffset: 1, volume: 1, trackId: 'loud', muted: true, takeGroupId: 'g', takeActive: false },
    { id: 'take2', url: '/take2.wav', startTime: 0, endTime: 2, timelineOffset: 1.2, volume: 0.9, trackId: 'half', muted: activeMuted, takeGroupId: 'g', takeActive: true },
    { id: 'plain', url: '/plain.wav', startTime: 0, endTime: 2, timelineOffset: 5, volume: 1, trackId: null },
  ];
  assert.deepEqual(mixClips({ ...mixInput(), clips: group(false) }).map((m) => [m.id, m.timelineOffset, m.volume]), [['take2', 1.2, 0.45], ['plain', 5, 1]]);
  assert.deepEqual(mixClips({ ...mixInput(), clips: group(true) }).map((m) => m.id), ['plain'], 'a group whose active take is muted is silent');
});

test('render mix: solo is not an input; a soloed track in the request changes nothing', () => {
  const plain = mixClips(mixInput());
  const withSolo = mixClips({
    ...mixInput(),
    tracks: mixInput().tracks.map((t) => ({ ...t, solo: t.id === 'loud' })) as any,
    client: [{ id: 'c', solo: true } as any],
  });
  assert.deepEqual(withSolo, plain);
  // Nothing in the render code reads a solo flag.
  const sources = ['../src/lib/render-filters.ts', '../src/services/nle-render.ts'].map((p) => readFileSync(new URL(p, import.meta.url), 'utf8'));
  for (const src of sources) assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''), /\bsolo\b/i);
});

test('render audio is padded with silence or cut to the film length', () => {
  // The length is in samples at 48 kHz: 12.5 s are 600000.
  assert.equal(audioOutputFilter(['[a0]'], 600000),
    'anullsrc=r=48000:cl=stereo,atrim=end_sample=600000[silence];\n[silence][a0]amix=inputs=2:duration=longest:normalize=0,aformat=sample_rates=48000:channel_layouts=stereo,atrim=end_sample=600000[aout]');
  assert.equal(audioOutputFilter(['[a0]', '[va1]'], 16016),
    'anullsrc=r=48000:cl=stereo,atrim=end_sample=16016[silence];\n[silence][a0][va1]amix=inputs=3:duration=longest:normalize=0,aformat=sample_rates=48000:channel_layouts=stereo,atrim=end_sample=16016[aout]');
});

test('the film\'s length in samples: exact at 24 and 23.976, within half a sample at 29.97', () => {
  assert.equal(filmSamples(48, 24), 96000);
  assert.equal(filmSamples(50, { num: 24000, den: 1001 }), 100100);   // 2002 samples a frame
  assert.equal(filmSamples(61, { num: 30000, den: 1001 }), 97698);    // 61 × 1601.6 = 97697.6
  assert.equal(filmSamples(640, { num: 30000, den: 1001 }), 1025024);
  for (let frames = 1; frames < 2000; frames += 7) {
    assert.ok(Math.abs(filmSamples(frames, { num: 30000, den: 1001 }) - frames * 1601.6) <= 0.5);
  }
  assert.deepEqual(aacEndArgs(97698), ['-bsf:a', 'noise=drop=gte(pts\\,97698),setts=duration=min(DURATION\\,97698-PTS)']);
});

test('a mix whose first clip starts late keeps its leading silence (real ffmpeg, if installed)', async (t) => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const { rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  if (spawnSync('ffmpeg', ['-version']).status !== 0) { t.skip('ffmpeg not installed'); return; }
  const { audioTrackFilters } = await import('../src/lib/render-filters.js');
  const dir = tempDir('render-audio-start');
  try {
    // Two clips, neither at 0 (the case that lost 2.5 s every time before the fix).
    const clips = [
      { startTime: 1, endTime: 2.5, timelineOffset: 2.5, volume: 0.6, fadeOut: 0.4 },
      { startTime: 0.2, endTime: 1.2, timelineOffset: 5.6, volume: 1, fadeIn: 0.2 },
    ];
    const graph = [...clips.map((c, i) => `[${i}:a]${audioTrackFilters(c).join(',')}[a${i}]`),
      audioOutputFilter(['[a0]', '[a1]'], 8 * 48000)].join(';');
    for (let run = 0; run < 5; run++) {
      const raw = execFileSync('ffmpeg', ['-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=6',
        '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=6',
        '-filter_complex', graph, '-map', '[aout]', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'], { maxBuffer: 1 << 26 });
      const samples = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
      assert.equal(samples.length, 8 * 48000, 'exactly the film length');
      const loud = (from: number, to: number) => {
        let m = 0;
        for (let i = Math.round(from * 48000); i < Math.round(to * 48000); i++) m = Math.max(m, Math.abs(samples[i]));
        return m;
      };
      assert.equal(loud(0, 2.49), 0, 'silent until the first clip');
      assert.ok(loud(2.51, 3.5) > 0.05, 'the first clip at 2.5 s');
      assert.equal(loud(4.01, 5.59), 0, 'silent between the clips');
      assert.ok(loud(5.9, 6.5) > 0.05, 'the second clip at 5.6 s');
    }
  } finally {
    removeDir(dir);
  }
});
