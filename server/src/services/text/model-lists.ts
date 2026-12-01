/**
 * The text models of the text services that have no model in the register (Anthropic, xAI,
 * Google, Berget, Grunden), read from each service's own list endpoint (`GET <base>/models`;
 * the provider rules: "the model picker is filled from the provider's list endpoint"), so that a
 * workspace picks a model the service really has. The id a workspace stores is
 * `<provider>:<model id>` (services/text/providers.ts, `parseModelRef`).
 *
 * The forms, from the readings of 2026-11-16 (the providers' published documentation, and
 * Glimmer's `ModelCatalog.textModels`): `{data: [{id, …}]}` everywhere; Berget marks text models
 * with `model_type: "text"`, Grunden chat models with `type: "chat"`; Google's compatible route
 * names its models `models/<id>`, and the chat route takes the id without `models/`; Anthropic's
 * list has `display_name`. Each request carries the service's key to its own host only.
 */
import { providerFetch, type ProviderTransport } from '../../lib/provider-hosts.js';
import { TEXT_PROVIDERS, modelRef, type TextProviderId } from './providers.js';

export interface ListedTextModel { id: string; name: string; provider: TextProviderId; type: 'text' }

export const LISTED_TEXT_PROVIDERS = ['anthropic', 'xai', 'google', 'berget', 'grunden'] as const;
export type ListedTextProvider = typeof LISTED_TEXT_PROVIDERS[number];

export async function listTextModels(id: ListedTextProvider, key: string, transport?: ProviderTransport): Promise<ListedTextModel[]> {
  const provider = TEXT_PROVIDERS[id];
  const keyed = provider.keyed!;
  const res = await providerFetch(keyed, key, `${provider.base}/models`, { headers: { ...(provider.extraHeaders ?? {}) } }, transport);
  if (!res.ok) throw new Error(`${provider.title} models API error: ${res.status}`);
  const data = (await res.json()) as { data?: Record<string, unknown>[] };
  const out: ListedTextModel[] = [];
  for (const entry of data.data ?? []) {
    let model = typeof entry.id === 'string' ? entry.id : '';
    if (!model) continue;
    if (id === 'berget' && entry.model_type !== undefined && entry.model_type !== 'text') continue;
    if (id === 'grunden' && entry.type !== undefined && entry.type !== 'chat') continue;
    if (id === 'google') {
      model = model.replace(/^models\//, '');
      if (/embedding|imagen|veo|tts|aqa/i.test(model)) continue;
    }
    const display = typeof entry.display_name === 'string' ? entry.display_name : model;
    out.push({ id: modelRef(id, model), name: `${provider.title}: ${display}`, provider: id, type: 'text' });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
