/**
 * WHICH REVERSE PROXY THE SERVER BELIEVES about the client's address (`TRUST_PROXY`).
 *
 * Behind a reverse proxy (Caddy, nginx) every connection comes from the proxy. Unless the server
 * is told to trust it, `req.ip` is the proxy's address for every client, and the limits on
 * sign-in, registration, token refresh and share link passwords (lib/attempt-limit.ts,
 * lib/share-password.ts) then count all clients as one sender. With `TRUST_PROXY` naming the
 * proxy, `req.ip` is the address the proxy puts in `X-Forwarded-For` (the last one in it that
 * is not itself trusted), as Express's `trust proxy` setting does.
 *
 *   `none` (or `false`)     trust nobody: the server is reached directly, `req.ip` is the
 *                           connection's address
 *   unset, empty            the same, but not chosen: with NODE_ENV=production and HOST on the
 *                           loopback (127.0.0.1, ::1, localhost) the server refuses to start,
 *                           "behind a proxy? set TRUST_PROXY=loopback; no proxy? set
 *                           TRUST_PROXY=none" (lib/env-check.ts)
 *   `loopback`              a proxy on the same machine (127.0.0.1/8, ::1): the usual case,
 *                           with HOST=127.0.0.1
 *   addresses and ranges    `10.0.0.5`, `172.18.0.0/16`, `loopback, fd00::/8`; also Express's
 *                           names `linklocal` and `uniquelocal`
 *   a number                that many proxies in front, whoever they are (only when nothing
 *                           can reach the server but through them)
 *
 * `true` (trust every sender) is refused: anybody who reaches the server directly could then
 * choose their own address with an `X-Forwarded-For` header and never be limited.
 */
import net from 'node:net';
import type { Express } from 'express';

export type TrustProxy = false | number | string[];

const NAMES = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isAddressOrRange(token: string): boolean {
  if (NAMES.has(token)) return true;
  const [address, prefix, extra] = token.split('/');
  if (extra !== undefined) return false;
  const family = net.isIP(address);
  if (!family) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/** The words the server refuses to start with when the choice is left unmade (lib/env-check.ts). */
export const TRUST_PROXY_UNCHOSEN = 'behind a proxy? set TRUST_PROXY=loopback; no proxy? set TRUST_PROXY=none';

/**
 * The setting, or an error that names the variable and what it takes (never anything but the
 * bad entry's form). `chosen`: TRUST_PROXY is set to something (`none` too); false when unset.
 */
export function trustProxySetting(env: Record<string, string | undefined> = process.env): { value: TrustProxy; chosen: boolean; error?: string } {
  const raw = (env.TRUST_PROXY ?? '').trim();
  if (!raw) return { value: false, chosen: false };
  if (raw.toLowerCase() === 'false' || raw.toLowerCase() === 'none') return { value: false, chosen: true };
  if (raw.toLowerCase() === 'true') {
    return { value: false, chosen: true, error: 'TRUST_PROXY=true would believe every sender\'s X-Forwarded-For header, so anybody who reaches the server directly could choose their own address; name the proxy instead: TRUST_PROXY=loopback (a proxy on this machine), its address or range, or the number of proxies in front' };
  }
  if (/^\d+$/.test(raw)) return { value: Number(raw), chosen: true };
  const tokens = raw.split(',').map((t) => t.trim()).filter(Boolean);
  const bad = tokens.filter((t) => !isAddressOrRange(t));
  if (bad.length || !tokens.length) {
    return { value: false, chosen: true, error: `TRUST_PROXY must be none, loopback, linklocal, uniquelocal, IP addresses or ranges (10.0.0.0/8), comma-separated, or a number of proxies; ${bad.length} entr${bad.length === 1 ? 'y is' : 'ies are'} none of these` };
  }
  return { value: tokens, chosen: true };
}

/** Sets Express's `trust proxy` from `TRUST_PROXY`. Nothing when it is unset. */
export function applyTrustProxy(app: Express, env: Record<string, string | undefined> = process.env): TrustProxy {
  const { value } = trustProxySetting(env);
  if (value !== false) app.set('trust proxy', value);
  return value;
}
