import { test } from 'node:test';
import assert from 'node:assert/strict';

// Before config.ts loads: no real database, and no provider key to spend.
Object.assign(process.env, {
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/none',
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '',
});
const { autoAnalyzeEnabled, autoAnalyzeAsset } = await import('../src/services/vision-analyze.js');
const { sessionServerInfo, autoAnalyzeBy } = await import('../src/lib/auto-analyze.js');
const { readFileSync, readdirSync } = await import('node:fs');
const { join } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const repo = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

test('automatic image analysis is off unless AUTO_ANALYZE_UPLOADS=true', () => {
  assert.equal(autoAnalyzeEnabled({}), false);
  for (const v of ['', 'false', '0', '1', 'yes', 'no']) assert.equal(autoAnalyzeEnabled({ AUTO_ANALYZE_UPLOADS: v }), false, v);
  for (const v of ['true', 'TRUE', ' True ']) assert.equal(autoAnalyzeEnabled({ AUTO_ANALYZE_UPLOADS: v }), true, v);
});

test('a new image is only sent for analysis when the operator opted in', async () => {
  const calls: string[] = [];
  const analyze = async (assetId: string) => { calls.push(assetId); };
  assert.equal(autoAnalyzeAsset('a1', '/uploads/x.png', 'w1', { env: {}, analyze }), false);
  assert.equal(autoAnalyzeAsset('a2', '/uploads/x.png', 'w1', { env: { AUTO_ANALYZE_UPLOADS: 'false' }, analyze }), false);
  assert.deepEqual(calls, []);
  assert.equal(autoAnalyzeAsset('a3', '/uploads/x.png', 'w1', { env: { AUTO_ANALYZE_UPLOADS: 'true' }, analyze }), true);
  assert.deepEqual(calls, ['a3']);
  // Default environment of this test process: off.
  assert.equal(autoAnalyzeAsset('a4', '/uploads/x.png', 'w1', { analyze }), false);
});

test('it is off by default: an unset or empty setting, the shipped .env.example and compose files, and what a client is told', () => {
  // The operator's explicit choice (2026-11-19): nothing ships with it on.
  assert.equal(autoAnalyzeEnabled({}), false);
  assert.equal(autoAnalyzeEnabled({ AUTO_ANALYZE_UPLOADS: '' }), false);
  const example = readFileSync(join(repo, '.env.example'), 'utf8');
  const lines = example.split('\n').filter((l) => /^\s*AUTO_ANALYZE_UPLOADS\s*=/.test(l));
  assert.deepEqual(lines, ['AUTO_ANALYZE_UPLOADS='], 'the example sets it once, to nothing');
  assert.equal(autoAnalyzeEnabled({ AUTO_ANALYZE_UPLOADS: lines[0].split('=')[1] }), false);
  for (const name of readdirSync(repo).filter((n) => /^(docker-)?compose.*\.ya?ml$/.test(n))) {
    assert.doesNotMatch(readFileSync(join(repo, name), 'utf8'), /AUTO_ANALYZE_UPLOADS\s*[:=]\s*["']?true/i, name);
  }
  // Off: the client is told so, and is not told of any service.
  const off = sessionServerInfo({});
  assert.equal(off.autoAnalyze, false);
  assert.equal('autoAnalyzeBy' in off, false);
  // On: the service, the model and the price (null: unknown) come with it.
  const on = sessionServerInfo({ AUTO_ANALYZE_UPLOADS: 'true' });
  assert.equal(on.autoAnalyze, true);
  assert.deepEqual(on.autoAnalyzeBy, autoAnalyzeBy({}));
  assert.equal(on.autoAnalyzeBy?.service, 'OpenRouter');
  assert.equal(on.autoAnalyzeBy?.price, null, 'priced per token at OpenRouter: unknown per picture');
  // Whose key: the server's when it has one, else none (a workspace may choose its own).
  assert.equal(on.autoAnalyzeBy?.key, 'none', 'this test process has no OpenRouter key');
  assert.equal(sessionServerInfo({ AUTO_ANALYZE_UPLOADS: 'true', OPENROUTER_API_KEY: 'not-a-key' }).autoAnalyzeBy?.key, 'server');
  assert.equal(on.autoAnalyzeBy?.ownKeyByChoice, true);
});
