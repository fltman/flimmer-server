/**
 * How `/uploads` is served (index.ts). In server mode a session and a row the user reaches come
 * first (middleware/uploads-access.ts); in local mode the helper's guard. So the files
 * are private: `Cache-Control: private, no-cache` (no shared proxy keeps one; a client may keep
 * it and asks again with its ETag), and no `Access-Control-Allow-Origin` or
 * `Cross-Origin-Resource-Policy: cross-origin` (the web client is gone, and no web page is to
 * read them).
 *
 * `dotfiles: 'ignore'` hides every path with a dot segment, folders included: the purge's log
 * (`uploads/.purge-log/`, file paths and asset ids) is never served. Without it, `send` only
 * hides a dot *file* as the last segment and serves the inside of a dot folder.
 *
 * Every file is served with `X-Content-Type-Options: nosniff`: the content type comes from
 * the stored name's extension (which the upload routes choose, never the client), and a
 * browser must not second-guess it and run an uploaded file as a page or a script. The 3D
 * formats get their registered types; `send` knows only some of them.
 *
 * SYMBOLIC LINKS (`servedFromUploads`, in front of the static handler): `send` follows them,
 * so a link inside uploads would serve whatever it points at, to anyone, without a login. The
 * rule is the one a media reference is held to (lib/paths.ts, `uploadsFileForPath`): the path
 * is resolved to where it REALLY is, through every link in it (the file, a folder on the way,
 * a link to a link), and that place must be inside the uploads folder and not in a dot folder
 * of it. A link that stays inside uploads is therefore served (it shows nothing `/uploads`
 * does not already show); one that leaves, or that reaches into `.purge-log`, is 404, the
 * same answer as a file that is not there. The server never makes a link in uploads itself;
 * this is for one that got there some other way. (An uploads folder that is itself a link, or
 * on another volume through `UPLOADS_DIR`, is fine: the root is resolved too.)
 */
import fs from 'fs';
import path from 'path';
import express from 'express';
import type { ServeStaticOptions } from 'serve-static';
import type { RequestHandler, Response } from 'express';

/** Content types `send`'s table lacks or gets wrong, by lower-case extension. */
export const MODEL_CONTENT_TYPES: Record<string, string> = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.usdz': 'model/vnd.usdz+zip',
  '.obj': 'model/obj',
  '.ply': 'application/octet-stream',
  '.splat': 'application/octet-stream',
};

export const uploadsStaticOptions: ServeStaticOptions<Response> = {
  dotfiles: 'ignore',
  // A folder is not a file: no redirect to its name with a slash (which would tell that it is
  // there), the same 404 as anything missing (`uploadsNotFound`, at the end of `uploadsStatic`).
  redirect: false,
  cacheControl: false,
  setHeaders: (res, filePath) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-cache');
    const type = MODEL_CONTENT_TYPES[path.extname(filePath).toLowerCase()];
    if (type) res.setHeader('Content-Type', type);
  },
};

/** THE answer for a file that is not there, and for everything that must look like one. */
export function uploadsNotFound(res: Response): void {
  res.status(404).type('text/plain').send('Not found');
}

/** A request to `/uploads` that is not GET or HEAD (server mode), whatever the path. */
export function uploadsMethodNotAllowed(res: Response): void {
  res.setHeader('Allow', 'GET, HEAD');
  res.status(405).type('text/plain').send('Method not allowed');
}

/**
 * Refuses (404) a path under `root` whose real place, links followed, is outside `root` or in
 * a dot folder of it. Everything else goes on to the static handler, a missing file included.
 * Mounted on the same path as the static handler, before it.
 */
export function servedFromUploads(root: string): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      let relative: string;
      try { relative = decodeURIComponent(req.path); } catch { next(); return; }   // the static handler answers 400
      const asked = path.join(root, relative);
      let real: string;
      let realRoot: string;
      try {
        realRoot = await fs.promises.realpath(root);
        real = await fs.promises.realpath(asked);
      } catch { next(); return; }   // not there (or no uploads folder yet): the static handler's 404
      const inside = path.relative(realRoot, real);
      const leaves = inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
      const hidden = inside.split(path.sep).some((segment) => segment.startsWith('.') && segment !== '.');
      if (leaves || hidden) { uploadsNotFound(res); return; }
      next();
    })();
  };
}

/**
 * How `/uploads` is mounted (index.ts): the link check, then the files, then `uploadsNotFound`
 * for a GET or HEAD that found no file (before, it fell through to Express's own 404 page,
 * which is another answer than the link check's).
 */
export function uploadsStatic(root: string): RequestHandler[] {
  return [
    servedFromUploads(root),
    express.static(root, uploadsStaticOptions),
    (req, res, next) => { if (req.method === 'GET' || req.method === 'HEAD') uploadsNotFound(res); else next(); },
  ];
}
