/**
 * THE ONE DEFINITION OF "AN OWN FILE'S ADDRESS", shared in spirit with the app
 * (SparkKit `OwnMediaAddress`): a media address names one of this server's own files when
 *
 *  - its path starts with `/uploads/`, AND
 *  - it has no host (`/uploads/…`, the one form the server STORES), or
 *  - its host is loopback (`localhost`, `127.0.0.1`, `[::1]`) on ANY port: what a server-mode
 *    library stored while the server wrote `http://localhost:<port>/uploads/…`. The port says
 *    nothing: the server may have moved since. Or
 *  - its origin is one the server is configured with: `PUBLIC_URL`, `API_URL`, a former one
 *    listed in `UPLOADS_ORIGINS`; a route adds the host its request came to (lib/own-media.ts).
 *
 * An address with user info (`http://user@localhost/uploads/…`) is never an own address, and
 * neither is any scheme but http(s).
 *
 * WHY IT MATTERS: the server stored absolute addresses once. Move the server (another port, a
 * host name, `PUBLIC_URL`) and every one of them points nowhere, or at whatever listens on the
 * old port. So: the server STORES the path only (test/own-address-guard.test.ts fails on a new
 * stored absolute address), every READER takes the old absolute form for the same file as the
 * relative one, and `npm run normalize:urls` rewrites what is stored. Nothing here touches the
 * network or the disk: an own address is never fetched, its path is resolved to the file.
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** `localhost`, `127.0.0.1` or `[::1]` (a `URL`'s `hostname`, with or without the brackets). */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.has(hostname.toLowerCase());
}

const originOf = (value: string | undefined): string | null => {
  if (!value?.trim()) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
};

/** The origins the server is configured with: `PUBLIC_URL`, `API_URL` and `UPLOADS_ORIGINS`. */
export function configuredOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const all = [env.PUBLIC_URL, env.API_URL, ...(env.UPLOADS_ORIGINS ?? '').split(',')];
  return new Set(all.map(originOf).filter((o): o is string => !!o));
}

/**
 * Whether a parsed absolute address is on one of the server's own origins: http(s), no user
 * info, and loopback on any port or one of `origins`. The path is the caller's to check.
 */
export function isOwnOrigin(url: URL, origins: ReadonlySet<string> = configuredOrigins()): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return isLoopbackHost(url.hostname) || origins.has(url.origin);
}

/**
 * The stored form (`/uploads/…`, query and fragment kept as written) of an own file's address,
 * or null when `value` is not one: another host, another scheme, user info, a path that is not
 * under `/uploads/`. The path is NOT checked for `..` here: whoever resolves it to a file does
 * that (lib/paths.ts, lib/own-media.ts).
 */
export function ownUploadsAddress(value: unknown, origins: ReadonlySet<string> = configuredOrigins()): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > 4096) return null;
  if (v.startsWith('/uploads/')) return v;
  if (!/^https?:\/\//i.test(v)) return null;
  let url: URL;
  try { url = new URL(v); } catch { return null; }
  if (!isOwnOrigin(url, origins)) return null;
  // As written, not as `URL` folds it: the authority is cut off and the rest kept.
  const authority = /^https?:\/\/[^/?#\\]*/i.exec(v);
  if (!authority) return null;
  const rest = v.slice(authority[0].length);
  return rest.startsWith('/uploads/') ? rest : null;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The hosts whose `/uploads/` addresses `relativeOwnAddresses` rewrites: loopback always, the
 * configured origins' hosts, and those named (`--also-host`). A host is `name` or `name:port`;
 * without a port it stands for every port.
 */
export function ownHostPatterns(alsoHosts: readonly string[] = [], origins: ReadonlySet<string> = configuredOrigins()): string[] {
  const hosts = ['localhost', '127.0.0.1', '[::1]'];
  for (const origin of origins) {
    try { hosts.push(new URL(origin).host); } catch { /* not an origin */ }
  }
  for (const host of alsoHosts) {
    const h = host.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (h && !/[\s@/?#\\]/.test(h)) hosts.push(h);
  }
  return [...new Set(hosts.map((h) => h.toLowerCase()))];
}

/**
 * `text` with every own absolute address made relative: `http://localhost:3001/uploads/a.png`
 * becomes `/uploads/a.png`, also in the middle of a longer text and inside serialized JSON
 * (where a slash may be written `\/`). Only the origin is cut off: the path, a query and
 * whatever follows stay as they were. Not touched: an address on any other host, one with user
 * info (the host must follow `//` directly), one whose host only begins like an own one
 * (`localhost.example`), a path that is not `/uploads/…`, and an address that is itself part of
 * another address (`https://cdn.example/x?src=http://localhost/uploads/a.png`).
 * Applying it twice changes nothing more.
 */
export function relativeOwnAddresses(text: string, hosts: readonly string[] = ownHostPatterns()): { text: string; count: number } {
  if (!text.includes('uploads')) return { text, count: 0 };
  const alternatives = hosts.map((h) => {
    const withPort = /:\d+$/.test(h) && !h.endsWith(']');
    return withPort ? escapeRegExp(h) : `${escapeRegExp(h)}(?::\\d{1,5})?`;
  });
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_=&?/%.:@+~#-])https?:(?:\\\\?/){2}(?:${alternatives.join('|')})(?=\\\\?/uploads\\\\?/)`, 'gi');
  let count = 0;
  const out = text.replace(pattern, () => { count += 1; return ''; });
  return { text: out, count };
}

/**
 * STRUCTURE IS REWRITTEN, A USER'S TEXT IS NOT. An own absolute address is made relative
 *
 *  - when it is a WHOLE VALUE: a column or a JSON field that holds an address and nothing else
 *    (`http://localhost:3001/uploads/<uuid>.png` → `/uploads/<uuid>.png`; query and fragment
 *    kept), and
 *  - inside data of KNOWN STRUCTURE: a JSON value is walked field by field (objects, lists,
 *    lists of lists), and a string field that itself holds serialized JSON (an object or a
 *    list the server or a client serialised) is parsed, walked the same way and written back;
 *
 * and NEVER inside free text a user wrote: a note, a sticky note's text, screenplay text, a
 * comment, a description, a prompt. A tidy-up does not rewrite what the user typed, not even
 * when all they typed was an address. That goes for a whole value in a field or column that
 * holds a user's text (`isUserTextName`), and for an address in the middle of any longer text.
 * `relativeOwnAddresses` (the rewrite anywhere in a text) is therefore used only to COUNT what
 * was left as written.
 *
 * Which is which, by the field's or the column's name (compared without case, `_` and `-`):
 *  - USER TEXT: text, content, note(s), prompt (and every …prompt), description, title, label,
 *    name (and every …name), caption, comment(s), message, dialogue, summary, body, quote,
 *    quotedText, transcript, lyrics, script, instructions, question, answer, reason, error,
 *    alt, heading, subtitle, placeholder, analysis, arguments (a model's tool-call arguments),
 *    pros, cons, weather, costume, makeup, setDressing, tag, author, and every name ending in
 *    text, description, note(s), comment, label, title, caption, message, summary, address,
 *    fragment;
 *  - STRUCTURE: everything else (url, thumbnailUrl, src, sourceImageUrl, referenceImageUrls,
 *    versions[].url, layers, …). A string in a list has the list's name.
 */
const USER_TEXT_NAMES = new Set([
  'text', 'content', 'note', 'notes', 'prompt', 'description', 'title', 'label', 'name', 'caption', 'comment', 'comments',
  'message', 'dialogue', 'summary', 'body', 'quote', 'quotedtext', 'transcript', 'lyrics', 'script', 'instructions',
  'question', 'answer', 'reason', 'error', 'alt', 'heading', 'subtitle', 'placeholder', 'analysis', 'arguments',
  'pros', 'cons', 'weather', 'costume', 'defaultcostume', 'makeup', 'setdressing', 'tag', 'author', 'unit',
]);
const USER_TEXT_SUFFIXES = ['prompt', 'text', 'description', 'note', 'notes', 'comment', 'label', 'title', 'caption', 'message', 'summary', 'name', 'address', 'fragment'];

/** Whether a JSON field or a column of this name holds text a user wrote (see above). */
export function isUserTextName(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return USER_TEXT_NAMES.has(n) || USER_TEXT_SUFFIXES.some((suffix) => n.endsWith(suffix));
}

/**
 * The path of `value` when the WHOLE value is one own absolute address (nothing before it,
 * nothing after it but its own path, query and fragment, no white space), else null. A value
 * that is already a path is not "to rewrite": null.
 */
export function wholeOwnAddress(value: string, hosts: readonly string[] = ownHostPatterns()): string | null {
  if (!value.includes('uploads') || /\s/.test(value) || !/^https?:\/\//i.test(value)) return null;
  const result = relativeOwnAddresses(value, hosts);
  return result.count === 1 && result.text.startsWith('/uploads/') ? result.text : null;
}

/** What a walk rewrote and what it left as the user wrote it. */
export interface AddressTally { rewritten: number; left: number }

/**
 * A value of known structure with its own absolute addresses made relative by the rule above:
 * THE STORED FORM OF WHAT A CLIENT SENDS (a canvas object's `data`, the nodes of a saved
 * canvas version) and what `npm run normalize:urls` does to a JSON column, so a row written
 * through a route and a row tidied by the script are the same (test/canvas-addresses-db.test.ts).
 *
 *  - a key is never touched, nor a number or a boolean;
 *  - "own" is loopback on any port and the origins the server is configured with (`hosts`).
 *    NOT the host the request came to: that is the client's word, and what is stored must not
 *    depend on it;
 *  - untouched: an address on any other host, one with user info, a host that only begins like
 *    an own one, a path that is not `/uploads/…`, an address inside another address.
 *
 * `name` is the name of the field the value sits in (none for a whole column or a top-level
 * value). `tally` counts what was rewritten and what was left as written (an own address in a
 * user's text or in the middle of a longer text). Returns the same object when nothing changed.
 */
export function structuredOwnAddresses<T>(value: T, hosts: readonly string[] = ownHostPatterns(), tally?: AddressTally, name?: string): T {
  const walk = (v: unknown, field: string | undefined): unknown => {
    if (typeof v === 'string') {
      if (!v.includes('uploads')) return v;
      const leave = () => { if (tally) tally.left += relativeOwnAddresses(v, hosts).count; return v; };
      if (field !== undefined && isUserTextName(field)) return leave();
      const whole = wholeOwnAddress(v, hosts);
      if (whole !== null) { if (tally) tally.rewritten += 1; return whole; }
      // Serialized JSON in a field of the structure: parsed, walked, written back.
      const first = v.trimStart()[0];
      if (first === '{' || first === '[') {
        let parsed: unknown;
        try { parsed = JSON.parse(v); } catch { return leave(); }
        if (parsed && typeof parsed === 'object') {
          const walked = walk(parsed, field);
          return walked === parsed ? v : JSON.stringify(walked);
        }
      }
      return leave();
    }
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((item) => { const w = walk(item, field); if (w !== item) changed = true; return w; });
      return changed ? out : v;
    }
    if (v && typeof v === 'object') {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v)) { const w = walk(item, k); if (w !== item) changed = true; out[k] = w; }
      return changed ? out : v;
    }
    return v;
  };
  return walk(value, name) as T;
}

/** The stored form of what a client sends: `structuredOwnAddresses` (the canvas write paths). */
export function storedOwnAddresses<T>(value: T, hosts: readonly string[] = ownHostPatterns()): T {
  return structuredOwnAddresses(value, hosts);
}
