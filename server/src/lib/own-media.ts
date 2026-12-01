/**
 * THE RULE: a media reference that comes from a client names one of THE CALLER'S OWN files on
 * this server, and that file is what is used: read from disk, given to ffmpeg as a path the
 * server made itself, sent to a provider as bytes. Nothing is fetched from an address a client
 * gives: not by this server, not by ffmpeg and not by a provider on our behalf.
 *
 * What a reference may be:
 *  - `/uploads/…` (or `uploads/…`), the path every stored media URL ends in;
 *  - `http(s)://<this server>/uploads/…`: the same file as a client has it. The address is
 *    never fetched; its path is resolved to the file. "This server" is the configured public
 *    address, the host the request itself came to, and loopback (`localhost`, `127.0.0.1`,
 *    `[::1]`) on ANY port: an address the server stored while it wrote absolute ones
 *    (`http://localhost:3001/uploads/…`) is the same file after the server has moved to another
 *    port, and must stay usable as a reference. The one definition is lib/own-address.ts.
 *  - where a route says so (`inline: true`), a `data:` URI with a picture, at most
 *    `INLINE_IMAGE_LIMIT` bytes.
 *
 * WHOSE FILE (2026-11-27): the path is not enough. The caller (`mediaCaller(req)`)
 * must reach a row that names the file, by the registry beside `FILE_REFERENCES`
 * (lib/upload-owners.ts, the visibility rule of services/access.ts). Before, any signed-in user who
 * knew the path of another workspace's file could have it read, copied to the Photoshop folder,
 * analysed or sent to a provider on their own key.
 *
 * The order, in `ownMediaFile`: the text first (no disk, no database), then the owners (the
 * database, no disk), and the disk last: the real path, every link followed, must be a file
 * inside the uploads folder's real path. So the disk is never asked about a file the caller
 * does not reach.
 *
 * What is not one of the caller's files is ONE answer, 404 `not_found` with `what: "media"`
 * and the request `field` (`MediaNotFoundError`), byte for byte the same whatever the reason:
 * a file that is not there, another workspace's file, other schemes (`file:`, `concat:`,
 * `ftp:` …), another host, absolute paths, `..` and `.` segments (also percent-encoded),
 * double slashes, backslashes, hidden files (a dot segment, as `/uploads` itself serves none)
 * and symbolic links that leave the uploads folder. Never 403, and never a reason: the answer
 * does not say whether such a file exists. What is not a reference at all (not a text, empty,
 * too long, a NUL), an inline picture where none is taken or that is not a picture, and a file
 * of the caller's that is too large stay the typed 400 (`code: "media_reference_refused"`,
 * `field`, `reason`). The routes do all of it before any work, any row and any paid call.
 * The reference is never repeated in the error: it may be a picture or hold a token.
 */
import fs from 'fs';
import path from 'path';
import type { Request } from 'express';
import { HttpError } from './http-errors.js';
import { UPLOADS_ROOT, uploadsFileForPath } from './paths.js';
import { configuredOrigins, isLoopbackHost, ownUploadsAddress } from './own-address.js';

export type MediaRefusal =
  | 'not_a_reference' | 'scheme' | 'other_host' | 'traversal' | 'outside_uploads' | 'not_a_file'
  | 'too_large' | 'inline_not_accepted' | 'inline_type' | 'inline_too_large';

const REASONS: Record<MediaRefusal, string> = {
  not_a_reference: 'not a media reference',
  scheme: 'only http(s) addresses of this server and /uploads/ paths are accepted',
  other_host: 'the address is not this server\'s own',
  traversal: 'the path has a "." or ".." segment, a backslash or an empty segment',
  outside_uploads: 'the path is not a file under /uploads/',
  not_a_file: 'there is no such file in this server\'s uploads',
  too_large: 'the file is too large for this',
  inline_not_accepted: 'inline (data:) media is not accepted here',
  inline_type: 'inline media must be a base64 PNG, JPEG, WebP or GIF picture',
  inline_too_large: 'the inline picture is too large',
};

export class MediaReferenceError extends HttpError {
  readonly code = 'media_reference_refused';
  constructor(readonly field: string, readonly reason: MediaRefusal) {
    super(400, `${field}: ${REASONS[reason]}. A media reference must be one of this server's own uploads (/uploads/…); nothing is fetched from an address a client gives.`, 'media_reference_refused');
    this.name = 'MediaReferenceError';
  }
}

/** The largest picture taken inline (decoded bytes). The JSON body itself is capped at 50 MB. */
export const INLINE_IMAGE_LIMIT = 20 * 1024 * 1024;
const INLINE_IMAGE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]*={0,2})$/;

/**
 * The origins this server serves `/uploads` under: `PUBLIC_URL`, `API_URL`, any former ones the
 * operator lists in `UPLOADS_ORIGINS` (comma-separated, for media URLs stored before a move),
 * and the host this request came to (with either scheme: behind a proxy the server sees http).
 * The request's host is the client's own word, which is fine: nothing is ever fetched from an
 * origin, it only has to be consistent with the path. Loopback on any port is an own origin
 * too (`ownMediaFile` asks `isLoopbackHost`); it cannot be listed, so it is not in this set.
 */
export function ownOrigins(req?: Pick<Request, 'get'>): Set<string> {
  const origins = configuredOrigins();
  const host = req?.get('host');
  for (const candidate of host ? [`http://${host}`, `https://${host}`] : []) {
    try { origins.add(new URL(candidate).origin); } catch { /* not a host */ }
  }
  return origins;
}

export interface OwnMedia {
  /** The file: its real path, under the uploads folder also after links are followed. */
  file: string;
  /** The reference in its one stored form: `/uploads/<path>`. */
  url: string;
}

const CALLER = Symbol('media caller');

/**
 * WHO ASKS: every resolver here takes the signed-in user it resolves for, and nothing but
 * `mediaCaller(req)` makes one (the symbol is not exported). A route cannot read a client's
 * reference without saying whose request it is.
 */
export interface MediaCaller {
  readonly [CALLER]: true;
  readonly userId: string;
  /** `ownOrigins(req)`: the addresses an absolute reference may be written on. */
  readonly origins: Set<string>;
}

/** The caller of a request behind `requireAuth`: its user and the server's own origins. */
export function mediaCaller(req: Pick<Request, 'get'> & { user?: { userId: string } }): MediaCaller {
  const userId = req.user?.userId;
  if (!userId) throw new HttpError(401, 'Not signed in', 'unauthenticated');
  return { [CALLER]: true, userId, origins: ownOrigins(req) };
}

/**
 * NOT ONE OF THE CALLER'S FILES: 404 `not_found` (`what: "media"`, the request `field`), the
 * SAME answer, byte for byte, for a file that is not there, a file the caller reaches no row of
 * (another workspace's, a project they are not in), a path that leaves the uploads folder
 * (`..`, `%2e%2e`, a link out of it, an absolute path on disk), another host, another scheme
 * and a hidden file. Never 403: the answer does not say whether there is such a file.
 */
export class MediaNotFoundError extends HttpError {
  constructor(readonly field: string, extra: Record<string, unknown> = {}) {
    super(404, `${field}: no such media file. A media reference must be one of your own uploads (/uploads/…); nothing is fetched from an address a client gives.`, 'not_found', { what: 'media', ...extra });
    this.name = 'MediaNotFoundError';
  }
}

/**
 * The decoded `/uploads/<path>` a client's reference names, read from the text alone: no disk,
 * no database. `MediaReferenceError` (400) for what is not a reference at all (not a text,
 * empty, too long, a NUL) and for an inline picture; `MediaNotFoundError` (404) for every
 * reference that is not a path under `/uploads/` on this server (see the rule above).
 */
export function mediaReferencePath(ref: unknown, field: string, origins: Set<string> = ownOrigins()): string {
  if (typeof ref !== 'string' || !ref || ref.length > 4096 || ref.includes('\0')) throw new MediaReferenceError(field, 'not_a_reference');
  if (/^data:/i.test(ref)) throw new MediaReferenceError(field, 'inline_not_accepted');
  const notFound = (): never => { throw new MediaNotFoundError(field); };

  let rawPath = ref;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
    let parsed: URL;
    try { parsed = new URL(ref); } catch { return notFound(); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return notFound();
    if (parsed.username || parsed.password) return notFound();
    if (!origins.has(parsed.origin) && !isLoopbackHost(parsed.hostname)) return notFound();
    // The path as it was written: `URL` has already folded `..` and `%2e%2e` away.
    const authority = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]*/i.exec(ref);
    if (!authority) return notFound();
    rawPath = ref.slice(authority[0].length);
  } else if (ref.startsWith('//')) {
    return notFound();
  }
  rawPath = rawPath.replace(/[?#].*$/s, '');
  if (!rawPath.startsWith('/')) rawPath = `/${rawPath}`;

  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return notFound(); }
  for (const candidate of [rawPath, decoded]) {
    if (candidate.includes('\\') || candidate.includes('\0')) return notFound();
    const segments = candidate.split('/').slice(1);
    if (segments.some((s) => s === '' || s === '.' || s === '..')) return notFound();
  }
  const segments = decoded.split('/').slice(1);
  if (segments[0] !== 'uploads' || segments.length < 2 || segments.some((s) => s.startsWith('.'))) return notFound();
  return decoded;
}

/** Whether a user reaches a row that names the file (lib/upload-owners.ts). Tests without a database replace it. */
type Reach = (urlPath: string, userId: string) => Promise<boolean>;
/** The same for many paths at once (`reachableUploads`: a fixed number of queries). */
type ReachAll = (urlPaths: string[], userId: string) => Promise<Set<string>>;
const databaseReach: Reach = async (urlPath, userId) => (await import('./upload-owners.js')).reachesUpload(urlPath, userId);
const databaseReachAll: ReachAll = async (urlPaths, userId) => (await import('./upload-owners.js')).reachableUploads(urlPaths, userId);
let reach: Reach = databaseReach;
let reachAll: ReachAll = databaseReachAll;

/** For tests: who owns what, instead of the database. Returns the undo. */
export function replaceUploadReachForTests(replacement: Reach): () => void {
  const before = [reach, reachAll] as const;
  reach = replacement;
  reachAll = async (urlPaths, userId) => {
    const out = new Set<string>();
    for (const p of urlPaths) if (await replacement(p, userId)) out.add(p);
    return out;
  };
  return () => { [reach, reachAll] = before; };
}

/** The paths of `urlPaths` (decoded `/uploads/…`) that `caller` reaches a row of: one batched lookup. */
export async function reachableFor(caller: MediaCaller, urlPaths: Iterable<string>): Promise<Set<string>> {
  const all = [...new Set(urlPaths)];
  return all.length ? reachAll(all, caller.userId) : new Set();
}

/**
 * Whether a value names a file in this server's uploads as the owner registry counts it
 * (lib/upload-owners.ts: `/uploads/…`, `uploads/…`, or an absolute address on one of the
 * server's own origins), so that storing it would make its row one of the file's owners: the
 * value, trimmed, or null. Anything else (another host, a `data:` picture, free text, a
 * provider's address) names no file here and is null.
 */
export function uploadsReferenceOf(value: unknown, origins: ReadonlySet<string> = configuredOrigins()): string | null {
  if (typeof value !== 'string' || !value.includes('uploads/')) return null;
  const v = value.trim();
  if (v.startsWith('/uploads/') || v.startsWith('uploads/')) return v;
  return ownUploadsAddress(v, origins) ? v : null;
}

/** The decoded `/uploads/<path>` of a reference to be stored or read, or null when the text alone refuses it (`mediaReferencePath`). */
export function referencePathOrNull(ref: string, origins: Set<string>): string | null {
  try { return mediaReferencePath(ref, 'reference', origins); } catch { return null; }
}

/**
 * WRITES: a value a client asks the server to STORE in a column of
 * `FILE_REFERENCES` (a shot's or project's picture, an asset version, a take made from an
 * address, a reference pin, an animatic's frame, a saved prompt's result). A row that names a
 * file is one of its owners (lib/upload-owners.ts), so storing another workspace's path in an
 * own row would make the file the caller's: the laundering a review found. So a value that
 * names a file in uploads (`uploadsReferenceOf`) is stored only when the caller already reaches
 * a row that names it; otherwise `MediaNotFoundError` (404 `not_found`, `what: "media"`, the
 * field), the same answer as the read check's for a file that is not there, and nothing is written. The
 * text is checked (`..`, hidden names, other schemes) and the owners asked; the disk is not
 * (a stored path is read through the gate of lib/stored-media.ts). A value that names no file
 * here (another host, `data:`, empty, null) is stored as before.
 */
export async function requireOwnReference(value: unknown, field: string, caller: MediaCaller): Promise<void> {
  const ref = uploadsReferenceOf(value, caller.origins);
  if (!ref) return;
  const urlPath = referencePathOrNull(ref, caller.origins);
  if (!urlPath || !(await reach(urlPath, caller.userId))) throw new MediaNotFoundError(field);
}

/**
 * A SAVED CANVAS NAMES A FILE THE CALLER DOES NOT REACH: 404 `not_found`, `what: "media"`, the
 * same `error` text as `MediaNotFoundError` for its `field` (the place in the node's `data`,
 * `data.url`, `data.takes[2].thumbnailUrl`), and beside it `nodeId` (the first node, in the
 * order sent) and `nodeIds` (every node that does, at most 100). Nothing of the save was
 * written. The client keeps its change and says which node it is (Flimmer: CanvasSaver).
 */
export class CanvasMediaNotFoundError extends MediaNotFoundError {
  constructor(field: string, readonly nodeId: string, readonly nodeIds: string[]) {
    super(field, { nodeId, nodeIds });
    this.name = 'CanvasMediaNotFoundError';
  }
}

/**
 * The real file behind a decoded `/uploads/<path>`, or null: it must be a file, and its real
 * path (every link followed) must be inside the uploads folder's real path. Only called once
 * the caller is known to reach the file.
 */
function realFileInUploads(urlPath: string): string | null {
  const lexical = path.join(UPLOADS_ROOT, urlPath.slice('/uploads/'.length));
  if (!lexical.startsWith(UPLOADS_ROOT + path.sep)) return null;
  try {
    const root = fs.realpathSync(UPLOADS_ROOT);
    const real = fs.realpathSync(lexical);
    // THE CHECK: inside the uploads folder once every link is followed. (Hidden names are
    // refused on the path as written, by `mediaReferencePath`; no client can make a link.)
    if (!real.startsWith(root + path.sep)) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;   // not there
  }
}

/**
 * The server's own file a client's reference names, for `caller`, or an error (see the rule
 * above). In this order: the text (`mediaReferencePath`), then the owners in the database (the
 * caller must reach a row that names the file, lib/upload-owners.ts), and only then the disk.
 * So a file of another workspace is answered without the disk being asked, exactly as a path
 * nobody has.
 */
export async function ownMediaFile(ref: unknown, field: string, caller: MediaCaller): Promise<OwnMedia> {
  const urlPath = mediaReferencePath(ref, field, caller.origins);
  if (!(await reach(urlPath, caller.userId))) throw new MediaNotFoundError(field);
  const file = realFileInUploads(urlPath);
  if (!file) throw new MediaNotFoundError(field);
  return { file, url: urlPath };
}

/**
 * READS OF A STORED PATH: a path in the database is not trusted because it is
 * there. A client may have written it (a shot's picture, a take made from an address, a node of
 * the canvas), and before this check any `/uploads/…` path was stored as it came. So a reader that
 * takes stored paths to the disk on behalf of a user (the storyboard PDF, the render and the
 * exports, the project package, picture analysis, thumbnails) asks first, for that user, whose
 * the files are, ALL AT ONCE (`StoredMediaGate.of`: the values of the rows it is about to use,
 * one batched owner lookup), and then reads only through the gate:
 *
 *  - `file(value)`: the file (inside the uploads folder once every link is followed,
 *    `uploadsFileForPath`) of a stored value that names one of the caller's files; null for a
 *    value that names no file of this server's (another host, `data:`, text), and for one the
 *    caller does not reach, which is never read, never `stat`ed, and counted in `skipped`;
 *  - `skipped`: the values left out because they are not the caller's. The reader says so in
 *    its result (a header, a line in the PDF, a count in the job's result), never a crash.
 *
 * A value the gate was not shown at `of` is not the caller's: a reader collects first.
 */
export class StoredMediaGate {
  /** The stored values left out: not one of the caller's files. */
  readonly skipped = new Set<string>();

  private constructor(private readonly origins: Set<string>, private readonly reachable: ReadonlySet<string>) {}

  /**
   * The decoded `/uploads/…` a stored value names, or null: the forms of `uploadsReferenceOf`,
   * and an old absolute path on this server's disk inside the uploads folder (a form a few old
   * rows have, and the package and media check read).
   */
  static pathOf(value: unknown, origins: Set<string>): string | null {
    const ref = uploadsReferenceOf(value, origins);
    if (ref) return referencePathOrNull(ref, origins);
    if (typeof value !== 'string') return null;
    const v = value.trim();
    if (!path.isAbsolute(v) || !v.startsWith(UPLOADS_ROOT + path.sep)) return null;
    return referencePathOrNull(`/uploads/${v.slice(UPLOADS_ROOT.length + 1).split(path.sep).map(encodeURIComponent).join('/')}`, origins);
  }

  /** Every value in `sources` (rows, JSON, lists; at any depth) that names a file in uploads, asked about for `caller` in one lookup. */
  static async of(caller: MediaCaller, ...sources: unknown[]): Promise<StoredMediaGate> {
    const paths = new Set<string>();
    const walk = (value: unknown, depth: number) => {
      if (depth > 64) return;
      if (typeof value === 'string') {
        const urlPath = StoredMediaGate.pathOf(value, caller.origins);
        if (urlPath) paths.add(urlPath);
        return;
      }
      if (Array.isArray(value)) { for (const v of value) walk(v, depth + 1); return; }
      if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) for (const v of Object.values(value)) walk(v, depth + 1);
    };
    for (const source of sources) walk(source, 0);
    return new StoredMediaGate(caller.origins, await reachableFor(caller, paths));
  }

  /** Whether a stored value names one of the caller's files (no disk). */
  reaches(value: unknown): boolean {
    const urlPath = StoredMediaGate.pathOf(value, this.origins);
    return !!urlPath && this.reachable.has(urlPath);
  }

  /** The real file of a stored value, for the caller, or null (see above). */
  file(value: unknown): string | null {
    const named = uploadsReferenceOf(value, this.origins) !== null || StoredMediaGate.pathOf(value, this.origins) !== null;
    if (!named) return null;
    const urlPath = StoredMediaGate.pathOf(value, this.origins);
    if (!urlPath || !this.reachable.has(urlPath)) { this.skipped.add(String(value)); return null; }
    // As the readers had it (`resolveLocalPath`): inside uploads once every link is followed, the
    // path also when the file is gone, so that a reader still tells a missing file by its own check.
    return uploadsFileForPath(urlPath);
  }

  /** `file` as a resolver (`(url) => path | null`), for the planners that take one. */
  readonly resolve = (value: string): string | null => this.file(value);
}

/** A `data:` URI with a picture: its type and bytes, or `MediaReferenceError`. */
export function inlineImage(ref: string, field: string): { contentType: string; data: Buffer } {
  // Four characters of base64 are three bytes: refuse on the length, before anything is decoded.
  if (ref.length > Math.ceil(INLINE_IMAGE_LIMIT / 3) * 4 + 64) throw new MediaReferenceError(field, 'inline_too_large');
  const match = INLINE_IMAGE.exec(ref);
  if (!match) throw new MediaReferenceError(field, 'inline_type');
  const data = Buffer.from(match[2], 'base64');
  if (data.length === 0) throw new MediaReferenceError(field, 'inline_type');
  if (data.length > INLINE_IMAGE_LIMIT) throw new MediaReferenceError(field, 'inline_too_large');
  return { contentType: match[1], data };
}

/**
 * A picture reference from a client, checked and in the form the rest of the server passes on:
 * `/uploads/<path>` for one of the caller's own files, or the `data:` URI itself where the
 * route takes inline pictures.
 */
export async function ownPictureReference(ref: unknown, field: string, caller: MediaCaller, opts: { inline?: boolean } = {}): Promise<string> {
  if (typeof ref === 'string' && /^data:/i.test(ref)) {
    if (!opts.inline) throw new MediaReferenceError(field, 'inline_not_accepted');
    inlineImage(ref, field);
    return ref;
  }
  return (await ownMediaFile(ref, field, caller)).url;
}

/** The bytes of one of the caller's own files named by a client (at most `maxBytes`), or an error. */
export async function readOwnMedia(ref: unknown, field: string, caller: MediaCaller, maxBytes = 25 * 1024 * 1024): Promise<{ data: Buffer; file: string; url: string }> {
  const own = await ownMediaFile(ref, field, caller);
  if (fs.statSync(own.file).size > maxBytes) throw new MediaReferenceError(field, 'too_large');
  return { data: fs.readFileSync(own.file), ...own };
}
