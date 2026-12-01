import type { AIVideoProvider, CallAuth, CallControl, GenerateVideoParams, VideoModelInfo, VideoResult } from './types.js';
import { falQueueCancel, waitUnlessCanceled } from '../../lib/generation-cancel.js';
import { pollWait } from '../../lib/poll-wait.js';
import { resolveImageUrl } from './resolve-url.js';
import { modelsOf, registryModel, resolutionForSize } from '../../lib/model-registry.js';
import { callOf, videoCost, videoLength, videoModels } from './registry-models.js';
import { falResultHeaders } from '../../lib/fal-lifecycle.js';
import { MissingApiKeyError, ProviderError } from '../../lib/http-errors.js';
import { plog, redact } from '../../lib/provider-log.js';
import { checkProviderAddress, providerFetch } from '../../lib/provider-hosts.js';

// ============================================
// OpenAI video (Sora): removed
// ============================================
//
// There was a `SoraVideoProvider` here with the models "sora-2" and "sora". OpenAI shut the
// Videos API and every Sora model down on 2026-09-24 ("There is no one-to-one replacement
// API": OpenAI's deprecations page, read 2026-11-16),
// and the provider rules list Sora as removed. The provider, its models and its download
// branch are gone (2026-11-17). Generations made with it stay in the generation log as they are.

// ============================================
// Google Veo with Google's own key: removed
// ============================================
//
// There was a `VeoVideoProvider` here with the model "veo-2". It could not produce a video, on
// a server or in local mode: it sent the source picture's ADDRESS in the field for its bytes
// (`bytesBase64Encoded`), and Google answers `predictLongRunning` with an operation that has to
// be polled, which it never did (it looked for a video in the first answer and failed with
// "The operation may still be processing", after the request had been accepted). A model that
// cannot work is not offered, and a repair could not be tried without a paid call, so the
// provider and its model are gone (2026-11-16). Veo 3 is offered through fal.ai
// (`fal-ai/veo3/image-to-video` below), and Gemini's image models through OpenRouter. Nothing
// in the server reads a Google key now.

const FAL_QUEUE_URL = 'https://queue.fal.run';

// ============================================
// Fal.ai Video Models: the register's (lib/model-registry.ts)
// ============================================

/**
 * The sound and the resolution a fal video request sends, which its price follows: Veo 3's
 * `generate_audio` (the request's `generateAudio`, else sound on: fal's own default, its OpenAPI
 * schema, and the register's price `call`), Wan 2.5's `resolution`: the step of fal's schema the
 * request's size is (`resolutionForSize`: 1280 × 720 is 720p; 2026-11-19: before, it
 * got fal's default 1080p), and fal's default only for a request without a size. The body and
 * the price are made from this one answer.
 */
export function falVideoCall(params: Pick<GenerateVideoParams, 'model' | 'generateAudio'> & Partial<Pick<GenerateVideoParams, 'width' | 'height'>>): { audio?: boolean; resolution?: string } {
  const own = callOf(params.model);
  if (params.model.includes('veo3')) return { audio: params.generateAudio ?? own.audio ?? true };
  if (params.model.includes('wan-')) {
    const steps = registryModel(params.model)?.price?.byResolution;
    return { resolution: resolutionForSize(steps, params.width, params.height) ?? own.resolution ?? '1080p' };
  }
  return {};
}

export class FalVideoProvider implements AIVideoProvider {
  // One name for fal (2026-11-17): the video provider used to be called 'fal-video' beside the
  // image provider's 'fal'. Rows of the generation log written before keep 'fal-video', and
  // every reader of a provider name takes it as fal's (lib/provider-keys.ts, the app).
  readonly name = 'fal';

  /** The register's fal video models, with fal's listed prices. */
  getVideoModels(): VideoModelInfo[] {
    return videoModels('fal');
  }

  estimateVideoCost(params: GenerateVideoParams): number | null {
    // The register's price (fal's page), else fal's listed price (`fal-api`), for the length that
    // will be asked for (the request's, at most the model's longest, else its default, as a
    // length it takes), with the sound and the resolution the request sends (`falVideoCall`).
    // Unknown when neither says (it used to fall back to an undated table).
    return videoCost('fal', params.model, params.duration, falVideoCall(params));
  }

  async generateVideo(params: GenerateVideoParams, auth: CallAuth, control?: CallControl): Promise<VideoResult> {
    const { apiKey } = auth;
    if (!apiKey) throw new MissingApiKeyError('Fal.ai');

    const model = modelsOf('video', 'fal').find((m) => m.id === params.model);
    if (!model) throw new Error(`Unknown video model: ${params.model}`);

    // Resolve local URLs to base64 so external APIs can access them
    const resolvedSourceUrl = params.sourceImageUrl
      ? await resolveImageUrl(params.sourceImageUrl, 'sourceImageUrl')
      : undefined;

    // Build the request body based on the model
    const body: Record<string, unknown> = {
      prompt: params.prompt,
    };

    if (resolvedSourceUrl) {
      body.image_url = resolvedSourceUrl;
    }

    if (params.seed !== undefined) {
      body.seed = params.seed;
    }

    // Model-specific parameters. The length is one the model takes (the register's `durations`:
    // Kling and Wan take 5 or 10, Veo 3 4, 6 or 8).
    const dur = videoLength(model, params.duration);
    const priced = falVideoCall(params);

    if (params.model.includes('veo3')) {
      // Sound on or off, as the price is reckoned (`falVideoCall`).
      body.generate_audio = priced.audio;
      // Veo 3 expects duration as string with 's' suffix: "4s", "6s", "8s"; its aspect ratios
      // are "auto", "16:9" and "9:16" (there is no square one).
      body.duration = `${dur}s`;
      body.aspect_ratio = params.width > params.height ? '16:9' : params.width < params.height ? '9:16' : 'auto';
    } else if (params.model.includes('wan-')) {
      // Wan 2.5 takes `aspect_ratio` ("16:9", "9:16", "1:1"; it was never sent, so every clip
      // came out 16:9) and has no picture input (a start picture is refused by the route).
      body.duration = String(dur);
      body.aspect_ratio = params.width > params.height ? '16:9' : params.width < params.height ? '9:16' : '1:1';
      // The resolution the price is reckoned at (`falVideoCall`): the step the request's size is.
      body.resolution = priced.resolution;
      delete body.image_url;
    } else if (model.limits?.fixedDuration) {
      // Ovi has no length field: none is sent.
    } else {
      // Kling: `duration` "5" or "10"; the size follows the start picture (`image_size` is not a
      // field of any Kling endpoint: item 6).
      body.duration = String(dur);
    }
    // `seed` only where the model has one (Veo 3, Wan 2.5, Ovi).
    if (!/veo3|wan-|ovi/.test(params.model)) delete body.seed;

    // Submit to fal queue
    control?.sending();
    const submitRes = await providerFetch('fal', apiKey, `${FAL_QUEUE_URL}/${params.model}`, {
      method: 'POST',
      signal: control?.signal,
      headers: {
        'Content-Type': 'application/json',
        // The result expires at fal after a day; it is downloaded here at once (lib/fal-lifecycle.ts).
        ...falResultHeaders(),
      },
      body: JSON.stringify(body),
    });

    if (!submitRes.ok) {
      const err = await submitRes.text();
      throw new ProviderError('fal', `Fal.ai video error (${submitRes.status}): ${redact(err).slice(0, 800)}`);
    }

    const queueResult = await submitRes.json();
    const responseUrl = queueResult.response_url;
    const statusUrl = queueResult.status_url;

    if (!responseUrl) {
      // If no queue ticket, maybe the endpoint returned a direct result
      const videoUrl = queueResult.video?.url || queueResult.video_url || queueResult.output?.url || '';
      if (videoUrl) {
        return {
          videoUrl,
          width: params.width,
          height: params.height,
          duration: dur,
          thumbnailUrl: queueResult.thumbnail_url || undefined,
        };
      }
      throw new Error(`Fal.ai video: unexpected response format. Keys: ${Object.keys(queueResult).join(', ')}`);
    }

    // `status_url` and `response_url` are fal's ANSWER, and the key is sent with them: both
    // must be on fal's own hosts (lib/provider-hosts.ts) or the job ends here, before a
    // single poll. Until 2026-11-16 they were polled as they came, with the key.
    checkProviderAddress('fal', statusUrl);
    checkProviderAddress('fal', responseUrl);
    // fal's own cancel (its queue page, "Cancel a Request"): `PUT` on the answer's `cancel_url`,
    // on fal's own host like the other two, or none is offered and a cancel only stops waiting.
    const cancelUrl = typeof queueResult.cancel_url === 'string' ? queueResult.cancel_url : '';
    if (control && cancelUrl) {
      checkProviderAddress('fal', cancelUrl);
      control.providerCancel(() => falQueueCancel(() => providerFetch('fal', apiKey, cancelUrl, { method: 'PUT', signal: AbortSignal.timeout(10_000) })));
    }

    plog.log(`[Fal Video] Queue submitted for ${params.model}, polling...`);
    params.onProgress?.(5, 'Waiting in fal.ai queue...');

    // Poll the status URL until complete (max ~10 minutes)
    const maxAttempts = 120;
    // Track when the job transitions from IN_QUEUE to IN_PROGRESS so progress
    // reflects actual processing time rather than total wall-clock polls.
    let progressStartPoll: number | null = null;
    for (let i = 0; i < maxAttempts; i++) {
      await waitUnlessCanceled(pollWait(5000), control?.signal);

      const pollRes = await providerFetch('fal', apiKey, statusUrl, { signal: control?.signal });

      if (!pollRes.ok) {
        plog.error(`[Fal Video] Poll error: ${pollRes.status}`);
        continue;
      }

      const status = await pollRes.json();
      plog.log(`[Fal Video] Poll #${i + 1}: status=${status.status}, queue_position=${status.queue_position ?? 'n/a'}`);

      // Report progress based on actual fal status instead of poll count, so
      // a job stuck in fal's queue doesn't appear as "95% complete" in the UI.
      let progress: number;
      let message: string;
      if (status.status === 'IN_QUEUE') {
        progress = 5;
        const pos = status.queue_position;
        message = typeof pos === 'number'
          ? `Waiting in fal.ai queue (position ${pos})...`
          : 'Waiting in fal.ai queue...';
      } else if (status.status === 'IN_PROGRESS') {
        if (progressStartPoll === null) progressStartPoll = i;
        const elapsedInProgress = i - progressStartPoll;
        // Climb from 20% over ~60 polls (~5 min of active processing)
        progress = Math.min(20 + elapsedInProgress * 1.5, 95);
        message = `Generating video... ${Math.round(progress)}%`;
      } else if (status.status === 'COMPLETED') {
        progress = 100;
        message = 'Video generated';
      } else {
        progress = 10;
        message = `${status.status || 'processing'}...`;
      }
      params.onProgress?.(progress, message);

      if (status.status === 'COMPLETED') {
        // Capture inference_time for cost calculation
        const inferenceTime = status.metrics?.inference_time as number | undefined;

        // Fetch the actual result from the response URL
        const resultRes = await providerFetch('fal', apiKey, responseUrl, { signal: control?.signal });

        if (!resultRes.ok) {
          const err = await resultRes.text();
          throw new ProviderError('fal', `Fal.ai video result error (${resultRes.status}): ${redact(err).slice(0, 800)}`);
        }

        const result = await resultRes.json();
        const videoUrl = result.video?.url || result.video_url || result.output?.url || '';
        if (!videoUrl) {
          plog.error(`[Fal Video] No video URL in completed result. Keys:`, Object.keys(result));
          throw new Error('No video URL in completed Fal.ai response');
        }

        // Store inference_time for the caller to use in cost calculation
        (params as any)._inferenceTime = inferenceTime;

        return {
          videoUrl,
          width: params.width,
          height: params.height,
          duration: dur,
          thumbnailUrl: result.thumbnail_url || undefined,
        };
      }

      if (status.status === 'FAILED' || status.status === 'ERROR') {
        throw new ProviderError('fal', `Fal.ai video generation failed: ${redact(JSON.stringify(status)).slice(0, 800)}`);
      }
    }

    throw new Error('Fal.ai video generation timed out after 10 minutes');
  }
}
