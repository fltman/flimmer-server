/**
 * Who may talk to the local helper: only the app that launched it.
 *
 * The helper listens on 127.0.0.1, but every program and every web page on the Mac can reach
 * a loopback port. So each request must
 *
 *   1. name this server in `Host` (`127.0.0.1:<port>` or `localhost:<port>`): a page that
 *      reaches the port through a DNS name of its own (DNS rebinding) is refused,
 *   2. not come from a web page: a request with an `Origin` header, or with `Sec-Fetch-Site`
 *      of any value but `none`, is refused whatever else it carries. Browsers add these and a
 *      page cannot remove them; the app's own client (URLSession, its WebSockets, AVFoundation)
 *      sends neither. This is the same rule as the app's agent API (SparkKit `AgentSecurity`),
 *      and
 *   3. carry the one-time secret the app generated for this launch, in the header
 *      `X-Flimmer-Secret`.
 *
 * Nothing else about a request counts: `X-Sibling`, `X-Flimmer-Agent` and the like grant nothing.
 *
 * One exception to rule 3's "in X-Flimmer-Secret": the secret may come in the `Cookie` header
 * (`flimmer_secret=…`) instead, because AVFoundation's players cannot add custom headers through
 * public API, only cookies. The cookie lives in the app's own (sandboxed) cookie store, never
 * in a browser. It is accepted under exactly these conditions:
 *
 *   a. the method is GET or HEAD and the path is one of the two media routes, `/uploads/<file>`
 *      or `/api/assets/<id>/file`, written plainly: lower case, no `..` or `.` segment, no
 *      empty segment, no backslash, no encoded dot, slash, backslash or percent sign. Anything
 *      else with only the cookie is refused, so the cookie can never reach the API;
 *   b. rule 1 (Host) holds as for every request;
 *   c. rule 2 (no Origin, no cross-site Sec-Fetch-Site) holds as for every request.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { SECRET_COOKIE, SECRET_HEADER } from './protocol.js';

export type GuardResult = { ok: true } | { ok: false; status: number; error: string; code: 'bad_host' | 'web_origin' | 'bad_secret' };

const digest = (s: string) => createHash('sha256').update(s).digest();

export function sameSecret(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

function cookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Things a plain media path never contains: dot segments, empty segments, backslashes, and the
 * encoded forms of `.`, `/`, `\` and `%` (which a later decoding step could turn into the others). */
const PATH_TRICK = /(?:^|\/)\.{1,2}(?:\/|$)|\/\/|\\|%(?:2e|2f|5c|25|00)/i;
const UPLOADS_FILE = /^\/uploads\/[^/]/;
const ASSET_FILE = /^\/api\/assets\/[A-Za-z0-9_-]+\/file$/;

/**
 * True for the two media routes the secret cookie may read. `url` is the request target as it
 * came off the wire (`req.url`); only its path is looked at, the query string never.
 */
export function isMediaPath(url: string): boolean {
  if (!url.startsWith('/')) return false; // an absolute-form target (`GET http://…`) is not a media path
  const path = url.split(/[?#]/, 1)[0];
  if (PATH_TRICK.test(path)) return false;
  return UPLOADS_FILE.test(path) || ASSET_FILE.test(path);
}

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export function makeLocalGuard(secret: string, port: () => number) {
  return function check(req: Pick<IncomingMessage, 'headers' | 'method' | 'url'>): GuardResult {
    const host = String(req.headers.host ?? '').toLowerCase();
    const p = port();
    if (host !== `127.0.0.1:${p}` && host !== `localhost:${p}`) {
      return { ok: false, status: 403, error: 'Unexpected Host header', code: 'bad_host' };
    }
    // A web page: refused before the secret is even looked at, on every route.
    const site = first(req.headers['sec-fetch-site']);
    if (req.headers.origin !== undefined || (site !== undefined && site.trim().toLowerCase() !== 'none')) {
      return { ok: false, status: 403, error: 'Requests from web pages are not allowed', code: 'web_origin' };
    }
    if (sameSecret(first(req.headers[SECRET_HEADER]), secret)) return { ok: true };
    const method = (req.method ?? '').toUpperCase();
    if ((method === 'GET' || method === 'HEAD') && isMediaPath(req.url ?? '')
      && sameSecret(cookie(req.headers.cookie, SECRET_COOKIE), secret)) {
      return { ok: true };
    }
    return { ok: false, status: 401, error: 'Missing or wrong local secret', code: 'bad_secret' };
  };
}
