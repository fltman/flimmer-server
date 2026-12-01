/**
 * `content` FOLLOWS THE DOCUMENT on every path that stores a screenplay (yjs/screenplay-text.ts,
 * `contentOf`; test round D, R2.1 and R1). One test per path, each of which failed before:
 *
 *  - a live store of an emptied document writes content '' (it kept the old words);
 *  - a screenplay that has only a text opens in the editor with it (it opened empty);
 *  - POST with a text makes the document from it;
 *  - PATCH with screenplayJson reaches an editor that has the screenplay open, whose next
 *    keystroke keeps it, and content is its text;
 *  - PATCH with content alone, for a screenplay with a document, is refused with 409
 *    content_follows_document and changes nothing; without a document it makes one;
 *  - a branch merge takes content from the branch's document, not the branch's own text;
 *  - a package export has what was typed in an open editor a moment ago;
 *  - a snapshot restore wins over an open editor also for a screenplay without a Yjs state:
 *    after the editor stores, the restored text is what is left.
 *
 * (The import and the AI writer's tools: script-import-db and script-chat-db; the package import:
 * project-package-db.) Against the embedded database (`npm run test:bare`) or a SEPARATE test
 * database (never `videoproducer`); skipped without either. Real routers, auth and policy, and
 * real loopback sockets for the editors.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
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
process.chdir(tempDir('script-content-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const Y = await import('yjs');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: breakdownRoutes } = await import('../src/routes/script-breakdown.js');
const { default: screenplayRoutes } = await import('../src/routes/screenplay/index.js');
const { default: snapshotRoutes } = await import('../src/routes/snapshots.js');
const { WebSocket } = await import('ws');
const { setupYjsWebSocket, getHocuspocus } = await import('../src/yjs/setup.js');
const { setupNativeScreenplayBridge } = await import('../src/yjs/native-screenplay.js');
const { screenplayJsonToYjs, storeScreenplayState } = await import('../src/yjs/hocuspocus.js');
const { flushLiveScript } = await import('../src/yjs/restore-live.js');
const { applyOp } = await import('../src/yjs/screenplay-blocks.js');
const { contentOf } = await import('../src/yjs/screenplay-text.js');
const { parseFountain } = await import('../src/lib/fountain-parser.js');
const { buildProjectDocument } = await import('../src/services/project-package/export.js');

const run = randomUUID().slice(0, 8);
const owner = randomUUID();
const workspace = randomUUID();
const tokenOf = (userId: string) => generateAccessToken({ userId, email: `${userId.slice(0, 8)}-${run}@content.test` });
let base = '';
let server: http.Server | undefined;
const liveSockets: { close(): void }[] = [];

const OLD = 'INT. TORGET - DAG\n\nAnna väntar vid fontänen.\n';
const NEW = 'EXT. HAMNEN - NATT\n\nBåten lägger till.\n';
const textOf = (fountain: string) => contentOf(parseFountain(fountain));

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: owner, email: `${owner.slice(0, 8)}-${run}@content.test`, passwordHash: 'x', name: 'user' });
  await db.insert(S.workspaces).values({ id: workspace, name: 'Content test', slug: `content-${run}`, ownerId: owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: workspace, userId: owner, role: 'owner' });
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', breakdownRoutes);
  app.use('/api', screenplayRoutes);
  app.use('/api', snapshotRoutes);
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

async function project() {
  const id = randomUUID();
  await db.insert(S.projects).values({ id, workspaceId: workspace, name: `Content ${run}`, createdById: owner });
  await db.insert(S.projectMembers).values({ projectId: id, userId: owner, role: 'owner' });
  return id;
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
const waitFor = async <T>(what: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T> => {
  for (let i = 0; i < 3000; i++) { const v = await probe(); if (v !== undefined) return v; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error(`never happened: ${what}`);
};

/** The app's screenplay channel: the text of its last snapshot, and a way to type a line. */
async function appEditor(scriptId: string) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/native/screenplay/${scriptId}`, { headers: { Authorization: `Bearer ${tokenOf(owner)}` } });
  const got: any[] = [];
  ws.on('message', (data) => got.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  await waitFor('the first snapshot', () => got.find((m) => m.type === 'snapshot'));
  const last = () => got.filter((m) => m.type === 'snapshot').at(-1);
  const text = () => last().blocks.map((b: any) => b.text).join('\n');
  let seq = 0;
  const type = async (line: string) => {
    const s = ++seq;
    ws.send(JSON.stringify({ type: 'ops', seq: s, ops: [{ op: 'insert', index: last().blocks.length, type: 'action', text: line }] }));
    await waitFor('the ack', () => got.find((m) => m.type === 'ack' && m.seq === s));
  };
  const close = async () => { ws.close(); await waitFor('the socket closed', () => (ws.readyState === ws.CLOSED ? true : undefined)); };
  return { text, type, close };
}

test('a live store of an emptied document writes content \'\': the user emptied the screenplay', { skip }, async () => {
  const p = await project();
  const json = parseFountain(OLD);
  const [script] = await db.insert(S.scripts).values({ projectId: p, name: 'Tömt', content: contentOf(json), format: 'fountain', screenplayJson: json }).returning();
  await storeScreenplayState(script.id, Y.encodeStateAsUpdate(new Y.Doc()));
  const row = await rowOf(script.id);
  assert.equal(row.content, '', 'the old words are not left in content');
  assert.equal(contentOf(row.screenplayJson), '');
  // A state that cannot be read leaves content as it is.
  const [other] = await db.insert(S.scripts).values({ projectId: p, name: 'Oläsbart', content: 'Kvar.', format: 'fountain' }).returning();
  await storeScreenplayState(other.id, new Uint8Array([1, 2, 3, 4, 5]) as any).catch(() => undefined);
  assert.equal((await rowOf(other.id)).content, 'Kvar.');
});

test('a screenplay that has only a text opens in the editor with it, and closing it does not empty content', { skip }, async () => {
  const p = await project();
  const [script] = await db.insert(S.scripts).values({ projectId: p, name: 'Bara text', content: OLD, format: 'fountain' }).returning();
  const app = await appEditor(script.id);
  try {
    assert.ok(app.text().includes('Anna väntar vid fontänen.'), `the editor opened with: ${app.text()}`);
  } finally { await app.close(); }
  await waitFor('the room is gone', () => (getHocuspocus().documents.get(`screenplay-${script.id}`) ? undefined : true));
  const row = await rowOf(script.id);
  assert.equal(row.content, textOf(OLD));
  assert.ok(row.screenplayJson && row.yjsBinary);
});

test('POST with a text makes the document from it: the editor opens with the text', { skip }, async () => {
  const p = await project();
  const r = await call('POST', `/projects/${p}/scripts`, { name: 'Skapat', content: OLD, format: 'plain' });
  assert.equal(r.status, 200, r.text);
  const row = await rowOf(r.json.data.id);
  assert.ok(JSON.stringify(row.screenplayJson).includes('Anna väntar vid fontänen.'));
  assert.equal(row.content, contentOf(row.screenplayJson));
  const app = await appEditor(row.id);
  try { assert.ok(app.text().includes('Anna väntar vid fontänen.'), app.text()); } finally { await app.close(); }
  // Without a text: no document, as before.
  const empty = await call('POST', `/projects/${p}/scripts`, { name: 'Tomt' });
  assert.equal((await rowOf(empty.json.data.id)).screenplayJson, null);
});

test('PATCH with screenplayJson reaches an open editor, its next keystroke keeps it, and content is its text', { skip }, async () => {
  const p = await project();
  const json = parseFountain(OLD);
  const [script] = await db.insert(S.scripts).values({
    projectId: p, name: 'Öppet', content: contentOf(json), format: 'fountain', screenplayJson: json,
    yjsBinary: Buffer.from(screenplayJsonToYjs(json)).toString('base64'),
  }).returning();
  const app = await appEditor(script.id);
  try {
    assert.ok(app.text().includes('Anna väntar'));
    const r = await call('PATCH', `/scripts/${script.id}`, { screenplayJson: parseFountain(NEW), content: 'ett annat ord' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.data.content, textOf(NEW), 'content is the document\'s text, not the one sent');
    assert.equal(r.json.data.yjsBinary, undefined);
    await waitFor('the open editor shows it', () => (app.text().includes('Båten lägger till.') ? true : undefined));
    assert.ok(!app.text().includes('Anna väntar'), app.text());
    await app.type('Appen skrev en rad.');
    const stored = await waitFor('the keystroke is stored', async () => { const row = await rowOf(script.id); return row.content.includes('Appen skrev en rad.') ? row : undefined; });
    assert.ok(stored.content.includes('Båten lägger till.') && !stored.content.includes('Anna väntar'), stored.content);
  } finally { await app.close(); }
});

test('PATCH with content alone is refused with 409 for a screenplay that has a document, and changes nothing', { skip }, async () => {
  const p = await project();
  const json = parseFountain(OLD);
  const [script] = await db.insert(S.scripts).values({ projectId: p, name: 'Dokument', content: contentOf(json), format: 'fountain', screenplayJson: json }).returning();
  const before = await rowOf(script.id);
  const r = await call('PATCH', `/scripts/${script.id}`, { content: 'Något helt annat.' });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'content_follows_document');
  assert.deepEqual(await rowOf(script.id), before);
  // A name or a story beside nothing else is written as before.
  assert.equal((await call('PATCH', `/scripts/${script.id}`, { name: 'Nytt namn' })).status, 200);
  assert.equal((await rowOf(script.id)).content, before.content);
  // Without a document, the text makes one.
  const [bare] = await db.insert(S.scripts).values({ projectId: p, name: 'Utan', content: '', format: 'fountain' }).returning();
  const made = await call('PATCH', `/scripts/${bare.id}`, { content: NEW });
  assert.equal(made.status, 200, made.text);
  const row = await rowOf(bare.id);
  assert.ok(JSON.stringify(row.screenplayJson).includes('Båten lägger till.'));
  assert.equal(row.content, textOf(NEW));
});

test('a branch merge takes content from the branch\'s document, not from the branch\'s own text', { skip }, async () => {
  const p = await project();
  const json = parseFountain(OLD);
  const [script] = await db.insert(S.scripts).values({ projectId: p, name: 'Gren', content: contentOf(json), format: 'fountain', screenplayJson: json }).returning();
  const branch = await call('POST', `/scripts/${script.id}/branches`, { name: 'Mörkare' });
  assert.equal(branch.status, 200, branch.text);
  // A client sends the branch's document with a text of its own that says something else.
  const patched = await call('PATCH', `/scripts/${script.id}/branches/${branch.json.data.id}`, { screenplayJson: parseFountain(NEW), content: 'INT. TORGET - DAG' });
  assert.equal(patched.status, 200, patched.text);
  assert.equal((await call('POST', `/scripts/${script.id}/branches/${branch.json.data.id}/merge`)).status, 200);
  const row = await rowOf(script.id);
  assert.equal(row.content, textOf(NEW));
  assert.equal(row.content, contentOf(row.screenplayJson));
});

test('a package export has what was typed in an open editor a moment ago', { skip }, async () => {
  const p = await project();
  const json = parseFountain(OLD);
  const [script] = await db.insert(S.scripts).values({ projectId: p, name: 'Export', content: contentOf(json), format: 'fountain', screenplayJson: json }).returning();
  const app = await appEditor(script.id);
  try {
    // A keystroke the collaboration server has but has not stored (a web editor's, stored a couple of seconds later).
    const live = getHocuspocus().documents.get(`screenplay-${script.id}`);
    live.transact(() => applyOp(live.getXmlFragment('default'), { op: 'insert', index: 0, type: 'action', text: 'Skrivet just nu.' }));
    assert.ok(!(await rowOf(script.id)).content.includes('Skrivet just nu.'), 'not stored yet: this is the window');
    const { mediaCaller } = await import('../src/lib/own-media.js');
    const built = await buildProjectDocument(p, mediaCaller({ user: { userId: owner }, get: () => undefined }));
    const packaged = built!.document.scripts[0];
    assert.ok(packaged.content.includes('Skrivet just nu.'), packaged.content);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(Buffer.from(packaged.yjsBinary!, 'base64')));
    assert.ok(doc.getXmlFragment('default').toString().includes('Skrivet just nu.'));
  } finally { await app.close(); }
});

test('a snapshot restore wins over an open editor for a screenplay without a Yjs state: after the editor stores, the restored text is left', { skip }, async () => {
  const p = await project();
  const json = parseFountain(OLD);
  // Never opened: a document as JSON, no Yjs state. The snapshot keeps it so.
  const [script] = await db.insert(S.scripts).values({ projectId: p, name: 'Återställt', content: contentOf(json), format: 'fountain', screenplayJson: json }).returning();
  const snap = await call('POST', `/projects/${p}/snapshots`, { name: 'Före' });
  assert.ok(snap.status === 200 || snap.status === 201, snap.text);
  const snapshotId = snap.json.data.id;

  const app = await appEditor(script.id);
  try {
    await app.type('En rad efter ögonblicksbilden.');
    await waitFor('the line is stored', async () => ((await rowOf(script.id)).content.includes('efter ögonblicksbilden') ? true : undefined));
    const r = await call('POST', `/projects/${p}/snapshots/${snapshotId}/restore`);
    assert.equal(r.status, 200, r.text);
    // The open document has the restored text, and so does the editor.
    await waitFor('the editor shows the restored text', () => (!app.text().includes('efter ögonblicksbilden') ? true : undefined));
    assert.ok(app.text().includes('Anna väntar vid fontänen.'), app.text());
    // The editor stores (what the collaboration server does after an edit): the restore is what is left.
    assert.equal(await flushLiveScript(script.id), true);
    const row = await rowOf(script.id);
    assert.ok(!row.content.includes('efter ögonblicksbilden'), `the editor wrote its old text over the restore: ${row.content}`);
    assert.equal(row.content, textOf(OLD));
  } finally { await app.close(); }
});
