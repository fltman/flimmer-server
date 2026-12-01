/**
 * One helper per data folder. Two processes on one PGlite folder corrupt it, so the helper
 * takes `flimmer.lock` (its pid) before it opens the database and refuses to start when a
 * live helper holds it.
 *
 * Stale means: the pid no longer exists, or it exists but the lock has not been touched for
 * ten minutes (a live helper touches it every five seconds; the long limit covers a helper
 * that is busy in a synchronous media job, and catches a pid the system has reused).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const LOCK_FILE = 'flimmer.lock';
const HEARTBEAT_MS = 5_000;
const STALE_HEARTBEAT_MS = 10 * 60_000;

export class LockedError extends Error {
  constructor(public readonly pid: number, public readonly file: string) {
    super(`Another Flimmer helper (pid ${pid}) is already using this data folder (${path.dirname(file)}).`);
    this.name = 'LockedError';
  }
}

interface LockContent { pid: number; token: string; startedAt: string }

function read(file: string): { content: LockContent | null; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(file);
    let content: LockContent | null = null;
    try { content = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* half-written or garbage */ }
    return { content, mtimeMs: stat.mtimeMs };
  } catch { return null; }
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === 'EPERM'; }
}

export function isStale(lock: { content: LockContent | null; mtimeMs: number }, now = Date.now()): boolean {
  const pid = lock.content?.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return now - lock.mtimeMs > 2_000; // unreadable: give a writer two seconds
  if (!pidAlive(pid)) return true;
  return now - lock.mtimeMs > STALE_HEARTBEAT_MS;
}

export interface LockHandle { file: string; release(): void }

export async function acquireLock(dir: string): Promise<LockHandle> {
  const file = path.join(dir, LOCK_FILE);
  const mine: LockContent = { pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString() };
  const holdsIt = () => read(file)?.content?.token === mine.token;

  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(mine), { flag: 'wx', mode: 0o600 });
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      const existing = read(file);
      if (existing && !isStale(existing)) throw new LockedError(existing.content?.pid ?? 0, file);
      if (attempt >= 3) throw new LockedError(existing?.content?.pid ?? 0, file);
      try { fs.unlinkSync(file); } catch { /* someone else removed it */ }
    }
  }
  // Two starters can both replace a stale lock; the file can only name one of them.
  await new Promise((r) => setTimeout(r, 120));
  if (!holdsIt()) throw new LockedError(read(file)?.content?.pid ?? 0, file);

  const beat = setInterval(() => {
    const now = new Date();
    try { fs.utimesSync(file, now, now); } catch { /* released or folder gone */ }
  }, HEARTBEAT_MS);
  beat.unref();

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(beat);
    try { if (holdsIt()) fs.unlinkSync(file); } catch { /* already gone */ }
  };
  process.once('exit', release);
  return { file, release };
}
