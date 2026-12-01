import { Router } from 'express';
import { generationOfLiveProject } from '../../services/project-trash.js';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { generationLog, assets } from '../../db/schema.js';
import { rowCostBound } from '../../lib/cost-bound.js';
import { activeAsset } from '../../db/active.js';
import { assetsWithUrl } from '../assets.js';
import { asyncHandler, param } from '../../middleware/asyncHandler.js';

import { fail } from '../../lib/http-errors.js';
import { projectScopeOf, inVisibleProject, seesProjectRow } from '../../services/project-visibility.js';
const router = Router();

// Get generation history
// The generations of a project in the trash are left out (services/project-trash.ts), here and
// when one is asked for by id. The audit-trail exports below are NOT filtered by the trash: they
// are the record of what was sent to a provider and paid for, and a record with holes is no record.
// All of them show an editor or viewer of the workspace only the projects they are a member of
// (and generations of no project); the workspace's owner and admins see every project
// (services/project-visibility.ts). A generation of another project asked for by id is 404.
router.get('/workspaces/:workspaceId/generations', asyncHandler(async (req, res) => {
  const workspaceId = param(req.params.workspaceId);
  const scope = await projectScopeOf(workspaceId, req.user!.userId);
  const result = await db.query.generationLog.findMany({
    where: and(eq(generationLog.workspaceId, workspaceId), generationOfLiveProject, inVisibleProject(generationLog.projectId, scope, generationLog.userId)),
    orderBy: (g, { desc }) => [desc(g.createdAt)],
    limit: 50,
  });
  res.json({ data: result });
}));

// Get full provenance chain for a generation
router.get('/generations/:id/provenance', asyncHandler(async (req, res) => {
  const result = await db.query.generationLog.findFirst({
    where: and(eq(generationLog.id, param(req.params.id)), generationOfLiveProject),
  });
  if (!result || !(await seesProjectRow(result.workspaceId, req.user!.userId, result.projectId, result.userId))) {
    fail(res, 404, 'not_found', 'Generation not found', { what: 'generation' });
    return;
  }

  const chain: Array<{
    id: string;
    type: 'generation' | 'upscale' | 'upload';
    prompt?: string;
    model?: string;
    provider?: string;
    seed?: number;
    imageUrl?: string;
    cost?: number;
    /** `atMost`: `cost` is Flimmer's upper bound (lib/cost-bound.ts). */
    costBound?: 'atMost';
    createdAt?: string;
    referenceImageUrls?: string[];
    resultAssetIds?: string[];
    parentGenerationId?: string;
  }> = [];

  chain.push({
    id: result.id,
    type: 'generation',
    prompt: result.prompt,
    model: result.model,
    provider: result.provider,
    seed: result.seed ?? undefined,
    cost: result.cost ?? undefined,
    ...rowCostBound(result.metadata, result.cost),
    createdAt: result.createdAt?.toISOString(),
    referenceImageUrls: (result.metadata as Record<string, unknown>)?.referenceImageUrls as string[] || [],
    resultAssetIds: result.resultAssetIds ?? [],
  });

  if (result.resultAssetIds && result.resultAssetIds.length > 0) {
    for (const assetId of result.resultAssetIds) {
      const asset = await db.query.assets.findFirst({
        where: and(eq(assets.id, assetId), activeAsset),
      });
      if (asset) {
        chain[0].imageUrl = asset.url;
        break;
      }
    }
  }

  const visited = new Set<string>([result.id]);
  const metadata = result.metadata as Record<string, unknown> | null;
  const sourceImageUrl = metadata?.sourceImageUrl as string | undefined;
  const referenceUrls = (metadata?.referenceImageUrls as string[]) || [];

  const allRefUrls = [...referenceUrls];
  if (sourceImageUrl) allRefUrls.push(sourceImageUrl);

  for (const refUrl of allRefUrls) {
    // The same file whatever origin either address was stored with (lib/own-address.ts).
    const refAsset = (await assetsWithUrl(refUrl))[0];
    if (!refAsset) continue;

    const refMeta = refAsset.metadata as Record<string, unknown> | null;
    const parentGenId = refMeta?.generationId as string | undefined;
    if (!parentGenId || visited.has(parentGenId)) continue;

    visited.add(parentGenId);

    const parentGen = await db.query.generationLog.findFirst({
      where: eq(generationLog.id, parentGenId),
    });
    // A parent of a project the caller does not see is not in the chain.
    if (parentGen && parentGen.workspaceId === result.workspaceId && await seesProjectRow(parentGen.workspaceId, req.user!.userId, parentGen.projectId, parentGen.userId)) {
      chain.push({
        id: parentGen.id,
        type: 'generation',
        prompt: parentGen.prompt,
        model: parentGen.model,
        provider: parentGen.provider,
        seed: parentGen.seed ?? undefined,
        imageUrl: refUrl,
        cost: parentGen.cost ?? undefined,
        ...rowCostBound(parentGen.metadata, parentGen.cost),
        createdAt: parentGen.createdAt?.toISOString(),
        resultAssetIds: parentGen.resultAssetIds ?? [],
      });
    }
  }

  if (result.resultAssetIds) {
    for (const assetId of result.resultAssetIds) {
      const upscaledAssets = await db.query.assets.findMany({
        where: and(eq(assets.workspaceId, result.workspaceId), activeAsset),
      });

      for (const ua of upscaledAssets) {
        const uaMeta = ua.metadata as Record<string, unknown> | null;
        if (uaMeta?.originalUrl && uaMeta?.scale) {
          const origAsset = await db.query.assets.findFirst({
            where: and(eq(assets.id, assetId), activeAsset),
          });
          if (origAsset && uaMeta.originalUrl === origAsset.url) {
            chain.push({
              id: ua.id,
              type: 'upscale',
              imageUrl: ua.url,
              model: `ESRGAN ${uaMeta.scale}x`,
              createdAt: ua.createdAt?.toISOString(),
            });
          }
        }
      }
    }
  }

  res.json({ data: chain });
}));

// Get single generation details
router.get('/generations/:id', asyncHandler(async (req, res) => {
  const result = await db.query.generationLog.findFirst({
    where: and(eq(generationLog.id, param(req.params.id)), generationOfLiveProject),
  });
  if (!result || !(await seesProjectRow(result.workspaceId, req.user!.userId, result.projectId, result.userId))) {
    fail(res, 404, 'not_found', 'Generation not found', { what: 'generation' });
    return;
  }
  res.json({ data: result });
}));

// Export audit trail as JSON
router.get('/workspaces/:workspaceId/generations/export/json', asyncHandler(async (req, res) => {
  const workspaceId = param(req.params.workspaceId);
  const scope = await projectScopeOf(workspaceId, req.user!.userId);
  const result = await db.query.generationLog.findMany({
    where: and(eq(generationLog.workspaceId, workspaceId), inVisibleProject(generationLog.projectId, scope, generationLog.userId)),
    orderBy: (g, { desc }) => [desc(g.createdAt)],
  });

  const filename = `audit_trail_${new Date().toISOString().slice(0, 10)}.json`;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.json({ data: result, exportedAt: new Date().toISOString(), total: result.length });
}));

// Export audit trail as CSV
router.get('/workspaces/:workspaceId/generations/export/csv', asyncHandler(async (req, res) => {
  const workspaceId = param(req.params.workspaceId);
  const scope = await projectScopeOf(workspaceId, req.user!.userId);
  const result = await db.query.generationLog.findMany({
    where: and(eq(generationLog.workspaceId, workspaceId), inVisibleProject(generationLog.projectId, scope, generationLog.userId)),
    orderBy: (g, { desc }) => [desc(g.createdAt)],
  });

  const header = ['ID', 'Provider', 'Model', 'Prompt', 'Negative Prompt', 'Seed', 'Width', 'Height', 'Cost', 'Status', 'Created At', 'Completed At'];
  const rows = result.map((g) => [
    g.id,
    g.provider,
    g.model,
    g.prompt,
    g.negativePrompt || '',
    String(g.seed ?? ''),
    String(g.width ?? ''),
    String(g.height ?? ''),
    String(g.cost ?? ''),
    g.status,
    g.createdAt?.toISOString() || '',
    g.completedAt?.toISOString() || '',
  ]);

  const csvLines = [header, ...rows].map((row) =>
    row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')
  );

  const filename = `audit_trail_${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csvLines.join('\n'));
}));

export default router;
