import { Router } from 'express';
import { and, desc, eq, gt, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { generationLog } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { getJob, listUserJobs } from '../services/jobs.js';
import { isFinished, publicJob, type JobStatus } from '../lib/job-state.js';
import { cancelGeneration, liveGeneration, type CancelSummary, type GenerationKind } from '../lib/generation-cancel.js';
import { recordAsyncJobCanceled, recordGenerationCanceled } from '../services/generation-canceled.js';
import { fail } from '../lib/http-errors.js';

const router = Router();
router.use(requireAuth);

/** In-flight generations older than this are assumed lost (e.g. the server restarted). */
const GENERATION_WINDOW_MS = 20 * 60 * 1000;
const MAX_RECENT_MS = 60 * 60 * 1000;

/**
 * GET /api/projects/:projectId/jobs — the caller's own jobs in the project, so a client can
 * re-attach them after it (or the server) restarted. Returns the ones still running;
 * `?recent=<seconds>` adds jobs that finished within that time (at most an hour).
 * Project membership is checked by the policy; other members' jobs are never returned.
 */
router.get('/projects/:projectId/jobs', asyncHandler(async (req, res) => {
  const userId = req.user!.userId;
  const projectId = String(req.params.projectId);
  const recentSeconds = Number(req.query.recent ?? 0);
  const recentMs = Number.isFinite(recentSeconds) && recentSeconds > 0
    ? Math.min(recentSeconds * 1000, MAX_RECENT_MS) : 0;

  const jobs = (await listUserJobs(userId, projectId, recentMs)).map(publicJob);

  // Image/video generations already live in generation_log; report the running ones too.
  const rows = await db.select({
    id: generationLog.id,
    workspaceId: generationLog.workspaceId,
    status: generationLog.status,
    prompt: generationLog.prompt,
    model: generationLog.model,
    width: generationLog.width,
    height: generationLog.height,
    metadata: generationLog.metadata,
    createdAt: generationLog.createdAt,
  }).from(generationLog)
    .where(and(
      eq(generationLog.userId, userId),
      eq(generationLog.projectId, projectId),
      inArray(generationLog.status, ['pending', 'processing']),
      gt(generationLog.createdAt, new Date(Date.now() - GENERATION_WINDOW_MS)),
    ))
    .orderBy(desc(generationLog.createdAt))
    .limit(50);

  const generations = rows.flatMap((r) => {
    const type = (r.metadata as Record<string, unknown> | null)?.type;
    if (type !== undefined && type !== 'video') return []; // lipsync etc. are tied to a shot
    return [{
      id: r.id,
      kind: type === 'video' ? 'video' : 'image',
      workspaceId: r.workspaceId,
      projectId,
      userId,
      status: r.status,
      progress: null,
      resultUrl: null,
      error: null,
      metadata: { prompt: r.prompt, model: r.model, width: r.width, height: r.height },
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.createdAt.toISOString(),
      completedAt: null,
    }];
  });

  res.json({ data: [...jobs, ...generations] });
}));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The kind of a `generation_log` row, as its `metadata.type` says (a picture has none). */
function rowKind(metadata: unknown): 'image' | 'video' | 'lipsync' | 'portrait' {
  const type = (metadata as Record<string, unknown> | null)?.type;
  return type === 'video' || type === 'lipsync' || type === 'portrait' ? type : 'image';
}

function canceledAnswer(id: string, kind: GenerationKind, summary: CancelSummary) {
  return { data: { id, kind, status: 'canceled', ...summary } };
}

/**
 * DELETE /api/jobs/:jobId — cancels the caller's own running generation: a picture or a film
 * (the generation id), a lip sync or a talking portrait (also a generation id), an upscale or a
 * 3D world (the job id). How, and what it means for the cost: lib/generation-cancel.ts.
 *
 *   200 { data: { id, kind, status: "canceled", providerSent, providerCancel, mayHaveBeenCharged } }
 *   409 `job_finished` { status }: it has finished (or is storing its result) and stays as it is
 *   404 `not_found`: no such job, or it is someone else's (a job is cancelled by whoever started it)
 *
 * A job that this process is no longer running (the server restarted) and whose row still says
 * it runs is written `canceled` here; whatever was asked of its provider is out of reach, so it
 * may have been charged.
 */
router.delete('/jobs/:jobId', asyncHandler(async (req, res): Promise<void> => {
  const userId = req.user!.userId;
  const id = String(req.params.jobId);
  const notFound = () => fail(res, 404, 'not_found', 'No such job.', { what: 'job' });
  const finished = (status: string) => fail(res, 409, 'job_finished', `The job has already finished (${status}); nothing was cancelled.`, { status });

  const live = liveGeneration(id);
  if (live) {
    if (live.userId !== userId) { notFound(); return; }
    if (live.finishing) { finished('completed'); return; }
    const answer = await cancelGeneration(id);
    if (answer.outcome === 'canceled') { res.json(canceledAnswer(id, answer.kind, answer.summary)); return; }
    if (answer.outcome === 'finishing') { finished('completed'); return; }
  }

  // Not running in this process: its row.
  const lost: CancelSummary = { providerSent: true, providerCancel: 'none', mayHaveBeenCharged: true };
  if (UUID_RE.test(id)) {
    const [row] = await db.select({ id: generationLog.id, userId: generationLog.userId, workspaceId: generationLog.workspaceId, status: generationLog.status, metadata: generationLog.metadata })
      .from(generationLog).where(eq(generationLog.id, id));
    if (row) {
      if (row.userId !== userId) { notFound(); return; }
      if (row.status !== 'pending' && row.status !== 'processing') { finished(row.status); return; }
      const kind = rowKind(row.metadata);
      if (!(await recordGenerationCanceled(id, row.workspaceId, kind, lost))) { finished('completed'); return; }
      res.json(canceledAnswer(id, kind, lost));
      return;
    }
  }
  const job = await getJob(id);
  if (!job || job.userId !== userId) { notFound(); return; }
  if (isFinished(job.status as JobStatus)) { finished(job.status); return; }
  // A 3D world is made on this server: nothing was sent anywhere.
  const summary: CancelSummary = job.kind === 'world3d' ? { providerSent: false, providerCancel: 'none', mayHaveBeenCharged: false } : lost;
  if (!(await recordAsyncJobCanceled(id, summary))) { finished('completed'); return; }
  res.json(canceledAnswer(id, job.kind, summary));
}));

export default router;
