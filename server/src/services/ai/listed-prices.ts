/**
 * What the services' own price lists say, for the register (lib/model-registry.ts,
 * `effectivePrice`): fal's pricing list (`fal-api`, cached by services/ai/fal-pricing.ts) and
 * OpenRouter's model list (`openrouter-api`, the discovery cache in model-discovery.ts). Only
 * what is cached is read: asking for a price never sends a request.
 */
import type { ListedPrice, PriceList, PriceLookup } from '../../lib/model-registry.js';
import { cachedFalListedPrice } from './fal-pricing.js';
import { getDiscoveryCache, type DiscoveredModel } from './model-discovery.js';

/**
 * A discovered model's price as its list states it: fal's unit price and unit, or OpenRouter's
 * price per image. A token price is not a price of a picture: OpenRouter's `prompt` and
 * `completion` are never read as one.
 */
export function discoveredListedPrice(model: Pick<DiscoveredModel, 'provider' | 'pricing'>, fetchedAt: string | null): ListedPrice | null {
  if (!fetchedAt || !model.pricing) return null;
  const { unitPrice, unit, image } = model.pricing;
  if (model.provider === 'fal' && typeof unitPrice === 'number' && unit) return { unitPrice, unit, fetchedAt };
  if (typeof image === 'number' && image > 0) return { unitPrice: image, unit: 'image', fetchedAt };
  return null;
}

/** The list a discovered model's provider publishes, if any. */
export function priceListOf(provider: string): PriceList | null {
  return provider === 'fal' ? 'fal-api' : provider === 'openrouter' ? 'openrouter-api' : null;
}

export const lookupListedPrice: PriceLookup = (list, modelId) => {
  if (list === 'fal-api') {
    const cached = cachedFalListedPrice(modelId);
    if (cached) return cached;
  }
  const cache = getDiscoveryCache();
  const provider = list === 'fal-api' ? 'fal' : 'openrouter';
  const found = cache?.models.find((m) => m.id === modelId && m.provider === provider);
  return found ? discoveredListedPrice(found, cache?.fetchedAt ?? null) : null;
};
