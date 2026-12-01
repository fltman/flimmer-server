/**
 * The local helper's request guard (src/local/security.ts) and folder lock (src/local/lock.ts),
 * without a server: who gets in, and who holds the data folder.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isMediaPath, makeLocalGuard, sameSecret } from '../src/local/security.js';
import { acquireLock, isStale, LockedError, LOCK_FILE, pidAlive } from '../src/local/lock.js';
import { loadOrCreateSecrets } from '../src/local/env.js';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

const SECRET = 's'.repeat(64);
const check = makeLocalGuard(SECRET, () => 5123);
const req = (method: string, url: string, headers: Record<string, string>) => ({ method, url, headers });
const host = { host: '127.0.0.1:5123' };

test('a request needs the right Host and the secret in X-Flimmer-Secret', () => {
  assert.deepEqual(check(req('GET', '/health', { ...host, 'x-flimmer-secret': SECRET })), { ok: true });
  assert.deepEqual(check(req('POST', '/api/projects', { host: 'localhost:5123', 'x-flimmer-secret': SECRET })), { ok: true });
  const none = check(req('GET', '/health', host));
  assert.deepEqual(none, { ok: false, status: 401, error: 'Missing or wrong local secret', code: 'bad_secret' });
  assert.equal(check(req('GET', '/health', { ...host, 'x-flimmer-secret': 's'.repeat(63) + 'x' })).ok, false);
  assert.equal(check(req('GET', '/health', { ...host, 'x-flimmer-secret': '' })).ok, false);
});

test('a wrong Host is refused even with the secret (DNS rebinding, another port, no Host)', () => {
  for (const h of ['evil.example:5123', '127.0.0.1:5124', '127.0.0.1', 'localhost', '192.168.1.5:5123', '']) {
    const verdict = check(req('GET', '/health', { host: h, 'x-flimmer-secret': SECRET }));
    assert.deepEqual(verdict, { ok: false, status: 403, error: 'Unexpected Host header', code: 'bad_host' }, h);
  }
  assert.equal(check(req('GET', '/health', { 'x-flimmer-secret': SECRET })).ok, false);
});

// MARK: - The cookie exception (docs/STANDALONE.md, "Network"): one test per condition

const cookie = { ...host, cookie: `other=1; flimmer_secret=${SECRET}; x=y` };
const header = { ...host, 'x-flimmer-secret': SECRET };
const refused = (code: string, status: number) => (verdict: ReturnType<typeof check>, what: string) => {
  assert.equal(verdict.ok, false, what);
  if (!verdict.ok) assert.deepEqual([verdict.status, verdict.code], [status, code], what);
};
const noSecret = refused('bad_secret', 401);
const webPage = refused('web_origin', 403);
const badHost = refused('bad_host', 403);

test('cookie, the positive case: GET and HEAD of the two media routes', () => {
  for (const [method, url] of [
    ['GET', '/uploads/audio/a.wav'], ['HEAD', '/uploads/generated/a.mp4'], ['get', '/uploads/a.png'],
    ['GET', '/uploads/user/min%20bild%20%C3%A5.png'], ['GET', '/uploads/thumbs/x.webp?v=2'], ['GET', '/uploads/a.b/..c/d..png'],
    ['GET', '/api/assets/123/file'], ['HEAD', '/api/assets/0b9c2f6e-2b1c-4c4e-9a59-0d6a3f0f3c11/file'], ['GET', '/api/assets/123/file?x=1'],
  ]) {
    assert.deepEqual(check(req(method, url, cookie)), { ok: true }, `${method} ${url}`);
  }
  // The cookie's value is compared like the header's.
  noSecret(check(req('GET', '/uploads/a.png', { ...host, cookie: 'flimmer_secret=wrong' })), 'a wrong cookie');
  noSecret(check(req('GET', '/uploads/a.png', { ...host, cookie: `flimmer_secretx=${SECRET}` })), 'another cookie name');
  noSecret(check(req('GET', '/uploads/a.png', { ...host, cookie: `x=flimmer_secret=${SECRET}` })), 'the name inside another value');
});

test('cookie, condition 1a: only GET and HEAD', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT', 'PROPFIND', '']) {
    noSecret(check(req(method, '/uploads/audio/a.wav', cookie)), `${method} /uploads`);
    noSecret(check(req(method, '/api/assets/123/file', cookie)), `${method} /api/assets/…/file`);
  }
  noSecret(check({ url: '/uploads/a.png', headers: cookie } as any), 'no method at all');
  assert.equal(check(req('DELETE', '/uploads/audio/a.wav', header)).ok, true, 'the header is not limited this way');
});

test('cookie, condition 1b: only the two media routes, whatever the path is dressed up as', () => {
  const others = [
    // Other routes.
    '/', '/health', '/api/projects', '/api/workspaces', '/local/status', '/local/session', '/local/backups', '/local/shutdown',
    '/manual/', '/ws/events', '/api/assets', '/api/assets/', '/api/assets/123', '/api/assets/123/thumbnail',
    '/api/assets/123/files', '/api/assets/123/file/', '/api/assets/123/file/extra', '/api/assets/123/versions/1/file',
    '/api/assets//file', '/api/assets/a/b/file', '/api/assetsX/123/file', '/xapi/assets/123/file',
    // A prefix that only looks like the route.
    '/uploads', '/uploadsX', '/uploadsX/a.png', '/uploads.bak/a.png', '/uploads/', '/xuploads/a.png', 'uploads/a.png',
    // Dot segments, plain and encoded.
    '/uploads/../api/projects', '/uploads/..', '/uploads/a/../../local/status', '/uploads/./a.png', '/uploads/a/.',
    '/uploads/%2e%2e/api/projects', '/uploads/%2E%2E/api/projects', '/uploads/.%2e/api/projects', '/uploads/%2e/a.png',
    '/api/assets/../projects/file', '/api/assets/%2e%2e/file', '/api/assets/123/../../projects',
    // Encoded and doubled slashes, backslashes, double encoding, a NUL.
    '/uploads%2fa.png', '/uploads/..%2fapi%2fprojects', '/uploads/a%2F..%2F..%2Flocal%2Fstatus', '/uploads//a.png', '//uploads/a.png',
    '/uploads/a//b.png', '/uploads\\a.png', '/uploads/..\\api\\projects', '/uploads/%5c..%5capi', '/uploads/%252e%252e/api/projects',
    '/uploads/a%00.png', '/api/assets/123%2ffile', '/api/assets/123/file%2f..%2f..%2fprojects', '/api%2fassets/123/file',
    // Case: the server's router ignores it, the exception does not.
    '/Uploads/a.png', '/UPLOADS/a.png', '/uploadS/a.png', '/API/assets/123/file', '/api/Assets/123/file', '/api/assets/123/FILE',
    // A query string or fragment that names a media route does not make the path one.
    '/api/projects?x=/uploads/a.png', '/health?/uploads/a.png', '/api/assets/?x=/file', '/api/assets?/123/file',
    '/api/projects#/uploads/a.png', '/local/status?a=/api/assets/123/file', '/api/assets/123?/file',
    // An absolute-form request target.
    'http://127.0.0.1:5123/uploads/a.png', 'http://evil.example/uploads/a.png',
  ];
  for (const url of others) {
    noSecret(check(req('GET', url, cookie)), `GET ${url}`);
    noSecret(check(req('HEAD', url, cookie)), `HEAD ${url}`);
    assert.equal(isMediaPath(url), false, url);
  }
});

test('cookie, condition 2: the Host check holds for cookie requests too', () => {
  for (const h of ['evil.example:5123', '127.0.0.1:5124', '127.0.0.1', 'localhost', '192.168.1.5:5123', '[::1]:5123', '']) {
    badHost(check(req('GET', '/uploads/a.png', { host: h, cookie: `flimmer_secret=${SECRET}` })), `Host ${h}`);
    badHost(check(req('GET', '/api/assets/1/file', { host: h, cookie: `flimmer_secret=${SECRET}` })), `Host ${h}`);
  }
  badHost(check(req('GET', '/uploads/a.png', { cookie: `flimmer_secret=${SECRET}` })), 'no Host');
  assert.equal(check(req('GET', '/uploads/a.png', { host: 'LOCALHOST:5123', cookie: `flimmer_secret=${SECRET}` })).ok, true);
});

test('condition 3: Origin, or Sec-Fetch-Site other than none, is refused with a valid secret, on media and everywhere else', () => {
  const pageHeaders: Record<string, string>[] = [
    { origin: 'https://evil.example' }, { origin: 'http://127.0.0.1:5123' }, { origin: 'http://localhost:5123' },
    { origin: 'null' }, { origin: '' }, { origin: 'file://' },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-site': 'Cross-Site' }, { 'sec-fetch-site': '' }, { 'sec-fetch-site': 'nonsense' },
    { origin: 'https://evil.example', 'sec-fetch-site': 'none' },
  ];
  for (const page of pageHeaders) {
    const what = JSON.stringify(page);
    // Media, with the cookie.
    webPage(check(req('GET', '/uploads/a.png', { ...cookie, ...page })), `cookie, /uploads, ${what}`);
    webPage(check(req('HEAD', '/api/assets/1/file', { ...cookie, ...page })), `cookie, asset file, ${what}`);
    // Media and the API, with the header: a web page gets nowhere even with the secret.
    webPage(check(req('GET', '/uploads/a.png', { ...header, ...page })), `header, /uploads, ${what}`);
    webPage(check(req('GET', '/api/projects', { ...header, ...page })), `header, API, ${what}`);
    webPage(check(req('POST', '/local/shutdown', { ...header, ...page })), `header, /local, ${what}`);
    webPage(check(req('GET', '/ws/events', { ...header, ...page, upgrade: 'websocket' })), `header, WebSocket upgrade, ${what}`);
    // And both at once.
    webPage(check(req('GET', '/uploads/a.png', { ...header, cookie: cookie.cookie, ...page })), `both, ${what}`);
  }
  // What the app's own client sends: no Origin; `Sec-Fetch-Site: none` (a user-initiated load) is allowed.
  assert.deepEqual(check(req('GET', '/uploads/a.png', { ...cookie, 'sec-fetch-site': 'none' })), { ok: true });
  assert.deepEqual(check(req('GET', '/api/projects', { ...header, 'sec-fetch-site': ' None ' })), { ok: true });
  // A wrong Host is still reported first.
  badHost(check(req('GET', '/uploads/a.png', { host: 'evil.example:5123', origin: 'https://evil.example', cookie: cookie.cookie })), 'Host before Origin');
});

test('the headers siblings send grant nothing: X-Sibling, agent headers, a bearer token', () => {
  for (const sibling of ['jammer', 'glimmer', 'flimmer']) {
    const headers = { ...host, 'x-sibling': sibling, 'x-flimmer-agent': '1', 'x-jammer-agent': '1', 'x-glimmer-agent': '1', authorization: 'Bearer some.session.token' };
    for (const [method, url] of [['GET', '/health'], ['GET', '/api/projects'], ['POST', '/api/assets/upload'], ['GET', '/uploads/audio/a.wav'],
      ['HEAD', '/uploads/audio/a.wav'], ['GET', '/api/assets/123/file'], ['POST', '/local/session'], ['GET', '/local/backups']]) {
      noSecret(check(req(method, url, headers)), `${sibling}: ${method} ${url}`);
      noSecret(check(req(method, url, { ...headers, 'x-flimmer-secret': sibling })), `${sibling} as the secret: ${method} ${url}`);
    }
  }
});

test('secrets are compared whole', () => {
  assert.equal(sameSecret(SECRET, SECRET), true);
  assert.equal(sameSecret(SECRET.slice(1), SECRET), false);
  assert.equal(sameSecret(undefined, SECRET), false);
});

const tmp = () => tempDir('lock');

test('the lock: one holder per folder, a clear error for the second, free again after release', async () => {
  const dir = tmp();
  try {
    const first = await acquireLock(dir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8')).pid, process.pid);
    assert.equal(fs.statSync(path.join(dir, LOCK_FILE)).mode & 0o777, 0o600);
    await assert.rejects(acquireLock(dir), (err: unknown) => {
      assert.ok(err instanceof LockedError);
      assert.equal(err.pid, process.pid);
      assert.match(err.message, /Another Flimmer helper \(pid \d+\) is already using this data folder/);
      return true;
    });
    first.release();
    assert.equal(fs.existsSync(path.join(dir, LOCK_FILE)), false);
    const second = await acquireLock(dir);
    second.release();
    first.release(); // releasing twice, or after someone else took it, removes nothing
  } finally { removeDir(dir); }
});

test('a lock left by a process that no longer exists is stale and is taken over', async () => {
  const dir = tmp();
  try {
    const child = spawn(process.execPath, ['-e', '0']);
    const deadPid = child.pid!;
    await new Promise((r) => child.once('exit', r));
    assert.equal(pidAlive(deadPid), false);
    fs.writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ pid: deadPid, token: 'old', startedAt: new Date().toISOString() }));
    const lock = await acquireLock(dir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8')).pid, process.pid);
    lock.release();
  } finally { removeDir(dir); }
});

test('staleness: a live pid with a fresh heartbeat holds; an old heartbeat or a dead pid does not', () => {
  const now = Date.now();
  const live = { pid: process.pid, token: 't', startedAt: '' };
  assert.equal(isStale({ content: live, mtimeMs: now - 1_000 }, now), false);
  assert.equal(isStale({ content: live, mtimeMs: now - 9 * 60_000 }, now), false, 'a helper busy for minutes still holds');
  assert.equal(isStale({ content: live, mtimeMs: now - 11 * 60_000 }, now), true, 'no heartbeat for over ten minutes: a reused pid');
  assert.equal(isStale({ content: null, mtimeMs: now - 500 }, now), false, 'a lock being written right now');
  assert.equal(isStale({ content: null, mtimeMs: now - 5_000 }, now), true, 'unreadable for seconds: garbage');
});

test('the token secrets are generated once, kept with 0600, and reused', () => {
  const dir = tmp();
  try {
    const first = loadOrCreateSecrets(dir);
    assert.equal(first.jwtSecret.length, 96);
    assert.notEqual(first.jwtSecret, first.jwtRefreshSecret);
    const file = path.join(dir, 'secrets.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(loadOrCreateSecrets(dir), first);
    fs.chmodSync(file, 0o644);
    loadOrCreateSecrets(dir);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'permissions are tightened again');
    fs.writeFileSync(file, '{"jwtSecret":"short"}');
    const replaced = loadOrCreateSecrets(dir);
    assert.notEqual(replaced.jwtSecret, first.jwtSecret, 'an unusable file is replaced');
    assert.deepEqual(listDir(dir), ['secrets.json'], 'no temporary file left');
  } finally { removeDir(dir); }
});
