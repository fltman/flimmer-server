/**
 * HOW MANY TIMES THE ACCOUNT ROUTES MAY BE TRIED: `POST /api/auth/register`, `/login` and
 * `/refresh`, per sender (the request's address, `req.ip`) and per e-mail address.
 *
 * Every limit is a count in a fixed window that starts at the first attempt it counts. When a
 * HARD count has reached its `max`, every attempt that it covers is refused with 429
 * `too_many_attempts`, `retryAfterSeconds` in the body and the same number of seconds in the
 * `Retry-After` header, until its window has passed: also an attempt that would have been right.
 * A SOFT count (`delay`) never refuses: past its `max` each attempt it covers is answered later,
 * `stepMs` more for every attempt over it, up to `maxMs` (`delayFor`).
 *
 * NOBODY CAN LOCK SOMEONE ELSE OUT. The hard limits on an address count it together
 * with the sender (`address|sender`): another sender's wrong attempts never use up yours. Over
 * every sender an address has only a soft limit, a delay that grows. The answer is the same for
 * an address that has an account and one that has none, in status, text and about the time it
 * takes (routes/auth.ts compares a password against a stand-in hash when there is no account),
 * so the limits never tell which addresses are registered.
 *
 *   register   every attempt: 20 an hour from one sender; 10 an hour for one address from one
 *              sender; over every sender, past 100 an hour for one address, a growing delay
 *   login      wrong ones: 20 in 15 minutes for one address from one sender, 50 from one
 *              sender for every address; over every sender, past 200 in 15 minutes for one
 *              address, a growing delay. A right password starts that address and sender from
 *              nothing again (not the others)
 *   refresh    every attempt: 120 in 15 minutes from one sender, 30 for one account (only a
 *              token that is valid names an account: a forged one cannot use up someone
 *              else's count); invalid tokens: 20 in 15 minutes from one sender
 *   invites    as register: every attempt to look at or use an invite link (POST
 *              /api/invites/preview, /accept), 20 an hour from one sender, and an accept 10 an
 *              hour for one account (only that account's own session counts there). Nothing
 *              is counted per token, so nobody can use up another person's link. A
 *              registration with `inviteToken` is a registration and counts as one (register's
 *              limits, per address and sender)
 *
 * THE SENDER is `req.ip`, which is the address of the connection unless the server is told to
 * trust a reverse proxy in front of it (`TRUST_PROXY`, lib/trust-proxy.ts). Without that, behind
 * a proxy every client has the proxy's address, and the limits per sender count all of them
 * together.
 *
 * In memory: a restart forgets the counts, and two server processes count apart. That is
 * accepted (docs/api-reference.md, "Attempts are limited"). Bounded: at most `MAX_TRACKED`
 * counts, the oldest go first.
 *
 * A TEST SERVER (`FLIMMER_TEST_SERVER=1`, lib/test-server.ts: the network guard loaded, no
 * `.env`, a test database) allows a hundred times as many: the app's E2E scripts register and
 * sign in throwaway accounts from 127.0.0.1 many times an hour. The limits themselves are
 * tested in the server's own suite (test/registration-db.test.ts).
 */
import type { Request, Response } from 'express';
import { fail } from './http-errors.js';
import { TEST_SERVER } from './test-server.js';

export interface Bucket {
  name: string;
  max: number;
  windowMs: number;
  /** A soft limit: past `max`, a delay of `stepMs` per attempt over it, at most `maxMs`; never a refusal. */
  delay?: { stepMs: number; maxMs: number };
}

const MINUTE = 60 * 1000;
const GROWING_DELAY = { stepMs: 100, maxMs: 10_000 };
export const BUCKETS = {
  registerSender: { name: 'register-sender', max: 20, windowMs: 60 * MINUTE },
  registerPair: { name: 'register-pair', max: 10, windowMs: 60 * MINUTE },
  registerAddress: { name: 'register-address', max: 100, windowMs: 60 * MINUTE, delay: GROWING_DELAY },
  loginPair: { name: 'login-pair', max: 20, windowMs: 15 * MINUTE },
  loginAddress: { name: 'login-address', max: 200, windowMs: 15 * MINUTE, delay: GROWING_DELAY },
  loginSender: { name: 'login-sender', max: 50, windowMs: 15 * MINUTE },
  refreshSender: { name: 'refresh-sender', max: 120, windowMs: 15 * MINUTE },
  refreshAccount: { name: 'refresh-account', max: 30, windowMs: 15 * MINUTE },
  refreshInvalid: { name: 'refresh-invalid', max: 20, windowMs: 15 * MINUTE },
  inviteSender: { name: 'invite-sender', max: 20, windowMs: 60 * MINUTE },
  inviteAccount: { name: 'invite-account', max: 10, windowMs: 60 * MINUTE },
} as const satisfies Record<string, Bucket>;

/** A bucket and whose count in it: a sender, an address, or both. */
export type Counted = readonly [Bucket, string];

const MAX_TRACKED = 50_000;
/** How many times a bucket's `max` a test server allows (see above). */
export const TEST_SERVER_SCALE = 100;
const maxOf = (bucket: Bucket, testServer = TEST_SERVER) => bucket.max * (testServer ? TEST_SERVER_SCALE : 1);
interface Count { n: number; since: number }
const counts = new Map<string, Count>();
const keyOf = ([bucket, who]: Counted) => `${bucket.name}|${who}`;

function current(entry: Counted, now: number): Count | undefined {
  const key = keyOf(entry);
  const count = counts.get(key);
  if (count && now - count.since >= entry[0].windowMs) { counts.delete(key); return undefined; }
  return count;
}

/** Seconds to wait before any of these may be tried again; 0 when an attempt may be made. Soft counts never refuse. */
export function waitFor(entries: readonly Counted[], now = Date.now(), testServer = TEST_SERVER): number {
  let wait = 0;
  for (const entry of entries) {
    if (entry[0].delay) continue;
    const count = current(entry, now);
    if (count && count.n >= maxOf(entry[0], testServer)) wait = Math.max(wait, Math.ceil((count.since + entry[0].windowMs - now) / 1000));
  }
  return wait;
}

/** Milliseconds this attempt is held back by the soft counts among these; 0 below their `max`. */
export function delayFor(entries: readonly Counted[], now = Date.now(), testServer = TEST_SERVER): number {
  let delay = 0;
  for (const entry of entries) {
    const soft = entry[0].delay;
    if (!soft) continue;
    const count = current(entry, now);
    const over = count ? count.n - maxOf(entry[0], testServer) + 1 : 0;
    if (over > 0) delay = Math.max(delay, Math.min(soft.maxMs, over * soft.stepMs));
  }
  return delay;
}

/** Waits the soft counts' delay (`delayFor`). */
export async function holdBack(entries: readonly Counted[]): Promise<void> {
  const ms = delayFor(entries);
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

/** One attempt more for each of these. */
export function countAttempt(entries: readonly Counted[], now = Date.now()): void {
  for (const entry of entries) {
    const count = current(entry, now);
    if (count) count.n += 1; else counts.set(keyOf(entry), { n: 1, since: now });
  }
  if (counts.size > MAX_TRACKED) {
    for (const key of counts.keys()) { counts.delete(key); if (counts.size <= MAX_TRACKED * 0.9) break; }
  }
}

/** These start from nothing again. */
export function forgetAttempts(entries: readonly Counted[]): void {
  for (const entry of entries) counts.delete(keyOf(entry));
}

/** For tests. */
export function forgetAllAttempts(): void { counts.clear(); }

/** The sender of a request as the limits see it: `req.ip` (lib/trust-proxy.ts), an IPv4 address without its `::ffff:`. */
export function senderOf(req: Request): string {
  const address = req.ip || req.socket.remoteAddress || 'unknown';
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}

/** 429 `too_many_attempts` with `retryAfterSeconds` and the `Retry-After` header. */
export function refuseTooMany(res: Response, waitSeconds: number, error: string): void {
  res.setHeader('Retry-After', String(waitSeconds));
  fail(res, 429, 'too_many_attempts', error, { retryAfterSeconds: waitSeconds });
}
