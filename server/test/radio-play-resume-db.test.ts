/**
 * A radio play that is being generated is never left stuck, and a line that is paid for is never
 * lost (lib/radio-play-runs.ts), on the real router behind the real auth, policy and
 * body check, on the real database (PGlite), with a FAKE ElevenLabs (the provider transport is
 * replaced and counts every call; nothing leaves the process, and a request to any other address
 * fails the test):
 *
 *  - a run that ends after line 2 of 5 (the third call never answers: the process "dies" there,
 *    outside the route's catch) has the two lines saved; after the start's recovery the play is
 *    `draft`, and a new Generera makes three calls, not five;
 *  - the start's recovery and the claim on a shared database (PostgreSQL) take a play as left
 *    over only when it is ten minutes untouched; with the embedded database, at once;
 *  - a generate while the play is being generated is 409 `generation_in_progress`;
 *  - Avbryt in the middle: the play is `draft`, the line on its way is finished and saved, no
 *    more calls are made, and the answer is the play; again it is 409 `not_generating`;
 *  - an outsider gets 404 for cancel and generate, and nothing is called;
 *  - a line changed after a stop is made again, and its old sound stays until the new is stored;
 *  - a read shows a left-over play as the draft it is;
 *  - `GET /api/auth/me` says `server.radioPlayResume`.
 *
 * Own database (DB_DRIVER=pglite, never `videoproducer`), own temporary folder. The voices and the
 * key are made up; no real person's voice is named.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
  // A made-up key: what the app passes from its Keychain in local mode. Never a real one.
  ELEVENLABS_API_KEY: 'made-up-elevenlabs-key-for-tests',
});
delete process.env.FLIMMER_MODE;
for (const name of ['DATA_DIR', 'UPLOADS_DIR']) delete process.env[name];
process.chdir(tempDir('radio-play-resume'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { replaceProviderTransportForTests } = await import('../src/lib/provider-hosts.js');
const { uploadsDir } = await import('../src/lib/paths.js');
const { default: radioPlayRoutes } = await import('../src/routes/radio-play.js');
const runs = await import('../src/lib/radio-play-runs.js');
const { sessionServerInfo } = await import('../src/lib/auto-analyze.js');

// ElevenLabs is offered only in local mode (read per call: lib/provider-offer.ts). Set after the
// database is open: local mode's database needs the helper's folder lock, which a test has not.
process.env.FLIMMER_MODE = 'local';
after(() => { delete process.env.FLIMMER_MODE; });

// MARK: - The fake ElevenLabs

const MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(400)]);
let speechCalls = 0;
let spoken: string[] = [];
/** The call (1-based) that never answers: the process ends there. */
let hangOn: number | null = null;
/** The call that waits until `release()`; `reached` resolves when it has come. */
let holdOn: number | null = null;
let reached: () => void = () => {};
let reachedHold: Promise<void> = Promise.resolve();
let release: () => void = () => {};
let released: Promise<void> = Promise.resolve();
const elsewhere: string[] = [];

function holdCall(n: number) {
  holdOn = n;
  reachedHold = new Promise((r) => { reached = r; });
  released = new Promise((r) => { release = r; });
}

const restoreTransport = replaceProviderTransportForTests(async (input, init) => {
  const address = String(input);
  if (!address.startsWith('https://api.elevenlabs.io/')) { elsewhere.push(address); throw new Error('only the fake ElevenLabs may be reached'); }
  if (address.includes('/voices')) {
    return new Response(JSON.stringify({ voices: [
      { voice_id: 'made-up-voice-a', name: 'Påhittad A', category: 'premade' },
      { voice_id: 'made-up-voice-b', name: 'Påhittad B', category: 'premade' },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  speechCalls += 1;
  const n = speechCalls;
  spoken.push(String(JSON.parse(String(init?.body ?? '{}')).text ?? ''));
  if (n === hangOn) return new Promise<Response>(() => {});   // never answers
  if (n === holdOn) { reached(); await released; }
  return new Response(MP3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
});
after(() => restoreTransport());

// MARK: - The server

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), outsider: randomUUID(), workspace: randomUUID(), other: randomUUID(), project: randomUUID() };
const token = (user = ids.owner) => generateAccessToken({ userId: user, email: `${user === ids.owner ? 'owner' : 'outsider'}-${run}@radio-resume.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values([
    { id: ids.owner, email: `owner-${run}@radio-resume.test`, passwordHash: 'x', name: 'Owner' },
    { id: ids.outsider, email: `outsider-${run}@radio-resume.test`, passwordHash: 'x', name: 'Outsider' },
  ]);
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Hörspel', slug: `radio-resume-${run}`, ownerId: ids.owner },
    { id: ids.other, name: 'Någon annans', slug: `radio-resume-other-${run}`, ownerId: ids.outsider },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.other, userId: ids.outsider, role: 'owner' },
  ]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Avsnittet', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', radioPlayRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.other]));
  await db.delete(S.users).where(inArray(S.users.id, [ids.owner, ids.outsider]));
  await (db as any).$client.end();
});

beforeEach(() => {
  speechCalls = 0;
  spoken = [];
  hangOn = null;
  holdOn = null;
  elsewhere.length = 0;
});

async function call(method: string, p: string, body?: unknown, user = ids.owner, signal?: AbortSignal) {
  const res = await fetch(base + p, {
    method, signal,
    headers: { Authorization: `Bearer ${token(user)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const LINES = ['Båten går klockan sju.', 'Jag hinner inte.', 'Då får du simma.', 'Mycket roligt.', 'Vi ses vid kajen.'];

/** A play of `lines` lines, ANNA and BO in turn, both cast. */
async function play(lines = LINES, extra: Partial<typeof S.radioPlays.$inferInsert> = {}): Promise<string> {
  const id = randomUUID();
  await db.insert(S.radioPlays).values({
    id, projectId: ids.project, name: `Avsnitt ${id.slice(0, 4)}`, status: 'draft', createdById: ids.owner,
    voiceAssignments: { ANNA: 'made-up-voice-a', BO: 'made-up-voice-b' },
    segments: lines.map((line, i) => ({ characterName: i % 2 ? 'BO' : 'ANNA', line })),
    ...extra,
  });
  return id;
}
const row = async (id: string) => (await db.select().from(S.radioPlays).where(eq(S.radioPlays.id, id)))[0];
const made = (r: { segments: any[] | null }) => (r.segments ?? []).filter((s) => s.audioUrl);
const fileOf = (audioUrl: string) => path.join(uploadsDir('voiceover'), path.basename(audioUrl));

async function until(what: string, condition: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

// MARK: - A process that ends in the middle

test('a run that ends after line 2 of 5 keeps both lines; after the start\'s recovery it is a draft, and Generera makes three calls, not five', { skip, timeout: 60_000 }, async () => {
  const id = await play();
  hangOn = 3;
  const gone = new AbortController();
  const first = call('POST', `/radio-plays/${id}/generate`, {}, ids.owner, gone.signal).catch(() => null);
  await until('the third line to be on its way', () => speechCalls === 3);

  // What a process that ends HERE leaves: the route's catch never runs.
  const left = await row(id);
  assert.equal(left.status, 'generating');
  const kept = made(left);
  assert.equal(kept.length, 2, 'the two paid lines are saved, each as soon as its sound was stored');
  assert.deepEqual((left.segments ?? []).map((s: any) => Boolean(s.audioUrl)), [true, true, false, false, false]);
  for (const seg of kept) {
    assert.ok(fs.existsSync(fileOf(seg.audioUrl)), 'and their files are there');
    assert.equal(seg.audioLine, seg.line, 'each with the text it was made from');
    assert.deepEqual(seg.voiceSettings, { stability: 0.5, similarity: 0.75 });
    assert.equal(seg.voiceModel, 'eleven_multilingual_v2');
  }
  gone.abort();
  await first;
  runs.forgetRunsForTests();   // the process is gone: nothing in memory runs the play

  // The next start: back to draft, the saved lines kept.
  assert.ok(await runs.recoverRadioPlays({ single: true, log: false }) >= 1);
  const recovered = await row(id);
  assert.equal(recovered.status, 'draft');
  assert.equal(made(recovered).length, 2);

  // Generera again: only the three that are missing are made (and billed).
  hangOn = null;
  speechCalls = 0;
  spoken = [];
  const again = await call('POST', `/radio-plays/${id}/generate`, {});
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.data.status, 'completed');
  assert.equal(speechCalls, 3, 'three calls, not five');
  assert.deepEqual(spoken, LINES.slice(2));
  assert.equal(made(again.json.data).length, 5);
  assert.deepEqual(elsewhere, []);
});

test('on a shared database a play is left over only when ten minutes untouched; with the embedded one at once', { skip }, async () => {
  assert.equal(runs.singleWriter('pglite'), true, 'PGlite: one process (the helper\'s folder lock)');
  assert.equal(runs.singleWriter('postgres'), false, 'PostgreSQL: several processes can share it');
  const now = new Date();
  const fresh = await play(['Hej.'], { status: 'generating', updatedAt: new Date(now.getTime() - 60_000) });
  const stale = await play(['Hej då.'], { status: 'generating', updatedAt: new Date(now.getTime() - 11 * 60_000) });
  assert.equal(runs.leftOver(await row(fresh), { single: false, now }), false, 'a minute old: maybe another process\'s run');
  assert.equal(runs.leftOver(await row(stale), { single: false, now }), true);
  assert.equal(runs.leftOver(await row(fresh), { single: true, now }), true, 'one process: nobody runs it');
  assert.equal(await runs.claimForRun(fresh, { single: false, now }), false, 'another process may run it: not claimed');

  await runs.recoverRadioPlays({ single: false, now, log: false });
  assert.equal((await row(fresh)).status, 'generating', 'the time rule leaves a fresh one');
  assert.equal((await row(stale)).status, 'draft');
  await runs.recoverRadioPlays({ single: true, now, log: false });
  assert.equal((await row(fresh)).status, 'draft', 'one process: every left-over play goes back');
});

// MARK: - One run at a time, and Avbryt

test('a generate while it runs is 409; Avbryt finishes and saves the line on its way, makes no more, and answers the play as a draft', { skip, timeout: 60_000 }, async () => {
  const id = await play(LINES.slice(0, 4));
  holdCall(2);
  const generating = call('POST', `/radio-plays/${id}/generate`, {});
  await reachedHold;

  const second = await call('POST', `/radio-plays/${id}/generate`, {});
  assert.equal(second.status, 409, second.text);
  assert.equal(second.json.code, 'generation_in_progress');
  assert.equal(speechCalls, 2, 'the second generate called nothing');

  let answered = false;
  const cancelling = call('POST', `/radio-plays/${id}/cancel`).then((r) => { answered = true; return r; });
  await until('the play to be a draft', async () => (await row(id)).status === 'draft');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(answered, false, 'Avbryt waits for the line on its way');
  release();
  const cancelled = await cancelling;
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.data.status, 'draft');
  assert.deepEqual(cancelled.json.data.segments.map((s: any) => Boolean(s.audioUrl)), [true, true, false, false], 'the line that was on its way is saved');
  const generated = await generating;
  assert.equal(generated.status, 200, generated.text);
  assert.equal(generated.json.data.status, 'draft');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(speechCalls, 2, 'no line after Avbryt');

  const again = await call('POST', `/radio-plays/${id}/cancel`);
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'not_generating');

  // A new Generera makes the two that are missing.
  holdOn = null;
  speechCalls = 0;
  const rest = await call('POST', `/radio-plays/${id}/generate`, {});
  assert.equal(rest.status, 200, rest.text);
  assert.equal(rest.json.data.status, 'completed');
  assert.equal(speechCalls, 2);
});

test('an outsider gets 404 for cancel and for generate (never the 403 that says it is there), and nothing is called', { skip }, async () => {
  const id = await play(['Hemligt.'], { status: 'generating', updatedAt: new Date() });
  const cancel = await call('POST', `/radio-plays/${id}/cancel`, undefined, ids.outsider);
  assert.equal(cancel.status, 404, cancel.text);
  assert.equal(cancel.json.code, 'not_found');
  const unknown = await call('POST', `/radio-plays/${randomUUID()}/cancel`, undefined, ids.outsider);
  assert.equal(unknown.status, 404, 'the same answer as for a play that does not exist');
  const generate = await call('POST', `/radio-plays/${id}/generate`, {}, ids.outsider);
  // Generate is the same 404 as every route for somebody with no role.
  assert.equal(generate.status, 404, generate.text);
  assert.deepEqual(generate.json, unknown.json, 'the answer for a play that does not exist');
  assert.equal(speechCalls, 0);
  assert.equal((await row(id)).status, 'generating', 'the outsider changed nothing');
  // A body is refused by name (the route takes none).
  const withBody = await call('POST', `/radio-plays/${id}/cancel`, { force: true });
  assert.equal(withBody.status, 400);
  assert.equal(withBody.json.code, 'unknown_field');
  await db.update(S.radioPlays).set({ status: 'draft' }).where(eq(S.radioPlays.id, id));
});

// MARK: - Only the lines that still match are kept

test('a line changed after a stop is made again, and its old sound stays until the new one is stored', { skip, timeout: 60_000 }, async () => {
  const id = await play(LINES.slice(0, 3));
  assert.equal((await call('POST', `/radio-plays/${id}/generate`, {})).status, 200);
  assert.equal(speechCalls, 3);
  const before = await row(id);
  const old = (before.segments ?? [])[1] as any;
  // The text of line 2 changes (as a stop and an edit would leave it).
  const changed = (before.segments ?? []).map((s: any, i: number) => (i === 1 ? { ...s, line: 'Jag hinner, ändå.' } : s));
  await db.update(S.radioPlays).set({ segments: changed, status: 'draft' }).where(eq(S.radioPlays.id, id));

  speechCalls = 0;
  spoken = [];
  holdCall(1);
  const generating = call('POST', `/radio-plays/${id}/generate`, {});
  await reachedHold;
  const during = await row(id);
  assert.equal((during.segments as any[])[1].audioUrl, old.audioUrl, 'the old sound stays while the new one is made');
  release();
  const done = await generating;
  assert.equal(done.status, 200, done.text);
  assert.equal(speechCalls, 1, 'only the changed line is made');
  assert.deepEqual(spoken, ['Jag hinner, ändå.']);
  const line = done.json.data.segments[1];
  assert.notEqual(line.audioUrl, old.audioUrl);
  assert.equal(line.audioLine, 'Jag hinner, ändå.');
  assert.ok(fs.existsSync(fileOf(old.audioUrl)), 'the old file is not removed (the generated files stay on the server)');
  // Another voice for BO: his line is made again; ANNA's two are kept.
  await db.update(S.radioPlays).set({ voiceAssignments: { ANNA: 'made-up-voice-a', BO: 'made-up-voice-a' } }).where(eq(S.radioPlays.id, id));
  speechCalls = 0;
  holdOn = null;
  assert.equal((await call('POST', `/radio-plays/${id}/generate`, {})).status, 200);
  assert.equal(speechCalls, 1);
});

test('a read shows a play a stopped process left generating as the draft it is', { skip }, async () => {
  const id = await play(['Kvar.'], { status: 'generating', updatedAt: new Date(Date.now() - 11 * 60_000) });
  runs.forgetRunsForTests();
  const read = await call('GET', `/radio-plays/${id}`);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.data.status, 'draft');
  assert.equal((await row(id)).status, 'draft');
});

test('GET /api/auth/me says server.radioPlayResume', () => {
  assert.equal(sessionServerInfo({}).radioPlayResume, true);
});
