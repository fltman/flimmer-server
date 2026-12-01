/**
 * THE MEDIA COOKIE. `/uploads` needs a session
 * (middleware/uploads-access.ts), and the app's players (AVFoundation, AsyncImage) cannot add
 * a header, only send the cookies of the shared cookie store. So the app asks
 * `POST /api/auth/media-cookie` for a cookie and puts it there, as local mode already does with
 * the helper's secret.
 *
 *   flimmer_media=<media token>; Path=/uploads; Max-Age=…; Expires=…; HttpOnly; SameSite=Strict[; Secure]
 *
 *  - the value is a MEDIA TOKEN (middleware/auth.ts `generateMediaToken`): it reads `/uploads`
 *    and nothing else, and every other route refuses it;
 *  - `Path=/uploads`: the cookie goes with media requests only, never to the API;
 *  - `HttpOnly`, `SameSite=Strict`: no page script reads it, no other site's page sends it;
 *  - `Secure` when the request itself came over https (`req.secure`): TLS on the server's own
 *    socket, or `X-Forwarded-Proto: https` from the reverse proxy that `TRUST_PROXY` names
 *    (lib/trust-proxy.ts; Express believes the header only from that proxy, never from anybody
 *    else). Over plain http (localhost, a LAN address such as http://192.168.1.20:3001) there is
 *    no `Secure`, because a Secure cookie is never sent over http and the app's players would get
 *    no media at all; that is no weaker than the session itself, whose Bearer token goes over the
 *    same http. A sender who fakes `X-Forwarded-Proto` can only make its own cookie Secure;
 *  - it expires with the access token it was made from.
 */

/** The cookie's name, and the one path it is for. */
export const MEDIA_COOKIE = 'flimmer_media';
export const MEDIA_COOKIE_PATH = '/uploads';

/** The value of cookie `name` in a `Cookie` header (the first one), or undefined. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** The attributes of the cookie for a request that came over https (`secure`, `req.secure`) or not. */
export function mediaCookieAttributes(secure: boolean) {
  return { path: MEDIA_COOKIE_PATH, httpOnly: true, sameSite: 'Strict' as const, secure };
}

/** The `Set-Cookie` value for `token`, which expires at `expiresAt`. */
export function mediaCookieHeader(token: string, expiresAt: Date, secure: boolean, now = Date.now()): string {
  const attributes = mediaCookieAttributes(secure);
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - now) / 1000));
  return [
    `${MEDIA_COOKIE}=${token}`, `Path=${attributes.path}`, `Max-Age=${maxAge}`, `Expires=${expiresAt.toUTCString()}`,
    'HttpOnly', 'SameSite=Strict', ...(attributes.secure ? ['Secure'] : []),
  ].join('; ');
}
