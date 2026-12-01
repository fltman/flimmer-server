import type {
  AIProvider, CallAuth, GenerateImageParams, GenerationResult, ModelInfo,
  AIVideoProvider, GenerateVideoParams, VideoResult, VideoModelInfo,
} from './types.js';
import { FalProvider } from './fal-provider.js';
import { OpenAIProvider } from './openai-provider.js';
import { OpenRouterProvider } from './openrouter-provider.js';
import { CustomProvider } from './custom-provider.js';
import { FalVideoProvider } from './video-providers.js';
import { GoogleImageProvider } from './google-provider.js';
import { GoogleVideoProvider } from './google-video-provider.js';
import { getDiscoveryCache } from './model-discovery.js';

export type {
  AIProvider, CallAuth, GenerateImageParams, GenerationResult, ModelInfo,
  AIVideoProvider, GenerateVideoParams, VideoResult, VideoModelInfo,
};

/** Whether the calling workspace has a key for a provider (by the provider's `name`). */
export type HasKey = (providerName: string) => boolean;

/**
 * The providers and their models. One instance for the whole server, shared by every
 * workspace, and therefore without any key: each provider object is frozen when it is
 * registered, and a call gets its key as an argument (`CallAuth`), resolved for the request's
 * workspace by `services/workspace-keys.ts`. There is deliberately no `generate` here that
 * could be called without saying whose key it runs on.
 */
export class AIProviderManager {
  private providers: Map<string, AIProvider> = new Map();
  private videoProviders: Map<string, AIVideoProvider> = new Map();

  constructor() {
    this.registerProvider(new FalProvider());
    this.registerProvider(new OpenAIProvider());
    this.registerProvider(new OpenRouterProvider());
    this.registerProvider(new CustomProvider());
    this.registerProvider(new GoogleImageProvider());

    this.registerVideoProvider(new FalVideoProvider());
    this.registerVideoProvider(new GoogleVideoProvider());
  }

  private registerProvider(provider: AIProvider) {
    this.providers.set(provider.name, Object.freeze(provider));
  }

  private registerVideoProvider(provider: AIVideoProvider) {
    this.videoProviders.set(provider.name, Object.freeze(provider));
  }

  getProvider(name: string): AIProvider | undefined {
    return this.providers.get(name);
  }

  getVideoProvider(name: string): AIVideoProvider | undefined {
    return this.videoProviders.get(name);
  }

  /** Every registered provider (the source guard test walks these). */
  allProviders(): (AIProvider | AIVideoProvider)[] {
    return [...this.providers.values(), ...this.videoProviders.values()];
  }

  /** The image providers the caller has a key for. */
  providersWithKey(hasKey: HasKey): AIProvider[] {
    return Array.from(this.providers.values()).filter((p) => hasKey(p.name));
  }

  videoProvidersWithKey(hasKey: HasKey): AIVideoProvider[] {
    return Array.from(this.videoProviders.values()).filter((p) => hasKey(p.name));
  }

  /** The image models of the providers the caller has a key for. */
  modelsWithKey(hasKey: HasKey): ModelInfo[] {
    return this.providersWithKey(hasKey).flatMap((p) => p.getModels());
  }

  videoModelsWithKey(hasKey: HasKey): VideoModelInfo[] {
    return this.videoProvidersWithKey(hasKey).flatMap((p) => p.getVideoModels());
  }

  /**
   * The provider a model id belongs to. `hasKey` settles the one ambiguity: an id that two
   * providers list goes to the one the calling workspace has a key for.
   */
  findModelProvider(modelId: string, hasKey: HasKey = () => false): AIProvider | undefined {
    // 0. BYOK custom models (id form "custom/<rowId>") route to the custom provider
    if (modelId.startsWith('custom/')) {
      return this.providers.get('custom');
    }

    // 1. Check hardcoded models first. Several providers can list the same id;
    //    prefer one the
    //    workspace has a key for, since the models endpoint only advertises those.
    const listing = [...this.providers.values()].filter((p) => p.getModels().some((m) => m.id === modelId));
    const hardcoded = listing.find((p) => hasKey(p.name)) ?? listing[0];
    if (hardcoded) return hardcoded;

    // 2. Fallback: check if this is a discovered model and route to the right provider
    const cache = getDiscoveryCache();
    const discovered = cache?.models.find((m) => m.id === modelId);
    if (discovered) {
      // Fal.ai models go to fal provider
      if (discovered.provider === 'fal' || modelId.startsWith('fal-ai/')) {
        return this.providers.get('fal');
      }
      // OpenAI direct models
      if (discovered.provider === 'openai' && !modelId.includes('/')) {
        return this.providers.get('openai');
      }
      // Everything else with "org/model" format goes through OpenRouter
      const openrouter = this.providers.get('openrouter') as OpenRouterProvider | undefined;
      if (openrouter?.canHandleModel(modelId)) {
        return openrouter;
      }
    }

    // 3. Last resort: check if any provider claims it can handle this model dynamically
    const openrouter = this.providers.get('openrouter') as OpenRouterProvider | undefined;
    if (openrouter?.canHandleModel(modelId)) {
      return openrouter;
    }

    return undefined;
  }

  /**
   * The video provider that runs a model: only one that lists it (the register's models,
   * lib/model-registry.ts). A model id nobody lists has no provider, and the route refuses it
   * as unknown before a row is written or anything is sent. (A discovered fal video model used
   * to be routed to fal here and was then refused by fal's provider after the job had started;
   * a Sora or a non-fal Veo id has no provider since those were removed.)
   */
  findVideoModelProvider(modelId: string): AIVideoProvider | undefined {
    for (const provider of this.videoProviders.values()) {
      if (provider.getVideoModels().some((m) => m.id === modelId)) return provider;
    }
    return undefined;
  }

  /** Null: no price is known (an unknown model, or one without a listed price). 0 means free. */
  estimateCost(params: GenerateImageParams): number | null {
    const provider = this.findModelProvider(params.model);
    return provider?.estimateCost(params) ?? null;
  }

  estimateVideoCost(params: GenerateVideoParams): number | null {
    const provider = this.findVideoModelProvider(params.model);
    return provider?.estimateVideoCost(params) ?? null;
  }
}

// Singleton
export const aiManager = new AIProviderManager();
