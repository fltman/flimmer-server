/**
 * The provider tables, made from the register (lib/model-registry.ts): every image and video
 * model a provider offers, with its fixed parameters and its price as Flimmer states it now.
 * The tables are built at every call, so a price a service's list has just stated is in the
 * next answer.
 */
import { providerOffered } from '../../lib/provider-offer.js';
import { boundOf, costAt, effectivePrice, modelsOf, priceFields, registryModel, allowedDuration, SERVICES,
  type Price, type PriceBound, type PriceCall, type RegistryModel, type ServiceId } from '../../lib/model-registry.js';
import { lookupListedPrice } from './listed-prices.js';
import type { ModelInfo, VideoModelInfo } from './types.js';

/** A model's price now, and when the list that said it was read (for the older `priceFetchedAt`). */
export function priceOf(model: Pick<RegistryModel, 'id' | 'provider' | 'price'>): { price: Price | null; fetchedAt?: string } {
  const price = effectivePrice(model, lookupListedPrice);
  if (!price || model.price) return { price };
  const list = SERVICES.find((s) => s.id === model.provider)?.priceList;
  const fetchedAt = list ? lookupListedPrice(list, model.id)?.fetchedAt : undefined;
  return { price, ...(fetchedAt ? { fetchedAt } : {}) };
}

export function imageModelInfo(model: RegistryModel): ModelInfo {
  const limits = model.limits ?? {};
  const { price, fetchedAt } = priceOf(model);
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    description: model.description,
    maxWidth: limits.maxWidth ?? 1024,
    maxHeight: limits.maxHeight ?? 1024,
    supportsSeed: limits.supportsSeed ?? false,
    supportsNegativePrompt: limits.supportsNegativePrompt ?? false,
    // How many reference pictures it takes (0: none), and whether it needs one.
    referenceImages: limits.referenceImages ?? 0,
    ...(limits.referenceRequired ? { referenceRequired: true } : {}),
    ...priceFields(price, fetchedAt),
    ...(!price && model.priceUnknown ? { priceUnknown: model.priceUnknown } : {}),
    dimensions: limits.dimensions ?? [],
  } as ModelInfo;
}

export function videoModelInfo(model: RegistryModel): VideoModelInfo {
  const limits = model.limits ?? {};
  const { price, fetchedAt } = priceOf(model);
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    description: model.description,
    maxDuration: limits.maxDuration ?? 5,
    defaultDuration: limits.defaultDuration ?? 5,
    ...(limits.durations ? { durations: limits.durations } : {}),
    ...(limits.minDuration ? { minDuration: limits.minDuration } : {}),
    ...(limits.fixedDuration ? { fixedDuration: true } : {}),
    supportsImageToVideo: limits.supportsImageToVideo ?? false,
    ...(limits.imageRequired ? { imageRequired: true } : {}),
    ...(limits.audioChoice ? { audioChoice: true } : {}),
    supportsSeed: limits.supportsSeed ?? false,
    ...priceFields(price, fetchedAt),
    ...(!price && model.priceUnknown ? { priceUnknown: model.priceUnknown } : {}),
    dimensions: limits.dimensions ?? [],
  } as VideoModelInfo;
}

export function imageModels(provider: ServiceId): ModelInfo[] {
  return modelsOf('image', provider).map(imageModelInfo);
}

export function videoModels(provider: ServiceId): VideoModelInfo[] {
  return modelsOf('video', provider).map(videoModelInfo);
}

/** What an image request asks for, as far as its price goes. */
export interface ImageCall { model: string; numImages: number; width?: number; height?: number; referenceImageUrls?: string[] }

/**
 * An image request on a register model: its number of pictures, its size (a price per
 * megapixel) and its reference pictures (a price only for the call with or without them).
 * Null when its price is unknown.
 */
export function imageCost(provider: ServiceId, call: ImageCall): number | null {
  const model = registryModel(call.model, provider);
  return model ? costAt(priceOf(model).price, {
    images: call.numImages, width: call.width, height: call.height, referencePictures: call.referenceImageUrls?.length ?? 0,
  }) : null;
}

/**
 * `atMost` when an image model's price for a call is an upper bound (a price per megapixel), for the estimate's `bound` beside the amount; undefined otherwise.
 */
export function imageCostBound(modelId: string): PriceBound | undefined {
  const model = registryModel(modelId);
  return model ? boundOf(priceOf(model).price).bound : undefined;
}

/** The length a video model is asked for: the request's (at most the model's longest), else its default, as one it takes. */
export function videoLength(model: RegistryModel, requested?: number): number {
  const limits = model.limits ?? {};
  const max = limits.maxDuration ?? 5;
  const wanted = typeof requested === 'number' && requested > 0 ? Math.min(requested, max) : (limits.defaultDuration ?? 5);
  return allowedDuration(limits, wanted);
}

/**
 * A clip on a register video model, at the length that will be asked for, with the audio and
 * the resolution the request sends (`call`: absent, the price's own `call`, which is what the
 * provider sends when the request names nothing); null when unknown.
 */
export function videoCost(provider: ServiceId, modelId: string, requested?: number, call: Pick<PriceCall, 'audio' | 'resolution'> = {}): number | null {
  const model = registryModel(modelId, provider);
  if (!model || model.kind !== 'video') return null;
  return costAt(priceOf(model).price, { seconds: videoLength(model, requested), ...call });
}

/** A lip sync of `seconds` on a register model (its price per minute, or up to a length and then per second); null when unknown. */
export function lipsyncCost(modelId: string, seconds: number): number | null {
  const model = registryModel(modelId);
  if (!model || model.kind !== 'lipsync') return null;
  return costAt(priceOf(model).price, { seconds });
}

/** The resolution a talking portrait is asked for: the register's price `call` (Hedra's price follows it). */
export function portraitResolution(modelId: string): string {
  return callOf(modelId).resolution ?? '720p';
}

/**
 * A talking portrait's price: per second at the resolution asked for, for the shot's length
 * (the film is as long as the sound cut to the shot); null when the register has none.
 */
export function portraitCost(modelId: string, seconds: number): number | null {
  const model = registryModel(modelId);
  if (!model || model.kind !== 'portrait') return null;
  return costAt(priceOf(model).price, { seconds, resolution: portraitResolution(modelId) });
}

/** What the register's own call of a model sends for its price (the price's `call`), when it has one. */
export function callOf(modelId: string): { audio?: boolean; resolution?: string } {
  return registryModel(modelId)?.price?.call ?? {};
}

/**
 * The register's models of a kind that is not shown by provider (voices, talking portraits, lip sync),
 * for `GET /api/ai/models`: id, name, service, price (null: unknown) and whether it has
 * answered a real call. Listed whatever keys the workspace has: the picker says which key a
 * model needs.
 */
export function plainModels(kind: 'voice' | 'portrait' | 'lipsync'): Array<Record<string, unknown>> {
  // A provider this server does not offer (ElevenLabs in server mode) lists no model.
  return modelsOf(kind).filter((m) => providerOffered(m.provider)).map((m) => ({
    id: m.id, name: m.name, provider: m.provider, description: m.description, tried: m.tried,
    ...(m.priceNote ? { priceNote: m.priceNote } : {}),
    ...(m.price?.note ? { priceNote: m.price.note } : {}),
    ...(m.priceUnknown ? { priceUnknown: m.priceUnknown } : {}),
    ...(m.limits?.maxDuration ? { maxDuration: m.limits.maxDuration } : {}),
    ...priceFields(priceOf(m).price),
  }));
}
