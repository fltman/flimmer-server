import type { AIProvider, CallAuth, CallControl, GenerateImageParams, GenerationResult, ModelInfo } from './types.js';
import { withTimeout } from '../../lib/generation-cancel.js';
import { MissingApiKeyError, ProviderError } from '../../lib/http-errors.js';
import { redact } from '../../lib/provider-log.js';
import { privateEndpointsAllowed } from '../../lib/outbound-address.js';
import { pinnedFetch } from '../../lib/pinned-fetch.js';
import { customModelFetch } from '../../lib/provider-hosts.js';

/**
 * BYOK provider for workspace-registered OpenAI-compatible image endpoints.
 * The model's address, name and key are read for the request's own workspace
 * (`resolveImageCall` in services/workspace-keys.ts) and come with the call in `auth`.
 * Nothing about a model is kept here: this object is shared by every workspace.
 */
export class CustomProvider implements AIProvider {
  readonly name = 'custom';

  getModels(): ModelInfo[] {
    // The authoritative list comes from the DB (see the /ai/models route).
    // This provider only handles dispatch + generation for "custom/" ids.
    return [];
  }

  canHandleModel(modelId: string): boolean {
    return modelId.startsWith('custom/');
  }

  estimateCost(): null {
    return null; // unknown for self-hosted/BYOK endpoints: nobody states a price for them
  }

  async generateImage(params: GenerateImageParams, auth: CallAuth, control?: CallControl): Promise<GenerationResult> {
    const endpoint = auth.endpoint;
    if (!endpoint) {
      throw new Error(`Custom model ${params.model} is not configured for this request`);
    }
    if (!auth.apiKey) throw new MissingApiKeyError('custom');

    const base = endpoint.baseUrl.replace(/\/+$/, '');
    const url = `${base}/images/generations`;
    const start = Date.now();

    // The endpoint is the workspace's configuration (an owner or admin registered it). It is
    // checked when registered and again here: not this server's own machine or a private
    // network unless the operator allows it, and no redirect is followed. The name is looked
    // up once, and the address that passed the check is the one called
    // (lib/outbound-address.ts, lib/pinned-fetch.ts). The model's key goes to this address and
    // nowhere else (lib/provider-hosts.ts): never to an address in the endpoint's answer.
    // A custom endpoint documents no cancel: a cancel ends the request.
    control?.sending();
    const res = await customModelFetch(auth.apiKey, url, endpoint.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: endpoint.modelId,
        prompt: params.prompt,
        n: params.numImages,
        size: `${params.width}x${params.height}`,
        response_format: 'url',
      }),
      signal: withTimeout(180_000, control?.signal),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ProviderError('custom', `Custom endpoint error (${res.status}): ${redact(body).slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      data?: { url?: string; b64_json?: string }[];
    };
    const items = json.data ?? [];
    if (items.length === 0) {
      throw new Error('Custom endpoint returned no images');
    }

    const images = (await Promise.all(items.map(async (it) => {
      // Node's fetch (undici) can download data: URLs, so b64 responses work too. An address
      // in the answer is the endpoint's word for where the server should go next: it is held
      // to the same rule as the endpoint itself, and fetched here without following redirects
      // and WITHOUT the model's key, whatever host it names.
      const imageUrl = it.b64_json
        ? `data:image/png;base64,${it.b64_json}`
        : it.url
          ? await fetchResult(it.url)
          : '';
      return {
        url: imageUrl,
        width: params.width,
        height: params.height,
        mimeType: 'image/png',
        seed: params.seed,
      };
    }))).filter((img) => img.url);

    if (images.length === 0) {
      throw new Error('Custom endpoint response had no usable image url/b64_json');
    }

    return {
      images,
      model: params.model,
      provider: this.name,
      cost: null,
      durationMs: Date.now() - start,
    };
  }
}

/** The largest result taken from a custom endpoint's address. */
const MAX_RESULT_BYTES = 50 * 1024 * 1024;

/**
 * A result a custom endpoint points at, as a `data:` URI. `data:` is taken as it is; an
 * http(s) address is held to the endpoint's own rule (lib/outbound-address.ts): checked,
 * called at the address that was checked, and no redirect is followed.
 */
async function fetchResult(address: string): Promise<string> {
  if (/^data:/i.test(address)) return address;
  const res = await pinnedFetch(address, { allowPrivate: privateEndpointsAllowed(), redirects: 0, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`Custom endpoint result could not be fetched (${res.status})`);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_RESULT_BYTES) throw new Error('Custom endpoint result is too large');
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > MAX_RESULT_BYTES) throw new Error('Custom endpoint result is too large');
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
  return `data:${/^image\/[a-z0-9.+-]+$/i.test(type) ? type : 'image/png'};base64,${data.toString('base64')}`;
}
