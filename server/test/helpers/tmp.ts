/**
 * Temporary folders for tests: every test gets its folders here, and they are gone when the
 * test file's process ends, whether its tests passed or failed.
 *
 *   const dir = tempDir('backup');          // <root>/backup-XXXXXX, removed at exit
 *   killAtExit(child);                      // a helper process the test started: killed first
 *
 * The root. `npm test` runs through `scripts/run-tests.mjs`, which makes one folder per run
 * in the temporary directory (`flimmer-test-<pid>-XXXXXX`), points `TMPDIR` and
 * `FLIMMER_TEST_ROOT` at it for every test process, fails the run if anything is left in it
 * at the end, and removes it. A test file run on its own (`npx --no tsx --test test/x.test.ts`)
 * makes its own root of the same name and removes it at exit.
 *
 * Removal happens at process exit (and on SIGINT, SIGTERM and SIGHUP), after the child
 * processes registered with `killAtExit` have been killed: a helper that is still running
 * would write into the folder while it is removed. A process that is killed outright
 * (SIGKILL) cannot clean up; the runner's root catches that case, and the next run removes
 * a root whose process is gone.
 *
 * No test names the temporary directory itself (`os.tmpdir()`): `test/tmp-guard.test.ts`
 * checks that, and that the runner fails a run that leaves something behind.
 *
 * macOS writes `.DS_Store` into a folder Finder has looked at, at any moment, also into a
 * test's own folder while the test reads or removes it. So a test lists a folder with
 * `listDir` (which never shows `.DS_Store`) and removes one with `removeDir` (which tries again
 * when a file appeared while it was emptied, ENOTEMPTY), and the runner does not count a
 * `.DS_Store` as something a test left behind.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

const created: string[] = [];
const children = new Set<ChildProcess>();
let ownRoot: string | null = null;

/** The folder this process makes its temporary folders in. */
export function tempRoot(): string {
  const given = process.env.FLIMMER_TEST_ROOT;
  if (given && fs.existsSync(given)) return given;
  if (!ownRoot) ownRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `flimmer-test-${process.pid}-`)));
  return ownRoot;
}

/** Names macOS writes into folders by itself (Finder), never a test's: not listed, not counted as left behind. */
export const SYSTEM_NAMES: ReadonlySet<string> = new Set(['.DS_Store']);
const isSystem = (entry: string | fs.Dirent) => SYSTEM_NAMES.has(path.basename(typeof entry === 'string' ? entry : entry.name));

/** `fs.readdirSync` without the names macOS writes by itself (`.DS_Store`), at any depth when `recursive`. */
export function listDir(dir: string): string[];
export function listDir(dir: string, options: { recursive: true }): string[];
export function listDir(dir: string, options: { withFileTypes: true; recursive?: boolean }): fs.Dirent[];
export function listDir(dir: string, options?: { withFileTypes?: boolean; recursive?: boolean }): Array<string | fs.Dirent> {
  return (fs.readdirSync(dir, options as never) as Array<string | fs.Dirent>).filter((entry) => !isSystem(entry));
}

/** Removes a folder and what is in it, also when macOS writes a `.DS_Store` into it meanwhile (ENOTEMPTY: tried again). */
export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/** A new, empty folder `<root>/<name>-XXXXXX` (its real path), removed when this process ends. */
export function tempDir(name: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot(), `${name}-`)));
  created.push(dir);
  return dir;
}

/** A child process that must be gone before the folders are removed. Returns the child. */
export function killAtExit<T extends ChildProcess>(child: T): T {
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

let cleaned = false;
function cleanUp(): void {
  if (cleaned) return;
  cleaned = true;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  }
  // A test may have made one of the folders its working directory.
  try { process.chdir(os.homedir()); } catch { /* keep the directory */ }
  for (const dir of [...created].reverse()) {
    try { removeDir(dir); } catch { /* the runner reports what is left */ }
  }
  if (ownRoot) { try { removeDir(ownRoot); } catch { /* as above */ } }
}

process.on('exit', cleanUp);
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
  process.once(signal, () => { cleanUp(); process.exit(code); });
}
