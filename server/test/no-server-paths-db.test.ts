/**
 * NO SERVER PATH REACHES A CLIENT (src/lib/client-errors.ts), through the real routes, auth,
 * policy and the event socket:
 *
 *  - a render that fails is broadcast as a code and a sentence; ffmpeg's own text (the command,
 *    the server's files) reaches nobody, for each kind of failure;
 *  - the Photoshop link answers where its folder is to whoever runs the server only
 *    (`SERVER_ADMIN_EMAILS`);
 *  - a route's generic 500 and every broadcast name the server's folders instead of spelling
 *    them out, whatever put them there.
 *
 * ffmpeg here is a script that fails the way the real one does (its words are the fixture):
 * nothing is rendered. The helper `helpers/no-server-paths.ts` watches every answer and every
 * socket message of this file, as it does in the other route tests that use it.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite the route tests are skipped. No network, no provider.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const cwd = tempDir('no-server-paths-test');
const tools = tempDir('no-server-paths-tools');
const uploads = path.join(cwd, 'uploads');
const failureFile = path.join(tools, 'failure.txt');
// An ffmpeg that fails with the words in `failure.txt` (the real one's, with this run's paths).
const fake = path.join(tools, 'ffmpeg');
fs.writeFileSync(fake, `#!/bin/sh\ncat "${failureFile}" >&2\nexit 1\n`, { mode: 0o755 });

const ADMIN = 'admin-paths@no-server-paths.test';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  FFMPEG_PATH: fake, FFPROBE_PATH: fake, FLIMMER_FFMPEG_ENCODERS: 'libx264,aac,prores_ks',
  SERVER_ADMIN_EMAILS: ` ${ADMIN.toUpperCase()} , someone@else.test`,
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'PUBLIC_URL', 'API_URL', 'UPLOADS_ORIGINS', 'PORT']) delete process.env[name];
process.chdir(cwd);
fs.mkdirSync(path.join(uploads, 'user'), { recursive: true });
fs.mkdirSync(path.join(uploads, 'psd-link'), { recursive: true });   // the watcher makes it when it starts; no watcher here
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
fs.writeFileSync(path.join(uploads, 'user', 'bild.png'), PNG);

const paths = guardServerPaths([tools]);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { WebSocket } = await import('ws');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { setupEventWebSocket, broadcastToWorkspace, broadcastToUser } = await import('../src/services/ws-broadcast.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { sendError } = await import('../src/lib/http-errors.js');
const { withoutServerPaths, clientMessage, renderFailure } = await import('../src/lib/client-errors.js');
const { MediaFormatRefusedError } = await import('../src/services/ffmpeg-exec.js');
const { default: exportRoutes } = await import('../src/routes/export.js');
const { default: psdLinkRoutes } = await import('../src/routes/psd-link.js');

const run = randomUUID().slice(0, 8);
const ids = { admin: randomUUID(), member: randomUUID(), workspace: randomUUID(), project: randomUUID(), story: randomUUID(), scene: randomUUID(), shot: randomUUID(), still: randomUUID() };
type Who = 'admin' | 'member';
const email = (who: Who) => (who === 'admin' ? ADMIN : `member-${run}@no-server-paths.test`);
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: email(who) });
let base = '';
let server: http.Server | undefined;

async function call(who: Who, method: string, route: string, body?: unknown) {
  const res = await fetch(base + '/api' + route, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(who)}` }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

async function listen(who: Who) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/events?token=${token(who)}&workspaceId=${ids.workspace}`);
  const got: any[] = [];
  paths.watchSocket(ws);
  ws.on('message', (data) => got.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  // The subscription is checked against the database before events are delivered: wait until
  // an event really arrives (not a fixed time, which a busy machine outlasts).
  while (!got.some((e) => e.type === 'test:ready')) {
    broadcastToWorkspace(ids.workspace, { type: 'test:ready' });
    await new Promise((r) => setTimeout(r, 10));
  }
  return { ws, got };
}
/** Waits for an event (an event that never comes fails the test by its own timeout, not a fixed sleep). */
async function next(got: any[], type: string, from: number): Promise<any> {
  for (;;) {
    const found = got.slice(from).find((e) => e.type === type);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
}

before(async () => {
  if (skip) return;
  // Another test file's administrator may be in a shared database: remove nothing of theirs, add ours.
  await db.delete(S.users).where(eq(S.users.email, ADMIN));
  await db.insert(S.users).values((['admin', 'member'] as const).map((who) => ({ id: ids[who], email: email(who), passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Paths', slug: `paths-${run}`, ownerId: ids.admin });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.admin, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.member, role: 'editor' },
  ]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Paths', createdById: ids.admin });
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.admin, role: 'owner' },
    { projectId: ids.project, userId: ids.member, role: 'editor' },
  ]);
  await db.insert(S.stories).values({ id: ids.story, projectId: ids.project, name: 'Ett', sortOrder: 0 });
  await db.insert(S.scenes).values({ id: ids.scene, storyId: ids.story, name: 'Scen', sortOrder: 0 });
  await db.insert(S.shots).values({ id: ids.shot, sceneId: ids.scene, name: 'Ett', sortOrder: 0, duration: 1 });
  await db.insert(S.assets).values({ id: ids.still, workspaceId: ids.workspace, projectId: ids.project, createdById: ids.admin, fileSize: 1,
    type: 'image', url: '/uploads/user/bild.png', filename: 'bild.png', mimeType: 'image/png', width: 1, height: 1 });
  await db.insert(S.takes).values({ shotId: ids.shot, assetId: ids.still, version: 1, isSelected: true });

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', exportRoutes);
  app.use('/api', psdLinkRoutes);
  // Two routes that fail the way a file operation does: through `sendError` and through the last handler.
  const failing = () => { fs.readFileSync(path.join(uploads, 'generated', 'not-there.mp4')); };
  app.get('/boom/send-error', (_req, res) => { try { failing(); } catch (err) { sendError(res, err); } });
  app.get('/boom/handler', () => { failing(); });
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  setupEventWebSocket(server);
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.takes).where(eq(S.takes.shotId, ids.shot));
    await db.delete(S.assets).where(eq(S.assets.workspaceId, ids.workspace));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    await db.delete(S.activityLog).where(inArray(S.activityLog.userId, [ids.admin, ids.member]));
    await db.delete(S.users).where(inArray(S.users.id, [ids.admin, ids.member]));
    await (db as any).$client.end();
  }
  await paths.assertClean();
});

// MARK: - The words

const real = fs.realpathSync(uploads);

test('the server\'s folders are named, not spelled out; other paths and public addresses are left alone', () => {
  assert.equal(withoutServerPaths(`ENOENT: no such file or directory, open '${real}/generated/a.mp4'`), 'ENOENT: no such file or directory, open \'/uploads/generated/a.mp4\'');
  assert.equal(withoutServerPaths(`${uploads}/a.png and ${real}/b.png`), '/uploads/a.png and /uploads/b.png');
  assert.equal(withoutServerPaths(`cwd ${fs.realpathSync(cwd)}/debug.log`), 'cwd <server>/debug.log');
  assert.equal(withoutServerPaths(`${os.homedir()}/Library/x`).startsWith(os.homedir()), false);
  // A folder whose name only begins like the uploads folder is not it.
  assert.equal(withoutServerPaths(`${real}-old/a.png`), '<server>/uploads-old/a.png');
  for (const same of ['/uploads/generated/a.mp4', 'https://cdn.example/uploads/a.png', 'no path at all', '']) assert.equal(withoutServerPaths(same), same);
  assert.equal(clientMessage(new Error(`EACCES: permission denied, open '${real}/x'`)), 'EACCES: permission denied, open \'/uploads/x\'');
  assert.equal(clientMessage(undefined), 'Internal server error');
  assert.equal(clientMessage(new Error('x'.repeat(900))).length, 500);
});

const FFMPEG_TAIL = (line: string) => `ffmpeg version 7.1 Copyright (c) 2000-2024 the FFmpeg developers\n  built with Apple clang\n[in#0 @ 0x600] ${line}\nError opening input file ${real}/user/bild.png.\nError opening input files: ${line}\n`;
const FAILURES: [string, string, RegExp][] = [
  ['source_unreadable', FFMPEG_TAIL('No such file or directory'), /could not be read/],
  ['source_unreadable', FFMPEG_TAIL('Invalid data found when processing input'), /could not be read/],
  ['disk_full', `[out#0/mp4 @ 0x600] Error writing trailer of ${real}/generated/x.mp4: No space left on device\nConversion failed!\n`, /out of disk space/],
  ['unknown', `[libx264 @ 0x600] something nobody has seen before in ${real}/generated/x.mp4\nConversion failed!\n`, /The render failed/],
];

test('a failed render is a code and a sentence; nothing of ffmpeg\'s text is in it', () => {
  for (const [code, stderr, sentence] of FAILURES) {
    const failure = renderFailure(Object.assign(new Error(`ffmpeg exited with code 1:\n${stderr}`), { stderr }));
    assert.equal(failure.code, code, stderr);
    assert.match(failure.error, sentence);
    assert.deepEqual(Object.keys(failure).sort(), ['code', 'error']);
    for (const word of [real, uploads, 'ffmpeg exited', 'x.mp4', '0x600']) assert.equal(failure.error.includes(word), false, `${code}: ${word}`);
  }
  // ffmpeg missing is needs_ffmpeg, with the old code as its alias and the register's id (2026-11-20).
  assert.deepEqual(renderFailure(new Error(`Failed to spawn ffmpeg: spawn ${fake} ENOENT`)),
    { code: 'needs_ffmpeg', alias: 'ffmpeg_missing', requirement: 'ffmpeg', error: 'The server could not start ffmpeg, which rendering needs. Whoever runs the server has to install it.' });
  assert.equal(renderFailure(Object.assign(new Error('write'), { code: 'ENOSPC' })).code, 'disk_full');
  // The typed refusal keeps its own sentence: the file by name (never a path) and the format.
  const refused = renderFailure(new MediaFormatRefusedError('concat', 'list.txt'));
  assert.equal(refused.code, 'format_refused');
  assert.match(refused.error, /^"list\.txt" is an ffmpeg concat script/);
  assert.deepEqual(renderFailure(null), { code: 'unknown', error: 'The render failed. The details are in the server\'s log.' });
});

// MARK: - Through the routes

test('render:error reaches the project as a code and a sentence, for each kind of failure', { skip }, async () => {
  const member = await listen('member');
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? `${a.message}` : String(a))).join(' ')); };
  try {
    for (const [code, stderr, sentence] of FAILURES) {
      fs.writeFileSync(failureFile, stderr);
      const from = member.got.length;
      const started = await call('admin', 'POST', `/projects/${ids.project}/render`, { codec: 'h264', includeAudio: false });
      assert.equal(started.status, 200, JSON.stringify(started.json));
      assert.equal(started.json.status, 'rendering');
      const event = await next(member.got, 'render:error', from);
      assert.deepEqual(Object.keys(event.payload).sort(), ['code', 'error', 'projectId']);
      assert.equal(event.payload.projectId, ids.project);
      assert.equal(event.payload.code, code);
      assert.match(event.payload.error, sentence);
    }
  } finally { console.error = realError; }
  // The full text is where the operator reads it: the server's log.
  assert.ok(logged.some((line) => line.includes('No space left on device') && line.includes(real)), 'ffmpeg\'s text is in the log');
  member.ws.close();
});

test('the Photoshop link says where its folder is to a server administrator only', { skip }, async () => {
  // The administrator's answers are the one place a folder's path is right: unchecked by the guard.
  const asAdmin = await paths.allowing(() => call('admin', 'GET', '/psd-link/status'));
  const asMember = await call('member', 'GET', '/psd-link/status');
  assert.deepEqual([asAdmin.status, asMember.status], [200, 200]);
  assert.equal(typeof asAdmin.json.data.watchDir, 'string');
  assert.ok(path.isAbsolute(asAdmin.json.data.watchDir));
  assert.deepEqual(Object.keys(asMember.json.data).sort(), ['active', 'linkedFiles']);
  // Sending a picture to it: the same file is made, the member is not told where.
  const body = { imageUrl: '/uploads/user/bild.png', workspaceId: ids.workspace };
  const sentByMember = await call('member', 'POST', '/psd-link/send', { ...body, nodeId: `m-${run}` });
  const sentByAdmin = await paths.allowing(() => call('admin', 'POST', '/psd-link/send', { ...body, nodeId: `a-${run}` }));
  assert.deepEqual([sentByMember.status, sentByAdmin.status], [200, 200]);
  assert.deepEqual(Object.keys(sentByMember.json.data).sort(), ['filename', 'message', 'nodeId']);
  assert.equal(sentByAdmin.json.data.path, path.join(asAdmin.json.data.watchDir, `a-${run}.png`));
  assert.ok(fs.existsSync(path.join(asAdmin.json.data.watchDir, `m-${run}.png`)));
  for (const who of ['admin', 'member'] as const) for (const node of [`m-${run}`, `a-${run}`]) await call(who, 'DELETE', `/psd-link/${node}`);
});

test('a generic 500 and a broadcast name the server\'s folders, whatever put a path in them', { skip }, async () => {
  for (const route of ['/boom/send-error', '/boom/handler']) {
    const res = await fetch(base + route);
    const body = await res.json() as any;
    assert.equal(res.status, 500);
    assert.equal(body.error, 'ENOENT: no such file or directory, open \'/uploads/generated/not-there.mp4\'', route);
  }
  const member = await listen('member');
  broadcastToWorkspace(ids.workspace, { type: 'test:paths', payload: { error: `could not read ${real}/user/bild.png`, url: '/uploads/user/bild.png' } });
  broadcastToUser(ids.member, { type: 'test:user', payload: { file: path.join(uploads, 'audio', 'a.wav') } });
  assert.deepEqual((await next(member.got, 'test:paths', 0)).payload, { error: 'could not read /uploads/user/bild.png', url: '/uploads/user/bild.png' });
  assert.deepEqual((await next(member.got, 'test:user', 0)).payload, { file: '/uploads/audio/a.wav' });
  member.ws.close();
});

test('the guard itself: it looked at the answers of this file, and a path in an answer fails it', { skip }, async () => {
  assert.ok(paths.seen >= 10, `the guard looked at ${paths.seen} answers and messages`);
  await paths.assertClean();
  paths.check(JSON.stringify({ error: `open ${real}/x.png` }), 'a made-up answer');
  await assert.rejects(paths.assertClean(), /a server path reached a client/);
  await paths.assertClean();   // the leak was reported once and is gone
});
