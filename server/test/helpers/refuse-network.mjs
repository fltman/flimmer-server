// Loaded into every test process by scripts/run-tests.mjs (`--import`), and into the app
// repository's trial and test servers: no
// such process asks a name server, and none opens a connection that leaves this machine.
//
// A lookup of a NAME that reaches Node's own resolver was not injected by the test
// (`replaceLookupForTests` and the like); a socket to anything but this machine was not
// replaced by the test (`replacePinnedFetchForTests`, a `fetch` fake). Either fails here, is
// printed, and fails the test file (exit code 1) even when the code under test swallows the
// error. An address written as a number, and `localhost` (answered from this machine's hosts
// file), are not questions to a name server; 127.0.0.1, ::1, localhost, a unix socket and the
// machine's own addresses on its networks are this machine. The one exception is the host of
// `DATABASE_URL`, for `npm test` against a PostgreSQL the developer chose (`npm run test:bare`
// has none).
//
// WHAT IS STOPPED (in this process, in its worker threads, and in every Node process it starts
// that inherits its environment or its `execArgv`):
//   - TCP: every `net.Socket` connection (http, https, fetch/undici, ws, pg, tls) to another host;
//   - name lookups: `dns.lookup`, `dns.resolve*`/`reverse`, their promise forms, and the same
//     methods on instances of `dns.Resolver` and `dns.promises.Resolver`;
//   - UDP: `dgram` sockets sending to, or connecting to, another host;
//   - worker threads: `--import` is inherited, and a Worker made with its own `execArgv` gets the
//     guard added; forked and spawned Node children get it through `NODE_OPTIONS`;
//   - child processes whose command line NAMES an outside address (`curl https://…`, `ffmpeg -i
//     http://…`): refused before they start. This reads the arguments only.
//
// WHAT IS NOT STOPPED. This is a guard inside Node, not a firewall:
//   - a child process that is not Node and reaches the network WITHOUT an address on its command
//     line: an address in a file it reads (an ffmpeg concat list or playlist, a curl config), in
//     its environment or its standard input, or built in (git, npm, docker, a shell script);
//   - a Node child started with an environment of its own that drops `NODE_OPTIONS` (`env -i`),
//     or with `--no-experimental-…`-style flags that ignore it;
//   - native add-ons that open sockets themselves (sharp/libvips, canvas, bcrypt do not; a new
//     add-on could), and anything that calls the system's resolver from native code;
//   - `process.binding`/internal handles used directly (`TCP`/`UDP` wraps), which no code here does;
//   - a raw `dgram` socket the code reaches through a saved reference taken BEFORE this file
//     loaded (nothing loads before it: it is the first `--import`).
// Closing those needs the operating system: a sandbox profile around the whole process group
// (`sandbox-exec` with `(deny network*)` and an allowance for localhost), or packet-filter rules.
// Neither is built; see the app repository's development notes.
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import dgram from 'node:dgram';
import childProcess from 'node:child_process';
import workerThreads from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const MARK = Symbol.for('flimmer.networkGuard');
const SELF = fileURLToPath(import.meta.url);

function install() {
  const real = { lookup: dns.lookup, promises: dns.promises.lookup, connect: net.Socket.prototype.connect };
  let database = '';
  try { database = new URL(process.env.DATABASE_URL ?? '').hostname.replace(/^\[|\]$/g, ''); } catch { /* none */ }
  const here = new Set(['localhost', '127.0.0.1', '::1']);
  // This machine's own addresses on its networks are this machine too (test/local-helper.test.ts
  // connects to one to see that the helper does NOT listen there).
  for (const addresses of Object.values(os.networkInterfaces())) for (const a of addresses ?? []) here.add(a.address);
  if (database) here.add(database);
  const local = (host) => host == null || host === '' || here.has(String(host)) || net.isIP(String(host)) !== 0;
  function refuse(host, what = 'asked a name server for') {
    const err = Object.assign(new Error(`a test ${what} "${host}": every lookup and every outside connection in a test is replaced`), { code: 'ETESTNETWORK' });
    console.error(`refuse-network: ${err.message}\n${err.stack}`);
    process.exitCode = 1;
    return err;
  }

  // ---- TCP -------------------------------------------------------------------------------
  net.Socket.prototype.connect = function connect(...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = options !== null && typeof options === 'object'
      ? (options.path ? 'localhost' : options.host ?? 'localhost')
      : typeof args[1] === 'string' ? args[1] : 'localhost';
    if (!here.has(String(host))) throw refuse(host, 'opened a connection to');
    return real.connect.apply(this, args);
  };

  // ---- Name lookups ----------------------------------------------------------------------
  dns.lookup = (host, ...rest) => {
    if (local(host)) return real.lookup(host, ...rest);
    const err = refuse(host);
    const callback = rest.at(-1);
    if (typeof callback !== 'function') throw err;
    process.nextTick(callback, err);
    return {};
  };
  dns.promises.lookup = async (host, ...rest) => {
    if (local(host)) return real.promises(host, ...rest);
    throw refuse(host);
  };
  const RESOLVE = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse'];
  for (const name of RESOLVE) {
    dns[name] = (host) => { throw refuse(host); };
    dns.promises[name] = async (host) => { throw refuse(host); };
    // A resolver of one's own (`new dns.Resolver()`, `new dns.promises.Resolver()`) asks a name
    // server just the same.
    if (typeof dns.Resolver?.prototype?.[name] === 'function') dns.Resolver.prototype[name] = function (host) { throw refuse(host, 'asked a name server (its own Resolver) for'); };
    if (typeof dns.promises.Resolver?.prototype?.[name] === 'function') dns.promises.Resolver.prototype[name] = async function (host) { throw refuse(host, 'asked a name server (its own Resolver) for'); };
  }

  // ---- UDP -------------------------------------------------------------------------------
  // send(msg, [offset, length,] [port], [address], [callback]) and connect(port, [address], [callback]):
  // the address is the one text argument after the first; none means this machine (or the
  // address the socket was connected to, which went through `connect` below).
  const udp = { send: dgram.Socket.prototype.send, connect: dgram.Socket.prototype.connect };
  const udpAddress = (args) => args.find((a) => typeof a === 'string');
  dgram.Socket.prototype.send = function send(msg, ...rest) {
    const address = udpAddress(rest);
    if (address !== undefined && !here.has(address)) throw refuse(address, 'sent a UDP packet to');
    return udp.send.call(this, msg, ...rest);
  };
  dgram.Socket.prototype.connect = function connect(port, ...rest) {
    const address = udpAddress(rest);
    if (address !== undefined && !here.has(address)) throw refuse(address, 'connected a UDP socket to');
    return udp.connect.call(this, port, ...rest);
  };

  // ---- Child processes -------------------------------------------------------------------
  // Node children load this file too (NODE_OPTIONS below). Any other child is judged by its
  // command line: an address of another host in it (curl, ffmpeg with an http input) is refused.
  const ADDRESS = /\b(?:https?|wss?|ftps?|sftp|rtmp[st]?|rtsp|rtp|srt|tcp|udp|tls|gopher|icecast|mmsh?):\/\/(?:[^\s/?#"'\\@]*@)?(\[[^\]\s]+\]|[^\s/:?#"'\\@]+)/gi;
  function outsideAddress(words) {
    for (const word of words) {
      if (typeof word !== 'string') continue;
      for (const match of word.matchAll(ADDRESS)) {
        const host = match[1].replace(/^\[|\]$/g, '');
        if (!here.has(host)) return host;
      }
    }
    return null;
  }
  const guardWords = (words) => { const host = outsideAddress(words); if (host) throw refuse(host, 'started a child process with the outside address'); };
  const argsOf = (args) => (Array.isArray(args[1]) ? [args[0], ...args[1]] : [args[0]]);
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
    const original = childProcess[name];
    childProcess[name] = function (...args) { guardWords(argsOf(args)); return original.apply(this, args); };
    // `promisify(execFile)` and `promisify(exec)` have their own form.
    for (const key of Object.getOwnPropertySymbols(original)) {
      const custom = original[key];
      childProcess[name][key] = typeof custom === 'function' ? function (...args) { guardWords(argsOf(args)); return custom.apply(this, args); } : custom;
    }
  }
  const importFlag = ['--import', SELF];
  const withGuard = (execArgv) => (execArgv.some((a) => String(a).includes('refuse-network.mjs')) ? execArgv : [...importFlag, ...execArgv]);
  const fork = childProcess.fork;
  childProcess.fork = function (file, ...rest) {
    const options = rest.find((a) => a !== null && typeof a === 'object' && !Array.isArray(a));
    if (Array.isArray(options?.execArgv)) options.execArgv = withGuard(options.execArgv);
    return fork.call(this, file, ...rest);
  };
  // Every Node process started from here with this environment loads the guard first.
  if (!String(process.env.NODE_OPTIONS ?? '').includes('refuse-network.mjs')) {
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import "${SELF.replace(/(["\\])/g, '\\$1')}"`.trim();
  }

  // ---- Worker threads --------------------------------------------------------------------
  // A Worker inherits `--import` with the parent's execArgv; one made with an execArgv of its
  // own gets the guard put back in.
  const Worker = workerThreads.Worker;
  workerThreads.Worker = class GuardedWorker extends Worker {
    constructor(file, options) {
      super(file, Array.isArray(options?.execArgv) ? { ...options, execArgv: withGuard(options.execArgv) } : options);
    }
  };

  syncBuiltinESMExports();
}

// Loaded twice in one process (`--import` and NODE_OPTIONS): the first one stands.
if (globalThis[MARK] !== true) {
  install();
  // A test server refuses to start without this mark (src/lib/test-server.ts).
  globalThis[MARK] = true;
}
