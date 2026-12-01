/**
 * `/uploads` NEEDS A SESSION AND A ROW THE USER REACHES. Mounted in front of the static handler in server mode only
 * (index.ts); local mode has the helper's own guard (local/security.ts), which this does not
 * change.
 *
 * In this order, and the disk is not asked anything before step 5:
 *
 *  1. GET and HEAD only. Anything else is 405 (`Allow: GET, HEAD`), the same for every path.
 *  2. Who it is: `Authorization: Bearer <access token>` (a session, as every API route), or
 *     the cookie `flimmer_media` holding a MEDIA token (lib/media-cookie.ts; never an access
 *     token, and the API never takes a media token). `?token=` is never read here: a token in
 *     an address ends up in caches, logs and agents' answers.
 *  3. The path, decoded and checked as a media reference in a request is (lib/own-media.ts
 *     `mediaReferencePath`): `..`, `.`, empty segments, backslashes, NUL, hidden names, a
 *     malformed escape, anything not under `/uploads/` are refused.
 *  4. Whose the file is (lib/upload-owners.ts `reachesServedUpload`: the rows that name it,
 *     cached 60 s per path; the role asked now) — or, without a session, a signed share
 *     thumbnail for exactly this path (lib/media-signature.ts, `?exp=&sig=`).
 *  5. Only then the link check (realpath inside uploads) and the file, with Range, ETag and
 *     304 as before: a 304 comes only after the check.
 *
 * The answers: no session (and no signature) is 401 `unauthenticated`, the same for every path,
 * whether the file is there or not. A signed-in user who does not reach the file, a refused
 * path, an expired, altered or other-path signature: 404, byte for byte the answer for a file
 * that is not there (`uploadsNotFound`), so neither the answer nor the disk tells whether it
 * exists.
 */
import type { Request, RequestHandler } from 'express';
import { verifyAccessToken, verifyMediaToken, type JwtPayload } from './auth.js';
import { fail } from '../lib/http-errors.js';
import { MEDIA_COOKIE, cookieValue } from '../lib/media-cookie.js';
import { mediaReferencePath } from '../lib/own-media.js';
import { signedMediaValid } from '../lib/media-signature.js';
import { reachesServedUpload } from '../lib/upload-owners.js';
import { uploadsMethodNotAllowed, uploadsNotFound } from '../lib/uploads-static.js';

/** The session of a request to `/uploads`: the Bearer access token, else the media cookie. */
function mediaUser(req: Request): JwtPayload | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    try { return verifyAccessToken(header.slice(7)); } catch { /* the cookie may still hold one */ }
  }
  const cookie = cookieValue(req.headers.cookie, MEDIA_COOKIE);
  if (cookie) {
    try { return verifyMediaToken(cookie); } catch { /* none */ }
  }
  return null;
}

/** The decoded `/uploads/…` path asked for, or null when its text alone is refused. */
function askedPath(req: Request): string | null {
  // The path as it came off the wire, the mount included; never the query.
  const raw = req.originalUrl.split(/[?#]/, 1)[0];
  try { return mediaReferencePath(raw, 'path', new Set()); } catch { return null; }
}

/** The query value `name` when it is given once, as text. */
const single = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

export function uploadsAccess(): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { uploadsMethodNotAllowed(res); return; }
      const user = mediaUser(req);
      const sig = single(req.query.sig);
      const exp = single(req.query.exp);
      const signed = sig !== undefined || exp !== undefined;
      if (!user && !signed) { fail(res, 401, 'unauthenticated', 'Authentication required'); return; }
      const urlPath = askedPath(req);
      if (!urlPath) { uploadsNotFound(res); return; }
      if (signed && signedMediaValid(urlPath, exp, sig)) { next(); return; }
      if (!user || !(await reachesServedUpload(urlPath, user.userId))) { uploadsNotFound(res); return; }
      next();
    })().catch(next);
  };
}

const ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `GET /api/assets/:assetId/file` in server mode: the same credentials as `/uploads` (it only
 * redirects there), and the asset's own row by the visibility rule (`reachesRowOf`). No session: 401. An asset
 * the user does not reach, or none: the route's own 404 for an asset that is not there.
 */
export function assetFileAccess(): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      const user = mediaUser(req);
      if (!user) { fail(res, 401, 'unauthenticated', 'Authentication required'); return; }
      const notThere = () => fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
      const id = String(req.params.assetId ?? '');
      if (!ASSET_ID.test(id)) { notThere(); return; }
      const { db } = await import('../db/index.js');
      const { sql } = await import('drizzle-orm');
      const { reachesRowOf, workspaceRole } = await import('../services/access.js');
      // assets-scope: access (whose the asset is; the route itself reads it with activeAsset)
      const result: any = await db.execute(sql`select workspace_id::text as workspace_id, project_id::text as project_id, created_by_id::text as maker_id from assets where id::text = ${id.toLowerCase()} limit 1`);
      const row = (Array.isArray(result) ? result : result?.rows ?? [])[0];
      if (!row?.workspace_id) { notThere(); return; }
      const role = await workspaceRole(String(row.workspace_id), user.userId);
      if (!(await reachesRowOf({ projectId: row.project_id ?? null, makerId: row.maker_id ?? null }, user.userId, role))) { notThere(); return; }
      next();
    })().catch(next);
  };
}
