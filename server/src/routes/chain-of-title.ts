import { Router } from 'express';
import { eq, and, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { generationLog, styleReferences, projects, users } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { scanPromptForIP } from '../services/mood-analyze.js';
import { sendError, fail } from '../lib/http-errors.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);

// Get Chain of Title summary for a project
router.get('/projects/:projectId/chain-of-title', async (req, res) => {
  try {
    const projectId = req.params.projectId;

    // Get project info
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      columns: { id: true, name: true, workspaceId: true },
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }

    // Get active style reference
    const activeStyleRef = await db.query.styleReferences.findFirst({
      where: and(
        eq(styleReferences.projectId, projectId),
        eq(styleReferences.isActive, true),
      ),
    });

    // Get all generations for this project
    const generations = await db.query.generationLog.findMany({
      where: eq(generationLog.projectId, projectId),
      orderBy: [desc(generationLog.createdAt)],
    });

    // Get all style references for this project
    const allStyleRefs = await db.query.styleReferences.findMany({
      where: eq(styleReferences.projectId, projectId),
      orderBy: (sr, { asc }) => [asc(sr.createdAt)],
    });

    res.json({
      data: {
        project: { id: project.id, name: project.name },
        activeStyleReference: activeStyleRef || null,
        styleReferences: allStyleRefs,
        generations: generations.map((g) => ({
          id: g.id,
          timestamp: g.createdAt,
          prompt: g.prompt,
          model: g.model,
          provider: g.provider,
          seed: g.seed,
          status: g.status,
          resultAssetIds: g.resultAssetIds,
          styleReferenceId: g.styleReferenceId,
        })),
        totalGenerations: generations.length,
      },
    });
  } catch (err) {
    console.error('Chain of title error:', err);
    sendError(res, err);
  }
});

// Export Chain of Title as JSON proof
router.get('/projects/:projectId/chain-of-title/export/json', async (req, res) => {
  try {
    const projectId = req.params.projectId;

    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      columns: { id: true, name: true },
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }

    // Get all style references
    const allStyleRefs = await db.query.styleReferences.findMany({
      where: eq(styleReferences.projectId, projectId),
      orderBy: (sr, { asc }) => [asc(sr.createdAt)],
    });

    // Get all generations for this project
    const generations = await db.query.generationLog.findMany({
      where: eq(generationLog.projectId, projectId),
      orderBy: (gl, { asc }) => [asc(gl.createdAt)],
    });

    // Build export
    const chainExport = {
      chainOfTitle: {
        exportedAt: new Date().toISOString(),
        project: { id: project.id, name: project.name },
        styleReferences: allStyleRefs.map((sr) => ({
          id: sr.id,
          name: sr.name,
          promptFragment: sr.promptFragment,
          structured: sr.structured,
          chainStartedAt: sr.chainStartedAt,
          createdAt: sr.createdAt,
        })),
        preChainNote: 'Original mood board images stored separately, not part of provable chain',
        generations: generations.map((g) => ({
          id: g.id,
          timestamp: g.createdAt,
          prompt: g.prompt,
          negativePrompt: g.negativePrompt,
          model: g.model,
          provider: g.provider,
          seed: g.seed,
          width: g.width,
          height: g.height,
          status: g.status,
          resultAssetIds: g.resultAssetIds,
          styleReferenceId: g.styleReferenceId,
          metadata: g.metadata,
        })),
        complianceSummary: {
          total: generations.length,
          withStyleReference: generations.filter((g) => g.styleReferenceId).length,
          withoutStyleReference: generations.filter((g) => !g.styleReferenceId).length,
        },
      },
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="chain-of-title-${project.name.replace(/\s+/g, '-').toLowerCase()}-${new Date().toISOString().slice(0, 10)}.json"`,
    );
    res.json(chainExport);
  } catch (err) {
    console.error('Chain of title export error:', err);
    sendError(res, err);
  }
});

// Scan all project generation prompts for IP references
declareBody('POST', '/projects/:projectId/chain-of-title/scan', NO_BODY);
router.post('/projects/:projectId/chain-of-title/scan', async (req, res) => {
  try {
    const projectId = req.params.projectId;

    const generations = await db.query.generationLog.findMany({
      where: eq(generationLog.projectId, projectId),
    });

    const results = [];
    for (const gen of generations) {
      const scanResult = await scanPromptForIP(gen.prompt, { projectId });
      results.push({
        generationId: gen.id,
        prompt: gen.prompt,
        ...scanResult,
      });
    }

    const totalScanned = results.length;
    const clean = results.filter((r) => r.clean).length;
    const flagged = results.filter((r) => !r.clean).length;

    res.json({
      data: {
        results,
        summary: { total: totalScanned, clean, flagged },
      },
    });
  } catch (err) {
    console.error('IP scan error:', err);
    sendError(res, err);
  }
});

export default router;
