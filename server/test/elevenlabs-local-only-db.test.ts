/**
 * ElevenLabs only in local mode.
 *
 * In SERVER mode no path reaches ElevenLabs, whatever key there is: a workspace's stored key and
 * `ELEVENLABS_API_KEY` in the environment are both set here, the provider transport is injected
 * and records every request, and every route that would call ElevenLabs answers 403
 * `provider_not_offered` with `provider: "elevenlabs"` and sends nothing. The key tab does not
 * list ElevenLabs, a key cannot be set or removed for it, the model list has no voice model, and
 * the stored key is still there, unchanged. The list of the code that calls ElevenLabs is
 * checked too: a NEW caller fails this test until it is added here.
 *
 * In LOCAL mode the same injected ElevenLabs is reached, with the key from the environment (what
 * the app passes from its Keychain).
 *
 * Own database (DB_DRIVER=pglite, never `videoproducer`); no request leaves the process.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { listDir, tempDir } from './helpers/tmp.js';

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
  // A made-up key in the environment: server mode must not use it.
  ELEVENLABS_API_KEY: 'made-up-environment-elevenlabs-key',
});
delete process.env.FLIMMER_MODE;
const cwd = tempDir('elevenlabs-local-only');
process.chdir(cwd);

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { replaceProviderTransportForTests, providerFetch } = await import('../src/lib/provider-hosts.js');
const { requireProviderKey } = await import('../src/services/workspace-keys.js');
const { synthesizeSpeech, voiceModel } = await import('../src/services/elevenlabs.js');
const { default: voiceoverRoutes } = await import('../src/routes/voiceover.js');
const { default: radioPlayRoutes } = await import('../src/routes/radio-play.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');
const { default: generationRoutes } = await import('../src/routes/generation/index.js').catch(() => ({ default: null }));

const sent: string[] = [];
const restore = replaceProviderTransportForTests(async (input) => {
  sent.push(String(input));
  // A made-up ElevenLabs answer: an MP3 frame header and a little after it.
  return new Response(Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(400)]), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
});
after(() => restore());

const run = randomUUID().slice(0, 8);
const ids = { owner: randomUUID(), workspace: randomUUID(), project: randomUUID(), radio: randomUUID() };
const token = () => generateAccessToken({ userId: ids.owner, email: `owner-${run}@elevenlabs.test` });
let base = '';
let server: http.Server | undefined;

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: ids.owner, email: `owner-${run}@elevenlabs.test`, passwordHash: 'x', name: 'owner' });
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Röster', slug: `voices-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values({ workspaceId: ids.workspace, userId: ids.owner, role: 'owner' });
  await db.insert(S.projects).values({ id: ids.project, workspaceId: ids.workspace, name: 'Hörspel', createdById: ids.owner });
  await db.insert(S.projectMembers).values({ projectId: ids.project, userId: ids.owner, role: 'owner' });
  await db.insert(S.radioPlays).values({
    id: ids.radio, projectId: ids.project, name: 'Avsnitt 1', voiceAssignments: { BERÄTTAREN: 'made-up-voice' },
    segments: [{ characterName: 'BERÄTTAREN', line: 'Båten går klockan sju.' }],
  });
  // A key the workspace stored before the decision: kept, never used, never shown.
  await db.insert(S.workspaceSettings).values({ workspaceId: ids.workspace, key: 'api_key:elevenlabs', value: 'made-up-stored-elevenlabs-key' });
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', voiceoverRoutes);
  app.use('/api', radioPlayRoutes);
  app.use('/api', settingsRoutes);
  if (generationRoutes) app.use('/api', generationRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, ids.workspace));
  await db.delete(S.users).where(eq(S.users.id, ids.owner));
  await (db as any).$client.end();
});

async function call(method: string, p: string, body?: unknown) {
  const res = await fetch(base + p, {
    method, headers: { Authorization: `Bearer ${token()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

/** Every file of the server that calls ElevenLabs, by what it uses. */
function elevenLabsCallers(): string[] {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of listDir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.ts')) continue;
      const code = fs.readFileSync(full, 'utf8');
      if (/services\/elevenlabs\.js|providerFetch\(\s*['"]elevenlabs['"]|requireProviderKey\([^)]*['"]elevenlabs['"]|api\.elevenlabs\.io/.test(code)) {
        found.push(path.relative(src, full));
      }
    }
  };
  walk(src);
  return found.sort();
}

test('the code that calls ElevenLabs is exactly the code this test goes through', () => {
  // A new one: add its routes to the server-mode test below, then here.
  assert.deepEqual(elevenLabsCallers(), ['lib/provider-hosts.ts', 'routes/radio-play.ts', 'routes/voiceover.ts', 'services/elevenlabs.ts']);
});

test('server mode: every path to ElevenLabs is refused by name and sends nothing, whatever key there is', { skip }, async () => {
  sent.length = 0;
  const refused = (r: { status: number; json: any }, what: string) => {
    assert.equal(r.status, 403, `${what}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, 'provider_not_offered', what);
    assert.equal(r.json.provider, 'elevenlabs', what);
  };
  refused(await call('GET', `/voiceover/voices?workspaceId=${ids.workspace}`), 'the voice list');
  refused(await call('POST', `/projects/${ids.project}/voiceover/generate`, { text: 'Hej.', voiceId: 'made-up-voice', workspaceId: ids.workspace }), 'a voice-over');
  refused(await call('POST', `/projects/${ids.project}/voiceover/generate`, { text: 'Hej.', voiceId: 'made-up-voice', workspaceId: ids.workspace, model: 'eleven_v4' }), 'a voice-over with eleven_v4');
  refused(await call('POST', `/radio-plays/${ids.radio}/generate`, {}), 'a radio play');
  // The services themselves, past any route.
  await assert.rejects(requireProviderKey(ids.workspace, 'elevenlabs'), { code: 'provider_not_offered' });
  await assert.rejects(synthesizeSpeech('made-up-key', 'made-up-voice', 'Hej.', voiceModel('eleven_v4'), { stability: 0.5, similarity: 0.75 }), { code: 'provider_not_offered' });
  await assert.rejects(providerFetch('elevenlabs', 'made-up-key', 'https://api.elevenlabs.io/v1/voices'), { code: 'provider_not_offered' });
  assert.deepEqual(sent, [], 'nothing was sent to ElevenLabs');

  // The key tab: no ElevenLabs; a key can be neither set nor removed for it.
  const settings = await call('GET', `/workspaces/${ids.workspace}/settings`);
  assert.equal(settings.status, 200, JSON.stringify(settings.json));
  const keys = settings.json.data.apiKeys;
  assert.ok(keys && typeof keys === 'object', JSON.stringify(settings.json.data));
  assert.ok(!('elevenlabs' in keys), 'ElevenLabs is not in the key tab');
  refused(await call('PUT', `/workspaces/${ids.workspace}/api-keys`, { provider: 'elevenlabs', apiKey: 'made-up-new-elevenlabs-key' }), 'setting a key');
  refused(await call('DELETE', `/workspaces/${ids.workspace}/api-keys/elevenlabs`), 'removing a key');
  // The key stored earlier is still there, as it was.
  const [row] = await db.select().from(S.workspaceSettings).where(eq(S.workspaceSettings.workspaceId, ids.workspace));
  assert.equal(row.value, 'made-up-stored-elevenlabs-key');
  if (generationRoutes) {
    const models = await call('GET', `/ai/models?workspaceId=${ids.workspace}`);
    if (models.status === 200) assert.deepEqual(models.json.data.voiceModels, [], 'no voice model in server mode');
  }
  assert.deepEqual(sent, []);
});

test('local mode: the same ElevenLabs is reached, with the key from the environment', { skip }, async () => {
  sent.length = 0;
  process.env.FLIMMER_MODE = 'local';
  try {
    assert.equal(await requireProviderKey(ids.workspace, 'elevenlabs') !== '', true);
    const sound = await synthesizeSpeech(await requireProviderKey(undefined, 'elevenlabs'), 'made-up-voice', 'Hej.', voiceModel('eleven_multilingual_v2'), { stability: 0.5, similarity: 0.75 });
    assert.ok(sound.length > 0);
    const voices = await providerFetch('elevenlabs', 'made-up-key', 'https://api.elevenlabs.io/v1/voices');
    assert.equal(voices.status, 200);
  } finally { delete process.env.FLIMMER_MODE; }
  assert.equal(sent.length, 2);
  assert.ok(sent.every((u) => u.startsWith('https://api.elevenlabs.io/')), sent.join(', '));
});
