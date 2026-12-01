/**
 * Speech made with a cloned voice is marked as such (lib/cloned-voice.ts):
 *
 * - PATCH …/audio/:id `{clonedVoice}` sets the mark; the clips' JSON says `clonedVoice` (left out
 *   when a clip has none); null, a half object or an unknown field in it are refused (400) and the
 *   mark stays; a PATCH of anything else leaves it.
 * - A take (upload-wav with `sourceTrackId`) of a marked clip gets its original's mark; a take of
 *   an unmarked clip has none.
 * - A WAV whose LIST/INFO comment (ICMT) is that line (Jämmer's Overdub writes it) is marked when
 *   it is recorded; another comment, or none, marks nothing.
 * - The words are Jämmer's ("Contains speech made with a cloned voice: <name> (<provider>, <model>).").
 *
 * Own database (DB_DRIVER=pglite, never `videoproducer`), own temporary folder, no provider. The
 * voice is made up ("Påhittad röst"); no real person's voice is named or cloned here.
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
const cwd = tempDir('cloned-voice');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: audioRoutes } = await import('../src/routes/audio.js');
const { clonedVoiceOf, clonedVoiceNote, clonedVoiceFromNote } = await import('../src/lib/cloned-voice.js');

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID(), project: randomUUID(), track: randomUUID() };
const token = () => generateAccessToken({ userId: ids.owner, email: `owner-${run}@cloned-voice.test` });
const VOICE = { voiceName: 'Påhittad röst', provider: 'elevenlabs', model: 'eleven_multilingual_v2' };
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@cloned-voice.test`, passwordHash: 'x', name: 'Owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Röster', slug: `voices-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Hörspelet', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  await db.insert(S.timelineTracks).values({ id: ids.track, projectId: ids.project, name: 'Dialog', position: 0 });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', audioRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await (db as any).$client.end();
});

/** A clip row (no file: nothing here reads one). */
async function clip(name: string): Promise<string> {
  const id = randomUUID();
  await db.insert(S.audioTracks).values({
    id, projectId: ids.project, filename: `${id}.wav`, originalName: name, url: `/uploads/audio/${id}.wav`, duration: 2, endTime: 2, trackId: ids.track,
  });
  return id;
}
const stored = async (id: string) => (await db.select({ v: S.audioTracks.clonedVoice }).from(S.audioTracks).where(eq(S.audioTracks.id, id)))[0]?.v ?? null;
const patch = (id: string, body: unknown) => fetch(`${base}/api/projects/${ids.project}/audio/${id}`, {
  method: 'PATCH', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const listed = async () => ((await (await fetch(`${base}/api/projects/${ids.project}/audio`, { headers: { Authorization: `Bearer ${token()}` } })).json()) as any).data as any[];

/** A short made-up 16-bit mono WAV (silence), with a LIST/INFO ICMT after the samples when `comment`. */
function wav(seconds = 0.5, rate = 48000, comment?: string): Buffer {
  const data = Buffer.alloc(Math.round(seconds * rate) * 2);
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(1, 8); fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(rate, 12); fmt.writeUInt32LE(rate * 2, 16); fmt.writeUInt16LE(2, 20); fmt.writeUInt16LE(16, 22);
  const head = Buffer.alloc(8); head.write('data', 0); head.writeUInt32LE(data.length, 4);
  let list = Buffer.alloc(0);
  if (comment !== undefined) {
    const text = Buffer.concat([Buffer.from(comment, 'utf8'), Buffer.from([0])]);
    const padded = text.length % 2 ? Buffer.concat([text, Buffer.from([0])]) : text;
    const sub = Buffer.alloc(8); sub.write('ICMT', 0); sub.writeUInt32LE(text.length, 4);
    const payload = Buffer.concat([Buffer.from('INFO'), sub, padded]);
    const lh = Buffer.alloc(8); lh.write('LIST', 0); lh.writeUInt32LE(payload.length, 4);
    list = Buffer.concat([lh, payload]);
  }
  const body = Buffer.concat([Buffer.from('WAVE'), fmt, head, data, list]);
  const riff = Buffer.alloc(8); riff.write('RIFF', 0); riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}
const uploadTake = (source: string, name: string) =>
  fetch(`${base}/api/projects/${ids.project}/audio/upload-wav?name=${encodeURIComponent(name)}&sourceTrackId=${source}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'audio/wav' }, body: new Uint8Array(wav()),
  });
const uploadWav = (name: string, comment?: string) =>
  fetch(`${base}/api/projects/${ids.project}/audio/upload-wav?name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'audio/wav' }, body: new Uint8Array(wav(0.5, 48000, comment)),
  });
/** The line Jämmer's Overdub writes in an exported WAV (Jämmer `Overdub.syntheticNote`), with a made-up voice. */
const JAMMER_NOTE = "Contains speech made with a cloned voice: Påhittad röst (elevenlabs, eleven_multilingual_v2). Made by Jammer's Overdub with the voice owner's consent recorded in the project.";

test('the mark and its line: Jämmer\'s words, a closed object, a model that may be unknown', () => {
  assert.equal(clonedVoiceNote(VOICE), 'Contains speech made with a cloned voice: Påhittad röst (elevenlabs, eleven_multilingual_v2).');
  assert.equal(clonedVoiceNote({ voiceName: 'Påhittad röst', provider: 'elevenlabs', model: null }), 'Contains speech made with a cloned voice: Påhittad röst (elevenlabs).');
  assert.deepEqual(clonedVoiceOf({ voiceName: 'A', provider: 'elevenlabs' }), { voiceName: 'A', provider: 'elevenlabs', model: null });
  for (const bad of [null, undefined, 'x', {}, { voiceName: 'A' }, { voiceName: '', provider: 'p' }, { ...VOICE, extra: 1 }, true]) {
    assert.equal(clonedVoiceOf(bad), null, JSON.stringify(bad));
  }
});

test('the mark from a WAV\'s comment: Jämmer\'s line, its first voice, and nothing from any other line', () => {
  assert.deepEqual(clonedVoiceFromNote(JAMMER_NOTE), VOICE);
  assert.deepEqual(clonedVoiceFromNote(clonedVoiceNote(VOICE)), VOICE, 'Flimmer\'s own line reads back');
  assert.deepEqual(clonedVoiceFromNote('Contains speech made with a cloned voice: A (elevenlabs, m1); B (elevenlabs, m2). Made by Jammer.'),
    { voiceName: 'A', provider: 'elevenlabs', model: 'm1' });
  assert.deepEqual(clonedVoiceFromNote('Contains speech made with a cloned voice: Påhittad röst (elevenlabs).'), { voiceName: 'Påhittad röst', provider: 'elevenlabs', model: null });
  for (const other of [null, undefined, '', 'Recorded in Jämmer', 'contains speech made with a cloned voice: A (p, m).', 'Contains speech made with a cloned voice: ', 'Contains speech made with a cloned voice: no brackets.']) {
    assert.equal(clonedVoiceFromNote(other), null, String(other));
  }
});

test('a WAV that says it contains speech made with a cloned voice (Jämmer\'s Overdub) is marked when it is recorded; another comment marks nothing', { skip }, async () => {
  let res = await uploadWav('Overdub.wav', JAMMER_NOTE);
  assert.equal(res.status, 200, await res.clone().text());
  const marked = (await res.json() as any).data;
  assert.deepEqual(marked.clonedVoice, VOICE);
  assert.deepEqual(await stored(marked.id), VOICE);
  for (const comment of [undefined, 'Recorded in Jämmer']) {
    res = await uploadWav('Vanlig.wav', comment);
    assert.equal(res.status, 200, await res.clone().text());
    const plain = (await res.json() as any).data;
    assert.equal('clonedVoice' in plain, false, String(comment));
    assert.equal(await stored(plain.id), null);
  }
});

test('PATCH sets the mark, the clips\' JSON says it, and nothing takes it away', { skip }, async () => {
  const marked = await clip('Repliken.wav');
  const plain = await clip('Musiken.wav');
  // Before: no clip has the field.
  for (const c of (await listed()).filter((c) => [marked, plain].includes(c.id))) assert.equal('clonedVoice' in c, false, c.originalName);

  let res = await patch(marked, { clonedVoice: VOICE });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await stored(marked), VOICE);
  const after = await listed();
  assert.deepEqual(after.find((c) => c.id === marked).clonedVoice, VOICE);
  assert.equal('clonedVoice' in after.find((c) => c.id === plain), false, 'a clip without a mark has no field');

  // Null, a half mark, an unknown field in it: refused, and the mark stays as it was.
  for (const body of [{ clonedVoice: null }, { clonedVoice: { voiceName: 'Annan' } }, { clonedVoice: { ...VOICE, consent: true } }, { clonedVoice: false }]) {
    res = await patch(marked, body);
    assert.equal(res.status, 400, `${JSON.stringify(body)}: ${await res.clone().text()}`);
    assert.deepEqual(await stored(marked), VOICE, JSON.stringify(body));
  }
  // Anything else changes, the mark does not.
  res = await patch(marked, { volume: 0.5, muted: true });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await stored(marked), VOICE);
  // A model the app does not know is allowed (a voice-over made before it was recorded).
  res = await patch(plain, { clonedVoice: { voiceName: 'Påhittad röst', provider: 'elevenlabs' } });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual((await listed()).find((c) => c.id === plain).clonedVoice, { voiceName: 'Påhittad röst', provider: 'elevenlabs', model: null });
});

test('a take of a marked clip (a sibling\'s new take) gets its original\'s mark; a take of an unmarked one has none', { skip }, async () => {
  const original = await clip('Repliken.wav');
  assert.equal((await patch(original, { clonedVoice: VOICE })).status, 200);
  let res = await uploadTake(original, 'Repliken (Jämmer).wav');
  assert.equal(res.status, 200, await res.clone().text());
  const take = (await res.json() as any).data;
  assert.equal(take.sourceTrackId, original);
  assert.deepEqual(take.clonedVoice, VOICE, 'the answer says it');
  assert.deepEqual(await stored(take.id), VOICE, 'and the row has it');
  // A take of the take: still the same voice.
  res = await uploadTake(take.id, 'Repliken (Jämmer 2).wav');
  assert.deepEqual((await res.json() as any).data.clonedVoice, VOICE);

  const plain = await clip('Musiken.wav');
  res = await uploadTake(plain, 'Musiken (Jämmer).wav');
  assert.equal(res.status, 200, await res.clone().text());
  const plainTake = (await res.json() as any).data;
  assert.equal('clonedVoice' in plainTake, false);
  assert.equal(await stored(plainTake.id), null);
});
