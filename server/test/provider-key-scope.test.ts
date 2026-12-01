/**
 * A workspace's key travels with its own call, and with nothing else.
 *
 * Three workspaces on one server: A and B each store their own (obviously fake) key for every
 * provider, C stores none, and the server has no key of its own. For every paid call path the
 * calls are interleaved, deterministically: A's call is held AT the provider (a latch in the
 * fake endpoint, on A's first request), and while it is in flight C's call must be refused with
 * `missing_key` and B's whole call runs to its end; then A's call is let go and makes the rest of
 * its requests (the polls, the result, the download). Afterwards B calls again and C is refused
 * again. The fake provider records the key every request arrived with, and every request must
 * carry the key of the workspace it belongs to.
 *
 * Before the fix the key lived on a provider object shared by all workspaces: A's polls would
 * have carried B's key, and C's call would have run on whichever key was left there.
 *
 * Nothing leaves the process: `fetch` to this test's own server passes, `fetch` to a provider's
 * host is answered by the fake below, and `fetch` to anything else is recorded and throws, which
 * fails the test. No pause is real: the wait between polls is replaced, and the test waits for
 * events (latches, a row changing), never for time.
 *
 * Needs a SEPARATE test database (never `videoproducer`) or DB_DRIVER=pglite, like
 * provider-keys.test.ts. The PostgreSQL path is the same code: key resolution is one drizzle
 * select on `workspace_settings`.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { removeDir, tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const NO_KEYS = {
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '',
};
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  ...NO_KEYS, AUTO_ANALYZE_UPLOADS: '', LLM_PROVIDER: '', LLM_MODEL: '',
});
delete process.env.DATA_DIR;
delete process.env.UPLOADS_DIR;
const cwd = tempDir('provider-key-scope-test');
process.chdir(cwd);

// MARK: - The fake provider

type Label = 'A' | 'B' | 'C';
type ProviderId = 'fal' | 'openai' | 'openrouter' | 'elevenlabs' | 'custom';
/** Obviously not keys. One per workspace and provider, so a key says exactly whose it is. */
const fakeKey = (label: string, provider: string) => `not-a-key-${provider}-of-ws${label}`;
const SERVER_OWN = (provider: string) => `not-a-key-${provider}-of-the-server`;

const HOSTS: Record<string, ProviderId> = {
  'fal.run': 'fal', 'queue.fal.run': 'fal', 'rest.fal.ai': 'fal', 'api.fal.ai': 'fal',
  'api.openai.com': 'openai', 'openrouter.ai': 'openrouter',
  'api.elevenlabs.io': 'elevenlabs',
  'custom-wsa.invalid': 'custom', 'custom-wsb.invalid': 'custom',
};
/** Where the fake's results are "stored": a host no key may ever be sent to. */
const RESULTS = 'fake-results.invalid';

interface Seen { host: string; path: string; method: string; key: string; owner: Label | ''; provider: ProviderId | 'results' }
const seen: Seen[] = [];
/** Requests to a host that is neither this test's server nor the fake: each one fails the test. */
const forbidden: string[] = [];

interface Gate { match: (s: Seen) => boolean; hit: () => void; open: Promise<void> }
let gates: Gate[] = [];
/** Holds the first request that matches at the provider until `release()`. `arrived` resolves when it is there. */
function hold(match: (s: Seen) => boolean) {
  let hit!: () => void; let release!: () => void;
  const arrived = new Promise<void>((r) => { hit = r; });
  const open = new Promise<void>((r) => { release = r; });
  const gate: Gate = { match, hit, open };
  gates.push(gate);
  return { arrived, release: () => { gates = gates.filter((g) => g !== gate); release(); } };
}

let png = Buffer.alloc(0);
let mp4 = Buffer.from('not a video');
let minted = 0;
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });

/** The workspace a request belongs to: the marker in its body (prompt, text, address) or in an id the fake handed out. */
function ownerOf(text: string): Label | '' {
  const m = /ws([ABC])(?![a-z])/.exec(text);
  return m ? (m[1] as Label) : '';
}

async function fakeProvider(target: URL, init: RequestInit | undefined): Promise<Response> {
  const headers = new Headers(init?.headers);
  const authorization = headers.get('authorization') ?? '';
  const key = authorization.replace(/^(Bearer|Key)\s+/i, '') || headers.get('xi-api-key') || target.searchParams.get('key') || '';
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? init.body : '';
  const provider = target.hostname === RESULTS ? 'results' : HOSTS[target.hostname];
  const record: Seen = { host: target.hostname, path: target.pathname, method, key, owner: ownerOf(target.pathname + ' ' + body), provider };
  seen.push(record);
  for (const gate of [...gates]) {
    if (gate.match(record)) { gate.hit(); await gate.open; }
  }
  const owner = record.owner || 'x';
  const id = () => `job-ws${owner}-${++minted}`;
  const resultPng = `https://${RESULTS}/ws${owner}-${minted}.png`;
  const resultMp4 = `https://${RESULTS}/ws${owner}-${minted}.mp4`;
  const p = target.pathname;

  // The model lists (discovery): nothing to offer.
  if (method === 'GET' && p.endsWith('/models')) return json({ data: [], models: [] });
  if (provider === 'results') {
    if (method === 'PUT') return new Response('', { status: 200 });
    const bytes = p.endsWith('.png') ? png : mp4;
    return new Response(method === 'HEAD' ? null : new Uint8Array(bytes), { status: 200, headers: { 'Content-Length': String(bytes.length), 'Content-Type': p.endsWith('.png') ? 'image/png' : 'video/mp4' } });
  }
  switch (target.hostname) {
    case 'fal.run':   // an image model, answered at once
      return json({ images: [{ url: resultPng, width: 8, height: 8, content_type: 'image/png' }] }, { 'x-fal-billing-cost': '0.01' });
    case 'api.fal.ai':   // prices
      return json({ prices: [] });
    case 'rest.fal.ai': {   // lip sync's storage: the upload is initiated here, and deleted here afterwards
      if (p === '/storage/files/delete') return json({});
      // The file's address names the workspace whose key asked for it, so that the job submitted
      // with it, its polls and the deletion can be told apart by workspace.
      const asking = /ws([ABC])$/.exec(key)?.[1] ?? 'x';
      return json({ upload_url: `https://${RESULTS}/put/${++minted}`, file_url: `https://v3b.fal.media/files/b/scope/ws${asking}-file-${minted}.mp4` });
    }
    case 'queue.fal.run': {
      if (method === 'POST' && p === '/fal-ai/esrgan') return json({ request_id: id() });   // upscaling
      if (method === 'POST') { const job = id(); return json({ response_url: `https://queue.fal.run/req/${job}`, status_url: `https://queue.fal.run/req/${job}/status` }); }
      if (p.endsWith('/status')) return json({ status: 'COMPLETED' });
      if (p.startsWith('/fal-ai/esrgan/requests/')) return json({ image: { url: resultPng, width: 8, height: 8 } });
      return json({ video: { url: resultMp4 } });
    }
    case 'api.openai.com': {
      // GPT image models answer with base64 only.
      if (p === '/v1/images/generations') return json({ data: [{ b64_json: png.toString('base64') }] });
      if (p === '/v1/chat/completions') return json({ choices: [{ message: { content: `ran on ${key}` } }] });
      return json({ error: { message: 'not a path this fake answers' } }, 404);
    }
    case 'openrouter.ai':
      if (p === '/api/v1/images/generations') return json({ data: [{ url: resultPng }] });
      if (body.includes('"image_url"') || body.includes('Generate an image')) return json({ choices: [{ message: { content: '', images: [{ type: 'image_url', image_url: { url: resultPng } }] } }] });
      return json({ choices: [{ message: { content: `ran on ${key}` } }] });
    case 'api.elevenlabs.io':
      // The voice list names the key it was asked with: the caller sees whose key its request ran on.
      if (p === '/v1/voices') return json({ voices: [{ voice_id: 'voice-1', name: `ran on ${key}`, category: 'test', preview_url: '' }] });
      // An MP3 (it begins with a frame header: an answer that is not sound is refused).
      return new Response(new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(16000, 1)])), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    default:   // a custom model's own endpoint
      return json({ data: [{ url: resultPng }] });
  }
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (target.hostname === '127.0.0.1') return realFetch(input, init);
  if (target.hostname === RESULTS || HOSTS[target.hostname]) return fakeProvider(target, init);
  forbidden.push(target.host);
  throw new Error(`a test tried to reach ${target.host}`);
}) as typeof fetch;

// MARK: - The server under test

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { default: sharp } = await import('sharp');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { ffmpegStatus } = await import('../src/services/ffmpeg-exec.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { MissingApiKeyError, errorBody } = await import('../src/lib/http-errors.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js');
const { default: workflowRoutes } = await import('../src/routes/workflows.js');
const { default: upscaleRoutes } = await import('../src/routes/upscale.js');
const { default: voiceoverRoutes } = await import('../src/routes/voiceover.js');
const { default: radioPlayRoutes } = await import('../src/routes/radio-play.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');

// The pause between two polls of a provider is no pause here.
const restorePollWait = replacePollWaitForTests(() => Promise.resolve());
// A result's download and a custom endpoint go through `pinnedFetch`: answered by the fake above.
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch();
// A custom model's endpoint, and an address in its answer, must resolve to a public address
// (lib/outbound-address.ts). No name server is asked: the fakes' hosts are answered here.
const { replaceLookupForTests } = await import('../src/lib/outbound-address.js');
const restoreLookup = replaceLookupForTests(async (host) => {
  if (HOSTS[host] || host === RESULTS) return [{ address: '93.184.216.34' }];
  throw new Error(`a test looked up ${host}`);
});

const run = randomUUID().slice(0, 8);
const LABELS: Label[] = ['A', 'B', 'C'];
const ws = Object.fromEntries(LABELS.map((l) => [l, {
  label: l, user: randomUUID(), workspace: randomUUID(), project: randomUUID(), customModel: randomUUID(), radioPlay: randomUUID(), token: '',
}])) as Record<Label, { label: Label; user: string; workspace: string; project: string; customModel: string; radioPlay: string; token: string }>;
type Ws = typeof ws['A'];
for (const w of Object.values(ws)) w.token = generateAccessToken({ userId: w.user, email: `ws${w.label}-${run}@scope.test` });

/** The setting each provider's key is stored under, as the settings route names them. */
const STORED: Record<string, ProviderId> = { fal: 'fal', openai: 'openai', openrouter: 'openrouter', elevenlabs: 'elevenlabs' };

let base = '';
let server: http.Server | undefined;
let videoFile = '';

before(async () => {
  if (skip) return;
  png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#888888' } }).png().toBuffer();
  // The picture to upscale is one of the server's own uploads (a media reference must be: lib/own-media.ts).
  mkdirSync(join(cwd, 'uploads', 'user'), { recursive: true });
  writeFileSync(join(cwd, 'uploads', 'user', `scope-source-${run}.png`), png);
  if (ffmpegStatus().available) {
    // A real two-second clip with sound: lip sync cuts it with ffmpeg before anything is sent.
    mkdirSync(join(cwd, 'uploads', 'user'), { recursive: true });
    videoFile = join(cwd, 'uploads', 'user', `scope-${run}.mp4`);
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-pix_fmt', 'yuv420p', '-shortest', videoFile], { stdio: 'ignore' });
      mp4 = readFileSync(videoFile);
    } catch { videoFile = ''; }
  }
  for (const w of Object.values(ws)) {
    await db.insert(S.users).values({ id: w.user, email: `ws${w.label}-${run}@scope.test`, passwordHash: 'x', name: `ws${w.label}` });
    await db.insert(S.workspaces).values({ id: w.workspace, name: `Scope ${w.label}`, slug: `scope-${w.label.toLowerCase()}-${run}`, ownerId: w.user });
    await db.insert(S.workspaceMembers).values({ workspaceId: w.workspace, userId: w.user, role: 'owner' });
    await db.insert(S.projects).values({ id: w.project, workspaceId: w.workspace, name: `Scope ${w.label}`, createdById: w.user });
    await db.insert(S.projectMembers).values({ projectId: w.project, userId: w.user, role: 'owner' });
    // The source picture and film are each workspace's own: a reference pin of its project names them (lib/upload-owners.ts).
    await db.insert(S.referencePins).values([{ shotId: 'media-owner', sceneId: 'media-owner', projectId: w.project, type: 'image', title: 'source', position: { column: 0, order: 0 }, url: `/uploads/user/scope-source-${run}.png` }, { shotId: 'media-owner', sceneId: 'media-owner', projectId: w.project, type: 'image', title: 'source', position: { column: 0, order: 0 }, url: `/uploads/user/scope-${run}.mp4` }]);
    await db.insert(S.radioPlays).values({ id: w.radioPlay, projectId: w.project, name: 'Scope', createdById: w.user,
      voiceAssignments: { ANNA: `voice-ws${w.label}` }, segments: [{ characterName: 'ANNA', line: `a line for ws${w.label}` }] });
    if (w.label === 'C') continue;   // C stores no key and has no model of its own
    for (const [setting, provider] of Object.entries(STORED)) {
      await db.insert(S.workspaceSettings).values({ workspaceId: w.workspace, key: `api_key:${setting}`, value: fakeKey(w.label, provider) });
    }
    await db.insert(S.customModels).values({ id: w.customModel, workspaceId: w.workspace, name: `Own ${w.label}`, modelId: 'own-model',
      baseUrl: `https://custom-ws${w.label.toLowerCase()}.invalid/v1`, apiKey: fakeKey(w.label, 'custom') });
  }
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());   // as index.ts
  app.use('/api', generationRoutes);
  app.use('/api', workflowRoutes);
  app.use('/api', voiceoverRoutes);
  app.use('/api', radioPlayRoutes);
  app.use('/api', upscaleRoutes);
  app.use('/api', settingsRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  restorePollWait(); restorePinned();
  restoreLookup();
  server?.closeAllConnections();
  server?.close();
  if (!skip) {
    const workspaces = Object.values(ws).map((w) => w.workspace);
    const projects = Object.values(ws).map((w) => w.project);
    await db.delete(S.voiceovers).where(inArray(S.voiceovers.projectId, projects));
    await db.delete(S.radioPlays).where(inArray(S.radioPlays.projectId, projects));
    await db.delete(S.assets).where(inArray(S.assets.workspaceId, workspaces));
    await db.delete(S.generationLog).where(inArray(S.generationLog.workspaceId, workspaces));
    await db.delete(S.customModels).where(inArray(S.customModels.workspaceId, workspaces));
    await db.delete(S.workspaceSettings).where(inArray(S.workspaceSettings.workspaceId, workspaces));
    await db.delete(S.referencePins).where(inArray(S.referencePins.projectId, projects));
    await db.delete(S.projects).where(inArray(S.projects.id, projects));
    await db.delete(S.workspaceMembers).where(inArray(S.workspaceMembers.workspaceId, workspaces));
    await db.delete(S.workspaces).where(inArray(S.workspaces.id, workspaces));
    await db.delete(S.users).where(inArray(S.users.id, Object.values(ws).map((w) => w.user)));
  }
  process.chdir(join(cwd, '..'));
  removeDir(cwd);
});

interface Answer { status: number; json: any }
async function call(w: Ws, method: string, path: string, body?: unknown): Promise<Answer> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${w.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

/** Waits for a condition that the code under test brings about, by events of the loop, never by time. */
async function until(what: string, condition: () => Promise<boolean> | boolean): Promise<void> {
  for (let turns = 0; turns < 200_000; turns++) {
    if (await condition()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`never happened: ${what}`);
}

function expectMissingKey(answer: Answer, provider: string, what: string) {
  assert.equal(answer.status, 400, `${what}: ${JSON.stringify(answer.json)}`);
  assert.deepEqual(answer.json, errorBody(new MissingApiKeyError(provider)), what);
}

/** A generation is over when its row says so; it must have succeeded (the fake answers as the provider would). */
async function generationDone(answer: Answer, what: string, mustComplete = true) {
  assert.equal(answer.status, 200, `${what}: ${JSON.stringify(answer.json)}`);
  const id = answer.json.data.generationId;
  let row: typeof S.generationLog.$inferSelect | undefined;
  await until(`${what} finishes`, async () => {
    [row] = await db.select().from(S.generationLog).where(eq(S.generationLog.id, id));
    return row?.status !== 'processing';
  });
  if (mustComplete) assert.equal(row?.status, 'completed', `${what}: ${row?.error}`);
}

interface CallPath {
  name: string;
  provider: ProviderId;
  /** Makes the call for a workspace. */
  start(w: Ws): Promise<Answer>;
  /** Resolves when everything the call does at the provider has been done. */
  settled(w: Ws, answer: Answer): Promise<void>;
  /** How many provider requests one call makes at least (a path that polls makes several). */
  minRequests: number;
  skip?: () => string | false;
}

const image = (w: Ws, model: string) => ({ prompt: `a test for ws${w.label}.`, model, width: 1024, height: 1024, numImages: 1, workspaceId: w.workspace, projectId: w.project });
const video = (w: Ws, model: string) => ({ prompt: `a test for ws${w.label}.`, model, width: 1280, height: 720, workspaceId: w.workspace, projectId: w.project });
const imagePath = (name: string, provider: ProviderId, model: (w: Ws) => string, minRequests = 1): CallPath => ({
  name, provider, minRequests,
  start: (w) => call(w, 'POST', '/api/ai/generate', image(w, model(w))),
  settled: (_w, answer) => generationDone(answer, name),
});

const PATHS: CallPath[] = [
  imagePath('fal image', 'fal', () => 'fal-ai/flux/dev'),
  imagePath('OpenRouter image by chat', 'openrouter', () => 'google/gemini-2.5-flash-image'),
  // A FLUX id went to an undocumented `/images/generations` until 2026-11-17; now to chat completions too.
  imagePath('OpenRouter image endpoint', 'openrouter', () => 'native-e2e/flux-none'),
  imagePath('custom model', 'custom', (w) => `custom/${w.customModel}`),
  {
    name: 'fal video (queued, polled)', provider: 'fal', minRequests: 3,
    // An image-to-video model takes its start picture (without one the route refuses it: reference_required).
    start: (w) => call(w, 'POST', '/api/ai/generate-video', { ...video(w, 'fal-ai/kling-video/v2/master/image-to-video'), sourceImageUrl: `/uploads/user/scope-source-${run}.png` }),
    settled: (_w, answer) => generationDone(answer, 'fal video'),
  },
  {
    name: 'quick action', provider: 'fal', minRequests: 2,
    start: (w) => call(w, 'POST', '/api/workflows/execute', { type: 'scene_coverage', sourcePrompt: `a test for ws${w.label}.`, numVariants: 2, workspaceId: w.workspace, projectId: w.project }),
    settled: async (w, answer) => {
      assert.equal(answer.status, 200, JSON.stringify(answer.json));
      const id = answer.json.data.workflowId;
      await until('the quick action finishes', async () => {
        const rows = await db.select().from(S.assets).where(eq(S.assets.workspaceId, w.workspace));
        return rows.filter((r) => (r.metadata as any)?.workflowId === id).length >= answer.json.data.totalSteps;
      });
    },
  },
  {
    name: 'upscaling (queued, polled)', provider: 'fal', minRequests: 3,
    start: (w) => call(w, 'POST', '/api/ai/upscale', { imageUrl: `/uploads/user/scope-source-${run}.png`, scale: 2, workspaceId: w.workspace, projectId: w.project }),
    settled: async (w, answer) => {
      assert.equal(answer.status, 200, JSON.stringify(answer.json));
      let status = '';
      await until('the upscale finishes', async () => {
        status = (await call(w, 'GET', `/api/ai/upscale/${answer.json.data.jobId}/status`)).json?.data?.status;
        return status === 'completed' || status === 'failed';
      });
      assert.equal(status, 'completed');
    },
  },
  // Voice-over and radio plays (ElevenLabs) are not here since 2026-11-17: a server offers no
  // ElevenLabs at all, whatever key a workspace stored, and
  // test/elevenlabs-local-only-db.test.ts holds every one of those paths to that.
  {
    name: 'lip sync (uploaded, queued, polled)', provider: 'fal', minRequests: 3,
    skip: () => (videoFile ? false : 'no ffmpeg here to cut the clip with: lip sync stops before it resolves a key'),
    start: (w) => call(w, 'POST', '/api/ai/generate-lipsync', { videoUrl: `/uploads/user/scope-${run}.mp4`, audioSource: 'video', shotStartTime: 0, shotDuration: 1,
      model: 'fal-ai/latentsync', workspaceId: w.workspace, projectId: w.project }),
    settled: (_w, answer) => generationDone(answer, 'lip sync', false),
  },
];

/** Every request of `requests` that belongs to a workspace carried that workspace's key; nothing went to the results host with a key. */
function checkKeys(requests: Seen[], path: CallPath) {
  for (const s of requests) {
    if (s.provider === 'results') { assert.equal(s.key, '', `${path.name}: a key was sent to ${s.host}${s.path}`); continue; }
    assert.notEqual(s.key, '', `${path.name}: ${s.method} ${s.host}${s.path} carried no key`);
    assert.ok(!s.key.endsWith('wsC'), `${path.name}: a request ran for the workspace without a key`);
    assert.notEqual(s.owner, 'C', `${path.name}: a request was made for the workspace without a key`);
    if (s.owner) assert.equal(s.key, fakeKey(s.owner, s.provider), `${path.name}: ${s.method} ${s.host}${s.path} belongs to ws${s.owner}`);
    else assert.ok([fakeKey('A', s.provider), fakeKey('B', s.provider)].includes(s.key), `${path.name}: ${s.method} ${s.host}${s.path} carried ${s.key}`);
  }
}

for (const path of PATHS) {
  test(`${path.name}: each workspace's call carries its own key, interleaved, and a workspace without a key is refused`, { skip }, async (t) => {
    const why = path.skip?.();
    if (why) { t.skip(why); return; }
    const from = seen.length;
    const missing = path.provider === 'custom' ? null : path.provider;

    // A's call is held at the provider, on its first request.
    const gate = hold((s) => s.provider === path.provider && (s.owner === 'A' || (s.owner === '' && s.key === fakeKey('A', path.provider))));
    const answerA = path.start(ws.A);
    await gate.arrived;
    const heldAt = seen.length;

    // While it is in flight: the workspace without a key is refused, and nothing is sent for it.
    const refused = await path.start(ws.C);
    if (missing) expectMissingKey(refused, missing, `${path.name}, no key, while another workspace's call is in flight`);
    else assert.equal(refused.status, 400, 'a workspace cannot use a custom model that is not its own');
    assert.equal(seen.length, heldAt, `${path.name}: nothing was sent for the workspace without a key`);

    // And B's whole call runs, start to end, on B's key.
    await path.settled(ws.B, await path.start(ws.B));
    const duringHold = seen.slice(heldAt);
    assert.ok(duringHold.length >= path.minRequests, `${path.name}: B's call made its requests (${duringHold.length})`);
    assert.ok(duringHold.every((s) => s.owner !== 'A'), `${path.name}: A's call is still held`);

    // A's call goes on: everything it still sends must carry A's key, not the one B just used.
    gate.release();
    await path.settled(ws.A, await answerA);

    // After A's call: B does not see A's key, and the workspace without a key is still refused.
    const afterA = seen.length;
    await path.settled(ws.B, await path.start(ws.B));
    assert.ok(seen.slice(afterA).every((s) => s.provider === 'results' || s.key === fakeKey('B', path.provider)), `${path.name}: after A's call, B's call ran on B's key only`);
    const sentBefore = seen.length;
    const refusedAgain = await path.start(ws.C);
    if (missing) expectMissingKey(refusedAgain, missing, `${path.name}, no key, after another workspace's call`);
    else assert.equal(refusedAgain.status, 400);
    assert.equal(seen.length, sentBefore, `${path.name}: nothing was sent for the workspace without a key`);

    const mine = seen.slice(from);
    checkKeys(mine, path);
    for (const label of ['A', 'B'] as const) {
      const own = mine.filter((s) => s.provider !== 'results' && (s.owner === label || s.key === fakeKey(label, path.provider)));
      assert.ok(own.length >= path.minRequests, `${path.name}: ws${label} made ${own.length} provider requests`);
    }
    assert.deepEqual(forbidden, [], 'nothing was sent to any other host');
  });
}

test('the voice list: a server sends no workspace\'s ElevenLabs key anywhere (ElevenLabs is offered only in local mode)', { skip }, async () => {
  const from = seen.length;
  for (const w of [ws.A, ws.B, ws.C]) {
    const answer = await call(w, 'GET', `/api/voiceover/voices?workspaceId=${w.workspace}`);
    assert.equal(answer.status, 403, JSON.stringify(answer.json));
    assert.equal(answer.json.code, 'provider_not_offered');
  }
  assert.deepEqual(seen.slice(from).filter((s) => s.provider === 'elevenlabs'), [], 'no request reached ElevenLabs');
});

test('a workspace cannot reach another workspace\'s custom model, by any route', { skip }, async () => {
  const from = seen.length;
  // A's model has just been used by A (above). B and C name it as their own.
  for (const w of [ws.B, ws.C]) {
    const direct = await call(w, 'POST', '/api/ai/generate', image(w, `custom/${ws.A.customModel}`));
    assert.equal(direct.status, 400, JSON.stringify(direct.json));
    assert.match(direct.json.error, /Custom model not found/);
    const quick = await call(w, 'POST', '/api/workflows/execute', { type: 'scene_coverage', sourcePrompt: 'a test', model: `custom/${ws.A.customModel}`, workspaceId: w.workspace, projectId: w.project });
    assert.equal(quick.status, 400, JSON.stringify(quick.json));
  }
  assert.equal(seen.length, from, 'nothing was sent to the model\'s endpoint');
});

test('the model list offers a workspace what it has a key for, whatever another workspace just did', { skip }, async () => {
  const gate = hold((s) => s.host === 'fal.run' && s.owner === 'A');
  const answerA = call(ws.A, 'POST', '/api/ai/generate', image(ws.A, 'fal-ai/flux/dev'));
  await gate.arrived;
  const none = await call(ws.C, 'GET', `/api/ai/models?workspaceId=${ws.C.workspace}`);
  assert.deepEqual(none.json.data.providers, [], 'a workspace without keys is offered no provider');
  assert.deepEqual(none.json.data.models, []);
  assert.deepEqual(none.json.data.videoModels, []);
  const own = await call(ws.B, 'GET', `/api/ai/models?workspaceId=${ws.B.workspace}`);
  assert.ok(own.json.data.providers.includes('fal') && own.json.data.providers.includes('openai'));
  assert.ok(own.json.data.models.some((m: any) => m.id === `custom/${ws.B.customModel}`));
  assert.ok(!own.json.data.models.some((m: any) => m.id === `custom/${ws.A.customModel}`), 'another workspace\'s custom model is not listed');
  gate.release();
  await generationDone(await answerA, 'fal image');
});

test('the server\'s own key is the fallback for a workspace without one, and never replaces a workspace\'s own', { skip }, async () => {
  process.env.FAL_KEY = SERVER_OWN('fal');
  try {
    const from = seen.length;
    const gate = hold((s) => s.host === 'fal.run' && s.owner === 'A');
    const answerA = call(ws.A, 'POST', '/api/ai/generate', image(ws.A, 'fal-ai/flux/dev'));
    await gate.arrived;
    await generationDone(await call(ws.C, 'POST', '/api/ai/generate', image(ws.C, 'fal-ai/flux/dev')), 'fal image on the server\'s key');
    gate.release();
    await generationDone(await answerA, 'fal image');
    await generationDone(await call(ws.B, 'POST', '/api/ai/generate', image(ws.B, 'fal-ai/flux/dev')), 'fal image');
    const sent = seen.slice(from).filter((s) => s.host === 'fal.run');
    assert.deepEqual(sent.map((s) => [s.owner, s.key]).sort(), [['A', fakeKey('A', 'fal')], ['B', fakeKey('B', 'fal')], ['C', SERVER_OWN('fal')]]);
    // The fallback is per provider: the server has no OpenRouter key, so C is still refused there.
    expectMissingKey(await call(ws.C, 'POST', '/api/ai/generate', image(ws.C, 'google/gemini-2.5-flash-image')), 'openrouter', 'OpenRouter image, no key');
  } finally {
    Object.assign(process.env, NO_KEYS);
  }
  expectMissingKey(await call(ws.C, 'POST', '/api/ai/generate', image(ws.C, 'fal-ai/flux/dev')), 'fal', 'fal image, once the server\'s key is gone');
});

test('text by a language model runs on the workspace\'s own key for that service, else the server\'s, never another workspace\'s', { skip }, async () => {
  const { callLLM } = await import('../src/services/llm.js');
  const { analyzeImage } = await import('../src/services/vision-analyze.js');
  let from = seen.length;
  // Workspace A has an OpenRouter key of its own: its text and its picture analysis run on it (the common text interface, 2026-11-17).
  assert.equal(await callLLM([{ role: 'user', content: 'a test for wsA' }], { scope: { workspaceId: ws.A.workspace } }), `ran on ${fakeKey('A', 'openrouter')}`);
  assert.equal(await callLLM([{ role: 'user', content: 'a test for wsB' }], { scope: { projectId: ws.B.project } }), `ran on ${fakeKey('B', 'openrouter')}`);
  await analyzeImage(`data:image/png;base64,${png.toString('base64')}`, ws.A.workspace).catch(() => undefined);   // the fake's answer is not an analysis
  let sent = seen.slice(from);
  assert.ok(sent.length >= 3);
  assert.deepEqual(sent.map((s) => [s.host, s.key]), [['openrouter.ai', fakeKey('A', 'openrouter')], ['openrouter.ai', fakeKey('B', 'openrouter')], ['openrouter.ai', fakeKey('A', 'openrouter')]]);
  // Workspace C has no key and the server none: refused, nothing sent. Without a workspace, the server's own key only.
  from = seen.length;
  await assert.rejects(callLLM([{ role: 'user', content: 'a test for wsC' }], { scope: { workspaceId: ws.C.workspace } }), MissingApiKeyError);
  await assert.rejects(callLLM([{ role: 'user', content: 'a test' }]), MissingApiKeyError);
  assert.equal(seen.length, from);
  process.env.OPENROUTER_API_KEY = SERVER_OWN('openrouter');
  try {
    assert.equal(await callLLM([{ role: 'user', content: 'a test for wsC' }], { scope: { workspaceId: ws.C.workspace } }), `ran on ${SERVER_OWN('openrouter')}`);
    assert.equal(await callLLM([{ role: 'user', content: 'a test for wsA' }], { scope: { workspaceId: ws.A.workspace } }), `ran on ${fakeKey('A', 'openrouter')}`,
      'the server\'s key never replaces a workspace\'s own');
    // The Copilot's listening stays on the server's own key (its consent names who pays): `keyFrom: 'server'`.
    assert.equal(await callLLM([{ role: 'user', content: 'a test for wsA' }], { scope: { workspaceId: ws.A.workspace }, keyFrom: 'server' }), `ran on ${SERVER_OWN('openrouter')}`);
    sent = seen.slice(from);
    assert.ok(sent.every((s) => s.host === 'openrouter.ai'), JSON.stringify(sent));
  } finally {
    Object.assign(process.env, NO_KEYS);
  }
});

test('the model discovery of one workspace runs on that workspace\'s keys', { skip }, async () => {
  const from = seen.length;
  const answer = await call(ws.B, 'GET', `/api/workspaces/${ws.B.workspace}/models/discover`);
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  const sent = seen.slice(from);
  assert.ok(sent.length > 0);
  for (const s of sent) assert.equal(s.key, fakeKey('B', s.provider), `${s.host}${s.path}`);
  const before = seen.length;
  await call(ws.C, 'GET', `/api/workspaces/${ws.C.workspace}/models/discover`);
  assert.equal(seen.length, before, 'a workspace without keys discovers nothing, and is not served from another workspace\'s keys');
});

test('nothing was sent anywhere but to the fake', { skip }, () => {
  assert.deepEqual(forbidden, []);
});
