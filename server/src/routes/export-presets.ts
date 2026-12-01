import { exportPreflight, missingMediaField } from '../services/export-preflight.js';
import { Router } from 'express';
import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import fs from 'fs';
import path from 'path';
import { db } from '../db/index.js';
import { activeScene } from '../db/active.js';
import { exportPresets, projects, scenes } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { gatherTimeline, buildExport } from '../services/exporters.js';
import { mediaCaller } from '../lib/own-media.js';
import { uploadsDir } from '../lib/paths.js';

import { clientMessage } from '../lib/client-errors.js';
import { declareBody } from '../lib/strict-body.js';
import { fail } from '../lib/http-errors.js';
const EXPORTS_DIR = uploadsDir('exports');
if (!fs.existsSync(EXPORTS_DIR)) fs.mkdirSync(EXPORTS_DIR, { recursive: true });

function slug(s: string): string {
  return (s || 'untitled').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'untitled';
}

// ============================================
// Types
// ============================================

export interface ExportPreset {
  id: string;
  workspaceId: string;
  name: string;
  format: 'fcpxml' | 'edl' | 'csv' | 'pdf' | 'png_sequence' | 'json';
  resolution: { width: number; height: number; label: string };
  watermark?: {
    enabled: boolean;
    text?: string;
    imageUrl?: string;
    position: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'center';
    opacity: number;
    scale: number;
  };
  settings: {
    includeDialogue?: boolean;
    includeShotDetails?: boolean;
    columns?: number;
    fileNameTemplate?: string;
    quality?: 'draft' | 'standard' | 'high';
  };
  isDefault: boolean;
  createdAt: string;
}

// ============================================
// Custom presets are persisted to the DB (built-ins are code-defined below)
// ============================================

/** Map a DB row to the API ExportPreset shape. */
function toPreset(row: typeof exportPresets.$inferSelect): ExportPreset {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    format: row.format as ExportPreset['format'],
    resolution: row.resolution,
    watermark: (row.watermark as ExportPreset['watermark']) ?? undefined,
    settings: (row.settings as ExportPreset['settings']) ?? {},
    isDefault: false,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

function getBuiltInPresets(workspaceId: string): ExportPreset[] {
  return [
    {
      id: 'builtin-social-media',
      workspaceId,
      name: 'Social Media (1080x1080)',
      format: 'png_sequence',
      resolution: { width: 1080, height: 1080, label: '1080x1080' },
      settings: { quality: 'standard', fileNameTemplate: '{project}_{scene}_{shot}' },
      isDefault: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    },
    {
      id: 'builtin-youtube',
      workspaceId,
      name: 'YouTube (1920x1080)',
      format: 'fcpxml',
      resolution: { width: 1920, height: 1080, label: '1920x1080' },
      settings: { quality: 'high', fileNameTemplate: '{project}_{scene}_{shot}_{take}' },
      isDefault: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    },
    {
      id: 'builtin-instagram-story',
      workspaceId,
      name: 'Instagram Story (1080x1920)',
      format: 'png_sequence',
      resolution: { width: 1080, height: 1920, label: '1080x1920' },
      settings: { quality: 'standard', fileNameTemplate: '{project}_{scene}_{shot}' },
      isDefault: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    },
    {
      id: 'builtin-cinema',
      workspaceId,
      name: 'Cinema (2048x858)',
      format: 'fcpxml',
      resolution: { width: 2048, height: 858, label: '2048x858' },
      settings: { quality: 'high', fileNameTemplate: '{project}_{scene}_{shot}_{take}' },
      isDefault: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    },
    {
      id: 'builtin-storyboard-pdf',
      workspaceId,
      name: 'Storyboard PDF (A4)',
      format: 'pdf',
      resolution: { width: 1190, height: 842, label: 'A4 Landscape' },
      settings: {
        quality: 'standard',
        includeDialogue: true,
        includeShotDetails: true,
        columns: 3,
        fileNameTemplate: '{project}_storyboard',
      },
      isDefault: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    },
  ];
}

// ============================================
// Validation schemas
// ============================================

const watermarkSchema = z.object({
  enabled: z.boolean(),
  text: z.string().optional(),
  imageUrl: z.string().optional(),
  position: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center']),
  opacity: z.number().min(0).max(1),
  scale: z.number().min(0.1).max(1),
}).optional();

const settingsSchema = z.object({
  includeDialogue: z.boolean().optional(),
  includeShotDetails: z.boolean().optional(),
  columns: z.number().min(1).max(6).optional(),
  fileNameTemplate: z.string().max(200).optional(),
  quality: z.enum(['draft', 'standard', 'high']).optional(),
});

const createPresetSchema = z.object({
  name: z.string().min(1).max(100),
  format: z.enum(['fcpxml', 'edl', 'csv', 'pdf', 'png_sequence', 'json']),
  resolution: z.object({
    width: z.number().min(1).max(8192),
    height: z.number().min(1).max(8192),
    label: z.string(),
  }),
  watermark: watermarkSchema,
  settings: settingsSchema,
});

const batchExportSchema = z.object({
  presetId: z.string(),
  sceneIds: z.array(z.string().uuid()),
  watermark: watermarkSchema,
});

// ============================================
// Router
// ============================================

const router = Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.use(requireAuth);

// GET /workspaces/:workspaceId/export-presets
router.get('/workspaces/:workspaceId/export-presets', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const builtIn = getBuiltInPresets(workspaceId);
    const rows = await db.select().from(exportPresets)
      .where(eq(exportPresets.workspaceId, workspaceId));
    res.json({ data: [...builtIn, ...rows.map(toPreset)] });
  } catch (err) {
    console.error('List presets error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// POST /workspaces/:workspaceId/export-presets
declareBody('POST', '/workspaces/:workspaceId/export-presets', createPresetSchema);
router.post('/workspaces/:workspaceId/export-presets', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const body = createPresetSchema.parse(req.body);

    const [row] = await db.insert(exportPresets).values({
      workspaceId,
      name: body.name,
      format: body.format,
      resolution: body.resolution,
      watermark: body.watermark ?? null,
      settings: body.settings ?? {},
    }).returning();

    res.status(201).json({ data: toPreset(row) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create preset error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// PUT /workspaces/:workspaceId/export-presets/:presetId
declareBody('PUT', '/workspaces/:workspaceId/export-presets/:presetId', createPresetSchema.partial());
router.put('/workspaces/:workspaceId/export-presets/:presetId', async (req, res) => {
  try {
    const { workspaceId, presetId } = req.params;

    if (presetId.startsWith('builtin-')) {
      fail(res, 403, 'builtin_preset', 'Cannot modify built-in presets');
      return;
    }

    const existing = await db.query.exportPresets.findFirst({ where: eq(exportPresets.id, presetId) });
    if (!existing || existing.workspaceId !== workspaceId) {
      fail(res, 404, 'not_found', 'Preset not found', { what: 'preset' });
      return;
    }

    const body = createPresetSchema.partial().parse(req.body);

    const [row] = await db.update(exportPresets)
      .set({
        ...(body.name !== undefined && { name: body.name }),
        ...(body.format !== undefined && { format: body.format }),
        ...(body.resolution !== undefined && { resolution: body.resolution }),
        ...(body.watermark !== undefined && { watermark: body.watermark }),
        ...(body.settings !== undefined && {
          settings: { ...(existing.settings as Record<string, unknown>), ...body.settings },
        }),
      })
      .where(eq(exportPresets.id, presetId))
      .returning();

    res.json({ data: toPreset(row) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update preset error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// DELETE /workspaces/:workspaceId/export-presets/:presetId
router.delete('/workspaces/:workspaceId/export-presets/:presetId', async (req, res) => {
  try {
    const { workspaceId, presetId } = req.params;

    if (presetId.startsWith('builtin-')) {
      fail(res, 403, 'builtin_preset', 'Cannot delete built-in presets');
      return;
    }

    const deleted = await db.delete(exportPresets)
      .where(and(eq(exportPresets.id, presetId), eq(exportPresets.workspaceId, workspaceId)))
      .returning({ id: exportPresets.id });

    if (deleted.length === 0) {
      fail(res, 404, 'not_found', 'Preset not found', { what: 'preset' });
      return;
    }

    res.json({ message: 'Preset deleted' });
  } catch (err) {
    console.error('Delete preset error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// POST /projects/:projectId/batch-export
declareBody('POST', '/projects/:projectId/batch-export', batchExportSchema);
router.post('/projects/:projectId/batch-export', async (req, res) => {
  try {
    const { projectId } = req.params;
    const body = batchExportSchema.parse(req.body);

    const { presetId, sceneIds } = body;

    const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });

    // Resolve preset: a built-in, or a custom preset of the project's own workspace.
    let preset: ExportPreset | undefined;
    if (presetId.startsWith('builtin-')) {
      preset = getBuiltInPresets('_').find((p) => p.id === presetId);
    } else if (UUID_RE.test(presetId) && project) {
      const row = await db.query.exportPresets.findFirst({
        where: and(eq(exportPresets.id, presetId), eq(exportPresets.workspaceId, project.workspaceId)),
      });
      preset = row ? toPreset(row) : undefined;
    }

    if (!preset) {
      fail(res, 404, 'not_found', 'Preset not found', { what: 'preset' });
      return;
    }

    // Resolve scene names for filenames
    const projectName = project?.name || 'project';
    // The timeline in the project's own format (a preset's size is for stills and PDFs).
    const timelineProject = { ...(project ?? {}), id: projectId, name: projectName };
    const sceneRows = sceneIds.length > 0
      ? await db.select({ id: scenes.id, name: scenes.name }).from(scenes).where(and(inArray(scenes.id, sceneIds), activeScene))
      : [];
    const sceneNameMap = new Map(sceneRows.map((s) => [s.id, s.name]));

    const today = new Date().toISOString().split('T')[0];
    const template = preset.settings.fileNameTemplate || '{project}_{scene}_{shot}';

    interface ExportResult {
      sceneId: string;
      format: string;
      resolution: { width: number; height: number };
      quality: string;
      fileName: string;
      url?: string;
      status: 'success' | 'error';
      error?: string;
    }
    const results: ExportResult[] = [];

    for (const sceneId of sceneIds) {
      const base = template
        .replace('{project}', slug(projectName))
        .replace('{scene}', slug(sceneNameMap.get(sceneId) || sceneId.slice(0, 8)))
        .replace('{shot}', 'all')
        .replace('{take}', '1')
        .replace('{date}', today);
      const fileBase = slug(base);

      const common = {
        sceneId,
        format: preset.format,
        resolution: { width: preset.resolution.width, height: preset.resolution.height },
        quality: preset.settings.quality || 'standard',
      };

      try {
        const model = await gatherTimeline(timelineProject, { sceneIds: [sceneId] }, mediaCaller(req));
        const built = buildExport(preset.format, model);

        if (!built) {
          // pdf / png_sequence aren't produced here — point at the dedicated tools
          results.push({
            ...common,
            fileName: `${fileBase}.${preset.format}`,
            status: 'error',
            error: `Batch export does not render "${preset.format}". Use the Storyboard PDF export (pdf) or the per-shot export instead.`,
          });
          continue;
        }

        const fileName = `${fileBase}.${built.extension}`;
        const diskName = `${Date.now()}-${sceneId.slice(0, 8)}-${fileName}`;
        // In the project's own folder: `/uploads` serves a file to whoever reaches a row
        // that names it, and no row names an export, so its path names its project
        // (`exports/<projectId>/…`, lib/upload-owners.ts). The file is a one-time download.
        if (!UUID_RE.test(projectId)) throw new Error('not a project id');
        const folder = path.join(EXPORTS_DIR, projectId.toLowerCase());
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, diskName), built.content, 'utf-8');

        results.push({
          ...common,
          fileName,
          url: `/uploads/exports/${projectId.toLowerCase()}/${diskName}`,
          status: 'success',
          // Stored media that are not the user's files: left out, never read.
          ...(model.skippedMedia ? { skippedMedia: model.skippedMedia } : {}),
        });
      } catch (sceneErr) {
        results.push({
          ...common,
          fileName: `${fileBase}.${preset.format}`,
          status: 'error',
          error: clientMessage(sceneErr, '') || 'Export failed',
        });
      }
    }

    // What the exported scenes lack (services/export-preflight.ts): the same answer as the pre-flight.
    const missingMedia = missingMediaField(await exportPreflight(projectId, { sceneIds }));
    res.json({
      data: {
        projectId,
        ...(missingMedia ? { missingMedia } : {}),
        presetId: preset.id,
        presetName: preset.name,
        totalScenes: sceneIds.length,
        succeeded: results.filter((r) => r.status === 'success').length,
        exports: results,
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Batch export error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
