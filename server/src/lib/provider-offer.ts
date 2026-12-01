/**
 * WHICH PROVIDERS THIS SERVER OFFERS AT ALL (a design decision of
 * 2026-11-17). ElevenLabs only in local mode (the Flimmer app's own helper on one Mac, with the
 * user's own key from the app's Keychain): ElevenLabs' terms make a key personal, so it may not
 * be shared between the users of a server. In server mode nothing reaches ElevenLabs: not
 * voice-over, radio plays, the voice list, eleven_v4 or cloned voices; neither a workspace's
 * stored ElevenLabs key nor `ELEVENLABS_API_KEY` in the environment is used, and a request that
 * would need it is refused with 403 `provider_not_offered` and `provider: "elevenlabs"`.
 *
 * Keys a workspace stored for ElevenLabs before this are NOT deleted or changed: they stay in
 * the database untouched and unused (no migration).
 *
 * How the server knows: local mode is `FLIMMER_MODE=local`, which only the app's helper sets
 * (lib/runtime.ts, local/main.ts). It is read at each call, so a test can set either mode.
 */
import { HttpError } from './http-errors.js';

/** Providers offered only in local mode. */
export const LOCAL_ONLY_PROVIDERS: readonly string[] = Object.freeze(['elevenlabs']);

/** Local mode, read now (lib/runtime.ts reads the same variable once at start). */
export function runsStandalone(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FLIMMER_MODE === 'local';
}

/** Whether this server offers `provider` (a canonical id: `elevenlabs`, `fal` …). */
export function providerOffered(provider: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return !LOCAL_ONLY_PROVIDERS.includes(provider) || runsStandalone(env);
}

const WHY: Record<string, string> = {
  elevenlabs: 'ElevenLabs is offered only when Flimmer runs on its own on this Mac, with your own key: its terms make a key personal, and a server would share it between its users.',
};

/** 403 `provider_not_offered`: this server does not offer the provider at all. Nothing was sent. */
export class ProviderNotOfferedError extends HttpError {
  readonly provider: string;
  constructor(provider: string) {
    super(403, WHY[provider] ?? `${provider} is not offered by this server.`, 'provider_not_offered', { provider });
    this.name = 'ProviderNotOfferedError';
    this.provider = provider;
  }
}

/** Throws `ProviderNotOfferedError` unless this server offers `provider`. */
export function requireOffered(provider: string): void {
  if (!providerOffered(provider)) throw new ProviderNotOfferedError(provider);
}
