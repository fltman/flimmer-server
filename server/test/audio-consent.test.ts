/**
 * The Copilot's listening tool (`analyze_audio`) and the workspace's consent to it: without
 * consent no sound leaves the process and the clip's file is not even opened; with consent the
 * user is asked before every call (an `audio_analysis_request` in the reply, nothing sent), and
 * only the app's `{"decision": "run"}` sends exactly one request, with the segment; `declined`
 * sends nothing and tells the model so; withdrawing stops it again; a missing key is said before
 * consent is asked for; only an owner or admin can say yes.
 *
 * The real routers behind the real auth and policy. The language model is a scripted fake, and
 * the tool's transport and cutter are injected (`copilotDeps`) and record what they are given.
 * `fetch` to anything but this test's own server is replaced by a function that records the
 * call and throws, and every way of opening the clip's file is watched: nothing can reach a
 * provider. The key is obviously not a key.
 *
 * Needs a SEPARATE test database (never `videoproducer`); see `tracks-db.test.ts`. Without
 * TEST_DATABASE_URL or DB_DRIVER=pglite the tests are skipped.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { removeDir, tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const NOT_A_KEY = 'not-a-key-openrouter';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: NOT_A_KEY, OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '', LLM_PROVIDER: '', LLM_MODEL: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
delete process.env.FLIMMER_MODE;
const cwd = tempDir('audio-consent-test');
process.chdir(cwd);

// Nothing leaves the process: a request to any host but this test's own server is recorded
// and refused. Installed before any route module is loaded.
const realFetch = globalThis.fetch;
const outbound: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname !== '127.0.0.1') {
    outbound.push(target.host);
    throw new Error(`a test tried to reach ${target.host}`);
  }
  return realFetch(input, init);
}) as typeof fetch;

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { and, eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { uploadsDir } = await import('../src/lib/paths.js');
const { AUDIO_CONSENT_KEY } = await import('../src/services/audio-consent.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');
const { default: copilotRoutes, copilotDeps } = await import('../src/routes/copilot.js');

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const ids = {
  owner: randomUUID(), editor: randomUUID(), viewer: randomUUID(), outsider: randomUUID(),
  workspace: randomUUID(), project: randomUUID(), clip: randomUUID(),
};
type Who = 'owner' | 'editor' | 'viewer' | 'outsider';
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@consent.test` });

/** The clip's file, and what is in it (stands in for sound; the cutter returns it as the segment). */
const clipFile = join(uploadsDir('audio'), `${ids.clip}.wav`);
const CLIP_BYTES = Buffer.from(`RIFF-not-really-sound-${run}`);

// Every way the clip's file could be opened or looked at, watched.
const opened: string[] = [];
for (const name of ['readFileSync', 'openSync', 'createReadStream', 'existsSync', 'statSync', 'readFile', 'open'] as const) {
  const real = (fs as any)[name];
  (fs as any)[name] = function (this: unknown, target: unknown, ...rest: unknown[]) {
    if (typeof target === 'string' && target === clipFile) opened.push(name);
    return real.call(this, target, ...rest);
  };
}

/** What the injected cutter and transport were given. */
const cuts: { path: string; start: number; end: number }[] = [];
const sent: { url: string; headers: Record<string, string>; body: any }[] = [];
copilotDeps.audio = {
  cutSegment: (path, start, end) => {
    cuts.push({ path, start, end });
    return fs.readFileSync(path);
  },
  transport: async (target, init) => {
    sent.push({ url: target, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'A door slams, then rain.' } }] }), { status: 200 });
  },
};

/** The fake language model: asks for the listening tool `calls` times in its first turn, then answers. */
let toolCalls = 1;
/** The tool results the model was given, in order. */
let toolResults: string[] = [];
/** The tools the model was offered in its first turn, and the system prompt it got. */
let offered: string[] = [];
let systemPrompt = '';
copilotDeps.llm = async (body) => {
  const messages = body.messages as { role: string; content: string }[];
  offered = ((body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name);
  systemPrompt = messages.find((m) => m.role === 'system')?.content ?? '';
  const results = messages.filter((m) => m.role === 'tool').map((m) => m.content);
  if (results.length === 0) {
    return {
      role: 'assistant', content: null,
      tool_calls: Array.from({ length: toolCalls }, (_v, i) => ({
        id: `call-${i}`, type: 'function' as const,
        function: { name: 'analyze_audio', arguments: JSON.stringify({ startTime: 1, endTime: 3, question: 'What is heard?', trackId: ids.clip }) },
      })),
    };
  }
  toolResults = results;
  return { role: 'assistant', content: JSON.stringify({ message: 'Here is what I can say.', actions: [] }) };
};

let base = '';
let server: http.Server | undefined;

async function call(who: Who, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token(who)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

const ask = (who: Who = 'owner', extra: Record<string, unknown> = {}) => call(who, 'POST', `/projects/${ids.project}/copilot/chat`, {
  message: 'What is said in the clip?', context: { projectId: ids.project }, ...extra,
});
const consentState = async (who: Who = 'owner') =>
  (await call(who, 'GET', `/workspaces/${ids.workspace}/settings`)).json?.data?.audioCloudConsent;
const setConsent = (who: Who, allowed: unknown) => call(who, 'PUT', `/workspaces/${ids.workspace}/audio-consent`, { allowed });
const consentActions = (answer: { json: any }) =>
  (answer.json?.data?.actions ?? []).filter((a: any) => a.type === 'audio_consent_required');
const audioRequests = (answer: { json: any }) =>
  (answer.json?.data?.actions ?? []).filter((a: any) => a.type === 'audio_analysis_request');
/** The app's answer to the question about one call: the next request, with the decision. */
const decide = (who: Who, request: any, decision: unknown) => call(who, 'POST', `/projects/${ids.project}/copilot/chat`, {
  context: { projectId: ids.project },
  history: [{ role: 'user', content: 'What is said in the clip?' }, { role: 'assistant', content: '' }],
  toolResults: [{ id: request.id, tool: 'analyze_audio', args: request.args, result: decision }],
});

/** Nothing of the clip was read and nothing was sent to anyone. */
function expectNothingLeft(what: string) {
  assert.deepEqual(sent, [], `${what}: nothing went to the tool's transport`);
  assert.deepEqual(cuts, [], `${what}: no segment was cut`);
  assert.deepEqual(opened, [], `${what}: the clip's file was not opened or looked at`);
  assert.deepEqual(outbound, [], `${what}: nothing was sent to any host`);
}

before(async () => {
  if (skip) return;
  await db.insert(S.users).values((['owner', 'editor', 'viewer', 'outsider'] as const).map((who) => ({
    id: ids[who], email: `${who}-${run}@consent.test`, passwordHash: 'x', name: `${who} of the test`,
  })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Consent test', slug: `consent-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values([
    { workspaceId: ids.workspace, userId: ids.owner, role: 'owner' },
    { workspaceId: ids.workspace, userId: ids.editor, role: 'editor' },
    { workspaceId: ids.workspace, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Consent', createdById: ids.owner });
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' },
    { projectId: ids.project, userId: ids.editor, role: 'editor' },
    { projectId: ids.project, userId: ids.viewer, role: 'viewer' },
  ]);
  await db.insert(S.audioTracks).values({
    id: ids.clip, projectId: ids.project, filename: `${ids.clip}.wav`, originalName: 'Interview.wav',
    url: `/uploads/audio/${ids.clip}.wav`, duration: 10, startTime: 0, endTime: 10,
  });
  fs.mkdirSync(uploadsDir('audio'), { recursive: true });
  fs.writeFileSync(clipFile, CLIP_BYTES);

  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());   // as index.ts
  app.use('/api', settingsRoutes);
  app.use('/api', copilotRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  toolCalls = 1;
  toolResults = [];
  offered = [];
  systemPrompt = '';
  cuts.length = 0; sent.length = 0; opened.length = 0; outbound.length = 0;
  process.env.OPENROUTER_API_KEY = NOT_A_KEY;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    await db.delete(S.projects).where(eq(S.projects.id, ids.project));
    await db.delete(S.workspaceMembers).where(eq(S.workspaceMembers.workspaceId, ids.workspace));
    await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
    for (const who of ['owner', 'editor', 'viewer', 'outsider'] as const) await db.delete(S.users).where(eq(S.users.id, ids[who]));
  }
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

// MARK: - Tests

test('a workspace has not allowed it until someone says yes, and the settings say where the sound would go', { skip }, async () => {
  for (const who of ['owner', 'editor', 'viewer'] as const) {
    assert.deepEqual(await consentState(who), {
      allowed: false, grantedBy: null, grantedAt: null,
      service: 'OpenRouter', model: 'google/gemini-3.1-pro-preview', modelProvider: 'Google', paidBy: 'server',
    }, who);
  }
});

test('without consent the tool sends nothing, opens nothing, and answers needs_consent with the destination', { skip }, async () => {
  const answer = await ask('owner');
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  expectNothingLeft('no consent');

  assert.equal(toolResults.length, 1);
  const result = JSON.parse(toolResults[0]);
  assert.equal(result.status, 'needs_consent');
  assert.equal(result.consent, 'audio_cloud');
  assert.equal(result.sent, false);
  assert.deepEqual(result.destination, { service: 'OpenRouter', model: 'google/gemini-3.1-pro-preview', modelProvider: 'Google' });
  assert.equal(result.paidBy, 'server');
  assert.ok(!toolResults[0].includes(NOT_A_KEY), 'the key is not in what the model is told');

  // The reply carries the question for the app, with the same destination.
  assert.deepEqual(consentActions(answer), [{
    type: 'audio_consent_required', service: 'OpenRouter', model: 'google/gemini-3.1-pro-preview', modelProvider: 'Google',
    paidBy: 'server', workspaceId: ids.workspace, canAllow: true,
  }]);
  assert.equal(answer.json.data.message, 'Here is what I can say.');
});

test('the question is in the reply once per turn, however many times the tool was refused', { skip }, async () => {
  toolCalls = 3;
  const answer = await ask('owner');
  assert.equal(toolResults.length, 3);
  for (const r of toolResults) assert.equal(JSON.parse(r).status, 'needs_consent');
  assert.equal(consentActions(answer).length, 1);
  expectNothingLeft('three refused calls');
  // It is stored with the reply, so the history shows the same question again, not a new one.
  const history = (await call('owner', 'GET', `/projects/${ids.project}/copilot/history`)).json.data;
  assert.equal(history.at(-1).actions.filter((a: any) => a.type === 'audio_consent_required').length, 1);
});

test('someone who cannot say yes is told so in the question', { skip }, async () => {
  const answer = await ask('editor');
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.equal(consentActions(answer).length, 1);
  assert.equal(consentActions(answer)[0].canAllow, false);
  expectNothingLeft('an editor without consent');
});

test('only an owner or admin can give consent: a viewer, an editor and an outsider cannot', { skip }, async () => {
  for (const who of ['viewer', 'editor', 'outsider'] as const) {
    const answer = await setConsent(who, true);
    // A role that is not enough: 403. No role at all: the 404 of a workspace that does not exist.
    assert.equal(answer.status, who === 'outsider' ? 404 : 403, `${who}: ${JSON.stringify(answer.json)}`);
  }
  assert.equal((await consentState()).allowed, false);
  // And it is a yes or a no, nothing else.
  for (const bad of ['yes', 1, null]) assert.equal((await setConsent('owner', bad)).status, 400, String(bad));
  assert.equal((await call('owner', 'PUT', `/workspaces/${ids.workspace}/audio-consent`, { allowed: true, userId: ids.viewer })).status, 400);
  assert.equal((await consentState()).allowed, false);
  await ask('owner');
  assert.equal(JSON.parse(toolResults[0]).status, 'needs_consent');
  expectNothingLeft('after refused attempts to allow');
});

test('a stored value that is not a record of who and when is not a yes', { skip }, async () => {
  await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: AUDIO_CONSENT_KEY, value: 'true' });
  try {
    assert.equal((await consentState()).allowed, false);
    await ask('owner');
    assert.equal(JSON.parse(toolResults[0]).status, 'needs_consent');
    expectNothingLeft('a malformed record');
  } finally {
    await db.delete(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, AUDIO_CONSENT_KEY)));
  }
});

test('a missing key is said before consent is asked for, and nothing is sent', { skip }, async () => {
  process.env.OPENROUTER_API_KEY = '';
  const answer = await ask('owner');
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  const result = JSON.parse(toolResults[0]);
  assert.equal(result.status, 'missing_key');
  assert.equal(result.provider, 'openrouter');
  assert.equal(result.sent, false);
  assert.match(result.message, /^OpenRouter API key not configured\./);
  assert.match(result.message, /OPENROUTER_API_KEY/);
  assert.deepEqual(consentActions(answer), [], 'no question about consent while the key is missing');
  expectNothingLeft('no key');
});

test('with consent exactly one request goes out, with the segment; withdrawing stops it again', { skip }, async () => {
  const before = Date.now();
  const allowed = await setConsent('owner', true);
  assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
  assert.equal(allowed.json.data.allowed, true);
  assert.equal(allowed.json.data.grantedBy, 'owner of the test');
  assert.ok(Date.parse(allowed.json.data.grantedAt) >= before - 1000 && Date.parse(allowed.json.data.grantedAt) <= Date.now() + 1000);
  // Everyone in the workspace can see that it is allowed, by whom and when.
  assert.deepEqual(await consentState('viewer'), allowed.json.data);

  // An editor asks: the workspace has allowed it, so the user is asked about the call first.
  const asked = await ask('editor');
  assert.equal(asked.status, 200, JSON.stringify(asked.json));
  const [request] = audioRequests(asked);
  assert.ok(request, 'the reply asks about the call');
  expectNothingLeft('before the user said yes');
  // The user said yes: now it runs.
  const answer = await decide('editor', request, { decision: 'run' });
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.deepEqual(cuts, [{ path: clipFile, start: 1, end: 3 }]);
  // readFileSync may open the file through openSync: both are watched, so either order of names is fine.
  assert.ok(opened.includes('existsSync') && opened.includes('readFileSync'), `the watch on the clip's file sees it opened now: ${opened}`);
  assert.equal(sent.length, 1, 'exactly one request');
  assert.equal(sent[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(sent[0].headers.Authorization, `Bearer ${NOT_A_KEY}`);
  assert.equal(sent[0].body.model, 'google/gemini-3.1-pro-preview');
  const parts = sent[0].body.messages[0].content;
  assert.deepEqual(parts[1], { type: 'input_audio', input_audio: { data: CLIP_BYTES.toString('base64'), format: 'wav' } });
  assert.match(parts[0].text, /What is heard\?/);
  assert.deepEqual(toolResults, ['A door slams, then rain.']);
  assert.deepEqual(consentActions(answer), []);
  assert.deepEqual(outbound, [], 'and nothing went anywhere but the injected transport');

  // Withdrawn: the next call is refused as before.
  cuts.length = 0; sent.length = 0; opened.length = 0;
  assert.equal((await setConsent('viewer', false)).status, 403, 'a viewer cannot withdraw it either');
  const withdrawn = await setConsent('owner', false);
  assert.equal(withdrawn.status, 200);
  assert.deepEqual({ allowed: withdrawn.json.data.allowed, by: withdrawn.json.data.grantedBy, at: withdrawn.json.data.grantedAt },
    { allowed: false, by: null, at: null });
  const again = await ask('owner');
  assert.equal(JSON.parse(toolResults[0]).status, 'needs_consent');
  assert.deepEqual(audioRequests(again), [], 'nothing to ask about when nothing may be sent');
  assert.equal(consentActions(again).length, 1);
  expectNothingLeft('after withdrawal');
});

test('with consent every call is asked about first: the clip, the segment, where it goes, the price; nothing is sent', { skip }, async () => {
  assert.equal((await setConsent('owner', true)).status, 200);
  try {
    for (let round = 0; round < 2; round++) {
      toolCalls = 2;
      const answer = await ask('owner');
      assert.equal(answer.status, 200, JSON.stringify(answer.json));
      const requests = audioRequests(answer);
      assert.equal(requests.length, 2, 'one question per call, every time');
      for (const [i, r] of requests.entries()) {
        assert.equal(r.id, `call-${i}`);
        assert.equal(r.clipName, 'Interview.wav');
        assert.equal(r.trackId, ids.clip);
        assert.deepEqual([r.startTime, r.endTime, r.seconds], [1, 3, 2]);
        assert.deepEqual([r.service, r.modelProvider], ['OpenRouter', 'Google']);
        assert.equal(r.model, 'google/gemini-3.1-pro-preview');
        assert.equal(r.price, null, 'the price is not known in advance, and no figure stands in for it');
        assert.equal(r.args.trackId, ids.clip);
      }
      assert.deepEqual(toolResults, [], 'the model got no result: the loop stopped at the question');
      expectNothingLeft(`asked, round ${round}`);
    }
  } finally {
    await db.delete(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, AUDIO_CONSENT_KEY)));
  }
});

test('declined: nothing is read or sent, and the model is told that the user declined', { skip }, async () => {
  assert.equal((await setConsent('owner', true)).status, 200);
  try {
    const [request] = audioRequests(await ask('owner'));
    const answer = await decide('owner', request, { decision: 'declined' });
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    const result = JSON.parse(toolResults[0]);
    assert.equal(result.status, 'declined_by_user');
    assert.equal(result.sent, false);
    assert.match(result.message, /declined the audio analysis/);
    assert.equal(answer.json.data.message, 'Here is what I can say.', 'the Copilot goes on without it');
    expectNothingLeft('declined');
    // The app's answer is a decision, never a result of its own.
    const forged = await decide('owner', request, 'A door slams.');
    assert.equal(forged.status, 400, JSON.stringify(forged.json));
    expectNothingLeft('a result that is not a decision');
  } finally {
    await db.delete(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, AUDIO_CONSENT_KEY)));
  }
});

test('disableAudioAnalysis (an app that cannot rely on the question): no listening tool, and a call reads and sends nothing', { skip }, async () => {
  assert.equal((await setConsent('owner', true)).status, 200);
  try {
    // Without the flag the tool is offered and its call is asked about, as above.
    const asked = await ask('owner');
    assert.ok(offered.includes('analyze_audio'));
    assert.equal(audioRequests(asked).length, 1);
    assert.doesNotMatch(systemPrompt, /Listening is off/);
    expectNothingLeft('asked');

    // With it the tool is not offered, the prompt says so, and a call the model makes anyway
    // gets `not_offered`: no question, no consent action, nothing cut, opened or sent.
    toolCalls = 2;
    const off = await ask('owner', { disableAudioAnalysis: true });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.ok(!offered.includes('analyze_audio'), `offered: ${offered.join(', ')}`);
    assert.ok(offered.includes('get_transcript'), 'the other tools are still offered');
    assert.match(systemPrompt, /Listening is off/);
    assert.deepEqual(audioRequests(off), [], 'no question: the app could not count on it');
    assert.deepEqual(consentActions(off), []);
    assert.equal(toolResults.length, 2);
    for (const r of toolResults) {
      const result = JSON.parse(r);
      assert.equal(result.status, 'not_offered');
      assert.equal(result.sent, false);
    }
    assert.equal(off.json.data.message, 'Here is what I can say.');
    expectNothingLeft('listening off');

    // A decision for the listening in such a request is refused: there was nothing to decide.
    const [request] = audioRequests(asked);
    const refused = await call('owner', 'POST', `/projects/${ids.project}/copilot/chat`, {
      context: { projectId: ids.project }, disableAudioAnalysis: true,
      history: [{ role: 'user', content: 'What is said in the clip?' }, { role: 'assistant', content: '' }],
      toolResults: [{ id: request.id, tool: 'analyze_audio', args: request.args, result: { decision: 'run' } }],
    });
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    expectNothingLeft('a run decision with the listening off');
  } finally {
    await db.delete(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, AUDIO_CONSENT_KEY)));
  }
});

test('GET /api/auth/me says that this server asks before every listening call', async () => {
  const { sessionServerInfo } = await import('../src/lib/auto-analyze.js');
  assert.equal(sessionServerInfo({}).audioAnalysisAsks, true);
  assert.equal(sessionServerInfo({ AUTO_ANALYZE_UPLOADS: 'true' }).audioAnalysisAsks, true);
});
