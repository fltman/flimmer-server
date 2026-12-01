/**
 * `requirement` IN THE ERROR CODES: an error that comes from something not installed names it by its id in the
 * app's register (lib/requirements.ts, lib/requirements.json). The codes keep their names.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  NODE_ENV: 'test', DB_DRIVER: 'pglite', FLIMMER_NO_DOTENV: '1',
  DATABASE_URL: 'postgres://test:test@127.0.0.1:1/none', JWT_SECRET: 'test-secret-test-secret-test-secret', JWT_REFRESH_SECRET: 'test-refresh-test-refresh-test-refresh',
});

const { ERROR_CODES, HttpError, ModelMissingError, ModelUnavailableError, errorBody, errorCodeOf, fail, sendError, unexpectedBody } = await import('../src/lib/http-errors.js');
const { NeedsFfmpegError } = await import('../src/services/ffmpeg-exec.js');
const { MissingEncoderError } = await import('../src/lib/ffmpeg-caps.js');
const { REQUIREMENT_IDS, localModelRequirement, requirementOf } = await import('../src/lib/requirements.js');
const { renderFailure } = await import('../src/lib/client-errors.js');

function answer() {
  const seen: { status?: number; body?: Record<string, unknown> } = {};
  const res = { headersSent: false, status(code: number) { seen.status = code; return { json(body: Record<string, unknown>) { seen.body = body; } }; } };
  return { res: res as never, seen };
}

test('the ids: each code in byCode is one of the list\'s, and each id is a plain register id', () => {
  for (const [code, id] of Object.entries(REQUIREMENT_IDS.byCode)) {
    assert.ok(code in ERROR_CODES, `${code} is not in error-codes.json`);
    assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/, id);
  }
  for (const id of Object.values(REQUIREMENT_IDS.localModels)) assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/, id);
  assert.deepEqual(REQUIREMENT_IDS.byCode, { needs_ffmpeg: 'ffmpeg', ffmpeg_missing: 'ffmpeg', missing_encoder: 'ffmpeg', comfyui_not_connected: 'comfyui', model_unavailable: 'ollama' });
  assert.equal(localModelRequirement('qwen3:8b'), 'ollama-qwen3-8b');
  assert.equal(localModelRequirement('not-a-model'), undefined);
  assert.equal(requirementOf('not_found'), undefined);
  assert.equal(requirementOf('toString'), undefined, 'no inherited names');
});

test('needs_ffmpeg, missing_encoder and comfyui_not_connected keep their codes and name what is missing', () => {
  let { res, seen } = answer();
  sendError(res as never, new NeedsFfmpegError('Rendering'));
  assert.equal(seen.status, 501);
  assert.equal(seen.body?.code, 'needs_ffmpeg');
  assert.equal(seen.body?.requirement, 'ffmpeg');
  assert.deepEqual(errorBody(new NeedsFfmpegError()).requirement, 'ffmpeg');

  ({ res, seen } = answer());
  sendError(res as never, new MissingEncoderError('H.264', ['libx264', 'h264_videotoolbox']));
  assert.deepEqual({ status: seen.status, code: seen.body?.code, requirement: seen.body?.requirement }, { status: 501, code: 'missing_encoder', requirement: 'ffmpeg' });

  ({ res, seen } = answer());
  fail(res, 400, 'comfyui_not_connected', 'ComfyUI is not connected');
  assert.deepEqual(seen, { status: 400, body: { error: 'ComfyUI is not connected', code: 'comfyui_not_connected', requirement: 'comfyui' } });

  // A code that names nothing missing has no field.
  ({ res, seen } = answer());
  fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
  assert.equal('requirement' in (seen.body ?? {}), false);
  // A job's failure carries it too (errorCodeOf: generation:failed, a failed job's metadata).
  assert.deepEqual(errorCodeOf(new NeedsFfmpegError()), { code: 'needs_ffmpeg', requirement: 'ffmpeg' });
  assert.deepEqual(errorCodeOf(new Error('boom')), { code: 'internal_error' });
});

test('model_missing is 422 with the model\'s entry; model_unavailable is 503 with ollama', () => {
  let { res, seen } = answer();
  sendError(res as never, new ModelMissingError('qwen3:8b', 'Ollama', 'ollama-qwen3-8b'));
  assert.equal(seen.status, 422);
  assert.deepEqual({ code: seen.body?.code, model: seen.body?.model, requirement: seen.body?.requirement }, { code: 'model_missing', model: 'qwen3:8b', requirement: 'ollama-qwen3-8b' });
  // A model with no entry: nothing to install, so no requirement.
  ({ res, seen } = answer());
  sendError(res as never, new ModelMissingError('not-a-model', 'Ollama'));
  assert.equal(seen.body?.code, 'model_missing');
  assert.equal('requirement' in (seen.body ?? {}), false);

  ({ res, seen } = answer());
  sendError(res as never, new ModelUnavailableError('Ollama', 'ECONNREFUSED'));
  assert.deepEqual({ status: seen.status, code: seen.body?.code, requirement: seen.body?.requirement }, { status: 503, code: 'model_unavailable', requirement: 'ollama' });
  // Caught and answered as an unexpected error (a stream, a job), the same fields.
  assert.equal(unexpectedBody(new ModelMissingError('qwen3:8b', 'Ollama', 'ollama-qwen3-8b')).requirement, 'ollama-qwen3-8b');
  assert.equal(unexpectedBody(new ModelUnavailableError('Ollama', 'x')).requirement, 'ollama');
  assert.equal(unexpectedBody(new HttpError(400, 'x', 'unknown_model', { model: 'qwen3:8b', requirement: 'ollama-qwen3-8b' })).requirement, 'ollama-qwen3-8b');
});

test('a render without ffmpeg says needs_ffmpeg, with ffmpeg_missing as its alias during the change', () => {
  const failure = renderFailure(Object.assign(new Error('needs ffmpeg'), { code: 'needs_ffmpeg' }));
  assert.equal(failure.code, 'needs_ffmpeg');
  assert.equal(failure.alias, 'ffmpeg_missing');
  assert.equal(failure.requirement, 'ffmpeg');
  assert.ok('ffmpeg_missing' in ERROR_CODES, 'the alias is in the list');
  // Other failures have neither.
  const other = renderFailure(Object.assign(new Error('write'), { code: 'ENOSPC' }));
  assert.deepEqual(Object.keys(other).sort(), ['code', 'error']);
});
