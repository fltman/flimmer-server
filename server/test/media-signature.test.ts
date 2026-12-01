/**
 * A share link's signed thumbnails (lib/media-signature.ts): good for exactly one path
 * and one hour, compared in constant time, and with NODE_ENV=production and no
 * MEDIA_SIGNING_SECRET nothing is signed and nothing accepted. No database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.MEDIA_SIGNING_SECRET = 'test-media-signing-secret-'.padEnd(64, 'x');
const { signMediaPath, signedMediaValid, mediaSigningAvailable, SIGNED_MEDIA_SECONDS, MEDIA_SIGNING_ENV } = await import('../src/lib/media-signature.js');

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/lib/media-signature.ts');
const parts = (signed: string) => {
  const [p, q] = signed.split('?');
  const params = new URLSearchParams(q);
  return { path: decodeURI(p), exp: params.get('exp')!, sig: params.get('sig')! };
};

test('a signature is good for its path until its hour is over, and for nothing else', () => {
  const now = Date.UTC(2026, 10, 28, 12);
  const signed = signMediaPath('/uploads/user/a b.png', now)!;
  assert.match(signed, /^\/uploads\/user\/a%20b\.png\?exp=\d+&sig=[A-Za-z0-9_-]{43}$/);
  const { path: p, exp, sig } = parts(signed);
  assert.equal(Number(exp), now / 1000 + SIGNED_MEDIA_SECONDS);
  assert.equal(signedMediaValid(p, exp, sig, now), true);
  assert.equal(signedMediaValid(p, exp, sig, now + (SIGNED_MEDIA_SECONDS - 1) * 1000), true);
  assert.equal(signedMediaValid(p, exp, sig, now + SIGNED_MEDIA_SECONDS * 1000), false, 'expired');
  assert.equal(signedMediaValid('/uploads/user/a.png', exp, sig, now), false, 'another path');
  assert.equal(signedMediaValid(p, String(Number(exp) + 1), sig, now), false, 'another expiry');
  assert.equal(signedMediaValid(p, String(Number(exp) + 7200), sig, now), false);
  for (const altered of [sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A'), (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1), sig + '=', sig.slice(1), '', ' ' + sig]) {
    assert.equal(signedMediaValid(p, exp, altered, now), false, altered);
  }
  for (const bad of [undefined, ['1'], '1e9', '-1', ' 1', '']) assert.equal(signedMediaValid(p, bad, sig, now), false, String(bad));
});

test('production without the variable signs nothing and accepts nothing; elsewhere a key of the process', () => {
  const saved = { secret: process.env[MEDIA_SIGNING_ENV], env: process.env.NODE_ENV };
  try {
    delete process.env[MEDIA_SIGNING_ENV];
    process.env.NODE_ENV = 'production';
    assert.equal(mediaSigningAvailable(), false);
    assert.equal(signMediaPath('/uploads/user/a.png'), null);
    process.env.NODE_ENV = 'development';
    const signed = signMediaPath('/uploads/user/a.png')!;
    const { path: p, exp, sig } = parts(signed);
    assert.equal(signedMediaValid(p, exp, sig), true);
    process.env.NODE_ENV = 'production';
    assert.equal(signedMediaValid(p, exp, sig), false, 'fails closed');
  } finally {
    process.env[MEDIA_SIGNING_ENV] = saved.secret;
    process.env.NODE_ENV = saved.env;
  }
});

test('the source compares the signature in constant time: timingSafeEqual, and never ===, equals or compare on the digests', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const body = /export function signedMediaValid\([\s\S]*?\n}\n/.exec(source)?.[0] ?? '';
  assert.ok(body, 'signedMediaValid is there');
  assert.match(body, /timingSafeEqual\(given, expected\)/);
  for (const forbidden of [/\b(given|expected)\b\s*[!=]==?/, /[!=]==?\s*\b(given|expected)\b/, /\.equals\(/, /\bcompare\(/, /\.toString\([^)]*\)\s*[!=]==?\s*expected/]) {
    assert.doesNotMatch(body, forbidden, String(forbidden));
  }
  assert.match(source, /import \{[^}]*timingSafeEqual[^}]*\} from 'node:crypto'/);
});
