/**
 * `fetch` for the addresses the server did not choose itself (lib/outbound-address.ts says
 * which, and the rule): the address that was CHECKED is the address that is CALLED.
 *
 * Plain `fetch` looks the name up itself, after any check, so a name server that answers with
 * a public address for the check and with 127.0.0.1 a moment later gets past (DNS rebinding).
 * Here the name is looked up once (`resolveOutbound`), every answer is checked, and the socket
 * is opened to one of those addresses by number. The name is still what the other end sees
 * and is held to: the `Host` header, the TLS server name (SNI), and the certificate, which
 * must be valid for the NAME.
 *
 * Redirects are never left to the transport: each hop comes back here, is resolved, checked
 * and pinned like the first, and counted (`redirects`: 0 for a custom model's endpoint, 3 for
 * a provider's result). A hop from https down to http is refused. The body of a redirect answer is not read. `Authorization`, `Cookie`
 * and the providers' key headers (`xi-api-key`, `x-api-key`) are not carried to another origin.
 *
 * Uses `node:http`/`node:https` with `createConnection`, which every Node the server runs on
 * has: no new dependency.
 */
import http from 'http';
import https from 'https';
import net from 'net';
import tls from 'tls';
import { Readable } from 'stream';
import { EndpointNotAllowedError, resolveOutbound, type OutboundSubject } from './outbound-address.js';

export interface PinnedInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
  /** May the address be on this machine or a private network? The caller decides, per rule. */
  allowPrivate: boolean;
  /** How many redirects are followed (each checked like the first address). Default 0. */
  redirects?: number;
  /** What is being called, for the refusal's wording. */
  subject?: OutboundSubject;
}

/** One request to one checked address. `addresses` are the only places it may connect to. */
export type PinnedTransport = (
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string | Buffer; signal?: AbortSignal },
  addresses: string[],
) => Promise<Response>;

/** Where the socket for a checked address really goes. The identity outside of tests. */
export type Dial = (address: string, port: number) => { address: string; port: number };

const seams: { transport: PinnedTransport; dial: Dial; ca: string | Buffer | undefined } = {
  transport: connectTransport,
  dial: (address, port) => ({ address, port }),
  ca: undefined,
};

/**
 * For tests, so that none of them opens a connection to a real address. Returns the undo.
 *  - `transport`: answers instead of connecting (what tests of other things use);
 *  - `dial`: the real transport, but the socket for a checked address goes where this says
 *    (a listener on 127.0.0.1 standing in for a public address);
 *  - `ca`: the authority the real transport trusts (a test's own).
 */
export function replacePinnedFetchForTests(parts: Partial<typeof seams>): () => void {
  const before = { ...seams };
  Object.assign(seams, parts);
  return () => { Object.assign(seams, before); };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export async function pinnedFetch(address: string | URL, init: PinnedInit): Promise<Response> {
  const limit = init.redirects ?? 0;
  const subject = init.subject ?? 'endpoint';
  let method = (init.method ?? 'GET').toUpperCase();
  let headers = { ...(init.headers ?? {}) };
  let body = init.body;
  let next: string | URL = address;
  for (let hop = 0; ; hop++) {
    const target = await resolveOutbound(next, { allowPrivate: init.allowPrivate, subject });
    const res = await seams.transport(target.url, { method, headers, body, signal: init.signal }, target.addresses);
    if (!REDIRECTS.has(res.status)) return res;
    // A redirect: its body is never read, and where it points is input like the first address.
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (limit === 0 || !location) throw new EndpointNotAllowedError('redirect', subject);
    if (hop >= limit) throw new EndpointNotAllowedError('too_many_redirects', subject);
    let to: URL;
    try { to = new URL(location, target.url); } catch { throw new EndpointNotAllowedError('not_http', subject); }
    // Down from https to http: what was asked for over a checked, encrypted connection is not
    // then fetched in the clear from wherever a redirect says. (http to https, and http to
    // http, are followed as before.)
    if (target.url.protocol === 'https:' && to.protocol !== 'https:') throw new EndpointNotAllowedError('https_to_http', subject);
    if (to.origin !== target.url.origin) {
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(authorization|cookie|proxy-authorization|xi-api-key|x-api-key)$/i.test(name)));
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET'; body = undefined;
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^content-(type|length)$/i.test(name)));
    }
    next = to;
  }
}

/** How long one address gets to accept the connection before the next one is tried. */
const CONNECT_TIMEOUT_MS = 15_000;
const NOT_REACHED = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ETIMEDOUT', 'EHOSTDOWN']);

/**
 * The real transport. A name can stand for several addresses (IPv6 and IPv4, say); all of them
 * were checked, so when one does not accept the connection the next is tried. Once a
 * connection is made there is no second try.
 */
async function connectTransport(url: URL, init: Parameters<PinnedTransport>[1], addresses: string[]): Promise<Response> {
  let last: unknown = new Error('No address to connect to');
  for (const address of addresses) {
    try {
      return await requestTo(url, init, address);
    } catch (err) {
      last = err;
      const e = err as { code?: string; reached?: boolean };
      if (e.reached || !NOT_REACHED.has(e.code ?? '')) throw err;
    }
  }
  throw last;
}

function requestTo(url: URL, init: Parameters<PinnedTransport>[1], address: string): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const name = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port) || (secure ? 443 : 80);
    const to = seams.dial(address, port);
    let reached = false;
    const fail = (err: unknown) => { reject(Object.assign(err instanceof Error ? err : new Error(String(err)), { reached })); };

    const open = (): net.Socket => {
      const socket = secure
        ? tls.connect({
          host: to.address, port: to.port, ca: seams.ca, ALPNProtocols: ['http/1.1'],
          // SNI is the name (an IP address is never sent as one), and the certificate must be
          // valid for the name in the address, whatever number the socket was opened to.
          servername: net.isIP(name) ? undefined : name,
          checkServerIdentity: (_host, cert) => tls.checkServerIdentity(name, cert),
        })
        : net.connect({ host: to.address, port: to.port });
      const timer = setTimeout(() => {
        socket.destroy(Object.assign(new Error(`No connection within ${CONNECT_TIMEOUT_MS / 1000} s`), { code: 'ETIMEDOUT' }));
      }, CONNECT_TIMEOUT_MS);
      const settled = () => clearTimeout(timer);
      socket.once(secure ? 'secureConnect' : 'connect', () => { reached = true; settled(); });
      socket.once('error', settled);
      socket.once('close', settled);
      return socket;
    };

    const headers: Record<string, string> = { ...init.headers };
    for (const key of Object.keys(headers)) if (key.toLowerCase() === 'host') delete headers[key];
    headers.Host = url.host;   // the name (and the port when it is not the scheme's own)
    if (init.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(init.body));

    // No agent (so no kept-alive socket is ever reused for another name), and the socket is
    // the one opened above: nothing in here looks a name up.
    const req = (secure ? https : http).request({
      protocol: url.protocol, host: name, port, path: `${url.pathname}${url.search}`,
      method: init.method, headers, setHost: false, signal: init.signal,
      createConnection: open as any,
    });
    req.once('error', fail);
    req.once('response', (msg) => {
      try {
        const status = msg.statusCode ?? 0;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(msg.headers)) {
          if (Array.isArray(value)) for (const v of value) responseHeaders.append(key, v);
          else if (value !== undefined) responseHeaders.set(key, value);
        }
        const empty = init.method === 'HEAD' || status === 204 || status === 205 || status === 304;
        if (empty) msg.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(msg) as any), { status, statusText: msg.statusMessage, headers: responseHeaders }));
      } catch (err) {
        msg.destroy();
        fail(err);
      }
    });
    req.end(init.body);
  });
}
