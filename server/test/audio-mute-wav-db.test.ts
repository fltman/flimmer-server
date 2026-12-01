/**
 * Sound from a sibling app: 24-bit WAV, the streamed WAV upload, and
 * the clip's own mute flag.
 *
 * 1. A 24-bit WAV is read right: its length (with ffprobe, as on a server and in a local helper
 *    with ffmpeg; and from its own header, as in a local helper without ffmpeg), its waveform
 *    (the same as the 16-bit file of the same sound) and its render (the same as the 16-bit
 *    file's, when ffmpeg is on the machine).
 * 2. `POST …/audio/upload-wav` takes a WAV as the body, streamed to disk, decided by content:
 *    415 for anything that is not integer PCM, 413 over the limit, 507 when the disk is full,
 *    400 for an unknown query field, 403 for a viewer. Nothing is left behind by a refusal.
 * 3. `muted` on a clip: PATCH sets it, the list says it, the render leaves the clip out, and
 *    the FCPXML (exportVersion 2, with the project's and the story's id) writes it disabled
 *    with `clipMuted` 1 while `trackMuted` stays 0. Volume, fades and trim are not touched.
 * 4. A redo's ids (`server.redoIds`): the WAV upload takes `id` and a new timeline track takes
 *    `id`, so a clip and a track the app took away come back with the ids they had; an id in
 *    use is 409 and changes nothing.
 * 5. A redo without the sibling's files (`server.redoKeepsFiles`, pass 9 error B): an undo's
 *    delete with `keepFile=true` keeps the clip's file out of sight, `restore-kept` puts the clip
 *    back from it with its id, `…/kept` lets it go; older than seven days (all of it in local
 *    mode at start) it is swept.
 *
 * Own database (DB_DRIVER=pglite, never `videoproducer`), own temporary folder, no provider.
 * Every sound here is a made-up tone.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, tempDir } from './helpers/tmp.js';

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
const cwd = tempDir('audio-wav');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: audioRoutes, getAccurateDuration, extractWaveform } = await import('../src/routes/audio.js');
const { default: exportRoutes } = await import('../src/routes/export.js');
const { default: trackRoutes } = await import('../src/routes/timeline-tracks.js');
const { readWavInfo, siblingWavRefusal } = await import('../src/lib/wav.js');
const { mixClips } = await import('../src/lib/render-filters.js');
const { buildRenderPlan } = await import('../src/services/nle-render.js');
const { chooseEncoders, parseEncoderList, parseMuxCaps } = await import('../src/lib/ffmpeg-caps.js');

// ---- Made-up sound --------------------------------------------------------------------------

/** The test's sound, -1…1: a quiet first half and a loud second half, two tones. */
function sound(i: number, rate: number, frames: number): number {
  const t = i / rate;
  const loud = i >= frames / 2 ? 0.8 : 0.2;
  return loud * (0.7 * Math.sin(2 * Math.PI * 330 * t) + 0.3 * Math.sin(2 * Math.PI * 1210 * t));
}

/**
 * A PCM WAV of `sound`, `bits` 16 or 24 (or 32 float with `float`), with a LIST chunk before
 * `fmt ` and `data` when `extraChunk` (ffmpeg and many apps write one).
 */
function wav(opts: { seconds: number; rate?: number; channels?: number; bits?: number; float?: boolean; extraChunk?: boolean }): Buffer {
  const rate = opts.rate ?? 48000, channels = opts.channels ?? 1, bits = opts.bits ?? 16;
  const bytes = bits / 8, frames = Math.round(opts.seconds * rate);
  const data = Buffer.alloc(frames * channels * bytes);
  for (let i = 0; i < frames; i++) {
    const v = sound(i, rate, frames);
    for (let ch = 0; ch < channels; ch++) {
      const at = (i * channels + ch) * bytes;
      if (opts.float) data.writeFloatLE(v, at);
      else if (bits === 16) data.writeInt16LE(Math.round(v * 32767), at);
      else data.writeIntLE(Math.round(v * 8388607), at, 3);
    }
  }
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(opts.float ? 3 : 1, 8); fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(rate, 12); fmt.writeUInt32LE(rate * channels * bytes, 16); fmt.writeUInt16LE(channels * bytes, 20); fmt.writeUInt16LE(bits, 22);
  const list = opts.extraChunk ? Buffer.concat([Buffer.from('LIST'), Buffer.from([13, 0, 0, 0]), Buffer.from('INFOISFT\u0001\u0000\u0000\u0000x'), Buffer.from([0])]) : Buffer.alloc(0);
  const dataHead = Buffer.alloc(8); dataHead.write('data', 0); dataHead.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE'), list, fmt, dataHead, data]);
  const riff = Buffer.alloc(8); riff.write('RIFF', 0); riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

const write = (name: string, bytes: Buffer) => { const file = path.join(cwd, name); fs.writeFileSync(file, bytes); return file; };

// ---- 1. 24-bit WAV: length, waveform, render (no database) ----------------------------------

test('a 24-bit WAV: its header is read whole, also with a chunk before the samples, and its length is exact', () => {
  for (const extraChunk of [false, true]) {
    const file = write(`len-24-${extraChunk}.wav`, wav({ seconds: 2.5, bits: 24, channels: 2, extraChunk }));
    const info = readWavInfo(file)!;
    assert.deepEqual({ format: info.format, bits: info.bitsPerSample, channels: info.channels, rate: info.sampleRate, block: info.blockAlign },
      { format: 1, bits: 24, channels: 2, rate: 48000, block: 6 });
    assert.equal(info.duration, 2.5);
    assert.equal(siblingWavRefusal(info), null);
    // With ffprobe (a server; a local helper with ffmpeg) and without (a local helper without it).
    assert.equal(getAccurateDuration(file), 2.5);
    const before = process.env.FFPROBE_PATH;
    process.env.FFPROBE_PATH = path.join(cwd, 'no-ffprobe-here');
    try { assert.equal(getAccurateDuration(file), 2.5, 'the header alone gives the length'); }
    finally { if (before === undefined) delete process.env.FFPROBE_PATH; else process.env.FFPROBE_PATH = before; }
  }
});

test('a 24-bit WAV has the waveform of the same sound at 16 bit (it was read as 16-bit samples and came out as noise)', () => {
  const w16 = extractWaveform(write('wave-16.wav', wav({ seconds: 2, bits: 16 })), 2);
  const w24 = extractWaveform(write('wave-24.wav', wav({ seconds: 2, bits: 24, extraChunk: true })), 2);
  const w24s = extractWaveform(write('wave-24s.wav', wav({ seconds: 2, bits: 24, channels: 2 })), 2);
  assert.equal(w16.length, 200);
  assert.equal(w24.length, 200);
  for (let i = 0; i < 200; i++) {
    assert.ok(Math.abs(w16[i] - w24[i]) < 0.01, `peak ${i}: ${w16[i]} at 16 bit, ${w24[i]} at 24 bit`);
    assert.ok(Math.abs(w24s[i] - w24[i]) < 0.01, `peak ${i}: stereo ${w24s[i]}, mono ${w24[i]}`);
  }
  // The quiet half is a quarter of the loud half.
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  assert.ok(Math.abs(mean(w24.slice(10, 90)) / mean(w24.slice(110, 190)) - 0.25) < 0.02);
});

test('what the sibling upload takes: integer PCM, 16 or 24 bit, mono or stereo, 44.1 or 48 kHz; decided by the content', () => {
  const refusal = (bytes: Buffer, name: string) => siblingWavRefusal(readWavInfo(write(name, bytes)));
  assert.equal(refusal(wav({ seconds: 0.1, bits: 16, rate: 44100 }), 'ok16.wav'), null);
  assert.equal(refusal(wav({ seconds: 0.1, bits: 24, channels: 2 }), 'ok24.wav'), null);
  assert.match(refusal(wav({ seconds: 0.1, bits: 32, float: true }), 'float.wav')!, /floating point/);
  assert.match(refusal(wav({ seconds: 0.1, rate: 96000 }), 'rate.wav')!, /96000 Hz/);
  assert.match(refusal(wav({ seconds: 0.1, channels: 6 }), 'six.wav')!, /6 channels/);
  assert.match(refusal(Buffer.from('ID3\u0004 not a wav at all, but named .wav'), 'mp3.wav')!, /not a WAV/);
  assert.match(refusal(wav({ seconds: 0 }), 'empty.wav')!, /no samples/);
});

function ffmpegTools(): { ffmpeg: string; ffprobe: string } | null {
  const which = (name: string) => { const r = spawnSync('/usr/bin/which', [name]); return r.status === 0 ? r.stdout.toString().trim() : ''; };
  const ffmpeg = process.env.FFMPEG_PATH?.trim() || which('ffmpeg');
  const ffprobe = process.env.FFPROBE_PATH?.trim() || which('ffprobe');
  return ffmpeg && ffprobe && fs.existsSync(ffmpeg) && fs.existsSync(ffprobe) ? { ffmpeg, ffprobe } : null;
}

test('a 24-bit WAV renders like the same sound at 16 bit (the render, in server mode and in a local helper with ffmpeg)', (t) => {
  const tools = ffmpegTools();
  if (!tools) { t.skip('no ffmpeg and ffprobe (set FFMPEG_PATH and FFPROBE_PATH, or install ffmpeg)'); return; }
  const text = (args: string[]) => { const r = spawnSync(tools.ffmpeg, args, { maxBuffer: 1 << 26 }); return r.status === 0 ? r.stdout.toString() : ''; };
  const help = (topic: string) => text(['-hide_banner', '-h', topic]);
  const caps = chooseEncoders(parseEncoderList(text(['-hide_banner', '-encoders'])),
    parseMuxCaps({ noise: help('bsf=noise'), setts: help('bsf=setts'), mp4: help('muxer=mp4') }));
  const codec = caps.encoders.has('prores_ks') ? 'prores422' as const : caps.h264 ? 'h264' as const : null;
  if (!codec) { t.skip('this ffmpeg has neither ProRes nor H.264'); return; }
  const render = (bits: number, channels: number): Int16Array => {
    const source = write(`render-${bits}-${channels}.wav`, wav({ seconds: 2, bits, rate: 44100, channels, extraChunk: bits === 24 }));
    const film = path.join(cwd, `render-${bits}-${channels}.${codec === 'prores422' ? 'mov' : 'mp4'}`);
    const plan = buildRenderPlan({
      width: 160, height: 90, rate: { num: 24, den: 1 }, codec, audioCodec: 'pcm',
      segments: [{ sourcePath: '', type: 'black', duration: 2 }],
      audioTracks: [{ sourcePath: source, startTime: 0, endTime: 2, timelineOffset: 0, volume: 1 }],
    }, film, caps);
    const run = spawnSync(tools.ffmpeg, ['-loglevel', 'error', ...plan.args]);
    assert.equal(run.status, 0, `ffmpeg failed for ${bits} bit: ${run.stderr.toString().slice(-400)}`);
    const raw = execFileSync(tools.ffmpeg, ['-loglevel', 'error', '-i', film, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 1 << 28 });
    return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  };
  for (const channels of [1, 2]) {
    const a = render(16, channels), b = render(24, channels);
    assert.equal(a.length, b.length, 'the same length');
    let worst = 0, peak = 0;
    for (let i = 0; i < a.length; i++) { worst = Math.max(worst, Math.abs(a[i] - b[i])); peak = Math.max(peak, Math.abs(b[i])); }
    assert.ok(peak > 5000, `the 24-bit film is heard (${channels} channels, peak ${peak})`);
    assert.ok(worst <= 4, `${channels} channels: the films differ by at most ${worst} in 16-bit steps (rounding only)`);
  }
});

test('the render leaves a muted clip out, and a clip of a muted track, and keeps the rest', () => {
  const clip = (id: string, extra: Record<string, unknown> = {}) => ({ id, url: `/uploads/audio/${id}.wav`, startTime: 0, endTime: 1, timelineOffset: 0, volume: 0.5, trackId: 't1', ...extra });
  const mixed = mixClips({
    clips: [clip('a'), clip('b', { muted: true }), clip('c', { trackId: 't2' })],
    tracks: [{ id: 't1', muted: false, volume: 1 }, { id: 't2', muted: true, volume: 1 }],
    shotStarts: new Map(), resolvePath: (u) => u,
  });
  assert.deepEqual(mixed.map((m) => m.id), ['a']);
});

// ---- 2 and 3: the routes, on a database ------------------------------------------------------

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), viewer: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(), scene: randomUUID(), shot: randomUUID(), asset: randomUUID() };
type Who = 'owner' | 'viewer';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@audio-wav.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'viewer'] as const).map((who) => ({ id: ids[who], email: `${who}-${run}@audio-wav.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'WAV test', slug: `wav-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([{ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' }, { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' }]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Hamnen', createdById: ids.owner });
  await db.insert(S.projectMembers).values([{ projectId: ids.project, userId: ids.owner, role: 'owner' }, { projectId: ids.project, userId: ids.viewer, role: 'viewer' }]);
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Ett', sortOrder: 0 });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Kajen', sortOrder: 0 });
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.scene, name: 'Dimma', sortOrder: 0, duration: 4 });
  fs.mkdirSync(path.join(cwd, 'uploads', 'user'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'uploads', 'user', 'bild.png'), Buffer.from('not really a png'));
  await db.insert(S.assets).values({ id: ids.asset, workspaceId: ids.workspace, projectId: ids.project, createdById: ids.owner, fileSize: 1, type: 'image', url: '/uploads/user/bild.png', filename: 'bild.png', mimeType: 'image/png', width: 800, height: 600 });
  await db.insert(S.takes).values({ shotId: ids.shot, assetId: ids.asset, version: 1, isSelected: true });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', audioRoutes);
  app.use('/api', exportRoutes);
  app.use('/api', trackRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.takes).where(eq(S.takes.shotId, ids.shot));
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await (db as any).$client.end();
});

const audioDir = () => path.join(cwd, 'uploads', 'audio');
const filesInAudio = () => (fs.existsSync(audioDir()) ? listDir(audioDir()).sort() : []);

async function sendWav(who: Who, bytes: Buffer, query = 'name=berattare-jammer.wav', type = 'audio/wav') {
  return fetch(`${base}/api/projects/${ids.project}/audio/upload-wav?${query}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token(who)}`, 'Content-Type': type }, body: bytes,
  });
}

test('the streamed WAV upload keeps a 24-bit stereo file as it is, with its real length and waveform', { skip }, async () => {
  const bytes = wav({ seconds: 1.5, bits: 24, channels: 2, extraChunk: true });
  const res = await sendWav('owner', bytes, `name=${encodeURIComponent('berättare (Jämmer).wav')}&timelineOffset=2.25`);
  assert.equal(res.status, 200, await res.clone().text());
  const clip = (await res.json() as any).data;
  assert.equal(clip.originalName, 'berättare (Jämmer).wav');
  assert.equal(clip.duration, 1.5);
  assert.equal(clip.endTime, 1.5);
  assert.equal(clip.timelineOffset, 2.25);
  assert.equal(clip.muted, false);
  assert.ok(clip.trackId, 'it is in a track');
  assert.equal(clip.waveform.length, 150);
  const stored = path.join(audioDir(), clip.filename);
  assert.deepEqual(fs.readFileSync(stored), bytes, 'the file is kept byte for byte');
  assert.ok(!filesInAudio().some((f) => f.endsWith('.part')), 'no partial file is left');
});

test('the streamed WAV upload refuses by content, size and space, and leaves nothing behind', { skip }, async () => {
  const before = filesInAudio();
  const float = await sendWav('owner', wav({ seconds: 0.2, bits: 32, float: true }));
  assert.equal(float.status, 415);
  assert.equal((await float.json() as any).code, 'unsupported_file_type');
  const notWav = await sendWav('owner', Buffer.from('ID3\u0004 an mp3, sent as audio/wav'));
  assert.equal(notWav.status, 415);
  assert.equal((await sendWav('owner', wav({ seconds: 0.1 }), 'name=a.wav', 'audio/mpeg')).status, 415, 'the content type must be WAV');
  const unknown = await sendWav('owner', wav({ seconds: 0.1 }), 'name=a.wav&gain=2');
  assert.equal(unknown.status, 400);
  assert.deepEqual((await unknown.json() as any).fields, ['gain']);
  assert.equal((await sendWav('viewer', wav({ seconds: 0.1 }))).status, 403, 'a viewer uploads nothing');

  process.env.AUDIO_FREE_BYTES = '1000';
  try {
    const full = await sendWav('owner', wav({ seconds: 0.1 }));
    assert.equal(full.status, 507);
    assert.equal((await full.json() as any).code, 'not_enough_space');
  } finally { delete process.env.AUDIO_FREE_BYTES; }

  // A Content-Length over the limit is refused before a byte of the body is read.
  const answer = await new Promise<string>((resolve, reject) => {
    const { port } = new URL(base);
    const socket = net.connect(Number(port), '127.0.0.1', () => {
      socket.write(`POST /api/projects/${ids.project}/audio/upload-wav?name=big.wav HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token('owner')}\r\nContent-Type: audio/wav\r\nContent-Length: ${3 * 1024 * 1024 * 1024}\r\n\r\nRIFF`);
    });
    let got = '';
    socket.on('data', (d) => { got += d.toString(); if (got.includes('\r\n\r\n') && got.includes('}')) { socket.destroy(); resolve(got); } });
    socket.on('error', reject);
    setTimeout(() => { socket.destroy(); resolve(got); }, 5000);
  });
  assert.match(answer, /^HTTP\/1\.1 413/);
  assert.match(answer, /file_too_large/);
  assert.deepEqual(filesInAudio(), before, 'no file is left by a refusal');
});

test('muted: PATCH sets it; volume, fades and trim are kept; the FCPXML (exportVersion 2) writes the clip disabled and names the project and the story', { skip }, async () => {
  const res = await sendWav('owner', wav({ seconds: 2, bits: 16, rate: 44100 }), 'name=fiskaren.wav&timelineOffset=1');
  const clip = (await res.json() as any).data;
  const patch = (body: unknown) => fetch(`${base}/api/projects/${ids.project}/audio/${clip.id}`, {
    method: 'PATCH', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await patch({ volume: 0.6, fadeIn: 0.25, startTime: 0.1, endTime: 1.9 })).status, 200);
  assert.equal((await patch({ muted: true })).status, 200);
  assert.equal((await patch({ muted: 'yes' })).status, 400, 'a boolean only');
  const [row] = await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, clip.id));
  assert.deepEqual({ muted: row.muted, volume: Math.round(row.volume * 100) / 100, fadeIn: row.fadeIn, start: Math.round(row.startTime * 100) / 100, end: Math.round(row.endTime * 100) / 100 },
    { muted: true, volume: 0.6, fadeIn: 0.25, start: 0.1, end: 1.9 });
  const list = await (await fetch(`${base}/api/projects/${ids.project}/audio`, { headers: { Authorization: `Bearer ${token('viewer')}` } })).json() as any;
  assert.equal(list.data.find((c: any) => c.id === clip.id).muted, true);
  assert.equal((await fetch(`${base}/api/projects/${ids.project}/audio/${clip.id}`, {
    method: 'PATCH', headers: { Authorization: `Bearer ${token('viewer')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ muted: false }),
  })).status, 403, 'a viewer mutes nothing');

  const xml = await (await fetch(`${base}/api/export/fcpxml`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: ids.project }),
  })).text();
  const element = new RegExp(`<asset-clip [^>]*name="fiskaren\\.wav"[^>]*>[\\s\\S]*?</asset-clip>`).exec(xml)?.[0] ?? '';
  assert.match(element, /enabled="0"/, 'the muted clip is disabled');
  assert.ok(element.includes('<md key="com.brattoo.flimmer.clipMuted" value="1"/>'));
  assert.ok(element.includes('<md key="com.brattoo.flimmer.trackMuted" value="0"/>'), 'its track is not muted');
  assert.ok(element.includes('<md key="com.brattoo.flimmer.clipVolume" value="0.6"/>'), 'its volume is kept');
  const sequence = /<\/spine>\s*<metadata>([\s\S]*?)<\/metadata>\s*<\/sequence>/.exec(xml)?.[1] ?? '';
  assert.ok(sequence.includes(`<md key="com.brattoo.flimmer.projectId" value="${ids.project}"/>`));
  assert.ok(sequence.includes(`<md key="com.brattoo.flimmer.storyId" value="${ids.story}"/>`), 'the one story the export is of');
  assert.ok(sequence.includes('<md key="com.brattoo.flimmer.exportVersion" value="2"/>'));

  // Unmuted: as it was.
  assert.equal((await patch({ muted: false })).status, 200);
  const xml2 = await (await fetch(`${base}/api/export/fcpxml`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: ids.project }),
  })).text();
  const again = new RegExp(`<asset-clip [^>]*name="fiskaren\\.wav"[^>]*>`).exec(xml2)?.[0] ?? '';
  assert.doesNotMatch(again, /enabled=/);
});

test('a redo puts a clip and a track back with the ids they had (server.redoIds); an id in use is 409', { skip }, async () => {
  const trackId = randomUUID();
  const addTrack = (body: unknown) => fetch(`${base}/api/projects/${ids.project}/timeline-tracks`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('owner')}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const made = await addTrack({ name: 'Ny replik', id: trackId });
  assert.equal(made.status, 201, await made.clone().text());
  assert.equal((await made.json() as any).data.id, trackId);
  const again = await addTrack({ name: 'Ny replik', id: trackId });
  assert.equal(again.status, 409);
  assert.equal((await again.json() as any).code, 'already_exists');
  assert.equal((await addTrack({ id: 'not-an-id' })).status, 400);
  assert.equal((await db.select().from(S.timelineTracks).where(eq(S.timelineTracks.id, trackId))).length, 1, 'one track, not two');

  const clipId = randomUUID();
  const first = await sendWav('owner', wav({ seconds: 0.5 }), `name=replik.wav&trackId=${trackId}&timelineOffset=12&id=${clipId}`);
  assert.equal(first.status, 200, await first.clone().text());
  const clip = (await first.json() as any).data;
  assert.equal(clip.id, clipId);
  assert.equal(clip.trackId, trackId);
  assert.equal(clip.filename, `${clipId}.wav`);
  const before = filesInAudio();
  const taken = await sendWav('owner', wav({ seconds: 0.5 }), `name=replik.wav&id=${clipId}`);
  assert.equal(taken.status, 409);
  assert.equal((await taken.json() as any).code, 'already_exists');
  assert.deepEqual(filesInAudio(), before, 'nothing is written for an id in use');
  assert.equal((await sendWav('owner', wav({ seconds: 0.5 }), 'name=replik.wav&id=nope')).status, 400);

  // Taken away (undo) and put back (redo): the same id again.
  const del = await fetch(`${base}/api/projects/${ids.project}/audio/${clipId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token('owner')}` } });
  assert.equal(del.status, 200);
  const back = await sendWav('owner', wav({ seconds: 0.5 }), `name=replik.wav&trackId=${trackId}&timelineOffset=12&id=${clipId}`);
  assert.equal(back.status, 200);
  assert.equal((await back.json() as any).data.id, clipId);
});

// ---- 5. The file of a clip an undo took away, kept for the redo (server.redoKeepsFiles) -----

const { sweepKeptAudio, REDO_KEPT_FOLDER } = await import('../src/services/redo-kept-audio.js');
const keptDir = () => path.join(audioDir(), REDO_KEPT_FOLDER);
const call = (who: Who, method: string, rest: string, body?: unknown) => fetch(`${base}/api/projects/${ids.project}/audio/${rest}`, {
  method, headers: { Authorization: `Bearer ${token(who)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

test('an undo keeps the clip\'s file and a redo puts the clip back from it with its id, after the sibling\'s upload is gone; then the file goes', { skip }, async () => {
  const clipId = randomUUID();
  const bytes = wav({ seconds: 0.5, bits: 24 });
  const made = await sendWav('owner', bytes, `name=take-jammer.wav&timelineOffset=3&id=${clipId}`);
  assert.equal(made.status, 200, await made.clone().text());
  const clip = (await made.json() as any).data;
  const live = path.join(audioDir(), clip.filename);

  // ⌘Z: the row goes, the file is kept out of sight (a dot folder /uploads never serves).
  assert.equal((await call('viewer', 'DELETE', `${clipId}?keepFile=true`)).status, 403, 'a viewer takes nothing away');
  const undo = await call('owner', 'DELETE', `${clipId}?keepFile=true`);
  assert.equal(undo.status, 200, await undo.clone().text());
  assert.deepEqual((await undo.json() as any).data, { success: true, kept: true });
  assert.equal((await db.select().from(S.audioTracks).where(eq(S.audioTracks.id, clipId))).length, 0, 'the row is gone');
  assert.ok(!fs.existsSync(live), 'no longer where the clip had it');
  assert.deepEqual(fs.readFileSync(path.join(keptDir(), clip.filename)), bytes, 'kept byte for byte');
  assert.equal(JSON.parse(fs.readFileSync(path.join(keptDir(), `${clipId}.json`), 'utf8')).projectId, ids.project);

  // ⇧⌘Z: back from the kept file, the same id and file, placed as asked. No upload needed.
  assert.equal((await call('viewer', 'POST', `${clipId}/restore-kept`, { name: 'take-jammer.wav' })).status, 403);
  const unknown = await call('owner', 'POST', `${randomUUID()}/restore-kept`, { name: 'x.wav' });
  assert.equal(unknown.status, 410);
  assert.equal((await unknown.json() as any).code, 'kept_file_gone');
  assert.equal((await call('owner', 'POST', `${clipId}/restore-kept`, { name: 'x.wav', extra: 1 })).status, 400, 'a closed body');
  const redo = await call('owner', 'POST', `${clipId}/restore-kept`, { name: 'take-jammer.wav', timelineOffset: 3 });
  assert.equal(redo.status, 200, await redo.clone().text());
  const back = (await redo.json() as any).data;
  assert.equal(back.id, clipId);
  assert.equal(back.filename, clip.filename);
  assert.equal(back.duration, 0.5);
  assert.equal(back.timelineOffset, 3);
  assert.equal(back.originalName, 'take-jammer.wav');
  assert.deepEqual(fs.readFileSync(live), bytes, 'the file is where it was');
  assert.ok(!fs.existsSync(path.join(keptDir(), clip.filename)) && !fs.existsSync(path.join(keptDir(), `${clipId}.json`)), 'nothing left in the kept folder');
  const twice = await call('owner', 'POST', `${clipId}/restore-kept`, { name: 'take-jammer.wav' });
  assert.equal(twice.status, 409);
  assert.equal((await twice.json() as any).code, 'already_exists');

  // ⌘Z again, then the app's undo step goes (history cleared, project closed): the file is deleted.
  assert.deepEqual((await (await call('owner', 'DELETE', `${clipId}?keepFile=true`)).json() as any).data, { success: true, kept: true });
  assert.equal((await call('viewer', 'DELETE', `${clipId}/kept`)).status, 403);
  const drop = await call('owner', 'DELETE', `${clipId}/kept`);
  assert.equal(drop.status, 200);
  assert.deepEqual((await drop.json() as any).data, { removed: true });
  assert.ok(!fs.existsSync(path.join(keptDir(), clip.filename)) && !fs.existsSync(live), 'the file is gone');
  assert.deepEqual((await (await call('owner', 'DELETE', `${clipId}/kept`)).json() as any).data, { removed: false });
  const gone = await call('owner', 'POST', `${clipId}/restore-kept`, { name: 'take-jammer.wav' });
  assert.equal(gone.status, 410, 'a redo after that cannot be done, and says why');
  assert.equal((await gone.json() as any).code, 'kept_file_gone');
  assert.match((await call('owner', 'POST', `${clipId}/restore-kept`, {}).then((r) => r.json()) as any).error, /no longer kept on the server/);

  // A delete without keepFile deletes the file, as always, and answers as before.
  const plainId = randomUUID();
  const plain = (await (await sendWav('owner', wav({ seconds: 0.2 }), `name=p.wav&id=${plainId}`)).json() as any).data;
  assert.deepEqual((await (await call('owner', 'DELETE', plainId)).json() as any).data, { success: true });
  assert.ok(!fs.existsSync(path.join(audioDir(), plain.filename)) && !fs.existsSync(path.join(keptDir(), plain.filename)));
});

test('what an app could not let go of (it quit with the step in its history) is swept: after seven days, and all of it in local mode at start', { skip }, async () => {
  const keep = async () => {
    const id = randomUUID();
    const clip = (await (await sendWav('owner', wav({ seconds: 0.2 }), `name=k.wav&id=${id}`)).json() as any).data;
    assert.deepEqual((await (await call('owner', 'DELETE', `${id}?keepFile=true`)).json() as any).data, { success: true, kept: true });
    return { id, file: path.join(keptDir(), clip.filename), record: path.join(keptDir(), `${id}.json`) };
  };
  const old = await keep(), fresh = await keep();
  const record = JSON.parse(fs.readFileSync(old.record, 'utf8'));
  fs.writeFileSync(old.record, JSON.stringify({ ...record, keptAt: new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString() }));
  assert.equal(sweepKeptAudio(audioDir()), 1, 'the one older than seven days');
  assert.ok(!fs.existsSync(old.file) && !fs.existsSync(old.record));
  assert.ok(fs.existsSync(fresh.file) && fs.existsSync(fresh.record), 'a fresh one stays');
  assert.equal(sweepKeptAudio(audioDir(), Date.now(), 0), 1, 'local mode at start: every one');
  assert.ok(!fs.existsSync(fresh.file) && !fs.existsSync(fresh.record));
  assert.equal(sweepKeptAudio(audioDir()), 0);
});
