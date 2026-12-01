/**
 * The local helper end to end: the real entry point (src/local/main.ts) as a child process,
 * the way the Flimmer app starts it, on a temporary data folder.
 *
 * Covers: 127.0.0.1 only, the secret and Host on every request (HTTP and WebSocket), the
 * local owner without an account, real image work (sharp thumbnails and metadata, canvas
 * palettes) through the HTTP routes, the typed ffmpeg error, one helper per folder, kill -9
 * and restart, graceful shutdown with a final backup, and recovery from a destroyed database.
 *
 * No provider keys (the helper never reads .env), no network beyond loopback.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import sharp from 'sharp';
import WebSocket from 'ws';
import { killAtExit, listDir, removeDir, tempDir } from './helpers/tmp.js';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = tempDir('helper');
const dataDir = path.join(root, 'Local');
const backupDir = path.join(root, 'Backups');
const SECRET = randomBytes(32).toString('hex');

interface Helper {
  child: ChildProcess;
  port: number;
  state: 'ready' | 'recovery';
  events: any[];
  output: string[];
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}
const running = new Set<ChildProcess>();

/** Starts a helper and waits for its "listening" (or "fatal") event. */
async function start(extraEnv: Record<string, string> = {}, secret = SECRET): Promise<Helper> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/local/main.ts'], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '',
      FLIMMER_MODE: 'local', DATA_DIR: dataDir, BACKUP_DIR: backupDir, FLIMMER_LOCAL_SECRET: secret, PORT: '0',
      FLIMMER_LOCAL_NAME: 'Testare', FLIMMER_LANG: 'sv',
      // Even if the helper did read a key it would be empty: no provider can be reached.
      OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
      GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(killAtExit(child));
  const helper: Helper = {
    child, port: 0, state: 'ready', events: [], output: [],
    exit: new Promise((resolve) => child.once('exit', (code, signal) => { running.delete(child); resolve({ code, signal }); })),
  };
  let buffer = '';
  const listening = new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        helper.output.push(line);
        if (!line.startsWith('FLIMMER ')) continue;
        const event = JSON.parse(line.slice(8));
        helper.events.push(event);
        if (event.event === 'listening') { helper.port = event.port; helper.state = event.state; resolve(); }
        if (event.event === 'fatal') resolve();
      }
    });
    child.stderr!.on('data', (chunk: Buffer) => helper.output.push(chunk.toString()));
    void helper.exit.then(({ code }) => reject(new Error(`helper exited with ${code} before listening:\n${helper.output.join('\n').slice(-2000)}`)));
    setTimeout(() => reject(new Error(`helper did not start in 60 s:\n${helper.output.join('\n').slice(-2000)}`)), 60_000).unref();
  });
  await listening.catch(async (err) => { if (!helper.events.some((e) => e.event === 'fatal')) throw err; });
  return helper;
}

let token = '';
const base = (h: Helper) => `http://127.0.0.1:${h.port}`;
async function call(h: Helper, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base(h) + url, {
    method,
    headers: {
      'X-Flimmer-Secret': SECRET, ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...headers,
    },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}
async function signIn(h: Helper) {
  const session = await call(h, 'POST', '/local/session');
  assert.equal(session.status, 200, session.text);
  token = session.json.tokens.accessToken;
  return session.json;
}
const until = async (what: string, check: () => Promise<boolean> | boolean, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(`timed out waiting for ${what}`);
};

let helper: Helper;
const ids: Record<string, string> = {};

/** When the first helper was up, by this process's clock (a little after the helper's own). */
let helperStartedAt = 0;
before(async () => { helper = await start(); helperStartedAt = Date.now(); });
after(async () => {
  for (const child of running) child.kill('SIGKILL');
  removeDir(root);
});

test('the helper listens on 127.0.0.1 only and reports its port, pid and mode', async () => {
  const listening = helper.events.find((e) => e.event === 'listening');
  assert.deepEqual({ ...listening, port: 0 }, { event: 'listening', port: 0, pid: helper.child.pid, mode: 'local', state: 'ready' });
  assert.ok(helper.port > 1024);
  // Reachable on loopback, refused on every other address of this machine.
  const others = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i!.address);
  for (const address of others) {
    const outcome = await new Promise<string>((resolve) => {
      const socket = net.connect({ host: address, port: helper.port, timeout: 1500 });
      socket.once('connect', () => { socket.destroy(); resolve('connected'); });
      socket.once('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'error'));
      socket.once('timeout', () => { socket.destroy(); resolve('timeout'); });
    });
    assert.notEqual(outcome, 'connected', `the helper answers on ${address}`);
  }
  const health = await call(helper, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.deepEqual({ status: health.json.status, name: health.json.name, mode: health.json.mode }, { status: 'ok', name: 'flimmer-server', mode: 'local' });
});

test('every request needs the secret and the right Host: health, API, media, the local endpoints, WebSockets', async () => {
  for (const [method, url] of [['GET', '/health'], ['GET', '/api/workspaces'], ['POST', '/local/session'], ['POST', '/local/shutdown'],
    ['GET', '/uploads/user/x.png'], ['GET', '/manual/'], ['GET', '/local/status']] as const) {
    const none = await fetch(base(helper) + url, { method });
    assert.equal(none.status, 401, `${method} ${url} without the secret`);
    assert.equal((await none.json()).code, 'bad_secret');
    const wrong = await fetch(base(helper) + url, { method, headers: { 'X-Flimmer-Secret': 'x'.repeat(64) } });
    assert.equal(wrong.status, 401, `${method} ${url} with a wrong secret`);
    assert.equal(wrong.headers.get('access-control-allow-origin'), null, 'no CORS headers in local mode');
  }
  // Right secret, wrong Host (what a DNS-rebinding page would send).
  const rebind = await new Promise<number>((resolve, reject) => {
    const socket = net.connect(helper.port, '127.0.0.1', () => {
      socket.write(`GET /health HTTP/1.1\r\nHost: attacker.example:${helper.port}\r\nX-Flimmer-Secret: ${SECRET}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (d) => { data += d; });
    socket.on('end', () => resolve(Number(data.split(' ')[1])));
    socket.on('error', reject);
  });
  assert.equal(rebind, 403);
  // The helper is still alive and the shutdown above was not obeyed.
  assert.equal((await call(helper, 'GET', '/health')).status, 200);

  const ws = (headers: Record<string, string>) => new Promise<string>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${helper.port}/ws/events?token=nope`, { headers });
    socket.once('unexpected-response', (_req, res) => { resolve(`http ${res.statusCode}`); socket.terminate(); });
    socket.once('open', () => { resolve('open'); socket.terminate(); });
    socket.once('close', (code) => resolve(`closed ${code}`));
    socket.once('error', () => {});
  });
  assert.equal(await ws({}), 'http 401', 'a WebSocket upgrade without the secret is refused before any handler');
  assert.notEqual(await ws({ 'X-Flimmer-Secret': SECRET }), 'http 401', 'with the secret the upgrade reaches the normal handlers');
  assert.equal(await ws({ 'X-Flimmer-Secret': SECRET, Origin: 'https://evil.example' }), 'http 403', 'a WebSocket from a web page is refused even with the secret');
});

/** A request written by hand, so that headers a fetch would refuse to set (Origin, Sec-Fetch-Site) go out as written. */
function raw(h: Helper, method: string, url: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const socket = net.connect(h.port, '127.0.0.1', () => {
      const lines = Object.entries({ Host: `127.0.0.1:${h.port}`, Connection: 'close', ...headers }).map(([k, v]) => `${k}: ${v}`);
      socket.write(`${method} ${url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (d) => { data += d; });
    socket.on('end', () => resolve({ status: Number(data.split(' ')[1]), body: data.slice(data.indexOf('\r\n\r\n') + 4) }));
    socket.on('error', reject);
  });
}

test('a web page gets nowhere, even with the secret: Origin or a cross-site Sec-Fetch-Site is refused on the API and on media', async () => {
  for (const page of [{ Origin: 'https://evil.example' }, { Origin: `http://127.0.0.1:${helper.port}` }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-origin' }]) {
    for (const [method, url, auth] of [
      ['GET', '/health', { 'X-Flimmer-Secret': SECRET }], ['GET', '/api/workspaces', { 'X-Flimmer-Secret': SECRET }],
      ['POST', '/local/session', { 'X-Flimmer-Secret': SECRET }], ['GET', '/local/backups', { 'X-Flimmer-Secret': SECRET }],
      ['GET', '/uploads/user/x.png', { 'X-Flimmer-Secret': SECRET }], ['GET', '/uploads/user/x.png', { Cookie: `flimmer_secret=${SECRET}` }],
      ['HEAD', '/api/assets/00000000-0000-4000-8000-000000000000/file', { Cookie: `flimmer_secret=${SECRET}` }],
    ] as const) {
      const answer = await raw(helper, method, url, { ...auth, ...page });
      assert.equal(answer.status, 403, `${method} ${url} ${JSON.stringify(page)}`);
      if (method !== 'HEAD') assert.deepEqual(JSON.parse(answer.body), { error: 'Requests from web pages are not allowed', code: 'web_origin' });
    }
  }
  // The same requests without the page's headers get through the guard.
  assert.equal((await raw(helper, 'GET', '/health', { 'X-Flimmer-Secret': SECRET })).status, 200);
  assert.equal((await raw(helper, 'GET', '/health', { 'X-Flimmer-Secret': SECRET, 'Sec-Fetch-Site': 'none' })).status, 200);
  assert.equal((await raw(helper, 'GET', '/uploads/user/x.png', { Cookie: `flimmer_secret=${SECRET}` })).status, 404, 'past the guard: there is no such file');
  // The cookie alone opens nothing but media.
  for (const [method, url] of [['GET', '/health'], ['GET', '/api/workspaces'], ['POST', '/uploads/user/x.png'], ['GET', '/uploads/../health'],
    ['GET', '/uploads/%2e%2e/health'], ['GET', '/UPLOADS/user/x.png'], ['GET', '/uploadsX'], ['GET', '/local/status?x=/uploads/a.png']] as const) {
    assert.equal((await raw(helper, method, url, { Cookie: `flimmer_secret=${SECRET}` })).status, 401, `${method} ${url} with the cookie only`);
  }
});

test('there is one local owner and no account: a session comes from the secret, passwords are refused', async () => {
  const session = await signIn(helper);
  assert.equal(session.user.email, 'local@flimmer.local');
  assert.equal(session.user.name, 'Testare');
  assert.equal(session.user.passwordHash, undefined);
  const me = await call(helper, 'GET', '/api/auth/me');
  assert.equal(me.status, 200);
  const workspaces = await call(helper, 'GET', '/api/workspaces');
  assert.equal(workspaces.json.data.length, 1);
  assert.equal(workspaces.json.data[0].name, 'Testares arbetsyta');
  assert.equal(workspaces.json.data[0].role, 'owner');
  ids.workspace = workspaces.json.data[0].id;
  for (const [url, body] of [
    ['/api/auth/login', { email: 'local@flimmer.local', password: '!local-no-password' }],
    ['/api/auth/register', { email: 'someone@example.com', password: 'long-enough-password', name: 'Someone' }],
    ['/api/auth/forgot-password', { email: 'local@flimmer.local' }],
  ] as const) {
    const res = await call(helper, 'POST', url, body);
    assert.equal(res.status, 403, url);
    assert.equal(res.json.code, 'local_mode');
  }
  // Provider keys are not stored by the helper (the app keeps them in its Keychain).
  const keys = await call(helper, 'PUT', `/api/workspaces/${ids.workspace}/api-keys`, { openrouter: 'native-e2e-not-a-key' });
  assert.equal(keys.status, 403);
  assert.equal(keys.json.code, 'local_mode');
  // A second session is the same owner, not a new user.
  assert.equal((await signIn(helper)).user.id, session.user.id);
  const status = await call(helper, 'GET', '/local/status');
  assert.equal(status.json.mode, 'local');
  assert.deepEqual(status.json.providerKeys, { openrouter: false, fal: false, openai: false, elevenlabs: false, google: false, anthropic: false, xai: false, berget: false, grunden: false, hedra: false });
  assert.equal(status.json.dataDir, dataDir);
  assert.equal(status.json.backupDir, backupDir);
  assert.ok(!status.text.includes(SECRET), 'the secret is never echoed');
  assert.equal(fs.statSync(path.join(dataDir, 'secrets.json')).mode & 0o777, 0o600);
});

test('ordinary work goes through the same API: project, story, scene, shot', async () => {
  const project = await call(helper, 'POST', `/api/workspaces/${ids.workspace}/projects`, { name: 'Lokal film' });
  assert.equal(project.status, 201, project.text);
  ids.project = project.json.data.id;
  // The project's format (frame rate and frame size) is changed with PATCH, as the app's
  // Projektinställningar does, and read back.
  assert.deepEqual([project.json.data.fpsNum, project.json.data.fpsDen, project.json.data.frameWidth, project.json.data.frameHeight], [24, 1, 1920, 1080]);
  const format = await call(helper, 'PATCH', `/api/projects/${ids.project}`, { fpsNum: 24000, fpsDen: 1001, frameWidth: 3840, frameHeight: 2160 });
  assert.equal(format.status, 200, format.text);
  const reread = await call(helper, 'GET', `/api/projects/${ids.project}`);
  assert.deepEqual([reread.json.data.fpsNum, reread.json.data.fpsDen, reread.json.data.frameWidth, reread.json.data.frameHeight], [24000, 1001, 3840, 2160]);
  const story = await call(helper, 'POST', `/api/projects/${ids.project}/stories`, { name: 'Akt 1' });
  assert.ok(story.status < 300, story.text);
  ids.story = story.json.data.id;
  const scene = await call(helper, 'POST', `/api/stories/${ids.story}/scenes`, { name: 'Köket' });
  assert.ok(scene.status < 300, scene.text);
  ids.scene = scene.json.data.id;
  const shot = await call(helper, 'POST', `/api/scenes/${ids.scene}/shots`, { name: 'Närbild' });
  assert.ok(shot.status < 300, shot.text);
  ids.shot = shot.json.data.id;
});

const png = (rgb: [number, number, number], bottom: [number, number, number], width = 900, height = 600) => sharp({
  create: { width, height, channels: 3, background: { r: bottom[0], g: bottom[1], b: bottom[2] } },
}).composite([{ input: { create: { width, height: Math.round(height * 0.7), channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } }, left: 0, top: 0 }]).png().toBuffer();

test('real image work in the helper: sharp (metadata, thumbnails) and canvas (palettes), again and again, both loaded', async () => {
  const ROUNDS = 12;
  const colours: [number, number, number][] = [[200, 40, 40], [40, 160, 70], [30, 60, 200], [230, 200, 40]];
  const uploaded: { id: string; url: string; top: [number, number, number] }[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const top = colours[round % colours.length];
    const width = 600 + round * 50;
    const form = new FormData();
    form.append('files', new Blob([await png(top, [20, 20, 20], width, 400)], { type: 'image/png' }), `bild-${round}.png`);
    form.append('workspaceId', ids.workspace);
    form.append('projectId', ids.project);
    // Uploads and palette extractions overlap on purpose.
    const [upload, ...palettes] = await Promise.all([
      call(helper, 'POST', '/api/assets/upload', form),
      ...uploaded.slice(-3).map((u) => call(helper, 'POST', '/api/palette/extract', { imageUrl: u.url, numColors: 4 })),
    ]);
    assert.equal(upload.status, 200, upload.text);
    const url: string = upload.json.data[0].url;
    assert.match(url, /^\/uploads\/user\//, 'a local helper stores paths, not its address');
    palettes.forEach((p, i) => {
      assert.equal(p.status, 200, p.text);
      const expected = uploaded.slice(-3)[i].top;
      const first = p.json.colors[0].rgb as number[];
      assert.ok(Math.max(...first.map((v, c) => Math.abs(v - expected[c]))) <= 12, `palette ${first} vs ${expected}`);
    });
    // The asset row has the dimensions sharp read, and soon the thumbnail sharp wrote.
    const assets = await call(helper, 'GET', `/api/workspaces/${ids.workspace}/assets?projectId=${ids.project}`);
    assert.equal(assets.status, 200, assets.text);
    const asset = (assets.json.data.assets ?? assets.json.data).find((a: any) => a.url === url);
    assert.ok(asset, 'the uploaded asset is listed');
    assert.deepEqual([asset.width, asset.height], [width, 400]);
    uploaded.push({ id: asset.id, url, top });
  }
  await until('thumbnails', async () => {
    const assets = await call(helper, 'GET', `/api/workspaces/${ids.workspace}/assets?projectId=${ids.project}`);
    const list = assets.json.data.assets ?? assets.json.data;
    return uploaded.every((u) => list.find((a: any) => a.id === u.id)?.thumbnailUrl);
  });
  for (const u of uploaded.slice(0, 4)) {
    const thumb = await fetch(`${base(helper)}/uploads/thumbs/${u.id}.webp`, { headers: { Cookie: `flimmer_secret=${SECRET}` } });
    assert.equal(thumb.status, 200, 'media is readable with the secret as a cookie');
    const meta = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata();
    assert.deepEqual([meta.format, meta.width], ['webp', 400]);
    const original = await fetch(base(helper) + u.url, { headers: { 'X-Flimmer-Secret': SECRET } });
    assert.equal(original.status, 200);
  }
  assert.equal((await fetch(base(helper) + uploaded[0].url)).status, 401, 'and not without it');
  // Media access control leaves local mode as it was: the secret alone, no session and no media cookie, and Range works.
  const part = await fetch(base(helper) + uploaded[0].url, { headers: { Cookie: `flimmer_secret=${SECRET}`, Range: 'bytes=0-3' } });
  assert.equal(part.status, 206, 'a part of the file with the secret cookie alone');
  assert.equal((await part.arrayBuffer()).byteLength, 4);
  assert.equal(helper.child.exitCode, null, 'the helper is still running');
  assert.ok(fs.existsSync(path.join(dataDir, 'uploads', 'user')), 'uploads live in the data folder');
  assert.ok(!fs.existsSync(path.join(SERVER_DIR, 'uploads', 'thumbs', `${uploaded[0].id}.webp`)), 'not in the working directory');
});

/** One second of a 440 Hz tone, 16-bit mono PCM. */
function wav(seconds = 1, rate = 8000): Buffer {
  const samples = seconds * rate;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * 440) * 12000 * (i / samples)), 44 + i * 2);
  return buf;
}

test('without ffmpeg: WAV audio uploads fully, other audio is kept as it is, render answers a typed 501', async () => {
  const status = await call(helper, 'GET', '/local/status');
  assert.deepEqual(status.json.ffmpeg, { available: false, reason: 'needs_ffmpeg' });

  const form = new FormData();
  form.append('file', new Blob([wav(2)], { type: 'audio/wav' }), 'ton.wav');
  const upload = await call(helper, 'POST', `/api/projects/${ids.project}/audio/upload`, form);
  assert.ok(upload.status < 300, upload.text);
  const track = upload.json.data ?? upload.json;
  assert.equal(track.duration, 2, 'the length comes from the WAV header, no ffprobe');
  assert.ok(track.waveform.length > 10 && Math.max(...track.waveform) === 1 && track.waveform[0] < 0.2, 'a real waveform (the tone fades in)');
  assert.match(track.url, /^\/uploads\/audio\/.+\.wav$/);

  // Not WAV: no conversion without ffmpeg. The file is stored as uploaded and the request succeeds.
  const other = new FormData();
  other.append('file', new Blob([Buffer.alloc(32_000, 1)], { type: 'audio/mpeg' }), 'musik.mp3');
  const kept = await call(helper, 'POST', `/api/projects/${ids.project}/audio/upload`, other);
  assert.ok(kept.status < 300, kept.text);
  assert.match((kept.json.data ?? kept.json).url, /\.mp3$/);

  // The hand-over to an editing app needs no ffmpeg (it uses the stored lengths without ffprobe).
  for (const format of ['fcpxml', 'edl', 'csv']) {
    const exported = await call(helper, 'POST', `/api/export/${format}`, { projectId: ids.project });
    assert.equal(exported.status, 200, `${format}: ${exported.text.slice(0, 200)}`);
    assert.ok(exported.text.length > 20, format);
  }

  const render = await call(helper, 'POST', `/api/projects/${ids.project}/render`, {});
  assert.equal(render.status, 501, render.text);
  assert.equal(render.json.code, 'needs_ffmpeg');
  assert.match(render.json.error, /^Rendering needs ffmpeg, and this copy of Flimmer was started without it/);
  const lipsync = await call(helper, 'POST', '/api/ai/generate-lipsync', { model: 'native-e2e-no-such-model' });
  assert.ok(lipsync.status === 501 ? lipsync.json.code === 'needs_ffmpeg' : lipsync.status === 400 || lipsync.status === 403 || lipsync.status === 404,
    `lip sync is refused before any provider: ${lipsync.status} ${lipsync.text}`);
  assert.equal(helper.child.exitCode, null);
});

test('one helper per data folder: a second one refuses to start, with a clear error', async () => {
  const second = await start();
  const fatal = second.events.find((e) => e.event === 'fatal');
  assert.ok(fatal, second.output.join('\n'));
  assert.equal(fatal.code, 'locked');
  assert.equal(fatal.pid, helper.child.pid);
  assert.match(fatal.message, /Another Flimmer helper \(pid \d+\) is already using this data folder/);
  assert.deepEqual(await second.exit, { code: 73, signal: null });
  assert.equal((await call(helper, 'GET', '/health')).status, 200, 'the first helper is untouched');
});

const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** Some uploaded picture on disk, as its URL path. */
const anUpload = () => `/uploads/user/${listDir(path.join(dataDir, 'uploads', 'user')).sort()[0]}`;

test('a sibling app gets nothing from the helper: X-Sibling and agent headers without the secret are refused, with no content', async () => {
  const media = anUpload();
  const bytes = fs.readFileSync(path.join(dataDir, media.slice(1)));
  const asset = (await call(helper, 'GET', `/api/workspaces/${ids.workspace}/assets?projectId=${ids.project}`)).json;
  const assetId: string = (asset.data.assets ?? asset.data)[0].id;
  for (const sibling of ['jammer', 'glimmer']) {
    // What Jämmer and Glimmer send to Flimmer's agent API, plus a session token they might have picked up.
    const headers = { 'X-Sibling': sibling, 'X-Flimmer-Agent': '1', [`X-${sibling[0].toUpperCase()}${sibling.slice(1)}-Agent`]: '1', Authorization: `Bearer ${token}` };
    for (const [method, url] of [
      ['GET', '/health'], ['GET', '/api/workspaces'], ['GET', `/api/projects/${ids.project}`], ['POST', '/api/assets/upload'],
      ['GET', `/api/workspaces/${ids.workspace}/assets`], ['POST', '/local/session'], ['GET', '/local/status'], ['GET', '/local/backups'],
      ['GET', media], ['HEAD', media], ['GET', `/api/assets/${assetId}/file`], ['GET', `/api/assets/${assetId}/thumbnail`],
    ] as const) {
      const answer = await raw(helper, method, url, headers);
      assert.ok(answer.status === 401 || answer.status === 403, `${sibling}: ${method} ${url} answered ${answer.status}`);
      if (method !== 'HEAD') {
        assert.deepEqual(JSON.parse(answer.body), { error: 'Missing or wrong local secret', code: 'bad_secret' }, `${sibling}: ${method} ${url}`);
      }
      assert.ok(answer.body.length < 100 && !answer.body.includes(ids.project) && !Buffer.from(answer.body, 'latin1').includes(bytes.subarray(0, 16)),
        'nothing of the library is in the answer');
    }
  }
  // The same media request from the app (with the secret) is the file.
  const mine = await fetch(base(helper) + media, { headers: { 'X-Flimmer-Secret': SECRET } });
  assert.deepEqual([mine.status, Buffer.from(await mine.arrayBuffer()).equals(bytes)], [200, true]);
});

test('an upload is a change, and the backup that follows holds the media: GET /local/backups', async () => {
  const first = await call(helper, 'POST', '/local/backup');
  assert.equal(first.status, 200, first.text);
  let report = (await call(helper, 'GET', '/local/backups')).json;
  assert.equal(report.unsavedChanges, false);
  assert.equal(report.backupDir, backupDir);
  assert.equal(report.backups[0].name, first.json.name);
  assert.equal(report.lastBackupAt, report.backups[0].createdAt);
  const before = report.backups[0].mediaFiles;
  assert.ok(before >= 12, `the pictures and sounds uploaded so far are in the backup (${before} files)`);

  // A picture: one request, a file and a row.
  const form = new FormData();
  form.append('files', new Blob([await png([10, 200, 200], [0, 0, 0], 640, 360)], { type: 'image/png' }), 'efter-kopian.png');
  form.append('workspaceId', ids.workspace);
  form.append('projectId', ids.project);
  const upload = await call(helper, 'POST', '/api/assets/upload', form);
  assert.equal(upload.status, 200, upload.text);
  const url: string = upload.json.data[0].url;
  assert.equal((await call(helper, 'GET', '/local/backups')).json.unsavedChanges, true, 'new media count as a change');
  const second = await call(helper, 'POST', '/local/backup');
  // A sound: the same.
  const sound = new FormData();
  sound.append('file', new Blob([wav(1)], { type: 'audio/wav' }), 'efter-kopian.wav');
  const track = await call(helper, 'POST', `/api/projects/${ids.project}/audio/upload`, sound);
  assert.ok(track.status < 300, track.text);
  assert.equal((await call(helper, 'GET', '/local/backups')).json.unsavedChanges, true);
  const third = await call(helper, 'POST', '/local/backup');

  report = (await call(helper, 'GET', '/local/backups')).json;
  // Newest first. The helper also takes a backup of its own ten seconds after it started, when
  // something has changed by then (local/app.ts): on a busy machine that moment can fall between
  // two of these three, so the list may hold one more. The three asked for here are in it, in order.
  const asked = [third.json.name, second.json.name, first.json.name];
  assert.deepEqual(report.backups.map((b: any) => b.name).filter((name: string) => asked.includes(name)), asked);
  const names = (name: string) => JSON.parse(fs.readFileSync(path.join(backupDir, name.replace(/\.tar\.gz$/, '.media.json')), 'utf8')).files.map((f: any[]) => f[0]);
  const rel = url.slice('/uploads/'.length);
  assert.ok(names(second.json.name).includes(rel), 'the new picture is in the backup');
  assert.equal(sha(path.join(backupDir, 'media', rel)), sha(path.join(dataDir, url.slice(1))), 'byte for byte, in the media store');
  assert.ok(!names(first.json.name).includes(rel), 'and not in the backup before it');
  const trackUrl: string = (track.json.data ?? track.json).url;
  assert.ok(names(third.json.name).includes(trackUrl.slice('/uploads/'.length)) && !names(second.json.name).includes(trackUrl.slice('/uploads/'.length)));
  assert.equal(sha(path.join(backupDir, 'media', trackUrl.slice('/uploads/'.length))), sha(path.join(dataDir, trackUrl.slice(1))));
  assert.ok(report.backups[0].mediaFiles > before);
  assert.ok(report.databaseBytes > 0 && report.mediaBytes > 0);
  assert.ok(report.mediaBytes < report.backups.slice(0, 3).reduce((sum: number, b: any) => sum + b.mediaBytes, 0), 'the store holds each file once, however many backups name it');
  assert.equal(report.mediaFiles, report.backups[0].mediaFiles);
  assert.equal(report.mediaOnlyInBackupsBytes, 0, 'everything in the backups is also live');
  // Not for anyone but the app.
  assert.equal((await fetch(`${base(helper)}/local/backups`)).status, 401);
});

test('missing media: the helper notices a deleted file, restores it from the backups byte for byte, and says what it cannot restore', async () => {
  // The helper takes a backup by itself 10 s after it started, if anything changed
  // (src/local/app.ts, 'startup'), and a backup runs the check. On a busy machine that moment
  // fell between this test's upload and its listing (16 November 2026, load 17: "the listing
  // does not run the check: 2 !== 0", and the two recovery tests after it failed with it;
  // alone the file passed). So: wait until that moment has passed, then ask for a backup. A
  // request waits for a backup that is running and leaves nothing changed behind it, so the
  // helper takes none of its own during this test (the next would be the 5-minute timer).
  await until('the moment of the helper\'s startup backup', () => Date.now() - helperStartedAt >= 11_500, 30_000);
  assert.equal((await call(helper, 'POST', '/local/backup')).status, 200);
  // Fresh, on request; GET /local/backups only repeats the latest answer.
  let report = (await call(helper, 'GET', '/local/media/missing')).json;
  assert.equal(report.missing, 0, JSON.stringify(report.files));
  assert.ok(report.referenced >= 12, `${report.referenced} files are referred to`);
  let listed = (await call(helper, 'GET', '/local/backups')).json;
  assert.deepEqual([listed.missingMedia.missing, listed.missingMediaError], [0, null]);
  if (process.platform === 'darwin') assert.equal(listed.mediaCopy.method, 'cloned', 'the helper says how the media got into the backups');
  assert.ok(listed.mediaCopy.cloned + listed.mediaCopy.copied >= 1 && listed.mediaCopy.backup);

  // One picture that is in the backups, one that is uploaded after the last backup.
  const backedUp = listDir(path.join(backupDir, 'media', 'user')).map((name) => `/uploads/user/${name}`)
    .find((u) => !u.includes('~') && fs.existsSync(path.join(dataDir, u.slice(1))))!;
  assert.ok(backedUp, 'an uploaded picture that is in the store');
  const thumbs = () => listDir(path.join(dataDir, 'uploads', 'thumbs')).length;
  const thumbsBefore = thumbs();
  const form = new FormData();
  form.append('files', new Blob([await png([90, 10, 10], [0, 0, 0], 320, 180)], { type: 'image/png' }), 'aldrig-kopierad.png');
  form.append('workspaceId', ids.workspace);
  form.append('projectId', ids.project);
  const upload = await call(helper, 'POST', '/api/assets/upload', form);
  assert.equal(upload.status, 200, upload.text);
  const fresh: string = upload.json.data[0].url;
  const file = (url: string) => path.join(dataDir, url.slice(1));
  const rel = (url: string) => url.slice('/uploads/'.length);
  const before = sha(file(backedUp));
  const freshBytes = fs.readFileSync(file(fresh));
  const listing = () => (listDir(path.join(dataDir, 'uploads'), { recursive: true }) as string[]).sort();
  await until('the new picture\'s thumbnail (made after the answer)', () => thumbs() > thumbsBefore);
  const whole = listing();

  fs.rmSync(file(backedUp));
  fs.rmSync(file(fresh));
  assert.equal((await call(helper, 'GET', '/local/backups')).json.missingMedia.missing, 0, 'the listing does not run the check');
  report = (await call(helper, 'GET', '/local/media/missing')).json;
  assert.deepEqual([report.missing, report.restorable], [2, 1]);
  assert.deepEqual(report.files, [{ path: rel(backedUp), inBackup: true }, { path: rel(fresh), inBackup: false }].sort((a, b) => (a.path < b.path ? -1 : 1)));
  listed = (await call(helper, 'GET', '/local/backups')).json;
  assert.deepEqual([listed.missingMedia.missing, listed.missingMedia.restorable], [2, 1], 'and now the listing has it');
  assert.ok(helper.output.some((line) => /\[media\] 2 of \d+ referenced media file\(s\) are missing; 1 can be restored/.test(line)), 'one line in the log');

  // A backup now does not forget the file that is gone: its manifest still names the store copy.
  const during = await call(helper, 'POST', '/local/backup');
  assert.equal(during.status, 200, during.text);
  const named = JSON.parse(fs.readFileSync(path.join(backupDir, during.json.name.replace(/\.tar\.gz$/, '.media.json')), 'utf8')).files.map((f: any[]) => f[0]);
  assert.ok(named.includes(rel(backedUp)), 'the missing file is still in the backup');
  assert.ok(!named.includes(rel(fresh)), 'a file no backup ever held is not');

  const restored = await call(helper, 'POST', '/local/media/restore-missing');
  assert.equal(restored.status, 200, restored.text);
  assert.deepEqual([restored.json.restored, restored.json.restoredFiles], [1, [rel(backedUp)]]);
  assert.deepEqual([restored.json.notRestored, restored.json.notRestoredFiles], [1, [{ path: rel(fresh), reason: 'not_in_backup' }]]);
  assert.deepEqual([restored.json.missingMedia.missing, restored.json.missingMedia.restorable], [1, 0]);
  assert.equal(sha(file(backedUp)), before, 'identical bytes');
  assert.deepEqual(listing(), whole.filter((f) => f !== rel(fresh)), 'nothing else under uploads was added or removed');
  assert.deepEqual(listDir(dataDir).filter((n) => n.startsWith('uploads')), ['uploads'], 'no staging folder left');
  const served = await call(helper, 'GET', backedUp);
  assert.equal(served.status, 200, 'and the helper serves it again');

  // The picture nothing can restore is put back by hand, as its owner would from elsewhere.
  fs.writeFileSync(file(fresh), freshBytes);
  assert.equal((await call(helper, 'GET', '/local/media/missing')).json.missing, 0);

  // The app's routes only: behind the same guard as the rest of /local.
  assert.equal((await fetch(`${base(helper)}/local/media/missing`)).status, 401);
  assert.equal((await fetch(`${base(helper)}/local/media/restore-missing`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${base(helper)}/local/media/restore-missing`, { method: 'POST', headers: { 'X-Flimmer-Secret': SECRET, Origin: `http://127.0.0.1:${helper.port}` } })).status, 403);
  assert.equal((await fetch(`${base(helper)}/local/media/restore-missing`, { method: 'POST', headers: { Cookie: `flimmer_secret=${SECRET}` } })).status, 401, 'the media cookie does not reach it');
});

async function shotNames(h: Helper) {
  const project = await call(h, 'GET', `/api/projects/${ids.project}`);
  assert.equal(project.status, 200, project.text);
  const scenes = project.json.data.stories.flatMap((s: any) => s.scenes);
  const shots: string[] = [];
  for (const scene of scenes) {
    const detail = await call(h, 'GET', `/api/scenes/${scene.id}`);
    assert.equal(detail.status, 200, detail.text);
    shots.push(...detail.json.data.shots.map((x: any) => x.name));
  }
  return { project: project.json.data.name, scenes: scenes.map((s: any) => s.name), shots };
}

/** A request the server has started on (headers and half the body sent) until `finish()` sends the rest. */
function slowRequest(h: Helper, url: string, body: string) {
  let finish!: () => void;
  const response = new Promise<number>((resolve, reject) => {
    const socket = net.connect(h.port, '127.0.0.1', () => {
      socket.write(`POST ${url} HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nX-Flimmer-Secret: ${SECRET}\r\nAuthorization: Bearer ${token}\r\n`
        + `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body.slice(0, 5)}`);
      finish = () => socket.write(body.slice(5));
    });
    let data = '';
    socket.on('data', (d) => { data += d; });
    socket.on('end', () => resolve(Number(data.split(' ')[1])));
    socket.on('error', reject);
  });
  return { response, finish: () => finish() };
}

test('kill -9 in the middle of writes: the next helper takes the stale lock and has every acknowledged write', async () => {
  // Writes in flight when the process dies; the acknowledged ones must all be there afterwards.
  const acknowledged: string[] = [];
  let killed = false;
  const writer = (async () => {
    for (let i = 0; !killed; i++) {
      const name = `Tagning ${i}`;
      const res = await call(helper, 'POST', `/api/scenes/${ids.scene}/shots`, { name }).catch(() => null);
      if (res && res.status < 300) acknowledged.push(name);
    }
  })();
  await until('some writes', () => acknowledged.length >= 15);
  helper.child.kill('SIGKILL');
  killed = true;
  await writer;
  assert.deepEqual(await helper.exit, { code: null, signal: 'SIGKILL' });
  assert.ok(fs.existsSync(path.join(dataDir, 'flimmer.lock')), 'the dead helper left its lock');

  assert.ok(fs.existsSync(path.join(dataDir, 'changes-since-backup')), 'the writes left their marker');
  helper = await start();
  assert.equal(helper.state, 'ready');
  // A durability test found this: the count of changes was in memory, so this start knew of none.
  assert.ok(helper.output.join('').includes('[backup] the last run ended before its changes were backed up'), 'the start knows a backup is needed');
  assert.equal((await call(helper, 'GET', '/local/status')).json.unsavedChanges, true);
  await signIn(helper); // the token secrets are on disk: the old token would work too
  const after = await shotNames(helper);
  assert.equal(after.project, 'Lokal film');
  for (const name of ['Närbild', ...acknowledged]) assert.ok(after.shots.includes(name), `${name} survived the crash`);
});

test('graceful shutdown on request: in-flight work finishes, a final backup is taken, the lock is released, exit 0', async () => {
  const before = fs.existsSync(backupDir) ? listDir(backupDir).filter((n) => n.endsWith('.tar.gz')).length : 0;
  await call(helper, 'POST', `/api/scenes/${ids.scene}/shots`, { name: 'Sista tagningen' });
  // A request that is still running when the shutdown arrives must complete.
  const slow = slowRequest(helper, `/api/scenes/${ids.scene}/shots`, JSON.stringify({ name: 'Mitt i avslutet' }));
  // Waited for as a state, never a fixed time: under load 150 ms was not always enough for the
  // server to have the headers, and the shutdown then cut the request off (ECONNRESET).
  await until('the slow request in flight', async () => (await call(helper, 'GET', '/local/status')).json?.requestsInFlight >= 1, 30_000);
  const stop = await call(helper, 'POST', '/local/shutdown');
  assert.equal(stop.status, 202);
  await until('the helper says it is shutting down', () => helper.events.some((e) => e.event === 'shutdown' && e.reason === 'request'), 30_000);
  await until('new requests are no longer served', async () => {
    const refused = await call(helper, 'GET', '/health').catch(() => null);
    return refused === null || refused.status === 503;
  }, 30_000);
  assert.equal(helper.child.exitCode, null, 'the helper waits for the request in flight');
  slow.finish();
  assert.ok(await slow.response < 300, 'the request in flight finished');
  assert.deepEqual(await helper.exit, { code: 0, signal: null });
  assert.ok(!fs.existsSync(path.join(dataDir, 'flimmer.lock')), 'the lock is released');
  const backups = listDir(backupDir).filter((n) => n.endsWith('.tar.gz'));
  assert.ok(backups.length > before, 'a backup was taken at shutdown');
  assert.ok(helper.events.some((e) => e.event === 'backup' && e.reason === 'shutdown'));
  const last = backups.sort().at(-1)!;
  assert.ok(JSON.parse(fs.readFileSync(path.join(backupDir, last.replace(/\.tar\.gz$/, '.media.json')), 'utf8')).files.length >= 12, 'with the media');
  assert.ok(helper.events.some((e) => e.event === 'shutdown' && e.reason === 'request'));
  await assert.rejects(fetch(`${base(helper)}/health`, { headers: { 'X-Flimmer-Secret': SECRET } }), 'the port is closed');

  // SIGTERM does the same; nothing changed since the backup, so no new one.
  helper = await start();
  const count = listDir(backupDir).length;
  helper.child.kill('SIGTERM');
  assert.deepEqual(await helper.exit, { code: 0, signal: null });
  assert.equal(listDir(backupDir).length, count, 'no backup when nothing changed');
  assert.ok(!fs.existsSync(path.join(dataDir, 'flimmer.lock')));
});

test('a destroyed database and a deleted media file: the helper reports recovery, restores the latest backup on request, and everything is back', async () => {
  removeDir(path.join(dataDir, 'pgdata'));
  const lost = path.join(dataDir, anUpload().slice(1));
  const lostHash = sha(lost);
  fs.rmSync(lost);
  helper = await start();
  assert.equal(helper.state, 'recovery');
  const health = await call(helper, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.status, 'recovery');
  assert.equal(health.json.mode, 'local');
  assert.equal(health.json.recovery.reason, 'missing');
  assert.ok(health.json.recovery.backups.length >= 1);
  assert.equal(health.json.recovery.backupDir, backupDir);
  const latest = health.json.recovery.backups[0];
  assert.match(latest.createdAt, /^20\d\d-/);
  // Nothing else is served, and the guard still applies.
  assert.equal((await call(helper, 'GET', '/api/workspaces')).json.code, 'recovery_needed');
  assert.equal((await fetch(`${base(helper)}/local/restore`, { method: 'POST' })).status, 401);
  assert.ok(!fs.existsSync(path.join(dataDir, 'pgdata', 'PG_VERSION')), 'recovery mode did not create an empty database');

  const restore = await call(helper, 'POST', '/local/restore', {});
  assert.equal(restore.status, 200, restore.text);
  assert.deepEqual({ restored: restore.json.restored, restart: restore.json.restart }, { restored: latest.name, restart: true });
  assert.deepEqual(restore.json.media, { restored: 1, replaced: 0, movedAside: null, missing: 0 }, 'the media file is restored with the database');
  assert.equal(sha(lost), lostHash, 'byte for byte');
  assert.deepEqual(await helper.exit, { code: 75, signal: null }, 'the helper asks to be started again');

  helper = await start();
  assert.equal(helper.state, 'ready');
  await signIn(helper);
  const back = await shotNames(helper);
  assert.equal(back.project, 'Lokal film');
  assert.deepEqual(back.scenes, ['Köket']);
  assert.ok(back.shots.includes('Närbild') && back.shots.includes('Sista tagningen') && back.shots.includes('Mitt i avslutet'), 'the shots from before the shutdown are back');
});

test('a corrupted database (as after a power loss) is reported, not opened; FLIMMER_RECOVERY=1 forces recovery mode', async () => {
  await call(helper, 'POST', '/local/shutdown');
  await helper.exit;
  fs.writeFileSync(path.join(dataDir, 'pgdata', 'global', 'pg_control'), Buffer.alloc(8192, 0x5a));
  helper = await start();
  assert.equal(helper.state, 'recovery');
  const health = await call(helper, 'GET', '/health');
  assert.equal(health.json.recovery.reason, 'open_failed');
  const restore = await call(helper, 'POST', '/local/restore', { name: health.json.recovery.backups[0].name });
  assert.equal(restore.status, 200, restore.text);
  assert.match(path.basename(restore.json.movedAside), /^pgdata\.broken-/);
  assert.ok(fs.existsSync(restore.json.movedAside), 'the broken folder is kept');
  assert.equal((await helper.exit).code, 75);

  helper = await start({ FLIMMER_RECOVERY: '1' });
  assert.equal(helper.state, 'recovery');
  assert.equal((await call(helper, 'GET', '/health')).json.recovery.reason, 'requested');
  helper.child.kill('SIGTERM');
  assert.equal((await helper.exit).code, 0);

  helper = await start();
  await signIn(helper);
  assert.equal((await shotNames(helper)).project, 'Lokal film');
  helper.child.kill('SIGTERM');
  assert.equal((await helper.exit).code, 0);
});

test('a damaged data page of shots: the helper reads every table at start, reports damaged with the table and XX001, and a restore brings it back', async () => {
  // Before this check the helper answered ready on such a folder, and the damage came at the first read of the page.
  const pgDir = path.join(dataDir, 'pgdata');
  const { PGlite } = await import('@electric-sql/pglite');
  const probe = await PGlite.create({ dataDir: pgDir });
  const file = path.join(pgDir, (await probe.query<{ p: string }>(`select pg_relation_filepath('shots') as p`)).rows[0].p);
  await probe.close();
  const fd = fs.openSync(file, 'r+');
  try { fs.writeSync(fd, Buffer.alloc(8192, 0x5a), 0, 8192, 0); } finally { fs.closeSync(fd); }

  helper = await start();
  assert.equal(helper.state, 'recovery', 'not ready: a table cannot be read');
  const health = await call(helper, 'GET', '/health');
  assert.equal(health.json.recovery.reason, 'damaged');
  assert.equal(health.json.recovery.relation, 'public.shots');
  assert.equal(health.json.recovery.sqlstate, 'XX001');
  assert.match(health.json.recovery.message, /cannot be read .*Restore it from a backup\./);
  assert.ok(health.json.recovery.backups.some((b: { intact: boolean }) => b.intact), 'an intact backup to offer');
  assert.equal((await call(helper, 'GET', '/health/ready')).json.code, 'recovery_needed');
  assert.ok(helper.output.join('').includes('[local] database damaged: public.shots cannot be read (XX001'));

  const restore = await call(helper, 'POST', '/local/restore', {});
  assert.equal(restore.status, 200, restore.text);
  assert.ok(fs.existsSync(path.join(restore.json.movedAside, path.relative(pgDir, file))), 'the damaged folder is kept, moved aside');
  assert.equal((await helper.exit).code, 75);
  helper = await start();
  assert.equal(helper.state, 'ready');
  assert.match(helper.output.join(''), /\[db\] read every table: \d+ in \d+ ms, none damaged/);
  await signIn(helper);
  assert.ok((await shotNames(helper)).shots.length > 0, 'the shots are readable again');
  helper.child.kill('SIGTERM');
  assert.equal((await helper.exit).code, 0);
});

test('starting over: reset moves the database aside and the next start is an empty library, without asking again', async () => {
  helper = await start({ FLIMMER_RECOVERY: '1' });
  const reset = await call(helper, 'POST', '/local/reset');
  assert.equal(reset.status, 200, reset.text);
  assert.match(path.basename(reset.json.movedAside), /^pgdata\.broken-/);
  assert.ok(fs.existsSync(path.join(reset.json.movedAside, 'PG_VERSION')), 'the old database is kept');
  assert.equal((await helper.exit).code, 75);
  helper = await start();
  assert.equal(helper.state, 'ready', 'backups exist, but the user chose an empty library');
  await signIn(helper);
  const workspaces = await call(helper, 'GET', '/api/workspaces');
  assert.equal(workspaces.json.data.length, 1);
  assert.equal((await call(helper, 'GET', `/api/projects/${ids.project}`)).status >= 400, true, 'the old project is not in the new library');
  helper.child.kill('SIGTERM');
  assert.equal((await helper.exit).code, 0);
});

test('a helper whose parent dies shuts itself down and releases the folder', async () => {
  // A parent that starts the helper and is then killed, as when the app crashes.
  const log = path.join(root, 'orphan.log');
  const parent = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const out = fs.openSync(${JSON.stringify(log)}, 'a');
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/local/main.ts'], { stdio: ['ignore', out, out], env: process.env });
    console.log(child.pid);
    setInterval(() => {}, 1000);
  `], {
    cwd: SERVER_DIR, stdio: ['ignore', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', FLIMMER_MODE: 'local', DATA_DIR: dataDir, BACKUP_DIR: backupDir, FLIMMER_LOCAL_SECRET: SECRET, PORT: '0' },
  });
  running.add(killAtExit(parent));
  const helperPid = await new Promise<number>((resolve) => parent.stdout!.once('data', (d: Buffer) => resolve(Number(d.toString().trim()))));
  const alive = () => { try { process.kill(helperPid, 0); return true; } catch { return false; } };
  try {
    await until('the orphan-to-be is listening', () => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('"event":"listening"'), 60_000);
    assert.ok(fs.existsSync(path.join(dataDir, 'flimmer.lock')));
    parent.kill('SIGKILL');
    await until('the helper notices and exits', () => !alive(), 15_000);
    assert.ok(fs.readFileSync(log, 'utf8').includes('"reason":"parent gone"'));
    assert.ok(!fs.existsSync(path.join(dataDir, 'flimmer.lock')), 'the lock is released');
  } finally {
    if (alive()) process.kill(helperPid, 'SIGKILL');
  }
});

test('the request log for development: off by default; with the switch file one line per request and upgrade, without query strings or secrets', async () => {
  assert.equal(fs.existsSync(path.join(dataDir, 'requests.log')), false, 'nothing is logged unless asked for');
  const other = tempDir('reqlog');
  const data = path.join(other, 'Local');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'debug-requests'), '');
  const h = await start({ DATA_DIR: data, BACKUP_DIR: path.join(other, 'Backups') });
  try {
    assert.equal((await call(h, 'POST', '/local/session')).status, 200);
    assert.equal((await fetch(`${base(h)}/local/status?token=not-for-the-log`)).status, 401);
    assert.equal((await fetch(`${base(h)}/health`, { headers: { 'X-Flimmer-Secret': SECRET, Origin: 'https://example.com' } })).status, 403);
    fs.mkdirSync(path.join(data, 'uploads', 'user'), { recursive: true });
    fs.writeFileSync(path.join(data, 'uploads', 'user', 'clip.bin'), Buffer.alloc(5000, 7));
    const ranged = await fetch(`${base(h)}/uploads/user/clip.bin?v=1`, { headers: { Cookie: `flimmer_secret=${SECRET}`, Range: 'bytes=0-99' } });
    assert.equal(ranged.status, 206);
    await ranged.arrayBuffer();
    // A WebSocket upgrade with the secret, and one without.
    const upgrade = (headers: Record<string, string>) => new Promise<string>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${h.port}/ws/events?token=tok`, { headers });
      socket.once('unexpected-response', (_req, res) => { resolve(`http ${res.statusCode}`); socket.terminate(); });
      socket.once('open', () => { resolve('open'); socket.terminate(); });
      socket.once('close', (code) => resolve(`closed ${code}`));
      socket.once('error', () => {});
    });
    assert.notEqual(await upgrade({ 'X-Flimmer-Secret': SECRET }), 'http 401');
    assert.equal(await upgrade({}), 'http 401');
    const file = path.join(data, 'requests.log');
    await until('the log lines', () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length >= 6);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.replace(/^\S+ /, '').replace(/ \d+ms$/, ''));
    assert.ok(lines.includes('POST /local/session 200'), lines.join('\n'));
    assert.ok(lines.includes('GET /local/status 401 bad_secret'));
    assert.ok(lines.includes('GET /health 403 web_origin'));
    assert.ok(lines.includes('GET /uploads/user/clip.bin 206 range=bytes=0-99'));
    assert.ok(lines.includes('UPGRADE /ws/events passed'), 'the guard let it through (what the handler then does with the token is its own business)');
    assert.ok(lines.includes('UPGRADE /ws/events 401 bad_secret'));
    assert.equal(lines.filter((l) => l.startsWith('UPGRADE')).length, 2, 'one line per upgrade, however many listeners');
    const whole = fs.readFileSync(file, 'utf8');
    assert.ok(!whole.includes(SECRET) && !whole.includes('not-for-the-log') && !whole.includes('tok') && !whole.includes('?'), 'no secret, no query string');

    // One request that carries something private in every place a request has: the query
    // string, a header, a cookie, the Range header and the path itself. None of it is logged.
    const before = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
    const loud = await fetch(`${base(h)}/api/projects/${SECRET}/x?token=query-private&secret=${SECRET}`, {
      headers: {
        'X-Flimmer-Secret': SECRET, Authorization: 'Bearer header-private', 'X-Custom': 'header-private-2',
        Cookie: `flimmer_secret=${SECRET}; session=cookie-private`, Range: `bytes=0-1, ${SECRET}`,
      },
    });
    await loud.arrayBuffer();
    await until('the loud request\'s line', () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length > before);
    const after = fs.readFileSync(file, 'utf8');
    const last = after.split('\n').filter(Boolean).at(-1)!;
    for (const priv of [SECRET, 'query-private', 'header-private', 'cookie-private', 'flimmer_secret', 'Bearer', 'token=', '?']) {
      assert.ok(!after.includes(priv), `the log contains ${priv === SECRET ? 'the secret' : priv}: ${last.split(SECRET).join('<secret>')}`);
    }
    assert.match(last, /^\S+ GET \/api\/projects\/\[secret\]\/x \d+ \d+ms$/, 'the path with the secret replaced, no Range field for a malformed Range');
  } finally {
    h.child.kill('SIGKILL');
    await h.exit;
    removeDir(other);
  }
});

test('provider keys: the helper has the ones the app passed, says which by name only, writes none of them anywhere, and answers missing_key for the rest', async () => {
  // Not keys: nothing here calls a provider that has one, and no provider would take these.
  const fakeFal = 'native-e2e-not-a-key-fal-0123456789';
  const fakeEleven = 'native-e2e-not-a-key-elevenlabs-0123456789';
  const other = tempDir('keys');
  const data = path.join(other, 'Local');
  // One variable per provider is enough: FAL_KEY alone, as the app passes it.
  const h = await start({ DATA_DIR: data, BACKUP_DIR: path.join(other, 'Backups'), FAL_KEY: fakeFal, ELEVENLABS_API_KEY: fakeEleven });
  try {
    const session = await fetch(`${base(h)}/local/session`, { method: 'POST', headers: { 'X-Flimmer-Secret': SECRET } });
    const own = (await session.json() as any).tokens.accessToken as string;
    const ask = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(base(h) + url, {
        method, headers: { 'X-Flimmer-Secret': SECRET, Authorization: `Bearer ${own}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) };
    };
    const status = await ask('GET', '/local/status');
    assert.deepEqual(status.json.providerKeys, { openrouter: false, fal: true, openai: false, elevenlabs: true, google: false, anthropic: false, xai: false, berget: false, grunden: false, hedra: false });
    assert.ok(!status.text.includes(fakeFal) && !status.text.includes(fakeEleven), 'names and booleans, never a key');

    // A paid route whose provider has no key: the typed error, before anything is sent.
    // (Never a route whose provider has one of the fake keys: that would be a call to the provider.)
    const workspace = (await ask('GET', '/api/workspaces')).json.data[0].id;
    const refused = await ask('POST', '/api/ai/generate', { prompt: 'a test', model: 'google/gemini-2.5-flash-image', width: 1024, height: 1024, numImages: 1, workspaceId: workspace });
    assert.equal(refused.status, 400, refused.text);
    assert.deepEqual(refused.json, { error: 'OpenRouter API key not configured', code: 'missing_key', provider: 'openrouter' });
    const settings = await ask('GET', `/api/workspaces/${workspace}/settings`);
    assert.ok(!settings.text.includes(fakeFal) && !settings.text.includes(fakeEleven), 'the workspace settings do not echo a key');

    // A backup, so that everything the helper writes is on disk; then no file holds a key.
    assert.equal((await ask('POST', '/local/backup')).status, 200);
    const files: string[] = [];
    const walk = (dir: string) => { for (const e of listDir(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f); else if (e.isFile()) files.push(f); } };
    walk(other);
    assert.ok(files.length > 3, 'there were files to look in');
    for (const file of files) {
      const content = fs.readFileSync(file);
      for (const key of [fakeFal, fakeEleven]) assert.equal(content.includes(key), false, `a key is in ${path.relative(other, file)}`);
    }
    const printed = h.output.join('\n');
    assert.ok(!printed.includes(fakeFal) && !printed.includes(fakeEleven), 'the helper prints no key');
  } finally {
    h.child.kill('SIGKILL');
    await h.exit;
    removeDir(other);
  }
});

test('bad configuration from the app is refused with a named error', async () => {
  const short = await start({}, 'too-short');
  const fatal = short.events.find((e) => e.event === 'fatal');
  assert.deepEqual({ code: fatal?.code, message: fatal?.message }, { code: 'config', message: 'FLIMMER_LOCAL_SECRET must be at least 32 characters' });
  assert.equal((await short.exit).code, 78);
  const relative = await start({ DATA_DIR: 'relative/path' });
  assert.match(relative.events.find((e) => e.event === 'fatal')?.message ?? '', /DATA_DIR must be an absolute path/);
  assert.equal((await relative.exit).code, 78);
});

test('the request log stays small: at its limit it becomes requests.log.1 and starts again', async () => {
  const { openRequestLog } = await import('../src/local/request-log.js');
  const dir = tempDir('reqlog-size');
  try {
    assert.equal(openRequestLog(dir), null, 'off without the switch file');
    fs.writeFileSync(path.join(dir, 'debug-requests'), '');
    const log = openRequestLog(dir, 's3cret-s3cret-s3cret-s3cret-s3cret', 2000)!;
    for (let i = 0; i < 200; i++) log(['GET', `/uploads/user/file-${i}.png`, 200, '1ms']);
    log(['GET', '/x/s3cret-s3cret-s3cret-s3cret-s3cret\nINJECTED line', 200]);
    const now = fs.readFileSync(path.join(dir, 'requests.log'), 'utf8');
    const old = fs.readFileSync(path.join(dir, 'requests.log.1'), 'utf8');
    assert.ok(now.length <= 2000 && old.length <= 2000, `${now.length} and ${old.length} bytes`);
    assert.deepEqual(listDir(dir).sort(), ['debug-requests', 'requests.log', 'requests.log.1'], 'never more than one predecessor');
    assert.ok(now.trimEnd().endsWith('GET /x/[secret] INJECTED line 200'), 'the secret is replaced and a line break cannot start a new line');
    // A new logger continues from the file's size.
    const again = openRequestLog(dir, '', 2000)!;
    for (let i = 0; i < 100; i++) again(['GET', `/again/${i}`, 200]);
    assert.ok(fs.statSync(path.join(dir, 'requests.log')).size <= 2000);
  } finally {
    removeDir(dir);
  }
});
