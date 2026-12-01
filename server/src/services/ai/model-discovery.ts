import { plog } from '../../lib/provider-log.js';
import { providerFetch } from '../../lib/provider-hosts.js';
import { LISTED_TEXT_PROVIDERS, listTextModels } from '../text/model-lists.js';
/**
 * Dynamic model discovery — fetches available models from provider APIs.
 * OpenRouter: GET /api/v1/models (full catalog with pricing)
 * OpenAI: GET /v1/models (model list, no pricing)
 * Fal.ai: GET https://api.fal.ai/v1/models (model search with category filtering)
 */

export interface DiscoveredModel {
  id: string;
  name: string;
  provider: string;
  description?: string;
  type: 'text' | 'image' | 'video' | 'video-to-video' | 'multimodal' | 'other';
  pricing?: {
    prompt?: number;    // per 1M tokens or per second
    completion?: number;
    image?: number;     // per image
    unitPrice?: number; // raw price from provider
    unit?: string;      // 'image', 'video', 'second', etc.
  };
  contextLength?: number;
  maxOutput?: number;
}

// ============================================
// OpenRouter Discovery
// ============================================

async function discoverOpenRouterModels(apiKey: string): Promise<DiscoveredModel[]> {
  const res = await providerFetch('openrouter', apiKey, 'https://openrouter.ai/api/v1/models', {
    headers: {
      'HTTP-Referer': 'https://flimmer.brattoo.com',
      'X-Title': 'Flimmer',
    },
  });

  if (!res.ok) {
    throw new Error(`OpenRouter models API error: ${res.status}`);
  }

  const data = await res.json();
  const models: DiscoveredModel[] = [];

  for (const m of (data.data || [])) {
    // Determine type based on OpenRouter's architecture.modality field
    // Format is typically: "text->text", "text->image", "image+text->text", etc.
    let type: DiscoveredModel['type'] = 'text';
    const id = (m.id || '').toLowerCase();
    const modality = (m.architecture?.modality || '').toLowerCase();
    const inputModality = (m.architecture?.input_modalities || []).map((s: string) => s.toLowerCase());
    const outputModality = (m.architecture?.output_modalities || []).map((s: string) => s.toLowerCase());

    // Categorize by OUTPUT capability (not input).
    // A vision model that accepts images but outputs text is still a "text" model.
    // Only models that generate images/video as output are "image"/"video"/"multimodal".

    if (outputModality.length > 0) {
      const outputsImage = outputModality.includes('image');
      const outputsText = outputModality.includes('text');
      const outputsVideo = outputModality.includes('video');
      if (outputsVideo) {
        type = 'video';
      } else if (outputsImage && outputsText) {
        type = 'multimodal';
      } else if (outputsImage && !outputsText) {
        type = 'image';
      } else {
        type = 'text';
      }
    } else if (modality.includes('->image') && modality.includes('->text')) {
      type = 'multimodal';
    } else if (modality.includes('->image') && !modality.includes('->text')) {
      type = 'image';
    } else if (modality.includes('->video')) {
      type = 'video';
    } else {
      // Fallback: ID-based detection only for dedicated image/video models
      if (id.includes('flux') || id.includes('dall-e') || id.includes('imagen') || id.includes('sdxl') || id.includes('stable-diffusion')) {
        type = 'image';
      } else if (id.includes('sora') || id.includes('veo') || id.includes('kling')) {
        type = 'video';
      }
    }

    models.push({
      id: m.id,
      name: m.name || m.id,
      provider: 'openrouter',
      description: m.description?.substring(0, 200),
      type,
      pricing: m.pricing ? {
        prompt: parseFloat(m.pricing.prompt) || undefined,
        completion: parseFloat(m.pricing.completion) || undefined,
        image: parseFloat(m.pricing.image) || undefined,
      } : undefined,
      contextLength: m.context_length,
      maxOutput: m.top_provider?.max_completion_tokens,
    });
  }

  return models;
}

// ============================================
// OpenAI Discovery
// ============================================

async function discoverOpenAIModels(apiKey: string): Promise<DiscoveredModel[]> {
  const res = await providerFetch('openai', apiKey, 'https://api.openai.com/v1/models');

  if (!res.ok) {
    throw new Error(`OpenAI models API error: ${res.status}`);
  }

  const data = await res.json();
  const models: DiscoveredModel[] = [];

  for (const m of (data.data || [])) {
    const id = (m.id || '').toLowerCase();

    // Filter to relevant models only
    if (!id.includes('gpt') && !id.includes('dall-e') && !id.includes('image') && !id.includes('sora') && !id.includes('o1') && !id.includes('o3') && !id.includes('o4')) {
      continue;
    }

    // Categorize by output: dall-e/image -> image output, sora -> video output
    // GPT-4o/vision accept image input but only output text — they are text models
    let type: DiscoveredModel['type'] = 'text';
    if (id.includes('dall-e') || (id.includes('image') && !id.includes('gpt'))) type = 'image';
    else if (id.includes('sora')) type = 'video';

    models.push({
      // A text model is named with its service (`openai:<id>`, services/text/providers.ts), so
      // that a workspace that chooses it runs on OpenAI whatever other keys it has.
      id: type === 'text' ? `openai:${m.id}` : m.id,
      name: type === 'text' ? `OpenAI: ${m.id}` : m.id,
      provider: 'openai',
      type,
    });
  }

  return models;
}

// ============================================
// Fal.ai Dynamic Discovery
// ============================================

function categorizeFalModel(endpointId: string, category: string): DiscoveredModel['type'] {
  const cat = (category || '').toLowerCase();
  const id = endpointId.toLowerCase();
  // Video-to-video / lipsync models
  if (cat === 'video-to-video' || id.includes('lipsync') || id.includes('lip-sync') || id.includes('heygen') || id.includes('sync-lipsync') || id.includes('latentsync') || id.includes('video-to-video')) return 'video-to-video';
  if (cat.includes('image-to-video') || cat.includes('text-to-video')) return 'video';
  if (cat.includes('text-to-image') || cat.includes('image')) return 'image';
  if (cat.includes('text') || cat.includes('llm')) return 'text';
  // Fallback: check endpoint ID
  if (id.includes('video') || id.includes('veo') || id.includes('kling') || id.includes('sora') || id.includes('luma') || id.includes('wan') || id.includes('minimax') || id.includes('pixverse') || id.includes('ltx') || id.includes('hunyuan-video') || id.includes('mochi') || id.includes('ovi')) return 'video';
  if (id.includes('flux') || id.includes('dall-e') || id.includes('stable-diffusion') || id.includes('sdxl') || id.includes('imagen') || id.includes('seedream')) return 'image';
  return 'other';
}

async function discoverFalModels(apiKey: string): Promise<DiscoveredModel[]> {
  const models: DiscoveredModel[] = [];
  const categories = ['text-to-image', 'image-to-video', 'text-to-video', 'video-to-video'];

  for (const category of categories) {
    let cursor: string | null = null;
    let pages = 0;
    do {
      const params = new URLSearchParams({ category, status: 'active', limit: '100' });
      if (cursor) params.set('cursor', cursor);

      const res = await providerFetch('fal', apiKey, `https://api.fal.ai/v1/models?${params}`);

      if (!res.ok) {
        plog.error(`Fal.ai models API error for ${category}: ${res.status}`);
        break;
      }

      const data = await res.json();
      for (const m of (data.models || [])) {
        const endpointId = m.endpoint_id;
        if (!endpointId) continue;
        const meta = m.metadata || {};
        const type = categorizeFalModel(endpointId, meta.category || category);

        models.push({
          id: endpointId,
          name: meta.display_name || endpointId.replace('fal-ai/', ''),
          provider: 'fal',
          description: meta.description?.substring(0, 200),
          type,
        });
      }

      cursor = data.next_cursor || null;
      pages++;
    } while (cursor && pages < 5); // safety limit on pagination
  }

  // Warm pricing cache for all discovered fal models
  if (models.length > 0) {
    const { warmPricingCache } = await import('./fal-pricing.js');
    const ids = models.map(m => m.id);
    const prices = await warmPricingCache(apiKey, ids);
    // Attach pricing to discovered models
    for (const model of models) {
      const p = prices.get(model.id);
      if (p) {
        model.pricing = {
          unitPrice: p.unitPrice,
          unit: p.unit,
          image: p.unit === 'image' ? p.unitPrice : undefined,
          prompt: p.unit === 'second' ? p.unitPrice : undefined,
        };
      }
    }
  }

  return models;
}

// ============================================
// Main Discovery Function
// ============================================

export interface DiscoveryOptions {
  providers?: string[];
  type?: DiscoveredModel['type'];
  search?: string;
}

export async function discoverModels(
  apiKeys: Record<string, string>,
  options: DiscoveryOptions = {},
): Promise<DiscoveredModel[]> {
  const { providers, type, search } = options;
  const allModels: DiscoveredModel[] = [];
  const errors: { provider: string; error: string }[] = [];

  const shouldInclude = (p: string) => !providers || providers.includes(p);

  // Fetch from all configured providers in parallel
  const tasks: Promise<void>[] = [];

  if (shouldInclude('openrouter') && apiKeys.openrouter) {
    tasks.push(
      discoverOpenRouterModels(apiKeys.openrouter)
        .then((models) => { allModels.push(...models); })
        .catch((err) => { errors.push({ provider: 'openrouter', error: err.message }); })
    );
  }

  if (shouldInclude('openai') && apiKeys.openai) {
    tasks.push(
      discoverOpenAIModels(apiKeys.openai)
        .then((models) => { allModels.push(...models); })
        .catch((err) => { errors.push({ provider: 'openai', error: err.message }); })
    );
  }

  // The text services whose models come from their own list endpoint (services/text/model-lists.ts).
  for (const id of LISTED_TEXT_PROVIDERS) {
    if (!shouldInclude(id) || !apiKeys[id]) continue;
    tasks.push(
      listTextModels(id, apiKeys[id])
        .then((models) => { allModels.push(...models); })
        .catch((err) => { errors.push({ provider: id, error: err.message }); })
    );
  }

  if (shouldInclude('fal') && apiKeys.fal) {
    tasks.push(
      discoverFalModels(apiKeys.fal)
        .then((models) => { allModels.push(...models); })
        .catch((err) => { errors.push({ provider: 'fal', error: err.message }); })
    );
  }

  await Promise.all(tasks);

  // Filter by type
  let filtered = allModels;
  if (type) {
    filtered = filtered.filter((m) => m.type === type);
  }

  // Filter by search
  if (search) {
    const q = search.toLowerCase();
    filtered = filtered.filter((m) =>
      m.id.toLowerCase().includes(q) ||
      m.name.toLowerCase().includes(q) ||
      (m.description || '').toLowerCase().includes(q)
    );
  }

  // Update module-level cache with unfiltered results
  if (!type && !search && !providers) {
    _discoveryCache = allModels;
    _discoveryCacheAt = new Date();
  }

  return filtered;
}

// Module-level cache of all discovered models (set after a full discovery)
let _discoveryCache: DiscoveredModel[] | null = null;
/** When that discovery read the providers' lists: the date of every price in it. */
let _discoveryCacheAt: Date | null = null;

/** Get the cached discovered models (null if no discovery has run yet) */
export function getDiscoveryCache(): { models: DiscoveredModel[]; fetchedAt: string | null } | null {
  if (!_discoveryCache) return null;
  return { models: _discoveryCache, fetchedAt: _discoveryCacheAt?.toISOString() ?? null };
}
