import type { Price } from '../../lib/model-registry.js';
import type { CallControl } from '../../lib/generation-cancel.js';

export type { CallControl };

export interface GenerateImageParams {
  prompt: string;
  negativePrompt?: string;
  model: string;
  width: number;
  height: number;
  seed?: number;
  numImages: number;
  referenceImageUrls?: string[];
  stylePreset?: string;
}

export interface GeneratedImage {
  url: string;
  seed?: number;
  width: number;
  height: number;
  mimeType: string;
}

export interface GenerationResult {
  images: GeneratedImage[];
  model: string;
  provider: string;
  /** What the generation cost in US$, or null when no price is known for the model (never a guess). */
  cost?: number | null;
  /** `atMost`: `cost` is Flimmer's upper bound (a price per megapixel), not what the provider said it charged. */
  costBound?: 'atMost';
  durationMs: number;
}

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  description?: string;
  maxWidth: number;
  maxHeight: number;
  supportsSeed: boolean;
  supportsNegativePrompt: boolean;
  /** How many reference pictures it takes (0: none: a reference is not offered with it). */
  referenceImages?: number;
  /** It cannot run without a reference picture. */
  referenceRequired?: boolean;
  /**
   * The price in the shared shape (lib/model-registry.ts): `{amount, currency, per, source,
   * asOf}`, or null when it is unknown. The fields below are the same price in the form an app
   * from before the register reads; a model without a known price has none of them.
   */
  price?: Price | null;
  costPerImage?: number;
  priceSource?: string;
  priceAsOf?: string | null;
  priceFetchedAt?: string;
  dimensions: { label: string; width: number; height: number }[];
}

/**
 * What one provider call runs on: the key of the workspace the request is for (or the
 * server's own, by the precedence in `services/workspace-keys.ts`). It is resolved per request
 * and passed down with the call. A provider object is shared by every workspace and never
 * keeps a key: it has no field for one.
 */
export interface CallAuth {
  readonly apiKey: string;
  /** A custom (BYOK) model: the address the call goes to and the model name sent there. */
  readonly endpoint?: { readonly baseUrl: string; readonly modelId: string };
}

export interface AIProvider {
  name: string;
  getModels(): ModelInfo[];
  /**
   * `control`: the job's cancel (lib/generation-cancel.ts): its `signal` goes with every request,
   * `sending()` is called before the first request that may be charged, and a provider with a
   * cancel of its own hands it over with `providerCancel`.
   */
  generateImage(params: GenerateImageParams, auth: CallAuth, control?: CallControl): Promise<GenerationResult>;
  /** The price in US$ from the model's own listed price; null for a model without one. Never a stand-in value. */
  estimateCost(params: GenerateImageParams): number | null;
}

// ============================================
// Video Generation Types
// ============================================

export interface GenerateVideoParams {
  prompt: string;
  model: string;
  sourceImageUrl?: string;
  width: number;
  height: number;
  duration?: number;
  motionAmount?: number;
  seed?: number;
  /**
   * Whether the clip gets sound, for a model with the choice (Veo 3's `generate_audio`); absent:
   * what Flimmer sends when nothing is asked (the register's price `call`: sound on). Its price
   * follows it ($0.20 or $0.40 a second).
   */
  generateAudio?: boolean;
  onProgress?: (progress: number, message: string) => void;
}

export interface VideoResult {
  videoUrl: string;
  width: number;
  height: number;
  duration: number;
  thumbnailUrl?: string;
}

export interface VideoModelInfo {
  id: string;
  name: string;
  provider: string;
  description?: string;
  maxDuration: number;
  defaultDuration: number;
  supportsImageToVideo: boolean;
  supportsSeed: boolean;
  /** The price in the shared shape, or null when unknown; the fields below are the same price, as in `ModelInfo`. */
  price?: Price | null;
  costPerGeneration?: number;
  costPerSecond?: number;
  priceSource?: string;
  priceAsOf?: string | null;
  priceFetchedAt?: string;
  /** The lengths the model takes (seconds), when it takes only some (lib/model-registry.ts). */
  durations?: number[];
  /** The shortest length it takes, when it is more than 1 s. */
  minDuration?: number;
  /** It cannot run without a start picture. */
  imageRequired?: boolean;
  /** Its length cannot be chosen. */
  fixedDuration?: boolean;
  /** The sound can be turned off with the request's `generateAudio` (Veo 3; absent: on). */
  audioChoice?: boolean;
  dimensions: { label: string; width: number; height: number }[];
}

export interface AIVideoProvider {
  name: string;
  getVideoModels(): VideoModelInfo[];
  /** `control`: as for `AIProvider.generateImage`. */
  generateVideo(params: GenerateVideoParams, auth: CallAuth, control?: CallControl): Promise<VideoResult>;
  /** The price in US$ from the provider's price list or the model's own listed price; null when neither says. */
  estimateVideoCost(params: GenerateVideoParams): number | null;
}
