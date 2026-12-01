/**
 * NO SERVER PATH REACHES A CLIENT. Where the server keeps its files (the uploads folder, the
 * data folder, the folder it runs in, the home and temporary folders of its user) is the
 * operator's business: a path in an answer tells every member of a workspace how the machine
 * is laid out, and ffmpeg, sharp, the file system and child processes put paths in their
 * error texts as a matter of course.
 *
 * So:
 *  - an error text that goes to a client passes `clientMessage` (the routes' generic 500, the
 *    last-resort error handler, the job and generation failures), which names the folders
 *    instead of spelling them out: the uploads folder becomes `/uploads` (the public form of
 *    the same file), the others `<data>`, `<server>`, `<tmp>` and `~`;
 *  - every websocket broadcast passes `withoutServerPaths` as a whole (services/ws-broadcast.ts),
 *    whatever a route put in it;
 *  - a render that fails is reported as a code and a sentence (`renderFailure`); ffmpeg's own
 *    text stays in the server's log.
 *
 * `test/helpers/no-server-paths.ts` fails a route test whose answers or broadcasts contain
 * the uploads folder's or the working folder's absolute path.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DATA_DIR, UPLOADS_ROOT } from './paths.js';
import { requirementOf } from './requirements.js';

/** A folder as written and as it really is (`/tmp` and `/private/tmp`, `/var` and `/private/var`). */
function forms(dir: string | null | undefined): string[] {
  if (!dir) return [];
  const out = [path.resolve(dir)];
  try { const real = fs.realpathSync(dir); if (!out.includes(real)) out.push(real); } catch { /* not there: as written only */ }
  // A root as short as "/" would match every address: never a root.
  return out.filter((d) => d.length > 1);
}

/** The folders that are named, not spelled out, most specific first. Read when first needed. */
let roots: { dir: string; name: string }[] | null = null;
function serverRoots(): { dir: string; name: string }[] {
  if (roots) return roots;
  const list: { dir: string; name: string }[] = [
    ...forms(UPLOADS_ROOT).map((dir) => ({ dir, name: '/uploads' })),
    // The Photoshop link's folder, when it is put somewhere else than under uploads.
    ...forms(process.env.PSD_LINK_DIR?.trim()).map((dir) => ({ dir, name: '<psd-link>' })),
    ...forms(DATA_DIR).map((dir) => ({ dir, name: '<data>' })),
    ...forms(process.cwd()).map((dir) => ({ dir, name: '<server>' })),
    ...forms(os.tmpdir()).map((dir) => ({ dir, name: '<tmp>' })),
    ...forms(os.homedir()).map((dir) => ({ dir, name: '~' })),
  ];
  // The longest first, so that a folder inside another is named as itself.
  roots = list.sort((a, b) => b.dir.length - a.dir.length);
  return roots;
}

/** For tests that change the working folder after this module was loaded. */
export function forgetServerRoots(): void { roots = null; }

/**
 * `text` with every absolute path of the server's own folders named instead of spelled out.
 * A path is cut where the folder ends: what follows it (the file's name under the folder)
 * stays, so `…/uploads/generated/a.mp4` reads `/uploads/generated/a.mp4`.
 */
export function withoutServerPaths(text: string): string {
  if (!text.includes('/')) return text;
  let out = text;
  for (const { dir, name } of serverRoots()) {
    if (!out.includes(dir)) continue;
    // The folder itself or something under it; not another folder whose name only begins the same.
    out = out.split(dir).map((part, i) => (i === 0 ? part : (/^[A-Za-z0-9_.-]/.test(part) ? dir : name) + part)).join('');
  }
  return out;
}

/** An error's text for a client: its message without server paths, the first 500 characters. */
export function clientMessage(err: unknown, fallback = 'Internal server error'): string {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return withoutServerPaths(message || fallback).slice(0, 500);
}

/**
 * Why a render failed, as a client can show it. ffmpeg missing is `needs_ffmpeg`, the code every
 * other answer has for it; until 2026-11-20 a render said `ffmpeg_missing`, which is now its alias
 * for a while (`RENDER_ALIASES`: sent as `alias` beside `code`, so a client that knows only the old
 * code still finds it).
 */
export type RenderFailureCode = 'source_unreadable' | 'disk_full' | 'format_refused' | 'needs_ffmpeg' | 'unknown';

/** The old name of a render's code, sent as `alias` during the change (error-codes.json). */
const RENDER_ALIASES: Partial<Record<RenderFailureCode, 'ffmpeg_missing'>> = { needs_ffmpeg: 'ffmpeg_missing' };

/** A render's failure as the `render:error` event carries it. */
export interface RenderFailure { code: RenderFailureCode; error: string; alias?: 'ffmpeg_missing'; requirement?: string }

const RENDER_SENTENCES: Record<RenderFailureCode, string> = {
  source_unreadable: 'A file in the timeline could not be read. Check that every clip and sound still plays, replace the one that does not, and render again.',
  disk_full: 'The server ran out of disk space while rendering. Free space on the server and render again.',
  format_refused: 'A file in the timeline is in a format the server does not open. Convert it to MP4 or MOV (film), or to WAV, MP3, M4A or FLAC (sound), and render again.',
  needs_ffmpeg: 'The server could not start ffmpeg, which rendering needs. Whoever runs the server has to install it.',
  unknown: 'The render failed. The details are in the server\'s log.',
};

/**
 * A failed render as `{ code, error }`: a code the app has its own words for, and a sentence a
 * user can act on. NOTHING of ffmpeg's text is in it (it names the server's files and prints
 * the whole command): the caller logs the error itself.
 */
export function renderFailure(err: unknown): RenderFailure {
  const e = err as { code?: unknown; message?: unknown; stderr?: unknown; format?: unknown; filename?: unknown } | null;
  const text = `${typeof e?.message === 'string' ? e.message : ''}\n${typeof e?.stderr === 'string' ? e.stderr : ''}`;
  let code: RenderFailureCode = 'unknown';
  if (e?.code === 'media_format_refused' || /Format not on whitelist/i.test(text)) code = 'format_refused';
  else if (e?.code === 'ENOSPC' || /No space left on device|ENOSPC|Disk quota exceeded/i.test(text)) code = 'disk_full';
  else if (e?.code === 'needs_ffmpeg' || /Failed to spawn ffmpeg|spawn \S* ?ENOENT|spawn \S* ?EACCES/i.test(text)) code = 'needs_ffmpeg';
  else if (/No such file or directory|Error opening input|Invalid data found when processing input|Permission denied|moov atom not found|Input\/output error|ENOENT|EACCES/i.test(text)) code = 'source_unreadable';
  // The typed refusal already says which file (by name, never a path) and which format.
  if (e?.code === 'media_format_refused' && typeof e.message === 'string') return { code, error: withoutServerPaths(e.message) };
  const alias = RENDER_ALIASES[code];
  const requirement = requirementOf(code);
  return { code, error: RENDER_SENTENCES[code], ...(alias ? { alias } : {}), ...(requirement ? { requirement } : {}) };
}
