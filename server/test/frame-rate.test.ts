/**
 * Frame rates as exact rationals: the frame math, cumulative rounding over long timelines at
 * 23.976 and 29.97, and what each export writes at those rates. Pure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FRAME_RATES, FRAME_SIZES, asRate, frameDuration, frameSeconds, frameTime, framesAt, framesToTC, isNtsc, isSupportedRate,
  isSupportedSize, projectFormat, rateArg, rateFromFps, rateLabel, reduceRate, timebase, wholeFrames, type FrameRate,
} from '../src/lib/frame-rate.js';
import { segmentFrames } from '../src/lib/render-filters.js';
import {
  TIMELINE_DEFAULTS, buildCsv, buildDavinciXml, buildEdl, buildFcpXml, buildJson, fcpFormatName, layoutTimeline, planPicture,
  type MediaInfo, type ShotInput, type TimelineModel,
} from '../src/lib/timeline-export.js';

// `services/exporters` loads the server's config, which wants token secrets. Test values, set
// before it loads, so this file needs no `.env` (`npm run test:bare`).
Object.assign(process.env, {
  DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://test:test@127.0.0.1:1/none',
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
});
const { timelineFormat } = await import('../src/services/exporters.js');

const FILM: FrameRate = { num: 24000, den: 1001 };
const NTSC: FrameRate = { num: 30000, den: 1001 };

test('the supported rates and sizes', () => {
  assert.deepEqual(FRAME_RATES.map((r) => `${r.label}=${r.num}/${r.den}`),
    ['23.976=24000/1001', '24=24/1', '25=25/1', '29.97=30000/1001', '30=30/1', '50=50/1', '60=60/1']);
  // The render sheet's four sizes are kept; vertical 1080×1920 is new.
  assert.deepEqual(FRAME_SIZES.map((s) => `${s.width}x${s.height}`), ['1280x720', '1920x1080', '2560x1440', '3840x2160', '1080x1920']);
  assert.ok(isSupportedRate(FILM) && !isSupportedRate({ num: 23976, den: 1000 }) && !isSupportedRate({ num: 48, den: 2 }));
  assert.ok(isSupportedSize({ width: 1080, height: 1920 }) && !isSupportedSize({ width: 1920, height: 1920 }));
});

test('a rate is a rational; older clients\' fps is read exactly', () => {
  assert.deepEqual(rateFromFps(24), { num: 24, den: 1 });
  assert.deepEqual(rateFromFps(12), { num: 12, den: 1 });
  assert.deepEqual(rateFromFps(23.976), FILM);
  assert.deepEqual(rateFromFps(23.98), FILM);
  assert.deepEqual(rateFromFps(29.97), NTSC);
  assert.deepEqual(rateFromFps(59.94), { num: 60000, den: 1001 });
  assert.equal(rateFromFps(0), null);
  assert.equal(rateFromFps(-24), null);
  assert.equal(rateFromFps(23.5), null);
  assert.equal(rateFromFps(24.5), null);
  assert.deepEqual(reduceRate(48000, 2002), FILM);
  assert.equal(reduceRate(24, 0), null);
  assert.equal(reduceRate(23.976, 1), null);
  assert.deepEqual(asRate(25), { num: 25, den: 1 });
  assert.throws(() => asRate(23.976), RangeError);
  assert.equal(rateLabel(FILM), '23.976');
  assert.equal(rateLabel({ num: 24, den: 1 }), '24');
  assert.equal(rateLabel({ num: 60000, den: 1001 }), '59.94');
  assert.equal(rateArg(FILM), '24000/1001');
  assert.equal(rateArg({ num: 25, den: 1 }), '25');
  assert.equal(timebase(FILM), 24);
  assert.equal(timebase(NTSC), 30);
  assert.ok(isNtsc(FILM) && isNtsc(NTSC) && !isNtsc({ num: 24, den: 1 }));
});

test('a project row without format columns is 24 fps 1920×1080; a request overrides field by field', () => {
  assert.deepEqual(projectFormat({}), { rate: { num: 24, den: 1 }, width: 1920, height: 1080 });
  assert.deepEqual(projectFormat({ fpsNum: null, fpsDen: null, frameWidth: 0, frameHeight: null }), { rate: { num: 24, den: 1 }, width: 1920, height: 1080 });
  assert.deepEqual(TIMELINE_DEFAULTS, projectFormat({}));
  const project = { fpsNum: 24000, fpsDen: 1001, frameWidth: 3840, frameHeight: 2160 };
  assert.deepEqual(timelineFormat(project), { rate: FILM, width: 3840, height: 2160 });
  assert.deepEqual(timelineFormat(project, { rate: { num: 25, den: 1 } }), { rate: { num: 25, den: 1 }, width: 3840, height: 2160 });
  assert.deepEqual(timelineFormat(project, { width: 1280, height: 720 }), { rate: FILM, width: 1280, height: 720 });
});

test('frames and seconds', () => {
  assert.equal(framesAt(1.001, FILM), 24);
  assert.equal(framesAt(1, FILM), 24);                // 23.976 → 24
  assert.equal(framesAt(3600, FILM), 86314);          // an hour is 86 313.69 frames, not 86 400
  assert.equal(framesAt(3600, NTSC), 107892);
  assert.equal(wholeFrames(0.5, { num: 24, den: 1 }), 12);
  assert.equal(wholeFrames(1.001, FILM), 24);
  assert.equal(wholeFrames(1, FILM), 23);
  assert.equal(frameSeconds(24000, FILM), 1001);      // exact: 24 000 frames are 1001 s
  assert.equal(frameSeconds(30000, NTSC), 1001);
  assert.equal(frameDuration(FILM), '1001/24000s');
  assert.equal(frameDuration({ num: 25, den: 1 }), '1/25s');
  assert.equal(frameTime(84, FILM), '84084/24000s');
  assert.equal(frameTime(84, { num: 24, den: 1 }), '84/24s');
  assert.equal(frameTime(0, FILM), '0s');
});

test('timecode is non-drop: it counts the timebase, also at NTSC rates', () => {
  assert.equal(framesToTC(0, FILM), '00:00:00:00');
  assert.equal(framesToTC(23, FILM), '00:00:00:23');
  assert.equal(framesToTC(24, FILM), '00:00:01:00');
  assert.equal(framesToTC(86400, FILM), '01:00:00:00');   // 86 400 frames: 1 h of timecode, 1 h 3.6 s on the clock
  assert.equal(framesToTC(1799, NTSC), '00:00:59:29');
  assert.equal(framesToTC(1800, NTSC), '00:01:00:00');    // no numbers dropped at the minute
  assert.equal(framesToTC(107892, NTSC), '00:59:56:12');  // an hour on the clock
  assert.equal(framesToTC(90000, 25), '01:00:00:00');
});

// MARK: - Cumulative rounding over long timelines

/** Shot lengths as a project has them: decimals of a second, nothing on the frame grid. */
function lengths(count: number, seed: number): number[] {
  let x = seed;
  const next = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  return Array.from({ length: count }, () => Math.round((0.2 + next() * 9.8) * 1000) / 1000);
}

for (const [name, rate] of [['23.976', FILM], ['29.97', NTSC]] as const) {
  test(`cumulative frame rounding at ${name}: three hours of shots, no drift`, () => {
    const durations = lengths(2200, 7);                    // ≈ 5 s each: a little over three hours
    const total = durations.reduce((s, d) => s + d, 0);
    assert.ok(total > 3 * 3600, `only ${total} s`);
    const placed = segmentFrames(durations, rate);
    let t = 0;
    let worst = 0;
    placed.forEach((p, i) => {
      // Every cut is on the frame nearest its exact time: never more than half a frame off.
      const exact = t * rate.num / rate.den;
      worst = Math.max(worst, Math.abs(p.startFrame - exact));
      // Segments follow each other without a gap or an overlap.
      if (i > 0) assert.equal(p.startFrame, placed[i - 1].startFrame + placed[i - 1].frames, `segment ${i}`);
      assert.ok(p.frames >= 1);
      t += durations[i];
    });
    assert.ok(worst <= 0.5 + 1e-6, `a cut is ${worst} frames from its time`);
    const end = placed[placed.length - 1].startFrame + placed[placed.length - 1].frames;
    assert.equal(end, Math.round(total * rate.num / rate.den));
    // The film is as long as its shots, to half a frame; the frame counts add up exactly.
    assert.ok(Math.abs(frameSeconds(end, rate) - total) <= frameSeconds(0.5, rate) + 1e-9);
    assert.equal(placed.reduce((n, p) => n + p.frames, 0), end);

    // What the wrong ways cost:
    // rounding each shot by itself drifts as soon as the lengths lean one way (2000 shots of
    // 2.55 s: each is rounded down, every time)…
    const even = Array(2000).fill(2.55);
    const evenPlaced = segmentFrames(even, rate);
    const evenEnd = evenPlaced[1999].startFrame + evenPlaced[1999].frames;
    assert.equal(evenEnd, Math.round(5100 * rate.num / rate.den));
    const each = even.reduce((n, d) => n + Math.round(d * rate.num / rate.den), 0);
    assert.ok(Math.abs(each - evenEnd) > 200, `per-shot rounding only drifted ${each - evenEnd} frames`);
    // …and counting with the rounded-up rate (24 or 30) is 3.6 s per hour: over 250 frames here.
    const nominal = segmentFrames(durations, timebase(rate));
    const nominalEnd = nominal[nominal.length - 1].startFrame + nominal[nominal.length - 1].frames;
    assert.ok(nominalEnd - end > 250, `${nominalEnd - end}`);
    // …and "23.98" for 23.976 is a frame off every four minutes.
    if (rate === FILM) assert.ok(Math.abs(Math.round(total * 23.98) - end) > 40);
  });

  test(`cumulative frame rounding at ${name}: ten thousand short shots`, () => {
    const durations = lengths(10000, 99).map((d) => Math.round(d * 100) / 1000);   // 0.02–1 s
    const placed = segmentFrames(durations, rate);
    let t = 0;
    for (let i = 0; i < placed.length; i++) {
      assert.ok(Math.abs(placed[i].startFrame - t * rate.num / rate.den) <= 0.5 + 1e-6, `cut ${i}`);
      t += durations[i];
    }
  });
}

// MARK: - The exports at fractional rates

const scenes = [{ id: 'sc', name: 'Scen', sortOrder: 0 }];
const shots: ShotInput[] = [0.34, 2.55, 1.001, 4, 0.07, 3].map((duration, i) => ({
  id: `s${i}`, sceneId: 'sc', name: `Shot ${i}`, sortOrder: i, duration, createdAt: new Date(i),
  takes: i === 3 ? [] : [{ isSelected: true, version: 1, asset: i === 1
    ? { url: '/uploads/user/v.mp4', filename: 'v.mp4', mimeType: 'video/mp4' }
    : { url: `/uploads/user/p${i}.png`, filename: `p${i}.png`, mimeType: 'image/png', width: 1920, height: 1080 } }],
}));
const media = new Map<string, MediaInfo>([['/srv/uploads/user/v.mp4', { duration: 10, hasVideo: true, hasAudio: false, width: 1920, height: 1080, frameRate: { num: 24000, den: 1001 } }]]);
function model(rate: FrameRate, size = { width: 1920, height: 1080 }): TimelineModel {
  const picture = planPicture(scenes, shots, (url) => '/srv' + url);
  return {
    projectName: 'Bildfrekvens', format: { rate, ...size }, picture,
    audio: [{
      clip: { id: 'a1', url: '/uploads/audio/a.wav', originalName: 'a.wav', startTime: 0, endTime: 5, timelineOffset: 1.001 },
      track: { id: 't1', name: 'Dialog', position: 0, muted: false, volume: 1 }, lane: 1, offset: 1.001, linked: false,
      clipVolume: 1, trackVolume: 1, gain: 1, fadeIn: 0.5, fadeOut: 0, muted: false, sourcePath: '/srv/uploads/audio/a.wav',
    }],
    media, mediaSrc: (p) => 'file://' + p,
  };
}

test('FCPXML at 23.976 and 29.97: frameDuration is den/num, every time a whole number of frames', () => {
  for (const [rate, name, duration] of [[FILM, 'FFVideoFormat1080p2398', '1001/24000s'], [NTSC, 'FFVideoFormat1080p2997', '1001/30000s']] as const) {
    const m = model(rate);
    const xml = buildFcpXml(m);
    assert.ok(xml.includes(`<format id="r1" name="${name}" frameDuration="${duration}" width="1920" height="1080"/>`), xml.slice(0, 400));
    assert.ok(xml.includes('tcFormat="NDF"'));
    // Every offset/start/duration in the spine is k × 1001 / num.
    const spine = xml.slice(xml.indexOf('<spine>'));
    const times = [...spine.matchAll(/(?:offset|start|duration)="(\d+)\/(\d+)s"/g)];
    assert.ok(times.length > 12);
    for (const [, n, d] of times) {
      assert.equal(Number(d), rate.num);
      assert.equal(Number(n) % 1001, 0, `${n}/${d}s is not on the frame grid`);
    }
    // The cuts are the render's.
    const render = segmentFrames(m.picture.segments.map((s) => s.duration), rate);
    const offsets = [...spine.matchAll(/\n {12}<(?:asset-clip|clip|gap) (?:ref="\w+" )?offset="(?:(\d+)\/\d+s|0s)"/g)].map((x) => Number(x[1] ?? 0) / 1001);
    assert.deepEqual(offsets, render.map((r) => r.startFrame));
    // A video file at the timeline's own rate shares its format; its length is in its own frames.
    assert.ok(xml.includes(rate === FILM ? 'duration="240240/24000s" hasVideo="1" format="r1"' : 'duration="240240/24000s" hasVideo="1" format="r'), xml.slice(0, 900));
  }
});

test('FCPXML format names: Final Cut\'s where it has one, none otherwise', () => {
  const name = (num: number, den: number, width: number, height: number) => fcpFormatName({ rate: { num, den }, width, height });
  assert.equal(name(24, 1, 1920, 1080), 'FFVideoFormat1080p24');
  assert.equal(name(25, 1, 1280, 720), 'FFVideoFormat720p25');
  assert.equal(name(24000, 1001, 1280, 720), 'FFVideoFormat720p2398');
  assert.equal(name(30000, 1001, 3840, 2160), 'FFVideoFormat3840x2160p2997');
  assert.equal(name(60, 1, 3840, 2160), 'FFVideoFormat3840x2160p60');
  assert.equal(name(50, 1, 1920, 1080), 'FFVideoFormat1080p50');
  assert.equal(name(24, 1, 1080, 1920), undefined);
  assert.equal(name(24, 1, 2560, 1440), undefined);
  const vertical = buildFcpXml(model({ num: 25, den: 1 }, { width: 1080, height: 1920 }));
  assert.ok(vertical.includes('<format id="r1" frameDuration="1/25s" width="1080" height="1920"/>'));
});

test('xmeml at 23.976 and 29.97: timebase 24/30 with ntsc TRUE; whole rates say FALSE', () => {
  const film = buildDavinciXml(model(FILM));
  assert.ok(!film.includes('<ntsc>FALSE</ntsc>'));
  assert.ok(film.includes('<timebase>24</timebase>') && film.includes('<ntsc>TRUE</ntsc>'));
  assert.equal([...film.matchAll(/<timebase>(\d+)<\/timebase>/g)].every((m) => m[1] === '24'), true);
  assert.ok(film.includes('<displayformat>NDF</displayformat>'));
  const ntsc = buildDavinciXml(model(NTSC));
  assert.ok(ntsc.includes('<timebase>30</timebase>') && ntsc.includes('<ntsc>TRUE</ntsc>') && !ntsc.includes('<ntsc>FALSE</ntsc>'));
  const pal = buildDavinciXml(model({ num: 25, den: 1 }));
  assert.ok(pal.includes('<timebase>25</timebase>') && !pal.includes('<ntsc>TRUE</ntsc>'));
  // Frame numbers are frames of the exact rate: the same cuts as the render.
  const m = model(NTSC);
  const render = segmentFrames(m.picture.segments.map((s) => s.duration), NTSC);
  const starts = [...ntsc.split('<audio>')[0].matchAll(/<start>(\d+)<\/start>/g)].map((x) => Number(x[1]));
  assert.deepEqual(starts, render.filter((_, i) => m.picture.segments[i].kind !== 'black').map((r) => r.startFrame));
});

test('EDL: non-drop at every rate, and says so; an NTSC rate is named in a comment', () => {
  const tc = (s: string, tb: number) => { const [h, mi, se, f] = s.split(':').map(Number); return ((h * 60 + mi) * 60 + se) * tb + f; };
  for (const [rate, tb, note] of [
    [FILM, 24, '* FRAME RATE: 23.976 (24000/1001). NON-DROP TIMECODE COUNTING 24 FRAMES PER SECOND'],
    [NTSC, 30, '* FRAME RATE: 29.97 (30000/1001). NON-DROP TIMECODE COUNTING 30 FRAMES PER SECOND'],
  ] as const) {
    const m = model(rate);
    const lines = buildEdl(m).split('\n');
    assert.deepEqual(lines.slice(0, 4), ['TITLE: Bildfrekvens', 'FCM: NON-DROP FRAME', note, '']);
    assert.ok(!lines.some((l) => /^FCM: DROP FRAME/.test(l) || /\d\d;\d\d/.test(l)), 'no drop-frame timecode');
    const render = segmentFrames(m.picture.segments.map((s) => s.duration), rate);
    const events = lines.filter((l) => /^\d{3} /.test(l)).map((l) => l.trim().split(/\s+/).slice(-2).map((s) => tc(s, tb)));
    assert.deepEqual(events.map(([a, b]) => [a, b - a]), render.map((r) => [r.startFrame, r.frames]));
  }
  // A whole rate has the header it always had.
  assert.deepEqual(buildEdl(model({ num: 24, den: 1 })).split('\n').slice(0, 3), ['TITLE: Bildfrekvens', 'FCM: NON-DROP FRAME', '']);
});

test('CSV and JSON: seconds of the real rate; JSON names the exact rate', () => {
  const m = model(FILM);
  const layout = layoutTimeline(m);
  const rows = buildCsv(m).split('\n').slice(1, 7).map((l) => JSON.parse(`[${l}]`));
  // 0.34 s is 8 frames at 23.976: 8 × 1001/24000 s, not 8/24 s.
  assert.equal(rows[0][8], '0.333667');
  assert.equal(rows[1][9], '0.333667');
  assert.equal(Number(rows[5][9]), Math.round(frameSeconds(layout.segmentFrames[5].startFrame, FILM) * 1e6) / 1e6);
  const json = JSON.parse(buildJson(m, '2026-11-15T00:00:00.000Z'));
  assert.equal(json.fps, 23.976);
  assert.deepEqual(json.frameRate, { num: 24000, den: 1001 });
  assert.equal(json.shots[1].start, 8 * 1001 / 24000);
  const whole = JSON.parse(buildJson(model({ num: 24, den: 1 }), '2026-11-15T00:00:00.000Z'));
  assert.equal(whole.fps, 24);
  assert.deepEqual(whole.frameRate, { num: 24, den: 1 });
});

test('audio at 23.976: offsets, lengths and fades are whole frames of the exact rate', () => {
  const layout = layoutTimeline(model(FILM));
  assert.deepEqual(layout.audio.map((a) => [a.startFrame, a.frames, a.fadeInFrames]), [[24, 120, 12]]);
  assert.deepEqual(layout.rate, FILM);
});
