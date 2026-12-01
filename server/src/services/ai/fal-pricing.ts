import { plog } from '../../lib/provider-log.js';
import { providerFetch } from '../../lib/provider-hosts.js';
/**
 * fal.ai pricing — fetched from their API at https://api.fal.ai/v1/models/pricing
 * Prices are cached in memory and refreshed when models change.
 */

export interface FalModelPrice {
  endpointId: string;
  unitPrice: number;
  unit: string; // 'image', 'video', 'second', etc.
  currency: string;
  /** When fal's list said it (ISO 8601): the date of the price (lib/model-registry.ts). */
  fetchedAt: string;
}

// In-memory cache: endpoint_id -> pricing
const priceCache = new Map<string, FalModelPrice>();
let cacheTimestamp = 0;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Fetch pricing for specific endpoint IDs from fal.ai's API.
 */
async function fetchPricing(apiKey: string, endpointIds: string[]): Promise<FalModelPrice[]> {
  if (endpointIds.length === 0) return [];

  const params = new URLSearchParams();
  for (const id of endpointIds.slice(0, 50)) {
    params.append('endpoint_id', id);
  }

  try {
    const res = await providerFetch('fal', apiKey, `https://api.fal.ai/v1/models/pricing?${params}`);

    if (!res.ok) {
      plog.error(`[fal-pricing] API error: ${res.status}`);
      return [];
    }

    const data = await res.json();
    const prices: FalModelPrice[] = [];
    const fetchedAt = new Date().toISOString();

    for (const p of (data.prices || [])) {
      const price: FalModelPrice = {
        endpointId: p.endpoint_id,
        unitPrice: p.unit_price,
        unit: p.unit,
        currency: p.currency || 'USD',
        fetchedAt,
      };
      prices.push(price);
      priceCache.set(p.endpoint_id, price);
    }

    cacheTimestamp = Date.now();
    return prices;
  } catch (err) {
    plog.error('[fal-pricing] Failed to fetch:', (err as Error).message);
    return [];
  }
}

/**
 * Get pricing for a specific fal.ai model. Uses cache, fetches if needed.
 */
export async function getFalModelPricing(apiKey: string, endpointId: string): Promise<FalModelPrice | null> {
  // Check cache
  const cached = priceCache.get(endpointId);
  if (cached && Date.now() - cacheTimestamp < CACHE_TTL_MS) {
    return cached;
  }

  // Fetch fresh
  const prices = await fetchPricing(apiKey, [endpointId]);
  return prices.find(p => p.endpointId === endpointId) || null;
}

/**
 * Batch-fetch and cache pricing for multiple models at once.
 * Call this when loading models in settings to warm the cache.
 */
export async function warmPricingCache(apiKey: string, endpointIds: string[]): Promise<Map<string, FalModelPrice>> {
  // Only fetch IDs not already cached (or if cache is stale)
  const stale = Date.now() - cacheTimestamp > CACHE_TTL_MS;
  const toFetch = stale ? endpointIds : endpointIds.filter(id => !priceCache.has(id));

  if (toFetch.length > 0) {
    // Fetch in batches of 50
    for (let i = 0; i < toFetch.length; i += 50) {
      await fetchPricing(apiKey, toFetch.slice(i, i + 50));
    }
  }

  const result = new Map<string, FalModelPrice>();
  for (const id of endpointIds) {
    const p = priceCache.get(id);
    if (p) result.set(id, p);
  }
  return result;
}

/**
 * The cost of one operation by fal.ai's price for the model, or null when it cannot be said:
 * no price is known, the price is per second and the length is not known, the price is per
 * image and the number of images is not known, or the unit is one this does not know (a price
 * per megapixel or per token is not a price per generation).
 */
export function falCost(
  pricing: { unitPrice: number; unit: string } | null | undefined,
  options: { outputDurationSec?: number; imageCount?: number },
): number | null {
  if (!pricing || typeof pricing.unitPrice !== 'number' || !Number.isFinite(pricing.unitPrice) || pricing.unitPrice <= 0) return null;
  const positive = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null);
  switch (pricing.unit) {
    case 'image': {
      const count = positive(options.imageCount);
      return count === null ? null : pricing.unitPrice * count;
    }
    case 'video':
    case 'generation':
    case 'request':
      return pricing.unitPrice;
    case 'second': {
      const seconds = positive(options.outputDurationSec);
      return seconds === null ? null : pricing.unitPrice * seconds;
    }
    default:
      return null;
  }
}

/**
 * Calculate cost for a fal.ai operation using fal's price list (asked for when not cached).
 * Null when the cost cannot be said (`falCost`): it used to be 0, which was logged as a cost.
 *
 * @param apiKey - fal.ai API key for pricing lookup
 * @param modelId - The fal.ai endpoint/model ID
 */
export async function calculateFalCost(
  apiKey: string,
  modelId: string,
  options: {
    outputDurationSec?: number;
    imageCount?: number;
  },
): Promise<number | null> {
  return falCost(await getFalModelPricing(apiKey, modelId), options);
}

/**
 * fal's listed price for a model as the register reads it (lib/model-registry.ts, source
 * `fal-api`): from the cache only, never a request. Null when fal's list has not been read
 * for the model (it is read during model discovery and when a generation asks its price).
 */
export function cachedFalListedPrice(modelId: string): { unitPrice: number; unit: string; currency: string; fetchedAt: string } | null {
  const p = priceCache.get(modelId);
  return p ? { unitPrice: p.unitPrice, unit: p.unit, currency: p.currency, fetchedAt: p.fetchedAt } : null;
}

/** For tests: puts fal's answer for a model in the cache, as a read of fal's list would. */
export function rememberFalPriceForTest(price: FalModelPrice): void {
  priceCache.set(price.endpointId, price);
  cacheTimestamp = Date.now();
}

/** For tests: forgets every cached price. */
export function forgetFalPricesForTest(): void {
  priceCache.clear();
  cacheTimestamp = 0;
}

/**
 * Synchronous cost calculation using ONLY cached data (no API call).
 * Null if pricing is not cached or the cost cannot be said. Use warmPricingCache first.
 */
export function calculateFalCostSync(
  modelId: string,
  options: {
    outputDurationSec?: number;
    imageCount?: number;
  },
): number | null {
  return falCost(priceCache.get(modelId), options);
}
