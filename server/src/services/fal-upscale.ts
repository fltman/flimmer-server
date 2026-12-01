/**
 * The three requests of an upscale job at fal's queue. Every address is built HERE, on fal's
 * queue host, from the request id as one path segment: the `status_url` and `response_url` in
 * fal's answer are not used. The key goes through `providerFetch` (lib/provider-hosts.ts).
 * The result's picture is on fal's CDN and is downloaded without the key (routes/upscale.ts).
 */
import { falResultHeaders } from '../lib/fal-lifecycle.js';
import { providerFetch } from '../lib/provider-hosts.js';
import { modelsOf } from '../lib/model-registry.js';

// The register's upscale model (lib/model-registry.ts, kind `upscale`).
const FAL_UPSCALE_URL = `https://queue.fal.run/${modelsOf('upscale', 'fal')[0].id}`;
const request = (requestId: string) => `${FAL_UPSCALE_URL}/requests/${encodeURIComponent(requestId)}`;

export function submitFalUpscale(falKey: string, body: { image_url: string; scale: number }): Promise<Response> {
  return providerFetch('fal', falKey, FAL_UPSCALE_URL, {
    method: 'POST',
    // The result expires at fal after a day; it is downloaded here at once (lib/fal-lifecycle.ts).
    headers: { 'Content-Type': 'application/json', ...falResultHeaders() },
    body: JSON.stringify(body),
  });
}

export function falUpscaleStatus(falKey: string, requestId: string): Promise<Response> {
  return providerFetch('fal', falKey, `${request(requestId)}/status`);
}

export function falUpscaleResult(falKey: string, requestId: string): Promise<Response> {
  return providerFetch('fal', falKey, request(requestId));
}

/** fal's queue cancel of the request (`PUT …/requests/{id}/cancel`, fal's queue page, "Cancel a Request"). */
export function falUpscaleCancel(falKey: string, requestId: string): Promise<Response> {
  return providerFetch('fal', falKey, `${request(requestId)}/cancel`, { method: 'PUT', signal: AbortSignal.timeout(10_000) });
}
