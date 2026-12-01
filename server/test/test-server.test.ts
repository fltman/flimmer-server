import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { databaseNameOf, networkGuardLoaded, testServerDatabaseLabel, testServerInfo, testServerRefusal, type TestServerFacts } from '../src/lib/test-server.js';
import { healthBody } from '../src/lib/server-info.js';

const ok: TestServerFacts = { guardLoaded: true, noDotenv: true, ownUploads: true, driver: 'pglite', storedKeys: 0 };

test('a test server is the embedded database or one named flimmer_test…, never anything else', () => {
  assert.equal(testServerRefusal(ok), null);
  assert.equal(testServerRefusal({ ...ok, driver: 'postgres', databaseUrl: 'postgresql://u:p@localhost:5432/flimmer_test' }), null);
  assert.equal(testServerRefusal({ ...ok, driver: 'postgres', databaseUrl: 'postgres://u:p@localhost/flimmer_test_2?sslmode=disable' }), null);
  for (const url of ['postgresql://u:p@localhost:5432/videoproducer', 'postgresql://u:p@localhost/flimmer_live', 'postgresql://u:p@localhost/', 'postgresql://u:p@localhost/my_flimmer_test', 'mysql://u@localhost/flimmer_test', '', undefined]) {
    const refusal = testServerRefusal({ ...ok, driver: 'postgres', databaseUrl: url });
    assert.match(refusal ?? '', /database/, String(url));
    assert.doesNotMatch(refusal ?? '', /u:p@/, 'the connection string is never in the message');
  }
});

test('a test server refuses stored provider keys, a missing guard, a read .env and the server\'s own uploads', () => {
  assert.match(testServerRefusal({ ...ok, storedKeys: 1 }) ?? '', /1 stored provider key/);
  assert.match(testServerRefusal({ ...ok, storedKeys: Number.NaN }) ?? '', /stored provider key/);
  assert.match(testServerRefusal({ ...ok, guardLoaded: false }) ?? '', /network guard/);
  assert.match(testServerRefusal({ ...ok, noDotenv: false }) ?? '', /FLIMMER_NO_DOTENV/);
  assert.match(testServerRefusal({ ...ok, ownUploads: false }) ?? '', /UPLOADS_DIR/);
});

test('the database name is read from the connection string only', () => {
  assert.equal(databaseNameOf('postgresql://u:p@db:5432/flimmer_test?x=1'), 'flimmer_test');
  assert.equal(databaseNameOf('not a url'), '');
  assert.equal(testServerDatabaseLabel({ driver: 'pglite' }), 'pglite:memory');
  assert.equal(testServerDatabaseLabel({ driver: 'pglite' }, '/x'), 'pglite:folder');
  assert.equal(testServerDatabaseLabel({ driver: 'postgres', databaseUrl: 'postgresql://u:p@h/flimmer_test_a' }), 'flimmer_test_a');
});

test('the guard marks the process, and /health says testServer only in a checked test server', () => {
  assert.equal(networkGuardLoaded(), true, 'the suite runs with the guard loaded');
  assert.equal(testServerInfo(), null);
  assert.equal('testServer' in healthBody(), false);
});

test('index.ts checks the test server before any route module is loaded', () => {
  const lines = fs.readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('import '));
  assert.equal(lines[1], "import './config.js';");
  assert.equal(lines[2], "import './lib/test-server-guard.js';");
});
