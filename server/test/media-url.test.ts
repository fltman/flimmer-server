import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedMediaUrl, uploadsPath } from '../src/lib/media-url.js';

const servers = ['http://localhost:3001', 'https://vp.example.com'];
const ok = (url: string, assetUrl?: string) => isAllowedMediaUrl(url, { assetUrl, serverOrigins: servers });

test('uploads paths of this server are allowed', () => {
  assert.ok(ok('/uploads/user/a.png'));
  assert.ok(ok('http://localhost:3001/uploads/generated/b.png'));
  assert.ok(ok('https://vp.example.com/uploads/x/y.webp'));
});

test('escapes, other paths and other schemes are refused', () => {
  for (const bad of ['/uploads/../.env', '/uploads/%2e%2e/package.json', '/uploads/', '/etc/passwd', '//evil.com/uploads/a.png',
    'http://localhost:3001/health', 'http://localhost:3001/uploads/../src/index.ts', 'file:///etc/passwd',
    'data:image/png;base64,AAAA', 'javascript:alert(1)', 'https://evil.example/uploads/a.png', 'http://169.254.169.254/latest', 'x']) {
    assert.equal(ok(bad), false, bad);
  }
});

test("https URLs on the asset's own (external) host are allowed", () => {
  const asset = 'https://v3b.fal.media/files/abc/img.png';
  assert.ok(ok('https://v3b.fal.media/files/def/img2.png', asset));
  assert.equal(ok('https://other.fal.media/files/def/img2.png', asset), false);
  assert.equal(ok('http://v3b.fal.media/files/x.png', 'http://v3b.fal.media/files/a.png'), false); // https only
  // An asset on this server doesn't widen the rule to non-uploads paths.
  assert.equal(ok('http://localhost:3001/api/x', 'http://localhost:3001/uploads/a.png'), false);
});

test('uploadsPath normalises', () => {
  assert.equal(uploadsPath('/uploads/a/../b.png'), '/uploads/b.png');
  assert.equal(uploadsPath('/uploads/../b.png'), null);
});
