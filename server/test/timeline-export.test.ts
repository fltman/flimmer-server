/**
 * The editorial exports (FCPXML, FCP7 XML, EDL, CSV) and the plan they share with the render.
 * Pure: no database. The fixture is the sample project "Morgon i hamnen".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mixClips, segmentFrames } from '../src/lib/render-filters.js';
import {
  EXPORT_VERSION, TIMELINE_DEFAULTS, buildCsv, buildDavinciXml, buildEdl, buildFcpXml, buildJson, contentDisposition, exportFileName,
  frameTime, gainToDb, layoutTimeline, planAudio, planPicture, shotSeconds,
  type AudioClipInput, type MediaInfo, type ShotInput, type TakeInput, type TimelineModel, type TrackInput,
} from '../src/lib/timeline-export.js';
import { asRate, type FrameRate } from '../src/lib/frame-rate.js';
import { storedDuration } from '../src/lib/media-duration.js';
import { crc32, planZip, writeZip, zipSize } from '../src/lib/zip.js';
import { listDir, tempDir } from './helpers/tmp.js';

/** unzip prints and writes non-ASCII names by the locale; the tests must not depend on the shell's. */
const UNZIP_ENV = { ...process.env, LC_ALL: 'en_US.UTF-8' };

// MARK: - Fixture

const resolve = (url: string) => (url.startsWith('/uploads/') ? '/srv' + url : null);
const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
const still = (name: string): TakeInput['asset'] => ({ url: `/uploads/user/${name}.png`, filename: `${name}.png`, mimeType: 'image/png', width: 1280, height: 720 });
const video = (name: string): TakeInput['asset'] => ({ url: `/uploads/user/${name}.mp4`, filename: `${name}.mp4`, mimeType: 'video/mp4' });
const take = (asset: TakeInput['asset'], isSelected = true, version = 1): TakeInput => ({ isSelected, version, asset });
const shot = (id: string, sceneId: string, sortOrder: number, duration: number | null, rest: Partial<ShotInput> = {}): ShotInput =>
  ({ id, sceneId, name: id, sortOrder, duration, createdAt: at(sortOrder), status: 'draft', ...rest });

const scenes = [
  { id: 'sc1', name: 'Kajen vaknar', sortOrder: 0 },
  { id: 'sc2', name: 'Fiskebåten', sortOrder: 1 },
  { id: 'sc3', name: 'Kaffet på bryggan', sortOrder: 2 },
];
// Deliberately not in timeline order: sortOrder restarts in every scene.
const shots: ShotInput[] = [
  shot('Solen', 'sc3', 1, 5, { clips: [
    { id: 'c-vagor', name: 'Vågor', duration: 3, sortOrder: 1, clipStartOffset: 0, takes: [take(video('vagor'))] },
    { id: 'c-solen', name: 'Solen', duration: 2, sortOrder: 0, clipStartOffset: 0, takes: [take(still('solen'))] },
  ] }),
  shot('Tomma lådor', 'sc2', 1, 2, { description: 'Rad ett\nrad två' }),
  shot('Måsen', 'sc1', 1, 2.5, { description: 'Måsen & "havet" <vid>', clips: [
    { id: 'c-masen', name: null, duration: 2.5, sortOrder: 0, clipStartOffset: 1, takes: [take(video('masen'))] },
  ] }),
  shot('Termosen', 'sc3', 0, 3.5, { takes: [take(still('termos2'), false, 2), take(still('termos1'), true, 1)] }),
  shot('Båten', 'sc2', 0, null, { takes: [take(still('baten'))] }),
  shot('Dimma', 'sc1', 0, 4, { takes: [take(still('dimma'))] }),
];
const tracks: TrackInput[] = [
  { id: 't-dialog', name: 'Dialog', position: 0, muted: false, volume: 0.8 },
  { id: 't-atmos', name: 'Atmosfär', position: 1, muted: true, volume: 1 },
  { id: 't-musik', name: 'Musik', position: 2, muted: false, volume: 1 },
];
const audio = (id: string, trackId: string, duration: number, rest: Partial<AudioClipInput>): AudioClipInput => ({
  id, trackId, url: `/uploads/audio/${id}.wav`, filename: `${id}.wav`, originalName: `${id}.wav`, duration,
  startTime: 0, endTime: duration, timelineOffset: 0, volume: 1, clipRelativeOffset: 0, fadeIn: 0, fadeOut: 0, ...rest,
});
const clips: AudioClipInput[] = [
  audio('signal', 't-musik', 2, { timelineOffset: 17 }),
  audio('musik', 't-musik', 12, { timelineOffset: 8, startTime: 1.5, endTime: 9, fadeIn: 1, fadeOut: 2 }),
  audio('atmos', 't-atmos', 10, { timelineOffset: 1 }),
  // Stored the old way: 3.7 in the database, 3.659 s in the file.
  audio('fiskaren', 't-dialog', 3.7, { linkedShotId: 'Termosen', clipRelativeOffset: 0.25, timelineOffset: 99, sourceTrackId: 'older-take' }),
  audio('berattare', 't-dialog', 6.25, { linkedShotId: 'Måsen', clipRelativeOffset: 0.5, volume: 0.6 }),
];
const wav = (duration: number): MediaInfo => ({ duration, hasVideo: false, hasAudio: true, audioChannels: 1, audioRate: 48000 });
const media = new Map<string, MediaInfo>([
  ['/srv/uploads/user/masen.mp4', { duration: 4, hasVideo: true, hasAudio: false, width: 1280, height: 720, frameRate: { num: 24, den: 1 } }],
  ['/srv/uploads/user/vagor.mp4', { duration: 3, hasVideo: true, hasAudio: true, audioChannels: 2, audioRate: 44100, width: 640, height: 360, frameRate: { num: 30000, den: 1001 } }],
  ...['dimma', 'baten', 'termos1', 'solen'].map((n): [string, MediaInfo] => [`/srv/uploads/user/${n}.png`, { duration: 0, hasVideo: true, hasAudio: false, width: 1280, height: 720 }]),
  ['/srv/uploads/audio/berattare.wav', wav(6.25)], ['/srv/uploads/audio/fiskaren.wav', wav(3.659)],
  ['/srv/uploads/audio/atmos.wav', wav(10)], ['/srv/uploads/audio/musik.wav', wav(12)], ['/srv/uploads/audio/signal.wav', wav(2)],
]);

function model(over: Partial<{ shots: ShotInput[]; clips: AudioClipInput[]; tracks: TrackInput[]; fps: number | FrameRate; name: string; media: Map<string, MediaInfo> }> = {}): TimelineModel {
  const picture = planPicture(scenes, over.shots ?? shots, resolve);
  return {
    projectName: over.name ?? 'Morgon i hamnen',
    format: { ...TIMELINE_DEFAULTS, rate: asRate(over.fps ?? 24) },
    picture,
    audio: planAudio({ clips: over.clips ?? clips, tracks: over.tracks ?? tracks, shotStarts: picture.shotStarts, sceneIds: new Set(scenes.map((s) => s.id)), resolvePath: resolve }),
    media: over.media ?? media,
    mediaSrc: (p) => 'file://' + p,
  };
}

/** Every start tag of the document as { tag, attrs }, in order (enough for these files). */
function tags(xml: string): Array<{ tag: string; attrs: Record<string, string> }> {
  return [...xml.matchAll(/<([A-Za-z][\w-]*)((?:\s+[\w-]+="[^"]*")*)\s*\/?>/g)].map((m) => ({
    tag: m[1],
    attrs: Object.fromEntries([...m[2].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])),
  }));
}
/** A frame time back to frames at `fps`. */
function frames(time: string, fps = 24): number {
  if (time === '0s') return 0;
  const m = /^(\d+)\/(\d+)s$/.exec(time);
  assert.ok(m, `not a rational time: ${time}`);
  assert.equal(Number(m[2]), fps, `${time} is not in the 1/${fps} timebase`);
  return Number(m[1]);
}
/** The element's own `<metadata>` (not a child's); `marker` is unique text in its start tag, after the spine starts. */
function metadataOf(xml: string, marker: string): Record<string, string> {
  const at = xml.indexOf(marker, xml.indexOf('<spine>'));
  assert.ok(at >= 0, `no element with ${marker}`);
  const lineStart = xml.lastIndexOf('\n', at) + 1;
  const indent = /^ */.exec(xml.slice(lineStart))![0];
  const tag = /^ *<([\w-]+)/.exec(xml.slice(lineStart))![1];
  const body = xml.slice(lineStart, xml.indexOf(`\n${indent}</${tag}>`, lineStart));
  const block = new RegExp(`\\n${indent}  <metadata>([\\s\\S]*?)\\n${indent}  </metadata>`).exec(body);
  assert.ok(block, `no metadata in the element with ${marker}`);
  return Object.fromEntries([...block[1].matchAll(/key="com\.brattoo\.flimmer\.([\w]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}

// MARK: - Order and timing

test('shots go scene by scene in the render\'s order, with "3 s unless greater than 0"', () => {
  const plan = planPicture(scenes, shots, resolve);
  assert.deepEqual(plan.segments.map((s) => `${s.shot.name}${s.clip ? '/' + s.clip.id : ''}`),
    ['Dimma', 'Måsen/c-masen', 'Båten', 'Tomma lådor', 'Termosen', 'Solen/c-solen', 'Solen/c-vagor']);
  assert.deepEqual(plan.segments.map((s) => s.duration), [4, 2.5, 3, 2, 3.5, 2, 3]);
  assert.deepEqual(plan.segments.map((s) => s.kind), ['image', 'video', 'image', 'black', 'image', 'image', 'video']);
  assert.deepEqual([...plan.shotStarts], [['Dimma', 0], ['Måsen', 4], ['Båten', 6.5], ['Tomma lådor', 9.5], ['Termosen', 11.5], ['Solen', 15]]);
  assert.equal(plan.duration, 20);
  assert.deepEqual(plan.skipped, ['Tomma lådor']);
  assert.equal(shotSeconds(null), 3);
  assert.equal(shotSeconds(0), 3);
  assert.equal(shotSeconds(-2), 3);
  assert.equal(shotSeconds(0.5), 0.5);
});

test('the selected take wins; without one, the newest', () => {
  const plan = planPicture(scenes, shots, resolve);
  assert.equal(plan.segments[4].asset?.filename, 'termos1.png');
  const none = planPicture(scenes, [shot('X', 'sc1', 0, 1, { takes: [take(still('v3'), false, 3), take(still('v2'), false, 2)] })], resolve);
  assert.equal(none.segments[0].asset?.filename, 'v3.png');
});

test('the source in-point of a video clip is kept; a still has none', () => {
  const plan = planPicture(scenes, shots, resolve);
  assert.equal(plan.segments[1].sourceStart, 1);
  assert.equal(plan.segments[5].sourceStart, 0);
});

test('every export puts its clips where the render cuts (same offsets and lengths)', () => {
  // Lengths that are not whole frames: only cumulative rounding stays on the render's grid.
  const odd = [0.34, 0.34, 0.34, 1.01, 2.5, 0.07].map((d, i) => shot(`s${i}`, 'sc1', i, d, { takes: [take(still(`p${i}`))] }));
  for (const [list, fps] of [[shots, 24], [odd, 24], [odd, 25], [shots, 30]] as const) {
    const m = model({ shots: list, fps, clips: [] });
    // What the render concatenates: its content list, on its frame grid.
    const render = segmentFrames(m.picture.segments.map((s) => s.duration), fps);
    const fcp = tags(buildFcpXml(m));
    const spineStart = fcp.findIndex((t) => t.tag === 'spine');
    const spine = fcp.slice(spineStart + 1).filter((t) => ['asset-clip', 'clip', 'gap'].includes(t.tag) && !('lane' in t.attrs));
    assert.deepEqual(spine.map((t) => [frames(t.attrs.offset, fps), frames(t.attrs.duration, fps)]), render.map((r) => [r.startFrame, r.frames]), `fcpxml ${fps}`);

    const xmeml = buildDavinciXml(m);
    const items = [...xmeml.matchAll(/<start>(\d+)<\/start>\s*<end>(\d+)<\/end>/g)].map((x) => [Number(x[1]), Number(x[2]) - Number(x[1])]);
    assert.deepEqual(items, render.filter((_, i) => m.picture.segments[i].kind !== 'black').map((r) => [r.startFrame, r.frames]), `xmeml ${fps}`);

    const tc = (s: string) => { const [h, mi, se, f] = s.split(':').map(Number); return ((h * 60 + mi) * 60 + se) * fps + f; };
    const events = buildEdl(m).split('\n').filter((l) => /^\d{3} /.test(l)).map((l) => l.trim().split(/\s+/).slice(-2).map(tc));
    assert.deepEqual(events.map(([a, b]) => [a, b - a]), render.map((r) => [r.startFrame, r.frames]), `edl ${fps}`);
  }
});

// MARK: - FCPXML

test('FCPXML: resources, spine elements, gaps, multi-clip shots and in-points', () => {
  const xml = buildFcpXml(model());
  const all = tags(xml);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1\.11">/);
  assert.deepEqual(all.find((t) => t.tag === 'format')!.attrs, { id: 'r1', name: 'FFVideoFormat1080p24', frameDuration: '1/24s', width: '1920', height: '1080' });

  const assets = all.filter((t) => t.tag === 'asset');
  assert.deepEqual(assets.map((a) => a.attrs.name), ['dimma.png', 'masen.mp4', 'baten.png', 'termos1.png', 'solen.png', 'vagor.mp4',
    'berattare.wav', 'fiskaren.wav', 'atmos.wav', 'musik.wav', 'signal.wav']);
  assert.equal(new Set(assets.map((a) => a.attrs.id)).size, assets.length);
  for (const a of assets) assert.equal(a.attrs.start, '0s');
  // One media-rep per asset, with the file URL.
  assert.equal(all.filter((t) => t.tag === 'media-rep').length, assets.length);
  assert.ok(xml.includes('<media-rep kind="original-media" src="file:///srv/uploads/user/masen.mp4"/>'));
  // The media's real length, not the shot's.
  const byName = (n: string) => assets.find((a) => a.attrs.name === n)!.attrs;
  assert.equal(byName('masen.mp4').duration, '96/24s');
  assert.equal(byName('masen.mp4').hasVideo, '1');
  assert.equal(byName('masen.mp4').hasAudio, undefined);
  assert.equal(byName('vagor.mp4').duration, '90090/30000s');
  assert.deepEqual([byName('vagor.mp4').hasAudio, byName('vagor.mp4').audioSources, byName('vagor.mp4').audioChannels, byName('vagor.mp4').audioRate], ['1', '1', '2', '44100']);
  assert.equal(byName('fiskaren.wav').duration, '175632/48000s');
  assert.equal(byName('fiskaren.wav').hasVideo, undefined);
  assert.equal(byName('dimma.png').duration, '0s');
  // Formats: the timeline's, the stills', each video's own.
  const formats = all.filter((t) => t.tag === 'format').map((t) => t.attrs);
  assert.deepEqual(formats.slice(1), [
    { id: 'r2', name: 'FFVideoFormatRateUndefined', width: '1280', height: '720' },
    { id: 'r3', frameDuration: '1/24s', width: '1280', height: '720' },
    { id: 'r4', frameDuration: '1001/30000s', width: '640', height: '360' },
  ]);

  const spine = all.slice(all.findIndex((t) => t.tag === 'spine') + 1).filter((t) => ['asset-clip', 'clip', 'gap'].includes(t.tag) && !('lane' in t.attrs));
  assert.deepEqual(spine.map((t) => [t.tag, t.attrs.name, t.attrs.offset, t.attrs.start, t.attrs.duration]), [
    ['clip', 'Dimma', '0s', '0s', '96/24s'],
    ['asset-clip', 'Måsen', '96/24s', '24/24s', '60/24s'], // in-point 1 s
    ['clip', 'Båten', '156/24s', '0s', '72/24s'],          // no length: 3 s
    ['gap', 'Tomma lådor', '228/24s', '0s', '48/24s'],     // no take
    ['clip', 'Termosen', '276/24s', '0s', '84/24s'],
    ['clip', 'Solen', '360/24s', '0s', '48/24s'],          // clip 1 of the shot
    ['asset-clip', 'Solen', '408/24s', '0s', '72/24s'],    // clip 2
  ]);
  // A still is a <video> inside its <clip>.
  const videos = all.filter((t) => t.tag === 'video');
  assert.equal(videos.length, 4);
  assert.deepEqual(videos[0].attrs, { ref: byName('dimma.png').id, offset: '0s', start: '0s', duration: '96/24s' });
  assert.equal(all.find((t) => t.tag === 'sequence')!.attrs.duration, '480/24s');
  assert.ok(xml.includes('<note>Måsen &amp; &quot;havet&quot; &lt;vid&gt;</note>'));
});

test('FCPXML: picture metadata and the export version', () => {
  const xml = buildFcpXml(model());
  assert.deepEqual(metadataOf(xml, '<asset-clip ref="a2"'), { shotId: 'Måsen', sceneId: 'sc1', sceneName: 'Kajen vaknar', shotClipId: 'c-masen', shotClipIndex: '0', videoAudio: '0' });
  // A video with sound of its own: heard in the film at full level, and said so. No `srcEnable`,
  // which would silence it in an editor.
  const vagor = xml.split('\n').find((l) => l.includes('<asset-clip') && !l.includes('lane=') && l.includes('name="Solen"'))!;
  assert.ok(vagor && !vagor.includes('srcEnable'), vagor);
  const vm = metadataOf(xml, vagor.trim().slice(0, vagor.trim().indexOf(' offset=')));
  assert.deepEqual([vm.videoAudio, vm.videoAudioVolume], ['1', '1']);
  assert.deepEqual(metadataOf(xml, '<gap offset="228/24s"'), { shotId: 'Tomma lådor', sceneId: 'sc2', sceneName: 'Fiskebåten' });
  assert.deepEqual(metadataOf(xml, '<clip offset="0s" name="Dimma"'), { shotId: 'Dimma', sceneId: 'sc1', sceneName: 'Kajen vaknar' });
  // On the sequence, after the spine (the DTD's place for it).
  // exportVersion 2: the project's id and, for an export of one story, the story's.
  assert.match(xml, /<\/spine>\n\s*<metadata>\n\s*<md key="com\.brattoo\.flimmer\.exportVersion" value="2"\/>\n\s*<\/metadata>\n\s*<\/sequence>/);
  const ids = buildFcpXml({ ...model(), projectId: 'p-1', storyId: 's-1' });
  assert.match(ids, /<\/spine>\n\s*<metadata>\n\s*<md key="com\.brattoo\.flimmer\.projectId" value="p-1"\/>\n\s*<md key="com\.brattoo\.flimmer\.storyId" value="s-1"\/>\n\s*<md key="com\.brattoo\.flimmer\.exportVersion" value="2"\/>\n\s*<\/metadata>\n\s*<\/sequence>/);
});

test('FCPXML: audio lanes, roles, offsets, trim, fades, dB, mute and metadata', () => {
  const xml = buildFcpXml(model());
  const lanes = tags(xml).filter((t) => t.tag === 'asset-clip' && 'lane' in t.attrs);
  const get = (name: string) => lanes.find((t) => t.attrs.name === name)!.attrs;
  const parentOf = (name: string) => {
    const before = xml.slice(0, xml.indexOf(`name="${name}"`, xml.indexOf('<spine>')));
    const opens = [...before.matchAll(/\n {12}<(asset-clip|clip|gap) [^>]*name="([^"]*)"/g)];
    return opens[opens.length - 1][2];
  };
  assert.equal(lanes.length, 5);

  // Linked, offset 0.5 into a shot that starts at 4 s and whose clip starts 1 s into its source:
  // 24 (the parent's start) + 12 frames.
  assert.deepEqual([get('berattare.wav').lane, get('berattare.wav').audioRole, get('berattare.wav').offset, get('berattare.wav').start, get('berattare.wav').duration],
    ['-1', 'Dialog', '36/24s', '0s', '150/24s']);
  assert.equal(parentOf('berattare.wav'), 'Måsen');
  // Linked to a still (local time starts at 0), 0.25 s in. The file is 3.659 s although the
  // database says 3.7: the clip never runs past the file.
  assert.deepEqual([get('fiskaren.wav').lane, get('fiskaren.wav').offset, get('fiskaren.wav').duration], ['-1', '6/24s', '87/24s']);
  assert.equal(parentOf('fiskaren.wav'), 'Termosen');
  // Free at 1 s, in the muted track.
  assert.deepEqual([get('atmos.wav').lane, get('atmos.wav').audioRole, get('atmos.wav').offset, get('atmos.wav').enabled], ['-2', 'Atmosfär', '24/24s', '0']);
  assert.equal(parentOf('atmos.wav'), 'Dimma');
  assert.equal(get('berattare.wav').enabled, undefined);
  // Free at 8 s: inside "Båten" (6.5–9.5 s), 1.5 s after its start. Trimmed 1.5–9 s.
  assert.deepEqual([get('musik.wav').lane, get('musik.wav').audioRole, get('musik.wav').offset, get('musik.wav').start, get('musik.wav').duration],
    ['-3', 'Musik', '36/24s', '36/24s', '180/24s']);
  assert.equal(parentOf('musik.wav'), 'Båten');
  // Free at 17 s: at the first frame of the shot's second clip.
  assert.deepEqual([get('signal.wav').offset, get('signal.wav').duration], ['0s', '48/24s']);

  // Volume: clip × track in dB; fades inside <param name="amount">.
  const volume = (name: string) => /<adjust-volume amount="([^"]+)"(\/>|>[\s\S]*?<\/adjust-volume>)/.exec(xml.slice(xml.indexOf(`name="${name}"`, xml.indexOf('<spine>'))))!;
  assert.equal(volume('berattare.wav')[1], '-6.38dB'); // 0.6 × 0.8
  assert.equal(volume('fiskaren.wav')[1], '-1.94dB');  // 1 × 0.8
  assert.equal(volume('signal.wav')[1], '0dB');
  assert.equal(volume('signal.wav')[2], '/>');
  assert.match(volume('musik.wav')[2], /^>\s*<param name="amount">\s*<fadeIn type="linear" duration="24\/24s"\/>\s*<fadeOut type="linear" duration="48\/24s"\/>\s*<\/param>\s*<\/adjust-volume>$/);

  assert.deepEqual(metadataOf(xml, 'name="berattare.wav"'), {
    clipId: 'berattare', trackId: 't-dialog', trackName: 'Dialog', trackPosition: '0', trackVolume: '0.8', clipVolume: '0.6', trackMuted: '0', clipMuted: '0',
    linkedShotId: 'Måsen', clipRelativeOffset: '0.5', timelineOffset: '4.5', startTime: '0', endTime: '6.25', fadeIn: '0', fadeOut: '0',
  });
  const fiskaren = metadataOf(xml, 'name="fiskaren.wav"');
  assert.equal(fiskaren.sourceTrackId, 'older-take');
  assert.equal(fiskaren.timelineOffset, '11.75'); // follows its shot; the stored 99 is ignored
  const musik = metadataOf(xml, 'name="musik.wav"');
  assert.deepEqual([musik.linkedShotId, musik.clipRelativeOffset, musik.sourceTrackId], [undefined, undefined, undefined]); // free
  assert.deepEqual([musik.trackPosition, musik.startTime, musik.endTime, musik.fadeIn, musik.fadeOut, musik.timelineOffset], ['2', '1.5', '9', '1', '2', '8']);
  assert.equal(metadataOf(xml, 'name="atmos.wav"').trackMuted, '1');
});

test('the audio is what the render mixes (place, trim, gain, fitted fades)', () => {
  const m = model();
  const mixed = mixClips({ clips, tracks, shotStarts: m.picture.shotStarts, resolvePath: resolve });
  // The render leaves the muted track out; the export keeps it, disabled.
  assert.deepEqual(mixed.map((c) => c.id).sort(), m.audio.filter((a) => !a.muted).map((a) => a.clip.id).sort());
  for (const r of mixed) {
    const a = m.audio.find((x) => x.clip.id === r.id)!;
    assert.deepEqual([a.offset, a.clip.startTime, a.clip.endTime, a.gain], [r.timelineOffset, r.startTime, r.endTime, r.volume], r.id);
  }
  assert.equal(m.audio.find((a) => a.clip.id === 'atmos')!.muted, true);
});

test('fades longer than the clip are written with the lengths the render uses', () => {
  const short = [audio('kort', 't-musik', 2, { fadeIn: 3, fadeOut: 1 })];
  const xml = buildFcpXml(model({ clips: short }));
  assert.match(xml, /<fadeIn type="linear" duration="36\/24s"\/>\s*<fadeOut type="linear" duration="12\/24s"\/>/); // 1.5 s + 0.5 s
  assert.equal(metadataOf(xml, 'name="kort.wav"').fadeIn, '3');
});

test('dB values', () => {
  assert.equal(gainToDb(1), '0dB');
  assert.equal(gainToDb(0.5), '-6.02dB');
  assert.equal(gainToDb(0.48), '-6.38dB');
  assert.equal(gainToDb(0.6), '-4.44dB');
  assert.equal(gainToDb(0), '-96dB');
  assert.equal(gainToDb(0.000001), '-96dB');
  assert.equal(frameTime(0, 24), '0s');
  assert.equal(frameTime(84, 24), '84/24s');
});

test('audio after the last picture hangs on a trailing gap; a clip of another story is left out', () => {
  const late = [audio('sent', 't-musik', 2, { timelineOffset: 25 }), audio('annan', 't-musik', 2, { sceneId: 'other-story-scene' }),
    audio('lankad-bort', 't-musik', 2, { linkedShotId: 'not-on-this-timeline' })];
  const m = model({ clips: late });
  assert.deepEqual(m.audio.map((a) => a.clip.id), ['sent']);
  const xml = buildFcpXml(m);
  const all = tags(xml);
  const gap = all.filter((t) => t.tag === 'gap').pop()!;
  assert.deepEqual(gap.attrs, { offset: '480/24s', name: 'Audio', start: '0s', duration: '168/24s' });
  const clip = all.find((t) => t.tag === 'asset-clip' && t.attrs.name === 'sent.wav')!;
  assert.equal(clip.attrs.offset, '120/24s'); // 25 s − 20 s
  assert.equal(all.find((t) => t.tag === 'sequence')!.attrs.duration, '648/24s');
});

test('a video shorter than its place is followed by a gap (the render holds the last frame)', () => {
  const shortMedia = new Map(media).set('/srv/uploads/user/masen.mp4', { ...media.get('/srv/uploads/user/masen.mp4')!, duration: 2 });
  const xml = buildFcpXml(model({ media: shortMedia, clips: [] }));
  const spine = tags(xml).filter((t) => t.attrs.name === 'Måsen');
  // In-point 1 s into a 2 s file: 24 frames of picture, then 36 frames of gap. Later shots stay put.
  assert.deepEqual(spine.map((t) => [t.tag, t.attrs.offset, t.attrs.duration]), [['asset-clip', '96/24s', '24/24s'], ['gap', '120/24s', '36/24s']]);
  assert.ok(xml.includes('<clip offset="156/24s" name="Båten"'));
});

const DTD = [
  process.env.FCPXML_DTD ?? '',
  '/Applications/Final Cut Pro.app/Contents/Frameworks/Interchange.framework/Versions/A/Resources/FCPXMLv1_11.dtd',
  '/Applications/iMovie.app/Contents/Frameworks/Interchange.framework/Versions/A/Resources/FCPXMLv1_11.dtd',
].find((p) => p && existsSync(p));

test('FCPXML validates against Apple\'s FCPXML 1.11 DTD', { skip: DTD ? false : 'no FCPXMLv1_11.dtd on this machine (set FCPXML_DTD)' }, () => {
  const dir = tempDir('fcpxml');
  const late = [...clips, audio('sent', 't-musik', 2, { timelineOffset: 25 }), audio('kort', 't-atmos', 2, { fadeIn: 3, fadeOut: 1 })];
  const variants: Record<string, TimelineModel> = {
    sample: model(), tail: model({ clips: late }), empty: model({ shots: [], clips: [] }), 'audio-only': model({ shots: [], clips: late.filter((c) => !c.linkedShotId) }),
    odd: model({ fps: 25, name: 'Sjön & "bryggan" <1>' }),
    // The project's frame rate as an exact rational: 23.976 and 29.97, with sound and a tail.
    '23.976': model({ fps: { num: 24000, den: 1001 }, clips: late }),
    '29.97': model({ fps: { num: 30000, den: 1001 } }),
    '25-tail': model({ fps: 25, clips: late }),
    '50-4k': { ...model({ fps: 50 }), format: { rate: { num: 50, den: 1 }, width: 3840, height: 2160 } },
    'vertical-23.976': { ...model({ fps: { num: 24000, den: 1001 } }), format: { rate: { num: 24000, den: 1001 }, width: 1080, height: 1920 } },
  };
  assert.ok(buildFcpXml(variants['23.976']).includes('frameDuration="1001/24000s"'));
  assert.ok(buildFcpXml(variants['25-tail']).includes('frameDuration="1/25s"'));
  for (const [name, m] of Object.entries(variants)) {
    const file = join(dir, `${name}.fcpxml`);
    writeFileSync(file, buildFcpXml(m));
    try {
      execFileSync('xmllint', ['--noout', '--dtdvalid', DTD!, file], { stdio: 'pipe' });
    } catch (err) {
      assert.fail(`${name} is not valid FCPXML 1.11:\n${(err as { stderr?: Buffer }).stderr?.toString()}`);
    }
  }
});

// MARK: - FCP7 XML

test('xmeml: every file is defined once with its pathurl, in order, with in-points', () => {
  const xml = buildDavinciXml(model());
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE xmeml>\n<xmeml version="5">/);
  const defined = [...xml.matchAll(/<file id="([^"]+)">\s*<name>([^<]*)<\/name>\s*<pathurl>([^<]*)<\/pathurl>/g)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(defined.map((d) => d[1]), ['dimma.png', 'masen.mp4', 'baten.png', 'termos1.png', 'solen.png', 'vagor.mp4', 'berattare.wav', 'fiskaren.wav', 'atmos.wav', 'musik.wav', 'signal.wav']);
  assert.equal(defined[1][2], 'file:///srv/uploads/user/masen.mp4');
  // No reference to a file that is not defined.
  const ids = new Set(defined.map((d) => d[0]));
  for (const ref of xml.matchAll(/<file id="([^"]+)"\/>/g)) assert.ok(ids.has(ref[1]), `dangling ${ref[1]}`);
  assert.equal([...xml.matchAll(/<file id=/g)].length, 11);

  const video = xml.slice(xml.indexOf('<video>'), xml.indexOf('</video>\n      <audio>'));
  const items = [...video.matchAll(/<clipitem id="[^"]+">\s*<name>([^<]*)<\/name>[\s\S]*?<start>(\d+)<\/start>\s*<end>(\d+)<\/end>\s*<in>(\d+)<\/in>\s*<out>(\d+)<\/out>/g)]
    .map((m) => [m[1], ...m.slice(2).map(Number)]);
  assert.deepEqual(items, [
    ['Dimma', 0, 96, 0, 96], ['Måsen', 96, 156, 24, 84], ['Båten', 156, 228, 0, 72],
    ['Termosen', 276, 360, 0, 84], ['Solen', 360, 408, 0, 48], ['Solen', 408, 480, 0, 72], // the shot without a take is a hole
  ]);
});

test('xmeml: a file used twice is defined once and referenced after', () => {
  const twice = [shot('A', 'sc1', 0, 1, { takes: [take(video('masen'))] }), shot('B', 'sc1', 1, 1, { takes: [take(video('masen'))] })];
  const xml = buildDavinciXml(model({ shots: twice, clips: [] }));
  assert.equal([...xml.matchAll(/<pathurl>/g)].length, 1);
  assert.equal([...xml.matchAll(/<file id="file-1"\/>/g)].length, 1);
});

test('xmeml: audio tracks, clips, levels and enabled per track', () => {
  const xml = buildDavinciXml(model());
  const section = xml.slice(xml.indexOf('<audio>\n        <numOutputChannels>'));
  const trackBlocks = section.split('<track>').slice(1);
  assert.equal(trackBlocks.length, 3);
  const clipsOf = (block: string) => [...block.matchAll(/<clipitem id="[^"]+">\s*<name>([^<]*)<\/name>[\s\S]*?<start>(\d+)<\/start>\s*<end>(\d+)<\/end>\s*<in>(\d+)<\/in>\s*<out>(\d+)<\/out>[\s\S]*?<parameterid>level<\/parameterid>[\s\S]*?<value>([^<]*)<\/value>/g)]
    .map((m) => [m[1], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), m[6]]);
  const enabled = (block: string) => /<\/clipitem>\s*<enabled>(\w+)<\/enabled>\s*<locked>FALSE<\/locked>\s*<\/track>/.exec(block)![1];
  assert.deepEqual(clipsOf(trackBlocks[0]), [['berattare.wav', 108, 258, 0, 150, '0.48'], ['fiskaren.wav', 282, 369, 0, 87, '0.8']]);
  assert.deepEqual(clipsOf(trackBlocks[1]), [['atmos.wav', 24, 264, 0, 240, '1']]);
  assert.deepEqual(clipsOf(trackBlocks[2]), [['musik.wav', 192, 372, 36, 216, '1'], ['signal.wav', 408, 456, 0, 48, '1']]);
  assert.deepEqual(trackBlocks.map(enabled), ['TRUE', 'FALSE', 'TRUE']);
  assert.ok(section.includes('<sourcetrack>'));
});

// MARK: - EDL, CSV

test('EDL: order, in-points, black for a shot without a take, flattened comments', () => {
  const edl = buildEdl(model({ name: 'Morgon\ni hamnen' }));
  const lines = edl.split('\n');
  assert.deepEqual(lines.slice(0, 3), ['TITLE: Morgon i hamnen', 'FCM: NON-DROP FRAME', '']);
  const events = lines.filter((l) => /^\d{3} /.test(l));
  assert.deepEqual(events, [
    '001  AX       V     C        00:00:00:00 00:00:04:00 00:00:00:00 00:00:04:00',
    '002  AX       V     C        00:00:01:00 00:00:03:12 00:00:04:00 00:00:06:12',
    '003  AX       V     C        00:00:00:00 00:00:03:00 00:00:06:12 00:00:09:12',
    '004  BL       V     C        00:00:00:00 00:00:02:00 00:00:09:12 00:00:11:12',
    '005  AX       V     C        00:00:00:00 00:00:03:12 00:00:11:12 00:00:15:00',
    '006  AX       V     C        00:00:00:00 00:00:02:00 00:00:15:00 00:00:17:00',
    '007  AX       V     C        00:00:00:00 00:00:03:00 00:00:17:00 00:00:20:00',
  ]);
  // Every line is an event, a note or empty: a line break in a description cannot make a stray line.
  for (const l of lines.slice(2)) assert.match(l, /^(\d{3}  (AX|BL) {6} V {5}C {8}(\d\d:\d\d:\d\d:\d\d ?){4}|\* (FROM CLIP NAME|SOURCE FILE|COMMENT): .+|)$/);
  assert.ok(lines.includes('* COMMENT: Rad ett rad två'));
  assert.ok(lines.includes('* FROM CLIP NAME: Solen / Vågor'));
  assert.ok(lines.includes('* SOURCE FILE: masen.mp4'));
  assert.ok(!/\bA\d?\b {2,}C /.test(edl), 'no audio events');
});

test('CSV: the shot list in timeline order, then the audio clips', () => {
  const csv = buildCsv(model());
  const [shotPart, audioPart] = csv.split('\n\n');
  const rows = shotPart.split('\n"').map((r) => r.replace(/^"?/, '').split('","'));
  assert.deepEqual(rows[0].slice(0, 3), ['Scene', 'Shot#', 'Name']);
  assert.deepEqual(rows.slice(1).map((r) => [r[0], r[1], r[2], r[8], r[9].replace(/"$/, '')]), [
    ['Kajen vaknar', '1', 'Dimma', '4', '0'], ['Kajen vaknar', '2', 'Måsen', '2.5', '4'],
    ['Fiskebåten', '3', 'Båten', '3', '6.5'], ['Fiskebåten', '4', 'Tomma lådor', '2', '9.5'],
    ['Kaffet på bryggan', '5', 'Termosen', '3.5', '11.5'], ['Kaffet på bryggan', '6', 'Solen', '5', '15'],
  ]);
  assert.ok(csv.includes('"Måsen & ""havet"" <vid>"'));
  const audioRows = audioPart.split('\n');
  assert.equal(audioRows[0], '"Audio"');
  assert.equal(audioRows[1], '"Track","Track#","Clip","Start","Duration","Source In","Source Out","Clip Volume","Track Volume","Muted","Fade In","Fade Out","Linked Shot","File","Take Group","Active Take","Cloned Voice"');
  assert.equal(audioRows[2], '"Dialog","1","berattare.wav","4.5","6.25","0","6.25","0.6","0.8","no","0","0","Måsen","berattare.wav","","",""');
  assert.equal(audioRows[5], '"Musik","3","musik.wav","8","7.5","1.5","9","1","1","no","1","2","","musik.wav","","",""');
  assert.equal(audioRows.length, 7);
  assert.equal(buildCsv(model({ clips: [] })).includes('"Audio"'), false);
});

// MARK: - Take groups (collapsed takes)

/** "Fiskaren" with two takes from a sibling: one group, the newest take active, the rest muted. */
function grouped(): TimelineModel {
  const g = '00000000-0000-4000-8000-0000000000aa';
  const fiskaren = clips.find((c) => c.id === 'fiskaren')!;
  const groupClips: AudioClipInput[] = [
    ...clips.filter((c) => c.id !== 'fiskaren'),
    { ...fiskaren, muted: true, takeGroupId: g, takeActive: false },
    audio('fiskaren-take1', 't-dialog', 3.5, { linkedShotId: 'Termosen', clipRelativeOffset: 0.25, sourceTrackId: 'fiskaren', muted: true, takeGroupId: g, takeActive: false }),
    audio('fiskaren-take2', 't-musik', 3.4, { linkedShotId: 'Termosen', clipRelativeOffset: 0.5, sourceTrackId: 'fiskaren', muted: false, takeGroupId: g, takeActive: true }),
  ];
  const groupMedia = new Map([...media, ['/srv/uploads/audio/fiskaren-take1.wav', wav(3.5)], ['/srv/uploads/audio/fiskaren-take2.wav', wav(3.4)]]);
  return model({ clips: groupClips, media: groupMedia });
}

test('a take group in every export: all members are there, the ones not active are disabled, the group as metadata, exportVersion still 2', () => {
  const g = '00000000-0000-4000-8000-0000000000aa';
  const m = grouped();
  // FCPXML: every member, the inactive ones enabled="0", takeGroupId and takeActive beside clipMuted.
  const xml = buildFcpXml(m);
  const lanes = tags(xml).filter((t) => t.tag === 'asset-clip' && 'lane' in t.attrs);
  const get = (name: string) => lanes.find((t) => t.attrs.name === name)!.attrs;
  assert.equal(lanes.length, 7);
  assert.deepEqual([get('fiskaren.wav').enabled, get('fiskaren-take1.wav').enabled, get('fiskaren-take2.wav').enabled], ['0', '0', undefined]);
  const md = (name: string) => metadataOf(xml, `name="${name}"`);
  assert.deepEqual([md('fiskaren.wav').takeGroupId, md('fiskaren.wav').takeActive, md('fiskaren.wav').clipMuted], [g, '0', '1']);
  assert.deepEqual([md('fiskaren-take1.wav').takeGroupId, md('fiskaren-take1.wav').takeActive, md('fiskaren-take1.wav').sourceTrackId], [g, '0', 'fiskaren']);
  assert.deepEqual([md('fiskaren-take2.wav').takeGroupId, md('fiskaren-take2.wav').takeActive, md('fiskaren-take2.wav').clipMuted], [g, '1', '0']);
  // A clip in no group has neither key.
  assert.deepEqual([md('berattare.wav').takeGroupId, md('berattare.wav').takeActive], [undefined, undefined]);
  // The shape is the same: exportVersion 2 (Jämmer's check takes it).
  assert.equal(EXPORT_VERSION, '2');
  assert.match(xml, /<md key="com\.brattoo\.flimmer\.exportVersion" value="2"\/>/);

  // FCP7: every member, disabled when not active, the group in the clip's comments.
  const xmeml = buildDavinciXml(m);
  const item = (name: string) => { const at = xmeml.indexOf(`<name>${name}</name>`); return xmeml.slice(at, xmeml.indexOf('</clipitem>', at)); };
  assert.match(item('fiskaren-take1.wav'), /^<name>fiskaren-take1\.wav<\/name>\s*<enabled>FALSE<\/enabled>/);
  assert.match(item('fiskaren.wav'), /^<name>fiskaren\.wav<\/name>\s*<enabled>FALSE<\/enabled>/);
  assert.match(item('fiskaren-take2.wav'), /^<name>fiskaren-take2\.wav<\/name>\s*<enabled>TRUE<\/enabled>/);
  assert.ok(item('fiskaren-take2.wav').includes(`<clipcommenta>com.brattoo.flimmer.takeGroupId=${g}</clipcommenta>`));
  assert.ok(item('fiskaren-take2.wav').includes('<clipcommentb>com.brattoo.flimmer.takeActive=1</clipcommentb>'));
  assert.ok(item('fiskaren-take1.wav').includes('<clipcommentb>com.brattoo.flimmer.takeActive=0</clipcommentb>'));
  assert.ok(!item('berattare.wav').includes('<comments>'));

  // CSV and JSON: the same two values.
  const rows = buildCsv(m).split('\n\n')[1].split('\n');
  const row = (name: string) => rows.find((r) => r.includes(`"${name}"`))!.split('","').map((c) => c.replace(/^"|"$/g, ''));
  assert.deepEqual(row('fiskaren-take1.wav').slice(-3, -1), [g, 'no']);
  assert.deepEqual(row('fiskaren-take2.wav').slice(-3, -1), [g, 'yes']);
  assert.deepEqual([row('fiskaren-take1.wav')[9], row('fiskaren-take2.wav')[9]], ['yes', 'no'], 'Muted');
  assert.deepEqual(row('berattare.wav').slice(-3, -1), ['', '']);
  const json = JSON.parse(buildJson(m, '2026-11-19T00:00:00.000Z'));
  const of = (name: string) => json.audio.find((a: any) => a.name === name);
  assert.deepEqual([of('fiskaren-take2.wav').takeGroupId, of('fiskaren-take2.wav').takeActive, of('fiskaren-take2.wav').muted], [g, true, false]);
  assert.deepEqual([of('fiskaren.wav').takeGroupId, of('fiskaren.wav').takeActive, of('fiskaren.wav').muted], [g, false, true]);
  assert.deepEqual([of('berattare.wav').takeGroupId, of('berattare.wav').takeActive], [null, null]);
});

// MARK: - Cloned voices

test('a clip made with a cloned voice says so in every export that has room for it; the others say nothing', () => {
  const voice = { voiceName: 'Påhittad röst', provider: 'elevenlabs', model: 'eleven_multilingual_v2' };
  const note = 'Contains speech made with a cloned voice: Påhittad röst (elevenlabs, eleven_multilingual_v2).';
  const g = '00000000-0000-4000-8000-0000000000aa';
  const base = grouped();
  // The narrator was made with a cloned voice, and so was a take in a group (its comments hold both).
  const m: TimelineModel = { ...base, audio: base.audio.map((a) =>
    a.clip.id === 'berattare' || a.clip.id === 'fiskaren-take2' ? { ...a, clip: { ...a.clip, clonedVoice: voice } } : a) };
  const xml = buildFcpXml(m);
  const md = (name: string) => metadataOf(xml, `name="${name}"`);
  assert.equal(md('berattare.wav').clonedVoice, note, 'FCPXML: com.brattoo.flimmer.clonedVoice');
  assert.equal(md('fiskaren-take2.wav').clonedVoice, note);
  assert.equal(md('fiskaren.wav').clonedVoice, undefined);

  const xmeml = buildDavinciXml(m);
  const item = (name: string) => { const at = xmeml.indexOf(`<name>${name}</name>`); return xmeml.slice(at, xmeml.indexOf('</clipitem>', at)); };
  assert.ok(item('berattare.wav').includes(`<comments>`), 'FCP7: a comment of its own');
  assert.ok(item('berattare.wav').includes(`<mastercomment1>com.brattoo.flimmer.clonedVoice=${note}</mastercomment1>`));
  assert.ok(!item('berattare.wav').includes('clipcommenta'), 'no group, no group comments');
  assert.match(item('fiskaren-take2.wav'), new RegExp(`<mastercomment1>com\\.brattoo\\.flimmer\\.clonedVoice=[^<]+</mastercomment1>\\s*<clipcommenta>com\\.brattoo\\.flimmer\\.takeGroupId=${g}</clipcommenta>`));
  assert.ok(!item('fiskaren.wav').includes('mastercomment1'));

  const lines = buildCsv(m).split('\n\n')[1].split('\n');
  assert.equal(lines[1].split(',').pop(), '"Cloned Voice"');
  const row = (name: string) => lines.find((r) => r.includes(`"${name}"`))!.split('","').map((c) => c.replace(/^"|"$/g, ''));
  assert.equal(row('berattare.wav').at(-1), note);
  assert.equal(row('fiskaren.wav').at(-1), '');

  const json = JSON.parse(buildJson(m, '2026-11-19T00:00:00.000Z'));
  const of = (name: string) => json.audio.find((a: any) => a.name === name);
  assert.deepEqual(of('berattare.wav').clonedVoice, { ...voice, note });
  assert.equal(of('fiskaren.wav').clonedVoice, null);
});

// MARK: - File names, upload duration, zip

test('export file names keep non-ASCII letters, with an ASCII fallback', () => {
  assert.deepEqual(exportFileName('Morgon i hamnen', '.fcpxml'), { name: 'Morgon_i_hamnen.fcpxml', ascii: 'Morgon_i_hamnen.fcpxml' });
  assert.deepEqual(exportFileName('Sjön', '.edl'), { name: 'Sjön.edl', ascii: 'Sjon.edl' });
  assert.deepEqual(exportFileName('Ångström/Öl: "1"', '_shots.csv'), { name: 'Ångström_Öl___1_.csv'.replace('.csv', '_shots.csv'), ascii: 'Angstrom_Ol___1__shots.csv' });
  assert.deepEqual(exportFileName('映画 1', '.fcpxml'), { name: '映画_1.fcpxml', ascii: '___1.fcpxml' });
  assert.equal(exportFileName('', '.edl').name, 'export.edl');
  assert.equal(contentDisposition(exportFileName('Sjön', '.fcpxml')), `attachment; filename="Sjon.fcpxml"; filename*=UTF-8''Sj%C3%B6n.fcpxml`);
  // Decomposed input gives the same name.
  assert.equal(exportFileName('Sjo\u0308n', '.edl').name, 'Sjön.edl');
  // The header is always ASCII and has no quote, backslash or line break to escape.
  assert.match(contentDisposition(exportFileName('a"b\\c\r\nd\'e(f)*', '.x')), /^attachment; filename="[A-Za-z0-9_.]+"; filename\*=UTF-8''[A-Za-z0-9_.%-]+$/);
});

test('a stored audio length is never longer than the file, also as a 4-byte float', () => {
  assert.equal(storedDuration(3.659), 3.659);
  assert.equal(storedDuration(3.6596), 3.659); // was 3.7
  assert.equal(storedDuration(12), 12);
  assert.equal(storedDuration(0), 0);
  assert.equal(storedDuration(NaN), 0);
  for (let i = 0; i < 20000; i++) {
    const real = 0.001 + (i * 7919 % 1000003) / 997;
    const stored = storedDuration(real);
    assert.ok(Math.fround(stored) <= real, `${stored} (float ${Math.fround(stored)}) > ${real}`);
    assert.ok(real - stored < 0.0021, `${stored} is too far below ${real}`);
  }
});

test('zip: a stored archive that unzip accepts', async () => {
  const dir = tempDir('zip');
  writeFileSync(join(dir, 'a.bin'), Buffer.from([1, 2, 3, 4, 5]));
  const planned = await planZip([{ name: 'Sjön.fcpxml', data: Buffer.from('<fcpxml/>') }, { name: 'media/a.bin', path: join(dir, 'a.bin') }]);
  const chunks: Buffer[] = [];
  const { Writable } = await import('node:stream');
  await writeZip(new Writable({ write(chunk, _enc, cb) { chunks.push(chunk); cb(); } }), planned);
  const zip = Buffer.concat(chunks);
  assert.equal(zip.length, zipSize(planned));
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  writeFileSync(join(dir, 'out.zip'), zip);
  execFileSync('unzip', ['-tq', join(dir, 'out.zip')], { stdio: 'pipe', env: UNZIP_ENV });
  const listing = execFileSync('unzip', ['-Z1', join(dir, 'out.zip')], { env: UNZIP_ENV }).toString().trim().split('\n');
  assert.deepEqual(listing.map((n) => n.normalize('NFC')), ['Sjön.fcpxml', 'media/a.bin']);
  execFileSync('unzip', ['-q', join(dir, 'out.zip'), '-d', join(dir, 'out')], { stdio: 'pipe', env: UNZIP_ENV });
  assert.deepEqual(listDir(join(dir, 'out')).map((n) => n.normalize('NFC')).sort(), ['Sjön.fcpxml', 'media']);
  assert.deepEqual([...readFileSync(join(dir, 'out', 'media', 'a.bin'))], [1, 2, 3, 4, 5]);
});
