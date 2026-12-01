#!/usr/bin/env node
// Runs the tests (`node --import tsx --test`) and makes sure they leave nothing in the temporary directory.
//
//   node scripts/run-tests.mjs                      every test/*.test.ts (npm test, npm run test:bare)
//   node scripts/run-tests.mjs test/a.test.ts …     these files; options go to `node --test`
//
// One folder per run, `flimmer-test-<pid>-XXXXXX` in the temporary directory, is the
// temporary directory of every test process (`TMPDIR`, and `FLIMMER_TEST_ROOT` for
// test/helpers/tmp.ts), so whatever a test or the code under test puts "in the temporary
// directory" lands in this run's own folder and nowhere else. Two runs at the same time
// cannot see each other's folders, so neither can fail because of the other.
//
// The guard: when the tests have finished, the folder must be empty. Each test removes what
// it made (test/helpers/tmp.ts); anything still there was left behind, is printed, and fails
// the run (exit 1) even if every test passed. The folder is then removed whatever happened,
// also when the run is interrupted (SIGINT, SIGTERM, SIGHUP). A run that is killed outright
// cannot remove its folder: the next run removes every `flimmer-test-<pid>-…` whose process
// no longer exists.
//
// `FLIMMER_TEST_TMP=<dir>` puts the run's folder somewhere else than the temporary directory.
// tsx keeps its cache of compiled files in the temporary directory (`tsx-<uid>`); the run's
// folder gets a link to it, so the cache is shared between runs and is not a leftover.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = fs.realpathSync(process.env.FLIMMER_TEST_TMP?.trim() || os.tmpdir());
const ROOT_NAME = /^flimmer-test-(\d+)-/;
const flimmerEntries = () => fs.readdirSync(base).filter((name) => name.startsWith('flimmer-')).sort();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

// Roots of runs (and of single test files) whose process is gone: killed before they could clean up.
for (const name of fs.readdirSync(base)) {
  const match = ROOT_NAME.exec(name);
  if (!match || alive(Number(match[1]))) continue;
  try { fs.rmSync(path.join(base, name), { recursive: true, force: true }); console.error(`run-tests: removed ${name}, left by a run that was killed`); } catch { /* not ours to remove */ }
}

const before = flimmerEntries();
const root = fs.realpathSync(fs.mkdtempSync(path.join(base, `flimmer-test-${process.pid}-`)));
// tsx's cache: shared with every other run through a link.
const cacheName = `tsx-${os.userInfo().uid}`;
try {
  fs.mkdirSync(path.join(os.tmpdir(), cacheName), { recursive: true });
  fs.symlinkSync(path.join(fs.realpathSync(os.tmpdir()), cacheName), path.join(root, cacheName));
} catch { /* tsx then compiles into the run's folder, which is removed */ }
/** Not a leftover: tsx's own cache, and what macOS writes into a folder by itself (Finder's `.DS_Store`). */
const SYSTEM_NAMES = new Set(['.DS_Store']);
const ours = (name) => name === cacheName || SYSTEM_NAMES.has(name);

const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('-'));
const options = args.filter((a) => a.startsWith('-'));
const tests = files.length ? files : fs.readdirSync(path.join(SERVER, 'test')).filter((f) => f.endsWith('.test.ts')).sort().map((f) => path.join('test', f));

let removed = false;
function removeRoot() {
  if (removed) return;
  removed = true;
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (err) { console.error(`run-tests: could not remove ${root}: ${err.message}`); }
}
process.on('exit', removeRoot);

// `node --import tsx --test`, not the tsx command: the command opens a socket in the temporary
// directory, and a socket's path may be at most 104 characters, which a folder inside the
// temporary directory can exceed. Node passes `--import tsx` on to each test file's process.
// `--import ./test/helpers/refuse-network.mjs`: no test asks a name server or opens a connection
// that leaves this machine; one that tries fails its test file (the file says how).
const child = spawn(process.execPath, ['--import', 'tsx', '--import', './test/helpers/refuse-network.mjs', '--test', ...options, ...tests], {
  cwd: SERVER, stdio: 'inherit', env: { ...process.env, TMPDIR: root, FLIMMER_TEST_ROOT: root },
});
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => { child.kill(signal); setTimeout(() => { child.kill('SIGKILL'); process.exit(code); }, 3000).unref(); child.once('exit', () => process.exit(code)); });
}
child.on('error', (err) => { console.error(`run-tests: cannot start node: ${err.message}`); process.exit(1); });
child.on('exit', (code, signal) => {
  const left = fs.readdirSync(root).filter((name) => !ours(name));
  const after = flimmerEntries().filter((name) => name !== path.basename(root));
  let status = code ?? (signal ? 1 : 0);
  if (left.length) {
    console.error(`\nrun-tests: ${left.length} ${left.length === 1 ? 'entry was' : 'entries were'} left in the run's temporary folder. Each test must remove what it creates (test/helpers/tmp.ts):`);
    for (const name of left) console.error(`  ${name}`);
    console.error('The run fails because of this. The folder is removed now.');
    status = status || 1;
  }
  removeRoot();
  const stillThere = fs.existsSync(root);
  if (stillThere) { console.error(`run-tests: ${root} could not be removed.`); status = status || 1; }
  console.log(`run-tests: temporary folder ${base}: ${before.length} flimmer-* entries before the run, ${after.length} after${left.length ? '' : '; the run left nothing'}`);
  process.exit(status);
});
