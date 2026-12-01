/**
 * What may be printed about a call to a provider, and the one way to print it.
 *
 * WHY. Lip sync used to print the address of the user's uploaded video and sound at fal (an
 * address that anyone could download from), the provider's whole answer, and whatever an error
 * carried. A log is read by more people than the media is meant for, is copied into bug
 * reports and is kept by whatever collects the server's output. So:
 *
 *   A log line says THAT something happened, with an id or a host at most.
 *   Never an address with a path or a query, never a `data:` URI, never a body, never a key.
 *
 * HOW.
 *  - `redact(text)` takes those out of any text: an address keeps its scheme and host
 *    (`https://v3b.fal.media/…`), a `data:` URI becomes `[data URI, 48213 chars]`, a key after
 *    `Key`/`Bearer`, a key in one of the providers' known shapes, and the value of a JSON field
 *    named like a key become `[key]`. Long text is cut.
 *  - `plog.log/warn/error` are `console.log/warn/error` with every argument passed through
 *    `redact` (an Error by its message and stack, an object by its JSON). Every module that
 *    talks to a provider prints through `plog` and never through `console` itself
 *    (test/provider-log.test.ts reads the source for that).
 *  - `installConsoleRedaction()` puts the same filter on `console` itself. Both entry points
 *    (src/index.ts, src/local/main.ts) call it first, so a line printed by a module that the
 *    source check does not cover is filtered all the same.
 *  - An error's message is also what a failed job stores (`generation_log.error`) and what a
 *    client is sent, so the provider modules build their messages with `redact` as well.
 *
 * WHAT IT CANNOT CATCH. An address written without its scheme (`v3b.fal.media/files/…`), a key
 * in a shape not listed here that is printed on its own, and anything a module writes with
 * `process.stdout.write` or to a file of its own. The source check finds `console.` in the
 * provider modules; it does not understand what a `process.stdout.write` or an `appendFile`
 * is given.
 */

const MAX_LENGTH = 2000;

const DATA_URI = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9=._-]+)*,[A-Za-z0-9+/=%_-]*/gi;
// `flimmer://` too: an invite link (flimmer://invite?server=…&token=…) keeps only `flimmer://invite/…`.
const ADDRESS = /\b(?:https?|wss?|ftp|s3|gs|flimmer):\/\/[^\s"'<>\\`)\]}]+/gi;
/** A token in a query string without a scheme before it (`/invite?token=…`): the value goes. */
const TOKEN_PARAM = /([?&](?:token|inviteToken|invite_token)=)[^&\s"'#<>]+/gi;
const KEY_AFTER_SCHEME = /\b(Key|Bearer|Basic|Token)\s+[A-Za-z0-9._:~+/=-]{8,}/g;
const KEY_SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,                                   // OpenAI, OpenRouter (sk-or-…)
  /\bsk_[A-Za-z0-9]{8,}/g,                                     // ElevenLabs
  /\br8_[A-Za-z0-9]{8,}/g,                                     // Replicate
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{16,}/gi, // fal (id:secret)
];
const KEY_FIELD = /("(?:[a-z0-9_-]*(?:api[_-]?key|authorization|secret|password|token)[a-z0-9_-]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;

/** The scheme and host of an address, with `/…` for whatever followed. Never the path or query. */
function addressShape(address: string): string {
  try {
    const url = new URL(address);
    const rest = url.pathname.length > 1 || url.search || url.hash || url.username || url.password;
    return `${url.protocol}//${url.host}${rest ? '/…' : ''}`;
  } catch {
    return '[address]';
  }
}

/** `text` without addresses' paths and queries, `data:` URIs and keys; cut at 2000 characters. */
export function redact(text: string): string {
  let out = text
    .replace(DATA_URI, (uri) => `[data URI, ${uri.length} chars]`)
    .replace(KEY_FIELD, '$1"[key]"')
    .replace(KEY_AFTER_SCHEME, '$1 [key]');
  for (const shape of KEY_SHAPES) out = out.replace(shape, '[key]');
  out = out.replace(ADDRESS, addressShape).replace(TOKEN_PARAM, '$1[token]');
  return out.length > MAX_LENGTH ? `${out.slice(0, MAX_LENGTH)}… [${out.length - MAX_LENGTH} more chars]` : out;
}

/** The host of an address (`v3b.fal.media`), or `[no host]` when it is not an address. */
export function hostOf(address: string): string {
  try { return new URL(address).host || '[no host]'; } catch { return '[no host]'; }
}

/** One log argument as text that is safe to print. */
export function describe(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code;
    const text = value.stack && value.stack.includes(value.message) ? value.stack : `${value.name}: ${value.message}`;
    const cause = (value as { cause?: unknown }).cause;
    return redact(`${text}${typeof code === 'string' ? ` [${code}]` : ''}${cause ? `\n  caused by: ${String(describe(cause))}` : ''}`);
  }
  try {
    return redact(JSON.stringify(value) ?? String(value));
  } catch {
    return redact(String(value));
  }
}

type Print = (...args: unknown[]) => void;
const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
type Method = typeof METHODS[number];

/** The real console functions, kept before `installConsoleRedaction` replaces them. */
const real: Record<Method, Print> = Object.fromEntries(METHODS.map((m) => [m, console[m].bind(console)])) as Record<Method, Print>;
let installed = false;

function printer(method: Method): Print {
  // Looked up at call time: a test that replaces `console.log` to read the output still sees it.
  return (...args) => (installed ? real[method] : (console[method] as Print))(...args.map(describe));
}

/** `console`, with everything that is printed passed through `redact`. */
export const plog: Record<'log' | 'warn' | 'error', Print> = {
  log: printer('log'),
  warn: printer('warn'),
  error: printer('error'),
};

/**
 * Filters everything this process prints through `console`. Called first by both entry points.
 * Harmless to call twice.
 */
export function installConsoleRedaction(): void {
  if (installed) return;
  installed = true;
  for (const method of METHODS) {
    (console as unknown as Record<Method, Print>)[method] = (...args) => real[method](...args.map(describe));
  }
}

/** Tests only: puts the real `console` functions back. */
export function removeConsoleRedactionForTests(): void {
  if (!installed) return;
  installed = false;
  for (const method of METHODS) (console as unknown as Record<Method, Print>)[method] = real[method];
}
