/**
 * The guard that keeps the rule in lib/provider-hosts.ts in ONE place: it reads the source.
 *
 *  1. A key becomes a header only in lib/provider-hosts.ts. Anywhere else in `server/src`, a
 *     header named `Authorization`, `xi-api-key`, `x-api-key` or `Proxy-Authorization` being
 *     BUILT (a key in an object, an assignment), or a `Key …`/`Bearer …` value being put
 *     together, fails this test. Reading the header of an INCOMING request (the server's own
 *     session token, middleware/auth.ts) is not building one.
 *  2. `fetch` is called in two files only: lib/provider-hosts.ts (after the address has
 *     passed), and services/comfyui/bridge.ts (the operator's own ComfyUI, which takes no
 *     key). Every other request goes through `providerFetch`, `customModelFetch` or
 *     `pinnedFetch`, so a new provider module cannot call `fetch` with a key by habit.
 *
 * What it cannot see: a header name put together from pieces at run time, and a key placed in
 * an address or a body. No database, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const THE_ONE_PLACE = 'lib/provider-hosts.ts';
const MAY_CALL_FETCH = new Set([THE_ONE_PLACE, 'services/comfyui/bridge.ts']);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** The code without its comments (a comment may say `Authorization: Bearer <token>`). */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

const KEY_HEADER_BUILT = /['"`]?\b(authorization|proxy-authorization|xi-api-key|x-api-key|x-goog-api-key|api-key)\b['"`]?\s*\]?\s*(:|=(?!=))/i;
const KEY_VALUE_BUILT = /[`'"](Key|Bearer|Token|Basic) (\$\{|['"`]\s*\+)/;
const BARE_FETCH = /(?<![.\w$])fetch\s*\(|\bglobalThis\s*\.\s*fetch\b|\bundici\b|\bhttps?\s*\.\s*(request|get)\s*\(/;
/** `node:http(s)` itself is used by the pinned transport, which is given its headers. */
const MAY_USE_HTTP = new Set(['lib/pinned-fetch.ts', ...MAY_CALL_FETCH]);

function findings(name: string, text: string): string[] {
  const found: string[] = [];
  const body = code(text);
  if (name !== THE_ONE_PLACE) {
    const header = KEY_HEADER_BUILT.exec(body);
    if (header) found.push(`${name}: builds a key header (${header[0].trim()}); a key becomes a header only in ${THE_ONE_PLACE}`);
    const value = KEY_VALUE_BUILT.exec(body);
    if (value) found.push(`${name}: puts a key value together (${value[0]}); use keyHeaders/providerFetch from ${THE_ONE_PLACE}`);
  }
  if (!MAY_USE_HTTP.has(name)) {
    const call = BARE_FETCH.exec(body);
    if (call) found.push(`${name}: makes a request of its own (${call[0]}); use providerFetch, customModelFetch or pinnedFetch`);
  }
  return found;
}

test('the guard finds what it is for', () => {
  const bad = [
    "await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });",
    "const headers = { 'xi-api-key': apiKey };",
    "headers['Authorization'] = token;",
    "const h = { \"x-api-key\": key };",
    "const auth = 'Key ' + falKey;",
    "const res = await fetch(statusUrl);",
    "await globalThis.fetch(statusUrl);",
    "https.request(statusUrl, { headers });",
  ];
  for (const line of bad) assert.ok(findings('services/new-provider.ts', line).length > 0, line);
  const fine = [
    "const header = req.headers.authorization;",
    "const token = header?.startsWith('Bearer ') ? header.slice(7) : null;",
    "// Authorization: `Bearer ${apiKey}` (a comment)",
    "const res = await providerFetch('fal', key, url);",
    "const res = await deps.fetch(uploadUrl.href, { method: 'PUT' });",
    "if (a.authorization === b) {}",
  ];
  for (const line of fine) assert.deepEqual(findings('services/new-provider.ts', line), [], line);
});

test('a key becomes a header in one file only, and no other module calls fetch', () => {
  const files = sources(SRC);
  assert.ok(files.length > 100, 'the whole source tree is read');
  const found = files.flatMap((file) => findings(relative(SRC, file), readFileSync(file, 'utf8')));
  assert.deepEqual(found, []);
  // The one place really is where the headers are made.
  const one = readFileSync(join(SRC, THE_ONE_PLACE), 'utf8');
  assert.match(one, /Authorization: `Key \$\{key\}`/);
  assert.match(one, /'xi-api-key': key/);
  assert.match(one, /redirect: 'manual'/);
});

test('every keyed request names its provider: providerFetch is never given a host of its own choosing', () => {
  // The first argument of every call is a literal provider name (or `provider`, or `keyed`,
  // which services/llm.ts takes from its own frozen table), never something read from an answer.
  let calls = 0;
  const callers = new Set<string>();
  for (const file of sources(SRC)) {
    const name = relative(SRC, file);
    if (name === THE_ONE_PLACE) continue;
    for (const call of code(readFileSync(file, 'utf8')).matchAll(/\b(providerFetch|providerFetchOrRedirect|keyHeaders)\(\s*([^,\s)]+)/g)) {
      // `keyed`: services/llm.ts, from its own frozen table of text services (services/text/providers.ts).
      assert.match(call[2], /^('(fal|openai|openrouter|elevenlabs|anthropic|xai|google|berget|grunden|hedra)'|provider|withKey\.provider|keyed)$/, `${name}: ${call[0]}`);
      calls++; callers.add(name);
    }
  }
  // The loop above passes when it finds nothing: run on the code before ad7ca61 (no
  // `providerFetch` anywhere) this test passed, and proved nothing. So the scan must have
  // found the keyed requests: the modules that talk to each provider are among the callers.
  assert.ok(calls >= 20, `the scan found the keyed requests (${calls} calls in ${callers.size} modules)`);
  for (const module of ['services/ai/video-providers.ts', 'services/ai/fal-provider.ts', 'services/ai/openai-provider.ts', 'services/ai/openrouter-provider.ts',
    'services/elevenlabs.ts', 'services/fal-upscale.ts', 'services/file-download.ts',
    'services/ai/google-provider.ts', 'services/ai/google-video-provider.ts', 'services/ai/hedra.ts']) {
    assert.ok(callers.has(module), `${module} makes its keyed requests through providerFetch or keyHeaders`);
  }
});
