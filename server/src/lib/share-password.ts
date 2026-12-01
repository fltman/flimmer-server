/**
 * A SHARE LINK'S PASSWORD: how it is kept, how it is given, and how guessing is stopped.
 *
 * KEPT as a bcrypt hash (`share_links.password_hash`). A password from before 17 November 2026
 * is still in plain text in `share_links.password`: it is accepted ONCE, and the moment it is
 * given right it is hashed into the new column and the old one emptied (`upgrade` below);
 * `npm run secrets:encrypt -- --apply` does that for every link at once.
 *
 * GIVEN in the request's BODY (`{ "password": … }`, `POST /share/:token/open` and the feedback
 * routes) or in the header `X-Share-Password` (percent-encoded UTF-8, for a GET). NEVER in the
 * query string: an address is written to access logs, browser history and referrers. A
 * `?password=` in an address is not read at all, so an old link that has one opens the
 * password question like any other.
 *
 * GUESSING: at most `MAX_ATTEMPTS` wrong passwords per link from one sender in
 * `WINDOW_MS`, and at most `MAX_ATTEMPTS_PER_LINK` from everybody; after that every attempt,
 * right or wrong, is refused with 429 `too_many_attempts` and `retryAfterSeconds` until the
 * window has passed. In memory: a restart forgets the counts (and bcrypt still costs a guess
 * a tenth of a second).
 */
import bcrypt from 'bcrypt';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

export const SHARE_PASSWORD_HEADER = 'x-share-password';
export const MAX_ATTEMPTS = 5;
export const MAX_ATTEMPTS_PER_LINK = 30;
export const WINDOW_MS = 15 * 60 * 1000;
const BCRYPT_ROUNDS = 10;
const MAX_TRACKED = 20_000;

export function hashSharePassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest();

/** The link's password as stored: the hash, or a plain value from before. */
export interface StoredSharePassword { passwordHash: string | null; password: string | null }

export function hasPassword(link: StoredSharePassword): boolean {
  return !!link.passwordHash || !!link.password;
}

/**
 * Whether `given` is the link's password. `upgrade` is true when it matched a plain value from
 * before: the caller then stores `hashSharePassword(given)` and empties the plain column.
 */
export async function checkSharePassword(link: StoredSharePassword, given: string): Promise<{ ok: boolean; upgrade: boolean }> {
  if (link.passwordHash) return { ok: await bcrypt.compare(given, link.passwordHash), upgrade: false };
  if (link.password) {
    const ok = timingSafeEqual(digest(given), digest(link.password));
    return { ok, upgrade: ok };
  }
  return { ok: true, upgrade: false };
}

/**
 * The password a request carries: the header (percent-encoded UTF-8) or the JSON body's
 * `password`. The query string is never looked at. Undefined when none was given.
 */
export function givenSharePassword(req: Pick<Request, 'headers' | 'body'>): string | undefined {
  const header = req.headers[SHARE_PASSWORD_HEADER];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw === 'string' && raw !== '') {
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  const body = (req.body ?? {}) as { password?: unknown };
  return typeof body.password === 'string' && body.password !== '' ? body.password : undefined;
}

// MARK: - Guessing

interface Count { wrong: number; since: number }
const counts = new Map<string, Count>();

function current(key: string, now: number): Count | undefined {
  const count = counts.get(key);
  if (count && now - count.since >= WINDOW_MS) { counts.delete(key); return undefined; }
  return count;
}

const senderKey = (token: string, sender: string) => `s|${token}|${sender}`;
const linkKey = (token: string) => `l|${token}`;

/** Seconds to wait when this sender (or everybody) has guessed too often at this link; 0 when an attempt may be made. */
export function attemptsBlockedFor(token: string, sender: string, now = Date.now()): number {
  const waits = [
    [current(senderKey(token, sender), now), MAX_ATTEMPTS] as const,
    [current(linkKey(token), now), MAX_ATTEMPTS_PER_LINK] as const,
  ].map(([count, max]) => (count && count.wrong >= max ? Math.ceil((count.since + WINDOW_MS - now) / 1000) : 0));
  return Math.max(...waits);
}

/** A wrong password was given. */
export function recordWrongAttempt(token: string, sender: string, now = Date.now()): void {
  for (const key of [senderKey(token, sender), linkKey(token)]) {
    const count = current(key, now);
    if (count) count.wrong += 1; else counts.set(key, { wrong: 1, since: now });
  }
  // Bounded: the oldest entries go first (a Map keeps insertion order).
  if (counts.size > MAX_TRACKED) {
    for (const key of counts.keys()) { counts.delete(key); if (counts.size <= MAX_TRACKED * 0.9) break; }
  }
}

/** The right password was given: this sender starts from nothing again. */
export function clearAttempts(token: string, sender: string): void {
  counts.delete(senderKey(token, sender));
}

/** The link is gone (revoked, expired): nothing is counted for it any more. */
export function forgetLink(token: string): void {
  counts.delete(linkKey(token));
  for (const key of counts.keys()) if (key.startsWith(`s|${token}|`)) counts.delete(key);
}

/** For tests. */
export function forgetAllAttempts(): void { counts.clear(); }
