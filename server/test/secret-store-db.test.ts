/**
 * THE STORED SECRETS OF A WORKSPACE, through the real routes and the one place that reads and
 * writes them (services/secret-store.ts), on a test database:
 *
 *  - without SETTINGS_ENCRYPTION_KEY a key is stored in plain text as before, and the
 *    workspace's administrators are told (`keyStorage`); nobody else is;
 *  - with it a key is stored sealed, read back for a call, and shown masked; a plain value
 *    from before is still read;
 *  - a sealed value moved to another row or another workspace, or read with another key, is an
 *    error FOR THAT ROW: never an empty key, never the server's own key in its place, and
 *    nothing writes over it;
 *  - `npm run secrets:encrypt`: dry by default (numbers only), `--apply` seals in place, twice
 *    is the same as once, an unreadable row is left as it is;
 *  - a reader and an editor never get more than `****`;
 *  - no log line and no error answer contains a value.
 *
 * Every key is MADE UP. Needs a SEPARATE test database (never `videoproducer`); without
 * TEST_DATABASE_URL or DB_DRIVER=pglite these tests are skipped. No network, no provider.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { randomBytes } from 'node:crypto';
import { tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const SERVER_FAL = 'made-up-SERVER-own-fal-key-000000';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: SERVER_FAL, FAL_API_KEY: SERVER_FAL, REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT', 'SETTINGS_ENCRYPTION_KEY', 'CUSTOM_MODEL_ALLOW_PRIVATE']) delete process.env[name];
process.chdir(tempDir('secret-store-test'));

// Everything the server prints while these tests run, to look for a value in afterwards.
const printed: string[] = [];
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => { printed.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); original(...args); };
}

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { and, eq, inArray, like } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: settingsRoutes } = await import('../src/routes/settings.js');
const { default: customModelRoutes } = await import('../src/routes/custom-models.js');
const { providerKey, requireProviderKey, workspaceKeys, keyCheck } = await import('../src/services/workspace-keys.js');
const store = await import('../src/services/secret-store.js');
const { runSecretsEncrypt } = await import('../src/services/secrets-cli.js');
const { SecretUnreadableError, KEY_VARIABLE } = await import('../src/lib/secret-box.js');
const { replaceLookupForTests } = await import('../src/lib/outbound-address.js');

const run = randomUUID().slice(0, 8);
const people = ['owner', 'admin', 'editor', 'viewer', 'outsider'] as const;
type Who = typeof people[number];
const ids = { ...Object.fromEntries(people.map((who) => [who, randomUUID()])) as Record<Who, string>, workspace: randomUUID(), other: randomUUID() };
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: `${who}-${run}@secret-store.test` });
const KEY_A = randomBytes(32).toString('base64');
const KEY_B = randomBytes(32).toString('hex');
/** The made-up keys the tests store: none may ever be printed or answered. */
const SECRETS = {
  fal: 'made-up-fal-KEY-aaaaaaaaaaaa1111',
  openai: 'sk-made-up-OPENAI-bbbbbbbbbbbb2222',
  openrouter: 'sk-or-made-up-ROUTER-cccccccc3333',
  // Hedra, not ElevenLabs, since 2026-11-17: a server offers no ElevenLabs (its key cannot be set there).
  hedra: 'made_up_HEDRA_dddddddddd4444',
  model: 'made-up-MODEL-key-eeeeeeeeeeee5555',
  legacyModel: 'made-up-LEGACY-model-ffffffff6666',
};
let base = '';
let server: http.Server | undefined;
let undoLookup = () => {};

async function call(method: string, path_: string, who: Who, body?: unknown) {
  const res = await fetch(base + '/api' + path_, {
    method,
    headers: { Authorization: `Bearer ${token(who)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
const W = (id = ids.workspace) => `/workspaces/${id}`;
const settingRows = (workspaceId = ids.workspace) => db.select({ key: S.workspaceSettings.key, value: S.workspaceSettings.value })
  .from(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, workspaceId), like(S.workspaceSettings.key, 'api_key:%')));
const valueOf = async (provider: string, workspaceId = ids.workspace) => (await settingRows(workspaceId)).find((r) => r.key === `api_key:${provider}`)?.value;
const withKey = (key: string | null) => { if (key === null) delete process.env[KEY_VARIABLE]; else process.env[KEY_VARIABLE] = key; };
/** No value of ours is in any answer text, any printed line or any error. */
function nothingLeaked(...texts: string[]) {
  const all = [...texts, ...printed].join('\n');
  for (const [name, secret] of Object.entries(SECRETS)) assert.ok(!all.includes(secret), `the ${name} key was printed or answered`);
  for (const key of [KEY_A, KEY_B]) assert.ok(!all.includes(key), 'the encryption key was printed or answered');
}

before(async () => {
  if (skip) return;
  undoLookup = replaceLookupForTests(async () => [{ address: '203.0.113.7' }]);
  await db.insert(S.users).values(people.map((who) => ({ id: ids[who], email: `${who}-${run}@secret-store.test`, passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Secrets', slug: `secrets-${run}`, ownerId: ids.owner },
    { id: ids.other, name: 'Other', slug: `secrets-other-${run}`, ownerId: ids.outsider },
  ]);
  await db.insert(S.workspaceMembers).values([
    ...(['owner', 'admin', 'editor', 'viewer'] as const).map((who) => ({ workspaceId: ids.workspace, userId: ids[who], role: who })),
    { workspaceId: ids.other, userId: ids.outsider, role: 'owner' as const },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, strictBodies(), policyMiddleware());
  app.use('/api', settingsRoutes);
  app.use('/api', customModelRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  undoLookup();
  server?.closeAllConnections(); server?.close();
  if (skip) return;
  await db.delete(S.customModels).where(inArray(S.customModels.workspaceId, [ids.workspace, ids.other]));
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.other]));
  await db.delete(S.users).where(inArray(S.users.id, people.map((who) => ids[who])));
});
beforeEach(async () => {
  if (skip) return;
  withKey(null);
  await db.delete(S.workspaceSettings).where(inArray(S.workspaceSettings.workspaceId, [ids.workspace, ids.other]));
  await db.delete(S.customModels).where(inArray(S.customModels.workspaceId, [ids.workspace, ids.other]));
});

test('without the encryption key: stored in plain text as before, and the administrators are told; nobody else is', { skip }, async () => {
  const put = await call('PUT', W() + '/api-keys', 'owner', { provider: 'fal', apiKey: SECRETS.fal });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.data.maskedKey, 'made...1111');
  assert.equal(await valueOf('fal'), SECRETS.fal, 'plain text, as it always was');
  assert.equal(await providerKey(ids.workspace, 'fal'), SECRETS.fal);
  for (const who of ['owner', 'admin'] as const) {
    const settings = await call('GET', W() + '/settings', who);
    assert.deepEqual(settings.json.data.keyStorage, { encrypted: false, plaintext: ['api_key:fal'], unreadable: [] }, who);
    assert.equal(settings.json.data.apiKeys.fal, 'made...1111');
    nothingLeaked(settings.text);
  }
  for (const who of ['editor', 'viewer'] as const) {
    const settings = await call('GET', W() + '/settings', who);
    assert.ok(!('keyStorage' in settings.json.data), `${who} is not told how keys are stored`);
    assert.equal(settings.json.data.apiKeys.fal, '****');
  }
  nothingLeaked(put.text);
});

test('with the key: stored sealed, read back for a call, shown masked; a plain value from before is still read', { skip }, async () => {
  // From before: a plain value written by the server without the key.
  assert.equal((await call('PUT', W() + '/api-keys', 'admin', { provider: 'openai', apiKey: SECRETS.openai })).status, 200);
  withKey(KEY_A);
  const put = await call('PUT', W() + '/api-keys', 'admin', { provider: 'fal', apiKey: `  ${SECRETS.fal}  ` });
  assert.equal(put.status, 200, put.text);
  const stored = await valueOf('fal');
  assert.match(stored!, /^enc:v1:/);
  assert.ok(!stored!.includes(SECRETS.fal));
  assert.equal(await providerKey(ids.workspace, 'fal'), SECRETS.fal, 'the workspace\'s own key, opened');
  assert.equal(await providerKey(ids.workspace, 'openai'), SECRETS.openai, 'plain text from before is read');
  assert.equal(await valueOf('openai'), SECRETS.openai, 'and is not rewritten by being read');
  // Saving the same key again gives another stored form (its own nonce) and one row.
  await call('PUT', W() + '/api-keys', 'owner', { provider: 'fal', apiKey: SECRETS.fal });
  assert.notEqual(await valueOf('fal'), stored);
  assert.equal((await settingRows()).filter((r) => r.key === 'api_key:fal').length, 1);
  const settings = await call('GET', W() + '/settings', 'owner');
  assert.deepEqual(settings.json.data.keyStorage, { encrypted: true, plaintext: ['api_key:openai'], unreadable: [] });
  assert.deepEqual([settings.json.data.apiKeys.fal, settings.json.data.apiKeys.openai], ['made...1111', 'sk-m...2222']);
  // The stored form of a sealed key is not accepted as a key.
  const sealedAsKey = await call('PUT', W() + '/api-keys', 'owner', { provider: 'hedra', apiKey: stored });
  assert.equal(sealedAsKey.status, 400);
  nothingLeaked(put.text, settings.text, sealedAsKey.text);
});

test('a sealed value moved to another row or another workspace is refused for that row; never an empty key, never the server\'s own', { skip }, async () => {
  withKey(KEY_A);
  await call('PUT', W() + '/api-keys', 'owner', { provider: 'openai', apiKey: SECRETS.openai });
  const sealedOpenAI = (await valueOf('openai'))!;
  // Moved to the fal row of the same workspace, and to the openai row of another workspace.
  await db.insert(S.workspaceSettings).values([
    { workspaceId: ids.workspace, key: 'api_key:fal', value: sealedOpenAI },
    { workspaceId: ids.other, key: 'api_key:openai', value: sealedOpenAI },
  ]);
  for (const [workspace, provider, row] of [[ids.workspace, 'fal', 'api_key:fal'], [ids.other, 'openai', 'api_key:openai']] as const) {
    await assert.rejects(providerKey(workspace, provider), (err: any) => {
      assert.ok(err instanceof SecretUnreadableError);
      assert.deepEqual([err.status, err.code, err.extra], [500, 'secret_unreadable', { row, reason: 'wrong_key' }]);
      return true;
    });
    await assert.rejects(requireProviderKey(workspace, provider), SecretUnreadableError);
  }
  // The server has a fal key of its own in the environment: it is NOT used in the moved row's place.
  assert.equal((await workspaceKeys(ids.workspace)).fal, '', 'the lists get nothing for that provider');
  assert.notEqual((await workspaceKeys(ids.workspace)).fal, SERVER_FAL);
  assert.equal((await keyCheck(ids.workspace))('fal'), true, 'a key IS set: the call then says why it cannot run');
  // A workspace without a stored fal key still runs on the server's own.
  await db.delete(S.workspaceSettings).where(and(eq(S.workspaceSettings.workspaceId, ids.workspace), eq(S.workspaceSettings.key, 'api_key:fal')));
  assert.equal(await providerKey(ids.workspace, 'fal'), SERVER_FAL);
  // The row where it belongs still opens.
  assert.equal(await providerKey(ids.workspace, 'openai'), SECRETS.openai);
  nothingLeaked();
});

test('the wrong encryption key, or none: a clear error per row, the administrators see which, and nothing is written over', { skip }, async () => {
  withKey(KEY_A);
  await call('PUT', W() + '/api-keys', 'owner', { provider: 'fal', apiKey: SECRETS.fal });
  await call('PUT', W() + '/api-keys', 'owner', { provider: 'hedra', apiKey: SECRETS.hedra });
  const before_ = await settingRows();
  for (const [key, reason] of [[KEY_B, 'wrong_key'], [null, 'no_key']] as const) {
    withKey(key);
    await assert.rejects(providerKey(ids.workspace, 'fal'), (err: any) => err instanceof SecretUnreadableError && err.reason === reason && err.row === 'api_key:fal');
    assert.equal((await workspaceKeys(ids.workspace)).fal, '', 'not the server\'s own key');
    const settings = await call('GET', W() + '/settings', 'admin');
    assert.equal(settings.status, 200, settings.text);
    assert.deepEqual(settings.json.data.keyStorage, {
      encrypted: key !== null, plaintext: [],
      unreadable: [{ row: 'api_key:fal', reason }, { row: 'api_key:hedra', reason }],
    });
    assert.deepEqual([settings.json.data.apiKeys.fal, settings.json.data.apiKeys.hedra], ['****', '****'], 'set, and nothing of it');
    // The script counts them and leaves them as they are.
    if (key) {
      const dry = await runSecretsEncrypt({ apply: true });
      assert.equal(dry.exitCode, 2);
      assert.equal(dry.changed, 0);
      assert.match(dry.lines.join('\n'), /2 that cannot be read with this key/);
    }
    assert.deepEqual(await settingRows(), before_, `nothing was written over (${reason})`);
    nothingLeaked(settings.text);
  }
  // With the right key back, everything opens again.
  withKey(KEY_A);
  assert.equal(await providerKey(ids.workspace, 'fal'), SECRETS.fal);
  // The way out for a row that cannot be read: the administrator removes it, or stores a new key.
  withKey(KEY_B);
  assert.equal((await call('DELETE', W() + '/api-keys/hedra', 'editor')).status, 403);
  assert.equal((await call('DELETE', W() + '/api-keys/hedra', 'admin')).status, 200);
  assert.equal((await call('DELETE', W() + '/api-keys/hedra', 'admin')).status, 404);
  assert.equal((await call('DELETE', W() + '/api-keys/nothing', 'admin')).status, 400);
  assert.equal(await valueOf('hedra'), undefined);
  assert.equal((await call('PUT', W() + '/api-keys', 'admin', { provider: 'fal', apiKey: SECRETS.openrouter })).status, 200);
  assert.equal(await providerKey(ids.workspace, 'fal'), SECRETS.openrouter, 'an administrator\'s own new key replaces the unreadable one');
});

test('custom models: the key is sealed and bound to its model, opened for a call, and never answered', { skip }, async () => {
  withKey(KEY_A);
  const made = await call('POST', W() + '/custom-models', 'owner', { name: 'Egen', modelId: 'made-up', baseUrl: 'https://models.example.test/v1', apiKey: SECRETS.model });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.json.data.apiKeyMasked, 'made...5555');
  const id = made.json.data.id as string;
  const [row] = await db.select().from(S.customModels).where(eq(S.customModels.id, id));
  assert.match(row.apiKey, /^enc:v1:/);
  assert.deepEqual(await store.customModelCall(ids.workspace, id), { baseUrl: 'https://models.example.test/v1', modelId: 'made-up', apiKey: SECRETS.model });
  assert.equal(await store.customModelCall(ids.other, id), undefined, 'only for the workspace the model belongs to');
  // A model from before the encryption, in plain text, and one whose key was moved from another model.
  const [legacy] = await db.insert(S.customModels).values({ workspaceId: ids.workspace, name: 'Gammal', modelId: 'old', baseUrl: 'https://models.example.test/v1', apiKey: SECRETS.legacyModel }).returning();
  const [moved] = await db.insert(S.customModels).values({ workspaceId: ids.workspace, name: 'Flyttad', modelId: 'moved', baseUrl: 'https://models.example.test/v1', apiKey: row.apiKey }).returning();
  assert.equal((await store.customModelCall(ids.workspace, legacy.id))!.apiKey, SECRETS.legacyModel);
  await assert.rejects(store.customModelCall(ids.workspace, moved.id), (err: any) => err instanceof SecretUnreadableError && err.row === `custom_model:${moved.id}` && err.reason === 'wrong_key');
  for (const who of ['owner', 'admin', 'editor', 'viewer'] as const) {
    const list = await call('GET', W() + '/custom-models', who);
    assert.equal(list.status, 200);
    const shown = Object.fromEntries(list.json.data.map((m: any) => [m.name, [m.apiKeyMasked, m.keyProblem ?? null]]));
    const admin = who === 'owner' || who === 'admin';
    assert.deepEqual(shown, { Egen: [admin ? 'made...5555' : '****', null], Gammal: [admin ? 'made...6666' : '****', null], Flyttad: ['****', 'wrong_key'] }, who);
    nothingLeaked(list.text);
  }
  const settings = await call('GET', W() + '/settings', 'owner');
  assert.deepEqual(settings.json.data.keyStorage, {
    encrypted: true, plaintext: [`custom_model:${legacy.id}`], unreadable: [{ row: `custom_model:${moved.id}`, reason: 'wrong_key' }],
  });
  nothingLeaked(made.text, settings.text);
});

test('npm run secrets:encrypt: dry by default with numbers only, --apply seals in place, twice is once', { skip }, async () => {
  // Three plain keys (two providers, one custom model) from a server without the key, in two workspaces.
  await call('PUT', W() + '/api-keys', 'owner', { provider: 'fal', apiKey: SECRETS.fal });
  await call('PUT', W() + '/api-keys', 'owner', { provider: 'openai', apiKey: SECRETS.openai });
  await db.insert(S.workspaceSettings).values([
    { workspaceId: ids.other, key: 'api_key:openrouter', value: SECRETS.openrouter },
    { workspaceId: ids.workspace, key: 'default_model', value: 'made-up/model' },       // not a secret: never touched
  ]);
  const [model] = await db.insert(S.customModels).values({ workspaceId: ids.workspace, name: 'Egen', modelId: 'm', baseUrl: 'https://models.example.test/v1', apiKey: SECRETS.model }).returning();
  const snapshot = async () => JSON.stringify([await db.select().from(S.workspaceSettings).where(inArray(S.workspaceSettings.workspaceId, [ids.workspace, ids.other])),
    await db.select().from(S.customModels).where(eq(S.customModels.id, model.id))]);

  // Without the key the script says so and seals nothing.
  const none = await runSecretsEncrypt({ apply: true });
  assert.match(none.lines.join('\n'), /NOT looked at: SETTINGS_ENCRYPTION_KEY is not set/);

  withKey(KEY_A);
  const before_ = await snapshot();
  const dry = await runSecretsEncrypt({ apply: false });
  assert.equal(await snapshot(), before_, 'a dry run changes nothing');
  assert.deepEqual([dry.exitCode, dry.changed, dry.plaintextLeft], [0, 0, 4]);
  assert.match(dry.lines[0], /DRY RUN/);
  assert.match(dry.lines.join('\n'), /workspace API keys: 3 stored; 0 already encrypted, 3 in plain text, 0 that cannot be read/);
  assert.match(dry.lines.join('\n'), /custom model keys: 1 stored; 0 already encrypted, 1 in plain text, 0 that cannot be read/);
  // Numbers only: no id, no name, no provider, no value.
  const said = dry.lines.join('\n');
  for (const word of [ids.workspace, ids.other, model.id, 'fal', 'openai', 'openrouter', 'Egen', run]) assert.ok(!said.includes(word), `the script printed "${word}"`);

  const applied = await runSecretsEncrypt({ apply: true });
  assert.deepEqual([applied.exitCode, applied.changed, applied.plaintextLeft], [0, 4, 0]);
  assert.match(applied.lines.join('\n'), /3 in plain text \(3 encrypted now\)/);
  for (const row of await db.select().from(S.workspaceSettings).where(inArray(S.workspaceSettings.workspaceId, [ids.workspace, ids.other]))) {
    if (row.key === 'default_model') assert.equal(row.value, 'made-up/model', 'a setting that is no secret is left alone');
    else assert.match(row.value, /^enc:v1:/, row.key);
  }
  // Each is bound to its own workspace and row, and opens there.
  assert.equal(await providerKey(ids.workspace, 'fal'), SECRETS.fal);
  assert.equal(await providerKey(ids.workspace, 'openai'), SECRETS.openai);
  assert.equal(await providerKey(ids.other, 'openrouter'), SECRETS.openrouter);
  assert.equal((await store.customModelCall(ids.workspace, model.id))!.apiKey, SECRETS.model);
  assert.equal(await store.plaintextSecretCount(), 0);

  // Again: nothing to do, and nothing is sealed twice.
  const after_ = await snapshot();
  const again = await runSecretsEncrypt({ apply: true });
  assert.deepEqual([again.exitCode, again.changed, again.plaintextLeft], [0, 0, 0]);
  assert.match(again.lines.join('\n'), /workspace API keys: 3 stored; 3 already encrypted, 0 in plain text \(0 encrypted now\)/);
  assert.equal(await snapshot(), after_);
  nothingLeaked(...none.lines, ...dry.lines, ...applied.lines, ...again.lines);
});

test('a reader and an editor never get more than ****, whatever is stored and however', { skip }, async () => {
  await call('PUT', W() + '/api-keys', 'owner', { provider: 'openai', apiKey: SECRETS.openai });   // plain
  withKey(KEY_A);
  await call('PUT', W() + '/api-keys', 'owner', { provider: 'fal', apiKey: SECRETS.fal });         // sealed
  await call('POST', W() + '/custom-models', 'owner', { name: 'Egen', modelId: 'm', baseUrl: 'https://models.example.test/v1', apiKey: SECRETS.model });
  for (const key of [KEY_A, KEY_B, null]) {
    withKey(key);
    for (const who of ['editor', 'viewer'] as const) {
      const settings = await call('GET', W() + '/settings', who);
      const models = await call('GET', W() + '/custom-models', who);
      assert.deepEqual([settings.status, models.status], [200, 200]);
      for (const shown of [...Object.values(settings.json.data.apiKeys), ...models.json.data.map((m: any) => m.apiKeyMasked)]) {
        assert.ok(shown === null || shown === '****', `${who} was shown ${shown}`);
      }
      assert.ok(!('keyStorage' in settings.json.data));
      // They cannot store, remove or add one either.
      assert.equal((await call('PUT', W() + '/api-keys', who, { provider: 'fal', apiKey: 'made-up-attempt-000000' })).status, 403);
      assert.equal((await call('DELETE', W() + '/api-keys/fal', who)).status, 403);
      assert.equal((await call('POST', W() + '/custom-models', who, { name: 'x', modelId: 'm', baseUrl: 'https://models.example.test/v1', apiKey: 'made-up-attempt-000000' })).status, 403);
      nothingLeaked(settings.text, models.text);
    }
    // Somebody who is no member gets nothing at all: the 404 of a workspace that does not exist.
    assert.equal((await call('GET', W() + '/settings', 'outsider')).status, 404);
    assert.equal((await call('GET', W() + '/custom-models', 'outsider')).status, 404);
  }
});

test('no line the server printed during all of this holds a value', { skip }, async () => {
  // A statement that fails while it carries a key: the error is not printed with its values.
  withKey(KEY_A);
  const bad = await call('PUT', '/workspaces/00000000-0000-4000-8000-000000000000/api-keys', 'owner', { provider: 'fal', apiKey: SECRETS.fal });
  assert.ok(bad.status >= 400);
  const refused = await call('PUT', W() + '/api-keys', 'owner', { provider: 'fal', apiKey: SECRETS.fal, extra: SECRETS.openai });
  assert.equal(refused.status, 400);
  nothingLeaked(bad.text, refused.text);
  assert.ok(printed.length >= 0);
});
