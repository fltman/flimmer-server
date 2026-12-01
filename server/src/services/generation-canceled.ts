/**
 * How a cancelled job is written down and told (lib/generation-cancel.ts says how it is
 * cancelled). Its row says `canceled`, never `failed`, with what is known of the cost in
 * `metadata.canceled`: `{ mayHaveBeenCharged, providerSent, providerCancel, at }`. `cost` stays
 * null: a price that may or may not have been charged is unknown, and a total never counts it as
 * one.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { generationLog } from '../db/schema.js';
import { broadcastToProject, broadcastToWorkspace } from './ws-broadcast.js';
import { getJob, saveJob } from './jobs.js';
import type { CancelSummary } from '../lib/generation-cancel.js';

export function canceledMetadata(summary: CancelSummary): { canceled: CancelSummary & { at: string } } {
  return { canceled: { ...summary, at: new Date().toISOString() } };
}

/** An image, video, lip-sync or portrait job (`generation_log`): the row, then `generation:canceled`. */
export async function recordGenerationCanceled(
  generationId: string, workspaceId: string, generationType: 'image' | 'video' | 'lipsync' | 'portrait', summary: CancelSummary,
): Promise<boolean> {
  const rows = await db.update(generationLog)
    .set({
      status: 'canceled', error: null, cost: null, completedAt: new Date(),
      metadata: sql`coalesce(${generationLog.metadata}, '{}'::jsonb) || ${JSON.stringify(canceledMetadata(summary))}::jsonb`,
    })
    .where(and(eq(generationLog.id, generationId), inArray(generationLog.status, ['pending', 'processing'])))
    .returning({ id: generationLog.id });
  if (rows.length === 0) return false;
  broadcastToWorkspace(workspaceId, {
    type: 'generation:canceled',
    payload: { generationId, generationType, mayHaveBeenCharged: summary.mayHaveBeenCharged, providerCancel: summary.providerCancel },
    timestamp: new Date().toISOString(),
  });
  return true;
}

/** An upscale or a 3D world (`async_jobs`): the row, then `upscale:canceled` / `world3d:canceled`. */
export async function recordAsyncJobCanceled(jobId: string, summary: CancelSummary): Promise<boolean> {
  const job = await getJob(jobId);
  if (!job) return false;
  const saved = await saveJob(jobId, { status: 'canceled', error: null, metadata: { ...(job.metadata ?? {}), ...canceledMetadata(summary) } });
  if (!saved) return false;
  const event = {
    type: `${job.kind}:canceled`,
    payload: { jobId, mayHaveBeenCharged: summary.mayHaveBeenCharged, providerCancel: summary.providerCancel },
    timestamp: new Date().toISOString(),
  };
  if (job.projectId) void broadcastToProject(job.projectId, job.workspaceId, event).catch(() => undefined);
  else broadcastToWorkspace(job.workspaceId, event);
  return true;
}

/**
 * A workflow (routes/workflows.ts): it has no row while it runs, so its cancel
 * writes one, `canceled`, with the assets of the steps that were stored before the cancel and
 * what is known of the cost; then `generation:canceled` with the workflow's id.
 */
export async function recordWorkflowCanceled(
  workflowId: string,
  info: { workspaceId: string; userId: string; projectId?: string | null; model: string; groupLabel: string; workflowType: string; stepCount: number; storedAssetIds: string[] },
  summary: CancelSummary,
): Promise<void> {
  await db.insert(generationLog).values({
    workspaceId: info.workspaceId,
    userId: info.userId,
    projectId: info.projectId ?? undefined,
    provider: 'workflow',
    model: info.model,
    prompt: `Workflow: ${info.groupLabel}`,
    status: 'canceled',
    resultAssetIds: info.storedAssetIds,
    metadata: { workflowId, workflowType: info.workflowType, groupLabel: info.groupLabel, stepCount: info.stepCount, ...canceledMetadata(summary) },
    completedAt: new Date(),
  });
  broadcastToWorkspace(info.workspaceId, {
    type: 'generation:canceled',
    payload: { generationId: workflowId, generationType: 'workflow', mayHaveBeenCharged: summary.mayHaveBeenCharged, providerCancel: summary.providerCancel },
    timestamp: new Date().toISOString(),
  });
}
