import type { AIVideoProvider, CallAuth, CallControl, GenerateVideoParams, VideoModelInfo, VideoResult } from './types.js';
import { waitUnlessCanceled, withTimeout } from '../../lib/generation-cancel.js';
import { modelsOf } from '../../lib/model-registry.js';
import { videoCost, videoLength, videoModels } from './registry-models.js';
import { resolveImageUrl } from './resolve-url.js';
import { googleErrorText } from './google-provider.js';
import { pollWait } from '../../lib/poll-wait.js';
import { MissingApiKeyError, ProviderError } from '../../lib/http-errors.js';
import { redact } from '../../lib/provider-log.js';
import { providerFetch, providerFetchOrRedirect } from '../../lib/provider-hosts.js';

// Gemini Omni: video in Google's own Gemini API (the provider rules: "Video: … Google
// (Gemini Omni; Veo finns inte längre i Gemini-API:t)"). Google shut the last Veo models in the
// Gemini API down on 2026-10-22; video there is `gemini-omni-1.2-flash` on the Interactions
// API, not `predictLongRunning` (the providers' documentation). As the Omni guide and the API reference describe it:
//
//   POST https://generativelanguage.googleapis.com/v1beta/interactions   (x-goog-api-key)
//   {"model": "gemini-omni-1.2-flash",
//    "input": [{"type": "image", "data": <base64>, "mime_type": …}, {"type": "text", "text": …}]
//             (or the prompt alone as a string),
//    "response_format": {"type": "video", "delivery": "uri", "aspect_ratio": "16:9"|"9:16",
//                        "duration": "<3…15>s", "resolution": "720p"},
//    "store": false}
//
// The create call ANSWERS WITH THE FINISHED INTERACTION (no operation to poll): the film is a
// content block of type `video` in `steps[].content[]` (REST; `output_video` is "SDK-only",
// though Google's own shell example reads it, so both are read), as base64 `data` or, with
// `delivery: "uri"` ("for videos larger than 4MB"), a `uri` naming `files/<id>`. Then the FILE
// is polled, `GET /v1beta/files/<id>` until `state` is `ACTIVE` (`FAILED`: failed), and fetched
// from `GET /v1beta/files/<id>:download?alt=media` with the key. Both addresses are BUILT here
// from the file's id on Google's own host; the `uri` itself is not followed. Google's example
// downloads with `curl -L`: a redirect from there is followed WITHOUT the key
// (lib/provider-hosts.ts, `providerFetchOrRedirect`; the route's download is the keyless one).
// `store: false`: Google keeps no copy of the interaction for later edits (paid tier: 55 days
// otherwise). The source picture goes as bytes (rule 10). There is no 1:1 and no seed; the
// length is a whole second from 3 to 15. Not tried with a real call: how long the synchronous
// call takes, where the `uri` sits and how a refusal of a film comes back are what the first
// paid call must show.

const INTERACTIONS = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const FILES = 'https://generativelanguage.googleapis.com/v1beta/files';

/** The film in an interaction's answer: base64 data or a `files/<id>` reference; null for none. */
export function omniVideoIn(answer: any): { data: string; mimeType: string } | { fileId: string } | null {
  const blocks: any[] = [];
  for (const step of Array.isArray(answer?.steps) ? answer.steps : []) {
    if (step?.type && step.type !== 'model_output') continue;
    for (const block of Array.isArray(step?.content) ? step.content : []) blocks.push(block);
  }
  if (answer?.output_video) blocks.push({ type: 'video', ...answer.output_video });
  for (const block of blocks) {
    if (block?.type !== 'video') continue;
    const data = typeof block.data === 'string' ? block.data.replace(/\s+/g, '') : '';
    if (data && /^[A-Za-z0-9+/=]+$/.test(data)) return { data, mimeType: typeof block.mime_type === 'string' ? block.mime_type : 'video/mp4' };
    const id = typeof block.uri === 'string' ? /(?:^|\/)files\/([A-Za-z0-9_-]{1,200})(?=[:/?#]|$)/.exec(block.uri)?.[1] : undefined;
    if (id) return { fileId: id };
  }
  return null;
}

/** Why an interaction gave no film, in Google's words where it gave any. */
function omniFailure(answer: any): string {
  const errors = Array.isArray(answer?.errors) ? answer.errors.map((e: any) => [e?.code, e?.message].filter((v) => typeof v === 'string' && v).join(': ')).filter(Boolean) : [];
  const status = typeof answer?.status === 'string' && answer.status !== 'completed' ? ` (status ${answer.status})` : '';
  return `Google answered without a film${status}.${errors.length ? ` ${redact(errors.join('; ')).slice(0, 600)}` : ''}`;
}

export class GoogleVideoProvider implements AIVideoProvider {
  readonly name = 'google';

  getVideoModels(): VideoModelInfo[] {
    return videoModels('google');
  }

  estimateVideoCost(params: GenerateVideoParams): number | null {
    // Google publishes no price list Flimmer reads: unknown.
    return videoCost('google', params.model, params.duration);
  }

  async generateVideo(params: GenerateVideoParams, auth: CallAuth, control?: CallControl): Promise<VideoResult> {
    const { apiKey } = auth;
    if (!apiKey) throw new MissingApiKeyError('Google');
    const model = modelsOf('video', 'google').find((m) => m.id === params.model);
    if (!model) throw new Error(`Unknown video model: ${params.model}`);
    const seconds = Math.round(videoLength(model, params.duration));

    const input: unknown = params.sourceImageUrl
      ? await (async () => {
        const inline = /^data:([^;,]+);base64,(.*)$/s.exec(await resolveImageUrl(params.sourceImageUrl!, 'sourceImageUrl'));
        if (!inline) throw new ProviderError('google', 'The start picture could not be read.');
        return [{ type: 'image', data: inline[2], mime_type: inline[1] }, { type: 'text', text: params.prompt }];
      })()
      : params.prompt;
    const body = {
      model: params.model,
      input,
      response_format: {
        type: 'video',
        delivery: 'uri',
        aspect_ratio: params.height > params.width ? '9:16' : '16:9',
        duration: `${seconds}s`,
        resolution: '720p',
      },
      store: false,
    };

    params.onProgress?.(5, 'Google is making the film...');
    // The Interactions call is answered when the film is made (`background` is not documented
    // for Omni), so there is no id to cancel: a cancel ends the request; it may be charged.
    control?.sending();
    const res = await providerFetch('google', apiKey, INTERACTIONS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // The answer comes when the film is made; Google gives no figure for how long that takes.
      signal: withTimeout(15 * 60_000, control?.signal),
    });
    if (!res.ok) throw new ProviderError('google', googleErrorText(res.status, await res.text()));
    const answer = await res.json().catch(() => null);
    const video = omniVideoIn(answer);
    if (!video) throw new ProviderError('google', omniFailure(answer));
    const result = (videoUrl: string): VideoResult => ({
      videoUrl, width: params.width > params.height ? 1280 : 720, height: params.width > params.height ? 720 : 1280, duration: seconds,
    });
    if ('data' in video) return result(`data:${video.mimeType};base64,${video.data}`);

    // The file: polled until it is ready, then fetched from Google's own host.
    params.onProgress?.(60, 'Waiting for Google\'s file...');
    let state = '';
    for (let i = 0; i < 120; i++) {
      const poll = await providerFetch('google', apiKey, `${FILES}/${video.fileId}`, { signal: control?.signal });
      if (!poll.ok) throw new ProviderError('google', googleErrorText(poll.status, await poll.text()));
      const file = await poll.json().catch(() => null) as { state?: unknown; error?: { message?: unknown } } | null;
      state = typeof file?.state === 'string' ? file.state : '';
      if (state === 'ACTIVE') break;
      if (state === 'FAILED') {
        const why = typeof file?.error?.message === 'string' ? `: ${redact(file.error.message).slice(0, 400)}` : '.';
        throw new ProviderError('google', `Google's film file failed${why}`);
      }
      await waitUnlessCanceled(pollWait(5000), control?.signal);
    }
    if (state !== 'ACTIVE') throw new ProviderError('google', 'Google\'s film file was not ready in time.');

    const download = await providerFetchOrRedirect('google', apiKey, `${FILES}/${video.fileId}:download?alt=media`);
    // A redirect to Google's storage: its address is fetched by the route WITHOUT the key.
    if ('location' in download) return result(download.location);
    const film = download.response;
    if (!film.ok) throw new ProviderError('google', googleErrorText(film.status, await film.text()));
    const bytes = Buffer.from(await film.arrayBuffer());
    if (bytes.length === 0) throw new ProviderError('google', 'Google\'s film file was empty.');
    return result(`data:video/mp4;base64,${bytes.toString('base64')}`);
  }
}
