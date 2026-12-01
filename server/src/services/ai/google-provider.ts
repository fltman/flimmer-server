import type { AIProvider, CallAuth, CallControl, GenerateImageParams, GenerationResult, ModelInfo } from './types.js';
import { withTimeout } from '../../lib/generation-cancel.js';
import { imageCost, imageModels } from './registry-models.js';
import { resolveImageUrl } from './resolve-url.js';
import { nearestAspectRatio } from './aspect.js';
import { MissingApiKeyError, ProviderError } from '../../lib/http-errors.js';
import { redact } from '../../lib/provider-log.js';
import { providerFetch } from '../../lib/provider-hosts.js';

// Google's own Gemini API for pictures, with the workspace's Google key (the provider rules:
// "Bild: … Google (Gemini)"), as Google's image generation guide shows it for REST
// (the providers' documentation):
//   POST https://generativelanguage.googleapis.com/v1/models/<model>:generateContent
//   header x-goog-api-key (lib/provider-hosts.ts)
//   {"contents": [{"parts": [{"text": …}, {"inline_data": {"mime_type", "data"}}…]}],
//    "generationConfig": {"responseModalities": ["TEXT", "IMAGE"], "imageConfig": {"aspectRatio"}}}
// The picture comes back as an inline part (`inlineData`/`inline_data`: `mimeType`, base64
// `data`) among `candidates[0].content.parts`; no address is followed. Reference pictures go as
// bytes. Imagen is shut down in the Gemini API ("Imagen models are shut
// down. Use Nano Banana for image generation"), so it is not offered (rule 4). The models are
// the register's: `gemini-nano-banana-2.1` and `gemini-3.1-flash-lite-image`. One call makes
// one picture ("The model won't always follow the exact number of image outputs"), so a
// request for several makes several calls. Not tried with a real call.

/** The aspect ratios the guide lists for these models. */
const GOOGLE_RATIOS: readonly [string, number][] = [
  ['1:1', 1], ['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3], ['3:4', 3 / 4], ['3:2', 3 / 2], ['2:3', 2 / 3],
  ['5:4', 5 / 4], ['4:5', 4 / 5], ['21:9', 21 / 9],
];

const GEMINI_API = 'https://generativelanguage.googleapis.com/v1';

/** Google's error answer `{error: {code, message, status}}` as its own words, else the body as it came. */
export function googleErrorText(status: number, body: string): string {
  let said = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown; status?: unknown; code?: unknown } };
    if (parsed?.error && typeof parsed.error.message === 'string') {
      said = [parsed.error.status ?? parsed.error.code, parsed.error.message].filter((v) => typeof v === 'string' && v).join(': ');
    }
  } catch { /* not JSON: the body itself */ }
  return `Google error (${status}): ${redact(said).slice(0, 800)}`;
}

export class GoogleImageProvider implements AIProvider {
  readonly name = 'google';

  getModels(): ModelInfo[] {
    return imageModels('google');
  }

  estimateCost(params: GenerateImageParams): number | null {
    // Google publishes no price list Flimmer reads: unknown.
    return imageCost('google', params);
  }

  async generateImage(params: GenerateImageParams, auth: CallAuth, control?: CallControl): Promise<GenerationResult> {
    const { apiKey } = auth;
    if (!apiKey) throw new MissingApiKeyError('Google');
    const start = Date.now();
    if (!/^[A-Za-z0-9._-]+$/.test(params.model)) throw new ProviderError('google', `Not a Google model id: ${params.model}`);

    const references = params.referenceImageUrls?.length
      ? await Promise.all(params.referenceImageUrls.map((url, i) => resolveImageUrl(url, `referenceImageUrls[${i}]`)))
      : [];
    const parts: Record<string, unknown>[] = [{ text: params.prompt }];
    for (const ref of references) {
      const inline = /^data:([^;,]+);base64,(.*)$/s.exec(ref);
      if (inline) parts.push({ inline_data: { mime_type: inline[1], data: inline[2] } });
    }
    const body = {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: nearestAspectRatio(params.width, params.height, GOOGLE_RATIOS) },
      },
    };

    const images: GenerationResult['images'] = [];
    let said = '';
    for (let i = 0; i < params.numImages; i++) {
      // generateContent has no cancel: a cancel ends the request (it may be charged).
      control?.sending();
      const res = await providerFetch('google', apiKey, `${GEMINI_API}/models/${params.model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: withTimeout(300_000, control?.signal),
      });
      if (!res.ok) throw new ProviderError('google', googleErrorText(res.status, await res.text()));
      const answer = await res.json().catch(() => null) as any;
      const candidate = Array.isArray(answer?.candidates) ? answer.candidates[0] : undefined;
      const answerParts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      let found = false;
      for (const part of answerParts) {
        const inline = part?.inlineData ?? part?.inline_data;
        const data = typeof inline?.data === 'string' ? inline.data.replace(/\s+/g, '') : '';
        const mime = String(inline?.mimeType ?? inline?.mime_type ?? 'image/png').toLowerCase();
        if (data && /^image\//.test(mime) && /^[A-Za-z0-9+/=]+$/.test(data)) {
          images.push({ url: `data:${mime};base64,${data}`, width: params.width, height: params.height, mimeType: mime });
          found = true;
          break;
        }
        if (typeof part?.text === 'string') said += (said ? ' ' : '') + part.text;
      }
      if (!found) {
        // Why there is no picture, in Google's own words where it gave any: a blocked prompt
        // (`promptFeedback.blockReason`), the candidate's `finishReason`, or what the model said.
        const reason = [answer?.promptFeedback?.blockReason, candidate?.finishReason].filter((v) => typeof v === 'string' && v && v !== 'STOP').join(', ');
        throw new ProviderError('google', `Google answered without a picture${reason ? ` (${reason})` : ''}.${said ? ` The model said: "${redact(said).slice(0, 400)}"` : ''}`);
      }
    }

    return {
      images,
      model: params.model,
      provider: 'google',
      cost: this.estimateCost(params),
      durationMs: Date.now() - start,
    };
  }
}
