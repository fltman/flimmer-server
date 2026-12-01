/**
 * A real local helper (`src/local/main.ts` as a child process, as the app starts it):
 *
 *  - a paid job in flight is counted, and the app hands the RUNNING helper a changed key
 *    (`PUT /local/keys`): nothing restarts, the job in flight keeps its key, the next call uses
 *    the new one; a custom model's key is never in the local database, and one an older
 *    version left there is moved out (the scrub); no key is in a log or a file;
 *  - a 3D world is made from one of the helper's own uploads, named by the address the app
 *    has for it (the helper reads the file from disk; it never asks itself over HTTP);
 *  - "send to ComfyUI" answers the typed `local_mode` refusal.
 *
 * No provider is reached: every provider variable is empty, and the one paid call goes to a
 * custom model whose address is this test's own listener on 127.0.0.1, which holds the request
 * with a latch. Waiting is for events of the helper (its `paid-jobs` line, a job's status).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { killAtExit, listDir, removeDir, tempDir } from './helpers/tmp.js';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = tempDir('paid-jobs');
const SECRET = randomBytes(32).toString('hex');
const FAKE_KEY = 'not-a-key-own-model-0123456789';
const NEW_KEY = 'not-a-key-changed-while-running-456';
const FAL_KEY = 'not-a-key-made-up-fal-789';
const LEGACY_KEY = 'not-a-key-left-in-the-database-012';
let scrubLeftovers: string[] = [];

/** Asks the helper to quit and waits until it has (its database is then closed cleanly). */
async function stop(h: Helper): Promise<void> {
  const exited = new Promise<void>((resolve) => h.child.once('exit', () => resolve()));
  await call(h, 'POST', '/local/shutdown');
  await exited;
}

/** The helper's database, opened by the test while no helper runs. */
async function inDatabase(work: (client: import('@electric-sql/pglite').PGlite) => Promise<void>): Promise<void> {
  const { PGlite } = await import('@electric-sql/pglite');
  const client = new PGlite(path.join(root, 'Local', 'pgdata'));
  try { await work(client); } finally { await client.close(); }
}

/** `<relative path> <which key>` for every file under `dir` that holds one of `keys`. */
function filesHolding(dir: string, keys: string[]): string[] {
  const hits: string[] = [];
  const walk = (folder: string) => {
    for (const entry of listDir(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) continue;
      const bytes = fs.readFileSync(full);
      for (const key of keys) if (bytes.includes(key)) hits.push(`${path.relative(dir, full)} ${key}`);
    }
  };
  walk(dir);
  return hits;
}

interface Helper { child: ChildProcess; port: number; events: any[]; output: string[] }
const children = new Set<ChildProcess>();

async function start(): Promise<Helper> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/local/main.ts'], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '',
      FLIMMER_MODE: 'local', DATA_DIR: path.join(root, 'Local'), BACKUP_DIR: path.join(root, 'Backups'), FLIMMER_LOCAL_SECRET: SECRET, PORT: '0',
      FLIMMER_LOCAL_NAME: 'Testare', FLIMMER_LANG: 'sv',
      OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
      GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(killAtExit(child));
  const helper: Helper = { child, port: 0, events: [], output: [] };
  let buffer = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        helper.output.push(line);
        if (!line.startsWith('FLIMMER ')) continue;
        const event = JSON.parse(line.slice(8));
        helper.events.push(event);
        if (event.event === 'listening') { helper.port = event.port; resolve(); }
      }
    });
    child.stderr!.on('data', (chunk: Buffer) => helper.output.push(chunk.toString()));
    child.once('exit', (code) => reject(new Error(`the helper exited with ${code}:\n${helper.output.join('\n').slice(-2000)}`)));
  });
  return helper;
}

let token = '';
async function call(h: Helper, method: string, url: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${h.port}${url}`, {
    method,
    headers: { 'X-Flimmer-Secret': SECRET, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
/** Waits for something the helper does (an event line, a job's status); the limit only ends a hung test. */
const until = async (what: string, check: () => Promise<boolean> | boolean) => {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) { if (await check()) return; await new Promise((r) => setTimeout(r, 20)); }
  assert.fail(`never happened: ${what}`);
};

after(() => {
  for (const child of children) child.kill('SIGKILL');
  removeDir(root);
});

test('keys are handed to the RUNNING helper: no restart, a job in flight keeps its key, the next call uses the new one, and no key is in a file or a log', async () => {
  const picture = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer();
  // This test's own "custom model": it holds each request until the test lets it go.
  const arrivals: { key: string; answer: () => void }[] = [];
  let arrived: () => void = () => {};
  const fake = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      arrivals.push({
        key: String(req.headers.authorization ?? ''),
        answer: () => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ b64_json: picture.toString('base64') }] })); },
      });
      arrived();
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  let helper = await start();
  try {
    token = (await call(helper, 'POST', '/local/session')).json.tokens.accessToken;
    const workspace = (await call(helper, 'GET', '/api/workspaces')).json.data[0].id;
    const model = await call(helper, 'POST', `/api/workspaces/${workspace}/custom-models`,
      { name: 'Egen', modelId: 'own-model', baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`, apiKey: FAKE_KEY });
    assert.equal(model.status, 201, model.text);
    const modelId: string = model.json.data.id;
    const generate = () => call(helper, 'POST', '/api/ai/generate', { prompt: 'a test', model: `custom/${modelId}`, width: 1024, height: 1024, numImages: 1, workspaceId: workspace });

    // The model's key is in the helper's memory and NOT in the local database.
    let status = (await call(helper, 'GET', '/local/status')).json;
    assert.deepEqual(status.paidJobs, { running: 0, kinds: {} });
    assert.deepEqual(status.customModelKeys, [modelId]);
    assert.deepEqual((await call(helper, 'GET', '/local/keys/stored')).json, { customModels: {}, modelIds: [modelId] }, 'nothing of it in the database');

    // A job, held at the "provider", with the key it started with.
    let atProvider = new Promise<void>((r) => { arrived = r; });
    assert.equal((await generate()).status, 200);
    await atProvider;
    assert.equal(arrivals[0].key, `Bearer ${FAKE_KEY}`, 'the model\'s own key went with its call');
    assert.equal((await call(helper, 'GET', '/local/status')).json.paidJobs.running, 1);

    // The user changes keys while that job runs: handed to the running helper. Nothing is held
    // back and nothing restarts.
    const pid = helper.child.pid;
    const changed = await call(helper, 'PUT', '/local/keys', { providers: { fal: FAL_KEY, 'Fal.ai': FAL_KEY, elevenlabs: null, 'no-such-provider': 'x' }, customModels: { [modelId]: NEW_KEY } });
    assert.equal(changed.status, 200, changed.text);
    assert.deepEqual(changed.json.providerKeys, { openrouter: false, fal: true, openai: false, elevenlabs: false, google: false, anthropic: false, xai: false, berget: false, grunden: false, hedra: false });
    assert.deepEqual(changed.json.customModels, [modelId]);
    assert.deepEqual(changed.json.unknownProviders, ['no-such-provider']);
    assert.ok(!changed.text.includes(FAL_KEY) && !changed.text.includes(NEW_KEY), 'the answer has names, never a key');
    assert.deepEqual((await call(helper, 'GET', '/local/status')).json.providerKeys.fal, true);
    assert.equal((await call(helper, 'POST', '/local/restart-when-idle', {})).status, 404, 'there is no restart to ask for any more');
    assert.equal(helper.events.filter((e) => e.event === 'listening').length, 1);
    assert.equal(helper.child.pid, pid);
    assert.equal(helper.child.exitCode, null, 'the same helper is still running');

    // A new job starts at once (it is not held), on the NEW key; the first is still on its own.
    atProvider = new Promise<void>((r) => { arrived = r; });
    assert.equal((await generate()).status, 200);
    await atProvider;
    assert.deepEqual(arrivals.map((a) => a.key), [`Bearer ${FAKE_KEY}`, `Bearer ${NEW_KEY}`]);
    assert.equal((await call(helper, 'GET', '/local/status')).json.paidJobs.running, 2);
    arrivals[0].answer(); arrivals[1].answer();
    await until('both jobs end', () => helper.events.some((e) => e.event === 'paid-jobs' && e.running === 0));

    // A key taken away: the provider is without one, and the model answers the typed refusal; nothing is sent.
    const removed = await call(helper, 'PUT', '/local/keys', { providers: { fal: null }, customModels: { [modelId]: null } });
    assert.deepEqual([removed.json.providerKeys.fal, removed.json.customModels], [false, []]);
    const without = await generate();
    assert.equal(without.status, 400, without.text);
    assert.equal(without.json.code, 'missing_key');
    assert.equal(arrivals.length, 2, 'nothing was sent without a key');
    await call(helper, 'PUT', '/local/keys', { customModels: { [modelId]: NEW_KEY } });

    // What the channel refuses, without echoing anything of the body.
    for (const body of [{ providers: { fal: 5 } }, { providers: [FAL_KEY] }, { keys: { fal: FAL_KEY } }, { customModels: { [modelId]: { key: NEW_KEY } } }, [FAL_KEY]]) {
      const refused = await call(helper, 'PUT', '/local/keys', body);
      assert.equal(refused.status, 400, JSON.stringify(body).slice(0, 30));
      assert.ok(!refused.text.includes(FAL_KEY) && !refused.text.includes(NEW_KEY));
    }
    // Only with the helper's secret, like everything under /local.
    const noSecret = await fetch(`http://127.0.0.1:${helper.port}/local/keys`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ providers: { fal: FAL_KEY } }) });
    assert.equal(noSecret.status, 401);
    // Provider keys are still never stored by a helper, also not removed through the server route.
    assert.equal((await call(helper, 'PUT', `/api/workspaces/${workspace}/api-keys`, { provider: 'fal', apiKey: FAL_KEY })).json.code, 'local_mode');
    assert.equal((await call(helper, 'DELETE', `/api/workspaces/${workspace}/api-keys/fal`)).json.code, 'local_mode');

    // THE SCRUB. An older version left a custom model's key in the local database.
    await stop(helper);
    await inDatabase(async (client) => { await client.query('update custom_models set api_key = $1 where id = $2', [LEGACY_KEY, modelId]); });
    helper = await start();
    token = (await call(helper, 'POST', '/local/session')).json.tokens.accessToken;
    status = (await call(helper, 'GET', '/local/status')).json;
    assert.deepEqual(status.customModelKeys, [], 'a new helper holds no custom model key until the app hands it one');
    assert.deepEqual((await call(helper, 'GET', '/local/keys/stored')).json, { customModels: { [modelId]: LEGACY_KEY }, modelIds: [modelId] }, 'what the app moves into its Keychain');
    // Until it is moved the model still works on the stored key.
    atProvider = new Promise<void>((r) => { arrived = r; });
    assert.equal((await generate()).status, 200);
    await atProvider;
    assert.equal(arrivals[2].key, `Bearer ${LEGACY_KEY}`);
    arrivals[2].answer();
    // The app has it in its Keychain: the helper keeps it in memory and empties the column.
    const cleared = await call(helper, 'POST', '/local/keys/stored/clear', { ids: [modelId, 'not-an-id', '00000000-0000-4000-8000-000000000000'] });
    assert.deepEqual(cleared.json, { cleared: [modelId] });
    assert.deepEqual((await call(helper, 'GET', '/local/keys/stored')).json, { customModels: {}, modelIds: [modelId] });
    assert.deepEqual((await call(helper, 'GET', '/local/status')).json.customModelKeys, [modelId]);
    atProvider = new Promise<void>((r) => { arrived = r; });
    assert.equal((await generate()).status, 200);
    await atProvider;
    assert.equal(arrivals[3].key, `Bearer ${LEGACY_KEY}`, 'the model works as before, on the key in memory');
    arrivals[3].answer();
    await until('the last job ends', async () => (await call(helper, 'GET', '/local/status')).json.paidJobs.running === 0);
    assert.equal((await call(helper, 'POST', '/local/keys/stored/clear', { ids: 'all' })).status, 400);

    const printed = helper.output.join('\n');
    for (const key of [FAKE_KEY, NEW_KEY, FAL_KEY, LEGACY_KEY]) assert.ok(!printed.includes(key), 'the helper prints no key');

    // 3D worlds: the picture is one of the helper's own uploads, named as the app names it.
    const form = new FormData();
    form.append('files', new Blob([await sharp({ create: { width: 64, height: 48, channels: 3, background: '#aa5522' } }).png().toBuffer()], { type: 'image/png' }), 'varld.png');
    form.append('workspaceId', workspace);
    const upload = await call(helper, 'POST', '/api/assets/upload', form);
    assert.equal(upload.status, 200, upload.text);
    const url: string = upload.json.data[0].url;
    assert.ok(url.startsWith('/uploads/'), url);
    for (const address of [`http://127.0.0.1:${helper.port}${url}`, url]) {
      const started = await call(helper, 'POST', '/api/world3d/generate', { imageUrls: [address], workspaceId: workspace });
      assert.equal(started.status, 200, started.text);
      let job: any;
      await until('the 3D world is made', async () => {
        job = (await call(helper, 'GET', `/api/world3d/status/${started.json.data.jobId}`)).json.data;
        return job.status !== 'processing';
      });
      assert.equal(job.status, 'completed', job.error);
      assert.ok(job.sceneData.pointCount >= 64 * 48);
    }
    // A picture that is not there, or an address on this Mac that is not an upload: the same 404, before a job is made (lib/own-media.ts).
    for (const address of [`http://127.0.0.1:${helper.port}/uploads/user/no-such-file.png`, `http://127.0.0.1:${helper.port}/local/status`]) {
      const refused = await call(helper, 'POST', '/api/world3d/generate', { imageUrls: [address], workspaceId: workspace });
      assert.equal(refused.status, 404, refused.text);
      assert.deepEqual([refused.json.code, refused.json.what, refused.json.field], ['not_found', 'media', 'imageUrls[0]']);
    }

    // ComfyUI would have to fetch the picture from the helper: a typed refusal.
    const comfy = await call(helper, 'POST', '/api/comfyui/send', { imageUrl: url, nodeId: 'n', workspaceId: workspace });
    assert.equal(comfy.status, 403);
    assert.equal(comfy.json.code, 'local_mode');
    // The bridge itself: on a server only a server administrator may change it; here the one
    // local owner is the operator and may (no SERVER_ADMIN_EMAILS in a helper). The request
    // gets past that check and is judged on its host (nothing is connected to).
    const bridge = await call(helper, 'GET', '/api/comfyui/status');
    assert.deepEqual([bridge.status, bridge.json.data.canChange, bridge.json.data.changeRefusal], [200, true, null]);
    const connect = await call(helper, 'POST', '/api/comfyui/connect', { url: 'ws://comfy.example/ws' });
    assert.equal(connect.status, 400, connect.text);
    assert.match(connect.json.error, /COMFYUI_ALLOWED_HOSTS/);

    // Nothing in the data folder holds a key after a clean quit: not the database, not a log.
    await stop(helper);
    await inDatabase(async (client) => {
      const rows = (await client.query('select api_key from custom_models')).rows as { api_key: string }[];
      assert.deepEqual(rows.map((r) => r.api_key), [''], 'the column is empty');
    });
    const holding = filesHolding(path.join(root, 'Local'), [FAKE_KEY, NEW_KEY, FAL_KEY, LEGACY_KEY]);
    // The key the test itself wrote into the database (LEGACY_KEY) may linger in the write-ahead
    // log until the log is recycled; the keys that only ever came over the channel are in no file.
    assert.deepEqual(holding.filter((hit) => !hit.includes(LEGACY_KEY)), [], 'a key handed over the channel is in no file');
    scrubLeftovers = holding.filter((hit) => hit.includes(LEGACY_KEY));
  } finally {
    helper.child.kill('SIGKILL');
    fake.closeAllConnections();
    fake.close();
  }
  // Said out loud, not asserted: where the scrubbed key can still be read after the scrub.
  console.log(`scrub: the emptied key is still readable in ${scrubLeftovers.length} file(s) of the data folder${scrubLeftovers.length ? `: ${scrubLeftovers.map((h) => h.split(' ')[0]).join(', ')}` : ''}`);
});
