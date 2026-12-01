/**
 * What Flimmer sends to fal about a user's media, and what it takes away again
 * (src/lib/fal-lifecycle.ts, src/services/fal-storage.ts, src/services/fal-lipsync.ts).
 *
 *  - every request to a fal model asks for its result to expire after a day, with no access rule;
 *  - lip sync uploads through the documented endpoint with an expiry and the access mode, and
 *    a refused private upload is an error, never a public upload;
 *  - the uploaded files are deleted after success, after failure, after cancelling, and by the
 *    sweep when a job was cut off; a deletion that fails is reported and tried again;
 *  - only the three lip-sync models are run, and nothing is sent for any other;
 *  - a result that cannot be fetched fails the job and its address is in no message;
 *  - nothing that is printed, thrown or reported holds an address at fal or the key.
 *
 * fal is a fake in this file (`fal`, below): it answers in the forms fal documents and records
 * what it is sent. The job gets it as its transport, and `globalThis.fetch` is the same fake,
 * so a request by any other route lands there too. A request to any host the fake does not
 * play is recorded and fails the test that made it. No key here is a key. No database, no
 * ffmpeg, no waiting: the pause between polls is replaced.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers/tmp.js';

Object.assign(process.env, {
  NODE_ENV: 'test', OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '',
  REPLICATE_API_TOKEN: '', GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '',
});
delete process.env.DATA_DIR;
delete process.env.FLIMMER_MODE;
const uploads = tempDir('fal-privacy-uploads');
process.env.UPLOADS_DIR = uploads;

const NOT_A_KEY = 'not-a-key-fal-0123456789';
const WORKSPACE = '11111111-1111-4111-8111-111111111111';

// MARK: - The fake fal

interface Seen { method: string; url: string; host: string; path: string; headers: Record<string, string>; body: any; bytes?: number }
const seen: Seen[] = [];
/** Requests to a host the fake does not play: each one is a failed test. */
const strays: string[] = [];

interface Script {
  /** Status of `POST …/storage/upload/initiate`, per call (default 200). */
  initiate: number[];
  /** Host fal names for the uploaded file. */
  fileHost: string;
  put: number[];
  submit: number;
  submitBody: string;
  /** The answers to successive status polls; the last one repeats. */
  statuses: any[];
  result: any;
  resultStatus: number;
  /** Status of `POST …/storage/files/delete`, per call (default 200). */
  delete: number[];
  download: number[];
  onPoll?: (n: number) => void;
}
let script: Script;
let uploadedFiles: string[] = [];
let polls = 0;
const RESULT_URL = 'https://v3b.fal.media/files/b/9f8e7d6c/RESULTtoken_output.mp4';
const REQUEST = 'req-0001';

function resetFal() {
  seen.length = 0; strays.length = 0; uploadedFiles = []; polls = 0;
  script = {
    initiate: [], fileHost: 'v3b.fal.media', put: [], submit: 200, submitBody: '', statuses: [{ status: 'IN_QUEUE' }, { status: 'IN_PROGRESS' }, { status: 'COMPLETED', metrics: { inference_time: 4.5 } }],
    result: { video: { url: RESULT_URL } }, resultStatus: 200, delete: [], download: [],
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const next = (list: number[], fallback = 200) => (list.length ? list.shift()! : fallback);

const fal = async (input: any, init: any = {}): Promise<Response> => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const method = String(init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
  const isBytes = init.body instanceof Uint8Array;
  let body: any = null;
  if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
  const entry: Seen = { method, url: url.href, host: url.host, path: url.pathname, headers, body, ...(isBytes ? { bytes: init.body.length } : {}) };

  if (url.host === 'rest.fal.ai' && url.pathname === '/storage/upload/initiate' && method === 'POST') {
    seen.push(entry);
    const status = next(script.initiate);
    if (status !== 200) return json({ detail: `refused upload of ${body?.file_name}` }, status);
    const n = uploadedFiles.length + 1;
    const fileUrl = `https://${script.fileHost}/files/b/0a98f887/FILEtoken${n}_${body.file_name}`;
    uploadedFiles.push(fileUrl);
    return json({ upload_url: `https://v3.fal.media/files/upload/SIGNEDtoken${n}?sig=PUTsignature${n}`, file_url: fileUrl });
  }
  if (url.host === 'v3.fal.media' && method === 'PUT') {
    seen.push(entry);
    const status = next(script.put);
    return status === 200 ? new Response('', { status: 200 }) : new Response('put refused', { status });
  }
  if (url.host === 'rest.fal.ai' && url.pathname === '/storage/files/delete' && method === 'POST') {
    seen.push(entry);
    const status = next(script.delete);
    return status === 200 ? json({}) : json({ detail: `cannot delete ${body?.file_url}` }, status);
  }
  if (url.host === 'queue.fal.run' && method === 'POST') {
    seen.push(entry);
    if (script.submit !== 200) return new Response(script.submitBody, { status: script.submit });
    const model = url.pathname.replace(/^\//, '');
    return json({ request_id: REQUEST, status_url: `https://queue.fal.run/${model}/requests/${REQUEST}/status`, response_url: `https://queue.fal.run/${model}/requests/${REQUEST}` });
  }
  if (url.host === 'queue.fal.run' && method === 'GET' && url.pathname.endsWith('/status')) {
    seen.push(entry);
    polls += 1;
    script.onPoll?.(polls);
    return json(script.statuses[Math.min(polls, script.statuses.length) - 1]);
  }
  if (url.host === 'queue.fal.run' && method === 'GET') {
    seen.push(entry);
    return json(script.result, script.resultStatus);
  }
  if (url.host === 'fal.run' && method === 'POST') {
    seen.push(entry);
    return json({ images: [{ url: 'https://v3b.fal.media/files/b/11112222/IMAGEtoken.png', width: 64, height: 64, content_type: 'image/png' }], seed: 7 });
  }
  if (url.host === 'api.fal.ai' && method === 'GET') {
    seen.push(entry);
    return json({ prices: [], models: [] });
  }
  if (url.host === 'v3b.fal.media' && method === 'GET') {
    seen.push(entry);
    const status = next(script.download);
    return status === 200 ? new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 }) : new Response('gone', { status });
  }
  strays.push(`${method} ${url.host}`);
  throw new Error(`a test tried to reach ${url.host}`);
};
globalThis.fetch = fal as typeof fetch;

// Everything that is printed while a test runs is kept, and looked through at the end.
const printed: string[] = [];
const consoleSaved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
function collect(...args: unknown[]) { printed.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); }

const { FAL_LIFECYCLE_HEADER, falResultHeaders, falUploadHeaders, falUploadAccess, FAL_RESULT_EXPIRY_SECONDS, FAL_UPLOAD_EXPIRY_SECONDS } = await import('../src/lib/fal-lifecycle.js');
const { LIPSYNC_MODELS, requireLipsyncModel, UnknownLipsyncModelError } = await import('../src/lib/lipsync-models.js');
const { HttpError, errorBody } = await import('../src/lib/http-errors.js');
const storage = await import('../src/services/fal-storage.js');
const { runFalLipsync, LipsyncJobError } = await import('../src/services/fal-lipsync.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { FalProvider } = await import('../src/services/ai/fal-provider.js');
const { FalVideoProvider } = await import('../src/services/ai/video-providers.js');
const { downloadToLocal, ResultNotStoredError } = await import('../src/services/file-download.js');

const restoreWait = replacePollWaitForTests(async () => {});
// A result's download and a custom endpoint go through `pinnedFetch`: answered by the fake above.
const restorePinned = (await import('./helpers/outbound.js')).answerPinnedFetchWithFetch({ everyNameIsPublic: true });
const HEADER = FAL_LIFECYCLE_HEADER.toLowerCase();
const lifecycle = (entry: Seen) => JSON.parse(entry.headers[HEADER] ?? 'null');
const of = (host: string, method?: string, path?: RegExp) => seen.filter((s) => s.host === host && (!method || s.method === method) && (!path || path.test(s.path)));
const initiates = () => of('rest.fal.ai', 'POST', /upload\/initiate$/);
const puts = () => of('v3.fal.media', 'PUT');
const deletes = () => of('rest.fal.ai', 'POST', /files\/delete$/);
const submits = () => of('queue.fal.run', 'POST');

beforeEach(() => {
  resetFal();
  printed.length = 0;
  console.log = collect; console.warn = collect; console.error = collect; console.info = collect;
});

/** No address at fal beyond its host, no file or signature token, and no key, in `text`. */
function assertNoAddressOrKey(text: string, what: string) {
  for (const secret of ['/files/', 'FILEtoken', 'RESULTtoken', 'IMAGEtoken', 'SIGNEDtoken', 'PUTsignature', 'sig=', NOT_A_KEY, '/requests/', REQUEST]) {
    assert.ok(!text.includes(secret), `${what} holds "${secret}": ${text.slice(0, 400)}`);
  }
}

afterEach(() => {
  Object.assign(console, consoleSaved);
  assert.deepEqual(strays, [], 'nothing was sent to a host other than the fake fal');
  assertNoAddressOrKey(printed.join('\n'), 'what was printed');
});

function job(overrides: Record<string, unknown> = {}, ledger = new storage.MemoryFalUploadLedger()) {
  const downloads: string[] = [];
  const promise = runFalLipsync<{ stored: string }>({
    model: 'fal-ai/sync-lipsync/v2', key: NOT_A_KEY, access: 'restricted', workspaceId: WORKSPACE, generationId: 'gen-1',
    video: { bytes: new Uint8Array([1, 2, 3]), contentType: 'video/mp4' },
    audio: { bytes: new Uint8Array([4, 5]), contentType: 'audio/wav' },
    ...overrides,
  } as any, {
    fetch: fal, ledger, wait: async () => {},
    download: async (url) => { downloads.push(url); return { stored: '/uploads/generated/lipsync-raw-gen-1.mp4' }; },
  });
  return { promise, ledger, downloads };
}

async function failure(promise: Promise<unknown>): Promise<InstanceType<typeof LipsyncJobError>> {
  try { await promise; } catch (err) {
    assert.ok(err instanceof LipsyncJobError, `a typed lip-sync error, not ${String(err)}`);
    assertNoAddressOrKey(`${err.message} ${JSON.stringify(err.cleanup)}`, 'the error');
    return err;
  }
  assert.fail('the job did not fail');
}

// MARK: - The header

test('the header: a result expires after a day with no access rule; an upload after an hour, private or public as chosen', () => {
  assert.equal(FAL_LIFECYCLE_HEADER, 'X-Fal-Object-Lifecycle-Preference');
  assert.equal(FAL_RESULT_EXPIRY_SECONDS, 86_400);
  assert.deepEqual(JSON.parse(falResultHeaders()[FAL_LIFECYCLE_HEADER]), { expiration_duration_seconds: 86_400 });
  assert.equal(FAL_UPLOAD_EXPIRY_SECONDS, 3_600);
  assert.deepEqual(JSON.parse(falUploadHeaders('restricted')[FAL_LIFECYCLE_HEADER]), { expiration_duration_seconds: 3_600, initial_acl: { default: 'forbid', rules: [] } });
  assert.deepEqual(JSON.parse(falUploadHeaders('public_expiring')[FAL_LIFECYCLE_HEADER]), { expiration_duration_seconds: 3_600, initial_acl: { default: 'allow', rules: [] } });
  // Anything that is not exactly the public mode is the private one.
  for (const value of [undefined, null, '', 'public', 'PUBLIC_EXPIRING', 'allow', 1, {}]) assert.equal(falUploadAccess(value), 'restricted');
  assert.equal(falUploadAccess('public_expiring'), 'public_expiring');
});

test('an image request to fal asks for its result to expire after a day', async () => {
  const result = await new FalProvider().generateImage({ prompt: 'a boat', model: 'fal-ai/flux/schnell', width: 64, height: 64, numImages: 1 } as any, { apiKey: NOT_A_KEY });
  assert.equal(result.images.length, 1);
  const posts = of('fal.run', 'POST');
  assert.equal(posts.length, 1);
  assert.deepEqual(lifecycle(posts[0]), { expiration_duration_seconds: 86_400 }, 'an expiry, and no initial_acl');
  assert.equal(posts[0].headers.authorization, `Key ${NOT_A_KEY}`);
});

test('a video request to fal asks for its result to expire after a day', async () => {
  const result = await new FalVideoProvider().generateVideo({ prompt: 'waves', model: 'fal-ai/wan-25-preview/text-to-video', width: 1280, height: 720 } as any, { apiKey: NOT_A_KEY });
  assert.equal(result.videoUrl, RESULT_URL);
  assert.equal(submits().length, 1);
  assert.deepEqual(lifecycle(submits()[0]), { expiration_duration_seconds: 86_400 });
});

test('every module that names a fal model endpoint sends the result header with it', () => {
  const SRC = join(import.meta.dirname, '..', 'src');
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
  const naming = files(SRC).filter((file) => /['"`]https:\/\/(queue\.)?fal\.run/.test(fs.readFileSync(file, 'utf8'))).map((f) => f.slice(SRC.length + 1)).sort();
  assert.deepEqual(naming, ['services/ai/fal-provider.ts', 'services/ai/video-providers.ts', 'services/fal-lipsync.ts', 'services/fal-upscale.ts'],
    'a new module that calls a fal model must be added here, with the header');
  for (const name of naming) assert.match(fs.readFileSync(join(SRC, name), 'utf8'), /\.\.\.falResultHeaders\(\)/, `${name} spreads falResultHeaders() into its request`);
  // The endpoints that are not in fal's documentation are gone.
  for (const file of files(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!/['"`]https:\/\/(rest\.alpha\.fal\.ai|fal\.run\/fal-ai\/any\/upload)/.test(text), `${file} still calls an undocumented upload endpoint`);
  }
});

// MARK: - Uploads

test('an upload goes to the documented endpoint with the expiry and the access mode, and is recorded before a byte is sent', async () => {
  for (const [access, decision] of [['restricted', 'forbid'], ['public_expiring', 'allow']] as const) {
    resetFal();
    const ledger = new storage.MemoryFalUploadLedger();
    let recordedBeforePut = -1;
    const record = await storage.uploadToFal({
      bytes: new Uint8Array([9, 9, 9, 9]), fileName: 'lipsync-video.mp4', contentType: 'video/mp4', key: NOT_A_KEY, access, workspaceId: WORKSPACE, generationId: 'gen-u',
    }, {
      ledger,
      fetch: async (input, init) => { if (init?.method === 'PUT') recordedBeforePut = ledger.records.size; return fal(input, init); },
      now: () => new Date('2026-11-16T10:00:00.000Z'),
    });
    const [initiate] = initiates();
    assert.equal(initiate.url, 'https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3');
    assert.equal(initiate.headers.authorization, `Key ${NOT_A_KEY}`);
    assert.deepEqual(lifecycle(initiate), { expiration_duration_seconds: 3_600, initial_acl: { default: decision, rules: [] } });
    assert.deepEqual(initiate.body, { file_name: 'lipsync-video.mp4', content_type: 'video/mp4' });
    const [put] = puts();
    assert.equal(put.bytes, 4);
    assert.equal(put.headers['content-type'], 'video/mp4');
    assert.equal(put.headers.authorization, undefined, 'the signed upload address is not sent the key');
    assert.equal(recordedBeforePut, 1, 'the record exists before the bytes are sent');
    assert.equal(record.fileUrl, uploadedFiles[0]);
    assert.equal(record.access, access);
    assert.equal(record.uploadedAt, '2026-11-16T10:00:00.000Z');
    assert.equal(record.expiresAt, '2026-11-16T11:00:00.000Z');
    const [kept] = await ledger.list();
    assert.deepEqual(Object.keys(kept).sort(), ['access', 'deleteAttempts', 'expiresAt', 'fileUrl', 'generationId', 'id', 'lastError', 'uploadedAt', 'workspaceId']);
    assert.ok(!JSON.stringify(kept).includes(NOT_A_KEY), 'the record holds no key');
  }
});

test('a refused private upload is an error: nothing is tried publicly or another way', async () => {
  for (const status of [400, 401, 403, 422, 500]) {
    resetFal();
    script.initiate = [status];
    const ledger = new storage.MemoryFalUploadLedger();
    await assert.rejects(
      storage.uploadToFal({ bytes: new Uint8Array([1]), fileName: 'lipsync-video.mp4', contentType: 'video/mp4', key: NOT_A_KEY, access: 'restricted', workspaceId: WORKSPACE, generationId: 'gen-r' }, { fetch: fal, ledger }),
      (err: any) => {
        assert.ok(err instanceof storage.FalUploadRefusedError);
        assert.equal(err.code, 'fal_upload_refused');
        assert.match(err.message, /did not accept the private upload/);
        assert.match(err.message, /Nothing was uploaded publicly instead/);
        return true;
      },
    );
    assert.equal(seen.length, 1, `${status}: one request, the refused one`);
    assert.equal(lifecycle(seen[0]).initial_acl.default, 'forbid');
    assert.equal(ledger.records.size, 0, 'nothing was uploaded, so nothing is recorded');
  }
});

test('a private upload that fal places where its access rules do not apply is not sent', async () => {
  script.fileHost = 'storage.googleapis.com';
  const ledger = new storage.MemoryFalUploadLedger();
  await assert.rejects(
    storage.uploadToFal({ bytes: new Uint8Array([1]), fileName: 'lipsync-audio.wav', contentType: 'audio/wav', key: NOT_A_KEY, access: 'restricted', workspaceId: WORKSPACE, generationId: 'gen-h' }, { fetch: fal, ledger }),
    /access rules do not apply/,
  );
  assert.equal(puts().length, 0, 'no byte was sent');
  // In the public mode the same answer is accepted: the mode makes no promise about access.
  resetFal();
  script.fileHost = 'storage.googleapis.com';
  await storage.uploadToFal({ bytes: new Uint8Array([1]), fileName: 'lipsync-audio.wav', contentType: 'audio/wav', key: NOT_A_KEY, access: 'public_expiring', workspaceId: WORKSPACE, generationId: 'gen-h' }, { fetch: fal, ledger });
  assert.equal(puts().length, 1);
});

// MARK: - The job

test('a lip-sync job: two private uploads, the job with the result header, the result downloaded, both uploads deleted', async () => {
  const { promise, ledger, downloads } = job();
  const result = await promise;
  assert.equal(initiates().length, 2);
  assert.deepEqual(initiates().map((i) => i.body.file_name).sort(), ['lipsync-audio.wav', 'lipsync-video.mp4'], 'the names say what kind of file, nothing about the project');
  for (const initiate of initiates()) assert.equal(lifecycle(initiate).initial_acl.default, 'forbid');
  const [submit] = submits();
  assert.equal(submit.url, 'https://queue.fal.run/fal-ai/sync-lipsync/v2');
  assert.deepEqual(lifecycle(submit), { expiration_duration_seconds: 86_400 }, 'the result: an expiry, no access rule');
  assert.deepEqual(Object.keys(submit.body).sort(), ['audio_url', 'video_url']);
  assert.deepEqual([submit.body.video_url, submit.body.audio_url].sort(), [...uploadedFiles].sort());
  assert.deepEqual(downloads, [RESULT_URL], 'the result is fetched to this server');
  assert.deepEqual(deletes().map((d) => d.url), ['https://rest.fal.ai/storage/files/delete', 'https://rest.fal.ai/storage/files/delete']);
  assert.deepEqual(deletes().map((d) => d.body.file_url).sort(), [...uploadedFiles].sort(), 'exactly the two uploaded files are deleted');
  for (const d of deletes()) assert.deepEqual(Object.keys(d.body), ['file_url']);
  assert.ok(seen.indexOf(deletes()[0]) > seen.findIndex((s) => s.host === 'queue.fal.run' && s.method === 'GET' && !s.path.endsWith('/status')), 'deleted after the job, not before');
  assert.deepEqual(result.cleanup, { uploaded: 2, deleted: 2, pending: [] });
  assert.equal(result.inferenceTime, 4.5);
  assert.deepEqual(result.downloaded, { stored: '/uploads/generated/lipsync-raw-gen-1.mp4' });
  assert.equal(ledger.records.size, 0, 'nothing is left in the record');
  assertNoAddressOrKey(JSON.stringify(result), 'what the job returns');
});

test('the public mode uploads with open access and an expiry, and deletes all the same', async () => {
  const { promise, ledger } = job({ access: 'public_expiring' });
  const result = await promise;
  for (const initiate of initiates()) assert.deepEqual(lifecycle(initiate), { expiration_duration_seconds: 3_600, initial_acl: { default: 'allow', rules: [] } });
  assert.equal(deletes().length, 2);
  assert.deepEqual(result.cleanup, { uploaded: 2, deleted: 2, pending: [] });
  assert.equal(ledger.records.size, 0);
});

test('a model that cannot read the private files: the job fails saying so, is not retried publicly, and the uploads are deleted', async () => {
  const ways: [string, () => void][] = [
    ['the submit is refused', () => { script.submit = 422; script.submitBody = JSON.stringify({ detail: [{ loc: ['body', 'video_url'], msg: 'Failed to download the file: 403 Forbidden', type: 'file_download_error', input: 'https://v3b.fal.media/files/b/0a98f887/FILEtoken1_lipsync-video.mp4' }] }); }],
    ['the job fails', () => { script.statuses = [{ status: 'IN_PROGRESS' }, { status: 'FAILED', error: 'could not fetch audio_url (403)' }]; }],
    ['the result is an error', () => { script.result = { detail: [{ msg: 'Unable to access the video file', type: 'value_error' }] }; script.resultStatus = 422; }],
  ];
  for (const [what, arrange] of ways) {
    resetFal();
    arrange();
    const { promise, ledger, downloads } = job();
    const err = await failure(promise);
    assert.equal(err.code, 'fal_private_input_unreadable', what);
    assert.match(err.message, /could not read the privately uploaded video and sound/);
    assert.match(err.message, /did not try again with public files/);
    assert.equal(initiates().length, 2, `${what}: no third upload`);
    for (const initiate of initiates()) assert.equal(lifecycle(initiate).initial_acl.default, 'forbid', `${what}: no upload asked for open access`);
    assert.equal(submits().length, 1, `${what}: the job was submitted once`);
    assert.deepEqual(downloads, []);
    assert.equal(deletes().length, 2, `${what}: both uploads deleted`);
    assert.deepEqual(err.cleanup, { uploaded: 2, deleted: 2, pending: [] });
    assert.equal(ledger.records.size, 0);
  }
});

test('any other failure of the model is said as it is, with the uploads deleted', async () => {
  script.statuses = [{ status: 'FAILED', error: 'Audio duration is too short' }];
  const { promise, ledger } = job();
  const err = await failure(promise);
  assert.equal(err.code, 'lipsync_model_failed');
  assert.match(err.message, /Audio duration is too short/);
  assert.match(err.message, /The uploads were private; nothing was tried again with public files/);
  assert.equal(deletes().length, 2);
  assert.equal(ledger.records.size, 0);

  // A job that never finishes.
  resetFal();
  script.statuses = [{ status: 'IN_PROGRESS' }];
  const slow = job();
  assert.equal((await failure(slow.promise)).code, 'lipsync_timeout');
  assert.equal(polls, 120);
  assert.equal(deletes().length, 2);

  // A result that cannot be fetched to this server.
  resetFal();
  const ledger3 = new storage.MemoryFalUploadLedger();
  const lost = runFalLipsync({
    model: 'fal-ai/latentsync', key: NOT_A_KEY, access: 'restricted', workspaceId: WORKSPACE, generationId: 'gen-3',
    video: { bytes: new Uint8Array([1]), contentType: 'video/mp4' }, audio: { bytes: new Uint8Array([2]), contentType: 'audio/wav' },
  }, { fetch: fal, ledger: ledger3, wait: async () => {}, download: async (url) => { throw new Error(`Download failed (403): ${url}`); } });
  const gone = await failure(lost);
  assert.equal(gone.code, 'lipsync_result_unavailable');
  assert.equal(deletes().length, 2);
  assert.equal(ledger3.records.size, 0);
});

test('one upload refused: the job ends, the other upload is deleted, and nothing is submitted', async () => {
  script.initiate = [200, 403];
  const { promise, ledger } = job();
  const err = await failure(promise);
  assert.equal(err.code, 'fal_upload_refused');
  assert.match(err.message, /Nothing was uploaded publicly instead/);
  assert.equal(initiates().length, 2);
  assert.equal(submits().length, 0, 'nothing was submitted to a model');
  assert.equal(deletes().length, 1);
  assert.equal(deletes()[0].body.file_url, uploadedFiles[0]);
  assert.deepEqual(err.cleanup, { uploaded: 1, deleted: 1, pending: [] });
  assert.equal(ledger.records.size, 0);

  // The bytes refused after the address was given: that file is deleted too (it is on record).
  resetFal();
  script.put = [200, 500];
  const second = job();
  assert.equal((await failure(second.promise)).code, 'fal_upload_refused');
  assert.equal(submits().length, 0);
  assert.equal(deletes().length, 2, 'both addresses fal named are deleted');
  assert.equal(second.ledger.records.size, 0);
});

test('a cancelled job stops and its uploads are deleted', async () => {
  const controller = new AbortController();
  script.statuses = [{ status: 'IN_PROGRESS' }];
  script.onPoll = (n) => { if (n === 3) controller.abort(); };
  const { promise, ledger, downloads } = job({ signal: controller.signal });
  const err = await failure(promise);
  assert.equal(err.code, 'cancelled');
  assert.equal(polls, 3, 'no poll after the one during which it was cancelled');
  assert.deepEqual(downloads, []);
  assert.equal(deletes().length, 2);
  assert.deepEqual(err.cleanup, { uploaded: 2, deleted: 2, pending: [] });
  assert.equal(ledger.records.size, 0);

  // Cancelled before it started: nothing is sent at all.
  resetFal();
  const before = new AbortController();
  before.abort();
  const never = job({ signal: before.signal });
  assert.equal((await failure(never.promise)).code, 'cancelled');
  assert.deepEqual(seen, []);
});

test('a deletion that fails is reported with the job, kept on record, and done by a later sweep', async () => {
  script.delete = [403, 200];
  const { promise, ledger } = job();
  const result = await promise;
  assert.equal(result.cleanup.uploaded, 2);
  assert.equal(result.cleanup.deleted, 1);
  assert.equal(result.cleanup.pending.length, 1);
  assert.equal(result.cleanup.pending[0].host, 'v3b.fal.media');
  assert.match(result.cleanup.pending[0].error, /fal answered 403/);
  assert.match(result.cleanup.pending[0].error, /assets:write/);
  assertNoAddressOrKey(JSON.stringify(result.cleanup), 'the report');
  const [left] = await ledger.list();
  assert.equal(left.deleteAttempts, 1);
  assert.match(left.lastError ?? '', /403/);
  assert.ok(!(left.lastError ?? '').includes('FILEtoken'), 'the reason on record repeats no address');
  assert.match(printed.join('\n'), /1 of 2 uploaded file\(s\) could not be deleted and will be tried again/);

  // The same when the job failed.
  resetFal();
  script.statuses = [{ status: 'FAILED', error: 'Audio duration is too short' }];
  script.delete = [500, 500];
  const failed = job();
  const err = await failure(failed.promise);
  assert.deepEqual([err.cleanup.uploaded, err.cleanup.deleted, err.cleanup.pending.length], [2, 0, 2]);
  assert.equal(failed.ledger.records.size, 2);

  // Later: the sweep deletes what is on record, with the key looked up again.
  resetFal();
  const asked: string[] = [];
  const swept = await storage.sweepFalUploads({ fetch: fal, ledger, keyFor: async (workspaceId) => { asked.push(workspaceId); return NOT_A_KEY; } });
  assert.deepEqual(swept, { deleted: 1, failed: 0, noKey: 0, givenUp: 0, skipped: 0 });
  assert.deepEqual(asked, [WORKSPACE]);
  assert.equal(deletes().length, 1);
  assert.equal(deletes()[0].body.file_url, left.fileUrl);
  assert.equal(ledger.records.size, 0);
});

test('the sweep after a restart deletes the files of a job that was cut off, leaves a running job alone, and gives up after seven days', async () => {
  const ledger = new storage.MemoryFalUploadLedger();
  const record = (id: string, generationId: string, uploadedAt: string, workspaceId = WORKSPACE) => ledger.add({
    id, workspaceId, generationId, fileUrl: `https://v3b.fal.media/files/b/0a98f887/FILEtoken_${id}.mp4`, access: 'restricted',
    uploadedAt, expiresAt: uploadedAt, deleteAttempts: 0, lastError: null,
  });
  const now = () => new Date('2026-11-16T12:00:00.000Z');
  // What a server that stopped mid-job leaves: records, and no job running in the new process.
  await record('a', 'gen-cut-off', '2026-11-16T11:50:00.000Z');
  await record('b', 'gen-cut-off', '2026-11-16T11:50:00.000Z');
  await record('c', 'gen-running', '2026-11-16T11:59:00.000Z');
  await record('d', 'gen-no-key', '2026-11-16T11:00:00.000Z', '22222222-2222-4222-8222-222222222222');
  await record('e', 'gen-old', '2026-11-01T11:00:00.000Z');
  script.delete = [200, 200, 403];
  const swept = await storage.sweepFalUploads({
    fetch: fal, ledger, now,
    keyFor: async (workspaceId) => (workspaceId === WORKSPACE ? NOT_A_KEY : ''),
    isRunning: (generationId) => generationId === 'gen-running',
  });
  assert.deepEqual(swept, { deleted: 2, failed: 1, noKey: 1, givenUp: 1, skipped: 1 });
  assert.deepEqual([...ledger.records.keys()].sort(), ['c', 'd'], 'the running job\'s file and the one without a key stay on record');
  assert.equal(ledger.records.get('d')!.lastError, 'the workspace has no fal key any more');
  assert.equal(deletes().length, 3, 'no deletion was tried without a key or for the running job');
  assert.match(printed.join('\n'), /gave up deleting a file uploaded 2026-11-01T11:00:00\.000Z \(host v3b\.fal\.media/);

  // A file fal says is not there is done with.
  resetFal();
  script.delete = [404];
  ledger.records.delete('d');
  const again = await storage.sweepFalUploads({ fetch: fal, ledger, now, keyFor: async () => NOT_A_KEY });
  assert.equal(again.deleted, 1);
  assert.equal(ledger.records.size, 0);
});

// MARK: - The models

test('only the three lip-sync models are run; for any other nothing is sent', async () => {
  assert.deepEqual([...LIPSYNC_MODELS], ['fal-ai/sync-lipsync', 'fal-ai/sync-lipsync/v2', 'fal-ai/latentsync']);
  for (const model of LIPSYNC_MODELS) assert.equal(requireLipsyncModel(model), model);
  const others = [
    'fal-ai/flux/dev', 'fal-ai/sync-lipsync/v3', 'fal-ai/sync-lipsync/', 'fal-ai/sync-lipsync/v2/../../any/upload', 'FAL-AI/LATENTSYNC',
    ' fal-ai/latentsync', 'fal-ai/latentsync?x=1', 'someone/their-own-app', 'workflows/someone/steal', '', null, undefined, 3, ['fal-ai/latentsync'],
  ];
  for (const model of others) {
    assert.throws(() => requireLipsyncModel(model), (err: any) => {
      assert.ok(err instanceof UnknownLipsyncModelError && err instanceof HttpError);
      assert.equal(err.status, 400);
      assert.deepEqual(errorBody(err), { error: 'Unknown lip-sync model. Flimmer can run: fal-ai/sync-lipsync, fal-ai/sync-lipsync/v2, fal-ai/latentsync', code: 'unknown_lipsync_model' });
      return true;
    }, String(model));
    resetFal();
    const { promise, ledger, downloads } = job({ model });
    await assert.rejects(promise, UnknownLipsyncModelError);
    assert.deepEqual(seen, [], `${String(model)}: nothing was sent, not even an upload`);
    assert.equal(ledger.records.size, 0);
    assert.deepEqual(downloads, []);
  }
});

test('the job follows only addresses at fal that fal gave it', async () => {
  // An answer that points the key somewhere else is not followed.
  const realFal = fal;
  const { promise } = (() => {
    const ledger = new storage.MemoryFalUploadLedger();
    return {
      promise: runFalLipsync({
        model: 'fal-ai/latentsync', key: NOT_A_KEY, access: 'restricted', workspaceId: WORKSPACE, generationId: 'gen-x',
        video: { bytes: new Uint8Array([1]), contentType: 'video/mp4' }, audio: { bytes: new Uint8Array([2]), contentType: 'audio/wav' },
      }, {
        ledger, wait: async () => {}, download: async () => ({}),
        fetch: async (input, init) => {
          const res = await realFal(input, init);
          if (new URL(input).host === 'queue.fal.run' && init?.method === 'POST') {
            return json({ request_id: REQUEST, status_url: 'https://elsewhere.example.test/status', response_url: 'https://elsewhere.example.test/result' });
          }
          return res;
        },
      }),
    };
  })();
  const err = await failure(promise);
  assert.equal(err.code, 'provider_host_refused');
  assert.ok(!seen.some((s) => s.host === 'elsewhere.example.test'));
  assert.equal(deletes().length, 2);
});

// MARK: - Results

test('a result is fetched to this server; when it cannot be, the job fails and the address is in no message', async () => {
  const stored = await downloadToLocal(RESULT_URL, 'fal-privacy-result.mp4');
  assert.match(stored.localUrl, /\/uploads\/generated\/fal-privacy-result\.mp4$/);
  assert.equal(stored.fileSize, 5);
  assert.equal(fs.readFileSync(join(uploads, 'generated', 'fal-privacy-result.mp4')).length, 5);
  assertNoAddressOrKey(printed.join('\n'), 'the download\'s log line');

  resetFal();
  script.download = [500, 403, 404];
  await assert.rejects(downloadToLocal(RESULT_URL, 'fal-privacy-missing.mp4'), (err: any) => {
    assert.ok(err instanceof ResultNotStoredError);
    assert.equal(err.code, 'result_not_stored');
    assert.match(err.message, /could not be fetched to this server \(Download failed \(404\) from v3b\.fal\.media\), so nothing was stored/);
    assertNoAddressOrKey(err.message, 'the error');
    return true;
  });
  assert.equal(of('v3b.fal.media', 'GET').length, 3, 'three tries');
  assert.ok(!fs.existsSync(join(uploads, 'generated', 'fal-privacy-missing.mp4')), 'nothing half-written is left');

  // The second try succeeds.
  resetFal();
  script.download = [502];
  assert.equal((await downloadToLocal(RESULT_URL, 'fal-privacy-retry.mp4')).fileSize, 5);
});

test('no route stores or shows a provider\'s address in place of its own copy', () => {
  const SRC = join(import.meta.dirname, '..', 'src');
  const read = (name: string) => fs.readFileSync(join(SRC, name), 'utf8');
  // The shapes the fallbacks had.
  const old: [string, RegExp][] = [
    ['routes/generation/image.ts', /let localUrl = img\.url;/],
    ['routes/generation/video.ts', /let localVideoUrl = result\.videoUrl;|thumbnailUrl: result\.thumbnailUrl/],
    ['routes/upscale.ts', /: remote\.url;|providerUrl/],
    ['routes/workflows.ts', /fileSize: 0,/],
  ];
  for (const [name, pattern] of old) assert.doesNotMatch(read(name), pattern, `${name} falls back to the provider's address`);
  for (const name of ['routes/generation/image.ts', 'routes/generation/video.ts', 'routes/workflows.ts', 'routes/generation/lipsync.ts']) {
    assert.match(read(name), /downloadToLocal\(/, `${name} downloads its result`);
  }
  assert.match(read('routes/upscale.ts'), /downloadImageTo\(/);
});

test.after(() => { restoreWait(); restorePinned(); });
