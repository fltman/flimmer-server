/**
 * Where the server keeps its files.
 *
 * - `DATA_DIR` set: everything lives under it (`uploads/`, and in local mode the database,
 *   the secrets and the lock). The working directory no longer matters.
 * - `DATA_DIR` unset (server mode's default, unchanged): `uploads/` in the working directory.
 * - `UPLOADS_DIR` overrides the uploads folder alone.
 */
import fs from 'fs';
import path from 'path';

const env = (key: string) => process.env[key]?.trim() || undefined;

export const DATA_DIR: string | null = env('DATA_DIR') ? path.resolve(env('DATA_DIR')!) : null;

export const UPLOADS_ROOT: string = env('UPLOADS_DIR')
  ? path.resolve(env('UPLOADS_DIR')!)
  : DATA_DIR ? path.join(DATA_DIR, 'uploads') : path.resolve('uploads');

/** A folder or file under uploads: `uploadsDir('audio')`, `uploadsDir('generated', name)`. */
export function uploadsDir(...segments: string[]): string {
  return path.join(UPLOADS_ROOT, ...segments);
}

/** Files that are not media (debug logs): the data folder, else the working directory. */
export function dataFile(name: string): string {
  return path.join(DATA_DIR ?? process.cwd(), name);
}

/**
 * The file behind an `/uploads/…` URL path (`uploads/…` too), or null when the path is not
 * under uploads, escapes it with `..`, or leaves it through a symbolic link (the file itself or
 * a folder on the way). The path must already be URL-decoded.
 */
export function uploadsFileForPath(urlPath: string): string | null {
  const rel = urlPath.replace(/^\/+/, '');
  if (!rel.startsWith('uploads/')) return null;
  const full = path.join(UPLOADS_ROOT, rel.slice('uploads/'.length));
  if (!full.startsWith(UPLOADS_ROOT + path.sep)) return null;
  return staysUnderUploads(full) ? full : null;
}

/**
 * Whether `full` (lexically under uploads) is really there once links are followed. A file
 * that does not exist is judged by the nearest folder that does, so that a link to a folder
 * elsewhere is refused also for a name that is not in it yet.
 */
function staysUnderUploads(full: string): boolean {
  let root: string;
  try { root = fs.realpathSync(UPLOADS_ROOT); } catch { return true; }   // no uploads folder yet: nothing to follow
  let at = full;
  for (;;) {
    try {
      const real = fs.realpathSync(at);
      return real === root || real.startsWith(root + path.sep);
    } catch {
      const parent = path.dirname(at);
      if (parent === at) return false;
      at = parent;
    }
  }
}
