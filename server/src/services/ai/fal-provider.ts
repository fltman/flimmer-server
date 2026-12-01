import type { AIProvider, CallAuth, CallControl, GenerateImageParams, GenerationResult, ModelInfo } from './types.js';
import { imageCost, imageCostBound, imageModels } from './registry-models.js';
import { resolveImageUrl } from './resolve-url.js';
import { nearestAspectRatio } from './aspect.js';
import { calculateFalCost } from './fal-pricing.js';
import { falResultHeaders } from '../../lib/fal-lifecycle.js';
import { MissingApiKeyError, ProviderError } from '../../lib/http-errors.js';
import { plog, redact } from '../../lib/provider-log.js';
import { providerFetch } from '../../lib/provider-hosts.js';

const FAL_API_URL = 'https://fal.run';

/**
 * The fields each fal image model takes, from its own OpenAPI schema (read 2026-11-16).
 * Until 2026-11-17 every model got the same body: `image_size` (Nano Banana and Kontext take
 * `aspect_ratio`, so every picture came out 1:1), a reference as `image_url` and `strength`
 * (which no text-to-image endpoint has, so the reference did nothing) and Kontext without a
 * reference (which it requires). Now:
 *  - `size`: how the size is asked for (`image_size` {width, height}, or the nearest of the
 *    model's `aspect_ratio` values);
 *  - `edit`: the endpoint and field a request WITH reference pictures goes to (FLUX Dev's
 *    `image-to-image` with `image_url` and `strength`; Nano Banana's `edit` with `image_urls`;
 *    Kontext itself with `image_url`). A model without one takes no reference: the register
 *    says so (`referenceImages: 0`) and the routes refuse a reference for it;
 *  - `text`: the endpoint a request WITHOUT one goes to (Kontext's `text-to-image`).
 *  - `safety`: whether `enable_safety_checker` is a field of the model.
 */
interface FalImageForm {
  size: 'image_size' | readonly string[];
  edit?: { endpoint: string; field: 'image_url' | 'image_urls'; strength?: number };
  text?: string;
  safety: boolean;
}
const KONTEXT_RATIOS = ['21:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16', '9:21'] as const;
const NANO_BANANA_RATIOS = ['21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16'] as const;
const FAL_IMAGE_FORMS: Readonly<Record<string, FalImageForm>> = Object.freeze({
  'fal-ai/flux/dev': { size: 'image_size', edit: { endpoint: 'fal-ai/flux/dev/image-to-image', field: 'image_url', strength: 0.75 }, safety: true },
  'fal-ai/nano-banana': { size: NANO_BANANA_RATIOS, edit: { endpoint: 'fal-ai/nano-banana/edit', field: 'image_urls' }, safety: false },
  'fal-ai/flux-pro/kontext': { size: KONTEXT_RATIOS, edit: { endpoint: 'fal-ai/flux-pro/kontext', field: 'image_url' }, text: 'fal-ai/flux-pro/kontext/text-to-image', safety: false },
  'fal-ai/flux-pro/v1.1': { size: 'image_size', safety: false },
});
const DEFAULT_FORM: FalImageForm = { size: 'image_size', safety: true };

/** The endpoint and body for one fal image request (`refs`: the reference pictures as data URIs). */
export function falImageRequest(params: GenerateImageParams, refs: string[]): { endpoint: string; body: Record<string, unknown> } {
  const form = FAL_IMAGE_FORMS[params.model] ?? DEFAULT_FORM;
  const body: Record<string, unknown> = {
    prompt: params.prompt,
    ...(params.negativePrompt && { negative_prompt: params.negativePrompt }),
    num_images: params.numImages,
    ...(params.seed !== undefined && { seed: params.seed }),
  };
  if (form.size === 'image_size') body.image_size = { width: params.width, height: params.height };
  else body.aspect_ratio = nearestAspectRatio(params.width, params.height, form.size.map((r) => {
    const [w, h] = r.split(':').map(Number);
    return [r, w / h] as [string, number];
  }));
  if (form.safety) body.enable_safety_checker = false;
  let endpoint = params.model;
  if (refs.length && form.edit) {
    endpoint = form.edit.endpoint;
    if (form.edit.field === 'image_urls') body.image_urls = refs;
    else body.image_url = refs[0];
    if (form.edit.strength !== undefined) body.strength = form.edit.strength;
  } else if (!refs.length && form.text) {
    endpoint = form.text;
  }
  return { endpoint, body };
}

export class FalProvider implements AIProvider {
  readonly name = 'fal';

  /** The register's fal image models (lib/model-registry.ts), with fal's listed prices. */
  getModels(): ModelInfo[] {
    return imageModels('fal');
  }

  estimateCost(params: GenerateImageParams): number | null {
    // The register's price (fal's page: per picture, or per started megapixel of the size asked
    // for; only for the endpoint the page is about, so with or without reference pictures),
    // else fal's listed price (`fal-api`), else unknown.
    return imageCost('fal', params);
  }

  async generateImage(params: GenerateImageParams, auth: CallAuth, control?: CallControl): Promise<GenerationResult> {
    const { apiKey } = auth;
    if (!apiKey) throw new MissingApiKeyError('Fal.ai');

    const start = Date.now();

    // Reference pictures as bytes (data URIs), never an address.
    const refs = params.referenceImageUrls?.length
      ? await Promise.all(params.referenceImageUrls.map((url, i) => resolveImageUrl(url, `referenceImageUrls[${i}]`)))
      : [];
    const { endpoint, body } = falImageRequest(params, refs);

    // `fal.run` answers with the picture itself: there is no request id, so no cancel at fal
    // (its queue's cancel needs one). A cancel ends this request; fal may still charge for it.
    control?.sending();
    const submitRes = await providerFetch('fal', apiKey, `${FAL_API_URL}/${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // The result expires at fal after a day; it is downloaded here at once (lib/fal-lifecycle.ts).
        ...falResultHeaders(),
      },
      body: JSON.stringify(body),
      signal: control?.signal,
    });

    if (!submitRes.ok) {
      const err = await submitRes.text();
      // fal's validation errors repeat the input they refused (a reference picture as a data URI).
      throw new ProviderError('fal', `Fal.ai error (${submitRes.status}): ${redact(err).slice(0, 800)}`);
    }

    const result = await submitRes.json();
    const durationMs = Date.now() - start;

    // Try to extract actual cost from fal.ai response headers or body
    const falCostHeader = submitRes.headers.get('x-fal-billing-cost');
    const actualCost = falCostHeader ? parseFloat(falCostHeader) : undefined;

    // Fal models return images in different locations depending on the model
    const rawImages = result.images
      || result.output?.images
      || result.data?.images
      || (result.image ? [result.image] : [])
      || [];

    if (rawImages.length === 0) {
      plog.error(`[Fal] No images in response for model ${params.model}. Keys:`, Object.keys(result));
    }

    const images = rawImages.map((img: { url: string; width: number; height: number; content_type?: string }) => ({
      url: img.url,
      width: img.width || params.width,
      height: img.height || params.height,
      mimeType: img.content_type || 'image/png',
      seed: result.seed,
    }));

    // What fal says it charged, else its price list, else the register's price; else unknown.
    // The register's price per megapixel is an upper bound, and the row says so (lib/cost-bound.ts).
    const stated = actualCost ?? (await calculateFalCost(apiKey, params.model, { imageCount: params.numImages }));
    const estimated = stated === null || stated === undefined ? this.estimateCost(params) : null;
    const costBound = estimated !== null ? imageCostBound(params.model) : undefined;
    return {
      images,
      model: params.model,
      provider: 'fal',
      cost: stated ?? estimated,
      ...(costBound ? { costBound } : {}),
      durationMs,
    };
  }
}
