/**
 * The guard against the old mistake coming back: a key kept on something that every workspace
 * shares (see `src/services/workspace-keys.ts` for the rules, and provider-key-scope.test.ts
 * for the behaviour).
 *
 * Two forms, so that neither a new provider nor a new shortcut slips past:
 *  1. the registry: every registered provider object is frozen, has nothing that could hold a
 *     key, and there is no way to generate through the registry without saying whose key;
 *  2. the source: nothing in `server/src` matches the shapes the old code had (a key assigned to
 *     an object's field, a setter for one, a module-level variable holding one), and a
 *     provider's environment variable is read only in the few files the rules name.
 *
 * No database, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

Object.assign(process.env, {
  NODE_ENV: 'test', OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '',
  REPLICATE_API_TOKEN: '', GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '',
});

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const { aiManager, AIProviderManager } = await import('../src/services/ai/index.js');

const KEYISH = /key|token|secret|credential|auth|password/i;

test('a provider object cannot hold a key: it is frozen and has no field or setter for one', () => {
  const providers = aiManager.allProviders();
  assert.ok(providers.length >= 5, 'every image and video provider is registered (fal, OpenAI, OpenRouter, custom; fal video)');
  for (const provider of providers) {
    assert.ok(Object.isFrozen(provider), `${provider.name}: the provider object is frozen`);
    // A frozen object refuses a new field as well as a changed one (modules are strict: it throws).
    assert.throws(() => { (provider as any).apiKey = 'not-a-key'; }, TypeError, `${provider.name}: a key cannot be put on it`);
    const names = new Set<string>();
    for (let o: object | null = provider; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const name of Object.getOwnPropertyNames(o)) names.add(name);
    }
    for (const name of names) {
      assert.ok(!KEYISH.test(name), `${provider.name}.${name}: nothing on a provider is named like a key`);
      assert.ok(!/^(set|configure|isConfigured)/.test(name), `${provider.name}.${name}: a provider has no setter and no "configured" state`);
    }
    // Whatever the object does hold (a model list) is not a string that could be a key.
    for (const [name, value] of Object.entries(provider)) {
      assert.ok(name === 'name' || typeof value !== 'string', `${provider.name}.${name} is a string`);
      assert.ok(!(value instanceof Map) && !(value instanceof Set), `${provider.name}.${name}: no per-request table on a shared object`);
    }
  }
});

test('the registry has no way to generate without a key that came with the call', () => {
  const methods = Object.getOwnPropertyNames(AIProviderManager.prototype);
  for (const gone of ['generate', 'generateVideo', 'getConfiguredProviders', 'getConfiguredVideoProviders', 'getAllModels', 'getAllVideoModels']) {
    assert.ok(!methods.includes(gone), `AIProviderManager.${gone} is gone: it worked on whatever key the provider object held`);
  }
  for (const provider of aiManager.allProviders()) {
    const generate = (provider as any).generateImage ?? (provider as any).generateVideo;
    // (params, auth, control): the key comes with the call as `auth`, never from the object;
    // `control` is the cancel's signal (jobs.cancel), and carries no key.
    assert.equal(generate.length, 3, `${provider.name}: generating takes (params, auth, control)`);
    const names = /^(?:async\s+)?\w+\s*\(([^)]*)\)/.exec(String(generate))?.[1].split(',').map((p) => p.trim().split(/[\s=:]/)[0]);
    assert.deepEqual(names, ['params', 'auth', 'control'], `${provider.name}: the key is the call's own \`auth\` (${String(generate).slice(0, 80)})`);
  }
});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** Shapes that put a key where it outlives a request. Each is what the old code looked like. */
const FORBIDDEN: [RegExp, string][] = [
  [/\bsetApiKey\b/, 'a setter for a key'],
  [/\bensureProviderKey\b/, 'the function that put a workspace key on a shared provider'],
  [/\bthis\.\w*(api_?key|token|secret)\w*\s*=[^=]/i, 'a key assigned to an object\'s field'],
  [/^\s*(private|protected|public)\s+(readonly\s+)?\w*(api_?key|token)\w*\s*[:;=]/im, 'a class field for a key'],
  [/^(export\s+)?(const|let|var)\s+\w+\s*(:[^=]+)?=\s*[^;\n]*process\.env\.\w*(API_KEY|_TOKEN|FAL_KEY)/m, 'a module-level variable holding a key from the environment'],
  [/^(export\s+)?(let|var)\s+\w*(api_?key|token)\w*\b/im, 'a module-level mutable key'],
];

/**
 * The files that may read a provider's key from the environment by its variable name: the
 * list of providers itself, and the features that by rule 3 run on the server's own key only.
 * Everything else asks `services/workspace-keys.ts`.
 */
const MAY_READ_ENV_KEYS = new Set([
  'lib/provider-keys.ts', 'services/llm.ts', 'services/vision-analyze.ts', 'services/mood-analyze.ts',
  'routes/script-chat.ts', 'routes/copilot.ts',
]);

test('nothing in server/src keeps a key on shared state, and keys are read from the environment only where the rules say', () => {
  const files = sources(SRC);
  assert.ok(files.length > 100, 'the whole source tree is read');
  const found: string[] = [];
  for (const file of files) {
    const name = relative(SRC, file);
    const text = readFileSync(file, 'utf8');
    for (const [pattern, what] of FORBIDDEN) {
      const match = pattern.exec(text);
      if (match) found.push(`${name}: ${what}: ${match[0].trim().slice(0, 80)}`);
    }
    if (!MAY_READ_ENV_KEYS.has(name) && /process\.env\.\w*(API_KEY|_API_TOKEN|FAL_KEY)\b/.test(text)) {
      found.push(`${name}: reads a provider key from the environment itself; ask services/workspace-keys.ts`);
    }
    // The providers get their key with the call and from nowhere else.
    if (name.startsWith('services/ai/') && /process\.env\.\w*(KEY|TOKEN)\b/.test(text)) {
      found.push(`${name}: a provider reads a key from the environment`);
    }
  }
  assert.deepEqual(found, []);
});

test('the guard\'s patterns do catch the old code', () => {
  const old = [
    '  setApiKey(key: string) { this.apiKey = key; }',
    '    this.apiKey = apiKey || process.env.FAL_API_KEY || \'\';',
    '  private apiKey: string;',
    'const FAL_API_KEY = process.env.FAL_API_KEY || \'\';',
    '    (provider as any).setApiKey(key);',
    'export async function ensureProviderKey(',
  ];
  for (const line of old) {
    assert.ok(FORBIDDEN.some(([pattern]) => pattern.test(line)), `not caught: ${line}`);
  }
});
