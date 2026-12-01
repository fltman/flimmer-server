/**
 * The rest of the transcripts: a film's own sound has its
 * transcript on the take's ASSET, checked like a clip's against the film's length; the
 * project's transcripts are searched on the server (nothing is sent anywhere), with each hit's
 * word and its time in the file; the workspace's asset search finds a film by its words. Own
 * database (DB_DRIVER=pglite); every word is made up.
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
});
delete process.env.UPLOADS_DIR;
delete process.env.DATA_DIR;
const cwd = tempDir('transcripts-more');
process.chdir(cwd);

const realFetch = globalThis.fetch;
const outbound: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname !== '127.0.0.1') { outbound.push(target.host); throw new Error('no network in this test'); }
  return realFetch(input, init);
}) as typeof fetch;

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');
const { default: searchRoutes } = await import('../src/routes/search.js');
const { transcriptHits } = await import('../src/lib/transcript.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), viewer: randomUUID(), workspace: randomUUID(), project: randomUUID(), film: randomUUID(), picture: randomUUID(), clip: randomUUID() };
type Who = 'owner' | 'viewer';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@transcripts.test` });
let base = '';
let server: http.Server | undefined;
const call = (who: Who, method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
  method, headers: { Authorization: `Bearer ${token(who)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
});

const transcript = (extra: Record<string, unknown> = {}) => ({
  timeBase: 'file', language: 'sv-SE',
  words: [
    { text: 'God', start: 0.4, end: 0.6 }, { text: 'morgon.', start: 0.62, end: 1.1 },
    { text: 'Båten', start: 1.5, end: 1.9 }, { text: 'går', start: 1.95, end: 2.2 }, { text: 'klockan', start: 2.3, end: 2.8 }, { text: 'sju.', start: 2.85, end: 3.2 },
  ],
  source: { app: 'jammer', engine: 'whisper', local: true }, media: { duration: 4.0 }, ...extra,
});

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'viewer'] as const).map((who) => ({ id: ids[who], email: `${who}-${run}@transcripts.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Ord', slug: `words2-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([{ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' }, { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' }]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Hamnen', createdById: ids.owner });
  await db.insert(S.projectMembers).values([{ projectId: ids.project, userId: ids.owner, role: 'owner' }, { projectId: ids.project, userId: ids.viewer, role: 'viewer' }]);
  // The film's own file is not on disk here: its length comes from its metadata.
  await db.insert(S.assets).values([
    { id: ids.film, workspaceId: ids.workspace, projectId: ids.project, type: 'video', url: `/uploads/generated/${ids.film}.mp4`, filename: 'hamnen.mp4', mimeType: 'video/mp4', fileSize: 1, createdById: ids.owner, metadata: { duration: 4.0 } },
    { id: ids.picture, workspaceId: ids.workspace, projectId: ids.project, type: 'image', url: `/uploads/generated/${ids.picture}.png`, filename: 'bild.png', mimeType: 'image/png', fileSize: 1, createdById: ids.owner },
  ]);
  await db.insert(S.audioTracks).values({ id: ids.clip, projectId: ids.project, filename: `${ids.clip}.wav`, originalName: 'berattare.wav', url: `/uploads/audio/${ids.clip}.wav`, duration: 4.0, endTime: 4.0 });
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', audioRoutes);
  app.use('/api', searchRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.transcripts).where(eq(S.transcripts.projectId, ids.project));
    await db.delete(S.audioTracks).where(eq(S.audioTracks.projectId, ids.project));
    await db.delete(S.assets).where(eq(S.assets.projectId, ids.project));
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    for (const id of [ids.owner, ids.viewer]) await db.delete(S.users).where(eq(S.users.id, id));
  }
  globalThis.fetch = realFetch;
});

test('the hits of a query: folded, on a word\'s beginning, in order', () => {
  const words = transcript().words;
  assert.deepEqual(transcriptHits(words, 'baten gar'), [{ word: 2, start: 1.5, end: 2.2 }]);
  assert.deepEqual(transcriptHits(words, 'MORGON'), [{ word: 1, start: 0.62, end: 1.1 }]);
  assert.deepEqual(transcriptHits(words, 'sju klockan'), []);
  assert.deepEqual(transcriptHits(words, '  '), []);
});

test("a film's own sound: stored on its asset, checked against the film's length, read, removed", { skip }, async () => {
  const path = `/projects/${ids.project}/assets/${ids.film}/transcript`;
  assert.equal((await call('owner', 'GET', path)).status, 404);
  const wrong = await call('owner', 'PUT', path, transcript({ media: { duration: 6.0 } }));
  assert.equal(wrong.status, 422);
  assert.equal((await wrong.json() as { code: string }).code, 'transcript_duration_mismatch');
  assert.equal((await call('viewer', 'PUT', path, transcript())).status, 403, 'a viewer stores nothing');
  const put = await call('owner', 'PUT', path, transcript());
  assert.equal(put.status, 200, await put.clone().text());
  const stored = (await put.json() as { data: { transcript: { assetId: string; clipId: null; text: string } } }).data.transcript;
  assert.equal(stored.assetId, ids.film);
  assert.equal(stored.clipId, null);
  assert.equal(stored.text, 'God morgon. Båten går klockan sju.');
  const got = await call('viewer', 'GET', path);
  assert.equal(got.status, 200, 'a viewer reads it');
  // A picture has no sound; another project's film is not this one.
  assert.equal((await call('owner', 'PUT', `/projects/${ids.project}/assets/${ids.picture}/transcript`, transcript())).status, 404);
  assert.equal((await call('owner', 'DELETE', path)).status, 200);
  assert.equal((await call('owner', 'GET', path)).status, 404);
});

test("the project's transcripts are searched on the server, with each hit's time in the file; the workspace search finds the film", { skip }, async () => {
  assert.equal((await call('owner', 'PUT', `/projects/${ids.project}/assets/${ids.film}/transcript`, transcript())).status, 200);
  assert.equal((await call('owner', 'PUT', `/projects/${ids.project}/audio/${ids.clip}/transcript`, transcript({
    words: [{ text: 'Båten', start: 0.2, end: 0.5 }, { text: 'kommer.', start: 0.6, end: 1.0 }],
  }))).status, 200);
  const res = await call('viewer', 'GET', `/projects/${ids.project}/transcripts/search?q=${encodeURIComponent('baten')}`);
  assert.equal(res.status, 200, await res.clone().text());
  const found = (await res.json() as { data: Array<{ clipId: string | null; assetId: string | null; hits: Array<{ word: number; start: number }> }> }).data;
  assert.equal(found.length, 2);
  assert.deepEqual(found.find((f) => f.assetId === ids.film)?.hits, [{ word: 2, start: 1.5, end: 1.9 }]);
  assert.deepEqual(found.find((f) => f.clipId === ids.clip)?.hits, [{ word: 0, start: 0.2, end: 0.5 }]);
  const two = await call('owner', 'GET', `/projects/${ids.project}/transcripts/search?q=${encodeURIComponent('går klockan')}`);
  assert.equal((await two.json() as { data: unknown[] }).data.length, 1);
  assert.equal((await call('owner', 'GET', `/projects/${ids.project}/transcripts/search?q=a`)).status, 400);

  const ws = await call('owner', 'GET', `/workspaces/${ids.workspace}/search?q=${encodeURIComponent('klockan')}`);
  const assetsFound = (await ws.json() as { data: Array<{ id: string }> }).data.map((a) => a.id);
  assert.deepEqual(assetsFound, [ids.film], 'the film is found by its words');
  assert.deepEqual(outbound, [], 'nothing was sent anywhere');
});

test("the Copilot's get_transcript reads the stored words and says where they came from; it sends nothing", { skip }, async () => {
  const { getTranscriptForTool } = await import('../src/services/transcript-tool.js');
  const { COPILOT_TOOLS } = await import('../src/routes/copilot.js');
  assert.ok(COPILOT_TOOLS.some((t) => t.function.name === 'get_transcript'));
  const list = await getTranscriptForTool(ids.project, {});
  assert.match(list, new RegExp(`clipId: ${ids.clip}`));
  assert.match(list, new RegExp(`assetId: ${ids.film}`));
  const one = await getTranscriptForTool(ids.project, { assetId: ids.film });
  assert.match(one, /Text: God morgon\. Båten går klockan sju\./);
  assert.match(one, /made on the Mac; the sound did not leave it/);
  assert.match(one, /^1\.50 Båten$/m);
  assert.match(await getTranscriptForTool(ids.project, { clipId: randomUUID() }), /has no transcript/);
  // A name where the id belongs (C21): the clip by its name, or the list to call again with.
  assert.match(await getTranscriptForTool(ids.project, { clipId: 'Berattare' }), new RegExp(`^Transcript of the audio clip ${ids.clip}`));
  assert.match(await getTranscriptForTool(ids.project, { clipId: 'hamnen' }), new RegExp(`^Transcript of the film ${ids.film}`));
  const unknown = await getTranscriptForTool(ids.project, { clipId: 'Fyren' });
  assert.match(unknown, /^"Fyren" is not the id or the name/);
  assert.match(unknown, new RegExp(`"berattare\\.wav" \\(clipId: ${ids.clip}\\)`));
  assert.match(await getTranscriptForTool(randomUUID(), {}), /No clip or film/);
  assert.deepEqual(outbound, []);
});
