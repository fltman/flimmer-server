import { Router } from 'express';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import sharp from 'sharp';
import { join } from 'path';
import { unlinkSync } from 'fs';
import { logActivity } from '../../services/activity.js';
import { db } from '../../db/index.js';
import { generationLog, assets, users } from '../../db/schema.js';
import { costBoundSet } from '../../lib/cost-bound.js';
import { broadcastToWorkspace } from '../../services/ws-broadcast.js';
import { createNotification } from '../../services/notifications.js';
import { resolveImageCall, type ImageCall } from '../../services/workspace-keys.js';
import { downloadToLocal, UPLOADS_DIR } from '../../services/file-download.js';
import { autoAnalyzeAsset } from '../../services/vision-analyze.js';
import { generateImageThumbnail } from '../../services/thumbnails.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { beginPaidJob } from '../../services/paid-jobs.js';
import { plog } from '../../lib/provider-log.js';
import { mediaCaller, ownPictureReference } from '../../lib/own-media.js';

import { clientMessage } from '../../lib/client-errors.js';
import { declareBody } from '../../lib/strict-body.js';
import { pictureRule } from '../../lib/model-registry.js';
import { imageCostBound } from '../../services/ai/registry-models.js';
import { fail, errorCodeOf, failedJobMetadata, ProviderError } from '../../lib/http-errors.js';
import { trackGeneration, GenerationCanceledError, type GenerationControl } from '../../lib/generation-cancel.js';
import { recordGenerationCanceled } from '../../services/generation-canceled.js';
const router = Router();

const optionalUuid = z.union([
  z.string().uuid(),
  z.literal(''),
  z.null(),
]).optional().transform((v) => (v ? v : undefined));

const optionalString = z.union([
  z.string(),
  z.null(),
]).optional().transform((v) => (v ? v : undefined));

const generateSchema = z.object({
  prompt: z.string().min(1).max(10000),
  negativePrompt: optionalString,
  model: z.string(),
  width: z.number().int().min(256).max(2048),
  height: z.number().int().min(256).max(2048),
  seed: z.number().int().optional().nullable().transform((v) => v ?? undefined),
  numImages: z.number().int().min(1).max(4).default(1),
  stylePreset: optionalString,
  referenceImageUrls: z.array(z.string()).max(8).optional().nullable().transform((v) => v ?? undefined),
  workspaceId: z.string().uuid(),
  projectId: optionalUuid,
  sceneId: optionalUuid,
  styleReferenceId: optionalUuid,
  styleReferenceName: z.string().optional(),
});

async function getUserName(userId: string): Promise<string> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId), columns: { name: true } });
  return user?.name || 'Unknown';
}

declareBody('POST', '/ai/generate', generateSchema);
router.post('/ai/generate', asyncHandler(async (req, res) => {
  const params = generateSchema.parse(req.body);
  const userId = req.user!.userId;
  // Reference pictures are the caller's own uploads (sent to the provider as bytes) or inline
  // pictures: 404 `not_found` for anything else (lib/own-media.ts), before a key is read, a row
  // is written or anything is sent. No provider is given an address to fetch.
  if (params.referenceImageUrls) {
    const caller = mediaCaller(req);
    const checked: string[] = [];
    for (const [i, ref] of params.referenceImageUrls.entries()) checked.push(await ownPictureReference(ref, `referenceImageUrls[${i}]`, caller, { inline: true }));
    params.referenceImageUrls = checked;
  }

  // The provider and THIS workspace's key for it (a custom model: its own address and key),
  // resolved now and carried by this request's own job. No key for the model's provider:
  // 400 `missing_key`, before anything is logged or sent.
  const call = await resolveImageCall(params.workspaceId, params.model);
  if (!call) {
    fail(res, 400, 'unknown_model', `Unknown model: ${params.model}`, { model: params.model });
    return;
  }
  const provider = call.provider;
  // A reference picture for a model that takes none did nothing : it is refused now, before anything is written or sent, as is a request
  // without one for a model that needs one.
  const rule = pictureRule(params.model, 'image');
  const refCount = params.referenceImageUrls?.length ?? 0;
  if (rule && refCount > rule.max) {
    fail(res, 400, 'reference_not_supported', rule.max === 0 ? `${params.model} takes no reference picture.` : `${params.model} takes at most ${rule.max} reference pictures.`, { model: params.model, max: rule.max });
    return;
  }
  if (rule?.required && refCount === 0) {
    fail(res, 400, 'reference_required', `${params.model} needs a reference picture.`, { model: params.model });
    return;
  }

  // A paid job from here until its result is stored (services/paid-jobs.ts).
  const jobDone = beginPaidJob('image');
  let logEntry: typeof generationLog.$inferSelect;
  let control: GenerationControl;
  try {
  [logEntry] = await db.insert(generationLog).values({
    workspaceId: params.workspaceId,
    userId,
    provider: provider.name,
    model: params.model,
    prompt: params.prompt,
    negativePrompt: params.negativePrompt,
    seed: params.seed,
    width: params.width,
    height: params.height,
    status: 'processing',
    projectId: params.projectId,
    styleReferenceId: params.styleReferenceId,
    metadata: { stylePreset: params.stylePreset, sceneId: params.sceneId, styleReferenceName: params.styleReferenceName },
  }).returning();
  // Cancellable from here (DELETE /api/jobs/:id), before its id is answered.
  control = trackGeneration(logEntry.id, {
    kind: 'image', userId, workspaceId: params.workspaceId, projectId: params.projectId,
    record: (summary) => recordGenerationCanceled(logEntry.id, params.workspaceId, 'image', summary).then(() => undefined),
  });

  broadcastToWorkspace(params.workspaceId, {
    type: 'generation:started',
    payload: {
      generationId: logEntry.id,
      model: params.model,
      provider: provider.name,
      prompt: params.prompt,
      userId,
    },
    timestamp: new Date().toISOString(),
  });

  const estimatedCost = provider.estimateCost(params);
  const estimatedCostBound = estimatedCost !== null ? imageCostBound(params.model) : undefined;
  res.json({
    data: {
      generationId: logEntry.id,
      status: 'processing',
      estimatedCost,
      // A price per megapixel is the most it can cost.
      ...(estimatedCostBound ? { estimatedCostBound } : {}),
    },
  });

  } catch (err) { jobDone(); throw err; }

  runGeneration(logEntry.id, params, userId, call, control).catch((err) => {
    plog.error('Background generation error:', err);
  }).finally(() => { control.end(); jobDone(); });
}));

async function runGeneration(
  generationId: string,
  params: z.infer<typeof generateSchema>,
  userId: string,
  call: ImageCall,
  control: GenerationControl,
) {
  // Every file this job wrote: removed again if it is cancelled before its result is stored.
  const written: string[] = [];
  try {
    const result = await call.provider.generateImage({
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      model: params.model,
      width: params.width,
      height: params.height,
      seed: params.seed,
      numImages: params.numImages,
      stylePreset: params.stylePreset,
      referenceImageUrls: params.referenceImageUrls,
    }, call.auth, control);
    // An answer after a cancel is dropped: nothing is downloaded (lib/generation-cancel.ts).
    control.throwIfCanceled();

    const assetIds: string[] = [];
    // Only what is stored on this server becomes an asset and is told to clients. An image
    // whose download failed is left out; its address at the provider is never kept instead.
    const stored: typeof result.images = [];
    const toStore: { img: typeof result.images[number]; localUrl: string; filename: string; fileSize: number; width: number; height: number }[] = [];
    let notStored: unknown = null;
    for (let i = 0; i < result.images.length; i++) {
      control.throwIfCanceled();
      const img = result.images[i];
      let localUrl: string;
      let fileSize = 0;
      const ext = img.mimeType?.includes('jpeg') || img.mimeType?.includes('jpg') ? 'jpg' : 'png';
      const filename = `img-${generationId}-${i}.${ext}`;
      let realWidth = img.width;
      let realHeight = img.height;
      try {
        const downloaded = await downloadToLocal(img.url, filename);
        written.push(join(UPLOADS_DIR, filename));
        localUrl = downloaded.localUrl;
        fileSize = downloaded.fileSize;

        // What came back must BE a picture (PNG, JPEG or WebP, read from its own bytes): an
        // answer of something else (a provider's error page, text, a cut-off file) is removed
        // again and is no asset (the provider rules: an unusable answer leaves
        // nothing half made). Until 2026-11-17 such a file became an asset with its size unread.
        const filepath = join(UPLOADS_DIR, filename);
        const meta = await sharp(filepath).metadata().catch(() => null);
        if (!meta || !['png', 'jpeg', 'webp'].includes(meta.format ?? '') || !meta.width || !meta.height) {
          try { unlinkSync(filepath); } catch { /* already gone */ }
          throw new ProviderError(call.provider.name, `${call.provider.name} answered with a file that is not a picture.`);
        }
        realWidth = meta.width;
        realHeight = meta.height;
        img.width = realWidth;
        img.height = realHeight;
        img.mimeType = meta.format === 'jpeg' ? 'image/jpeg' : `image/${meta.format}`;
        img.url = localUrl;
      } catch (e) {
        plog.error(`[Download] Failed to download image ${i}:`, e);
        notStored = e;
        continue;
      }
      toStore.push({ img, localUrl, filename, fileSize, width: realWidth, height: realHeight });
    }

    // The one point after which the result is stored and the job can no longer be cancelled.
    if (toStore.length > 0 && !control.commit()) throw new GenerationCanceledError(generationId);
    for (const { img, localUrl, filename, fileSize, width: realWidth, height: realHeight } of toStore) {
      stored.push(img);

      const [asset] = await db.insert(assets).values({
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        type: 'image',
        url: localUrl,
        filename,
        mimeType: img.mimeType,
        fileSize,
        width: realWidth,
        height: realHeight,
        metadata: {
          generationId,
          prompt: params.prompt,
          negativePrompt: params.negativePrompt,
          model: params.model,
          provider: result.provider,
          seed: img.seed,
          stylePreset: params.stylePreset,
        },
        createdById: userId,
      }).returning();
      assetIds.push(asset.id);

      autoAnalyzeAsset(asset.id, localUrl, params.workspaceId); // only with AUTO_ANALYZE_UPLOADS=true

      const thumbSourcePath = join(UPLOADS_DIR, filename);
      generateImageThumbnail(thumbSourcePath, asset.id).then((thumbUrl) => {
        if (thumbUrl) db.update(assets).set({ thumbnailUrl: thumbUrl }).where(eq(assets.id, asset.id)).catch(() => {});
      }).catch(() => {});
    }

    if (assetIds.length === 0) {
      throw notStored instanceof Error ? notStored : new Error('The provider returned no image');
    }

    await db.update(generationLog)
      .set({
        status: 'completed',
        cost: result.cost,
        // A cost that is Flimmer's upper bound says so (lib/cost-bound.ts).
        ...costBoundSet(result.costBound, result.cost),
        resultAssetIds: assetIds,
        completedAt: new Date(),
      })
      .where(eq(generationLog.id, generationId));

    logActivity(params.workspaceId, userId, 'generated_image', 'asset', assetIds[0], { model: params.model, prompt: params.prompt.slice(0, 100) });

    const userName = await getUserName(userId);
    broadcastToWorkspace(params.workspaceId, {
      type: 'generation:completed',
      payload: {
        generationId,
        assets: assetIds,
        images: stored,
        model: params.model,
        provider: result.provider,
        prompt: params.prompt,
        negativePrompt: params.negativePrompt,
        stylePreset: params.stylePreset,
        seed: stored[0]?.seed,
        referenceImageUrls: params.referenceImageUrls,
        cost: result.cost,
        ...(result.costBound ? { costBound: result.costBound } : {}),
        durationMs: result.durationMs,
        sceneId: params.sceneId,
        userId,
        userName,
        createdAt: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    });

    const promptPreview = params.prompt.length > 80 ? params.prompt.slice(0, 80) + '...' : params.prompt;
    createNotification(userId, {
      userId,
      workspaceId: params.workspaceId,
      type: 'generation_complete',
      title: 'Image generation complete',
      message: `"${promptPreview}" finished (${stored.length} image${stored.length > 1 ? 's' : ''})`,
      metadata: { generationId, model: params.model, assetIds },
    });
  } catch (err) {
    // Cancelled: its files go, its row and its event are the cancel's (services/generation-canceled.ts).
    if (control.canceled) {
      for (const file of written) { try { unlinkSync(file); } catch { /* already gone */ } }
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
      title: 'Image generation failed',
      message: `"${promptPreview}" failed: ${clientMessage(err)}`,
      metadata: { generationId, model: params.model },
    });
  }
}

export default router;
