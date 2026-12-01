import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEnv, MIN_JWT_SECRET_BYTES } from '../src/lib/env-check.js';

const valid = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  // Made up: 32 bytes as hex. Without it a server warns that stored keys are in plain text
  // (test/secret-store.test.ts).
  SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64),
  // Made up too: the share thumbnails' key, without which a server in production warns.
  MEDIA_SIGNING_SECRET: 'd'.repeat(64),
};

test('a complete environment passes', () => {
  assert.deepEqual(checkEnv(valid), { errors: [], warnings: [] });
});

test('missing required variables are named, whatever NODE_ENV is', () => {
  for (const NODE_ENV of ['development', 'production', undefined]) {
    const { errors } = checkEnv({ NODE_ENV, DATABASE_URL: ' ' });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET/);
  }
});

test('placeholder JWT secrets fail outside development and warn in development', () => {
  const env = { ...valid, JWT_SECRET: 'dev-secret-change-in-production', JWT_REFRESH_SECRET: 'dev-refresh-secret' };
  for (const NODE_ENV of ['production', 'test', undefined]) {
    const r = checkEnv({ ...env, NODE_ENV });
    assert.equal(r.errors.length, 2, String(NODE_ENV));
    assert.equal(r.warnings.length, 0);
  }
  const dev = checkEnv({ ...env, NODE_ENV: 'development' });
  assert.equal(dev.errors.length, 0);
  assert.equal(dev.warnings.length, 2);
});

test('SMTP_HOST without SMTP_FROM is refused; no SMTP_HOST is fine', () => {
  assert.equal(checkEnv({ ...valid, SMTP_HOST: 'smtp.example.com' }).errors.length, 1);
  assert.equal(checkEnv({ ...valid, SMTP_HOST: 'smtp.example.com', SMTP_FROM: 'noreply@example.com' }).errors.length, 0);
  assert.equal(checkEnv({ ...valid, SMTP_HOST: '' }).errors.length, 0);
});

test('the embedded database needs no DATABASE_URL, but still needs the secrets', () => {
  const { DATABASE_URL: _unused, ...withoutUrl } = valid;
  assert.deepEqual(checkEnv({ ...withoutUrl, DB_DRIVER: 'pglite' }), { errors: [], warnings: [] });
  assert.deepEqual(checkEnv({ ...withoutUrl, FLIMMER_MODE: 'local' }), { errors: [], warnings: [] });
  assert.match(checkEnv({ DB_DRIVER: 'pglite' }).errors[0], /JWT_SECRET, JWT_REFRESH_SECRET$/);
  assert.match(checkEnv(withoutUrl).errors[0], /DATABASE_URL$/);
});

// MARK: - Development passwords in production

const production = { ...valid, NODE_ENV: 'production' };
/** Every error and warning, so that no value is ever in them. */
const allText = (r: { errors: string[]; warnings: string[] }) => [...r.errors, ...r.warnings].join('\n');

test('production refuses a DATABASE_URL with the bundled development password, and says which variable without the value', () => {
  const url = 'postgresql://videoproducer:videoproducer_dev@db.internal:5432/flimmer';
  const r = checkEnv({ ...production, DATABASE_URL: url });
  assert.equal(r.errors.length, 1, r.errors.join('\n'));
  assert.match(r.errors[0], /^DATABASE_URL /);
  assert.ok(!allText(r).includes('videoproducer_dev') && !allText(r).includes('db.internal'), 'the value is never repeated');
  // Development and tests keep the bundled database as before.
  for (const NODE_ENV of ['development', 'test', undefined]) assert.deepEqual(checkEnv({ ...valid, NODE_ENV, DATABASE_URL: url }).errors, [], String(NODE_ENV));
});

test('production refuses minioadmin anywhere in the environment, naming each variable and never the value', () => {
  const r = checkEnv({ ...production, S3_ACCESS_KEY: 'minioadmin', S3_SECRET_KEY: 'MinioAdmin123', MINIO_ROOT_USER: 'someone' });
  assert.deepEqual(r.errors.map((e) => e.split(' ')[0]), ['S3_ACCESS_KEY', 'S3_SECRET_KEY']);
  assert.ok(!/minioadmin/i.test(allText(r)), 'the value is never repeated');
  assert.deepEqual(checkEnv({ ...valid, NODE_ENV: 'development', S3_ACCESS_KEY: 'minioadmin' }).errors, []);
});

test('production refuses a JWT secret or the encryption key that contains a known placeholder, in any case', () => {
  for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'SETTINGS_ENCRYPTION_KEY'] as const) {
    for (const placeholder of ['dev-secret-change-in-production', 'x-CHANGEME-' + 'a'.repeat(40), 'change-this-to-a-random-secret-please', 'my-placeholder-value']) {
      const r = checkEnv({ ...production, [key]: placeholder });
      assert.equal(r.errors.length, 1, `${key}=${placeholder}: ${r.errors.join(' | ')}`);
      assert.match(r.errors[0], new RegExp(`^${key} contains a known placeholder`));
      assert.ok(!allText(r).toLowerCase().includes(placeholder.toLowerCase()), 'the value is never repeated');
    }
  }
  // Outside production a placeholder that is not exactly a sample is the operator's own business, as before.
  assert.deepEqual(checkEnv({ ...valid, NODE_ENV: 'test', JWT_SECRET: 'x-changeme-' + 'a'.repeat(40) }).errors, []);
  // Real secrets pass: hex and base64.
  assert.deepEqual(checkEnv({ ...production, JWT_SECRET: '9f'.repeat(32), SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') }), { errors: [], warnings: [] });
});

// MARK: - The share thumbnails' signing key

test('production without MEDIA_SIGNING_SECRET starts with one warning (nothing is signed); a short, placeholder or shared one is refused; never the value', () => {
  const { MEDIA_SIGNING_SECRET: _given, ...productionWithout } = production;
  const without = checkEnv(productionWithout);
  assert.deepEqual(without.errors, []);
  assert.deepEqual(without.warnings.filter((w) => w.includes('MEDIA_SIGNING_SECRET')).length, 1);
  for (const bad of ['zq9', 'x-changeme-' + 'e'.repeat(40), 'a'.repeat(64)]) {
    const r = checkEnv({ ...production, MEDIA_SIGNING_SECRET: bad });
    assert.equal(r.errors.length, 1, bad);
    assert.match(r.errors[0], /^MEDIA_SIGNING_SECRET /);
    assert.ok(!allText(r).includes(bad), 'the value is never said');
  }
  assert.deepEqual(checkEnv({ ...production, MEDIA_SIGNING_SECRET: 'd'.repeat(64) }).errors, []);
  // Outside production it is not looked at (the server makes a key for its own run).
  const { MEDIA_SIGNING_SECRET: _also, ...validWithout } = valid;
  assert.deepEqual(checkEnv(validWithout), { errors: [], warnings: [] });
});

test('local mode (NODE_ENV=production by default) is not checked for them: the helper makes its own secrets and has no DATABASE_URL', () => {
  const { DATABASE_URL: _unused, ...withoutUrl } = valid;
  assert.deepEqual(checkEnv({ ...withoutUrl, NODE_ENV: 'production', FLIMMER_MODE: 'local', S3_ACCESS_KEY: 'minioadmin' }).errors, []);
});

// MARK: - Short and shared secrets in production

test('production refuses a JWT secret shorter than 32 bytes, naming the variable and never the value', () => {
  for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET'] as const) {
    // A trial: JWT_SECRET=x started a server in production.
    for (const short of ['x', 'videoproducer_d', 'q'.repeat(31), 'å'.repeat(15) + 'z']) {
      const r = checkEnv({ ...production, [key]: short });
      assert.equal(r.errors.length, 1, `${key} (${short.length} characters): ${r.errors.join(' | ')}`);
      assert.equal(r.errors[0], `${key} is shorter than ${MIN_JWT_SECRET_BYTES} bytes; with NODE_ENV=production generate a random one (\`openssl rand -hex 32\`)`);
      if (short.length > 3) assert.ok(!allText(r).includes(short), 'the value is never repeated'); // "x" is in "hex"
    }
    // 32 bytes is enough, counted in bytes: 16 two-byte letters are 32.
    assert.deepEqual(checkEnv({ ...production, [key]: 'q'.repeat(32) }).errors, []);
    assert.deepEqual(checkEnv({ ...production, [key]: 'å'.repeat(16) }).errors, []);
    // Surrounding spaces are not counted.
    assert.equal(checkEnv({ ...production, [key]: ` ${'q'.repeat(31)}  ` }).errors.length, 1);
  }
  // Outside production a short secret is the operator's own business, as before.
  for (const NODE_ENV of ['development', 'test', undefined]) assert.deepEqual(checkEnv({ ...valid, NODE_ENV, JWT_SECRET: 'x' }).errors, [], String(NODE_ENV));
  // Local mode makes its own secrets and is not checked.
  const { DATABASE_URL: _unused, ...withoutUrl } = valid;
  assert.deepEqual(checkEnv({ ...withoutUrl, NODE_ENV: 'production', FLIMMER_MODE: 'local', JWT_SECRET: 'x' }).errors, []);
  // A placeholder that is also short is said once, as a placeholder.
  const both = checkEnv({ ...production, JWT_SECRET: 'dev-secret' });
  assert.deepEqual(both.errors.map((e) => e.split(' ').slice(0, 2).join(' ')), ['JWT_SECRET contains']);
});

test('production refuses the same value for JWT_SECRET and JWT_REFRESH_SECRET, without saying it', () => {
  const same = 'd4'.repeat(32);
  const r = checkEnv({ ...production, JWT_SECRET: same, JWT_REFRESH_SECRET: ` ${same}` });
  assert.deepEqual(r.errors, ['JWT_SECRET and JWT_REFRESH_SECRET are the same; with NODE_ENV=production give each its own (`openssl rand -hex 32`, once for each)']);
  assert.ok(!allText(r).includes(same));
  assert.deepEqual(checkEnv({ ...valid, NODE_ENV: 'test', JWT_SECRET: same, JWT_REFRESH_SECRET: same }).errors, [], 'outside production as before');
  // Both short and the same: each is said short, and nothing more.
  assert.deepEqual(checkEnv({ ...production, JWT_SECRET: 'x', JWT_REFRESH_SECRET: 'x' }).errors.map((e) => e.split(' ')[0]), ['JWT_SECRET', 'JWT_REFRESH_SECRET']);
});

test('the encryption key is refused when it is not 32 bytes after decoding, in production too, naming the variable and never the value', () => {
  const shortKeys = [
    'c'.repeat(32), // 16 bytes as hex
    Buffer.alloc(16, 9).toString('base64'), // 16 bytes as base64
    Buffer.alloc(31, 9).toString('base64'), // 31 bytes
    'c'.repeat(63), // one hex character short
  ];
  for (const key of shortKeys) {
    const r = checkEnv({ ...production, SETTINGS_ENCRYPTION_KEY: key });
    assert.equal(r.errors.length, 1, `${key}: ${r.errors.join(' | ')}`);
    assert.match(r.errors[0], /^SETTINGS_ENCRYPTION_KEY must be 32 random bytes/);
    assert.ok(!allText(r).includes(key), 'the value is never repeated');
  }
  assert.deepEqual(checkEnv({ ...production, SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64') }).errors, []);
  assert.deepEqual(checkEnv({ ...production, SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64) }).errors, []);
});

test('the server in production does not start with JWT_SECRET=x, and says which variable', { timeout: 120_000 }, async () => {
  const { spawn } = await import('node:child_process');
  const SERVER = new URL('..', import.meta.url).pathname;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', FLIMMER_NO_DOTENV: '1',
      NODE_ENV: 'production', DB_DRIVER: 'pglite', PORT: '0', HOST: '127.0.0.1', TRUST_PROXY: 'none',
      JWT_SECRET: 'x', JWT_REFRESH_SECRET: 'b'.repeat(64), SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 100_000);
  const status = await new Promise<number | null>((resolve) => child.once('exit', resolve));
  clearTimeout(timer);
  assert.equal(status, 1, out);
  assert.match(out, /configuration error, refusing to start/);
  assert.match(out, /- JWT_SECRET is shorter than 32 bytes/);
  assert.doesNotMatch(out, /running on http/);
});
