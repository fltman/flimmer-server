/**
 * A request log for development, off unless asked for: when the data folder holds a file named
 * `debug-requests` at start, the helper appends one line per finished request and per WebSocket
 * upgrade to `requests.log` beside it. The app never creates that file; a developer does, to
 * see what the app really sends (docs/STANDALONE.md, "Seeing the requests").
 *
 *   2026-11-15T20:14:03.120Z GET /uploads/user/4f0c.mp4 206 range=bytes=0-1 3ms
 *   2026-11-15T20:14:03.300Z POST /local/session 401 bad_secret 0ms
 *   2026-11-15T20:14:04.000Z UPGRADE /ws/events passed        (the guard let it through)
 *   2026-11-15T20:14:04.100Z UPGRADE /ws/events 401 bad_secret
 *
 * Only the method, the path (never the query string, which can carry a token), the status, the
 * guard's refusal code, a well-formed Range header and the time taken. No other header, no
 * cookie, no body. The secret never reaches the file: a path or anything else that contains it
 * is written with `[secret]` in its place. The file is kept small: at `REQUEST_LOG_MAX_BYTES`
 * it becomes `requests.log.1` (replacing the previous one) and a new file is started.
 */
import fs from 'node:fs';
import path from 'node:path';

export const REQUEST_LOG_SWITCH = 'debug-requests';
export const REQUEST_LOG_FILE = 'requests.log';

/** The log and its one predecessor together never take more than twice this. */
export const REQUEST_LOG_MAX_BYTES = 5 * 1024 * 1024;
const MAX_PATH = 300;

export type RequestLog = (parts: (string | number | null | undefined)[]) => void;

/** The logger, or null when the switch file is not there. `secret` is never written. */
export function openRequestLog(dataDir: string, secret = '', maxBytes = REQUEST_LOG_MAX_BYTES): RequestLog | null {
  if (!fs.existsSync(path.join(dataDir, REQUEST_LOG_SWITCH))) return null;
  const file = path.join(dataDir, REQUEST_LOG_FILE);
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* no log yet */ }
  return (parts) => {
    let line = [new Date().toISOString(), ...parts.filter((p) => p !== null && p !== undefined && p !== '')].join(' ');
    // One line per request, whatever the request contained.
    line = line.replace(/[\r\n]+/g, ' ');
    if (secret) line = line.split(secret).join('[secret]');
    const bytes = Buffer.byteLength(line) + 1;
    try {
      if (size + bytes > maxBytes) {
        fs.renameSync(file, `${file}.1`);
        size = 0;
      }
      fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
      size += bytes;
    } catch { /* a log that cannot be written is not an error */ }
  };
}

/** The Range header as a log field, only when it is a plain byte range (`bytes=0-99,200-`). */
export function rangeField(range: unknown): string | null {
  return typeof range === 'string' && range.length <= 60 && /^bytes=[0-9,\- ]+$/.test(range) ? `range=${range}` : null;
}

/** The path of a request URL, without its query string. */
export function pathOnly(url: string | undefined): string {
  return (url ?? '/').split('?')[0].slice(0, MAX_PATH);
}
