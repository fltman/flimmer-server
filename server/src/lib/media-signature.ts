/**
 * SIGNED THUMBNAILS FOR A SHARE LINK. A share link's page
 * (`GET /api/share/:token`) is opened without a session, so its pictures cannot be checked
 * against one. Each `/uploads/…` picture it lists is handed out signed instead:
 *
 *   /uploads/<path>?exp=<unix seconds>&sig=<base64url HMAC-SHA256(key, "<path>\n<exp>")>
 *
 *  - `<path>` is the decoded `/uploads/…` path (lib/own-media.ts `mediaReferencePath`), so the
 *    signature is good for exactly that file and no other;
 *  - it is good for an hour (`SIGNED_MEDIA_SECONDS`); a link revoked meanwhile leaves the
 *    addresses already handed out working until then, at most;
 *  - the key is the server's own secret in `MEDIA_SIGNING_SECRET`, used for nothing else.
 *    Missing with NODE_ENV=production: nothing is signed and no signature is accepted (fails
 *    closed: the share page has no pictures, and the startup log says why). Missing otherwise
 *    (development, tests that set none): a random key for this process, so addresses stop
 *    working when the server restarts;
 *  - the check (`signedMediaValid`, middleware/uploads-access.ts) compares in constant time
 *    (`timingSafeEqual` on two digests of the same length), and an expired, altered or
 *    other-path signature is the same 404 as a file that is not there.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const MEDIA_SIGNING_ENV = 'MEDIA_SIGNING_SECRET';
export const SIGNED_MEDIA_SECONDS = 3600;

let processKey: Buffer | null = null;

/** The signing key, or null when there must be none (production without the variable). */
function signingKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const secret = env[MEDIA_SIGNING_ENV]?.trim();
  if (secret) return Buffer.from(secret, 'utf8');
  if (env.NODE_ENV === 'production') return null;
  processKey ??= randomBytes(32);
  return processKey;
}

/** Whether signed addresses can be handed out and accepted at all. */
export function mediaSigningAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return signingKey(env) !== null;
}

const digest = (key: Buffer, urlPath: string, exp: number) => createHmac('sha256', key).update(`${urlPath}\n${exp}`).digest();

/**
 * The signed address of the decoded `/uploads/…` path `urlPath`, good for an hour from `now`
 * (ms); null when nothing may be signed.
 */
export function signMediaPath(urlPath: string, now = Date.now()): string | null {
  const key = signingKey();
  if (!key) return null;
  const exp = Math.floor(now / 1000) + SIGNED_MEDIA_SECONDS;
  return `${encodeURI(urlPath)}?exp=${exp}&sig=${digest(key, urlPath, exp).toString('base64url')}`;
}

/**
 * Whether `sig` signs exactly `urlPath` (decoded `/uploads/…`) until `exp`, and `exp` has not
 * passed at `now` (ms). Constant time in the signature: both sides are 32-byte digests.
 */
export function signedMediaValid(urlPath: string, exp: unknown, sig: unknown, now = Date.now()): boolean {
  const key = signingKey();
  if (!key || typeof exp !== 'string' || typeof sig !== 'string' || !/^\d{1,12}$/.test(exp)) return false;
  const seconds = Number(exp);
  const expected = digest(key, urlPath, seconds);
  // Only the one spelling of 32 bytes (43 characters): base64url decoding skips what is not
  // in its alphabet and the last character's spare bits, so another spelling of the same bytes
  // is an altered signature too. (This looks at what was sent, not at the secret.)
  if (!/^[A-Za-z0-9_-]{43}$/.test(sig)) return false;
  const given = Buffer.from(sig, 'base64url');
  if (given.toString('base64url') !== sig) return false;
  const same = timingSafeEqual(given, expected);   // both 32 bytes
  const current = seconds * 1000 > now && seconds * 1000 <= now + (SIGNED_MEDIA_SECONDS + 60) * 1000;
  return same && current;
}
