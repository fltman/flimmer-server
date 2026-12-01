/**
 * The local helper with ffmpeg, as the app starts it when it bundles the tools
 * (`FFMPEG_PATH`, `FFPROBE_PATH`): the real entry point as a child process on a temporary
 * data folder. Covers what `needs_ffmpeg` used to refuse: audio that is not WAV is converted,
 * an uploaded video gets a thumbnail, and a render comes out as H.264 + AAC with the film's
 * exact frames.
 *
 * Runs with the ffmpeg in `FFMPEG_PATH`/`FFPROBE_PATH`, else the one on PATH; skipped, with
 * the reason, when there is none or it has no H.264 and AAC encoder. No provider keys.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { chooseEncoders, parseEncoderList } from '../src/lib/ffmpeg-caps.js';
import { killAtExit, removeDir, tempDir } from './helpers/tmp.js';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = tempDir('helper-ffmpeg');
const SECRET = randomBytes(32).toString('hex');
let child: ChildProcess | null = null;
after(() => { child?.kill('SIGKILL'); removeDir(root); });

/** Absolute path of a tool: the environment's, else the one on PATH; null when there is none. */
function tool(name: 'ffmpeg' | 'ffprobe'): string | null {
  const configured = process.env[name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH']?.trim();
  if (configured) return fs.existsSync(configured) ? configured : null;
  const found = spawnSync('/usr/bin/which', [name]);
  return found.status === 0 ? found.stdout.toString().trim() : null;
}

/** A two-second AIFF (16-bit mono, 48 kHz): audio that is not WAV, written without any encoder. */
function aiff(seconds = 2): Buffer {
  const rate = 48000, frames = seconds * rate, data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) data.writeInt16BE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000 * (i / frames)), i * 2);
  const comm = Buffer.alloc(26);
  comm.write('COMM', 0); comm.writeUInt32BE(18, 4); comm.writeUInt16BE(1, 8); comm.writeUInt32BE(frames, 10); comm.writeUInt16BE(16, 14);
  // 48000 as an 80-bit extended float.
  Buffer.from([0x40, 0x0e, 0xbb, 0x80, 0, 0, 0, 0, 0, 0]).copy(comm, 16);
  const ssnd = Buffer.alloc(16); ssnd.write('SSND', 0); ssnd.writeUInt32BE(data.length + 8, 4);
  const form = Buffer.alloc(12); form.write('FORM', 0); form.writeUInt32BE(4 + comm.length + ssnd.length + data.length, 4); form.write('AIFF', 8);
  return Buffer.concat([form, comm, ssnd, data]);
}

test('the helper with ffmpeg: audio is converted, a video gets a thumbnail, a render is H.264 + AAC with exact frames', async (t) => {
  const ffmpeg = tool('ffmpeg'), ffprobe = tool('ffprobe');
  if (!ffmpeg || !ffprobe) { t.skip('no ffmpeg/ffprobe (set FFMPEG_PATH and FFPROBE_PATH, or install ffmpeg)'); return; }
  const caps = chooseEncoders(parseEncoderList(spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString()));
  if (!caps.h264 || !caps.aac) { t.skip(`${ffmpeg} has no H.264 or AAC encoder (h264: ${caps.h264}, aac: ${caps.aac})`); return; }
  if (!/ testsrc2 /.test(spawnSync(ffmpeg, ['-hide_banner', '-filters']).stdout.toString())) { t.skip(`${ffmpeg} has no testsrc2 to make a test video with`); return; }

  // The helper, as the app starts it.
  child = killAtExit(spawn(process.execPath, ['--import', 'tsx', 'src/local/main.ts'], {
    cwd: SERVER_DIR,
    env: {
      PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '',
      FLIMMER_MODE: 'local', DATA_DIR: path.join(root, 'Local'), BACKUP_DIR: path.join(root, 'Backups'), FLIMMER_LOCAL_SECRET: SECRET, PORT: '0',
      FLIMMER_LOCAL_NAME: 'Testare', FLIMMER_LANG: 'sv', FFMPEG_PATH: ffmpeg, FFPROBE_PATH: ffprobe,
      OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
      GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const output: string[] = [];
  const port = await new Promise<number>((resolve, reject) => {
    let buffer = '';
    child!.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        output.push(line);
        if (line.startsWith('FLIMMER ')) { const event = JSON.parse(line.slice(8)); if (event.event === 'listening') resolve(event.port); if (event.event === 'fatal') reject(new Error(line)); }
      }
    });
    child!.stderr!.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    child!.once('exit', (code) => reject(new Error(`helper exited with ${code}:\n${output.join('\n').slice(-2000)}`)));
  });
  let token = '';
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { 'X-Flimmer-Secret': SECRET, ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    let json: any = null;
    try { json = JSON.parse(bytes.toString()); } catch { /* not JSON */ }
    return { status: res.status, json, bytes, text: bytes.toString().slice(0, 600) };
  };
  /** Waits for something the helper does in the background (no fixed sleeps; fails with what was last seen). */
  const until = async <T>(what: string, check: () => Promise<T | null | undefined | false>): Promise<T> => {
    for (let n = 0; n < 1200; n++) { const got = await check(); if (got) return got; await new Promise((r) => setTimeout(r, 100)); }
    return assert.fail(`${what} never happened:\n${output.join('\n').slice(-3000)}`);
  };

  const status = await call('GET', '/local/status');
  assert.deepEqual(status.json.ffmpeg, { available: true });
  token = (await call('POST', '/local/session')).json.tokens.accessToken;
  const workspace = (await call('GET', '/api/workspaces')).json.data[0].id;
  const project = (await call('POST', `/api/workspaces/${workspace}/projects`, { name: 'Film med ffmpeg' })).json.data.id;
  const format = await call('PATCH', `/api/projects/${project}`, { fpsNum: 24000, fpsDen: 1001, frameWidth: 1280, frameHeight: 720 });
  assert.equal(format.status, 200, format.text);
  const story = (await call('POST', `/api/projects/${project}/stories`, { name: 'Akt 1' })).json.data.id;
  const scene = (await call('POST', `/api/stories/${story}/scenes`, { name: 'Kajen' })).json.data.id;

  // 1. Audio that is not WAV is converted to WAV, with its real length and waveform.
  const sound = new FormData();
  sound.append('file', new Blob([aiff(2)], { type: 'audio/aiff' }), 'ton.aiff');
  sound.append('timelineOffset', '0.5');
  const uploaded = await call('POST', `/api/projects/${project}/audio/upload`, sound);
  assert.ok(uploaded.status < 300, uploaded.text);
  const track = uploaded.json.data ?? uploaded.json;
  assert.match(track.url, /^\/uploads\/audio\/.+\.wav$/, 'converted to WAV');
  assert.equal(track.duration, 2);
  assert.ok(track.waveform.length > 10 && Math.max(...track.waveform) === 1 && track.waveform[0] < 0.2, 'a real waveform (the tone fades in)');

  // 2. A video upload gets a thumbnail made from one of its frames.
  const clip = path.join(root, 'clip.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=3', '-f', 'lavfi', '-i', 'sine=f=330:d=3',
    '-c:v', caps.h264, ...(caps.h264 === 'libx264' ? ['-preset', 'ultrafast'] : ['-allow_sw', '1']), '-b:v', '2M', '-pix_fmt', 'yuv420p', '-c:a', caps.aac, '-b:a', '128k', clip]);
  const upload = async (bytes: Buffer, name: string, type: string) => {
    const form = new FormData();
    form.append('files', new Blob([bytes], { type }), name);
    form.append('workspaceId', workspace); form.append('projectId', project);
    const res = await call('POST', '/api/assets/upload', form);
    assert.ok(res.status < 300, res.text);
    return res.json.data[0] as { url: string; filename: string };
  };
  const video = await upload(fs.readFileSync(clip), 'båten.mp4', 'video/mp4');
  const thumb = await until('the video thumbnail', async () => {
    const list = await call('GET', `/api/workspaces/${workspace}/assets?projectId=${project}`);
    const rows: Array<{ url: string; thumbnailUrl?: string | null }> = list.json?.data?.assets ?? list.json?.data ?? [];
    return rows.find((a) => a.url === video.url)?.thumbnailUrl;
  });
  assert.match(thumb, /^\/uploads\/thumbs\/.+\.webp$/);
  const thumbFile = await call('GET', thumb);
  assert.equal(thumbFile.status, 200);
  const meta = await sharp(thumbFile.bytes).metadata();
  assert.deepEqual([meta.format, meta.width], ['webp', 400]);

  // 3. A render: a still, the video with its sound, a shot without a picture, and the audio clip.
  const still = await upload(await sharp({ create: { width: 900, height: 600, channels: 3, background: { r: 30, g: 90, b: 200 } } }).png().toBuffer(), 'dimma.png', 'image/png');
  for (const [name, duration, take] of [['Dimma', 1.5, { url: still.url, filename: still.filename, mimeType: 'image/png' }], ['Båten', 2, { url: video.url, filename: video.filename, mimeType: 'video/mp4' }], ['Tomt', 0.5, null]] as const) {
    const shot = await call('POST', `/api/scenes/${scene}/shots`, { name });
    assert.ok(shot.status < 300, shot.text);
    assert.equal((await call('PATCH', `/api/shots/${shot.json.data.id}`, { duration })).status, 200);
    if (take) assert.ok((await call('POST', `/api/shots/${shot.json.data.id}/takes`, take)).status < 300);
  }
  const render = await call('POST', `/api/projects/${project}/render`, { codec: 'h264', includeAudio: true, audioCodec: 'aac' });
  assert.equal(render.status, 200, render.text);
  assert.deepEqual(render.json.format, { fpsNum: 24000, fpsDen: 1001, width: 1280, height: 720 });
  const film = await until('the rendered film', async () => {
    const list = await call('GET', `/api/workspaces/${workspace}/assets?projectId=${project}`);
    const rows: Array<{ url: string }> = list.json?.data?.assets ?? list.json?.data ?? [];
    if (output.some((line) => line.includes('[NLE Render] Error') || line.includes('ffmpeg exited with code'))) assert.fail(output.join('\n').slice(-3000));
    return rows.find((a) => /_render_.+\.mp4$/.test(a.url))?.url;
  });
  const filmFile = await call('GET', film);
  assert.equal(filmFile.status, 200);
  const local = path.join(root, 'film.mp4');
  fs.writeFileSync(local, filmFile.bytes);
  const probed = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-count_frames', '-show_entries',
    'stream=codec_type,codec_name,width,height,nb_read_frames,avg_frame_rate,duration,sample_rate', '-of', 'json', local]).toString());
  const v = probed.streams.find((s: any) => s.codec_type === 'video'), a = probed.streams.find((s: any) => s.codec_type === 'audio');
  // 4 s at 23.976: 36 + 48 + 12 frames, placed by cumulative rounding.
  assert.deepEqual([v.codec_name, v.width, v.height, v.avg_frame_rate, Number(v.nb_read_frames)], ['h264', 1280, 720, '24000/1001', 96]);
  assert.deepEqual([a.codec_name, a.sample_rate], ['aac', '48000']);
  const seconds = (96 * 1001) / 24000;
  assert.ok(Math.abs(Number(v.duration) - seconds) < 0.001, `picture ${v.duration}`);
  assert.ok(Math.abs(Number(a.duration) - seconds) <= 1024 / 48000 + 0.001, `sound ${a.duration}`);
  t.diagnostic(`rendered by the helper with ${caps.h264} + ${caps.aac} (${ffmpeg})`);

  // A graceful stop.
  child.removeAllListeners('exit');
  const exitCode = new Promise<number | null>((resolve) => child!.once('exit', (code) => resolve(code)));
  assert.equal((await call('POST', '/local/shutdown')).status, 202);
  assert.equal(await exitCode, 0);
  child = null;
});
