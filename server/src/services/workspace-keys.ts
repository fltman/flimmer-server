/**
 * Whose key a provider call runs on. This file is the one place that decides it.
 *
 * THE RULES
 *
 * 1. A call that a workspace asks for (an image, a video, lip sync, upscaling, a quick action,
 *    the voice list, voice-over, a radio play, the model lists) runs on
 *      a. the key that workspace has stored for the provider (services/secret-store.ts; server
 *         mode only, a local helper refuses to store one), else
 *      b. the server's own key for the provider from the environment (`.env` on a server; in
 *         local mode the keys the Flimmer app passes from its Keychain), else
 *      c. nothing: the request is refused with the typed 400 `missing_key`
 *         (`MissingApiKeyError`), before a row is written or anything is sent.
 *    Never on another workspace's key. The same for every provider in `KEY_PROVIDERS`.
 * 2. A custom (BYOK) model runs on the key registered with that model, and only for the
 *    workspace the model belongs to. No fallback.
 * 3. Text by a language model (the Copilot, the AI writer, the dramaturg, the screenplay tools,
 *    the analyses and the picture descriptions) follows rule 1 too since 2026-11-17, for every
 *    text service (OpenRouter, OpenAI, Anthropic, xAI, Google, Berget, Grunden): the common text
 *    interface (services/llm.ts) asks `providerKey` for the request's workspace. The Copilot's
 *    listening alone runs on the server's own key (its consent names who pays:
 *    services/audio-consent.ts). A local model server takes no key.
 * 4. The AUTOMATIC image analysis (AUTO_ANALYZE_UPLOADS=true, services/vision-analyze.ts
 *    `autoAnalysisKey`) runs on the server's own key. A workspace's own key is used for it only
 *    when the workspace's owner or an administrator turned on "Använd vår nyckel för automatisk
 *    bildanalys" (`auto_analyze_workspace_pays` in workspace_settings, off by default) and the workspace
 *    has a key of its own stored for the service. With neither key nothing is analysed and
 *    nothing is charged. Analysis a user asks for ("Analysera") follows rule 1.

 * HOW A KEY TRAVELS
 *
 * The key is resolved here for the request's workspace and returned to the caller, which passes
 * it down with the call (`CallAuth`, or a plain argument). It is never put on anything that
 * outlives the request or that another workspace can reach: the provider objects in
 * `services/ai` are shared by all workspaces, are frozen, and have no field for a key. A job
 * that runs for minutes (a video that is polled for) keeps the key it started with in its own
 * closure. `test/provider-key-scope.test.ts` runs two workspaces' calls interleaved against a
 * fake provider and checks the key on every request; `test/provider-key-guard.test.ts` fails
 * if key state on a shared object comes back.
 */
import { providerOffered, requireOffered } from '../lib/provider-offer.js';
import { KEY_PROVIDERS, envKey, keyProvider, type KeyProvider } from '../lib/provider-keys.js';
import { HttpError, MissingApiKeyError } from '../lib/http-errors.js';
import type { SecretUnreadableError } from '../lib/secret-box.js';
import { customModelCall, readWorkspaceKeys } from './secret-store.js';
import { aiManager, type AIProvider, type AIVideoProvider, type CallAuth, type HasKey } from './ai/index.js';

/**
 * The keys a workspace has stored itself (rule 1a), by provider, read through the one place
 * that reads a stored secret (services/secret-store.ts). A stored key that cannot be read
 * (sealed with another encryption key) is in `unreadable`, NOT absent: the workspace has a
 * key, and a call must not quietly run on the server's own instead.
 */
async function storedKeys(workspaceId: string | undefined): Promise<{ keys: Partial<Record<KeyProvider, string>>; unreadable: Partial<Record<KeyProvider, SecretUnreadableError>> }> {
  const keys: Partial<Record<KeyProvider, string>> = {};
  const unreadable: Partial<Record<KeyProvider, SecretUnreadableError>> = {};
  for (const [name, read] of await readWorkspaceKeys(workspaceId)) {
    // The setting is named after the provider as the settings route knows it ("google_ai").
    const provider = keyProvider(name);
    if (!provider) continue;
    if ('unreadable' in read) unreadable[provider] = read.unreadable;
    else if (read.value.trim()) keys[provider] = read.value.trim();
  }
  return { keys, unreadable };
}

/**
 * Every provider's key for one workspace, by rule 1: its own, else the environment's, else ''.
 * A provider whose stored key cannot be read is '' here (never the environment's key): this
 * is for the lists, which then leave that provider's part out. A CALL asks `providerKey`,
 * which refuses with the reason. The result belongs to the request that asked for it.
 */
export async function workspaceKeys(workspaceId: string | undefined): Promise<Record<KeyProvider, string>> {
  const stored = await storedKeys(workspaceId);
  // A provider this server does not offer has no key here (its stored one stays, unused).
  return Object.fromEntries(KEY_PROVIDERS.map((p) => [p, !providerOffered(p) || stored.unreadable[p] ? '' : stored.keys[p] || envKey(p)])) as Record<KeyProvider, string>;
}

/**
 * One provider's key for a workspace by rule 1, or '' when there is none. `name` in any form
 * `keyProvider` knows. Throws `SecretUnreadableError` (500 `secret_unreadable`) when the
 * workspace's stored key cannot be read: nothing is sent, and no other key is used.
 */
export async function providerKey(workspaceId: string | undefined, name: string): Promise<string> {
  const provider = keyProvider(name);
  if (!provider) return '';
  // Not offered here (ElevenLabs in server mode): refused by name, before any key is read.
  requireOffered(provider);
  const stored = await storedKeys(workspaceId);
  if (stored.unreadable[provider]) throw stored.unreadable[provider];
  return stored.keys[provider] || envKey(provider);
}

/**
 * Whether the workspace has stored a key of its own for the provider (rule 1a), readable or
 * not: never the environment's. For rule 4, where a stored key is used only by choice.
 */
export async function hasStoredKey(workspaceId: string | undefined, name: string): Promise<boolean> {
  const provider = keyProvider(name);
  if (!provider) return false;
  const stored = await storedKeys(workspaceId);
  return Boolean(stored.keys[provider] || stored.unreadable[provider]);
}

/** The same, or the typed `missing_key` refusal (rule 1c). */
export async function requireProviderKey(workspaceId: string | undefined, name: string): Promise<string> {
  const key = await providerKey(workspaceId, name);
  if (!key) throw new MissingApiKeyError(name);
  return key;
}

/**
 * "Does this workspace have a key for the provider called…", for the model lists and for
 * routing a model id. A stored key that cannot be read counts as a key: the model is routed to
 * its provider, and the call then says why it cannot run (`secret_unreadable`).
 */
export async function keyCheck(workspaceId: string | undefined): Promise<HasKey> {
  const stored = await storedKeys(workspaceId);
  return (providerName) => {
    const provider = keyProvider(providerName);
    if (provider && !providerOffered(provider)) return false;
    return provider ? !!stored.unreadable[provider] || !!(stored.keys[provider] || envKey(provider)) : false;
  };
}

/** An image call that is ready to be made: the provider, and what this workspace's call runs on. */
export interface ImageCall { provider: AIProvider; auth: CallAuth }
export interface VideoCall { provider: AIVideoProvider; auth: CallAuth }

/**
 * Resolves an image model for a workspace. Undefined for a model nobody provides; the typed
 * `missing_key` refusal when the workspace has no key for its provider; 400 for a custom model
 * that is not this workspace's.
 */
export async function resolveImageCall(workspaceId: string, modelId: string): Promise<ImageCall | undefined> {
  const hasKey = await keyCheck(workspaceId);
  const provider = aiManager.findModelProvider(modelId, hasKey);
  if (!provider) return undefined;
  if (provider.name === 'custom') {
    // Rule 2: the model's own key, and only when the model is this workspace's. The key is
    // read by the one place that reads a stored secret; one that cannot be read is refused there.
    const model = await customModelCall(workspaceId, modelId.slice('custom/'.length));
    if (!model) throw new HttpError(400, `Custom model not found: ${modelId}`, 'unknown_model', { model: modelId });
    if (!model.apiKey) throw new MissingApiKeyError('custom');
    return { provider, auth: { apiKey: model.apiKey, endpoint: { baseUrl: model.baseUrl, modelId: model.modelId } } };
  }
  return { provider, auth: { apiKey: await requireProviderKey(workspaceId, provider.name) } };
}

/** Resolves a video model for a workspace; as `resolveImageCall`. */
export async function resolveVideoCall(workspaceId: string, modelId: string): Promise<VideoCall | undefined> {
  const provider = aiManager.findVideoModelProvider(modelId);
  if (!provider) return undefined;
  return { provider, auth: { apiKey: await requireProviderKey(workspaceId, provider.name) } };
}
