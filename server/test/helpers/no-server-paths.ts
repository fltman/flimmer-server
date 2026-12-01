/**
 * NO SERVER PATH REACHES A CLIENT (src/lib/client-errors.ts), checked on what a route test
 * already does:
 *
 *   const paths = guardServerPaths();        // BEFORE the test replaces `fetch` itself
 *   paths.watchSocket(ws);                   // a websocket the test listens on
 *   paths.check(text, 'what it is');         // anything else a client would receive
 *   await paths.allowing(() => call(…));     // the one answer that may name a folder (the operator's)
 *   after(() => paths.assertClean());        // or `await paths.assertClean()` in a test
 *
 * WHAT IT COVERS: the body (and the headers) of every answer `fetch` gets from a loopback
 * address, which is the test's own server: JSON, text and event streams, whatever the status.
 * And every message on a watched socket. WHAT IT LOOKS FOR: the absolute path of the uploads
 * folder, of the folder the test's server runs in, and of the tests' temporary root, as
 * written and with links resolved (`/var/…` and `/private/var/…`). `/uploads/…`, the public
 * form, is of course allowed. WHAT IT DOES NOT COVER: answers nobody fetches in the test, and
 * binary bodies (a film, a ZIP, a PDF), which are not read.
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { tempRoot } from './tmp.js';

export interface ServerPathGuard {
  /** Records a leak when `text` contains a server path. */
  check(text: string, where: string): void;
  /** Checks every message that arrives on the socket. */
  watchSocket(ws: { on(event: 'message', listener: (data: unknown) => void): unknown }, where?: string): void;
  /** Runs `fn` with the answers it fetches left unchecked: for an answer that is meant to name a folder. */
  allowing<T>(fn: () => Promise<T>): Promise<T>;
  /** How many answers and messages were looked at. */
  readonly seen: number;
  /** Waits for the bodies still being read, then fails if anything leaked. */
  assertClean(): Promise<void>;
}

function forms(dir: string): string[] {
  const out = [path.resolve(dir)];
  try { const real = fs.realpathSync(dir); if (!out.includes(real)) out.push(real); } catch { /* not there yet */ }
  return out.filter((d) => d.length > 1);
}

/**
 * Wraps `globalThis.fetch` (call it before the test file installs its own fake, so that the
 * fake's pass-through to the real server goes through this) and returns the guard.
 * `extraRoots`: more folders that must not be named (e.g. a folder outside uploads).
 */
export function guardServerPaths(extraRoots: string[] = []): ServerPathGuard {
  // Read at the time of each check: a test file changes its working folder after importing this.
  const roots = () => {
    const uploads = process.env.UPLOADS_DIR?.trim() || (process.env.DATA_DIR?.trim() ? path.join(process.env.DATA_DIR.trim(), 'uploads') : path.resolve('uploads'));
    return [...new Set([uploads, process.cwd(), tempRoot(), ...extraRoots].flatMap(forms))];
  };
  const leaks: string[] = [];
  const pending: Promise<void>[] = [];
  let seen = 0;
  let allowed = 0;

  const check = (text: string, where: string) => {
    seen += 1;
    for (const root of roots()) {
      const at = text.indexOf(root);
      if (at < 0) continue;
      leaks.push(`${where}: …${text.slice(Math.max(0, at - 60), at + root.length + 60).replace(/\s+/g, ' ')}…`);
      return;
    }
  };

  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const unchecked = allowed > 0;
    const res: Response = await inner(input, init);
    try {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const target = new URL(href);
      const type = res.headers.get('content-type') ?? '';
      const own = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
      if (own && !unchecked) {
        const where = `${String(init?.method ?? 'GET').toUpperCase()} ${target.pathname} → ${res.status}`;
        check([...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n'), `${where} (headers)`);
        if (/json|text\/|event-stream|xml/.test(type)) {
          const copy = res.clone();
          pending.push(copy.text().then((body) => check(body, where), () => { /* the test dropped the answer */ }));
        }
      }
    } catch { /* not an address: nothing to check */ }
    return res;
  }) as typeof fetch;

  return {
    check,
    watchSocket(ws, where = 'websocket message') {
      ws.on('message', (data: unknown) => check(String(data), where));
    },
    async allowing(fn) { allowed += 1; try { return await fn(); } finally { allowed -= 1; } },
    get seen() { return seen; },
    async assertClean() {
      await Promise.all(pending.splice(0));
      assert.deepEqual(leaks.splice(0), [], 'a server path reached a client');
    },
  };
}
