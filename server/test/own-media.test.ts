/**
 * The rule about addresses that come from a client (lib/own-media.ts): a media reference is one
 * of this server's own uploads, and nothing is fetched from an address a client gives. Here:
 * the resolver itself, the form a provider is sent (always bytes), ffmpeg's input guard (also
 * with a real ffmpeg, when there is one), and the check on a custom model's endpoint.
 *
 * No network: `fetch` and the name lookup are replaced, and any use of either fails the test.
 * The routes are tested in `client-addresses-db.test.ts`.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { listDir, tempDir } from './helpers/tmp.js';

const root = tempDir('own-media');
const uploads = path.join(root, 'uploads');
const outside = path.join(root, 'outside');
fs.mkdirSync(path.join(uploads, 'user'), { recursive: true });
fs.mkdirSync(path.join(uploads, '.purge-log'), { recursive: true });
fs.mkdirSync(outside);
Object.assign(process.env, { UPLOADS_DIR: uploads, PUBLIC_URL: 'https://flimmer.example', PORT: '3001', UPLOADS_ORIGINS: 'https://old.example, http://10.1.2.3:8080' });
delete process.env.DATA_DIR; delete process.env.API_URL; delete process.env.FLIMMER_MODE; delete process.env.CUSTOM_MODEL_ALLOW_PRIVATE;

// A real 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
fs.writeFileSync(path.join(uploads, 'user', 'own.png'), PNG);
fs.writeFileSync(path.join(uploads, 'user', 'with space.png'), PNG);
fs.writeFileSync(path.join(uploads, '.purge-log', 'log.png'), PNG);
fs.writeFileSync(path.join(outside, 'secret.png'), PNG);
fs.symlinkSync(path.join(outside, 'secret.png'), path.join(uploads, 'user', 'link.png'));
fs.symlinkSync(outside, path.join(uploads, 'linkdir'));
fs.symlinkSync(path.join(uploads, 'user', 'own.png'), path.join(uploads, 'user', 'inner-link.png'));

const fetched: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any) => { fetched.push(String(input?.url ?? input)); throw new Error('a test tried to fetch'); }) as typeof fetch;

const { ownMediaFile, mediaCaller, ownPictureReference, inlineImage, readOwnMedia, MediaReferenceError, MediaNotFoundError, replaceUploadReachForTests, INLINE_IMAGE_LIMIT, StoredMediaGate } = await import('../src/lib/own-media.js');
const { errorBody } = await import('../src/lib/http-errors.js');
const { uploadsFileForPath } = await import('../src/lib/paths.js');
const { resolveImageUrl } = await import('../src/services/ai/resolve-url.js');
const { loadMediaBytes } = await import('../src/services/safe-media.js');
const { guardedArgs, INPUT_FORMATS } = await import('../src/services/ffmpeg-exec.js');
const { checkOutboundAddress, isPrivateAddress, replaceLookupForTests, EndpointNotAllowedError } = await import('../src/lib/outbound-address.js');

// WHOSE FILE IT IS is the database's (lib/upload-owners.ts; through the real routes and
// registry in test/own-media-access-db.test.ts). Here: `owner` reaches every path, `stranger`
// none, so that what is tested is the resolver's own rules. Every question is recorded.
const asked: string[] = [];
const undoReach = replaceUploadReachForTests(async (urlPath, userId) => { asked.push(`${userId} ${urlPath}`); return userId === 'owner'; });

const looked: string[] = [];
const NAMES: Record<string, string[]> = {
  'models.example': ['93.184.216.34'], 'loopback.example': ['127.0.0.1'], 'both.example': ['93.184.216.34', '10.0.0.7'],
  'six.example': ['::1'], 'metadata.example': ['169.254.169.254'],
};
const restoreLookup = replaceLookupForTests(async (host) => {
  looked.push(host);
  if (!NAMES[host]) throw new Error('ENOTFOUND');
  return NAMES[host].map((address) => ({ address }));
});

after(() => { restoreLookup(); undoReach(); globalThis.fetch = realFetch; });

const reqTo = (host: string, userId = 'owner') => ({ get: (name: string) => (name.toLowerCase() === 'host' ? host : undefined), user: { userId } }) as any;
const caller = mediaCaller(reqTo('192.168.1.20:3001'));
const stranger = mediaCaller(reqTo('192.168.1.20:3001', 'stranger'));

/** What the answer to a missing file is, as a client gets it: the body every refusal by path must equal. */
let missingBody = '';
/** 'accepted', 'not_found' (the one 404, checked to be the same body as a missing file's), or a 400's reason. */
async function outcome(fn: () => Promise<unknown>): Promise<string> {
  try { await fn(); } catch (err) {
    if (err instanceof MediaNotFoundError) {
      assert.equal(err.status, 404);
      assert.equal(err.code, 'not_found');
      const body = JSON.stringify(errorBody(err));
      if (missingBody) assert.equal(body, missingBody, 'the same answer as a file that is not there');
      return 'not_found';
    }
    assert.ok(err instanceof MediaReferenceError, `a typed refusal, not ${err}`);
    assert.equal(err.status, 400);
    assert.equal(err.code, 'media_reference_refused');
    return err.reason;
  }
  return 'accepted';
}
const own = (ref: unknown, who = caller) => outcome(() => ownMediaFile(ref, 'ref', who));

test('a file that is not there is 404 not_found, with the field and nothing else', async () => {
  try { await ownMediaFile('/uploads/user/missing.png', 'ref', caller); assert.fail('accepted'); } catch (err) {
    assert.ok(err instanceof MediaNotFoundError);
    missingBody = JSON.stringify(errorBody(err));
  }
  const body = JSON.parse(missingBody);
  assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'field', 'what']);
  assert.deepEqual([body.code, body.what, body.field], ['not_found', 'media', 'ref']);
  assert.ok(!missingBody.includes('missing.png'), 'the reference is not repeated');
});

test('one of the caller\'s own uploads is accepted, as a path or under the server\'s own addresses, and resolves to the real file', async () => {
  const file = path.join(fs.realpathSync(uploads), 'user', 'own.png');
  for (const ref of [
    '/uploads/user/own.png', 'uploads/user/own.png', '/uploads/user/own.png?v=3#t=1',
    'https://flimmer.example/uploads/user/own.png',          // PUBLIC_URL
    'http://localhost:3001/uploads/user/own.png',            // the port it listens on
    'http://127.0.0.1:3001/uploads/user/own.png',
    'http://192.168.1.20:3001/uploads/user/own.png',         // the host the request came to
    'https://192.168.1.20:3001/uploads/user/own.png',        // … behind a proxy that ends TLS
    'https://old.example/uploads/user/own.png',              // UPLOADS_ORIGINS
    'http://10.1.2.3:8080/uploads/user/own.png',
    // Loopback on ANY port: what the server stored while it wrote absolute addresses, read
    // after it has moved to another port (lib/own-address.ts).
    'http://127.0.0.1/uploads/user/own.png', 'http://127.0.0.1:3002/uploads/user/own.png', 'http://localhost/uploads/user/own.png',
    'http://localhost:9999/uploads/user/own.png', 'http://[::1]/uploads/user/own.png', 'https://localhost:3001/uploads/user/own.png',
  ]) {
    const found = await ownMediaFile(ref, 'ref', caller);
    assert.equal(found.file, file, ref);
    assert.equal(found.url, '/uploads/user/own.png', ref);
  }
  assert.equal((await ownMediaFile('/uploads/user/with%20space.png', 'ref', caller)).url, '/uploads/user/with space.png');
  // A link that stays inside uploads is still the server's own file.
  assert.equal(await own('/uploads/user/inner-link.png'), 'accepted');
  assert.deepEqual((await readOwnMedia('/uploads/user/own.png', 'ref', caller)).data, PNG);
});

test('a file the caller reaches no row of is the same 404, and the disk is not asked about it', async () => {
  const touched: string[] = [];
  const names = ['statSync', 'lstatSync', 'existsSync', 'readFileSync', 'openSync', 'accessSync'] as const;
  const saved = new Map<string, any>();
  const realpath = fs.realpathSync;
  for (const name of names) {
    const real = (fs as any)[name];
    saved.set(name, real);
    (fs as any)[name] = function (this: unknown, target: unknown, ...rest: unknown[]) { if (String(target).includes('own.png')) touched.push(`${name} ${target}`); return real.call(this, target, ...rest); };
  }
  (fs as any).realpathSync = Object.assign(function (this: unknown, target: unknown, ...rest: unknown[]) { if (String(target).includes('own.png')) touched.push(`realpathSync ${target}`); return (realpath as any).call(this, target, ...rest); }, { native: realpath.native });
  asked.length = 0;
  try {
    for (const ref of ['/uploads/user/own.png', 'http://localhost:3001/uploads/user/own.png', '/uploads/user/own.png?v=1']) {
      assert.equal(await own(ref, stranger), 'not_found', ref);
      assert.equal(await outcome(() => readOwnMedia(ref, 'ref', stranger)), 'not_found', ref);
      assert.equal(await outcome(() => ownPictureReference(ref, 'ref', stranger, { inline: true })), 'not_found', ref);
    }
  } finally {
    for (const [name, real] of saved) (fs as any)[name] = real;
    (fs as any).realpathSync = realpath;
  }
  assert.deepEqual(touched, [], 'nothing on disk was looked at for a file that is not the caller\'s');
  assert.ok(asked.length >= 9 && asked.every((q) => q === 'stranger /uploads/user/own.png'), 'the owners were asked, for the decoded path');
});

test('another host, another port of a host that is not loopback, and every address that is not this server\'s are the same 404: nothing is looked up or fetched', async () => {
  // Loopback is an own origin, and still nothing but a file under /uploads/ is taken from it.
  for (const ref of ['http://[::1]:8188/x.png', 'http://localhost:3001/etc/passwd', 'http://127.0.0.1:5432/', 'http://localhost:9999/api/uploads/user/own.png']) {
    assert.equal(await own(ref), 'not_found', ref);
  }
  for (const ref of ['http://localhost:3001/uploads/../outside/secret.png', 'http://localhost:9999/uploads/%2e%2e/outside/secret.png', 'http://127.0.0.1/uploads/user/../../outside/secret.png']) {
    assert.equal(await own(ref), 'not_found', ref);
  }
  assert.equal(await own('http://localhost:3001/uploads/user/link.png'), 'not_found');
  assert.equal(await own('http://localhost:3001/uploads/user/missing.png'), 'not_found');
  for (const ref of [
    'http://user@localhost:3001/uploads/user/own.png', 'http://localhost:3001@evil.test/uploads/user/own.png',
    'http://localhost.evil.test/uploads/user/own.png', 'http://127.0.0.1.evil.test/uploads/user/own.png', 'http://127.0.0.2/uploads/user/own.png',
    'http://10.0.0.5/a.png', 'http://172.16.0.1/a.png', 'http://172.31.255.254/a.png', 'http://192.168.1.1/a.png',
    'http://169.254.169.254/latest/meta-data/', 'http://169.254.10.10/a.png', 'http://loopback.example/uploads/user/own.png',
    'https://example.com/a.png', 'https://example.com/uploads/user/own.png', 'https://redirect.example/uploads/user/own.png',
    'http://192.168.1.20:3002/uploads/user/own.png', 'http://192.168.1.21:3001/uploads/user/own.png',
    'https://flimmer.example:8443/uploads/user/own.png', 'https://user:pw@flimmer.example/uploads/user/own.png',
    'https://flimmer.example.evil.test/uploads/user/own.png', 'https://flimmer.example@evil.test/uploads/user/own.png',
    '//example.com/uploads/user/own.png',
  ]) assert.equal(await own(ref), 'not_found', ref);
  assert.deepEqual([fetched, looked], [[], []]);
});

test('other schemes are the same 404; what is not a reference at all, and data: where inline is not taken, stay a typed 400', async () => {
  for (const ref of [
    'file:///etc/passwd', 'file://localhost/etc/passwd', 'FILE:///etc/passwd', 'ftp://example.com/a.png', 'concat:/etc/passwd|/etc/hosts',
    'subfile,,start,0,end,100,,:/etc/passwd', 'pipe:0', 'tcp://127.0.0.1:5432', 'rtmp://example.com/live', 'gopher://127.0.0.1:6379/_x',
    'javascript:alert(1)', 'crypto:/uploads/user/own.png', 'hls+http://example.com/a.m3u8', `file://${path.join(uploads, 'user', 'own.png')}`,
  ]) assert.equal(await own(ref), 'not_found', ref);
  assert.equal(await own(`data:image/png;base64,${PNG.toString('base64')}`), 'inline_not_accepted');
  for (const ref of [undefined, null, 42, '', {}, ['/uploads/user/own.png'], '/uploads/user/own.png\0.txt', `/uploads/${'a'.repeat(5000)}`]) assert.equal(await own(ref), 'not_a_reference', String(ref).slice(0, 40));
});

test('paths outside uploads, "..", encoded traversal, double slashes, backslashes and hidden files are the same 404', async () => {
  for (const ref of ['/etc/passwd', '/private/etc/hosts', path.join(outside, 'secret.png'), path.join(uploads, 'user', 'own.png'), '/uploadsx/user/own.png', '/uploads', '/uploads/', '/api/uploads/user/own.png', 'user/own.png']) {
    assert.equal(await own(ref), 'not_found', ref);
  }
  for (const ref of [
    '/uploads/../outside/secret.png', '/uploads/user/../../outside/secret.png', '/uploads/user/../user/own.png', '/uploads/./user/own.png',
    '/uploads/%2e%2e/outside/secret.png', '/uploads/%2E%2E/outside/secret.png', '/uploads/..%2foutside%2fsecret.png', '/uploads/user/..%2F..%2Foutside/secret.png',
    '/uploads/user/%2E%2E%2Fuser%2Fown.png', '/uploads/user/%2e%2e/user/own.png',
    '/uploads/.%2e/outside/secret.png', '/uploads/user%2f..%2f..%2foutside%2fsecret.png', '/uploads\\..\\outside\\secret.png', '/uploads/user/..%5c..%5coutside',
    '/uploads//user/own.png', '/uploads/user//own.png', '//uploads/user/own.png', 'https://flimmer.example/uploads/../outside/secret.png', 'https://flimmer.example/uploads/%2e%2e/outside/secret.png',
    'http://localhost:3001/uploads/user/..%2f..%2foutside%2fsecret.png', 'https://flimmer.example\\uploads\\user\\own.png', '/uploads/user/own.png%00.txt',
  ]) assert.equal(await own(ref), 'not_found', ref);
  // Encoded twice is a strange file name, not a way out: there is no such file.
  assert.equal(await own('/uploads/%252e%252e/outside/secret.png'), 'not_found');
  assert.equal(await own('/uploads/%zz/own.png'), 'not_found');
  assert.equal(await own('/uploads/.purge-log/log.png'), 'not_found');
  assert.equal(await own('/uploads/user/.hidden.png'), 'not_found');
  assert.equal(await own('/uploads/user/missing.png'), 'not_found');
  assert.equal(await own('/uploads/user'), 'not_found');   // a folder
  // A query or a fragment is not part of the path: what is before it is what is asked for.
  assert.equal(await own('/uploads/user/missing.png?/uploads/user/own.png'), 'not_found');
  assert.equal(await own('/uploads/user/missing.png#/../own.png'), 'not_found');
});

test('a symbolic link out of uploads is the same 404, also for a caller who owns the path: the file itself, and a folder on the way', async () => {
  assert.equal(await own('/uploads/user/link.png'), 'not_found');
  assert.equal(await own('/uploads/linkdir/secret.png'), 'not_found');
  assert.equal(await own('/uploads/linkdir/not-there-yet.png'), 'not_found');
  // The path helper every stored media URL goes through (render, thumbnails, export) says the same.
  assert.equal(uploadsFileForPath('/uploads/user/link.png'), null);
  assert.equal(uploadsFileForPath('/uploads/linkdir/secret.png'), null);
  assert.equal(uploadsFileForPath('/uploads/linkdir/not-there-yet.png'), null);
  assert.equal(uploadsFileForPath('/uploads/../outside/secret.png'), null);
  assert.ok(uploadsFileForPath('/uploads/user/own.png'));
  assert.ok(uploadsFileForPath('/uploads/generated/not-made-yet.png'), 'a name for a file that is about to be written');
});

test('an inline picture is taken only where asked for, only as a base64 PNG, JPEG, WebP or GIF, and only up to the limit', async () => {
  const uri = `data:image/png;base64,${PNG.toString('base64')}`;
  assert.equal(await ownPictureReference(uri, 'ref', caller, { inline: true }), uri);
  assert.equal(await ownPictureReference(uri, 'ref', stranger, { inline: true }), uri, 'an inline picture is nobody\'s file');
  assert.equal(await outcome(() => ownPictureReference(uri, 'ref', caller)), 'inline_not_accepted');
  assert.equal(await ownPictureReference('https://flimmer.example/uploads/user/own.png', 'ref', caller, { inline: true }), '/uploads/user/own.png');
  assert.deepEqual(inlineImage(uri, 'ref'), { contentType: 'image/png', data: PNG });
  for (const bad of ['data:text/html;base64,PGI+', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png,rawbytes', 'data:image/png;base64,', 'data:image/png;base64,@@@@', 'data:application/octet-stream;base64,AAAA', 'data:,']) {
    assert.equal(await outcome(() => ownPictureReference(bad, 'ref', caller, { inline: true })), 'inline_type', bad);
  }
  const big = `data:image/png;base64,${'A'.repeat(Math.ceil(INLINE_IMAGE_LIMIT / 3) * 4 + 400)}`;
  assert.equal(await outcome(() => ownPictureReference(big, 'ref', caller, { inline: true })), 'inline_too_large');
  assert.equal(INLINE_IMAGE_LIMIT, 20 * 1024 * 1024);
});

test('a caller is made from a signed-in request only', () => {
  assert.throws(() => mediaCaller({ get: () => undefined } as any), (err: any) => err.status === 401 && err.code === 'unauthenticated');
});

test('a provider is sent bytes, never an address: what does not resolve to an upload throws, and nothing is fetched', async () => {
  const uri = `data:image/png;base64,${PNG.toString('base64')}`;
  assert.equal(await resolveImageUrl(uri), uri);
  for (const ref of ['/uploads/user/own.png', 'http://localhost:3001/uploads/user/own.png', 'https://a-former-address.example/uploads/user/own.png']) {
    assert.match(await resolveImageUrl(ref), /^data:image\/jpeg;base64,/, ref);   // a stored media URL may carry a former address: it is read from disk
  }
  for (const ref of ['https://example.com/a.png', 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd', '/etc/passwd', '/uploads/../outside/secret.png', '/uploads/user/link.png', '/uploads/user/missing.png', 'data:text/html;base64,PGI+']) {
    await assert.rejects(resolveImageUrl(ref), (err: any) => err instanceof MediaReferenceError && err.status === 400, ref);
  }
  // What the storyboard PDF, and every reader of a stored thumbnail, gets: uploads or nothing.
  // For a user who reaches the files (the gate); the paths decide the rest.
  const reader = mediaCaller({ get: () => undefined, user: { userId: 'owner' } } as any);
  const gated = async (ref: string) => loadMediaBytes(ref, await StoredMediaGate.of(reader, ref));
  assert.deepEqual((await gated('/uploads/user/own.png'))?.data, PNG);
  for (const ref of ['https://example.com/a.png', 'http://127.0.0.1:9/a.png', 'http://loopback.example/a.png', 'file:///etc/passwd', '/uploads/user/link.png', '/uploads/linkdir/secret.png']) {
    assert.equal(await gated(ref), null, ref);
  }
  assert.deepEqual([fetched, looked], [[], []]);
});

// MARK: - ffmpeg

test('every file input of ffmpeg and ffprobe is guarded: files only, and no format that is a list of other files', () => {
  const guard = ['-protocol_whitelist', 'file', '-format_whitelist', INPUT_FORMATS];
  assert.deepEqual(guardedArgs('ffprobe', ['-v', 'error', '/a.mp4']), [...guard, '-v', 'error', '/a.mp4']);
  assert.deepEqual(guardedArgs('ffmpeg', ['-y', '-i', '/a.mp4', '-ss', 1, '-t', 2, '/out.mp4']), ['-y', ...guard, '-i', '/a.mp4', '-ss', '1', '-t', '2', '/out.mp4']);
  // The render: stills, a black stretch the server draws itself (lavfi: a filter, not a file), videos, sound.
  assert.deepEqual(
    guardedArgs('ffmpeg', ['-y', '-loop', '1', '-t', '2', '-i', '/a.png', '-f', 'lavfi', '-t', '1', '-i', 'color=c=black', '-i', '/b.mp4', '-i', '/c.wav', '-filter_complex', 'x', '/out.mp4']),
    ['-y', '-loop', '1', '-t', '2', ...guard, '-i', '/a.png', '-f', 'lavfi', '-t', '1', '-i', 'color=c=black', ...guard, '-i', '/b.mp4', ...guard, '-i', '/c.wav', '-filter_complex', 'x', '/out.mp4'],
  );
  const formats = INPUT_FORMATS.split(',');
  for (const list of ['concat', 'hls', 'applehttp', 'dash', 'imf', 'sdp', 'rtsp', 'rtp', 'lavfi', 'tedcaptions', 'ffmetadata', 'mpjpeg']) assert.ok(!formats.includes(list), list);
  for (const real of ['mov', 'mp4', 'matroska', 'webm', 'wav', 'mp3', 'image2', 'png_pipe', 'jpeg_pipe', 'gif']) assert.ok(formats.includes(real), real);
});

test('no ffmpeg or ffprobe is started anywhere but through the guard', () => {
  const src = path.resolve(import.meta.dirname, '..', 'src');
  const offenders: string[] = [];
  let starts = 0;
  const walk = (dir: string) => {
    for (const entry of listDir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.ts')) continue;
      const text = fs.readFileSync(full, 'utf8');
      // Every start of the media programs names `mediaBinary(`; each such call must be guarded,
      // except in the two files that only ask ffmpeg what it has (no input at all).
      const rel = path.relative(src, full);
      if (rel === path.join('services', 'ffmpeg-exec.ts') || rel === path.join('lib', 'ffmpeg-caps.ts')) continue;
      for (const match of text.matchAll(/(?:spawn|spawnSync|execFile|execFileSync)\(\s*(?:mediaBinary\([^)]*\)|ffprobe|ffmpeg)\s*,\s*([^\n]*)/g)) {
        starts += 1;
        if (!match[1].startsWith('guardedArgs(')) offenders.push(`${rel}: ${match[0].slice(0, 80)}`);
      }
    }
  };
  walk(src);
  assert.deepEqual(offenders, []);
  assert.ok(starts >= 4, `the render, its probe, the thumbnail and the export probe were looked at (${starts})`);
});

const FFMPEG = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH?.trim() || 'ffprobe';
const noFfmpeg = spawnSync(FFMPEG, ['-version']).status !== 0 || spawnSync(FFPROBE, ['-version']).status !== 0 ? 'no ffmpeg/ffprobe on this machine' : false;

test('a real ffmpeg with the guard: a playlist or a concat script under a media name is refused, a real file is read', { skip: noFfmpeg }, () => {
  const dir = tempDir('own-media-ffmpeg');
  // A real WAV: a tenth of a second of silence.
  const samples = Buffer.alloc(4410 * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples.length, 4); header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(44100, 24); header.writeUInt32LE(88200, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(samples.length, 40);
  const wav = path.join(dir, 'real.wav');
  fs.writeFileSync(wav, Buffer.concat([header, samples]));
  const png = path.join(dir, 'real.png');
  fs.writeFileSync(png, PNG);

  // Lists of other files, under media names (the name an upload is stored under is no proof).
  const concat = path.join(dir, 'crafted-concat.mp4');
  fs.writeFileSync(concat, `ffconcat version 1.0\nfile 'real.wav'\nfile 'real.wav'\n`);
  const hls = path.join(dir, 'crafted-playlist.mp3');
  fs.writeFileSync(hls, `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nreal.wav\n#EXTINF:1.0,\nhttp://127.0.0.1:9/never.ts\n#EXT-X-ENDLIST\n`);
  const hlsNamed = path.join(dir, 'crafted.m3u8');
  fs.copyFileSync(hls, hlsNamed);

  const probe = (file: string, guarded = true) => spawnSync(FFPROBE, guarded ? guardedArgs('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name', '-of', 'default=nw=1:nk=1', file]) : ['-v', 'error', '-show_entries', 'format=format_name', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8', timeout: 20000 });
  const convert = (file: string, out: string) => spawnSync(FFMPEG, guardedArgs('ffmpeg', ['-y', '-v', 'error', '-i', file, '-c:a', 'pcm_s16le', path.join(dir, out)]), { encoding: 'utf8', timeout: 20000 });

  assert.equal(probe(wav).status, 0, probe(wav).stderr);
  assert.match(probe(wav).stdout, /wav/);
  assert.equal(probe(png).status, 0, probe(png).stderr);
  assert.equal(convert(wav, 'out.wav').status, 0);
  assert.ok(fs.statSync(path.join(dir, 'out.wav')).size > 44);

  for (const crafted of [concat, hls, hlsNamed]) {
    assert.notEqual(probe(crafted).status, 0, `ffprobe opened ${path.basename(crafted)}`);
    const run = convert(crafted, `from-${path.basename(crafted)}.wav`);
    assert.notEqual(run.status, 0, `ffmpeg converted ${path.basename(crafted)}`);
    assert.ok(!fs.existsSync(path.join(dir, `from-${path.basename(crafted)}.wav`)) || fs.statSync(path.join(dir, `from-${path.basename(crafted)}.wav`)).size <= 78, 'nothing of the listed file came out');
  }
  // The same concat script WITHOUT the guard is read as a list, when this ffmpeg has that format:
  // the guard is what refuses it, not the test file being broken.
  if (/ concat /.test(spawnSync(FFMPEG, ['-hide_banner', '-demuxers'], { encoding: 'utf8' }).stdout)) {
    assert.match(probe(concat, false).stdout, /concat/);
  }
  // Protocols by name are refused too, were one ever to reach ffmpeg.
  for (const address of [`concat:${wav}|${wav}`, `subfile,,start,0,end,44,,:${wav}`, 'http://127.0.0.1:9/a.wav', `crypto:${wav}`]) {
    assert.notEqual(convert(address, 'never.wav').status, 0, address);
  }
});

// MARK: - A custom model's endpoint

test('a custom model\'s endpoint may not be this machine or a private network, by address or by what its name resolves to', async () => {
  for (const ip of ['127.0.0.1', '127.8.9.10', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '192.169.0.1', '169.253.1.1', '2606:4700::1111', '::ffff:5db8:d822']) assert.equal(isPrivateAddress(ip), false, ip);

  const refused = async (address: string) => {
    try { await checkOutboundAddress(address); } catch (err) {
      assert.ok(err instanceof EndpointNotAllowedError, String(err));
      assert.equal(err.status, 400); assert.equal(err.code, 'endpoint_not_allowed');
      return err.reason;
    }
    return 'allowed';
  };
  for (const address of [
    'http://127.0.0.1:11434/v1', 'http://localhost:1234/v1', 'http://sub.localhost/v1', 'http://[::1]:8000/v1', 'http://10.0.0.5/v1', 'http://172.16.3.4/v1',
    'http://192.168.1.10:8080/v1', 'http://169.254.169.254/latest/meta-data', 'http://0.0.0.0/v1', 'http://0x7f.1/v1', 'http://2130706433/v1', 'http://[::ffff:127.0.0.1]/v1',
    'https://loopback.example/v1', 'https://both.example/v1', 'https://six.example/v1', 'https://metadata.example/v1',
  ]) assert.equal(await refused(address), 'private_address', address);
  assert.equal(await refused('https://nowhere.example/v1'), 'unresolvable');
  assert.equal(await refused('ftp://models.example/v1'), 'not_http');
  assert.equal(await refused('file:///etc/passwd'), 'not_http');
  assert.equal(await refused('https://user:pw@models.example/v1'), 'credentials');
  assert.equal(await refused('https://models.example/v1'), 'allowed');
  assert.equal(await refused('https://93.184.216.34/v1'), 'allowed');

  // The operator's switch, and a local helper (the user is the operator there).
  process.env.CUSTOM_MODEL_ALLOW_PRIVATE = 'true';
  try {
    assert.equal(await refused('http://127.0.0.1:11434/v1'), 'allowed');
    assert.equal(await refused('file:///etc/passwd'), 'not_http', 'still an http(s) address');
  } finally { delete process.env.CUSTOM_MODEL_ALLOW_PRIVATE; }
  assert.deepEqual(fetched, []);
});
