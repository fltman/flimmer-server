/**
 * A TALKING PORTRAIT: a shot's still picture and a sound under it make a film of the person
 * speaking (Hedra Character 3, services/ai/hedra.ts). The new film becomes the shot's
 * selected take, as a lip sync's does. It is NOT lip sync: Hedra makes a new film from a
 * still, and no Hedra model takes a film and a sound (the providers' documentation), so lip sync stays fal's.
 *
 * What is sent, and how: the picture (this server's own upload, as PNG bytes) and the sound
 * under the shot (cut here to the shot's length, as WAV bytes) are uploaded to Hedra
 * (`POST /v3/files`), the job is submitted and polled, and the film is fetched WITHOUT the key
 * from the presigned address Hedra names. An answer of no use (no film, a "film" that is not
 * one, a download that fails) fails the job and leaves nothing: no asset, no take, the shot as
 * it was, no file of the job in the uploads folder. Hedra's uploads expire there after an hour
 * and are deleted by Hedra about a day later; Hedra documents no call to delete them sooner.
 *
 * Hedra's terms are shown where its key is entered (rule 8): only pictures and sound of
 * yourself. Not tried with a real call.
 */
import { Router } from 'express';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import sharp from 'sharp';
import { db } from '../../db/index.js';
import { generationLog, assets, takes, shots } from '../../db/schema.js';
import { broadcastToWorkspace } from '../../services/ws-broadcast.js';
import { createNotification } from '../../services/notifications.js';
import { downloadToLocal, UPLOADS_DIR } from '../../services/file-download.js';
import { getAudioTracks } from '../audio.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { checkUploadedFilm, requireFfmpeg } from '../../services/ffmpeg-exec.js';
import { uploadsDir } from '../../lib/paths.js';
import { mediaCaller, ownMediaFile } from '../../lib/own-media.js';
import { requireProviderKey } from '../../services/workspace-keys.js';
import { beginPaidJob } from '../../services/paid-jobs.js';
import { plog } from '../../lib/provider-log.js';
import { modelsOf } from '../../lib/model-registry.js';
import { portraitCost, portraitResolution } from '../../services/ai/registry-models.js';
import { hedraUpload, runHedraJob } from '../../services/ai/hedra.js';
import { nearestAspectRatio } from '../../services/ai/aspect.js';
import { extractAudioSlice, probeDuration } from './lipsync.js';
import { clientMessage } from '../../lib/client-errors.js';
import { declareBody } from '../../lib/strict-body.js';
import { fail, errorCodeOf, failedJobMetadata, ProviderError } from '../../lib/http-errors.js';
import { trackGeneration, GenerationCanceledError, type GenerationControl } from '../../lib/generation-cancel.js';
import { recordGenerationCanceled } from '../../services/generation-canceled.js';

const router = Router();

/** The talking-portrait models Flimmer runs: the register's (kind `portrait`). */
export const PORTRAIT_MODELS: readonly string[] = Object.freeze(modelsOf('portrait').map((m) => m.id));

/** The ratios Hedra Character 3 takes ("1:1, 4:3, 3:4, 16:9, 9:16, 9:21, 21:9"). */
const PORTRAIT_RATIOS: readonly [string, number][] = [['1:1', 1], ['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3], ['3:4', 3 / 4], ['21:9', 21 / 9], ['9:21', 9 / 21]];
/** "Start frame. At most 10.4 MB." */
const MAX_PICTURE_BYTES = 10_485_760;

const portraitSchema = z.object({
  /** The shot's picture: one of this server's own uploads. */
  imageUrl: z.string(),
  audioTrackId: z.string(),
  shotStartTime: z.number(),
  shotDuration: z.number().positive().max(600),
  audioTimelineOffset: z.number().default(0),
  audioTrimStart: z.number().default(0),
  model: z.string(),
  /** What the person does while speaking (Hedra requires a prompt). */
  prompt: z.string().max(2000).optional(),
  workspaceId: z.string(),
  projectId: z.string().optional(),
  shotId: z.string().optional(),
});

declareBody('POST', '/ai/generate-talking-portrait', portraitSchema);
router.post('/ai/generate-talking-portrait', asyncHandler(async (req, res) => {
  const params = portraitSchema.parse(req.body);
  // Only the register's models: 400 before a key is read, a row is written or anything is sent.
  if (!PORTRAIT_MODELS.includes(params.model)) {
    fail(res, 400, 'unknown_model', `Unknown talking-portrait model. Flimmer can run: ${PORTRAIT_MODELS.join(', ')}`, { model: params.model });
    return;
  }
  // The picture is one of the caller's own uploads (lib/own-media.ts: else 404), and a picture.
  const picture = await ownMediaFile(params.imageUrl, 'imageUrl', mediaCaller(req));
  const meta = await sharp(picture.file).metadata().catch(() => null);
  if (!meta?.width || !meta.height) {
    fail(res, 400, 'invalid_request', 'The shot\'s selected take is not a picture. A talking portrait is made from a still picture.');
    return;
  }
  requireFfmpeg('A talking portrait');
  const userId = req.user!.userId;
  // This workspace's Hedra key (services/workspace-keys.ts): 400 `missing_key` before anything is written.
  const hedraKey = await requireProviderKey(params.workspaceId, 'hedra');

  const track = (await getAudioTracks(params.projectId || '')).find((t) => t.id === params.audioTrackId);
  if (!track) {
    fail(res, 404, 'not_found', 'Audio track not found', { what: 'audio_track' });
    return;
  }

  const jobDone = beginPaidJob('portrait');
  let logEntry: typeof generationLog.$inferSelect;
  let control: GenerationControl;
  try {
    [logEntry] = await db.insert(generationLog).values({
      workspaceId: params.workspaceId,
      userId,
      provider: 'hedra',
      model: params.model,
      prompt: params.prompt || 'Talking portrait',
      status: 'processing',
      projectId: params.projectId,
      metadata: { type: 'portrait', imageUrl: picture.url, audioTrackId: params.audioTrackId, shotDuration: params.shotDuration },
    }).returning();
    // Cancellable from here (DELETE /api/jobs/:id). Hedra documents no cancel of a job: a cancel
    // stops waiting, and the job may still run and be charged at Hedra.
    control = trackGeneration(logEntry.id, {
      kind: 'portrait', userId, workspaceId: params.workspaceId, projectId: params.projectId,
      record: (summary) => recordGenerationCanceled(logEntry.id, params.workspaceId, 'portrait', summary).then(() => undefined),
    });
    broadcastToWorkspace(params.workspaceId, {
      type: 'generation:started',
      payload: { generationId: logEntry.id, generationType: 'portrait', model: params.model, provider: 'hedra', userId },
      timestamp: new Date().toISOString(),
    });
    res.json({ data: { generationId: logEntry.id, status: 'processing', estimatedCost: portraitCost(params.model, params.shotDuration) } });
  } catch (err) { jobDone(); throw err; }

  const jobId = logEntry.id;
  const sliceFilename = `portrait-audio-${jobId}.wav`;
  const rawFilename = `portrait-raw-${jobId}.mp4`;
  const videoFilename = `portrait-${jobId}.mp4`;
  const progress = (value: number, message: string) => broadcastToWorkspace(params.workspaceId, {
    type: 'generation:progress', payload: { generationId: jobId, progress: value, message },
  });
  (async () => {
    let finished = false;
    let madeAsset: string | undefined;
    let madeTake: string | undefined;
    try {
      const audioFileSeek = (params.shotStartTime - params.audioTimelineOffset) + params.audioTrimStart;
      await extractAudioSlice(uploadsDir('audio', track.filename), Math.max(0, audioFileSeek), params.shotDuration, sliceFilename);
      const slicePath = join(UPLOADS_DIR, sliceFilename);
      // "each from 0.5s to 600s"
      const seconds = probeDuration(slicePath);
      if (seconds < 0.5) throw new Error(`The sound under the shot is ${Math.max(0, seconds).toFixed(2)} s long; Hedra needs at least half a second.`);

      // The picture as PNG bytes, within Hedra's size for a start frame.
      let png = await sharp(picture.file).rotate().png().toBuffer();
      if (png.length > MAX_PICTURE_BYTES) png = await sharp(picture.file).rotate().resize(2048, 2048, { fit: 'inside' }).jpeg({ quality: 90 }).toBuffer();
      control.throwIfCanceled();
      progress(10, 'Uploading the picture and the sound to Hedra...');
      const imageHandle = await hedraUpload(hedraKey, png, png[0] === 0x89 ? 'image/png' : 'image/jpeg', png[0] === 0x89 ? 'portrait.png' : 'portrait.jpg', control.signal);
      const audioHandle = await hedraUpload(hedraKey, readFileSync(slicePath), 'audio/wav', 'sound.wav', control.signal);
      control.throwIfCanceled();

      const output = await runHedraJob(hedraKey, params.model, {
        prompt: params.prompt?.trim() || 'The person in the picture speaks naturally.',
        aspect_ratio: nearestAspectRatio(meta.width!, meta.height!, PORTRAIT_RATIOS),
        // The resolution the price is reckoned at (the register's price `call`: 720p).
        resolution: portraitResolution(params.model),
        start_image: { source: 'url', url: imageHandle },
        audio: { source: 'url', url: audioHandle },
      }, { onProgress: (p, m) => progress(Math.max(15, p), m), control });
      // An answer after a cancel is dropped: nothing is downloaded (lib/generation-cancel.ts).
      control.throwIfCanceled();

      // The result's address is Hedra's answer: fetched WITHOUT the key, public addresses only.
      const downloaded = await downloadToLocal(output.url, rawFilename);
      const rawPath = join(UPLOADS_DIR, rawFilename);
      try {
        checkUploadedFilm(rawPath, '', rawFilename);
      } catch {
        throw new ProviderError('hedra', 'Hedra answered with a file that is not a film.');
      }
      const videoPath = join(UPLOADS_DIR, videoFilename);
      // The stored name is the job's own; the provider's raw name is a stepping stone.
      const { renameSync } = await import('fs');
      // The one point after which the result is stored and the job can no longer be cancelled.
      if (!control.commit()) throw new GenerationCanceledError(jobId);
      renameSync(rawPath, videoPath);
      const localUrl = `/uploads/generated/${videoFilename}`;

      const [asset] = await db.insert(assets).values({
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        type: 'video',
        url: localUrl,
        filename: videoFilename,
        mimeType: 'video/mp4',
        fileSize: downloaded.fileSize,
        width: output.width,
        height: output.height,
        metadata: { generationId: jobId, type: 'portrait', model: params.model, provider: 'hedra', sourceImageUrl: picture.url },
        createdById: userId,
      }).returning();
      madeAsset = asset.id;

      let thumbUrl: string | null = null;
      try {
        const { generateVideoThumbnail } = await import('../../services/thumbnails.js');
        thumbUrl = await generateVideoThumbnail(videoPath, asset.id);
        if (thumbUrl) await db.update(assets).set({ thumbnailUrl: thumbUrl }).where(eq(assets.id, asset.id));
      } catch (thumbErr) {
        plog.warn('[Portrait] thumbnail generation failed:', thumbErr);
      }

      let newTakeId: string | undefined;
      if (params.shotId) {
        const existing = await db.select().from(takes).where(eq(takes.shotId, params.shotId));
        await db.update(takes).set({ isSelected: false }).where(eq(takes.shotId, params.shotId));
        const [take] = await db.insert(takes).values({
          shotId: params.shotId, clipId: null, assetId: asset.id, version: existing.length + 1, isSelected: true,
        }).returning();
        newTakeId = take.id;
        madeTake = take.id;
        await db.update(shots).set({ thumbnailUrl: thumbUrl || localUrl, updatedAt: new Date() })
          .where(and(eq(shots.id, params.shotId)));
      }

      await db.update(generationLog)
        .set({ status: 'completed', cost: portraitCost(params.model, params.shotDuration), resultAssetIds: [asset.id], completedAt: new Date() })
        .where(eq(generationLog.id, jobId));
      finished = true;
      broadcastToWorkspace(params.workspaceId, {
        type: 'generation:completed',
        payload: {
          generationId: jobId, generationType: 'portrait', assets: [asset.id], video: { url: localUrl, thumbnailUrl: thumbUrl ?? undefined },
          model: params.model, provider: 'hedra', shotId: params.shotId, takeId: newTakeId, userId, cost: portraitCost(params.model, params.shotDuration),
        },
        timestamp: new Date().toISOString(),
      });
      createNotification(userId, {
        userId, workspaceId: params.workspaceId, type: 'generation_complete', title: 'Talking portrait complete',
        message: 'The talking portrait is ready', metadata: { generationId: jobId, model: params.model, assetId: asset.id },
      });
    } catch (err) {
      // Cancelled: its row and its event are the cancel's; the files go below.
      if (control.canceled) return;
      plog.error('Talking portrait error:', err);
      // Nothing half made: a take or an asset made before a later step failed is taken back.
      if (madeTake) await db.delete(takes).where(eq(takes.id, madeTake)).catch(() => {});
      if (madeAsset) await db.delete(assets).where(eq(assets.id, madeAsset)).catch(() => {});
      const failure = errorCodeOf(err);
      await db.update(generationLog)
        .set({
          status: 'failed', error: clientMessage(err), completedAt: new Date(),
          metadata: { ...(logEntry.metadata as Record<string, unknown> || {}), ...failedJobMetadata(failure) },
        })
        .where(eq(generationLog.id, jobId));
      broadcastToWorkspace(params.workspaceId, {
        type: 'generation:failed',
        payload: { generationId: jobId, generationType: 'portrait', error: clientMessage(err), ...failure },
        timestamp: new Date().toISOString(),
      });
    } finally {
      // The cut sound and the provider's raw result: only ever stepping stones. The finished film
      // stays only when the job finished.
      const leftovers = finished ? [sliceFilename, rawFilename] : [sliceFilename, rawFilename, videoFilename];
      for (const name of leftovers) {
        try { unlinkSync(join(UPLOADS_DIR, name)); } catch { /* not made, or already gone */ }
      }
    }
  })().finally(() => { control.end(); jobDone(); });
}));

export default router;
