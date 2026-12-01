/**
 * EVERY ERROR ANSWER HAS A CODE (lib/http-errors.ts, lib/error-codes.json).
 *
 * Reads the source: an error answer written anywhere else than through the one helper fails
 * here, so a new route cannot answer `{ error }` without a `code`. The compiler holds the
 * rest (`fail` and `HttpError` take an `ErrorCode`, a body passed to `failWith` has one).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

// Before any server module loads config.ts (dotenv never overrides variables already set).
Object.assign(process.env, {
  NODE_ENV: 'test', DB_DRIVER: 'pglite', FLIMMER_NO_DOTENV: '1',
  DATABASE_URL: 'postgres://test:test@127.0.0.1:1/none', JWT_SECRET: 'test-secret-test-secret-test-secret', JWT_REFRESH_SECRET: 'test-refresh-test-refresh-test-refresh',
});

const {
  ERROR_CODES, HttpError, MissingApiKeyError, ProviderError, errorBody, fail, failUnexpected, isErrorCode, sendError, unexpectedBody,
} = await import('../src/lib/http-errors.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { validationAnswer } = await import('../src/lib/strict-body.js');
const { refusal } = await import('../src/services/access.js');

const SRC = path.resolve(import.meta.dirname, '..', 'src');
const HELPER = 'lib/http-errors.ts';

function sources(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) out.push({ file: path.relative(SRC, full), text: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(SRC);
  return out;
}

/** The error answers in `text` that do not go through the helper: `file:line: what`. */
export function answersOutsideTheHelper(file: string, text: string): string[] {
  const found: string[] = [];
  const at = (index: number) => `${file}:${text.slice(0, index).split('\n').length}`;
  // `.status(…)` followed by a body, on one line or several. A literal 2xx or 3xx is no error;
  // anything else (4xx, 5xx, a variable) is.
  for (const m of text.matchAll(/\.status\(\s*([^()]*)\)\s*\.(json|send|end|type)\(/g)) {
    if (/^[23]\d\d$/.test(m[1].trim())) continue;
    found.push(`${at(m.index)}: .status(${m[1].trim()}).${m[2]}(…)`);
  }
  for (const m of text.matchAll(/\.sendStatus\(\s*([^()]*)\)/g)) {
    if (/^[23]\d\d$/.test(m[1].trim())) continue;
    found.push(`${at(m.index)}: .sendStatus(${m[1].trim()})`);
  }
  return found;
}

/** A static file that is not there is answered as plain text, like any file server: no JSON, no code. */
const PLAIN_TEXT = new Set(['lib/uploads-static.ts']);

test('no route answers an error except through the one helper', () => {
  const found = sources()
    .filter(({ file }) => file !== HELPER && !PLAIN_TEXT.has(file))
    .flatMap(({ file, text }) => answersOutsideTheHelper(file, text));
  assert.deepEqual(found, [], `write these with fail(res, status, code, error) from lib/http-errors.ts:\n${found.join('\n')}`);
});

test('the check finds what it is for', () => {
  assert.equal(answersOutsideTheHelper('a.ts', "res.status(404).json({ error: 'Project not found' });").length, 1);
  assert.equal(answersOutsideTheHelper('a.ts', "res\n  .status(500)\n  .json({ error: 'x' });").length, 1);
  assert.equal(answersOutsideTheHelper('a.ts', 'res.status(err.status).json(errorBody(err));').length, 1);
  assert.equal(answersOutsideTheHelper('a.ts', 'res.status(status).send(text);').length, 1);
  assert.equal(answersOutsideTheHelper('a.ts', 'res.sendStatus(403);').length, 1);
  assert.equal(answersOutsideTheHelper('a.ts', "res.status(201).json({ data });\nres.sendStatus(204);\nfail(res, 404, 'not_found', 'x');").length, 0);
});

test('the list: snake_case codes, each with what it means, each used by the source', () => {
  const all = sources().filter(({ file }) => !file.endsWith('.json')).map(({ text }) => text).join('\n');
  for (const [code, meaning] of Object.entries(ERROR_CODES)) {
    assert.match(code, /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/, code);
    assert.ok(meaning.length > 15, `${code} says what it means`);
    assert.ok(all.includes(`'${code}'`), `${code} is in the list but nothing answers it`);
  }
  // The codes that existed before the list did keep their names.
  for (const code of ['missing_key', 'unknown_field', 'media_format_refused', 'film_not_readable', 'media_reference_refused',
    'needs_ffmpeg', 'local_mode', 'not_in_trash', 'story_in_trash', 'scene_in_trash', 'server_admin_required',
    'file_too_large', 'unsupported_file_type', 'upload_refused', 'model_format', 'model_too_large', 'invalid_fal_upload_access',
    'endpoint_not_allowed', 'provider_host_refused', 'fal_upload_refused', 'result_not_stored', 'unknown_lipsync_model', 'missing_encoder',
    'shutting_down', 'bad_host', 'web_origin', 'bad_secret', 'recovery_needed', 'restore_failed', 'reset_failed']) {
    assert.ok(isErrorCode(code), code);
  }
  // `not_available` was the "hidden until tried" refusal; that list is gone (2026-11-17), and nothing answers it.
  assert.ok(!isErrorCode('not_available'));
});

/** A response that remembers what it was answered with. */
function answer() {
  const seen: { status?: number; body?: Record<string, unknown> } = {};
  const res = { headersSent: false, status(code: number) { seen.status = code; return { json(body: Record<string, unknown>) { seen.body = body; } }; } };
  return { res: res as never, seen };
}

test('fail: the text, the code, and what the route adds', () => {
  const { res, seen } = answer();
  fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
  assert.deepEqual(seen, { status: 404, body: { error: 'Project not found', code: 'not_found', what: 'project' } });
});

test('a 500 without a meaning of its own is internal_error, with the failure\'s own words in detail', () => {
  let { res, seen } = answer();
  fail(res, 500, 'internal_error', 'Internal server error');
  assert.deepEqual(seen.body, { error: 'Internal server error', code: 'internal_error' });
  ({ res, seen } = answer());
  failUnexpected(res, new Error('sharp: unsupported image format'));
  assert.deepEqual(seen, { status: 500, body: { error: 'sharp: unsupported image format', code: 'internal_error', detail: 'sharp: unsupported image format' } });
  ({ res, seen } = answer());
  failUnexpected(res, undefined);
  assert.deepEqual(seen.body, { error: 'Internal server error', code: 'internal_error' });
});

test('a provider\'s error keeps the provider\'s words and says which provider', () => {
  const said = 'Fal.ai error (422): {"detail":"The prompt was flagged"}';
  assert.deepEqual(unexpectedBody(new ProviderError('fal', said)), { error: said, code: 'provider_error', provider: 'fal' });
  const { res, seen } = answer();
  sendError(res, new ProviderError('openrouter', 'OpenRouter error (402): Insufficient credits'));
  assert.deepEqual(seen, { status: 500, body: { error: 'OpenRouter error (402): Insufficient credits', code: 'provider_out_of_credits', provider: 'openrouter' } });
  // (The provider says it has no credits left: its own code since 2026-11-17, same words. test/provider-error-codes.test.ts)
});

test('an error that carries one of the list\'s codes keeps it; any other code is not passed on', () => {
  assert.equal(unexpectedBody(Object.assign(new Error('not stored'), { code: 'result_not_stored' })).code, 'result_not_stored');
  assert.equal(unexpectedBody(Object.assign(new Error('gone'), { code: 'ENOENT' })).code, 'internal_error');
});

test('sendError and the last-resort handler: an HttpError as itself, a schema error as validation_failed', () => {
  let { res, seen } = answer();
  sendError(res, new HttpError(404, 'Story not found', 'not_found', { what: 'story' }));
  assert.deepEqual(seen, { status: 404, body: { what: 'story', error: 'Story not found', code: 'not_found' } });
  assert.deepEqual(errorBody(new MissingApiKeyError('fal')), { error: 'Fal.ai API key not configured', code: 'missing_key', provider: 'fal' });

  const schema = z.object({ name: z.string() }).strict();
  const refused = schema.safeParse({ name: 1 });
  assert.ok(!refused.success);
  ({ res, seen } = answer());
  sendError(res, refused.error);
  assert.equal(seen.status, 400);
  assert.equal(seen.body?.code, 'validation_failed');
  assert.equal(seen.body?.error, 'Validation failed');
  assert.ok(Array.isArray(seen.body?.details));
  assert.equal(validationAnswer(refused.error).code, 'validation_failed');
  const unknown = schema.safeParse({ name: 'a', nmae: 'b' });
  assert.ok(!unknown.success);
  assert.equal(validationAnswer(unknown.error).code, 'unknown_field');

  ({ res, seen } = answer());
  errorHandler(new Error('boom'), {} as never, res, () => {});
  assert.deepEqual(seen, { status: 500, body: { error: 'boom', code: 'internal_error', detail: 'boom' } });
  ({ res, seen } = answer());
  errorHandler(refused.error, {} as never, res, () => {});
  assert.equal(seen.body?.code, 'validation_failed');
});

test('a role that may not: read_only for a viewer, owner_required and admin_required for the rest', () => {
  assert.deepEqual(refusal('project', 'viewer', 'write'), { error: 'Read-only access: your project role (viewer) cannot make changes', code: 'read_only', role: 'viewer' });
  assert.equal(refusal('project', 'editor', 'admin').code, 'owner_required');
  assert.equal(refusal('workspace', 'editor', 'admin').code, 'admin_required');
});
