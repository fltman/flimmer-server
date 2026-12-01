/**
 * Not part of the suite (its name does not end in `.test.ts`): `test/tmp-guard.test.ts` runs
 * it through `scripts/run-tests.mjs` to see what the runner does with a test file that
 * cleans up, one that leaves a folder behind, and one that fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listDir, removeDir, tempDir, tempRoot } from '../helpers/tmp.js';

test('a test that uses a temporary folder', () => {
  const dir = tempDir('guard-fixture');
  fs.writeFileSync(path.join(dir, 'file'), 'x');
  assert.equal(path.dirname(dir), tempRoot());
  // The runner made this run's folder the temporary directory of the process.
  assert.equal(fs.realpathSync(os.tmpdir()), tempRoot());
  // On purpose, when asked: a folder that nothing removes.
  if (process.env.FLIMMER_TEST_LEAK === '1') fs.mkdtempSync(path.join(os.tmpdir(), 'flimmer-leak-on-purpose-'));
  assert.notEqual(process.env.FLIMMER_TEST_FIXTURE_FAIL, '1', 'failing on purpose');
});

// When asked: Finder's `.DS_Store` in the run's folder and in a test's own folders, as macOS
// writes it by itself; a listing does not show it, a removal is not stopped by it.
test('a .DS_Store that macOS writes does not make a test fail', { skip: process.env.FLIMMER_TEST_DSSTORE !== '1' }, () => {
  fs.writeFileSync(path.join(tempRoot(), '.DS_Store'), 'Bud1');
  const dir = tempDir('guard-dsstore');
  fs.mkdirSync(path.join(dir, 'uploads', 'user'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'uploads', 'user', 'a.png'), 'x');
  for (const where of [dir, path.join(dir, 'uploads'), path.join(dir, 'uploads', 'user')]) fs.writeFileSync(path.join(where, '.DS_Store'), 'Bud1');
  assert.deepEqual(listDir(dir), ['uploads']);
  assert.deepEqual(listDir(dir, { recursive: true }).sort(), ['uploads', 'uploads/user', 'uploads/user/a.png']);
  assert.deepEqual(listDir(path.join(dir, 'uploads'), { withFileTypes: true }).map((e) => e.name), ['user']);
  // A folder removed while a .DS_Store keeps appearing in it is removed all the same.
  const gone = tempDir('guard-dsstore-gone');
  fs.writeFileSync(path.join(gone, '.DS_Store'), 'Bud1');
  removeDir(gone);
  assert.equal(fs.existsSync(gone), false);
});
