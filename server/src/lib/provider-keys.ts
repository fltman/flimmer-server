/**
 * The AI providers the server holds keys for: their names, and the environment variables a
 * key can come from. Reads the environment only; no database, so anything may import it.
 *
 * A key reaches the server in one of two ways: a workspace stores it in the app (server mode
 * only; `services/workspace-keys.ts`), or it is in the environment: `.env` on a server, and in
 * local mode what the Flimmer app passes from its Keychain when it starts the helper.
 */

/**
 * The canonical provider ids, as the app and the typed `missing_key` error name them.
 * Replicate is not one since 2026-11-17: a key a workspace
 * stored for it stays in the database untouched, and nothing reads or shows it.
 * `google` is the Gemini API's key: since the common text interface (services/llm.ts,
 * 2026-11-17) it is used for text, as are `anthropic`, `xai`, `berget` and `grunden`,
 * and since 2026-11-17 for Google's own pictures
 * and films too. `hedra` is Hedra's v3 API (talking portraits; its picture model was removed 2026-11-17: the same
 * models are at OpenAI and OpenRouter, and OpenAI closes GPT Image 2 on 2027-02-10). A local model
 * server (Ollama) takes no key.
 */
export const KEY_PROVIDERS = ['openrouter', 'fal', 'openai', 'elevenlabs', 'google', 'anthropic', 'xai', 'berget', 'grunden', 'hedra'] as const;
export type KeyProvider = typeof KEY_PROVIDERS[number];

/** The variables a provider's key is read from, the first one that is set wins. */
export const PROVIDER_ENV: Record<KeyProvider, readonly string[]> = {
  openrouter: ['OPENROUTER_API_KEY'],
  fal: ['FAL_KEY', 'FAL_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  elevenlabs: ['ELEVENLABS_API_KEY'],
  google: ['GOOGLE_AI_API_KEY', 'GOOGLE_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  xai: ['XAI_API_KEY'],
  berget: ['BERGET_API_KEY'],
  grunden: ['GRUNDEN_API_KEY'],
  hedra: ['HEDRA_API_KEY'],
};

export const PROVIDER_TITLES: Record<KeyProvider, string> = {
  openrouter: 'OpenRouter',
  fal: 'Fal.ai',
  openai: 'OpenAI',
  elevenlabs: 'ElevenLabs',
  google: 'Google AI',
  anthropic: 'Anthropic',
  xai: 'xAI',
  berget: 'Berget',
  grunden: 'Grunden',
  hedra: 'Hedra',
};

/**
 * The provider a name stands for: a canonical id, a display name ("Fal.ai", "Google AI"), a
 * workspace setting ("google_ai") or the name a generation provider has or had in the
 * generation log ("fal-video" and "sora" in rows from before 2026-11-17, "veo").
 * Undefined for anything else ("custom", "comfyui", "replicate").
 */
export function keyProvider(name: string): KeyProvider | undefined {
  switch (name.toLowerCase().replace(/[^a-z]/g, '')) {
    case 'openrouter': return 'openrouter';
    case 'fal': case 'falai': case 'falvideo': return 'fal';
    case 'openai': case 'sora': return 'openai';
    case 'elevenlabs': return 'elevenlabs';
    case 'google': case 'googleai': case 'gemini': case 'veo': return 'google';
    case 'anthropic': return 'anthropic';
    case 'xai': return 'xai';
    case 'berget': case 'bergetai': return 'berget';
    case 'grunden': case 'grundenai': return 'grunden';
    case 'hedra': return 'hedra';
    default: return undefined;
  }
}

/** The provider's key from the environment, or ''. */
export function envKey(provider: KeyProvider, env: NodeJS.ProcessEnv = process.env): string {
  for (const name of PROVIDER_ENV[provider]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return '';
}

/**
 * Some providers are read under two names by different parts of the code (`FAL_KEY` and
 * `FAL_API_KEY`, `GOOGLE_AI_API_KEY` and `GOOGLE_API_KEY`). A key given under one name is
 * copied to the other, so one variable is enough. Called once by config.ts.
 */
export function mirrorProviderEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const provider of KEY_PROVIDERS) {
    const key = envKey(provider, env);
    if (!key) continue;
    for (const name of PROVIDER_ENV[provider]) if (!env[name]?.trim()) env[name] = key;
  }
}

/** Which providers have a key in the environment: names and booleans, never a key. */
export function envKeyStatus(env: NodeJS.ProcessEnv = process.env): Record<KeyProvider, boolean> {
  return Object.fromEntries(KEY_PROVIDERS.map((p) => [p, envKey(p, env) !== ''])) as Record<KeyProvider, boolean>;
}
