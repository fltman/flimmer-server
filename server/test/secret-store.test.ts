/**
 * ENCRYPTION AT REST, without a database (lib/secret-box.ts), and the two rules the sources
 * are held to:
 *
 *  - round trip; every value its own nonce; the row and the workspace are bound in, so a
 *    ciphertext moved to another row or another workspace does not open; another key does not
 *    open it; a damaged value does not open; plain text from before is told apart;
 *  - the key's two forms (base64, hex), and a malformed one is a configuration error that
 *    says the form and nothing of the value; without the key the server warns in one line;
 *  - ONE PLACE reads and writes a stored secret: no file but services/secret-store.ts names
 *    the `custom_models` table or a provider key's row.
 *
 * Every key here is MADE UP.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  EncryptionKeyError, KEY_VARIABLE, SEALED_PREFIX, SecretUnreadableError, aadFor, encryptionKey, errorName, isSealed, seal, unseal,
} from '../src/lib/secret-box.js';
import { checkEnv } from '../src/lib/env-check.js';

const KEY = randomBytes(32);
const OTHER = randomBytes(32);
const W1 = '11111111-1111-4111-8111-111111111111';
const W2 = '22222222-2222-4222-8222-222222222222';
const SECRET = 'made-up-fal-key-0123456789:abcdef';

test('round trip: what is sealed for a row opens for that row, and the stored form says its version', () => {
  const aad = aadFor(W1, 'api_key:fal');
  const stored = seal(SECRET, aad, KEY);
  assert.ok(stored.startsWith('enc:v1:') && isSealed(stored));
  assert.match(stored, /^enc:v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]{22}$/, 'nonce (12 bytes), ciphertext, tag (16 bytes), base64url');
  assert.ok(!stored.includes(SECRET) && !stored.includes(Buffer.from(SECRET).toString('base64url')), 'nothing of the key is in the stored form');
  assert.equal(unseal(stored, aad, KEY), SECRET);
  // Unicode and an empty value survive too.
  for (const value of ['', 'nyckel-åäö-🔑', 'x'.repeat(5000)]) assert.equal(unseal(seal(value, aad, KEY), aad, KEY), value);
});

test('every value has its own nonce: the same key sealed twice is two different strings', () => {
  const aad = aadFor(W1, 'api_key:fal');
  const forms = new Set(Array.from({ length: 50 }, () => seal(SECRET, aad, KEY)));
  assert.equal(forms.size, 50);
  assert.equal(new Set([...forms].map((f) => f.split(':')[2])).size, 50, 'fifty nonces');
});

test('a ciphertext moved to another row or another workspace does not open', () => {
  const stored = seal(SECRET, aadFor(W1, 'api_key:fal'), KEY);
  assert.equal(unseal(stored, aadFor(W1, 'api_key:openai'), KEY), null, 'another row of the same workspace');
  assert.equal(unseal(stored, aadFor(W2, 'api_key:fal'), KEY), null, 'the same row of another workspace');
  assert.equal(unseal(stored, aadFor(W1, 'custom_model:33333333-3333-4333-8333-333333333333'), KEY), null, 'a custom model');
  // The workspace id's case is not part of the binding.
  assert.equal(unseal(stored, aadFor(W1.toUpperCase(), 'api_key:fal'), KEY), SECRET);
});

test('another key, a changed value and a malformed value do not open, and say nothing of the value', () => {
  const aad = aadFor(W1, 'api_key:fal');
  const stored = seal(SECRET, aad, KEY);
  assert.equal(unseal(stored, aad, OTHER), null, 'the wrong key');
  const [, , nonce, cipher, tag] = stored.split(':');
  const flipped = Buffer.from(cipher, 'base64url'); flipped[0] ^= 1;
  assert.equal(unseal(`enc:v1:${nonce}:${flipped.toString('base64url')}:${tag}`, aad, KEY), null, 'one bit of the ciphertext');
  assert.equal(unseal(`enc:v1:${nonce}:${cipher}:${Buffer.alloc(16).toString('base64url')}`, aad, KEY), null, 'another tag');
  for (const broken of ['enc:v1:', 'enc:v1:a:b', 'enc:v1:a:b:c:d', `enc:v1:${nonce}:${cipher}`, `enc:v2:${nonce}:${cipher}:${tag}`, `enc:v1:${nonce}:!!:${tag}`, SECRET]) {
    assert.equal(unseal(broken, aad, KEY), null, broken.slice(0, 12));
  }
});

test('plain text from before is told apart from a sealed value', () => {
  for (const plain of ['sk-or-v1-made-up', 'fal_made:up:key', 'r8_madeup', 'enc', 'ENC:V1:x:y:z', ' enc:v1:x:y:z']) assert.equal(isSealed(plain), false, plain);
  assert.equal(SEALED_PREFIX, 'enc:v1:');
});

test('the key: 32 bytes as base64 or as hex; anything else is a configuration error that names the form, never the value', () => {
  assert.equal(encryptionKey({}), null);
  assert.equal(encryptionKey({ [KEY_VARIABLE]: '  ' }), null);
  assert.deepEqual(encryptionKey({ [KEY_VARIABLE]: KEY.toString('base64') }), KEY);
  assert.deepEqual(encryptionKey({ [KEY_VARIABLE]: KEY.toString('base64url') }), KEY);
  assert.deepEqual(encryptionKey({ [KEY_VARIABLE]: ` ${KEY.toString('hex')} ` }), KEY);
  for (const bad of ['short', KEY.toString('hex').slice(2), randomBytes(16).toString('base64'), randomBytes(48).toString('base64'), 'not base64 at all !!']) {
    assert.throws(() => encryptionKey({ [KEY_VARIABLE]: bad }), (err: Error) => {
      assert.ok(err instanceof EncryptionKeyError);
      assert.ok(!err.message.includes(bad), 'the message does not quote the value');
      assert.match(err.message, /openssl rand -base64 32/);
      return true;
    });
  }
});

test('the server starts without the key and says so in ONE warning line; a malformed key refuses the start; a helper is not warned', () => {
  const base = { DATABASE_URL: 'postgresql://x', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64) };
  const without = checkEnv(base);
  assert.deepEqual(without.errors, []);
  const lines = without.warnings.filter((w) => w.includes(KEY_VARIABLE));
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('\n'));
  assert.match(lines[0], /PLAIN TEXT/);
  assert.match(lines[0], /secrets:encrypt/);
  const withKey = checkEnv({ ...base, [KEY_VARIABLE]: KEY.toString('base64') });
  assert.deepEqual([withKey.errors, withKey.warnings.filter((w) => w.includes(KEY_VARIABLE))], [[], []]);
  assert.ok(!JSON.stringify(withKey).includes(KEY.toString('base64')));
  const malformed = checkEnv({ ...base, [KEY_VARIABLE]: 'made-up-but-too-short' });
  assert.equal(malformed.errors.length, 1);
  assert.ok(!malformed.errors[0].includes('made-up-but-too-short'));
  // Local mode stores no key at all: nothing to warn about.
  assert.deepEqual(checkEnv({ JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64), FLIMMER_MODE: 'local' }).warnings, []);
});

test('an unreadable secret names its row and its reason, and nothing else', () => {
  const noKey = new SecretUnreadableError('api_key:fal', 'no_key');
  const wrong = new SecretUnreadableError('custom_model:abc', 'wrong_key');
  assert.deepEqual([noKey.status, noKey.code, noKey.extra], [500, 'secret_unreadable', { row: 'api_key:fal', reason: 'no_key' }]);
  assert.match(noKey.message, /api_key:fal.*no SETTINGS_ENCRYPTION_KEY/);
  assert.match(wrong.message, /custom_model:abc.*another key/);
  assert.equal(errorName(Object.assign(new Error(`insert failed, values: ${SECRET}`), { code: '23505' })), 'Error (23505)', 'what is logged of an error: its kind');
});

// MARK: - One place

const SRC = path.resolve(import.meta.dirname, '..', 'src');
function sources(dir = SRC): { file: string; text: string }[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith('.ts') ? [{ file: path.relative(SRC, full), text: fs.readFileSync(full, 'utf8') }] : [];
  });
}
/** The code of a file without its comments (a comment may say where the keys are). */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((line) => line.replace(/(^|\s)\/\/.*$/, '')).join('\n');

test('ONE place reads and writes a stored secret: nothing but services/secret-store.ts names the custom_models table or a provider key\'s row', () => {
  const STORE = 'services/secret-store.ts';
  const found: string[] = [];
  // The test server's guard COUNTS the rows that hold a key (it refuses to start with any) and
  // reads no value: the one other place that names them, in SQL.
  const COUNTS_ONLY = ['lib/test-server-guard.ts', 'lib/test-server.ts'];
  for (const { file, text } of sources()) {
    if (file === STORE || file === 'db/schema.ts') continue;
    const body = code(text);
    if (/import\s*\{[^}]*\bcustomModels\b[^}]*\}\s*from\s*'[^']*db\/schema\.js'/.test(body) || /\b(S|schema)\.customModels\b/.test(body)) found.push(`${file}: uses the custom_models table`);
    if (COUNTS_ONLY.includes(file)) continue;
    if (/api_key:/.test(body)) found.push(`${file}: names a provider key's row (api_key:…)`);
    if (/custom_models/.test(body)) found.push(`${file}: names custom_models in SQL`);
  }
  const guard = code(fs.readFileSync(path.join(SRC, 'lib/test-server-guard.ts'), 'utf8'));
  assert.ok(!/select\s+(value|api_key)\b/i.test(guard), 'the guard counts, it selects no value');
  assert.deepEqual(found, []);
  // The store itself is where both are, and it is the only importer of the sealing functions besides the routes' `isSealed` check.
  const store = fs.readFileSync(path.join(SRC, STORE), 'utf8');
  assert.match(store, /const API_KEY_PREFIX = 'api_key:';/);
  assert.match(store, /import \{ customModels, workspaceSettings \} from '\.\.\/db\/schema\.js';/);
  for (const { file, text } of sources()) {
    if (file === STORE || file === 'lib/secret-box.ts') continue;
    assert.ok(!/\b(seal|unseal)\(/.test(code(text)), `${file} seals or opens a value itself`);
  }
  // A route never selects whole rows of workspace settings where a key's row could be among them.
  const settings = code(fs.readFileSync(path.join(SRC, 'routes/settings.ts'), 'utf8'));
  assert.ok(!/LIKE/.test(settings), 'routes/settings.ts has no pattern query on the settings table');
  const scheduler = code(fs.readFileSync(path.join(SRC, 'services/snapshot-scheduler.ts'), 'utf8'));
  assert.ok(!/from\(workspaceSettings\);/.test(scheduler), 'the snapshot scheduler reads its own settings only');
});

test('the script prints numbers only and never the error of a failed statement', () => {
  const script = fs.readFileSync(path.resolve(SRC, 'cli/secrets-encrypt.ts'), 'utf8');
  assert.match(script, /runSecretsEncrypt\(\{ apply: args\.includes\('--apply'\) \}\)/);
  assert.ok(!/console\.(log|error)\([^)]*\berr\b(?!\s+instanceof)[^)]*\.message(?! *\))/.test(script.replace(/\/SETTINGS_ENCRYPTION_KEY\/\.test\(err\.message\) \? `: \$\{err\.message\}` : ''/, '')), 'only the kind of an error is printed');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(SRC, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['secrets:encrypt'], 'node dist/cli/secrets-encrypt.js');
});
