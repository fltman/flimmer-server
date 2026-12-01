/**
 * `/uploads` NEEDS A SESSION AND A ROW THE USER REACHES (middleware/uploads-access.ts),
 * and a share link's thumbnails are signed for one path and one hour (lib/media-signature.ts).
 *
 * Two workspaces with real files, on the real database (PGlite), through the guard and the
 * static handler mounted as index.ts mounts them in server mode, the real auth routes (the
 * media cookie) and share routes, and an ordinary API route behind `requireAuth`:
 *
 *  - no session: 401, the same answer for a file that is there and one that is not, for GET,
 *    HEAD, `If-None-Match` (never a 304) and `Range` (never a 206); `?token=` is never read;
 *  - an outsider (another workspace; an editor of the workspace outside the project): 404, byte
 *    for byte the answer for a file that is not there, also with the file's own ETag and a
 *    Range, and the disk was not asked about the file (every `fs` reader is watched);
 *  - the owner and a member, by Bearer and by the media cookie: 200, Range 206, ETag 304,
 *    `Cache-Control: private, no-cache`, no CORS headers;
 *  - the media token is no session: every API route refuses it (and the cookie never holds an
 *    access token);
 *  - a member taken out of the project: 404 on the very next request, the owners cached;
 *  - the path attacks (`..`, `%2e%2e`, double slashes, a backslash, a hidden name, a link out
 *    of uploads that a row names, script-chat attachments): the missing file's 404;
 *  - the paths that carry their project (a preset export, a render), the old absolute form, a
 *    canvas (JSON) that alone names a file;
 *  - the share link's page lists its pictures signed; a valid signature is the file without a
 *    session; expired, altered or for another path is the same 404;
 *  - `POST /api/auth/media-cookie`: the cookie's attributes, `Secure` only over https (TLS on the
 *    server's socket, or `X-Forwarded-Proto: https` from the proxy `TRUST_PROXY` names; a LAN
 *    address or localhost over http gets no `Secure`, and a sender that is not the proxy cannot
 *    make the header count), and its expiry is the access token's;
 *  - `GET /api/assets/:id/file` keeps working for whoever reaches the asset, and only for them;
 *  - POST to `/uploads`: 405, the same for every path.
 *
 * Local mode is not mounted here: test/local-helper.test.ts runs the real helper, whose media
 * is served with the secret cookie alone, as before (and the last test reads index.ts).
 *
 * No provider is mounted and the network is forbidden (helpers/no-network). Needs a SEPARATE
 * test database (never `videoproducer`); with DB_DRIVER=pglite it is the embedded one.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { removeDir, tempDir } from './helpers/tmp.js';
import { testTls } from './helpers/test-tls.js';
import { forbidNetwork } from './helpers/no-network.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  // The share thumbnails' key: a fixed one for the tests.
  MEDIA_SIGNING_SECRET: 'test-media-signing-secret-'.padEnd(64, 'x'),
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'PUBLIC_URL', 'API_URL', 'UPLOADS_ORIGINS', 'PORT']) delete process.env[name];
const cwd = tempDir('uploads-access-test');
const outside = tempDir('uploads-access-outside');
process.chdir(cwd);
const network = forbidNetwork();

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, and, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken, generateMediaToken } = await import('../src/middleware/auth.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { uploadsAccess, assetFileAccess } = await import('../src/middleware/uploads-access.js');
const { uploadsStatic } = await import('../src/lib/uploads-static.js');
const { UPLOADS_ROOT } = await import('../src/lib/paths.js');
const { signMediaPath, SIGNED_MEDIA_SECONDS } = await import('../src/lib/media-signature.js');
const { cachedUploadOwnerCount, forgetUploadOwners } = await import('../src/lib/upload-owners.js');
const { default: authRoutes } = await import('../src/routes/auth.js');
const { default: shareRoutes } = await import('../src/routes/share.js');
const { applyTrustProxy } = await import('../src/lib/trust-proxy.js');

// MARK: - Files

const uploads = UPLOADS_ROOT;   // `uploads/` in the test's own working directory
for (const dir of ['user', 'generated', 'script-chat-attachments']) fs.mkdirSync(path.join(uploads, dir), { recursive: true });
const name = (ext: string) => `${randomUUID()}.${ext}`;
const files = {
  aPng: name('png'), aFilm: name('mp4'), aCanvasOnly: name('png'), aOld: name('png'), bPng: name('png'),
  link: name('png'), chat: name('png'),
};
const at = (file: string) => `/uploads/user/${file}`;
const FILM = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz'.repeat(40));
fs.writeFileSync(path.join(uploads, 'user', files.aPng), 'ALICE-PNG');
fs.writeFileSync(path.join(uploads, 'user', files.aFilm), FILM);
fs.writeFileSync(path.join(uploads, 'user', files.aCanvasOnly), 'ALICE-CANVAS');
fs.writeFileSync(path.join(uploads, 'user', files.aOld), 'ALICE-OLD');
fs.writeFileSync(path.join(uploads, 'user', files.bPng), 'BOB-PNG');
fs.writeFileSync(path.join(uploads, 'script-chat-attachments', files.chat), 'CHAT');
fs.writeFileSync(path.join(outside, 'secret.png'), 'OUTSIDE');
fs.symlinkSync(path.join(outside, 'secret.png'), path.join(uploads, 'user', files.link));

// MARK: - The disk, watched: who asks about Alice's files

const watched = [files.aPng, files.aFilm, files.aCanvasOnly, files.aOld, files.link, files.chat, 'secret.png', 'exports', '_render_'];
const touched: string[] = [];
const FS_READERS = ['readFileSync', 'readFile', 'statSync', 'stat', 'lstatSync', 'lstat', 'realpathSync', 'realpath', 'openSync', 'open',
  'existsSync', 'exists', 'accessSync', 'access', 'createReadStream', 'readlinkSync'] as const;
const PROMISE_READERS = ['readFile', 'stat', 'lstat', 'realpath', 'open', 'access', 'readlink'] as const;
function watchDisk(): () => void {
  const note = (target: unknown) => {
    const text = typeof target === 'string' ? target : target instanceof URL ? target.pathname : Buffer.isBuffer(target) ? target.toString() : '';
    if (watched.some((w) => text.includes(w))) touched.push(text);
  };
  const undo: (() => void)[] = [];
  const wrap = (holder: any, key: string) => {
    const real = holder[key];
    if (typeof real !== 'function') return;
    const wrapped: any = function (this: unknown, ...args: unknown[]) { note(args[0]); return real.apply(this, args); };
    if (typeof real.native === 'function') wrapped.native = function (this: unknown, ...args: unknown[]) { note(args[0]); return real.native.apply(this, args); };
    holder[key] = wrapped;
    undo.push(() => { holder[key] = real; });
  };
  for (const key of FS_READERS) wrap(fs, key);
  for (const key of PROMISE_READERS) wrap(fs.promises, key);
  syncBuiltinESMExports();
  return () => { for (const u of undo.reverse()) u(); syncBuiltinESMExports(); };
}

// MARK: - Fixture: Alice owns A and its project; Carol is an editor of A outside it; Erin an editor in it; Bob owns B

const run = randomUUID().slice(0, 8);
const U = { alice: randomUUID(), bob: randomUUID(), carol: randomUUID(), erin: randomUUID() };
type Person = keyof typeof U;
const W = { a: randomUUID(), b: randomUUID() };
const P = { a: randomUUID(), b: randomUUID() };
const exportPath = `/uploads/exports/${P.a}/${Date.now()}-abcdefgh-film.fcpxml`;
const renderPath = `/uploads/generated/${P.a}_render_${randomUUID()}.mp4`;
const assetIds = { aPng: randomUUID(), bPng: randomUUID() };
const shareToken = `share-${randomUUID()}`;
const email = (p: Person) => `${p}-${run}@uploads-access.test`;
const access = (p: Person) => generateAccessToken({ userId: U[p], email: email(p) });
/** A media token for the cookie, until the access token's expiry (24 h). */
const media = (p: Person) => generateMediaToken({ userId: U[p], email: email(p) }, Math.floor(Date.now() / 1000) + 24 * 3600);
const bearer = (p: Person) => ({ Authorization: `Bearer ${access(p)}` });
const cookie = (p: Person) => ({ Cookie: `flimmer_media=${media(p)}` });

let port = 0;
let server: http.Server | undefined;
// The same app over TLS (test/helpers/test-tls.ts: an authority and `models.example`, made for
// this run and kept in memory only).
const TLS = testTls();
let tlsPort = 0;
let tlsServer: https.Server | undefined;
let app: ReturnType<typeof express> | undefined;

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer; text: string; json: any; fingerprint: string }
/** A request with the target exactly as written (no URL folding of `..`), and the answer's fingerprint: status, headers but the date, body. */
function raw(method: string, target: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        const lines = Object.entries(res.headers).filter(([k]) => k !== 'date').map(([k, v]) => `${k}: ${v}`).sort();
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text, json, fingerprint: [res.statusCode, ...lines, text].join('\n') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}
const missing = () => at(name('png'));

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((Object.keys(U) as Person[]).map((p) => ({ id: U[p], email: email(p), passwordHash: 'x', name: p })));
  await db.insert(S.workspaces).values([
    { id: W.a, name: 'A', slug: `uploads-access-a-${run}`, ownerId: U.alice },
    { id: W.b, name: 'B', slug: `uploads-access-b-${run}`, ownerId: U.bob },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: W.a, userId: U.alice, role: 'owner' }, { workspaceId: W.a, userId: U.carol, role: 'editor' },
    { workspaceId: W.a, userId: U.erin, role: 'editor' }, { workspaceId: W.b, userId: U.bob, role: 'owner' },
  ]);
  await db.insert(S.projects).values([
    { id: P.a, workspaceId: W.a, name: 'A film', createdById: U.alice, thumbnailUrl: at(files.aPng) },
    { id: P.b, workspaceId: W.b, name: 'B film', createdById: U.bob },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: P.a, userId: U.alice, role: 'owner' }, { projectId: P.a, userId: U.erin, role: 'editor' },
    { projectId: P.b, userId: U.bob, role: 'owner' },
  ]);
  const asset = (id: string, workspaceId: string, projectId: string, createdById: string, url: string, type: 'image' | 'video' = 'image') => ({
    id, workspaceId, projectId, createdById, type, url, filename: path.basename(url), mimeType: type === 'image' ? 'image/png' : 'video/mp4', fileSize: 1,
  });
  await db.insert(S.assets).values([
    asset(assetIds.aPng, W.a, P.a, U.alice, at(files.aPng)),
    asset(randomUUID(), W.a, P.a, U.alice, at(files.aFilm), 'video'),
    // The old absolute form a row may still hold, with a query.
    asset(randomUUID(), W.a, P.a, U.alice, `http://localhost:3001${at(files.aOld)}?v=2`),
    asset(randomUUID(), W.a, P.a, U.alice, at(files.link)),
    asset(randomUUID(), W.a, P.a, U.alice, `/uploads/script-chat-attachments/${files.chat}`),
    asset(assetIds.bPng, W.b, P.b, U.bob, at(files.bPng)),
  ]);
  // A file only a canvas node names (a JSON column).
  await db.insert(S.canvasObjects).values({ id: `node-${run}`, projectId: P.a, type: 'image', data: { url: at(files.aCanvasOnly), label: 'x' } });
  await db.insert(S.shareLinks).values({ token: shareToken, projectId: P.a, createdById: U.alice });
  fs.mkdirSync(path.join(uploads, 'exports', P.a), { recursive: true });
  fs.writeFileSync(path.join(uploads, exportPath.slice('/uploads/'.length)), '<fcpxml/>');
  fs.writeFileSync(path.join(uploads, renderPath.slice('/uploads/'.length)), 'RENDER');

  app = express();
  app.use(express.json());
  // As index.ts in server mode.
  app.use('/uploads', uploadsAccess(), ...uploadsStatic(UPLOADS_ROOT));
  app.get('/api/assets/:assetId/file', assetFileAccess(), (req, res) => { res.redirect(at(files.aPng)); });
  app.use('/api/auth', authRoutes);
  app.use('/api', shareRoutes);
  // An ordinary API route behind the session check, as every route after index.ts' `requireAuth`.
  app.get('/api/ping', requireAuth, (req, res) => { res.json({ data: { userId: req.user!.userId } }); });
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  port = (server.address() as AddressInfo).port;
  tlsServer = https.createServer({ key: TLS.key, cert: TLS.cert }, app);
  tlsServer.listen(0, '127.0.0.1');
  await new Promise((r) => tlsServer!.once('listening', r));
  tlsPort = (tlsServer.address() as AddressInfo).port;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  tlsServer?.closeAllConnections();
  tlsServer?.close();
  if (!skip) {
    await db.delete(S.shareLinks).where(eq(S.shareLinks.token, shareToken));
    await db.delete(S.canvasObjects).where(eq(S.canvasObjects.projectId, P.a));
    await db.delete(S.assets).where(inArray(S.assets.workspaceId, [W.a, W.b]));
    await db.delete(S.projectMembers).where(inArray(S.projectMembers.projectId, [P.a, P.b]));
    await db.delete(S.projects).where(inArray(S.projects.id, [P.a, P.b]));
    await db.delete(S.workspaceMembers).where(inArray(S.workspaceMembers.workspaceId, [W.a, W.b]));
    await db.delete(S.workspaces).where(inArray(S.workspaces.id, [W.a, W.b]));
    await db.delete(S.users).where(inArray(S.users.id, Object.values(U)));
  }
  network.restore();
  removeDir(cwd);
  removeDir(outside);
});

/** The ETag of Alice's picture, as the owner gets it. */
const etagOf = async (target: string) => String((await raw('GET', target, bearer('alice'))).headers.etag ?? '');

// MARK: - No session

test('no session: 401, the same answer for a file that is there and one that is not, GET, HEAD, If-None-Match and Range alike; ?token= is never read', { skip }, async () => {
  const etag = await etagOf(at(files.aPng));
  assert.ok(etag);
  const answers: Answer[] = [];
  for (const target of [at(files.aPng), missing(), at(files.aFilm), exportPath]) {
    for (const headers of [{}, { 'If-None-Match': etag }, { Range: 'bytes=0-3' }]) {
      answers.push(await raw('GET', target, headers));
    }
    // A valid ACCESS token in the address is not a session here.
    answers.push(await raw('GET', `${target}?token=${access('alice')}`));
    // The cookie never holds an access token, and Bearer never a media token.
    answers.push(await raw('GET', target, { Cookie: `flimmer_media=${access('alice')}` }));
    answers.push(await raw('GET', target, { Authorization: `Bearer ${media('alice')}` }));
    answers.push(await raw('GET', target, { Cookie: 'flimmer_media=not-a-token' }));
  }
  for (const a of answers) {
    assert.equal(a.status, 401);
    assert.equal(a.json?.code, 'unauthenticated');
    assert.equal(a.fingerprint, answers[0].fingerprint, 'one answer for everything');
  }
  for (const target of [at(files.aPng), missing()]) assert.equal((await raw('HEAD', target)).status, 401);
});

// MARK: - Outsiders

test('an outsider gets the 404 of a file that is not there, byte for byte, with the file\'s ETag or a Range too, and the disk is not asked', { skip }, async () => {
  const etag = await etagOf(at(files.aPng));
  const missingAnswer = await raw('GET', missing(), bearer('bob'));
  assert.equal(missingAnswer.status, 404);
  assert.equal(missingAnswer.text, 'Not found');
  assert.match(String(missingAnswer.headers['content-type']), /^text\/plain/);
  const missingHead = await raw('HEAD', missing(), bearer('bob'));
  touched.length = 0;
  const undo = watchDisk();
  try {
    for (const p of ['bob', 'carol'] as const) {
      for (const credentials of [bearer(p), cookie(p)]) {
        for (const target of [at(files.aPng), at(files.aFilm), at(files.aCanvasOnly), at(files.aOld), exportPath, renderPath]) {
          for (const extra of [{}, { 'If-None-Match': etag }, { Range: 'bytes=0-3' }]) {
            const a = await raw('GET', target, { ...credentials, ...extra });
            assert.equal(a.fingerprint, missingAnswer.fingerprint, `${p} ${target} ${JSON.stringify(extra)}`);
          }
          assert.equal((await raw('HEAD', target, credentials)).fingerprint, missingHead.fingerprint, `${p} HEAD ${target}`);
        }
      }
    }
  } finally { undo(); }
  assert.deepEqual(touched, [], 'nothing on the disk was asked about Alice\'s files');
  // And the owner of a missing file gets the same answer: nothing tells a file nobody has from one not yours.
  assert.equal((await raw('GET', missing(), bearer('alice'))).fingerprint, missingAnswer.fingerprint);
});

// MARK: - Owners and members

test('the owner and a member, by Bearer and by the media cookie: 200, Range 206, ETag 304, private and no CORS headers', { skip }, async () => {
  for (const p of ['alice', 'erin'] as const) {
    for (const credentials of [bearer(p), cookie(p)]) {
      const ok = await raw('GET', at(files.aPng), credentials);
      assert.equal(ok.status, 200, `${p}`);
      assert.equal(ok.text, 'ALICE-PNG');
      assert.equal(ok.headers['cache-control'], 'private, no-cache');
      assert.equal(ok.headers['access-control-allow-origin'], undefined);
      assert.equal(ok.headers['cross-origin-resource-policy'], undefined);
      assert.equal(ok.headers['x-content-type-options'], 'nosniff');
      assert.ok(ok.headers.etag);
      assert.equal((await raw('HEAD', at(files.aPng), credentials)).status, 200);
      const part = await raw('GET', at(files.aFilm), { ...credentials, Range: 'bytes=4-9' });
      assert.equal(part.status, 206);
      assert.equal(part.headers['content-range'], `bytes 4-9/${FILM.length}`);
      assert.deepEqual(part.body, FILM.subarray(4, 10));
      const again = await raw('GET', at(files.aPng), { ...credentials, 'If-None-Match': String(ok.headers.etag) });
      assert.equal(again.status, 304);
    }
  }
  // The paths that carry their project, the old absolute form, a file only a canvas names.
  for (const target of [exportPath, renderPath, at(files.aOld), at(files.aCanvasOnly)]) {
    assert.equal((await raw('GET', target, cookie('erin'))).status, 200, target);
  }
});

test('the owners are cached, the roles are not: a member taken out of the project gets 404 on the very next request', { skip }, async () => {
  forgetUploadOwners();
  assert.equal((await raw('GET', at(files.aPng), cookie('erin'))).status, 200);
  assert.ok(cachedUploadOwnerCount() >= 1, 'the owners of the file are cached');
  const missingAnswer = await raw('GET', missing(), cookie('erin'));
  await db.delete(S.projectMembers).where(and(eq(S.projectMembers.projectId, P.a), eq(S.projectMembers.userId, U.erin)));
  try {
    assert.ok(cachedUploadOwnerCount() >= 1, 'still cached');
    assert.equal((await raw('GET', at(files.aPng), cookie('erin'))).fingerprint, missingAnswer.fingerprint);
    assert.equal((await raw('GET', at(files.aPng), bearer('erin'))).status, 404);
  } finally {
    await db.insert(S.projectMembers).values({ projectId: P.a, userId: U.erin, role: 'editor' });
  }
  assert.equal((await raw('GET', at(files.aPng), cookie('erin'))).status, 200, 'back in, back to the file');
});

// MARK: - The media token is no session

test('the media token is refused by every API route; an access token is a session there', { skip }, async () => {
  assert.equal((await raw('GET', '/api/ping', bearer('alice'))).status, 200);
  for (const headers of [{ Authorization: `Bearer ${media('alice')}` }, cookie('alice'), {}]) {
    const a = await raw('GET', '/api/ping', headers);
    assert.equal(a.status, 401, JSON.stringify(Object.keys(headers)));
    assert.equal(a.json?.code, 'unauthenticated');
  }
  assert.equal((await raw('GET', `/api/ping?token=${media('alice')}`)).status, 401, 'nor in the address');
  // Nor can a media token make another media cookie.
  assert.equal((await raw('POST', '/api/auth/media-cookie', { Authorization: `Bearer ${media('alice')}` })).status, 401);
});

// MARK: - Paths

test('path attacks, as the owner of the files: the missing file\'s 404, and the disk outside uploads is not served', { skip }, async () => {
  const missingAnswer = await raw('GET', missing(), bearer('alice'));
  const attacks = [
    `/uploads/user/../user/${files.aPng}`, `/uploads/user/%2e%2e/user/${files.aPng}`, `/uploads/user/%2E%2E%2Fuser%2F${files.aPng}`,
    `/uploads//user/${files.aPng}`, `/uploads/user//${files.aPng}`, `/uploads/user%5c${files.aPng}`, `/uploads/user/.${files.aPng}`,
    `/uploads/../uploads/user/${files.aPng}`, `/uploads/user/${files.aPng}%00`, `/uploads/user/%zz`, '/uploads/', '/uploads/user',
    `/UPLOADS/user/${files.aPng}`,
    // A link inside uploads that leads out of it: a row of Alice's names it.
    at(files.link),
    // Script-chat attachments are never served, whatever names them.
    `/uploads/script-chat-attachments/${files.chat}`,
  ];
  for (const target of attacks) {
    const a = await raw('GET', target, bearer('alice'));
    assert.equal(a.fingerprint, missingAnswer.fingerprint, target);
  }
});

test('anything but GET and HEAD is 405, the same for every path', { skip }, async () => {
  const answers = [];
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    for (const target of [at(files.aPng), missing()]) answers.push(await raw(method, target, cookie('alice')));
    answers.push(await raw(method, at(files.aPng)));
  }
  for (const a of answers) {
    assert.equal(a.status, 405);
    assert.equal(a.headers.allow, 'GET, HEAD');
    assert.equal(a.fingerprint, answers[0].fingerprint);
  }
});

// MARK: - Signed share thumbnails

test('a share link\'s page lists its pictures signed, and the signed address is the file without a session', { skip }, async () => {
  const page = await raw('GET', `/api/share/${shareToken}`);
  assert.equal(page.status, 200, page.text);
  const thumbnail: string = page.json.data.project.thumbnailUrl;
  assert.match(thumbnail, new RegExp(`^${at(files.aPng).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\?exp=\\d+&sig=[A-Za-z0-9_-]{43}$`));
  const exp = Number(new URL(thumbnail, 'http://x').searchParams.get('exp'));
  assert.ok(Math.abs(exp - (Date.now() / 1000 + SIGNED_MEDIA_SECONDS)) < 60, 'good for an hour');
  const served = await raw('GET', thumbnail);
  assert.equal(served.status, 200);
  assert.equal(served.text, 'ALICE-PNG');
  assert.equal((await raw('HEAD', thumbnail)).status, 200);
});

test('a signature that has expired, is altered or is for another path is the 404 of a file that is not there', { skip }, async () => {
  const missingAnswer = await raw('GET', missing(), bearer('bob'));
  const good = signMediaPath(at(files.aPng))!;
  const [, query] = good.split('?');
  const params = new URLSearchParams(query);
  const sig = params.get('sig')!;
  const exp = params.get('exp')!;
  const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
  const expired = signMediaPath(at(files.aPng), Date.now() - (SIGNED_MEDIA_SECONDS + 5) * 1000)!;
  const bad = [
    expired,
    `${at(files.aPng)}?exp=${exp}&sig=${flip(sig, 0)}`,
    `${at(files.aPng)}?exp=${exp}&sig=${flip(sig, 42)}`,
    `${at(files.aPng)}?exp=${Number(exp) + 60}&sig=${sig}`,
    `${at(files.aPng)}?exp=${exp}&sig=${sig}=`,
    `${at(files.aPng)}?exp=${exp}&sig=`,
    `${at(files.aPng)}?exp=${exp}`,
    `${at(files.aPng)}?sig=${sig}`,
    `${at(files.aFilm)}?exp=${exp}&sig=${sig}`,
    `${at(files.bPng)}?exp=${exp}&sig=${sig}`,
    `/uploads/user/../user/${files.aPng}?exp=${exp}&sig=${sig}`,
    `${at(files.aPng)}?exp=${exp}&sig=${sig}&sig=${sig}`,
  ];
  for (const target of bad) assert.equal((await raw('GET', target)).fingerprint, missingAnswer.fingerprint, target);
  assert.equal((await raw('GET', good)).status, 200, 'and the good one still works');
});

// MARK: - The media cookie

/** `POST /api/auth/media-cookie` over https to the TLS listener (on 127.0.0.1, named `models.example`). */
function rawTls(target: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: tlsPort, method: 'POST', path: target, headers, agent: false,
      servername: 'models.example', ca: TLS.ca,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** With Express's `trust proxy` set from TRUST_PROXY=`value` (as index.ts sets it), then as it was (unset: nobody). */
async function withTrustProxy<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  app!.set('trust proxy', false);
  if (value !== undefined) applyTrustProxy(app!, { TRUST_PROXY: value });
  try { return await body(); } finally { app!.set('trust proxy', false); }
}

test('POST /api/auth/media-cookie: HttpOnly, SameSite=Strict, Path=/uploads, Secure only when the request came over https; it expires with the access token', { skip }, async () => {
  const token = access('alice');
  const accessExp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp as number;
  const ask = (headers: Record<string, string>, over: 'http' | 'tls') =>
    over === 'tls' ? rawTls('/api/auth/media-cookie', headers) : raw('POST', '/api/auth/media-cookie', headers);
  // [what, TRUST_PROXY, http or TLS on the socket, the request's headers, Secure]
  const cases: [string, string | undefined, 'http' | 'tls', Record<string, string>, boolean][] = [
    // Plain http, nobody trusted: no Secure, whatever the host is.
    ['localhost over http', undefined, 'http', { Host: 'localhost:3001' }, false],
    ['127.0.0.1 over http', undefined, 'http', { Host: '127.0.0.1:3001' }, false],
    ['::1 over http', undefined, 'http', { Host: '[::1]:3001' }, false],
    ['a LAN address over http', undefined, 'http', { Host: '192.168.1.20:3001' }, false],
    ['a domain over plain http', undefined, 'http', { Host: 'flimmer.example.com' }, false],
    // TLS on the server's own socket: Secure, even for a loopback name.
    ['https to a domain', undefined, 'tls', { Host: 'flimmer.example.com' }, true],
    ['https to localhost', undefined, 'tls', { Host: 'localhost:3001' }, true],
    ['https, a sender claiming http', undefined, 'tls', { Host: 'flimmer.example.com', 'X-Forwarded-Proto': 'http' }, true],
    // Behind the proxy TRUST_PROXY names (here loopback, as with Caddy on the Mac): its X-Forwarded-Proto counts.
    ['the trusted proxy says https', 'loopback', 'http', { Host: 'flimmer.example.com', 'X-Forwarded-Proto': 'https' }, true],
    ['the trusted proxy says https for a LAN address', 'loopback', 'http', { Host: '192.168.1.20:3001', 'X-Forwarded-Proto': 'https' }, true],
    ['the trusted proxy says http', 'loopback', 'http', { Host: 'flimmer.example.com', 'X-Forwarded-Proto': 'http' }, false],
    ['the trusted proxy, no header', 'loopback', 'http', { Host: 'flimmer.example.com' }, false],
    // A sender that is NOT the proxy: its X-Forwarded-Proto is not believed (TRUST_PROXY unset or
    // `none`, or naming another address, compose's proxy). Believed, it would only make its own
    // cookie Secure; not believed, the cookie is what plain http gets.
    ['an untrusted sender says https (no proxy)', undefined, 'http', { Host: '192.168.1.20:3001', 'X-Forwarded-Proto': 'https' }, false],
    ['an untrusted sender says https (none)', 'none', 'http', { Host: 'flimmer.example.com', 'X-Forwarded-Proto': 'https' }, false],
    ['an untrusted sender says https (another proxy)', '172.29.89.10', 'http', { Host: 'flimmer.example.com', 'X-Forwarded-Proto': 'https' }, false],
  ];
  for (const [what, trust, over, headers, secure] of cases) {
    const a = await withTrustProxy(trust, () => ask({ Authorization: `Bearer ${token}`, ...headers }, over));
    assert.equal(a.status, 200, what);
    const setCookie = ([] as string[]).concat(a.headers['set-cookie'] ?? []);
    assert.equal(setCookie.length, 1, what);
    const parts = setCookie[0].split('; ');
    const value = parts[0].slice('flimmer_media='.length);
    assert.ok(parts[0].startsWith('flimmer_media='), what);
    assert.equal(parts.includes('Secure'), secure, what);
    // Everything else is the same in every case.
    const maxAge = parts.find((p) => p.startsWith('Max-Age='));
    assert.ok(maxAge && Math.abs(Number(maxAge.slice('Max-Age='.length)) - (accessExp - Math.floor(Date.now() / 1000))) <= 5, `${what}: Max-Age`);
    assert.deepEqual(parts.slice(1).filter((p) => p !== 'Secure' && p !== maxAge),
      ['Path=/uploads', `Expires=${new Date(accessExp * 1000).toUTCString()}`, 'HttpOnly', 'SameSite=Strict'], what);
    assert.equal(parts.length, secure ? 7 : 6, what);
    assert.ok(!parts.some((p) => /^Domain=/i.test(p)), `${what}: host-only`);
    assert.equal(a.headers['cache-control'], 'no-store', what);
    assert.deepEqual({ ...a.json.data, value: undefined }, { name: 'flimmer_media', value: undefined, path: '/uploads', httpOnly: true, sameSite: 'Strict', secure, expiresAt: new Date(accessExp * 1000).toISOString() }, what);
    assert.equal(a.json.data.value, value, what);
    const claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
    assert.equal(claims.scope, 'media', what);
    assert.equal(claims.exp, accessExp, `${what}: never outlives the access token`);
    // And it is the key to the file.
    assert.equal((await raw('GET', at(files.aPng), { Cookie: `flimmer_media=${value}` })).status, 200, what);
  }
  assert.equal((await raw('POST', '/api/auth/media-cookie')).status, 401);
});

// MARK: - An asset's file by id

test('GET /api/assets/:id/file: 401 without a session, the same 404 for an asset not reached and one that is not there, the redirect for the owner', { skip }, async () => {
  assert.equal((await raw('GET', `/api/assets/${assetIds.aPng}/file`)).status, 401);
  const none = await raw('GET', `/api/assets/${randomUUID()}/file`, bearer('bob'));
  assert.equal(none.status, 404);
  assert.equal((await raw('GET', `/api/assets/${assetIds.aPng}/file`, bearer('bob'))).fingerprint, none.fingerprint);
  assert.equal((await raw('GET', `/api/assets/${assetIds.aPng}/file`, cookie('bob'))).fingerprint, none.fingerprint);
  assert.equal((await raw('GET', `/api/assets/${assetIds.aPng}/file`, bearer('carol'))).fingerprint, none.fingerprint);
  assert.equal((await raw('GET', `/api/assets/not-an-id/file`, bearer('bob'))).fingerprint, none.fingerprint);
  const ok = await raw('GET', `/api/assets/${assetIds.aPng}/file`, cookie('alice'));
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.location, at(files.aPng));
});

// MARK: - index.ts

test('index.ts puts the guard in front of the files in server mode only, and the asset route behind the same credentials', () => {
  const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8');
  assert.match(source, /app\.use\('\/uploads', \.\.\.\(STANDALONE \? \[\] : \[uploadsAccess\(\)\]\), \.\.\.uploadsStatic\(UPLOADS_ROOT\)\);/);
  assert.match(source, /app\.get\('\/api\/assets\/:assetId\/file', \.\.\.\(STANDALONE \? \[\] : \[assetFileAccess\(\)\]\),/);
  assert.equal(source.match(/uploadsStatic\(/g)?.length, 1, 'mounted once');
});
