import { posix } from 'path';
import { isLoopbackHost } from './own-address.js';

/**
 * The `/uploads/...` path a URL points at (relative, or the pathname of an absolute URL), or
 * null if it isn't one or escapes the uploads folder after decoding and normalisation.
 */
export function uploadsPath(url: string): string | null {
  let pathname = url;
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) pathname = new URL(url).pathname;
    pathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0') || pathname.includes('\\')) return null;
  const normalized = posix.normalize(pathname);
  return normalized.startsWith('/uploads/') && normalized.length > '/uploads/'.length ? normalized : null;
}

function originOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * Whether a URL may be stored as a media reference next to an existing asset (asset versions).
 * Nothing is fetched. Allowed:
 *  - this server's uploads: a relative `/uploads/...` path, or an absolute URL on one of
 *    `serverOrigins`, or on loopback at any port (lib/own-address.ts), whose path is inside
 *    `/uploads/`;
 *  - an https URL on the same origin as the asset's own URL (e.g. the CDN a generated asset
 *    lives on).
 * Everything else (other hosts, data:/file:/javascript: URLs, `..` escapes) is refused.
 */
export function isAllowedMediaUrl(url: string, opts: { assetUrl?: string | null; serverOrigins: string[] }): boolean {
  const servers = new Set(opts.serverOrigins.map(originOf).filter((o): o is string => !!o));
  if (url.startsWith('/')) return !url.startsWith('//') && uploadsPath(url) !== null;
  const origin = originOf(url);
  if (!origin) return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.username || parsed.password) return false;
  if (servers.has(origin) || isLoopbackHost(parsed.hostname)) return uploadsPath(url) !== null;
  const assetOrigin = originOf(opts.assetUrl);
  return !!assetOrigin && !servers.has(assetOrigin) && origin === assetOrigin && origin.startsWith('https:');
}
