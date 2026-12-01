/**
 * The tests leave nothing in the temporary directory, and a run that does is failed.
 *
 * `npm test` and `npm run test:bare` run through `scripts/run-tests.mjs` (it says how: one
 * folder per run, which must be empty at the end). Here the runner is run on a small fixture:
 * a test that cleans up passes; the same test leaving a folder behind on purpose
 * (`FLIMMER_TEST_LEAK=1`) fails the run although the test itself passed, and names the
 * folder; either way the run's folder is gone afterwards, also when a test fails.
 *
 * `FLIMMER_TEST_LEAK=1 npm test` does the same to the whole suite: the last test here leaves
 * a folder behind, every test passes, and the run fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listDir, tempDir } from './helpers/tmp.js';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join('test', 'fixtures', 'tmp-guard.fixture.ts');

/** Runs the runner on the fixture, with its run folder inside `base`. */
function run(base: string, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [path.join(SERVER, 'scripts', 'run-tests.mjs'), FIXTURE], {
    cwd: SERVER, encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', FLIMMER_TEST_TMP: base, ...env },
  });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}`, left: listDir(base) };
}

test('a run whose tests clean up passes, and its folder is gone', () => {
  const base = tempDir('guard-clean');
  const r = run(base);
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /the run left nothing/);
  assert.deepEqual(r.left, [], 'nothing is left where the run had its folder');
});

test('a run that leaves a folder behind fails, names it, and removes it', () => {
  const base = tempDir('guard-leak');
  const r = run(base, { FLIMMER_TEST_LEAK: '1' });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /ℹ pass 1\b/, 'the test itself passed');
  assert.match(r.output, /1 entry was left in the run's temporary folder/);
  assert.match(r.output, /^ {2}flimmer-leak-on-purpose-\w+$/m, 'the folder is named');
  assert.deepEqual(r.left, [], 'the run folder is removed all the same');
});

test('a .DS_Store that macOS writes into the run\'s folder or a test\'s is not a leftover and fails nothing', () => {
  const base = tempDir('guard-dsstore');
  const r = run(base, { FLIMMER_TEST_DSSTORE: '1' });
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /ℹ pass 2\b/, 'the planting test ran and passed');
  assert.doesNotMatch(r.output, /left in the run's temporary folder/);
  assert.match(r.output, /the run left nothing/);
  assert.deepEqual(r.left, [], 'and the run folder is gone, .DS_Store and all');
});

test('a run with a failing test fails as before, and its folder is gone', () => {
  const base = tempDir('guard-fail');
  const r = run(base, { FLIMMER_TEST_FIXTURE_FAIL: '1' });
  assert.equal(r.status, 1, r.output);
  assert.doesNotMatch(r.output, /left in the run's temporary folder/, 'the failing test still removed its folder');
  assert.deepEqual(r.left, []);
});

test('a folder left by a run that was killed is removed by the next run', () => {
  const base = tempDir('guard-stale');
  // A process id that is not running: one that just ended.
  const gone = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  const stale = path.join(base, `flimmer-test-${gone.stdout.trim()}-abc123`);
  fs.mkdirSync(path.join(stale, 'left-behind'), { recursive: true });
  // Not a run folder, and one whose process is alive (this one): both are left alone.
  const other = path.join(base, 'flimmer-something-else');
  const live = path.join(base, `flimmer-test-${process.pid}-abc123`);
  fs.mkdirSync(other); fs.mkdirSync(live);
  const r = run(base);
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /removed flimmer-test-\d+-abc123, left by a run that was killed/);
  assert.deepEqual(r.left.sort(), [path.basename(other), path.basename(live)].sort());
});

test('no test names the temporary directory itself: folders come from test/helpers/tmp.ts', () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  for (const file of fs.readdirSync(path.join(SERVER, 'test')).filter((f) => f.endsWith('.test.ts') && f !== 'tmp-guard.test.ts')) {
    const code = strip(fs.readFileSync(path.join(SERVER, 'test', file), 'utf8'));
    assert.doesNotMatch(code, /\btmpdir\s*\(|['"`]\/tmp\/|process\.env\.TMPDIR\s*[^?\s]/, `${file} uses the temporary directory directly`);
  }
});

test('the suite itself leaves nothing behind (FLIMMER_TEST_LEAK=1 makes this one leave a folder)', () => {
  if (process.env.FLIMMER_TEST_LEAK === '1') fs.mkdtempSync(path.join(os.tmpdir(), 'flimmer-leak-on-purpose-'));
  assert.ok(true);
});
