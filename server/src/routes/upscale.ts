import { Router } from 'express';
import fs from 'fs';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/index.js';
import { assets } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { broadcastToWorkspace, broadcastToProject } from '../services/ws-broadcast.js';
import { providerKey } from '../services/workspace-keys.js';
import { pollWait } from '../lib/poll-wait.js';
import { submitFalUpscale, falUpscaleStatus, falUpscaleResult, falUpscaleCancel } from '../services/fal-upscale.js';
import { falQueueCancel, trackGeneration, waitUnlessCanceled, GenerationCanceledError, type GenerationControl } from '../lib/generation-cancel.js';
import { recordAsyncJobCanceled } from '../services/generation-canceled.js';
import { beginPaidJob } from '../services/paid-jobs.js';
import { contentTypeOf } from '../services/safe-media.js';
import { inlineImage, mediaCaller, readOwnMedia } from '../lib/own-media.js';
import { generateImageThumbnail } from '../services/thumbnails.js';
import { UPLOADS_DIR } from '../services/file-download.js';
import { downloadImageTo } from '../lib/save-image.js';
import { sendError, errorBody, MissingApiKeyError, failWith, fail } from '../lib/http-errors.js';
import { workspaceRole } from '../services/access.js';
import { seesProjectRow } from '../services/project-visibility.js';
import { createJob, getJob, saveJob, registerJobResumer } from '../services/jobs.js';
import { pollJob, type JobProvider, type JobRecord, type ProviderState } from '../lib/job-state.js';
import { plog, redact } from '../lib/provider-log.js';
import { declareBody } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);


// Jobs live in Postgres (services/jobs.ts) so they survive a restart. The fal key is never
// stored with them: it is looked up from the workspace when polling starts or resumes.
// Progress is only kept in memory (it is an estimate and changes every poll).
const liveProgress = new Map<string, number>();

function emit(job: JobRecord, event: { type: string; payload: Record<string, unknown> }) {
  const message = { ...event, timestamp: new Date().toISOString() };
  if (job.projectId) void broadcastToProject(job.projectId, job.workspaceId, message).catch(() => undefined);
  else broadcastToWorkspace(job.workspaceId, message);
}

// ============================================
// POST /api/ai/upscale — Start an upscale job
// ============================================

const upscaleSchema = z.object({
  // One of this server's own uploads (`/uploads/…`, or that path on this server's address) or an
  // inline picture; checked in the route (lib/own-media.ts).
  imageUrl: z.string().min(1),
  scale: z.union([z.literal(2), z.literal(4)]),
  model: z.string().optional(),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  /** Canvas node the result replaces; echoed back so a client can re-attach the job. */
  nodeId: z.string().max(200).optional(),
});

declareBody('POST', '/ai/upscale', upscaleSchema);
router.post('/ai/upscale', async (req, res) => {
  let jobDone = () => {};
  try {
    const params = upscaleSchema.parse(req.body);
    const userId = req.user!.userId;
    // 404 `not_found` for anything that is not one of the caller's own files (lib/own-media.ts)
    // and 400 `media_reference_refused` for a bad inline picture, before a key is read, a job
    // is made or anything is sent.
    let imageBytes: string;
    if (/^data:/i.test(params.imageUrl)) {
      inlineImage(params.imageUrl, 'imageUrl');
      imageBytes = params.imageUrl;
    } else {
      const own = await readOwnMedia(params.imageUrl, 'imageUrl', mediaCaller(req));
      imageBytes = `data:${contentTypeOf(own.file)};base64,${own.data.toString('base64')}`;
    }

    const falKey = await providerKey(params.workspaceId, 'fal');
    if (!falKey) {
      const missing = new MissingApiKeyError('fal');
      failWith(res, missing.status, errorBody(missing));
      return;
    }
    // The picture goes to fal as bytes, always: one of this server's own uploads read from
    // disk, or the inline picture the client sent. fal is never given an address to fetch
    // (lib/own-media.ts); `imageBytes` was checked before the key was read.
    const imageForFal = imageBytes;

    // A paid job from here until its result is stored (services/paid-jobs.ts).
    jobDone = beginPaidJob('upscale');

    // Submit to fal.ai queue
    const falResponse = await submitFalUpscale(falKey, { image_url: imageForFal, scale: params.scale });

    if (!falResponse.ok) {
      const errBody = await falResponse.text();
      // fal's validation errors repeat the input they refused, which here is the picture itself.
      plog.error('fal.ai queue submit failed:', falResponse.status, redact(errBody).slice(0, 500));
      jobDone();
      fail(res, 502, 'provider_error', 'Failed to submit upscale job to fal.ai', { provider: 'fal' });
      return;
    }

    const falData = await falResponse.json() as { request_id: string; status?: string };
    const requestId = falData.request_id;

    const jobId = `upscale-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const job = await createJob({
      id: jobId,
      kind: 'upscale',
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      userId,
      status: 'processing',
      provider: 'fal',
      providerRequestId: requestId,
      // (an inline data: URL would bloat the row; the job only needs a reference)
      metadata: { imageUrl: params.imageUrl.length <= 2048 ? params.imageUrl : null, scale: params.scale, ...(params.nodeId ? { nodeId: params.nodeId } : {}) },
    });

    // Cancellable from here (DELETE /api/jobs/:id): fal is asked to stop with its queue's own
    // cancel. It is already with fal, so a cancel may have been charged unless fal removed it
    // from its queue before it ran.
    const control = trackGeneration(jobId, {
      kind: 'upscale', userId, workspaceId: params.workspaceId, projectId: params.projectId,
      record: (summary) => recordAsyncJobCanceled(jobId, summary).then(() => { liveProgress.delete(jobId); }),
    });
    control.sending();
    control.providerCancel(() => falQueueCancel(() => falUpscaleCancel(falKey, requestId)));

    emit(job, {
      type: 'upscale:started',
      payload: { jobId, imageUrl: params.imageUrl, scale: params.scale, userId },
    });

    // Return immediately, client will poll
    res.json({
      data: {
        jobId,
        status: 'processing',
      },
    });

    // Poll fal.ai in the background and complete the job
    void runUpscale(job, falKey, control).finally(() => { control.end(); jobDone(); });
  } catch (err) {
    jobDone();
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    plog.error('Upscale error:', err);
    sendError(res, err);
  }
});

// ============================================
// GET /api/ai/upscale/:jobId/status
// ============================================

router.get('/ai/upscale/:jobId/status', async (req, res) => {
  try {
    const job = await getJob(req.params.jobId);
    // Only the job's owner, or a member of its workspace who sees its project (for a job of no
    // project: the owner and admins; services/project-visibility.ts), may see it.
    if (!job || job.kind !== 'upscale'
      || (job.userId !== req.user!.userId && !(await seesProjectRow(job.workspaceId, req.user!.userId, job.projectId ?? null, job.userId)))) {
      fail(res, 404, 'not_found', 'Upscale job not found', { what: 'upscale_job' });
      return;
    }
    const meta = job.metadata ?? {};
    res.json({
      data: {
        status: job.status,
        progress: job.status === 'completed' ? 100 : liveProgress.get(job.id) ?? job.progress ?? undefined,
        result: job.status === 'completed' && job.resultUrl
          ? { url: job.resultUrl, width: Number(meta.width ?? 0), height: Number(meta.height ?? 0) }
          : undefined,
        error: job.error ?? undefined,
      },
    });
  } catch (err) {
    plog.error('Upscale status error:', err);
    sendError(res, err);
  }
});

// ============================================
// Background polling for fal.ai completion
// ============================================

/** fal.ai queue as a job provider. `falKey` stays in this closure only. */
function falProvider(falKey: string, control?: GenerationControl): JobProvider {
  return {
    async status(requestId): Promise<ProviderState> {
      const res = await falUpscaleStatus(falKey, requestId);
      if (!res.ok) return { state: 'unknown' };
      const data = await res.json() as { status: string; progress?: number };
      if (data.status === 'IN_PROGRESS') return { state: 'running', progress: data.progress };
      if (data.status === 'IN_QUEUE') return { state: 'queued', progress: data.progress };
      if (data.status === 'COMPLETED') return { state: 'completed' };
      if (data.status === 'FAILED') return { state: 'failed', error: 'fal.ai upscale job failed' };
      return { state: 'unknown' };
    },
    async complete(job) {
      const res = await falUpscaleResult(falKey, String(job.providerRequestId));
      if (!res.ok) throw new Error('Failed to fetch upscale result');
      const data = await res.json() as { image?: { url: string; width: number; height: number }; output?: string };
      const remote = data.image || { url: data.output || '', width: 0, height: 0 };
      if (!remote.url) throw new Error('The upscale finished without a result image');

      const meta = job.metadata ?? {};
      const scale = Number(meta.scale ?? 0);
      // The result is fetched to this server's own storage now (three tries). fal's address is
      // never stored or shown, not as the asset and not in its metadata: it is public to
      // whoever has it and Flimmer asks fal to expire it after a day (lib/fal-lifecycle.ts).
      // When the download fails, the job fails and says why.
      const assetId = uuidv4();
      let saved: Awaited<ReturnType<typeof downloadImageTo>> = null;
      for (let attempt = 1; attempt <= 3 && !saved; attempt++) {
        if (attempt > 1) await pollWait(2000);
        saved = await downloadImageTo(remote.url, UPLOADS_DIR, 'upscale', assetId);
      }
      if (!saved) {
        throw new Error('The upscale finished, but the image could not be fetched to this server, so nothing was stored. The provider may have charged for it.');
      }
      // The one point after which the result is stored; after a cancel the file goes again.
      if (control && !control.commit()) {
        try { fs.unlinkSync(saved.filePath); } catch { /* already gone */ }
        throw new GenerationCanceledError(job.id);
      }
      const url = `/uploads/generated/${saved.fileName}`;
      const width = saved.width ?? remote.width ?? 0;
      const height = saved.height ?? remote.height ?? 0;
      const thumbnailUrl = await generateImageThumbnail(saved.filePath, assetId);

      await db.insert(assets).values({
        id: assetId,
        workspaceId: job.workspaceId,
        projectId: job.projectId,
        type: 'image',
        url,
        thumbnailUrl,
        filename: saved.fileName,
        mimeType: saved.mimeType,
        fileSize: saved.fileSize,
        width: width || undefined,
        height: height || undefined,
        metadata: {
          upscaleJobId: job.id,
          originalUrl: meta.imageUrl,
          scale,
          storedLocally: true,
        },
        createdById: job.userId,
      });
      return { resultUrl: url, metadata: { assetId, width, height, storedLocally: true } };
    },
  };
}

async function runUpscale(job: JobRecord, falKey: string, control?: GenerationControl) {
  try {
    const done = await pollJob(job, falProvider(falKey, control), {
      save: saveJob,
      sleep: (ms) => waitUnlessCanceled(pollWait(ms), control?.signal).catch(() => undefined),
      canceled: () => control?.canceled ?? false,
      onProgress: (j) => { if (j.progress != null) liveProgress.set(j.id, j.progress); },
    });
    liveProgress.delete(job.id);
    if (control?.canceled) return;
    announce(done);
  } catch (err) {
    liveProgress.delete(job.id);
    plog.error('Background upscale poll error:', err);
  }
}

function announce(job: JobRecord) {
  const meta = job.metadata ?? {};
  if (job.status === 'completed') {
    emit(job, {
      type: 'upscale:completed',
      payload: {
        jobId: job.id,
        assetId: meta.assetId,
        url: job.resultUrl,
        width: meta.width,
        height: meta.height,
        originalUrl: meta.imageUrl,
        scale: meta.scale,
      },
    });
  } else if (job.status === 'failed') {
    emit(job, { type: 'upscale:failed', payload: { jobId: job.id, error: job.error ?? 'Upscale failed' } });
  }
}

// After a restart: keep polling fal for jobs that were in flight (see services/jobs.ts).
registerJobResumer('upscale', (job) => {
  void (async () => {
    const falKey = await providerKey(job.workspaceId, 'fal').catch(() => '');
    if (!falKey) {
      const error = 'No fal.ai API key is configured for this workspace any more, so the job could not be resumed.';
      if (await saveJob(job.id, { status: 'failed', error })) announce({ ...job, status: 'failed', error });
      return;
    }
    // Resumed after a restart: still a paid job until its result is stored.
    let jobDone = () => {};
    try { jobDone = beginPaidJob('upscale'); } catch { /* held: it is polled all the same */ }
    // Cancellable as when it started.
    const control = trackGeneration(job.id, {
      kind: 'upscale', userId: job.userId, workspaceId: job.workspaceId, projectId: job.projectId,
      record: (summary) => recordAsyncJobCanceled(job.id, summary).then(() => { liveProgress.delete(job.id); }),
    });
    control.sending();
    if (job.providerRequestId) {
      const requestId = job.providerRequestId;
      control.providerCancel(() => falQueueCancel(() => falUpscaleCancel(falKey, requestId)));
    }
    await runUpscale(job, falKey, control).finally(() => { control.end(); jobDone(); });
  })().catch((err) => plog.error('Resume upscale failed:', err));
});

/** Tells clients about a job that was failed during recovery. */
export const announceUpscale = announce;

export default router;
