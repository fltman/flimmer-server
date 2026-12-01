import { Router } from 'express';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import fs from 'fs';
import { readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { db } from '../../db/index.js';
import { generationLog, assets, takes, shots, scenes } from '../../db/schema.js';
import { activeScene, activeShot } from '../../db/active.js';
import { broadcastToWorkspace } from '../../services/ws-broadcast.js';
import { createNotification } from '../../services/notifications.js';
import { downloadToLocal, UPLOADS_DIR } from '../../services/file-download.js';
import { getAudioTracks } from '../audio.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { runMedia, runEncode, finite, requireFfmpeg } from '../../services/ffmpeg-exec.js';
import { aacEncoder, ffmpegCaps, h264Encoder } from '../../lib/ffmpeg-caps.js';
import { finalTrimArgs, parseClipProbe, trimVideoArgs, type ClipProbe } from '../../lib/lipsync-args.js';
import { uploadsDir } from '../../lib/paths.js';
import { mediaCaller, ownMediaFile } from '../../lib/own-media.js';
import { requireProviderKey } from '../../services/workspace-keys.js';
import { pollWait } from '../../lib/poll-wait.js';
import { trackGeneration, GenerationCanceledError, type GenerationControl } from '../../lib/generation-cancel.js';
import { recordGenerationCanceled } from '../../services/generation-canceled.js';
import { beginPaidJob } from '../../services/paid-jobs.js';
import { plog } from '../../lib/provider-log.js';
import { plainTransport } from '../../lib/provider-hosts.js';
import { requireLipsyncModel } from '../../lib/lipsync-models.js';
import { runFalLipsync, LipsyncJobError } from '../../services/fal-lipsync.js';
import type { FalCleanup } from '../../services/fal-storage.js';
import { dbFalUploadLedger, markFalJobRunning, sweepLeftoverFalUploads, workspaceFalUploadAccess } from '../../services/fal-upload-ledger.js';

import { clientMessage } from '../../lib/client-errors.js';
import { declareBody } from '../../lib/strict-body.js';
import { fail, errorCodeOf } from '../../lib/http-errors.js';
const router = Router();

/** Probe a media file's duration using ffprobe. Returns -1 on failure. */
export function probeDuration(filePath: string): number {
  try {
    const out = runMedia('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath], 10000)
      .toString().trim();
    const d = parseFloat(out);
    return isFinite(d) ? d : -1;
  } catch {
    return -1;
  }
}

/** The provider's result as the final trim needs it: its frame rate and whether it has sound. */
function probeClip(filePath: string): ClipProbe {
  try {
    return parseClipProbe(runMedia('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,r_frame_rate,avg_frame_rate', '-of', 'json', filePath], 10000).toString());
  } catch {
    return { rate: null, hasAudio: true };
  }
}

/** Trim (or pad) a video to an exact visible region using ffmpeg.
 * `sourceStart` is the slip-edit offset (clipStartOffset) — only the portion
 * starting at that point and lasting `duration` seconds is kept. Padding via
 * tpad handles the case where the source file is shorter than needed.
 *
 * We use OUTPUT seek (`-ss` after `-i`) for frame-accurate precision, which
 * matters for lipsync models that validate that video and audio durations
 * line up. Slower than input seek but reliable. */
async function trimVideo(
  videoPath: string,
  sourceStart: number,
  duration: number,
  outputFilename: string,
): Promise<string> {
  const outputPath = join(UPLOADS_DIR, outputFilename);
  const command = trimVideoArgs(videoPath, finite(sourceStart, 'sourceStart'), finite(duration, 'duration'), outputPath, h264Encoder());
  plog.log('[Lipsync] trimVideo:', command.args.join(' '));
  runEncode(command, 120000);
  const actualDur = probeDuration(outputPath);
  plog.log(`[Lipsync] trimVideo result: requested=${duration}s, actual=${actualDur}s, file=${outputFilename}`);
  return `/uploads/generated/${outputFilename}`;
}

/** Extract a time slice of audio using ffmpeg. */
export async function extractAudioSlice(
  audioFilePath: string,
  startTime: number,
  duration: number,
  outputFilename: string,
): Promise<string> {
  const outputPath = join(UPLOADS_DIR, outputFilename);
  const args = ['-y', '-i', audioFilePath, '-ss', finite(startTime, 'startTime'), '-t', finite(duration, 'duration'),
    '-c:a', 'pcm_s16le', outputPath];
  plog.log('[Lipsync] extractAudioSlice:', args.join(' '));
  runMedia('ffmpeg', args, 60000);
  const actualDur = probeDuration(outputPath);
  plog.log(`[Lipsync] extractAudioSlice result: requested=${duration}s, actual=${actualDur}s`);
  return `/uploads/generated/${outputFilename}`;
}

/** Extract audio directly from a video file, respecting a slip-edit offset
 * and duration. Used when the user chooses to lipsync against the audio
 * embedded in the video clip itself. Output seek for precision. */
async function extractAudioFromVideo(
  videoFilePath: string,
  sourceStart: number,
  duration: number,
  outputFilename: string,
): Promise<string> {
  const outputPath = join(UPLOADS_DIR, outputFilename);
  const start = finite(sourceStart, 'sourceStart');
  const dur = finite(duration, 'duration');
  // -vn strips video; apad=whole_dur pads with silence to exactly `duration`
  // seconds even if the source audio stream is shorter. -t caps output.
  const args = ['-y', '-i', videoFilePath, ...(start > 0 ? ['-ss', start] : []), '-vn', '-af', `apad=whole_dur=${dur}`,
    '-t', dur, '-c:a', 'pcm_s16le', outputPath];
  plog.log('[Lipsync] extractAudioFromVideo:', args.join(' '));
  runMedia('ffmpeg', args, 60000);
  const actualDur = probeDuration(outputPath);
  plog.log(`[Lipsync] extractAudioFromVideo result: requested=${duration}s, actual=${actualDur}s`);
  return `/uploads/generated/${outputFilename}`;
}

const generateLipsyncSchema = z.object({
  videoUrl: z.string(),
  /** Set when audioSource === 'track'. Ignored when audioSource === 'video'. */
  audioTrackId: z.string().optional(),
  /** Which audio source to use: an uploaded audio track or the audio embedded
   *  in the video clip itself. Defaults to 'track' for backwards compatibility. */
  audioSource: z.enum(['track', 'video']).default('track'),
  shotStartTime: z.number(),
  shotDuration: z.number(),
  /** Slip-edit / soft-crop: only the portion of the video starting at this
   *  offset (for shotDuration seconds) is sent to the lipsync model. Saves
   *  money by not processing unseen frames. */
  clipStartOffset: z.number().default(0),
  audioTimelineOffset: z.number().default(0),
  audioTrimStart: z.number().default(0),
  model: z.string(),
  workspaceId: z.string(),
  projectId: z.string().optional(),
  shotId: z.string().optional(),
  clipId: z.string().optional(),
});

declareBody('POST', '/ai/generate-lipsync', generateLipsyncSchema);
router.post('/ai/generate-lipsync', asyncHandler(async (req, res) => {
  const params = generateLipsyncSchema.parse(req.body);
  // Only the lip-sync models Flimmer runs (lib/lipsync-models.ts): 400 `unknown_lipsync_model`
  // before a key is read, a row is written, a file is cut or anything is uploaded.
  requireLipsyncModel(params.model);
  // The video is one of the caller's own uploads, and ffmpeg gets the file the server resolved
  // itself: never the client's text (lib/own-media.ts). Anything else (another workspace's file,
  // another address, a `file:` or `concat:` URL, a path outside uploads, a link out of it): 404
  // `not_found`, before a key is read, a row is written or anything is cut.
  const video = await ownMediaFile(params.videoUrl, 'videoUrl', mediaCaller(req));
  requireFfmpeg('Lip sync');
  // Before anything is sent to (and billed by) the provider: this ffmpeg must be able to
  // encode the trimmed video and the finished clip.
  { const caps = ffmpegCaps(); h264Encoder(caps); aacEncoder(caps); }
  const userId = req.user!.userId;

  // This workspace's fal key (services/workspace-keys.ts), kept by this request's own job.
  // 400 `missing_key`, before a row is written or anything is sent.
  const falApiKey = await requireProviderKey(params.workspaceId, 'fal');
  // How the video and the sound are uploaded: private (the default) or public with an expiry,
  // as the workspace has chosen (services/fal-upload-ledger.ts). Never changed during a job.
  const uploadAccess = await workspaceFalUploadAccess(params.workspaceId);

  // Resolve audio source. When sourcing from the video's embedded audio we
  // don't need an audio track at all.
  const audioTracks = await getAudioTracks(params.projectId || '');
  let track: ReturnType<typeof audioTracks.find> = undefined;
  if (params.audioSource === 'track') {
    if (!params.audioTrackId) {
      fail(res, 400, 'invalid_request', 'audioTrackId is required when audioSource is "track"');
      return;
    }
    track = audioTracks.find((t) => t.id === params.audioTrackId);
    if (!track) {
      fail(res, 404, 'not_found', 'Audio track not found', { what: 'audio_track' });
      return;
    }

    // If we know which shot this lipsync is for, reject tracks whose
    // story scope doesn't match. Prevents the client accidentally (or
    // maliciously) using audio from a sibling story in the same project.
    if (params.shotId) {
      const [shotRow] = await db.select({ sceneId: shots.sceneId })
        .from(shots).where(and(eq(shots.id, params.shotId), activeShot));
      if (shotRow) {
        const [targetScene] = await db.select({ storyId: scenes.storyId })
          .from(scenes).where(and(eq(scenes.id, shotRow.sceneId), activeScene));
        const targetStoryId = targetScene?.storyId;

        let trackSceneId: string | undefined;
        if (track.sceneId) {
          trackSceneId = track.sceneId;
        } else if (track.linkedShotId) {
          const [linkedShot] = await db.select({ sceneId: shots.sceneId })
            .from(shots).where(and(eq(shots.id, track.linkedShotId), activeShot));
          trackSceneId = linkedShot?.sceneId;
        }

        if (trackSceneId && targetStoryId) {
          // scenes-scope: include-deleted (which story the audio belongs to; its scene may be in the trash)
          const [trackScene] = await db.select({ storyId: scenes.storyId })
            .from(scenes).where(eq(scenes.id, trackSceneId));
          if (trackScene && trackScene.storyId !== targetStoryId) {
            fail(res, 400, 'invalid_request', 'Audio track belongs to a different story');
            return;
          }
        }
      }
    }
  }

  // A paid job from here until its result is stored (services/paid-jobs.ts).
  const jobDone = beginPaidJob('lipsync');
  let logEntry: typeof generationLog.$inferSelect;
  let control: GenerationControl;
  try {
  [logEntry] = await db.insert(generationLog).values({
    workspaceId: params.workspaceId,
    userId,
    provider: 'fal',
    model: params.model,
    prompt: `Lipsync: ${params.model}`,
    status: 'processing',
    projectId: params.projectId,
    metadata: {
      type: 'lipsync',
      videoUrl: params.videoUrl,
      audioSource: params.audioSource,
      audioTrackId: params.audioTrackId,
      shotStartTime: params.shotStartTime,
      shotDuration: params.shotDuration,
      clipStartOffset: params.clipStartOffset,
      falUploadAccess: uploadAccess,
    },
  }).returning();
  // Cancellable from here (DELETE /api/jobs/:id), before its id is answered.
  control = trackGeneration(logEntry.id, {
    kind: 'lipsync', userId, workspaceId: params.workspaceId, projectId: params.projectId,
    record: (summary) => recordGenerationCanceled(logEntry.id, params.workspaceId, 'lipsync', summary).then(() => undefined),
  });

  broadcastToWorkspace(params.workspaceId, {
    type: 'generation:started',
    payload: {
      generationId: logEntry.id,
      generationType: 'lipsync',
      model: params.model,
      provider: 'fal',
      userId,
    },
    timestamp: new Date().toISOString(),
  });

  res.json({
    data: {
      generationId: logEntry.id,
      status: 'processing',
    },
  });

  } catch (err) { jobDone(); throw err; }

  // Run in background
  const jobId = logEntry.id;
  const notRunning = markFalJobRunning(jobId);
  const sliceFilename = `lipsync-audio-${jobId}.wav`;
  const trimmedFilename = `lipsync-video-${jobId}.mp4`;
  const rawFilename = `lipsync-raw-${jobId}.mp4`;
  // What became of the uploads at fal, once the job at fal is over: also told when a later
  // step here (the final cut, the database) is what fails.
  let uploadsCleanup: FalCleanup | undefined;
  (async () => {
    try {
      // The file the route resolved before anything else: the video trim and the (optional)
      // video-audio extraction both read it.
      const videoLocalPath = video.file;

      if (params.audioSource === 'video') {
        // Pull audio straight from the video clip, respecting the same
        // slip-edit offset we'll apply to the video. This guarantees the
        // audio matches the visible frames.
        await extractAudioFromVideo(
          videoLocalPath,
          params.clipStartOffset,
          params.shotDuration,
          sliceFilename,
        );
      } else {
        // track must be set here (validated above)
        const audioFileSeek = (params.shotStartTime - params.audioTimelineOffset) + params.audioTrimStart;
        const audioFilePath = uploadsDir('audio', track!.filename);
        await extractAudioSlice(
          audioFilePath,
          Math.max(0, audioFileSeek),
          params.shotDuration,
          sliceFilename,
        );
      }

      // Fail fast if the extraction produced an empty/unreadable file. Without
      // this check, fal.ai received a 138-byte header-only WAV and rejected
      // the request with "Audio duration is too short" — expensive to debug.
      const extractedPath = join(UPLOADS_DIR, sliceFilename);
      const extractedDur = probeDuration(extractedPath);
      if (extractedDur < 0.5) {
        throw new Error(
          `Audio extraction produced ${extractedDur.toFixed(2)}s. ` +
          `Check that audioTimelineOffset (${params.audioTimelineOffset}) lines up with the track's position — ` +
          `a seek past the end of the audio file yields an empty slice.`,
        );
      }

      broadcastToWorkspace(params.workspaceId, {
        type: 'generation:progress',
        payload: { generationId: logEntry.id, progress: 10, message: 'Audio extracted, trimming video...' },
      });

      // Trim the video to exactly the visible region (clipStartOffset -> +duration).
      // This is the key cost-saver: fal.ai is billed per processed frame, so
      // we must never send material that will end up cropped out.
      await trimVideo(
        videoLocalPath,
        params.clipStartOffset,
        params.shotDuration,
        trimmedFilename,
      );

      // Upload (with an expiry and the workspace's access mode), submit, poll, download the
      // result here, and delete the uploads at fal however it went (services/fal-lipsync.ts).
      const job = await runFalLipsync<{ localUrl: string; fileSize: number }>({
        model: params.model,
        key: falApiKey,
        access: uploadAccess,
        workspaceId: params.workspaceId,
        generationId: jobId,
        video: { bytes: readFileSync(join(UPLOADS_DIR, trimmedFilename)), contentType: 'video/mp4' },
        audio: { bytes: readFileSync(join(UPLOADS_DIR, sliceFilename)), contentType: 'audio/wav' },
        signal: control.signal,
        control,
        onProgress: (progress, message) => broadcastToWorkspace(params.workspaceId, {
          type: 'generation:progress',
          payload: { generationId: jobId, progress, message },
        }),
      }, {
        fetch: plainTransport,
        ledger: dbFalUploadLedger,
        wait: pollWait,
        download: (resultUrl) => downloadToLocal(resultUrl, rawFilename),
      });
      const downloaded = job.downloaded;
      const falCleanup: FalCleanup = job.cleanup;
      uploadsCleanup = falCleanup;

      // An answer after a cancel is dropped (lib/generation-cancel.ts).
      control.throwIfCanceled();
      const videoFilename = `lipsync-${logEntry.id}.mp4`;
      const trimmedOutputPath = join(UPLOADS_DIR, videoFilename);
      const rawLocalPath = join(UPLOADS_DIR, rawFilename);
      {
        const caps = ffmpegCaps();
        // The shot's length in whole frames, and the sound ending on the sample where the
        // picture ends (lib/lipsync-args.ts says what that is, and how).
        runEncode(finalTrimArgs(rawLocalPath, finite(params.shotDuration, 'shotDuration'), trimmedOutputPath,
          h264Encoder(caps), aacEncoder(caps), probeClip(rawLocalPath), caps), 60000);
        downloaded.localUrl = `/uploads/generated/${videoFilename}`;
        try { unlinkSync(rawLocalPath); } catch { /* ignore */ }
      }

      // The one point after which the result is stored and the job can no longer be cancelled.
      if (!control.commit()) throw new GenerationCanceledError(logEntry.id);
      const [asset] = await db.insert(assets).values({
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        type: 'video',
        url: downloaded.localUrl,
        filename: videoFilename,
        mimeType: 'video/mp4',
        fileSize: downloaded.fileSize,
        metadata: {
          generationId: logEntry.id,
          type: 'lipsync',
          model: params.model,
          sourceVideoUrl: params.videoUrl,
        },
        createdById: userId,
      }).returning();

      // Generate a still thumbnail for the lipsync video (first frame).
      // Without this, the asset.thumbnailUrl and shot.thumbnailUrl end up
      // pointing at the .mp4 itself, and Timeline/filmstrip skips video
      // URLs when rendering an <img>, so the tile renders blank.
      let lipsyncThumbUrl: string | null = null;
      try {
        const { generateVideoThumbnail } = await import('../../services/thumbnails.js');
        lipsyncThumbUrl = await generateVideoThumbnail(trimmedOutputPath, asset.id);
        if (lipsyncThumbUrl) {
          await db.update(assets)
            .set({ thumbnailUrl: lipsyncThumbUrl })
            .where(eq(assets.id, asset.id));
        }
      } catch (thumbErr) {
        plog.warn('[Lipsync] thumbnail generation failed:', thumbErr);
      }

      let newTakeId: string | undefined;
      if (params.shotId) {
        const clipId = params.clipId || null;
        const existingTakes = clipId
          ? await db.select().from(takes).where(and(eq(takes.shotId, params.shotId), eq(takes.clipId, clipId)))
          : await db.select().from(takes).where(eq(takes.shotId, params.shotId));
        const nextVersion = existingTakes.length + 1;

        if (clipId) {
          await db.update(takes).set({ isSelected: false })
            .where(and(eq(takes.shotId, params.shotId), eq(takes.clipId, clipId)));
        } else {
          await db.update(takes).set({ isSelected: false })
            .where(eq(takes.shotId, params.shotId));
        }

        const [newTake] = await db.insert(takes).values({
          shotId: params.shotId,
          clipId,
          assetId: asset.id,
          version: nextVersion,
          isSelected: true,
        }).returning();
        newTakeId = newTake.id;

        // Use the still thumbnail if we got one; otherwise fall back to the
        // video URL (which the filmstrip will skip — but the preview still
        // works since the NLE preview uses the video directly).
        await db.update(shots)
          .set({ thumbnailUrl: lipsyncThumbUrl || downloaded.localUrl, updatedAt: new Date() })
          .where(eq(shots.id, params.shotId));
      }

      // The register's price (fal's page: per minute of video, or LatentSync's up to 40 s and
      // then per second) for the shot's length, else fal's price list for the model.
      const { calculateFalCost } = await import('../../services/ai/fal-pricing.js');
      const { lipsyncCost: registerCost } = await import('../../services/ai/registry-models.js');
      const lipsyncCost = registerCost(params.model, params.shotDuration) ?? await calculateFalCost(falApiKey, params.model, {
        outputDurationSec: params.shotDuration,
      });

      await db.update(generationLog)
        .set({
          status: 'completed',
          cost: lipsyncCost,
          resultAssetIds: [asset.id],
          completedAt: new Date(),
          metadata: {
            ...(logEntry.metadata as Record<string, unknown> || {}),
            inferenceTime: job.inferenceTime,
            // What became of the two files at fal: how many were deleted, and for any that
            // were not, why (they are tried again later). No addresses.
            falCleanup,
          },
        })
        .where(eq(generationLog.id, logEntry.id));

      broadcastToWorkspace(params.workspaceId, {
        type: 'generation:completed',
        payload: {
          generationId: logEntry.id,
          generationType: 'lipsync',
          assets: [asset.id],
          video: {
            url: downloaded.localUrl,
          },
          model: params.model,
          shotId: params.shotId,
          clipId: params.clipId,
          takeId: newTakeId,
          userId,
          falCleanup,
        },
        timestamp: new Date().toISOString(),
      });

      createNotification(userId, {
        userId,
        workspaceId: params.workspaceId,
        type: 'generation_complete',
        title: 'Lipsync complete',
        message: `Lipsync video generated successfully`,
        metadata: { generationId: logEntry.id, model: params.model, assetId: asset.id },
      });

    } catch (err) {
      // Cancelled: its row and its event are the cancel's; the finished film goes too.
      if (control.canceled) {
        try { unlinkSync(join(UPLOADS_DIR, `lipsync-${logEntry.id}.mp4`)); } catch { /* not made */ }
        return;
      }
      plog.error('Lipsync generation error:', err);
      const message = clientMessage(err);
      // A typed reason (`fal_upload_refused`, `fal_private_input_unreadable`, …) and what
      // became of the uploads, when the job got as far as fal.
      // Else the code the error would have had as an HTTP answer (a provider's refusal:
      // `provider_error`, `provider_out_of_credits`, `provider_key_rejected`, with `provider`).
      const general = errorCodeOf(err);
      const code = err instanceof LipsyncJobError ? err.code : general.code;
      const errorProvider = err instanceof LipsyncJobError ? undefined : general.provider;
      const falCleanup = err instanceof LipsyncJobError ? err.cleanup : uploadsCleanup;
      await db.update(generationLog)
        .set({
          status: 'failed',
          error: message,
          completedAt: new Date(),
          metadata: {
            ...(logEntry.metadata as Record<string, unknown> || {}),
            ...(code ? { errorCode: code } : {}),
            ...(errorProvider ? { errorProvider } : {}),
            ...(falCleanup ? { falCleanup } : {}),
          },
        })
        .where(eq(generationLog.id, logEntry.id));

      broadcastToWorkspace(params.workspaceId, {
        type: 'generation:failed',
        payload: { generationId: logEntry.id, generationType: 'lipsync', error: message, ...(code ? { code } : {}), ...(errorProvider ? { provider: errorProvider } : {}), ...(falCleanup ? { falCleanup } : {}) },
        timestamp: new Date().toISOString(),
      });
    } finally {
      // The cut video and sound, and the provider's raw result: only ever stepping stones.
      for (const name of [sliceFilename, trimmedFilename, rawFilename]) {
        try { unlinkSync(join(UPLOADS_DIR, name)); } catch { /* not made, or already gone */ }
      }
      notRunning();
      // Anything a failed deletion left at fal, this job's or an earlier one's.
      void sweepLeftoverFalUploads().catch(() => undefined);
    }
  })().finally(() => { control.end(); jobDone(); });
}));

export default router;
