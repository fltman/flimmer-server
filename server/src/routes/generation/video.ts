import { Router } from 'express';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { generationLog, assets, users } from '../../db/schema.js';
import type { GenerateVideoParams } from '../../services/ai/types.js';
import { broadcastToWorkspace } from '../../services/ws-broadcast.js';
import { createNotification } from '../../services/notifications.js';
import { resolveVideoCall, type VideoCall } from '../../services/workspace-keys.js';
import { downloadToLocal } from '../../services/file-download.js';
import { generateVideoThumbnail, resolveLocalPath } from '../../services/thumbnails.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { beginPaidJob } from '../../services/paid-jobs.js';
import { plog } from '../../lib/provider-log.js';
import { mediaCaller, ownPictureReference } from '../../lib/own-media.js';

import { clientMessage } from '../../lib/client-errors.js';
import { declareBody } from '../../lib/strict-body.js';
import { pictureRule } from '../../lib/model-registry.js';
import { fail, errorCodeOf, failedJobMetadata, ProviderError } from '../../lib/http-errors.js';
import { checkUploadedFilm } from '../../services/ffmpeg-exec.js';
import { unlinkSync } from 'fs';
import { trackGeneration, GenerationCanceledError, type GenerationControl } from '../../lib/generation-cancel.js';
import { recordGenerationCanceled } from '../../services/generation-canceled.js';
const router = Router();

const optionalUuid = z.union([
  z.string().uuid(),
  z.literal(''),
  z.null(),
]).optional().transform((v) => (v ? v : undefined));

const generateVideoSchema = z.object({
  prompt: z.string().min(1).max(10000),
  model: z.string(),
  // One of this server's own uploads (`/uploads/…`, or that path on this server's address) or an
  // inline picture; checked in the route (lib/own-media.ts).
  sourceImageUrl: z.union([z.string(), z.null()]).optional().transform((v) => (v ? v : undefined)),
  width: z.number().int().min(256).max(2048),
  height: z.number().int().min(256).max(2048),
  duration: z.number().min(1).max(20).optional().nullable().transform((v) => v ?? undefined),
  motionAmount: z.number().min(0).max(100).optional().nullable().transform((v) => v ?? undefined),
  seed: z.number().int().optional().nullable().transform((v) => v ?? undefined),
  // Sound on or off, for a model with the choice (Veo 3); absent: on. Its price follows it.
  generateAudio: z.boolean().optional(),
  workspaceId: z.string().uuid(),
  projectId: optionalUuid,
  sceneId: optionalUuid,
});

async function getUserName(userId: string): Promise<string> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId), columns: { name: true } });
  return user?.name || 'Unknown';
}

declareBody('POST', '/ai/generate-video', generateVideoSchema);
router.post('/ai/generate-video', asyncHandler(async (req, res) => {
  const params = generateVideoSchema.parse(req.body);
  const userId = req.user!.userId;
  // The source picture is one of the caller's own uploads (sent as bytes) or an inline picture:
  // 404 `not_found` for anything else (lib/own-media.ts), before a key is read, a row is written
  // or anything is sent. No provider is given an address to fetch.
  const sourceImage = params.sourceImageUrl === undefined ? undefined
    : await ownPictureReference(params.sourceImageUrl, 'sourceImageUrl', mediaCaller(req), { inline: true });

  // The provider and THIS workspace's key for it, resolved now and carried by this request's
  // own job for as long as it runs (the submit, every poll, the download). No key: 400
  // `missing_key`, before anything is logged or sent.
  const call = await resolveVideoCall(params.workspaceId, params.model);
  if (!call) {
    fail(res, 400, 'unknown_model', `Unknown video model: ${params.model}`, { model: params.model });
    return;
  }
  const provider = call.provider;
  // An image-to-video model without a start picture cannot run (fal answers 422 after the job
  // has started), and a start picture for a model without a picture input did nothing: both are refused before anything is written.
  const rule = pictureRule(params.model, 'video');
  if (rule && sourceImage && rule.max === 0) {
    fail(res, 400, 'reference_not_supported', `${params.model} takes no start picture.`, { model: params.model, max: 0 });
    return;
  }
  if (rule?.required && !sourceImage) {
    fail(res, 400, 'reference_required', `${params.model} needs a start picture.`, { model: params.model });
    return;
  }

  // A paid job from here until its result is stored (services/paid-jobs.ts).
  const jobDone = beginPaidJob('video');
  let logEntry: typeof generationLog.$inferSelect;
  let control: GenerationControl;
  try {
  [logEntry] = await db.insert(generationLog).values({
    workspaceId: params.workspaceId,
    userId,
    provider: provider.name,
    model: params.model,
    prompt: params.prompt,
    width: params.width,
    height: params.height,
    seed: params.seed,
    status: 'processing',
    projectId: params.projectId,
    metadata: {
      type: 'video',
      // The reference as the client gave it (checked above); an inline picture is not kept in the row.
      sourceImageUrl: sourceImage?.startsWith('data:') ? undefined : params.sourceImageUrl,
      duration: params.duration,
      motionAmount: params.motionAmount,
      ...(params.generateAudio !== undefined ? { generateAudio: params.generateAudio } : {}),
      sceneId: params.sceneId,
    },
  }).returning();
  // Cancellable from here (DELETE /api/jobs/:id), before its id is answered.
  control = trackGeneration(logEntry.id, {
    kind: 'video', userId, workspaceId: params.workspaceId, projectId: params.projectId,
    record: (summary) => recordGenerationCanceled(logEntry.id, params.workspaceId, 'video', summary).then(() => undefined),
  });

  broadcastToWorkspace(params.workspaceId, {
    type: 'generation:started',
    payload: {
      generationId: logEntry.id,
      generationType: 'video',
      model: params.model,
      provider: provider.name,
      prompt: params.prompt,
      userId,
    },
    timestamp: new Date().toISOString(),
  });

  res.json({
    data: {
      generationId: logEntry.id,
      status: 'processing',
      estimatedCost: provider.estimateVideoCost(params),
    },
  });

  } catch (err) { jobDone(); throw err; }

  runVideoGeneration(logEntry.id, { ...params, sourceImageUrl: sourceImage }, userId, call, control).catch((err) => {
    plog.error('Background video generation error:', err);
  }).finally(() => { control.end(); jobDone(); });
}));

async function runVideoGeneration(
  generationId: string,
  params: z.infer<typeof generateVideoSchema>,
  userId: string,
  call: VideoCall,
  control: GenerationControl,
) {
  const provider = call.provider;
  let written: string | null = null;
  try {
    const videoParams: GenerateVideoParams = {
      prompt: params.prompt,
      model: params.model,
      sourceImageUrl: params.sourceImageUrl,
      width: params.width,
      height: params.height,
      duration: params.duration,
      motionAmount: params.motionAmount,
      seed: params.seed,
      generateAudio: params.generateAudio,
      onProgress: (progress, message) => {
        broadcastToWorkspace(params.workspaceId, {
          type: 'generation:progress',
          payload: { generationId, progress, message },
        });
      },
    };

    const result = await provider.generateVideo(videoParams, call.auth, control);
    // An answer after a cancel is dropped: nothing is downloaded (lib/generation-cancel.ts).
    control.throwIfCanceled();

    // The result is fetched to this server now. When that fails the job fails (the catch
    // below): the provider's address is never stored or shown in its place. That fallback is
    // how a take could come to point at fal's CDN.
    const videoFilename = `video-${generationId}.mp4`;
    // Every provider's result is on a CDN and is fetched without a key.
    const downloaded = await downloadToLocal(result.videoUrl, videoFilename);
    const localVideoUrl = downloaded.localUrl;
    const fileSize = downloaded.fileSize;
    written = resolveLocalPath(localVideoUrl);
    // What came back must BE a film (one guarded ffprobe of the stored file): an answer of
    // something else is removed again and is no asset (the provider rules: an unusable
    // answer leaves nothing half made). Without ffprobe (local mode without ffmpeg) it is taken
    // as before.
    const storedPath = resolveLocalPath(localVideoUrl);
    if (storedPath) {
      try {
        // (No container check: only that ffmpeg can read it and that it has a picture.)
        checkUploadedFilm(storedPath, '', videoFilename);
      } catch {
        try { unlinkSync(storedPath); } catch { /* already gone */ }
        throw new ProviderError(provider.name, `${provider.name} answered with a file that is not a film.`);
      }
    }

    // The one point after which the result is stored and the job can no longer be cancelled.
    if (!control.commit()) throw new GenerationCanceledError(generationId);
    const [asset] = await db.insert(assets).values({
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      type: 'video',
      url: localVideoUrl,
      // (The provider's own thumbnail address is not kept: the thumbnail is made here, below.)
      filename: videoFilename,
      mimeType: 'video/mp4',
      fileSize,
      width: result.width,
      height: result.height,
      metadata: {
        generationId,
        prompt: params.prompt,
        model: params.model,
        provider: provider.name,
        sourceImageUrl: params.sourceImageUrl,
        duration: result.duration,
        motionAmount: params.motionAmount,
        seed: params.seed,
      },
      createdById: userId,
    }).returning();

    // This server's own thumbnail, before clients are told, so that what they are sent is it.
    let thumbnailUrl: string | undefined;
    const videoLocalPath = resolveLocalPath(localVideoUrl);
    if (videoLocalPath) {
      try {
        thumbnailUrl = (await generateVideoThumbnail(videoLocalPath, asset.id)) ?? undefined;
        if (thumbnailUrl) await db.update(assets).set({ thumbnailUrl }).where(eq(assets.id, asset.id));
      } catch (thumbErr) {
        plog.warn('[Video] thumbnail generation failed:', thumbErr);
      }
    }

    await db.update(generationLog)
      .set({
        status: 'completed',
        cost: provider.estimateVideoCost(videoParams),
        resultAssetIds: [asset.id],
        completedAt: new Date(),
      })
      .where(eq(generationLog.id, generationId));

    const videoUserName = await getUserName(userId);
    broadcastToWorkspace(params.workspaceId, {
      type: 'generation:completed',
      payload: {
        generationId,
        generationType: 'video',
        assets: [asset.id],
        video: {
          url: localVideoUrl,
          width: result.width,
          height: result.height,
          duration: result.duration,
          thumbnailUrl,
        },
        prompt: params.prompt,
        model: params.model,
        provider: provider.name,
        cost: provider.estimateVideoCost(videoParams),
        sceneId: params.sceneId,
        userId,
        userName: videoUserName,
        createdAt: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    });

    const promptPreview = params.prompt.length > 80 ? params.prompt.slice(0, 80) + '...' : params.prompt;
    createNotification(userId, {
      userId,
      workspaceId: params.workspaceId,
      type: 'generation_complete',
      title: 'Video generation complete',
      message: `"${promptPreview}" finished successfully`,
      metadata: { generationId, model: params.model, assetId: asset.id },
    });
  } catch (err) {
    // Cancelled: its file goes, its row and its event are the cancel's (services/generation-canceled.ts).
    if (control.canceled) {
      if (written) { try { unlinkSync(written); } catch { /* already gone */ } }
      return;
    }
    // The code of the failure, as an HTTP error would have had it, beside the words: kept in
    // the row's `metadata` (`errorCode`, `errorProvider`; no column of its own) and sent in the event.
    const failure = errorCodeOf(err);
    await db.update(generationLog)
      .set({
        status: 'failed',
        error: clientMessage(err),
        completedAt: new Date(),
        metadata: sql`coalesce(${generationLog.metadata}, '{}'::jsonb) || ${JSON.stringify(failedJobMetadata(failure))}::jsonb`,
      })
      .where(eq(generationLog.id, generationId));

    broadcastToWorkspace(params.workspaceId, {
      type: 'generation:failed',
      payload: {
        generationId,
        generationType: 'video',
        error: clientMessage(err),
        ...failure,
      },
      timestamp: new Date().toISOString(),
    });

    const promptPreview = params.prompt.length > 80 ? params.prompt.slice(0, 80) + '...' : params.prompt;
    createNotification(userId, {
      userId,
      workspaceId: params.workspaceId,
      type: 'generation_failed',
      title: 'Video generation failed',
      message: `"${promptPreview}" failed: ${clientMessage(err)}`,
      metadata: { generationId, model: params.model },
    });
  }
}

export default router;
