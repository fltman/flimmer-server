/**
 * What the app's script journal needs from the native screenplay channel: the app keeps text that has not been stored on its Mac, and
 * retires it only when the server says it is stored. Real routers, auth and policy, the embedded
 * database, and real loopback sockets:
 *
 *  - `ack` says `stored: true` when the batch's store wrote the row (the text is in the row,
 *    byte for byte), and `stored: false` when the store failed (a database trigger that refuses
 *    the update): the batch is then in the server's memory only, and the next stored batch has
 *    both texts in the row;
 *  - a batch for a screenplay whose row is gone gets `gone`, no ack, and the channel closes
 *    with 4404;
 *  - `DELETE /api/scripts/:id` tells an open channel `deleted` with who did it, and closes it;
 *  - the snapshot after a whole-document replacement says `replaced` ("script-chat" for PATCH
 *    with screenplayJson, "restore" for a branch merge), and an ordinary edit's does not;
 *  - `ifBlocks` (the snapshot's `fp`) refuses a batch made against another state: the same
 *    replay sent twice gives one paragraph, not two.
 *
 * Against the embedded database (`npm run test:bare`) or a SEPARATE test database (never
 * `videoproducer`); skipped without either. Waits are on frames, never on time.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { createHash } from 'node:crypto';
import { tempDir } from './helpers/tmp.js';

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
process.chdir(tempDir('screenplay-journal-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray, sql } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: breakdownRoutes } = await import('../src/routes/script-breakdown.js');
const { default: screenplayRoutes } = await import('../src/routes/screenplay/index.js');
const { WebSocket } = await import('ws');
const { setupYjsWebSocket } = await import('../src/yjs/setup.js');
const { setupNativeScreenplayBridge } = await import('../src/yjs/native-screenplay.js');
const { screenplayJsonToYjs } = await import('../src/yjs/hocuspocus.js');
const { contentOf } = await import('../src/yjs/screenplay-text.js');
const { parseFountain } = await import('../src/lib/fountain-parser.js');

const run = randomUUID().slice(0, 8);
const owner = randomUUID();
const workspace = randomUUID();
const tokenOf = (userId: string) => generateAccessToken({ userId, email: `${userId.slice(0, 8)}-${run}@journal.test` });
let base = '';
let server: http.Server | undefined;
const liveSockets: { close(): void }[] = [];

const OLD = 'INT. TORGET - DAG\n\nAnna väntar vid fontänen.\n';
const NEW = 'EXT. HAMNEN - NATT\n\nBåten lägger till.\n';

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: owner, email: `${owner.slice(0, 8)}-${run}@journal.test`, passwordHash: 'x', name: 'Anna Ägare' });
  await db.insert(S.workspaces).values({ id: workspace, name: 'Journal test', slug: `journal-${run}`, ownerId: owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: workspace, userId: owner, role: 'owner' });
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', breakdownRoutes);
  app.use('/api', screenplayRoutes);
  server = app.listen(0, '127.0.0.1');
  liveSockets.push(setupYjsWebSocket(server) as any);
  liveSockets.push(setupNativeScreenplayBridge(server));
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const wss of liveSockets) wss?.close?.();
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, [owner]));
  await db.delete(S.users).where(eq(S.users.id, owner));
  await (db as any).$client.end();
});

async function script(name: string) {
  const projectId = randomUUID();
  await db.insert(S.projects).values({ id: projectId, workspaceId: workspace, name: `Journal ${run}`, createdById: owner });
  await db.insert(S.projectMembers).values({ projectId, userId: owner, role: 'owner' });
  const json = parseFountain(OLD);
  const [row] = await db.insert(S.scripts).values({
    projectId, name, content: contentOf(json), format: 'fountain', screenplayJson: json,
    yjsBinary: Buffer.from(screenplayJsonToYjs(json)).toString('base64'),
  }).returning();
  return row.id;
}

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenOf(owner)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const rowOf = async (id: string) => (await db.select().from(S.scripts).where(eq(S.scripts.id, id)))[0];

/**
 * The app's channel: every frame it got, `next(pred)` resolves on the first frame (from the
 * one at `from` on) that matches, as it arrives; `closed` resolves with the close code.
 */
async function channel(scriptId: string) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/native/screenplay/${scriptId}`, { headers: { Authorization: `Bearer ${tokenOf(owner)}` } });
  const got: any[] = [];
  const waiters: { from: number; pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  ws.on('message', (data) => {
    got.push(JSON.parse(data.toString()));
    for (const w of [...waiters]) {
      const hit = got.slice(w.from).find(w.pred);
      if (hit) { waiters.splice(waiters.indexOf(w), 1); w.resolve(hit); }
    }
  });
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  const next = (pred: (m: any) => boolean, from = got.length): Promise<any> => {
    const hit = got.slice(from).find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => waiters.push({ from, pred, resolve }));
  };
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const first = await next((m) => m.type === 'snapshot', 0);
  let seq = 0;
  /** Sends one batch and resolves with what answers it (`ack`, `conflict` or `gone`). */
  const send = (ops: unknown[], extra: Record<string, unknown> = {}) => {
    const s = ++seq;
    const from = got.length;
    ws.send(JSON.stringify({ type: 'ops', seq: s, ...extra, ops }));
    return next((m) => (m.type === 'ack' || m.type === 'conflict') ? m.seq === s : m.type === 'gone', from);
  };
  const close = async () => { if (ws.readyState !== ws.CLOSED) ws.close(); await closed; };
  return { ws, got, next, send, first, closed, close };
}

const insertLine = (index: number, text: string) => ({ op: 'insert', index, type: 'action', text });

test('ack says stored: true when the row has the batch, and the row has the text byte for byte', { skip, timeout: 20_000 }, async () => {
  const id = await script('Lagrat');
  const app = await channel(id);
  try {
    const line = 'Hon ser upp – ”nu”.';
    const answer = await app.send([insertLine(app.first.blocks.length, line)]);
    assert.equal(answer.type, 'ack');
    assert.equal(answer.stored, true);
    const row = await rowOf(id);
    assert.ok(Buffer.from(row.content, 'utf8').includes(Buffer.from(line, 'utf8')), row.content);
  } finally { await app.close(); }
});

test('a store that fails says stored: false; the next stored batch has both texts in the row', { skip, timeout: 20_000 }, async () => {
  const id = await script('Lagringsfel');
  const app = await channel(id);
  // The database refuses every update of this row (a trigger in the test database only).
  const fn = `refuse_${run.replace(/-/g, '')}`;
  await db.execute(sql.raw(`create or replace function ${fn}() returns trigger as $$ begin raise exception 'refused by the test'; end $$ language plpgsql`));
  await db.execute(sql.raw(`create trigger ${fn} before update on scripts for each row when (old.id = '${id}') execute function ${fn}()`));
  try {
    const first = 'Första raden som inte lagras.';
    const failed = await app.send([insertLine(app.first.blocks.length, first)]);
    assert.equal(failed.type, 'ack');
    assert.equal(failed.stored, false, 'the batch is in memory only');
    assert.ok(!(await rowOf(id)).content.includes(first), 'the row was not written');
    await db.execute(sql.raw(`drop trigger ${fn} on scripts`));
    const second = 'Andra raden.';
    const ok = await app.send([insertLine(app.first.blocks.length + 1, second)]);
    assert.equal(ok.stored, true);
    const row = await rowOf(id);
    assert.ok(row.content.includes(first) && row.content.includes(second), row.content);
  } finally {
    await db.execute(sql.raw(`drop trigger if exists ${fn} on scripts`));
    await db.execute(sql.raw(`drop function if exists ${fn}()`));
    await app.close();
  }
});

test('a batch for a screenplay whose row is gone gets gone, no ack, and the channel closes with 4404', { skip, timeout: 20_000 }, async () => {
  const id = await script('Borta');
  const app = await channel(id);
  await db.delete(S.scripts).where(eq(S.scripts.id, id));
  const answer = await app.send([insertLine(app.first.blocks.length, 'Ingen rad att skriva till.')]);
  assert.equal(answer.type, 'gone');
  assert.equal(await app.closed, 4404);
  assert.ok(!app.got.some((m) => m.type === 'ack'), 'never an ack');
});

test('DELETE /api/scripts/:id tells an open channel deleted, with who did it, and closes it', { skip, timeout: 20_000 }, async () => {
  const id = await script('Raderas');
  const app = await channel(id);
  const r = await call('DELETE', `/scripts/${id}`);
  assert.equal(r.status, 200, r.text);
  // Sent before DELETE answers: looked for among every frame got so far.
  const frame = await app.next((m) => m.type === 'deleted', 0);
  assert.deepEqual(frame.by, { userId: owner, name: 'Anna Ägare' });
  assert.equal(await app.closed, 4404);
});

test('the snapshot after a whole-document replacement says replaced; an ordinary edit\'s does not', { skip, timeout: 20_000 }, async () => {
  const id = await script('Ersatt');
  const app = await channel(id);
  const other = await channel(id);
  try {
    assert.equal(app.first.replaced, undefined, 'the first snapshot replaced nothing');
    // Someone else types: the snapshot has the line and no `replaced`.
    let from = app.got.length;
    await other.send([insertLine(other.first.blocks.length, 'Någon annan skriver.')]);
    const edited = await app.next((m) => m.type === 'snapshot' && m.blocks.some((b: any) => b.text === 'Någon annan skriver.'), from);
    assert.equal(edited.replaced, undefined);
    // PATCH with screenplayJson: "script-chat".
    from = app.got.length;
    assert.equal((await call('PATCH', `/scripts/${id}`, { screenplayJson: parseFountain(NEW) })).status, 200);
    const patched = await app.next((m) => m.type === 'snapshot' && m.blocks.some((b: any) => b.text === 'Båten lägger till.'), from);
    assert.equal(patched.replaced, 'script-chat');
    // A branch merge: "restore".
    const branch = await call('POST', `/scripts/${id}/branches`, { name: 'Gren' });
    assert.equal(branch.status, 200, branch.text);
    assert.equal((await call('PATCH', `/scripts/${id}/branches/${branch.json.data.id}`, { screenplayJson: parseFountain(OLD) })).status, 200);
    from = app.got.length;
    assert.equal((await call('POST', `/scripts/${id}/branches/${branch.json.data.id}/merge`)).status, 200);
    const merged = await app.next((m) => m.type === 'snapshot' && m.blocks.some((b: any) => b.text === 'Anna väntar vid fontänen.'), from);
    assert.equal(merged.replaced, 'restore');
    // Asked for again: the replacement was said once.
    from = app.got.length;
    app.ws.send(JSON.stringify({ type: 'get' }));
    assert.equal((await app.next((m) => m.type === 'snapshot', from)).replaced, undefined);
  } finally { await app.close(); await other.close(); }
});

test('ifBlocks: a batch made against another state is refused, so a replay sent twice gives one paragraph', { skip, timeout: 20_000 }, async () => {
  const id = await script('Uppspelning');
  const app = await channel(id);
  try {
    const fp = app.first.fp;
    assert.equal(fp, createHash('sha256').update(JSON.stringify(app.first.blocks)).digest('hex'), 'fp is the blocks\' JSON, hashed');
    const line = 'Texten som väntade på Macen.';
    const replay = [insertLine(app.first.blocks.length, line)];
    const once = await app.send(replay, { ifBlocks: fp });
    assert.equal(once.type, 'ack');
    assert.equal(once.stored, true);
    const from = app.got.length;
    const twice = await app.send(replay, { ifBlocks: fp });
    assert.equal(twice.type, 'conflict');
    assert.equal(twice.reason, 'ifBlocks');
    const snapshot = await app.next((m) => m.type === 'snapshot', from);
    assert.equal(snapshot.blocks.filter((b: any) => b.text === line).length, 1, 'one paragraph, not two');
    assert.notEqual(snapshot.fp, fp);
    // Against the new state it is applied.
    const again = await app.send([insertLine(snapshot.blocks.length, 'Ännu en rad.')], { ifBlocks: snapshot.fp });
    assert.equal(again.type, 'ack');
    const row = await rowOf(id);
    assert.equal(row.content.split(line).length - 1, 1, row.content);
  } finally { await app.close(); }
});
