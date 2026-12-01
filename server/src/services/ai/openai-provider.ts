import type { AIProvider, CallAuth, CallControl, GenerateImageParams, GenerationResult, ModelInfo } from './types.js';
import { withTimeout } from '../../lib/generation-cancel.js';
import { imageCost, imageModels } from './registry-models.js';
import { resolveImageUrl } from './resolve-url.js';
import { MissingApiKeyError, ProviderError } from '../../lib/http-errors.js';
import { redact } from '../../lib/provider-log.js';
import { providerFetch } from '../../lib/provider-hosts.js';

// OpenAI's Image API, as its reference describes it (developers.openai.com, read 2026-11-16 by
// two readings of the providers' documentation):
//  - `POST https://api.openai.com/v1/images/generations` with `{model, prompt, n, size}`, and
//    `POST /v1/images/edits` with the same and the reference pictures as data URLs,
//    `images: [{image_url: "data:image/png;base64,…"}]` ("A fully qualified URL or
//    base64-encoded data URL", 1 to 16): the bytes travel in the request;
//  - the answer is `data[].b64_json` ("The Image API returns base64-encoded image data"; `url`
//    is "Unsupported for GPT image models"), so no address is followed;
//  - `size`: `WIDTHxHEIGHT` with both sides multiples of 16, the ratio between 1:3 and 3:1, and
//    655,360 to 8,294,400 pixels; `response_format`, `style` and `quality: "hd"` belong to the
//    retired DALL·E models and are not sent.
// The models are the register's (lib/model-registry.ts): `gpt-image-2.6-flare` and
// `-sunburst`, the current ones. `gpt-image-1` was shut down on 2026-10-23 and `dall-e-3` on
// 2026-05-12, so neither is offered. Not tried with a real call.

/** The smallest and largest picture OpenAI's GPT image models make, in pixels. */
const MIN_PIXELS = 655_360;
const MAX_PIXELS = 8_294_400;

/**
 * The size sent for a request: the asked-for width and height on multiples of 16, the ratio
 * held between 1:3 and 3:1, and scaled into OpenAI's pixel range.
 */
export function openAIImageSize(width: number, height: number): string {
  let w = Math.max(16, width || 1024);
  let h = Math.max(16, height || 1024);
  if (w / h > 3) w = h * 3;
  if (h / w > 3) h = w * 3;
  const pixels = w * h;
  const scale = pixels < MIN_PIXELS ? Math.sqrt(MIN_PIXELS / pixels) : pixels > MAX_PIXELS ? Math.sqrt(MAX_PIXELS / pixels) : 1;
  const up = scale > 1;
  const round = (n: number) => (up ? Math.ceil(n / 16) : Math.floor(n / 16)) * 16;
  return `${round(w * scale)}x${round(h * scale)}`;
}

export class OpenAIProvider implements AIProvider {
  readonly name = 'openai';

  getModels(): ModelInfo[] {
    return imageModels('openai');
  }

  estimateCost(params: GenerateImageParams): number | null {
    // OpenAI publishes no price list Flimmer reads (its prices are per token): unknown.
    return imageCost('openai', params);
  }

  async generateImage(params: GenerateImageParams, auth: CallAuth, control?: CallControl): Promise<GenerationResult> {
    const { apiKey } = auth;
    if (!apiKey) throw new MissingApiKeyError('OpenAI');
    const start = Date.now();

    const references = params.referenceImageUrls?.length
      ? await Promise.all(params.referenceImageUrls.map((url, i) => resolveImageUrl(url, `referenceImageUrls[${i}]`)))
      : [];
    const body: Record<string, unknown> = {
      model: params.model,
      prompt: params.prompt,
      n: params.numImages,
      size: openAIImageSize(params.width, params.height),
    };
    if (references.length) body.images = references.map((image_url) => ({ image_url }));

    const path = references.length ? 'edits' : 'generations';
    // OpenAI documents no cancel of an image request: a cancel ends the request (it may be charged).
    control?.sending();
    const res = await providerFetch('openai', apiKey, `https://api.openai.com/v1/images/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // "Complex prompts may take up to 2 minutes to process."
      signal: withTimeout(300_000, control?.signal),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new ProviderError('openai', `OpenAI error (${res.status}): ${redact(err).slice(0, 800)}`);
    }

    const result = await res.json().catch(() => null) as { data?: Array<{ b64_json?: unknown }>; output_format?: unknown } | null;
    const format = typeof result?.output_format === 'string' && /^(png|jpeg|webp)$/.test(result.output_format) ? result.output_format : 'png';
    const images = (Array.isArray(result?.data) ? result!.data : []).flatMap((item) => {
      const encoded = typeof item?.b64_json === 'string' ? item.b64_json.replace(/\s+/g, '') : '';
      if (!encoded || !/^[A-Za-z0-9+/=]+$/.test(encoded)) return [];
      return [{ url: `data:image/${format};base64,${encoded}`, width: params.width, height: params.height, mimeType: `image/${format}` }];
    });
    if (images.length === 0) throw new ProviderError('openai', 'OpenAI answered without a picture.');

    return {
      images,
      model: params.model,
      provider: 'openai',
      cost: this.estimateCost(params),
      durationMs: Date.now() - start,
    };
  }
}
