import { Router } from 'express';
import { pictureRule } from '../lib/model-registry.js';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { generationLog, assets } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { buildWorkflow } from '../services/workflows/engine.js';
import { broadcastToWorkspace } from '../services/ws-broadcast.js';
import type { WorkflowType } from '../services/workflows/types.js';
import { resolveImageCall, type ImageCall } from '../services/workspace-keys.js';
import { beginPaidJob } from '../services/paid-jobs.js';
import { sendError, MissingApiKeyError, fail } from '../lib/http-errors.js';
import { plog } from '../lib/provider-log.js';
import { mediaCaller, ownPictureReference } from '../lib/own-media.js';
import { downloadToLocal, UPLOADS_DIR } from '../services/file-download.js';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { declareBody } from '../lib/strict-body.js';
import { trackGeneration, GenerationCanceledError, type CallControl, type GenerationControl, type ProviderCancelOutcome } from '../lib/generation-cancel.js';
import { recordWorkflowCanceled } from '../services/generation-canceled.js';

const router = Router();
router.use(requireAuth);

const workflowSchema = z.object({
  type: z.enum([
    'scene_coverage', 'character_action', 'dialogue_coverage',
    'time_jump', 'scene_jump', 'story_beats', 'broll_coverage', 'character_creation',
  ]),
  sourcePrompt: z.string().optional(),
  sourceImageUrl: z.string().optional(),
  sourceNodeId: z.string().optional(),
  characterName: z.string().optional(),
  locationName: z.string().optional(),
  additionalContext: z.string().optional(),
  numVariants: z.number().int().min(2).max(8).optional(),
  model: z.string().optional(),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  sceneId: z.string().uuid().optional(),
});

declareBody('POST', '/workflows/execute', workflowSchema);
router.post('/workflows/execute', async (req, res) => {
  try {
    const params = workflowSchema.parse(req.body);
    const userId = req.user!.userId;
    // The source picture is one of the caller's own uploads (sent as bytes) or an inline
    // picture: 404 `not_found` for anything else (lib/own-media.ts), before a key is read or a
    // step is announced or sent.
    if (params.sourceImageUrl) params.sourceImageUrl = await ownPictureReference(params.sourceImageUrl, 'sourceImageUrl', mediaCaller(req), { inline: true });

    // Build workflow steps
    const workflow = buildWorkflow({
      type: params.type as WorkflowType,
      sourcePrompt: params.sourcePrompt,
      sourceAssetUrl: params.sourceImageUrl,
      characterName: params.characterName,
      locationName: params.locationName,
      additionalContext: params.additionalContext,
      numVariants: params.numVariants,
    });

    // No key for the model's provider: 400 `missing_key`, before any step is announced or sent.
    // The key is this workspace's, resolved now and carried by this workflow's own steps.
    const call = await resolveImageCall(params.workspaceId, params.model || 'fal-ai/flux/dev');
    if (!call) {
      fail(res, 400, 'unknown_model', `Unknown model: ${params.model}`, { model: params.model });
      return;
    }

    // The steps send the source picture as a reference: a model that takes none would make six
    // pictures that ignore it. Refused before anything is announced or sent.
    const rule = pictureRule(params.model || 'fal-ai/flux/dev', 'image');
    if (params.sourceImageUrl && rule && rule.max === 0) {
      fail(res, 400, 'reference_not_supported', `${params.model} takes no reference picture.`, { model: params.model, max: 0 });
      return;
    }

    // A paid job from here until every step's result is stored (services/paid-jobs.ts).
    const jobDone = beginPaidJob('workflow');
    // (A random id: two workflows started in the same millisecond had the same `wf-<time>`.)
    const workflowId = `wf-${randomUUID()}`;
    const model = params.model || 'fal-ai/flux/dev';
    // Cancellable from here (DELETE /api/jobs/wf-…), before its id is answered. A
    // cancel stops the steps that have not started, ends the provider requests that are open,
    // and drops what comes after it (lib/generation-cancel.ts); the steps stored before it stay.
    const storedAssetIds: string[] = [];
    const control = trackGeneration(workflowId, {
      kind: 'workflow', userId, workspaceId: params.workspaceId, projectId: params.projectId,
      record: (summary) => recordWorkflowCanceled(workflowId, {
        workspaceId: params.workspaceId, userId, projectId: params.projectId, model, groupLabel: workflow.groupLabel,
        workflowType: params.type, stepCount: workflow.steps.length, storedAssetIds: [...storedAssetIds],
      }, summary),
    });

    // Notify start
    broadcastToWorkspace(params.workspaceId, {
      type: 'generation:started',
      payload: {
        generationId: workflowId,
        model: params.model || 'fal-ai/flux/dev',
        provider: 'workflow',
        prompt: `Workflow: ${workflow.groupLabel} (${workflow.steps.length} steps)`,
        userId,
        isWorkflow: true,
        workflowType: params.type,
        totalSteps: workflow.steps.length,
      },
      timestamp: new Date().toISOString(),
    });

    res.json({
      data: {
        workflowId,
        type: params.type,
        groupLabel: workflow.groupLabel,
        totalSteps: workflow.steps.length,
        status: 'processing',
      },
    });

    // Execute steps in parallel (batch)
    runWorkflow(workflowId, workflow, params, userId, call, control, storedAssetIds).catch((err) => {
      plog.error('Workflow error:', err);
    }).finally(() => { control.end(); jobDone(); });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    // A missing key is the user's to fix, not a server fault: its own status and body, no log line.
    if (!(err instanceof MissingApiKeyError)) plog.error('Workflow error:', err);
    sendError(res, err);
  }
});

/**
 * What one step hands its provider: the workflow's signal (a cancel ends the step's request) and
 * its `sending()`. The steps of a batch run at once, so each one's own provider cancel is kept
 * while it runs, and a cancel asks all of them (`removed` only when every one was removed).
 */
function stepControls(control: GenerationControl) {
  const open = new Set<() => Promise<ProviderCancelOutcome>>();
  control.providerCancel(async () => {
    const outcomes = await Promise.all([...open].map((cancel) => cancel().catch((): ProviderCancelOutcome => 'failed')));
    if (outcomes.length === 0) return 'none';
    if (outcomes.every((o) => o === 'removed')) return 'removed';
    return outcomes.find((o) => o !== 'removed') ?? 'failed';
  });
  return () => {
    let own: (() => Promise<ProviderCancelOutcome>) | undefined;
    const step: CallControl = {
      signal: control.signal,
      sending: () => control.sending(),
      providerCancel: (cancel) => { own = cancel; open.add(cancel); },
    };
    return { step, done: () => { if (own) open.delete(own); } };
  };
}

async function runWorkflow(
  workflowId: string,
  workflow: ReturnType<typeof buildWorkflow>,
  params: z.infer<typeof workflowSchema>,
  userId: string,
  call: ImageCall,
  control: GenerationControl,
  allAssetIds: string[],
) {
  const model = params.model || 'fal-ai/flux/dev';
  const allImages: { url: string; width: number; height: number; label: string }[] = [];
  const stepControl = stepControls(control);

  // Execute steps with concurrency limit of 3
  const concurrency = 3;
  const steps = [...workflow.steps];

  for (let i = 0; i < steps.length; i += concurrency) {
    // Cancelled: no step after it starts (and nothing of it is logged or told as completed).
    if (control.canceled) return;
    const batch = steps.slice(i, i + concurrency);

    await Promise.allSettled(
      batch.map(async (step) => {
        const { step: stepCall, done } = stepControl();
        // The files this step wrote that are not an asset yet: removed when it is cancelled.
        const written: string[] = [];
        try {
          control.throwIfCanceled();
          const result = await call.provider.generateImage({
            prompt: step.prompt,
            model,
            width: step.width,
            height: step.height,
            numImages: 1,
            seed: step.seed,
            referenceImageUrls: step.referenceImageUrls,
          }, call.auth, stepCall);
          // An answer after a cancel is dropped: nothing is downloaded.
          control.throwIfCanceled();

          for (const [n, img] of result.images.entries()) {
            // The result is fetched to this server now, like every other generation's. Before
            // 2026-11-16 a quick action stored the provider's own address as the asset (for
            // fal: an address on its CDN, public to whoever had it), or the whole image as a
            // `data:` URI in the database. When the download fails, the step fails.
            const ext = img.mimeType?.includes('jpeg') || img.mimeType?.includes('jpg') ? 'jpg' : img.mimeType?.includes('webp') ? 'webp' : 'png';
            const filename = `${workflowId}-${step.id}-${n}-${randomUUID().slice(0, 8)}.${ext}`;
            const downloaded = await downloadToLocal(img.url, filename);
            written.push(join(UPLOADS_DIR, filename));
            img.url = downloaded.localUrl;
            // The one point after which this step's picture is stored: after a cancel, nothing is.
            if (!control.commitStep()) throw new GenerationCanceledError(workflowId);
            written.pop();
            const [asset] = await db.insert(assets).values({
              workspaceId: params.workspaceId,
              projectId: params.projectId,
              type: 'image',
              url: img.url,
              filename,
              mimeType: img.mimeType,
              fileSize: downloaded.fileSize,
              width: img.width,
              height: img.height,
              metadata: {
                workflowId,
                workflowType: params.type,
                stepLabel: step.label,
                prompt: step.prompt,
                model,
                sourceImageUrl: params.sourceImageUrl,
                referenceImageUrls: step.referenceImageUrls,
              },
              createdById: userId,
            }).returning();

            allAssetIds.push(asset.id);
            allImages.push({ url: img.url, width: img.width, height: img.height, label: step.label });
          }

          // Progress update
          broadcastToWorkspace(params.workspaceId, {
            type: 'generation:progress',
            payload: {
              generationId: workflowId,
              completedSteps: allImages.length,
              totalSteps: workflow.steps.length,
              latestImage: result.images[0],
              stepLabel: step.label,
            },
            timestamp: new Date().toISOString(),
          });
        } catch (err) {
          if (control.canceled) {
            for (const file of written) { try { unlinkSync(file); } catch { /* already gone */ } }
            return;
          }
          plog.error(`Workflow step ${step.id} failed:`, err);
        } finally {
          done();
        }
      })
    );
  }
  // Cancelled during the last batch: the cancel wrote the row and told the clients. From here
  // the workflow is finishing, and a cancel is answered 409 `job_finished`.
  if (!control.commit()) return;

  // Log the complete workflow
  await db.insert(generationLog).values({
    workspaceId: params.workspaceId,
    userId,
    provider: 'workflow',
    model,
    prompt: `Workflow: ${workflow.groupLabel}`,
    status: 'completed',
    resultAssetIds: allAssetIds,
    metadata: {
      workflowType: params.type,
      groupLabel: workflow.groupLabel,
      stepCount: workflow.steps.length,
    },
    completedAt: new Date(),
  });

  // Notify completion
  broadcastToWorkspace(params.workspaceId, {
    type: 'generation:completed',
    payload: {
      generationId: workflowId,
      assets: allAssetIds,
      images: allImages,
      model,
      provider: 'workflow',
      isWorkflow: true,
      workflowType: params.type,
      groupLabel: workflow.groupLabel,
      sourceNodeId: params.sourceNodeId,
      sceneId: params.sceneId,
    },
    timestamp: new Date().toISOString(),
  });
}

// Get available workflow types
router.get('/workflows/types', (_req, res) => {
  res.json({
    data: [
      { id: 'scene_coverage', name: 'Scene Coverage', description: 'Generate 6-8 camera angles of a scene', icon: 'camera' },
      { id: 'character_action', name: 'Character Action', description: 'Generate a character in various poses/actions', icon: 'user' },
      { id: 'dialogue_coverage', name: 'Dialogue Coverage', description: 'Standard dialogue coverage angles', icon: 'message-square' },
      { id: 'time_jump', name: 'Time Jump', description: 'Same scene at different times of day/weather', icon: 'clock' },
      { id: 'scene_jump', name: 'Scene Jump', description: 'Move the scene to different locations', icon: 'map-pin' },
      { id: 'story_beats', name: 'Story Beats', description: 'Visualize key story moments', icon: 'book-open' },
      { id: 'broll_coverage', name: 'B-Roll Coverage', description: 'Generate cutaway and insert shots', icon: 'film' },
      { id: 'character_creation', name: 'Character Creation', description: 'Generate character reference sheet', icon: 'user-plus' },
    ],
  });
});

export default router;
