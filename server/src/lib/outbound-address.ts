/**
 * Addresses the server calls that it did not choose itself:
 *
 *  - a custom model's endpoint (routes/custom-models.ts), which a workspace's owner or admin
 *    CONFIGURED, and the result address such an endpoint answers with;
 *  - the address a provider answers with for a finished result (services/file-download.ts,
 *    lib/save-image.ts). The provider's word is input too.
 *
 * Neither is a media reference from a client (lib/own-media.ts: those are never fetched at
 * all). Without a check, either could point the server at its own machine or network (a
 * metadata service, a database's HTTP port) and hand the answer back through an error text or
 * a "generated" file. So:
 *
 *  - http(s) only, no user:password in the address;
 *  - the host must not be, or resolve to, a loopback, private, link-local (the cloud metadata
 *    address 169.254.169.254 among them), CGNAT, multicast or unspecified address, in IPv4 or
 *    IPv6, written plainly or as an IPv4 address inside an IPv6 one;
 *  - THE ADDRESS THAT WAS CHECKED IS THE ADDRESS THAT IS CALLED: the name is looked up once
 *    (`resolveOutbound`), every answer is checked, and the connection is made to one of those
 *    checked addresses (lib/pinned-fetch.ts) with the name as `Host` and as the TLS server
 *    name. A name server that answers differently a moment later (DNS rebinding) changes
 *    nothing, because nothing asks it again;
 *  - redirects: none for a custom model's endpoint; at most three for a provider's result,
 *    each hop held to all of the above.
 *
 * WHAT THE SWITCH OPENS. `CUSTOM_MODEL_ALLOW_PRIVATE=true` (the operator's, for a server on a
 * trusted network) and local mode (the Flimmer app on one Mac, where the user is the operator
 * and local model servers are the point) allow a CUSTOM MODEL'S ENDPOINT, and the result
 * address that endpoint answers with, to be on the machine or a private network. Nothing else:
 * still http(s) only, no credentials in the address, no redirects, and the name is still
 * looked up once and that address called. It never applies to the download of a provider's
 * result: a provider's CDN is not on a private address, so such an address there is refused in
 * every mode.
 */
import { lookup as dnsLookup } from 'dns/promises';
import { isIP } from 'net';
import { HttpError } from './http-errors.js';
import { STANDALONE } from './runtime.js';

/**
 * True for loopback, private, link-local, CGNAT, multicast, unspecified and reserved
 * addresses; for IPv6 also unique-local, link-local and site-local, and every form that
 * carries an IPv4 address (mapped `::ffff:a.b.c.d`, compatible `::a.b.c.d`, NAT64
 * `64:ff9b::/96`, 6to4 `2002::/16`) when that IPv4 address is one of these. Anything that is
 * not an IP address at all is treated as private.
 */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
      || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (isIP(ip) !== 6) return true;
  const groups = ipv6Groups(ip);
  if (!groups) return true;
  const v4 = (hi: number, lo: number) => isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  const zeros = (n: number) => groups.slice(0, n).every((g) => g === 0);
  if (zeros(8)) return true;                                           // ::
  if (zeros(7) && groups[7] === 1) return true;                        // ::1
  if (zeros(5) && groups[5] === 0xffff) return v4(groups[6], groups[7]);   // ::ffff:a.b.c.d
  if (zeros(6)) return v4(groups[6], groups[7]);                       // ::a.b.c.d
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) return v4(groups[6], groups[7]);
  if (groups[0] === 0x2002) return v4(groups[1], groups[2]);           // 6to4
  const top = groups[0];
  return (top & 0xfe00) === 0xfc00      // fc00::/7 unique-local
    || (top & 0xffc0) === 0xfe80        // fe80::/10 link-local
    || (top & 0xffc0) === 0xfec0        // fec0::/10 site-local (deprecated)
    || (top & 0xff00) === 0xff00;       // ff00::/8 multicast
}

/** The eight 16-bit groups of an IPv6 address (zone id dropped), or null. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().replace(/%.*$/, '');
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(fill, 0)).fill(0), ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** What is being called: a custom model's endpoint (the default), or a provider's result. */
export type OutboundSubject = 'endpoint' | 'result';
export type OutboundRefusal = 'not_http' | 'credentials' | 'private_address' | 'unresolvable' | 'redirect' | 'too_many_redirects' | 'https_to_http';

export class EndpointNotAllowedError extends HttpError {
  readonly code = 'endpoint_not_allowed';
  constructor(readonly reason: OutboundRefusal, readonly subject: OutboundSubject = 'endpoint') {
    super(400, {
      not_http: 'The address must be an http(s) address.',
      credentials: 'The address must not hold a user name or password.',
      private_address: subject === 'result'
        ? 'The result\'s address is on this server\'s own machine or a private network, and nothing is fetched from there.'
        : 'The address is on this server\'s own machine or a private network. The server\'s operator can allow that with CUSTOM_MODEL_ALLOW_PRIVATE=true.',
      unresolvable: 'The address\'s host name could not be looked up.',
      redirect: 'The address answered with a redirect, and redirects are not followed.',
      too_many_redirects: 'The address redirected too many times.',
      https_to_http: 'The address answered over https with a redirect to plain http, and that is not followed.',
    }[reason], 'endpoint_not_allowed');
    this.name = 'EndpointNotAllowedError';
  }
}

/** Is a custom model's endpoint allowed on this machine or a private network? See the top. */
export function privateEndpointsAllowed(): boolean {
  return STANDALONE || /^(1|true|yes)$/i.test(process.env.CUSTOM_MODEL_ALLOW_PRIVATE?.trim() ?? '');
}

export type Lookup = (host: string) => Promise<{ address: string }[]>;
const defaults: { lookup: Lookup } = { lookup: (host) => dnsLookup(host, { all: true }) };
/** For tests: the name lookup, so that none of them asks a real name server. Returns the undo. */
export function replaceLookupForTests(lookup: Lookup): () => void {
  const before = defaults.lookup;
  defaults.lookup = lookup;
  return () => { defaults.lookup = before; };
}

export interface ResolvedOutbound {
  url: URL;
  /** The host as a name or address, without the brackets of an IPv6 literal. */
  host: string;
  /** Every address the name stands for, all of them checked: the only ones to connect to. */
  addresses: string[];
}

/**
 * Looks the address's host up ONCE and checks every answer. The caller connects to
 * `addresses` and to nothing else (lib/pinned-fetch.ts does). `allowPrivate` skips the check
 * on where the address is, not the lookup: also then, what is called is what was resolved here.
 */
export async function resolveOutbound(address: string | URL, opts: { allowPrivate: boolean; subject?: OutboundSubject }): Promise<ResolvedOutbound> {
  const subject = opts.subject ?? 'endpoint';
  let parsed: URL;
  try { parsed = new URL(String(address)); } catch { throw new EndpointNotAllowedError('not_http', subject); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new EndpointNotAllowedError('not_http', subject);
  if (parsed.username || parsed.password) throw new EndpointNotAllowedError('credentials', subject);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    if (!opts.allowPrivate && (host === 'localhost' || host.endsWith('.localhost'))) throw new EndpointNotAllowedError('private_address', subject);
    try { addresses = (await defaults.lookup(host)).map((a) => a.address); } catch { throw new EndpointNotAllowedError('unresolvable', subject); }
  }
  if (addresses.length === 0 || addresses.some((a) => !isIP(a))) throw new EndpointNotAllowedError('unresolvable', subject);
  if (!opts.allowPrivate && addresses.some((a) => isPrivateAddress(a))) throw new EndpointNotAllowedError('private_address', subject);
  return { url: parsed, host, addresses };
}

/**
 * May a custom model's endpoint be registered at this address? `EndpointNotAllowedError`
 * (400) otherwise. This is the check when a model is REGISTERED and nothing is called; a call
 * goes through `pinnedFetch`, which resolves and checks again and connects to what it checked.
 */
export async function checkOutboundAddress(address: string): Promise<URL> {
  if (privateEndpointsAllowed()) {
    // Where it is does not matter then, and a local model server need not be running (or its
    // name known to the name server) at the moment it is registered: only the form is checked.
    let parsed: URL;
    try { parsed = new URL(address); } catch { throw new EndpointNotAllowedError('not_http'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new EndpointNotAllowedError('not_http');
    if (parsed.username || parsed.password) throw new EndpointNotAllowedError('credentials');
    return parsed;
  }
  return (await resolveOutbound(address, { allowPrivate: false })).url;
}
