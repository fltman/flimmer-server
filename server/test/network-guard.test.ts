/**
 * The network guard itself (test/helpers/refuse-network.mjs), on what it stops beyond TCP and
 * `dns.lookup`. Each case runs in a CHILD process with the guard loaded, because a refusal
 * marks the process as failed (exit code 1): that is the behaviour under test. Nothing here
 * leaves the machine: every attempt is refused before a packet or a process exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { removeDir, tempDir } from './helpers/tmp.js';

const GUARD = fileURLToPath(new URL('./helpers/refuse-network.mjs', import.meta.url));

/**
 * Runs `code` (an ES module) from a file in a child with the guard as its only flag and no
 * NODE_OPTIONS of ours. From a file, not `-e`: the code names outside addresses, and this
 * process is guarded too, so they may not stand on a command line.
 */
function guarded(code: string) {
  const dir = tempDir('network-guard');
  try {
    const file = path.join(dir, 'case.mjs');
    fs.writeFileSync(file, code);
    const env: NodeJS.ProcessEnv = { ...process.env, GUARD_CASE_DIR: dir }; delete env.NODE_OPTIONS;
    const run = spawnSync(process.execPath, ['--import', GUARD, file], { env, encoding: 'utf8', timeout: 20_000 });
    return { status: run.status, out: run.stdout, err: run.stderr };
  } finally {
    removeDir(dir);
  }
}

test('UDP: a packet or a connection to another host is refused, this machine is not', () => {
  const sent = guarded(`import dgram from 'node:dgram'; const s = dgram.createSocket('udp4');
    try { s.send('x', 53, '192.0.2.1'); console.log('SENT'); } catch (e) { console.log(e.code); }
    try { s.connect(53, 'resolver.invalid'); console.log('CONNECTED'); } catch (e) { console.log(e.code); }
    s.send('x', 9, '127.0.0.1', () => { console.log('local ok'); s.close(); });`);
  assert.equal(sent.out.trim(), 'ETESTNETWORK\nETESTNETWORK\nlocal ok', sent.err);
  assert.equal(sent.status, 1);
  assert.match(sent.err, /refuse-network: a test sent a UDP packet to "192\.0\.2\.1"/);
  assert.match(sent.err, /connected a UDP socket to "resolver\.invalid"/);
});

test('a resolver of one\'s own is refused like the shared one', () => {
  const run = guarded(`import dns from 'node:dns';
    const a = new dns.Resolver(); try { a.resolve4('example.invalid', () => console.log('ASKED')); } catch (e) { console.log(e.code); }
    const b = new dns.promises.Resolver(); await b.resolveTxt('example.invalid').then(() => console.log('ASKED'), (e) => console.log(e.code));
    try { a.reverse('192.0.2.1', () => console.log('ASKED')); } catch (e) { console.log(e.code); }`);
  assert.equal(run.out.trim(), 'ETESTNETWORK\nETESTNETWORK\nETESTNETWORK', run.err);
  assert.equal(run.status, 1);
});

test('worker threads carry the guard, also one made with an execArgv of its own', () => {
  const run = guarded(`import { Worker } from 'node:worker_threads'; import fs from 'node:fs'; import path from 'node:path';
    const file = path.join(process.env.GUARD_CASE_DIR, 'worker.mjs');
    fs.writeFileSync(file, "import { parentPort } from 'node:worker_threads'; parentPort.postMessage(globalThis[Symbol.for('flimmer.networkGuard')] === true)");
    for (const options of [undefined, { execArgv: [] }, { execArgv: ['--no-warnings'] }]) {
      await new Promise((done) => new Worker(file, options).on('message', (m) => { console.log(m); done(); }));
    }`);
  assert.equal(run.out.trim(), 'true\ntrue\ntrue', run.err);
  assert.equal(run.status, 0);
});

test('Node children carry the guard: fork, fork with its own execArgv, and a spawned node', () => {
  const run = guarded(`import { fork, spawnSync } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path';
    const file = path.join(process.env.GUARD_CASE_DIR, 'child.cjs');
    fs.writeFileSync(file, "console.log(globalThis[Symbol.for('flimmer.networkGuard')] === true)");
    for (const options of [{}, { execArgv: [] }]) await new Promise((done) => fork(file, [], options).on('exit', done));
    process.stdout.write(spawnSync(process.execPath, [file], { encoding: 'utf8' }).stdout);`);
  assert.equal(run.out.trim(), 'true\ntrue\ntrue', run.err);
  assert.equal(run.status, 0);
});

test('a child process whose command line names an outside address never starts', () => {
  const run = guarded(`import { spawn, spawnSync, execFile, execFileSync, exec, execSync } from 'node:child_process'; import { promisify } from 'node:util';
    const tries = [
      () => spawn('curl', ['-s', 'https://example.invalid/x']),
      () => spawnSync('ffmpeg', ['-i', 'http://203.0.113.9/a.mp4', 'out.mp4']),
      () => execFile('curl', ['http://169.254.169.254/latest/meta-data'], () => {}),
      () => execFileSync('ffprobe', ['rtmp://user:pw@media.invalid/live']),
      () => exec('curl -s https://example.invalid/x', () => {}),
      () => execSync('curl -s "https://[2001:db8::1]/x"'),
      () => promisify(execFile)('curl', ['https://example.invalid/x']),
    ];
    for (const attempt of tries) { try { await attempt(); console.log('STARTED'); } catch (e) { console.log(e.code); } }
    // This machine, and a command line without an address, start as before.
    console.log(spawnSync(process.execPath, ['-e', 'console.log("http://localhost:3998/health http://127.0.0.1/x".length)'], { encoding: 'utf8' }).stdout.trim());
    console.log(execFileSync(process.execPath, ['-p', '1 + 1'], { encoding: 'utf8' }).trim());`);
  assert.equal(run.out.trim(), [...Array(7).fill('ETESTNETWORK'), '47', '2'].join('\n'), run.err);
  assert.equal(run.status, 1);
  assert.match(run.err, /started a child process with the outside address "169\.254\.169\.254"/);
  assert.match(run.err, /outside address "media\.invalid"/);
});

test('the guard says in its own text what it does not stop', () => {
  const text = fs.readFileSync(GUARD, 'utf8');
  for (const said of ['WHAT IS NOT STOPPED', 'native add-ons', 'a child process that is not Node', 'sandbox-exec']) assert.ok(text.includes(said), said);
});
