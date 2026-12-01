/**
 * A clip's transcript: stored per audio clip, times in the
 * clip's file, checked before it is stored (time base, length, words in range and in order, a
 * source that says whether the sound left the Mac and to which provider, the word limit), a
 * corrected one replaced only on request, read and removed, gone with its clip, and refused for
 * a viewer. Own database (DB_DRIVER=pglite); every word is made up.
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
process.chdir(tempDir('transcripts'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), viewer: randomUUID(), workspace: randomUUID(), project: randomUUID(), clip: randomUUID(), other: randomUUID() };
type Who = 'owner' | 'viewer';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@transcripts.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'viewer'] as const).map((who) => ({ id: ids[who], email: `${who}-${run}@transcripts.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Ord', slug: `words-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([{ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' }, { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' }]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Hamnen', createdById: ids.owner });
  await db.insert(S.projectMembers).values([{ projectId: ids.project, userId: ids.owner, role: 'owner' }, { projectId: ids.project, userId: ids.viewer, role: 'viewer' }]);
  for (const id of [ids.clip, ids.other]) {
    await db.insert(S.audioTracks).values({ id, projectId: ids.project, filename: `${id}.wav`, originalName: 'berattare.wav', url: `/uploads/audio/${id}.wav`, duration: 6.249, endTime: 6.249 });
  }
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', audioRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${ids.project}/audio`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await (db as any).$client.end();
});

const body = (extra: Record<string, unknown> = {}) => ({
  timeBase: 'file', language: 'sv-SE',
  words: [{ text: 'God', start: 0.42, end: 0.61, confidence: 0.97, speaker: 'Berättaren' }, { text: 'morgon.', start: 0.62, end: 1.1 }],
  speakers: [{ id: 's1', name: 'Berättaren' }],
  source: { app: 'jammer', engine: 'whisper', model: 'kb-whisper-large', local: true },
  media: { duration: 6.25 },
  ...extra,
});

async function call(who: Who, method: string, clip: string, payload?: unknown) {
  const res = await fetch(`${base}/${clip}/transcript`, {
    method, headers: { Authorization: `Bearer ${token(who)}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

test('a transcript is stored, read and removed; a corrected one is replaced only on request', { skip }, async () => {
  assert.equal((await call('owner', 'GET', ids.clip)).status, 404);
  const put = await call('owner', 'PUT', ids.clip, body());
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(put.json.data.replaced, false);
  const got = await call('viewer', 'GET', ids.clip);
  assert.equal(got.status, 200);
  assert.equal(got.json.data.text, 'God morgon.');
  assert.equal(got.json.data.words.length, 2);
  assert.deepEqual(got.json.data.source, { app: 'jammer', engine: 'whisper', model: 'kb-whisper-large', local: true });
  assert.equal(got.json.data.edited, false);
  // A person's correction.
  const edited = await call('owner', 'PUT', ids.clip, body({ edited: true, words: [{ text: 'God', start: 0.42, end: 0.61 }, { text: 'kväll.', start: 0.62, end: 1.1 }] }));
  assert.equal(edited.json.data.replaced, true);
  // A machine transcript does not replace it silently …
  const blocked = await call('owner', 'PUT', ids.clip, body());
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'transcript_edited_exists');
  // … only on request, and it says so.
  const replaced = await call('owner', 'PUT', ids.clip, body({ replaceEdited: true }));
  assert.equal(replaced.status, 200);
  assert.equal(replaced.json.data.replacedEdited, true);
  assert.equal((await call('viewer', 'PUT', ids.clip, body())).status, 403, 'a viewer stores none');
  assert.equal((await call('viewer', 'DELETE', ids.clip)).status, 403);
  assert.equal((await call('owner', 'DELETE', ids.clip)).status, 200);
  assert.equal((await call('owner', 'GET', ids.clip)).status, 404);
});

test('every check, before anything is stored', { skip }, async () => {
  const refused = async (payload: unknown, status: number, code: string) => {
    const r = await call('owner', 'PUT', ids.other, payload);
    assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, code);
    return r.json;
  };
  await refused(body({ timeBase: 'timeline' }), 422, 'transcript_time_base');
  const length = await refused(body({ media: { duration: 7.5 } }), 422, 'transcript_duration_mismatch');
  assert.equal(length.expected, 6.249);
  assert.equal((await refused(body({ words: [{ text: 'x', start: 6.9, end: 7.2 }] }), 422, 'transcript_words_out_of_range')).word, 0);
  await refused(body({ words: [{ text: 'x', start: 1, end: 0.5 }] }), 422, 'transcript_words_out_of_range');
  assert.equal((await refused(body({ words: [{ text: 'a', start: 2, end: 2.5 }, { text: 'b', start: 1, end: 1.5 }] }), 422, 'transcript_words_not_ordered')).word, 1);
  await refused(body({ source: { engine: 'whisper', local: false } }), 422, 'transcript_source_provider');
  const many = Array.from({ length: 50_001 }, (_, i) => ({ text: 'ord', start: i * 0.0001, end: i * 0.0001 }));
  assert.equal((await refused(body({ words: many }), 413, 'transcript_too_large')).maxWords, 50_000);
  await refused(body({ gain: 2 }), 400, 'unknown_field');
  assert.equal((await call('owner', 'GET', ids.other)).status, 404, 'nothing was stored');
  // A transcript of sound that left the Mac, with its provider: taken.
  assert.equal((await call('owner', 'PUT', ids.other, body({ source: { engine: 'scribe', local: false, provider: 'elevenlabs' } }))).status, 200);
});

test('the transcript goes with its clip', { skip }, async () => {
  assert.equal((await call('owner', 'PUT', ids.clip, body())).status, 200);
  await db.delete(S.audioTracks).where(eq(S.audioTracks.id, ids.clip));
  assert.deepEqual(await db.select().from(S.transcripts).where(eq(S.transcripts.audioTrackId, ids.clip)), []);
});
