import type { AIProvider, CallAuth, CallControl, GenerateImageParams, GenerationResult, ModelInfo } from './types.js';

import { costAt, priceFields } from '../../lib/model-registry.js';
import { imageModels } from './registry-models.js';
import { resolveImageUrl } from './resolve-url.js';
import { MissingApiKeyError, ProviderError } from '../../lib/http-errors.js';
import { plog, redact } from '../../lib/provider-log.js';
import { providerFetch } from '../../lib/provider-hosts.js';
import { nearestAspectRatio } from './aspect.js';

// The register's OpenRouter image models (lib/model-registry.ts), and every other image model
// here, go through OpenRouter's chat completions API with picture output: `modalities:
// ["image", "text"]` and `image_config: {aspect_ratio}` in the request, the pictures in
// `choices[].message.images[].image_url.url` (a data URL or an address) in the answer
// (OpenRouter's API reference, `ChatRequest.modalities`, `ImageConfig`, `ChatAssistantImages`;
// the providers' documentation, read 2026-11-16). Until 2026-11-17 no
// `modalities` was sent (whether a model then returns a picture is not documented), a `generation_config` that is in no reference was, and models with a FLUX, SDXL or
// DALL-E id went to `/api/v1/images/generations`, a path OpenRouter does not document. The two Gemini 2.0 experimental ids have text output only and no endpoint at
// OpenRouter: they are not offered.

/**
 * Parse OPENROUTER_EXTRA_MODELS env var to add custom models.
 * Format: comma-separated "modelId:displayName:costPerImage" entries (an entry without a
 * price has an unknown price)
 * e.g. "google/imagen-3:Imagen 3:0.03,openai/dall-e-4:DALL-E 4:0.10"
 *
 * Every one goes through chat completions with picture output, as the register's do.
 */
function parseExtraModels(): ModelInfo[] {
  const envVal = process.env.OPENROUTER_EXTRA_MODELS;
  if (!envVal) return [];

  return envVal.split(',').map((entry) => {
    const [id, name, costStr] = entry.trim().split(':');
    if (!id) return null;
    // No price given for the entry: the model has none (it used to get 0.04).
    const parsed = parseFloat(costStr);
    const cost = Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;

    return {
      id,
      name: name || id,
      provider: 'openrouter',
      maxWidth: 1024,
      maxHeight: 1024,
      supportsSeed: false,
      supportsNegativePrompt: false,
      // The operator's own entry: a known price with the environment as its source and no date.
      ...priceFields(cost === undefined ? null : { amount: cost, currency: 'USD', per: 'image', source: 'environment', asOf: null }),
      dimensions: [
        { label: '1:1', width: 1024, height: 1024 },
        { label: '16:9', width: 1344, height: 768 },
        { label: '9:16', width: 768, height: 1344 },
      ],
    } as ModelInfo;
  }).filter(Boolean) as ModelInfo[];
}

export class OpenRouterProvider implements AIProvider {
  readonly name = 'openrouter';
  private readonly extra: readonly ModelInfo[];

  constructor() {
    this.extra = parseExtraModels();
  }

  /** The register's models (with OpenRouter's listed prices, read now) and the operator's extra ones. */
  private get models(): ModelInfo[] {
    return [...imageModels('openrouter'), ...this.extra];
  }

  getModels(): ModelInfo[] {
    return [...this.models];
  }

  /**
   * Check if this provider can handle a given model ID.
   * Returns true for hardcoded models AND for any OpenRouter-style model ID
   * (contains a slash and isn't a fal-ai model).
   */
  canHandleModel(modelId: string): boolean {
    // Hardcoded models always match
    if (this.models.some((m) => m.id === modelId)) return true;
    // Any "org/model" format that isn't fal-ai is an OpenRouter model
    if (modelId.includes('/') && !modelId.startsWith('fal-ai/')) return true;
    return false;
  }

  estimateCost(params: GenerateImageParams): number | null {
    // The register's model at OpenRouter's listed price, or the operator's own entry; else unknown.
    const model = this.models.find((m) => m.id === params.model);
    return costAt(model?.price ?? null, { images: params.numImages });
  }

  async generateImage(params: GenerateImageParams, auth: CallAuth, control?: CallControl): Promise<GenerationResult> {
    const { apiKey } = auth;
    if (!apiKey) throw new MissingApiKeyError('OpenRouter');
    return this.generateViaChatCompletions(params, apiKey, control);
  }

  private async generateViaChatCompletions(params: GenerateImageParams, apiKey: string, control?: CallControl): Promise<GenerationResult> {
    const start = Date.now();

    // Chat completions API doesn't support numImages — make N parallel calls
    const numCalls = params.numImages;
    const singleParams = { ...params, numImages: 1 };
    const calls = Array.from({ length: numCalls }, () => this.singleChatCompletion(singleParams, apiKey, control));
    const results = await Promise.all(calls);

    const durationMs = Date.now() - start;
    const allImages = results.flatMap((r) => r.images);

    if (allImages.length === 0) {
      // What the model said instead, from THIS call's answers (never kept on the provider,
      // which every workspace shares).
      const textResp = results.map((r) => r.text).find(Boolean) || '';
      plog.log('[OpenRouter] No images. _lastTextResponse length:', textResp.length, 'content:', textResp.slice(0, 200));
      throw new ProviderError('openrouter', textResp
        ? `OpenRouter answered without a picture. The model said: "${redact(textResp)}"`
        : 'OpenRouter answered without a picture: the model sent no text either. It may have refused the prompt, or it may not make pictures.');
    }

    return {
      images: allImages,
      model: params.model,
      provider: 'openrouter',
      cost: this.estimateCost(params),
      durationMs,
    };
  }

  /** Single chat completion call that returns one image */
  private async singleChatCompletion(params: GenerateImageParams, apiKey: string, control?: CallControl): Promise<{ images: { url: string; width: number; height: number; mimeType: string }[]; text: string }> {
    // Build aspect/size hint so the model generates the right dimensions
    const ratio = params.width && params.height && params.width !== params.height
      ? `${params.width}:${params.height}`
      : '1:1';
    const aspectHint = params.width !== params.height
      ? ` Generate this as a ${ratio} aspect ratio ${params.width > params.height ? 'landscape' : 'portrait'} image (${params.width}x${params.height}px).`
      : '';

    // Build message content — include reference images as multimodal parts if provided
    let content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    if (params.referenceImageUrls && params.referenceImageUrls.length > 0) {
      // Convert local URLs to base64 so external APIs can read them
      const resolvedUrls = await Promise.all(params.referenceImageUrls.map((url) => resolveImageUrl(url, 'referenceImageUrls')));
      content = [
        ...resolvedUrls.map((url) => ({
          type: 'image_url' as const,
          image_url: { url },
        })),
        {
          type: 'text' as const,
          text: `Using the attached image${resolvedUrls.length > 1 ? 's' : ''} as reference, generate a new image: ${params.prompt}${aspectHint}`,
        },
      ];
    } else {
      content = `Generate an image: ${params.prompt}${aspectHint}`;
    }

    const body: Record<string, unknown> = {
      model: params.model,
      messages: [{ role: 'user' as const, content }],
      // Picture output, asked for as the reference documents it.
      modalities: ['image', 'text'],
      image_config: { aspect_ratio: nearestAspectRatio(params.width, params.height) },
    };

    // A chat completion has no cancel: a cancel ends the request (it may be charged).
    control?.sending();
    const res = await providerFetch('openrouter', apiKey, 'https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: control?.signal,
      headers: {
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://flimmer.brattoo.com',
        'X-Title': 'Flimmer',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new ProviderError('openrouter', `OpenRouter error (${res.status}): ${redact(err).slice(0, 800)}`);
    }

    const result = await res.json();

    // Check for provider-level errors (OpenRouter returns 200 with error body)
    if (result.error) {
      throw new ProviderError('openrouter', `OpenRouter provider error: ${redact(String(result.error.message || JSON.stringify(result.error))).slice(0, 300)}`);
    }

    const images: { url: string; width: number; height: number; mimeType: string }[] = [];

    const choices = result.choices || [];
    for (const choice of choices) {
      const message = choice.message;
      if (!message) continue;

      // Check message.content array (some models put images here)
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === 'image_url' && part.image_url?.url) {
            images.push({
              url: part.image_url.url,
              width: params.width,
              height: params.height,
              mimeType: 'image/png',
            });
          }
        }
      }

      // `message.images`: the documented place (`ChatAssistantImages`: items of `{image_url: {url}}`,
      // a `type` is not required).
      if (Array.isArray(message.images)) {
        for (const img of message.images) {
          if (typeof img?.image_url?.url === 'string' && img.image_url.url) {
            images.push({
              url: img.image_url.url,
              width: params.width,
              height: params.height,
              mimeType: /^data:(image\/[a-z0-9.+-]+)[;,]/i.exec(img.image_url.url)?.[1].toLowerCase() ?? 'image/png',
            });
          }
        }
      }
    }

    // The text response, for the error message when there is no image.
    return { images, text: images.length === 0 ? this.extractTextFromChoices(choices) : '' };
  }

  /** Extract text response from chat completion choices (for error messages) */
  private extractTextFromChoices(choices: any[]): string {
    return choices
      .map((c) => {
        const msg = c?.message;
        if (!msg) return '';
        if (typeof msg.content === 'string') return msg.content;
        if (Array.isArray(msg.content)) return msg.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(' ');
        return '';
      })
      .filter(Boolean)
      .join(' ')
      .slice(0, 500);
  }
}
