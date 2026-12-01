/**
 * The text services of the common text interface (services/llm.ts): how Flimmer talks to each.
 * The register (lib/model-registry.json) says what each service is, whose key it runs on,
 * whether it has answered a real call and its terms; this table says how a request is made.
 *
 * Built from the provider rules and the readings in the providers' published documentation
 * (2026-11-16, the provider's own pages), the same three forms Glimmer and Jämmer built:
 *
 *  - Chat Completions (`POST <base>/chat/completions`): OpenRouter and OpenAI as before, Google's
 *    Gemini API through its OpenAI-compatible route ("still in beta" in Google's own words; no
 *    JSON mode is sent there), Berget and Grunden (both OpenAI-compatible; Grunden's models
 *    reason at full depth unless told otherwise, so `reasoning_effort: "low"` is sent).
 *  - Responses (`POST <base>/responses`): xAI, whose function-calling page shows only this form.
 *    OpenAI's newest models take tool calls only this way too: a register model of OpenAI's can
 *    name `responses` (none does yet). xAI's pages name no stream events, so its answer arrives
 *    whole.
 *  - Anthropic Messages (`POST <base>/messages`): no temperature (refused on the newest models),
 *    no JSON mode (the prompt asks for JSON), the system prompt at the top.
 *  - Ollama's own chat (`POST http://127.0.0.1:11434/api/chat`): local mode only, no key; its
 *    OpenAI-style route cannot set the context size, so the request states it.
 *
 * What a provider's pages do not show is not sent. None of these but OpenRouter has answered a
 * real call from Flimmer (the register's `tried`); they say so where their key is entered.
 */
import type { KeyedProvider } from '../../lib/provider-hosts.js';

export type TextProviderId = 'openrouter' | 'openai' | 'anthropic' | 'xai' | 'google' | 'berget' | 'grunden' | 'ollama';
export type TextAdapter = 'chat' | 'responses' | 'anthropic' | 'ollama';

export interface TextProvider {
  id: TextProviderId;
  /** Shown in errors ("OpenRouter"). */
  title: string;
  adapter: TextAdapter;
  /** The API's base address; requests go to `<base>/<path>`. */
  base: string;
  /** The provider whose key is sent (lib/provider-hosts.ts); null: no key (a local server). */
  keyed: KeyedProvider | null;
  /** Whether the documented form streams (`stream: true`) and how. */
  streams: boolean;
  /** Whether `temperature` is sent. */
  temperature: boolean;
  /** Whether `response_format: {type: "json_object"}` (or Ollama's `format: "json"`) is sent. */
  jsonMode: boolean;
  /** Extra fields of every request body. */
  extraBody?: Record<string, unknown>;
  /** Extra headers that are not a key. */
  extraHeaders?: Record<string, string>;
  /** Offered only in local mode. */
  localOnly?: boolean;
}

export const TEXT_PROVIDERS: Readonly<Record<TextProviderId, TextProvider>> = Object.freeze({
  openrouter: {
    id: 'openrouter', title: 'OpenRouter', adapter: 'chat', base: 'https://openrouter.ai/api/v1', keyed: 'openrouter',
    streams: true, temperature: true, jsonMode: true,
    extraHeaders: { 'HTTP-Referer': 'https://flimmer.brattoo.com', 'X-Title': 'Flimmer' },
  },
  openai: {
    id: 'openai', title: 'OpenAI', adapter: 'chat', base: 'https://api.openai.com/v1', keyed: 'openai',
    streams: true, temperature: true, jsonMode: true,
  },
  anthropic: {
    id: 'anthropic', title: 'Anthropic', adapter: 'anthropic', base: 'https://api.anthropic.com/v1', keyed: 'anthropic',
    // The version Glimmer's reading of the Messages API used (2026-11-16).
    streams: true, temperature: false, jsonMode: false, extraHeaders: { 'anthropic-version': '2026-10-21' },
  },
  xai: {
    id: 'xai', title: 'xAI', adapter: 'responses', base: 'https://api.x.ai/v1', keyed: 'xai',
    streams: false, temperature: false, jsonMode: false,
  },
  google: {
    id: 'google', title: 'Google', adapter: 'chat', base: 'https://generativelanguage.googleapis.com/v1beta/openai', keyed: 'google',
    streams: true, temperature: true, jsonMode: false,
  },
  berget: {
    id: 'berget', title: 'Berget', adapter: 'chat', base: 'https://api.berget.ai/v1', keyed: 'berget',
    streams: true, temperature: true, jsonMode: true,
  },
  grunden: {
    id: 'grunden', title: 'Grunden', adapter: 'chat', base: 'https://api.grunden.ai/v1', keyed: 'grunden',
    streams: true, temperature: true, jsonMode: false, extraBody: { reasoning_effort: 'low' },
  },
  ollama: {
    id: 'ollama', title: 'Ollama', adapter: 'ollama', base: 'http://127.0.0.1:11434', keyed: null,
    streams: false, temperature: true, jsonMode: true, localOnly: true,
  },
});

export const TEXT_PROVIDER_IDS = Object.keys(TEXT_PROVIDERS) as TextProviderId[];

export function isTextProvider(name: string): name is TextProviderId {
  return Object.prototype.hasOwnProperty.call(TEXT_PROVIDERS, name);
}

/**
 * A model as a workspace setting names it: `<provider>:<model id>` (`anthropic:…`,
 * `berget:zai-org/…`), or a plain id from before the providers came, which runs where it ran
 * before (OpenRouter, or OpenAI when the server says `LLM_PROVIDER=openai`). An OpenRouter id
 * (`google/gemini-2.5-flash`, `…:free`) never starts with a provider and a colon.
 */
export function parseModelRef(ref: string): { provider: TextProviderId | null; model: string } {
  const match = /^([a-z]+):(.+)$/.exec(ref.trim());
  if (match && isTextProvider(match[1])) return { provider: match[1], model: match[2] };
  return { provider: null, model: ref.trim() };
}

export function modelRef(provider: TextProviderId, model: string): string {
  return `${provider}:${model}`;
}
