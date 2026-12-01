/**
 * `GET /health/ready`: whether the server can do its work, which is whether its database
 * answers (`select 1`). `GET /health` stays what it was: the process is alive and says its name
 * and version, without asking the database (a load balancer or a supervisor that restarts on a
 * failed `/health` must not restart the server because the database is away).
 *
 *   200 {"db":"ok"}
 *   503 {"error":"…","code":"db_unavailable","db":"unavailable"}   no answer, an error, or none within READY_TIMEOUT_MS
 *
 * Nothing of the error is in the answer (it answers anybody, like /health); the server logs the
 * kind of failure once per change.
 */
import type { Request, Response } from 'express';
import { fail } from './http-errors.js';
import { senderOf } from './attempt-limit.js';

export const READY_TIMEOUT_MS = 3000;

/** Runs `select 1`; resolves when the database answered. */
export type ReadyQuery = () => Promise<unknown>;

/** The database's own `select 1` (db/index.ts), on its connection (pg's pool, or PGlite). */
export const databaseSelectOne: ReadyQuery = async () => {
  const { db } = await import('../db/index.js');
  await (db as unknown as { $client: { query(sql: string): Promise<unknown> } }).$client.query('select 1');
};

/** Whether `query` answers within `timeoutMs`. Never throws. */
export async function databaseAnswers(query: ReadyQuery = databaseSelectOne, timeoutMs = READY_TIMEOUT_MS): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      query().then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); timer.unref(); }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let lastReady: boolean | null = null;

/** The route's handler. */
export function healthReady(query: ReadyQuery = databaseSelectOne, timeoutMs = READY_TIMEOUT_MS) {
  return async (_req: Request, res: Response): Promise<void> => {
    const ready = await databaseAnswers(query, timeoutMs);
    if (ready !== lastReady) {
      if (!ready) console.warn('[health] /health/ready: the database does not answer');
      else if (lastReady === false) console.log('[health] /health/ready: the database answers again');
      lastReady = ready;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (ready) res.json({ db: 'ok' });
    else fail(res, 503, 'db_unavailable', 'The database does not answer', { db: 'unavailable' });
  };
}

/**
 * `GET /health/client`: the caller's own address as this server sees it, which is what the
 * limits on sign-in, registration and share link passwords count per sender (`senderOf`,
 * lib/attempt-limit.ts). Behind a reverse proxy that `TRUST_PROXY` names it is the client's
 * address, never the proxy's; it is how docs/SERVER-SETUP.md checks that setting.
 *
 *   200 {"address":"203.0.113.7"}
 *
 * It tells a caller nothing but its own address, and asks the database nothing.
 */
export function healthClient() {
  return (req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ address: senderOf(req) });
  };
}
