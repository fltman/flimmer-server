/**
 * A provider's "out of credits" and "the key is not taken" are recognised and get codes of
 * their own (`provider_out_of_credits`, `provider_key_rejected`), with `provider` and the
 * provider's words kept word for word. And an error that is not an HTTP answer (a failed job's
 * saved error, a `generation:failed` event) gets its code the same way.
 *
 * No database, no network, no provider: the texts are of the kind the providers answer with.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';

Object.assign(process.env, { NODE_ENV: 'test', FLIMMER_NO_DOTENV: '1' });

const { ProviderError, providerErrorCode, unexpectedBody, errorCodeOf, failedJobMetadata, HttpError, ERROR_CODES } = await import('../src/lib/http-errors.js');
const { receiveFile, onlyTypes } = await import('../src/lib/form-upload.js');

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

test('out of credits is recognised from the status and from the provider\'s words', () => {
  for (const text of [
    'Fal.ai error (402): {"detail":"Payment required"}',
    'Fal.ai error (403): {"detail":"User is locked. Reason: Exhausted balance. Top up your balance at fal.ai/dashboard/billing."}',
    'OpenRouter error (402): {"error":{"message":"Insufficient credits. Add more using https://openrouter.ai/settings/credits","code":402}}',
    'LLM API error (openrouter/anthropic/x) 402: {"error":{"message":"This request requires more credits"}}',
    'OpenAI error (429): {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota"}}',
    'ElevenLabs TTS failed (401): {"detail":{"status":"quota_exceeded","message":"This request exceeds your quota."}}',
    'Replicate error (402): {"title":"Insufficient credit","detail":"You have insufficient credit to run this model."}',
    'OpenRouter provider error: Your credit balance is too low to access the API',
    'Sora video error (400): {"error":{"code":"billing_hard_limit_reached","message":"Billing hard limit has been reached"}}',
  ]) assert.equal(providerErrorCode(text), 'provider_out_of_credits', text);
});

test('a key the provider does not take is recognised from the status and from the provider\'s words', () => {
  for (const text of [
    'Fal.ai error (401): {"detail":"Invalid API key"}',
    'OpenAI error (401): {"error":{"message":"Incorrect API key provided: sk-…","code":"invalid_api_key"}}',
    'OpenRouter error (401): {"error":{"message":"No auth credentials found","code":401}}',
    'LLM API error (openai/gpt-x) 401: {"error":{"message":"Invalid authentication"}}',
    'Vision API error (google/gemini) 401: {"error":{"message":"User not found."}}',
    'Replicate error (401): {"title":"Unauthenticated","detail":"You did not pass a valid authentication token"}',
    'Custom endpoint error (403): {"error":"Unauthorized"}',
  ]) assert.equal(providerErrorCode(text), 'provider_key_rejected', text);
});

test('anything else stays provider_error, and a number in the words is not a status', () => {
  for (const text of [
    'Fal.ai error (422): {"detail":[{"msg":"prompt too long"}]}',
    'Fal.ai error (500): Internal error',
    'Fal.ai error (403): {"detail":"Forbidden"}',
    'OpenRouter provider error: The model is overloaded',
    'Fal.ai video generation failed: {"status":"FAILED","logs":[{"message":"step 401 of 402: done"}]}',
    'Replicate generation failed: NSFW content detected in 1 of 4 outputs',
    'LLM API error (openrouter/model-402) 500: upstream timed out',
  ]) assert.equal(providerErrorCode(text), 'provider_error', text);
});

test('the answer and the job keep the provider and its words word for word; only the code differs', () => {
  const words = 'OpenRouter error (402): {"error":{"message":"Insufficient credits. Add more using https://openrouter.ai/settings/credits"}}';
  const credits = new ProviderError('openrouter', words);
  assert.deepEqual(unexpectedBody(credits), { error: words, code: 'provider_out_of_credits', provider: 'openrouter' });
  assert.deepEqual(errorCodeOf(credits), { code: 'provider_out_of_credits', provider: 'openrouter' });
  assert.deepEqual(failedJobMetadata(errorCodeOf(credits)), { errorCode: 'provider_out_of_credits', errorProvider: 'openrouter' });

  const keyWords = 'Fal.ai error (401): {"detail":"Invalid API key"}';
  assert.deepEqual(unexpectedBody(new ProviderError('fal', keyWords)), { error: keyWords, code: 'provider_key_rejected', provider: 'fal' });
  assert.deepEqual(unexpectedBody(new ProviderError('fal', 'Fal.ai error (500): boom')), { error: 'Fal.ai error (500): boom', code: 'provider_error', provider: 'fal' });

  // An error that carries a code of the list keeps it; anything else is internal_error. Neither has a provider.
  assert.deepEqual(errorCodeOf(new HttpError(404, 'Story not found', 'not_found')), { code: 'not_found' });
  assert.deepEqual(errorCodeOf(new Error('disk full')), { code: 'internal_error' });
  assert.deepEqual(failedJobMetadata({ code: 'internal_error' }), { errorCode: 'internal_error' });
  for (const code of ['provider_error', 'provider_out_of_credits', 'provider_key_rejected']) assert.ok(code in ERROR_CODES, code);
});

test('the failed generations save the code in the row\'s metadata and send it in generation:failed (source)', () => {
  for (const file of ['routes/generation/image.ts', 'routes/generation/video.ts']) {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    const failed = source.slice(source.lastIndexOf('} catch (err) {'));
    assert.match(failed, /const failure = errorCodeOf\(err\);/, file);
    // In `metadata`, merged into what is there: no column of its own.
    assert.match(failed, /metadata: sql`coalesce\(\$\{generationLog\.metadata\}, '\{\}'::jsonb\) \|\| \$\{JSON\.stringify\(failedJobMetadata\(failure\)\)\}::jsonb`/, file);
    assert.match(failed, /type: 'generation:failed',[\s\S]*?error: clientMessage\(err\),\s*\.\.\.failure,/, file);
  }
  const lipsync = fs.readFileSync(path.join(SRC, 'routes/generation/lipsync.ts'), 'utf8');
  assert.match(lipsync, /const code = err instanceof LipsyncJobError \? err\.code : general\.code;/);
  assert.match(lipsync, /\.\.\.\(errorProvider \? \{ provider: errorProvider \} : \{\}\)/);
  // No new column: the schema's generation_log has `error` and `metadata`, and no `error_code`.
  const schema = fs.readFileSync(path.join(SRC, 'db/schema.ts'), 'utf8');
  assert.ok(!/error_code|errorCode/.test(schema));
});

test('several files where one is of the wrong type: the whole upload is refused, with that file\'s name', async () => {
  const kept: string[] = [];
  const upload = multer({
    storage: multer.memoryStorage(),
    fileFilter: onlyTypes((file) => file.mimetype.startsWith('image/'), 'images (PNG, JPEG, …)'),
  });
  const app = express();
  app.post('/upload', receiveFile(upload.array('files', 10), { fileFields: ['files'] }), (req, res) => {
    for (const file of (req.files as Express.Multer.File[]) ?? []) kept.push(file.originalname);
    res.json({ data: { files: kept } });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'one.png');
    form.append('files', new Blob(['hello'], { type: 'text/plain' }), 'anteckningar.txt');
    form.append('files', new Blob([new Uint8Array([4, 5, 6])], { type: 'image/jpeg' }), 'three.jpg');
    const res = await fetch(`${base}/upload`, { method: 'POST', body: form });
    const body = await res.json() as Record<string, unknown>;
    assert.equal(res.status, 415, JSON.stringify(body));
    assert.equal(body.code, 'unsupported_file_type');
    // The file that was refused, by name, three ways: `file`, `files` and (as before) `fileName`.
    assert.equal(body.file, 'anteckningar.txt');
    assert.deepEqual(body.files, ['anteckningar.txt']);
    assert.equal(body.fileName, 'anteckningar.txt');
    assert.equal(body.mimeType, 'text/plain');
    assert.match(String(body.error), /"anteckningar\.txt"/);
    // The whole upload: the handler never ran, so neither of the two good files was taken.
    assert.deepEqual(kept, []);

    // All of the right type: taken, as before.
    const good = new FormData();
    good.append('files', new Blob([new Uint8Array([1])], { type: 'image/png' }), 'a.png');
    good.append('files', new Blob([new Uint8Array([2])], { type: 'image/png' }), 'b.png');
    const ok = await fetch(`${base}/upload`, { method: 'POST', body: good });
    assert.equal(ok.status, 200);
    assert.deepEqual(kept, ['a.png', 'b.png']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
