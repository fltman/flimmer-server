/**
 * LOCAL MODE: the keys the Flimmer app hands the RUNNING helper, in memory.
 *
 * The app keeps every key in its Keychain. At launch the provider keys come in the helper's
 * environment (local/env.ts); after that the app sends each change over the helper's own
 * channel (`PUT /local/keys`, behind the one-time secret: local/app.ts), so a saved key works
 * at once and the helper is never restarted for it. A job that already runs keeps the key it
 * started with (services/workspace-keys.ts), so nothing in flight is disturbed.
 *
 *  - A PROVIDER's key is put where every reader already looks: the provider's environment
 *    variables of THIS process (`lib/provider-keys.ts`), set or removed. Nothing is written
 *    anywhere: not to a file, not to the database, not to a log, not to a command line.
 *  - A CUSTOM MODEL's key is held here by the model's id. The local database never holds one
 *    (services/secret-store.ts).
 *
 * Reads the environment only; no database, so anything may import it.
 */
import { KEY_PROVIDERS, PROVIDER_ENV, envKeyStatus, keyProvider, type KeyProvider } from './provider-keys.js';

const customModelKeys = new Map<string, string>();

export interface LocalKeyChanges {
  /** By provider (any name `keyProvider` knows): the key, or null (or '') to take it away. */
  providers?: Record<string, string | null>;
  /** By custom model id: the key, or null to take it away. */
  customModels?: Record<string, string | null>;
}

/** The names that were not providers the helper knows (nothing is changed for them). */
export function applyLocalKeys(changes: LocalKeyChanges, env: NodeJS.ProcessEnv = process.env): { unknownProviders: string[] } {
  const unknownProviders: string[] = [];
  for (const [name, value] of Object.entries(changes.providers ?? {})) {
    const provider = keyProvider(name);
    if (!provider) { unknownProviders.push(name); continue; }
    const key = typeof value === 'string' ? value.trim() : '';
    for (const variable of PROVIDER_ENV[provider]) {
      if (key) env[variable] = key; else delete env[variable];
    }
  }
  for (const [id, value] of Object.entries(changes.customModels ?? {})) {
    const key = typeof value === 'string' ? value.trim() : '';
    if (key) customModelKeys.set(id, key); else customModelKeys.delete(id);
  }
  return { unknownProviders };
}

/** A custom model's key as the app handed it over, or ''. */
export function localCustomModelKey(id: string): string {
  return customModelKeys.get(id) ?? '';
}

/** Which keys the helper holds: names and ids, never a key. */
export function localKeysStatus(env: NodeJS.ProcessEnv = process.env): { providerKeys: Record<KeyProvider, boolean>; customModels: string[] } {
  return { providerKeys: envKeyStatus(env), customModels: [...customModelKeys.keys()].sort() };
}

/** For tests. */
export function forgetLocalKeys(env: NodeJS.ProcessEnv = process.env): void {
  customModelKeys.clear();
  for (const provider of KEY_PROVIDERS) for (const variable of PROVIDER_ENV[provider]) delete env[variable];
}
