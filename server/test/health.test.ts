import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { healthBody, readServerVersion, SERVER_NAME, SERVER_VERSION } from '../src/lib/server-info.js';
import { removeDir, tempDir } from './helpers/tmp.js';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('/health names the server, its mode and the package.json version', () => {
  const now = new Date('2026-11-15T12:00:00Z');
  assert.deepEqual(healthBody(now), {
    status: 'ok', name: 'flimmer-server', version: pkg.version, mode: 'server', timestamp: '2026-11-15T12:00:00.000Z',
  });
  assert.equal(SERVER_NAME, 'flimmer-server');
  assert.equal(SERVER_VERSION, pkg.version);
});

test('the server version is at least 1.0.0 (clients require it)', () => {
  const [major] = SERVER_VERSION.split('.').map(Number);
  assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+/);
  assert.ok(major >= 1, SERVER_VERSION);
});

test('an unreadable package.json reports 0.0.0 instead of crashing', () => {
  const dir = tempDir('health');
  try {
    assert.equal(readServerVersion(path.join(dir, 'missing.json')), '0.0.0');
    fs.writeFileSync(path.join(dir, 'p.json'), '{"version":"2.3.4"}');
    assert.equal(readServerVersion(path.join(dir, 'p.json')), '2.3.4');
  } finally {
    removeDir(dir);
  }
});
