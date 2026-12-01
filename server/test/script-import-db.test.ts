/**
 * Importing a script file asks first, and writes nothing before the yes (test round D, R2.1).
 *
 * The import used to write the file's text into `content` AT ONCE, before the app had shown its
 * question; Cancel left it so, and the editor (which reads the Yjs document, else
 * `screenplayJson`) never showed the file even after the yes. Now:
 *
 *  - `POST /scripts/:id/import/preview` reads the file and gives its text and document back, and
 *    the screenplay's row is byte for byte what it was (every column, `updatedAt` too), with no
 *    version saved: a Cancel after it has nothing to undo.
 *  - `POST /scripts/:id/import` (the yes) saves the text as it was as the version "Före import av
 *    <file> <time>", which gives it back, and puts the file's text in `content`, in
 *    `screenplayJson`, and in the document an editor opens next or has open: an app on the
 *    screenplay channel sees the file's text, and its next keystroke keeps it.
 *
 * Against the embedded database (`npm run test:bare`) or a SEPARATE test database (never
 * `videoproducer`); skipped without either. The real routers, auth and policy; real loopback sockets.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';
import { guardServerPaths } from './helpers/no-server-paths.js';

const serverPaths = guardServerPaths();
after(() => serverPaths.assertClean());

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
process.chdir(tempDir('script-import-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: breakdownRoutes, BEFORE_IMPORT } = await import('../src/routes/script-breakdown.js');
const { default: screenplayRoutes } = await import('../src/routes/screenplay/index.js');
const { WebSocket } = await import('ws');
const { setupYjsWebSocket, getHocuspocus } = await import('../src/yjs/setup.js');
const { setupNativeScreenplayBridge } = await import('../src/yjs/native-screenplay.js');
const { screenplayJsonToYjs } = await import('../src/yjs/hocuspocus.js');
const { parseFountain } = await import('../src/lib/fountain-parser.js');

const run = randomUUID().slice(0, 8);
const owner = randomUUID();
const viewer = randomUUID();
const workspace = randomUUID();
const tokenOf = (userId: string) => generateAccessToken({ userId, email: `${userId.slice(0, 8)}-${run}@script-import.test` });
let base = '';
let server: http.Server | undefined;
const liveSockets: { close(): void }[] = [];

const OLD = 'INT. TORGET - DAG\n\nAnna väntar vid fontänen.\n';
const FILE = 'EXT. HAMNEN - NATT\n\nBåten lägger till.\n\nJONAS\nDu kom.\n';
/** The file's text as the import stores it: the text of the document made of it. */
const FILE_AS_STORED = 'EXT. HAMNEN - NATT\nBåten lägger till.\nJONAS\nDu kom.';

before(async () => {
  if (skip) return;
  await db.insert(S.users).values([owner, viewer].map((id) => ({ id, email: `${id.slice(0, 8)}-${run}@script-import.test`, passwordHash: 'x', name: 'user' })));
  await db.insert(S.workspaces).values({ id: workspace, name: 'Script import test', slug: `script-import-${run}`, ownerId: owner });
  await db.insert(S.workspaceMembers).values([{ workspaceId: workspace, userId: owner, role: 'owner' }, { workspaceId: workspace, userId: viewer, role: 'viewer' }]);
  const app = express();
  app.use(express.json());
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
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, [owner, viewer]));
  await db.delete(S.users).where(inArray(S.users.id, [owner, viewer]));
  await (db as any).$client.end();
});

/** A screenplay that has been open in an editor: its text in every field, the Yjs state stored. */
async function screenplay() {
  const project = randomUUID();
  await db.insert(S.projects).values({ id: project, workspaceId: workspace, name: `Import ${run}`, createdById: owner });
  await db.insert(S.projectMembers).values([{ projectId: project, userId: owner, role: 'owner' }, { projectId: project, userId: viewer, role: 'viewer' }]);
  const json = parseFountain(OLD);
  const [script] = await db.insert(S.scripts).values({
    projectId: project, name: 'Manus', content: 'INT. TORGET - DAG\nAnna väntar vid fontänen.', format: 'fountain',
    screenplayJson: json, yjsBinary: Buffer.from(screenplayJsonToYjs(json)).toString('base64'),
  }).returning();
  return script;
}

async function upload(path: string, name: string, content: string, as = owner) {
  const body = new FormData();
  body.append('file', new Blob([content], { type: 'text/plain' }), name);
  const res = await fetch(`${base}/api${path}`, { method: 'POST', headers: { Authorization: `Bearer ${tokenOf(as)}` }, body });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

/** Every column of the row, as stored. */
const rowOf = async (id: string) => (await db.select().from(S.scripts).where(eq(S.scripts.id, id)))[0];
const versionsOf = (id: string) => db.select().from(S.scriptVersions).where(eq(S.scriptVersions.scriptId, id));

const waitFor = async <T>(what: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T> => {
  for (let i = 0; i < 3000; i++) { const v = await probe(); if (v !== undefined) return v; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error(`never happened: ${what}`);
};

/** The app's screenplay channel on a loopback socket: the text of its last snapshot. */
async function appEditor(scriptId: string) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/native/screenplay/${scriptId}`, { headers: { Authorization: `Bearer ${tokenOf(owner)}` } });
  const got: any[] = [];
  ws.on('message', (data) => got.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const text = () => { const last = got.filter((m) => m.type === 'snapshot').at(-1); return last ? last.blocks.map((b: any) => b.text).join('\n') : undefined; };
  const close = async () => { ws.close(); await waitFor('the socket closed', () => (ws.readyState === ws.CLOSED ? true : undefined)); };
  return { ws, got, text, close };
}

test('a preview reads the file and writes nothing: after it (and a Cancel) the screenplay is byte for byte what it was', { skip }, async () => {
  const script = await screenplay();
  const before = await rowOf(script.id);

  const r = await upload(`/scripts/${script.id}/import/preview`, 'p23-e3.fountain', FILE);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.content, FILE);
  assert.equal(r.json.data.format, 'fountain');
  assert.equal(r.json.data.filename, 'p23-e3.fountain');
  assert.ok(JSON.stringify(r.json.data.screenplayJson).includes('Båten lägger till.'), 'the document of the file, for the question\'s comparison');

  // Cancel is the app doing nothing more: the row is exactly as it was, every column.
  const after = await rowOf(script.id);
  assert.deepEqual(after, before);
  assert.equal(after.content, before.content);
  assert.equal(after.yjsBinary, before.yjsBinary);
  assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());
  assert.equal((await versionsOf(script.id)).length, 0, 'no version is saved by a preview');

  // An editor that opens it now has the old text.
  const app = await appEditor(script.id);
  try {
    await waitFor('the app has the text', () => app.text());
    assert.ok(app.text()!.includes('Anna väntar vid fontänen.') && !app.text()!.includes('Båten'), app.text());
  } finally { await app.close(); }
});

test('the preview is refused to a viewer and for a screenplay that is not there, and writes nothing either way', { skip }, async () => {
  const script = await screenplay();
  const before = await rowOf(script.id);
  assert.equal((await upload(`/scripts/${script.id}/import/preview`, 'a.fountain', FILE, viewer)).status, 403);
  assert.equal((await upload(`/scripts/${randomUUID()}/import/preview`, 'a.fountain', FILE)).status, 404);
  assert.deepEqual(await rowOf(script.id), before);
});

test('the yes puts the file\'s text where the editor reads it, and keeps the text before as a version that gives it back', { skip }, async () => {
  const script = await screenplay();
  const before = await rowOf(script.id);
  assert.equal((await upload(`/scripts/${script.id}/import/preview`, 'p23-e3.fountain', FILE)).status, 200);

  const r = await upload(`/scripts/${script.id}/import`, 'p23-e3.fountain', FILE);
  assert.equal(r.status, 200, r.text);
  // `content` is the text of the document stored (yjs/screenplay-text.ts), not the file's own.
  assert.equal(r.json.data.content, FILE_AS_STORED);
  assert.equal(r.json.data.yjsBinary, undefined, 'the Yjs state is not sent');
  const written = await rowOf(script.id);
  assert.equal(written.content, FILE_AS_STORED);
  assert.ok(JSON.stringify(written.screenplayJson).includes('Båten lägger till.'), 'the editor\'s document has the file');
  assert.ok(!JSON.stringify(written.screenplayJson).includes('Anna väntar'), 'and not the old text');

  // The version: the text the editor showed before, which a restore gives back.
  const versions = await versionsOf(script.id);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].content, before.content);
  assert.deepEqual(versions[0].screenplayJson, before.screenplayJson);
  assert.match(versions[0].label!, new RegExp(`^${BEFORE_IMPORT} p23-e3\\.fountain \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d$`));
  assert.deepEqual(r.json.data.previous, { versionId: versions[0].id, label: versions[0].label });

  // An editor that opens the screenplay now shows the file.
  const app = await appEditor(script.id);
  try {
    await waitFor('the app has the file\'s text', () => (app.text()?.includes('Båten lägger till.') ? true : undefined));
    assert.ok(!app.text()!.includes('Anna väntar'), app.text());
  } finally { await app.close(); }

  // The version gives the old text back (the app puts what the restore answers in its editor).
  const restore = await fetch(`${base}/api/scripts/${script.id}/versions/${versions[0].id}/restore`, { method: 'POST', headers: { Authorization: `Bearer ${tokenOf(owner)}` } });
  const restored = await restore.json() as any;
  assert.equal(restore.status, 200, JSON.stringify(restored));
  assert.equal(restored.data.content, before.content);
  assert.deepEqual(restored.data.screenplayJson, before.screenplayJson);
});

test('with the screenplay open in the app, the yes reaches it, and its next keystroke keeps the file\'s text', { skip }, async () => {
  const script = await screenplay();
  await waitFor('the collaboration server is ready', () => (getHocuspocus() ? true : undefined));
  const app = await appEditor(script.id);
  try {
    await waitFor('the app has the old text', () => (app.text()?.includes('Anna väntar') ? true : undefined));
    assert.equal((await upload(`/scripts/${script.id}/import/preview`, 'p23-e3.fountain', FILE)).status, 200);
    // While the question is up the open editor still has the old text: the preview changed nothing.
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(app.text()!.includes('Anna väntar') && !app.text()!.includes('Båten'), app.text());

    assert.equal((await upload(`/scripts/${script.id}/import`, 'p23-e3.fountain', FILE)).status, 200);
    await waitFor('the open app shows the file\'s text', () => (app.text()?.includes('Båten lägger till.') ? true : undefined));
    assert.ok(!app.text()!.includes('Anna väntar'), app.text());

    const blocks = app.got.filter((m) => m.type === 'snapshot').at(-1).blocks.length;
    app.ws.send(JSON.stringify({ type: 'ops', seq: 1, ops: [{ op: 'insert', index: blocks, type: 'action', text: 'Appen skrev en rad.' }] }));
    await waitFor('the ack', () => app.got.find((m) => m.type === 'ack' && m.seq === 1));
    const stored = await waitFor('the app\'s line is stored', async () => {
      const row = await rowOf(script.id);
      return row.content.includes('Appen skrev en rad.') ? row : undefined;
    });
    assert.ok(stored.content.includes('Båten lägger till.') && !stored.content.includes('Anna väntar'), stored.content);
  } finally { await app.close(); }
});
