/**
 * THE PREBUILT BINARIES OF BCRYPT AND CANVAS ARE CHECKED IN THE IMAGE'S BUILD.
 *
 * package-lock.json checks every npm tarball, not what an install script fetches: bcrypt 5.1.1
 * streams its archive from GitHub into tar (its sum cannot be read in the build, and none is
 * published), canvas 3.2.1 publishes no checksum list. server/Dockerfile.production therefore
 * runs scripts/check-native-sums.sh right after `npm ci`, which compares the installed
 * bcrypt_lib.node and canvas.node with fixed sha256 sums, OUR OWN OBSERVATION of a trial
 * build (linux/arm64, 2026-11-20), and stops the build when one differs, is missing, or the
 * platform has no fixed sums (linux/amd64 is not read).
 *
 * The script is run here on made-up files in a temporary folder: nothing is built or fetched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/tmp.js';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(SERVER, 'scripts', 'check-native-sums.sh');
const DOCKERFILE = fs.readFileSync(path.join(SERVER, 'Dockerfile.production'), 'utf8');
const BCRYPT = 'bcrypt/lib/binding/napi-v3/bcrypt_lib.node';
const CANVAS = 'canvas/build/Release/canvas.node';
/** The trial build's sums, linux/arm64. */
const ARM64 = {
  bcrypt: '423d7690a2f5cd1d1bb7dacdc15526e117211c1afc7b5385ff27ef7729ab53af',
  canvas: 'a9facc278d4334a178ccea2af4333435e0a04237c9983f5da808e578b9f71556',
};

const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

/** A node_modules folder with made-up binaries (or none, where `files` has null). */
function modules(files: { bcrypt?: string | null; canvas?: string | null }): string {
  const dir = tempDir('native-sums');
  for (const [file, body] of [[BCRYPT, files.bcrypt], [CANVAS, files.canvas]] as const) {
    if (body === null || body === undefined) continue;
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), body);
  }
  return dir;
}

function run(script: string, dir: string, arch: string) {
  const r = spawnSync('sh', [script, dir, arch], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test('the Dockerfile checks the binaries right after npm ci, with the architecture dpkg names, before the code is copied', () => {
  const lines = DOCKERFILE.split('\n').filter((l) => !/^\s*#/.test(l));
  const ci = lines.findIndex((l) => /^RUN cd server && npm ci$/.test(l));
  const check = lines.findIndex((l) => l === 'RUN sh server/scripts/check-native-sums.sh server/node_modules "$(dpkg --print-architecture)"');
  const code = lines.findIndex((l) => l === 'COPY server/ server/');
  assert.ok(ci >= 0 && check > ci && code > check, `npm ci ${ci}, the check ${check}, the code ${code}`);
  assert.ok(lines.slice(ci + 1, check).every((l) => l === 'COPY server/scripts/check-native-sums.sh server/scripts/' || !l.trim()), 'nothing else between npm ci and the check');
  // The sums are said to be ours, not the sources'.
  assert.match(DOCKERFILE, /our own observation of a trial build, not\n# published by the sources/);
});

test('the script has the trial build\'s arm64 sums and says they are our own observation', () => {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(text.includes(`bcrypt_sum=${ARM64.bcrypt}`) && text.includes(`canvas_sum=${ARM64.canvas}`));
  assert.match(text, /OUR OWN OBSERVATION, not the sources'/);
  assert.ok(!/amd64\)/.test(text), 'linux/amd64 has no sums yet: it must not pass');
  assert.ok(!/curl|wget|npm install|npx/.test(text), 'the check fetches nothing');
});

test('linux/amd64 and any other platform stop the build with a line that says the sums are not fixed', () => {
  const dir = modules({ bcrypt: 'b', canvas: 'c' });
  for (const arch of ['amd64', 'armhf', 'riscv64', '']) {
    const r = run(SCRIPT, dir, arch);
    assert.equal(r.status, 1, `${arch}: ${r.out}${r.err}`);
    assert.equal(r.err.trim(), `check-native-sums: the sha256 of bcrypt's and canvas's prebuilt binaries is not fixed for linux/${arch}; refusing to build (server/scripts/check-native-sums.sh)`);
    assert.equal(r.out, '', 'nothing is said to be ok');
  }
  assert.equal(run(SCRIPT, dir, 'arm64').status, 1, 'and the made-up files are not the real ones');
});

test('on arm64 a binary that differs or is missing stops the build, naming the file', () => {
  const differs = run(SCRIPT, modules({ bcrypt: 'not bcrypt', canvas: 'not canvas' }), 'arm64');
  assert.equal(differs.status, 1);
  assert.ok(differs.err.includes(`check-native-sums: ${BCRYPT} has sha256 ${sha256('not bcrypt')}, not ${ARM64.bcrypt} (linux/arm64); refusing to build`), differs.err);
  assert.ok(differs.err.includes(`${CANVAS} has sha256 ${sha256('not canvas')}, not ${ARM64.canvas}`), differs.err);
  const missing = run(SCRIPT, modules({ bcrypt: 'not bcrypt', canvas: null }), 'arm64');
  assert.equal(missing.status, 1);
  assert.match(missing.err, new RegExp(`${CANVAS.replace(/[./]/g, '\\$&')} is missing in `));
  assert.equal(run(SCRIPT, modules({}), 'arm64').status, 1);
  const usage = spawnSync('sh', [SCRIPT], { encoding: 'utf8' });
  assert.equal(usage.status, 2, 'without its two arguments it does not pass either');
});

test('the comparison passes when both files are the ones whose sums it has (a copy with made-up sums)', () => {
  // The real binaries are not here, so a copy of the script is given the sums of made-up files:
  // the same comparison, with only the two values changed.
  const bcrypt = 'made-up bcrypt_lib.node';
  const canvas = 'made-up canvas.node';
  const copy = path.join(tempDir('native-sums-script'), 'check-native-sums.sh');
  const text = fs.readFileSync(SCRIPT, 'utf8').replace(ARM64.bcrypt, sha256(bcrypt)).replace(ARM64.canvas, sha256(canvas));
  assert.notEqual(text, fs.readFileSync(SCRIPT, 'utf8'));
  fs.writeFileSync(copy, text);
  const ok = run(copy, modules({ bcrypt, canvas }), 'arm64');
  assert.equal(ok.status, 0, ok.err);
  assert.equal(ok.out, `check-native-sums: ${BCRYPT} ok (linux/arm64)\ncheck-native-sums: ${CANVAS} ok (linux/arm64)\n`);
  // One of them changed: no longer.
  assert.equal(run(copy, modules({ bcrypt, canvas: canvas + ' ' }), 'arm64').status, 1);
});
