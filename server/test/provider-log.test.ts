/**
 * Nothing about a user's media at a provider reaches the log: no address with a path or a
 * query, no `data:` URI, no body, no key (src/lib/provider-log.ts says why).
 *
 * Three forms:
 *  1. the filter itself (`redact`, `plog`, `installConsoleRedaction`) on the shapes the old
 *     code printed;
 *  2. the source: every module that talks to a provider prints through `plog` and never
 *     through `console`, puts no raw provider text or address into an error's message, and
 *     writes no debug file; both entry points install the filter before anything else;
 *  3. the checks do catch the old code (the lines that were removed).
 *
 * What this cannot catch is said in src/lib/provider-log.ts: an address without its scheme, a
 * key in an unknown shape, `process.stdout.write`.
 *
 * No database, no network. Every address and key here is made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact, hostOf, describe, plog, installConsoleRedaction, removeConsoleRedactionForTests } from '../src/lib/provider-log.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

const FILE = 'https://v3b.fal.media/files/b/0a98f887/YYbm6L_lipsync-video.mp4';
const SIGNED = 'https://storage.example.test/bucket/clip.wav?X-Signature=abcdef0123456789&Expires=1700000000';
const DATA = `data:image/jpeg;base64,${'QUJD'.repeat(400)}`;
const FAL_KEY = '01234567-89ab-cdef-0123-456789abcdef:0123456789abcdef0123456789abcdef';

/** Runs `work` with `console.log/warn/error` collected instead of printed. */
function captured(work: () => void): string {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const collect = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  console.log = collect; console.warn = collect; console.error = collect;
  try { work(); } finally { Object.assign(console, saved); }
  return lines.join('\n');
}

function assertClean(text: string) {
  assert.ok(!text.includes('/files/b/'), `a path of an address: ${text}`);
  assert.ok(!text.includes('YYbm6L'), `a file name at the provider: ${text}`);
  assert.ok(!text.includes('X-Signature'), `a signed query: ${text}`);
  assert.ok(!text.includes('abcdef0123456789'), `a signature or a key: ${text}`);
  assert.ok(!text.includes('QUJDQUJD'), `the bytes of a data URI: ${text}`);
  assert.ok(!text.includes('0123456789abcdef0123456789abcdef'), `a key: ${text}`);
}

test('an address keeps its host and nothing else', () => {
  assert.equal(redact(`uploaded to ${FILE} ok`), 'uploaded to https://v3b.fal.media/… ok');
  assert.equal(redact(SIGNED), 'https://storage.example.test/…');
  assert.equal(redact('running on http://localhost:3001'), 'running on http://localhost:3001', 'an address that is only a host is left alone');
  assert.equal(redact('https://user:secret-pass@queue.fal.run'), 'https://queue.fal.run/…', 'a name and password in an address are dropped');
  assert.equal(redact(`{"video":{"url":"${FILE}"},"a":1}`), '{"video":{"url":"https://v3b.fal.media/…"},"a":1}');
  assert.equal(hostOf(FILE), 'v3b.fal.media');
  assert.equal(hostOf('not an address'), '[no host]');
});

test('a data URI, a key and a long body are taken out', () => {
  assert.equal(redact(`image_url=${DATA}`), `image_url=[data URI, ${DATA.length} chars]`);
  assert.equal(redact(`Authorization: Key ${FAL_KEY}`), 'Authorization: Key [key]');
  assert.equal(redact('Bearer sk-or-v1-0123456789abcdef'), 'Bearer [key]');
  assert.equal(redact(`the key ${FAL_KEY} was refused`), 'the key [key] was refused');
  assert.equal(redact('sk-proj-0123456789abcdef and r8_0123456789abcdef and sk_0123456789abcdef'), '[key] and [key] and [key]');
  assert.equal(redact('{"api_key":"0123456789abcdef","prompt":"a cat"}'), '{"api_key":"[key]","prompt":"a cat"}');
  assert.equal(redact('{"access_token": "abc.def.ghi"}'), '{"access_token": "[key]"}');
  const long = redact('x'.repeat(5000));
  assert.ok(long.length < 2100 && long.endsWith('more chars]'), 'long text is cut');
  // fal's validation error repeats the input it refused.
  const echoed = JSON.stringify({ detail: [{ loc: ['body', 'image_url'], msg: 'invalid', input: DATA }, { loc: ['body', 'video_url'], input: FILE }] });
  assertClean(redact(echoed));
});

test('an error and an object are printed by what is safe in them', () => {
  const err = new Error(`Download failed (403): ${SIGNED}`);
  assertClean(String(describe(err)));
  assert.match(String(describe(err)), /Download failed \(403\): https:\/\/storage\.example\.test\/…/);
  assertClean(String(describe({ falVideoUrl: FILE, falAudioUrl: SIGNED, nested: { image_url: DATA, key: FAL_KEY } })));
  assert.equal(describe(42), 42);
  assert.equal(describe(null), null);
});

test('plog prints through the filter', () => {
  const out = captured(() => {
    plog.log('[Lipsync] Uploaded to fal storage:', { falVideoUrl: FILE, falAudioUrl: SIGNED });
    plog.warn(`[Lipsync] returning unverified file_url: ${FILE}`);
    plog.error('Lipsync generation error:', new Error(`No video URL in lipsync result. Response: {"video":{"url":"${FILE}"}}`));
    plog.error('fal.ai queue submit failed:', 422, JSON.stringify({ detail: [{ input: DATA }] }));
    plog.log('Authorization', `Key ${FAL_KEY}`);
  });
  assertClean(out);
  assert.match(out, /https:\/\/v3b\.fal\.media\/…/, 'the host is still said');
});

test('with the filter installed, console itself prints nothing of it either', () => {
  const lines: string[] = [];
  const saved = { log: console.log, error: console.error };
  // The filter keeps the functions it finds when the module is loaded, so what it prints is
  // read from the stream the real console writes to.
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  (process.stdout as any).write = (chunk: unknown) => { lines.push(String(chunk)); return true; };
  (process.stderr as any).write = (chunk: unknown) => { lines.push(String(chunk)); return true; };
  try {
    installConsoleRedaction();
    installConsoleRedaction(); // twice is harmless
    console.log('[Sora] Video URL:', SIGNED);
    console.error('Background generation error:', new Error(`Fal.ai error (422): {"input":"${DATA}"}`));
    console.log({ video: { url: FILE } });
  } finally {
    removeConsoleRedactionForTests();
    (process.stdout as any).write = write;
    (process.stderr as any).write = writeErr;
    Object.assign(console, saved);
  }
  const out = lines.join('');
  assert.match(out, /\[Sora\] Video URL: https:\/\/storage\.example\.test\/…/);
  assertClean(out);
});

// MARK: - The source

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** A module talks to a provider when it makes a request, fetches a result or asks a provider to generate. */
const TALKS_TO_A_PROVIDER = /\bfetch\(|\b(providerFetch|customModelFetch|elevenLabs(Speech|Voices)|submitFalUpscale|falUpscale(Status|Result))\(|\bdownloadToLocal\b|\bdownloadImageTo\b|\.generateImage\(|\.generateVideo\(/;
/** Checked although they make no request themselves: they print or store what provider modules throw. */
const ALSO_CHECKED = new Set(['middleware/errorHandler.ts', 'services/fal-storage.ts', 'services/fal-lipsync.ts']);
/** The filter itself. */
const EXEMPT = new Set(['lib/provider-log.ts', 'lib/console-redaction.ts']);

const DIRECT_CONSOLE = /\bconsole\s*\.\s*(log|warn|error|info|debug|trace|dir)\b|\bconsole\s*\[/;
/** A provider's text, or an address, put into an error's message as it is. */
const RAW_IN_ERROR = /new \w*Error\(\s*`[^`]*\$\{\s*(err|errBody|errText|initErr|body|text|\w*[uU]rl|\w*URL)\s*\}/;
/** A file of its own that a module prints into. */
const DEBUG_FILE = /\bappendFileSync\b|\bappendFile\b|debug\.log/;

function findings(name: string, text: string): string[] {
  const found: string[] = [];
  const console_ = DIRECT_CONSOLE.exec(text);
  if (console_) found.push(`${name}: prints through console itself (${console_[0]}); use plog from lib/provider-log.ts`);
  const raw = RAW_IN_ERROR.exec(text);
  if (raw) found.push(`${name}: an error message holds a provider's text or an address as it is: ${raw[0].slice(0, 90)}`);
  const file = DEBUG_FILE.exec(text);
  if (file) found.push(`${name}: writes a log file of its own (${file[0]})`);
  return found;
}

test('every module that talks to a provider prints through plog, keeps raw provider text out of errors and writes no debug file', () => {
  const files = sources(SRC);
  assert.ok(files.length > 100, 'the whole source tree is read');
  const checked: string[] = [];
  const found: string[] = [];
  for (const file of files) {
    const name = relative(SRC, file);
    if (EXEMPT.has(name) || name.startsWith('local/')) continue;
    const text = readFileSync(file, 'utf8');
    if (!TALKS_TO_A_PROVIDER.test(text) && !ALSO_CHECKED.has(name)) continue;
    checked.push(name);
    found.push(...findings(name, text));
  }
  for (const expected of [
    'routes/generation/lipsync.ts', 'routes/generation/image.ts', 'routes/generation/video.ts', 'routes/upscale.ts',
    'routes/workflows.ts', 'routes/voiceover.ts', 'services/ai/fal-provider.ts', 'services/ai/video-providers.ts',
    'services/ai/openrouter-provider.ts', 'services/file-download.ts', 'services/llm.ts', 'middleware/errorHandler.ts',
  ]) assert.ok(checked.includes(expected), `${expected} is among the checked modules`);
  assert.deepEqual(found, []);
});

test('both entry points install the filter before anything else is loaded', () => {
  for (const [name, marker] of [['index.ts', './lib/console-redaction.js'], ['local/main.ts', '../lib/console-redaction.js']] as const) {
    const text = readFileSync(join(SRC, name), 'utf8');
    const firstImport = /^import\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]/m.exec(text);
    assert.equal(firstImport?.[1], marker, `${name}: the first import is the console filter`);
  }
  assert.match(readFileSync(join(SRC, 'lib/console-redaction.ts'), 'utf8'), /installConsoleRedaction\(\);/);
});

test('the checks do catch the old code', () => {
  const old = [
    "      console.log('[Lipsync] Uploaded to fal storage:', { falVideoUrl, falAudioUrl });",
    '  console.log(`[Lipsync] initiate → file_url=${file_url}`);',
    "      console.log('[Lipsync] Result data:', JSON.stringify(resultData).substring(0, 500));",
    '  console.warn(`[Lipsync] returning unverified file_url: ${file_url}`);',
    "      console.error('fal.ai queue submit failed:', falResponse.status, errBody);",
    '  if (!res.ok) throw new Error(`Download failed (${res.status}): ${remoteUrl}`);',
    '      throw new Error(`Fal.ai error (${submitRes.status}): ${err}`);',
    '        throw new Error(`Fal.ai submit failed (${submitRes.status}): ${errBody}`);',
    '  appendFileSync(SORA_LOG_FILE, line);',
    "const SORA_LOG_FILE = dataFile('sora-debug.log');",
  ];
  for (const line of old) assert.equal(findings('old.ts', line).length, 1, `not caught: ${line}`);
  // What the code looks like now passes.
  for (const line of [
    '  plog.log(`[Lipsync] upload of ${filename} initiated (host ${hostOf(file_url)})`);',
    '  if (!res.ok) throw new Error(`Download failed (${res.status}) from ${hostOf(remoteUrl)}`);',
    '      throw new Error(`Fal.ai error (${submitRes.status}): ${redact(err).slice(0, 800)}`);',
  ]) assert.deepEqual(findings('new.ts', line), [], line);
});
