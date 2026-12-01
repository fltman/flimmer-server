import { Router } from 'express';
import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { assets, assetVersions } from '../db/schema.js';
import { activeAsset } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';
import { isAllowedMediaUrl } from '../lib/media-url.js';
import { mediaCaller, ownOrigins, requireOwnReference } from '../lib/own-media.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

import { fail, HttpError, sendError } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Types
// ============================================

interface AssetVersion {
  id: string;
  assetId: string;
  version: number;
  url: string;
  thumbnailUrl?: string;
  width: number;
  height: number;
  metadata: Record<string, unknown>;
  status: 'active' | 'promoted' | 'archived';
  createdAt: string;
  createdBy?: string;
}

function toVersion(row: typeof assetVersions.$inferSelect): AssetVersion {
  return {
    id: row.id,
    assetId: row.assetId,
    version: row.version,
    url: row.url,
    thumbnailUrl: row.thumbnailUrl ?? undefined,
    width: row.width,
    height: row.height,
    metadata: row.metadata ?? {},
    status: row.status as AssetVersion['status'],
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    createdBy: row.createdBy ?? undefined,
  };
}

/** Origins under which this server serves `/uploads` (configured URLs plus the request's host). */
function serverOrigins(req: import('express').Request): string[] {
  return [...ownOrigins(req)];
}

async function getVersionsForAsset(assetId: string): Promise<(typeof assetVersions.$inferSelect)[]> {
  return db.select().from(assetVersions).where(eq(assetVersions.assetId, assetId));
}

/** The asset, unless it is in the trash: a trashed asset's versions are hidden like the asset
 * (every version route answers 404 until it is restored). */
async function activeAssetRow(assetId: string) {
  return db.query.assets.findFirst({ where: and(eq(assets.id, assetId), activeAsset), columns: { id: true, url: true } });
}

function notFound(res: import('express').Response) {
  fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
}

// ============================================
// Validation schemas
// ============================================

const createVersionSchema = z.object({
  url: z.string().url().or(z.string().min(1)),
  thumbnailUrl: z.string().optional(),
  width: z.number().positive(),
  height: z.number().positive(),
  metadata: z.record(z.unknown()).optional(),
});

// ============================================
// GET /assets/:assetId/versions — List all versions
// ============================================

router.get('/assets/:assetId/versions', async (req, res) => {
  try {
    const { assetId } = req.params;
    if (!(await activeAssetRow(assetId))) return notFound(res);
    const versions = await getVersionsForAsset(assetId);
    const sorted = versions.map(toVersion).sort((a, b) => a.version - b.version);
    res.json({ data: sorted });
  } catch (err) {
    console.error('List asset versions error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /assets/:assetId/versions/compare?a=...&b=...
// ============================================

router.get('/assets/:assetId/versions/compare', async (req, res) => {
  try {
    const { assetId } = req.params;
    const { a, b } = req.query;

    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') {
      fail(res, 400, 'invalid_request', 'Query params "a" and "b" (version IDs) are required');
      return;
    }
    if (!(await activeAssetRow(assetId))) return notFound(res);

    const versions = await getVersionsForAsset(assetId);
    const versionA = versions.find((v) => v.id === a);
    const versionB = versions.find((v) => v.id === b);

    if (!versionA || !versionB) {
      fail(res, 404, 'not_found', 'One or both versions not found', { what: 'version' });
      return;
    }

    res.json({ data: { a: toVersion(versionA), b: toVersion(versionB) } });
  } catch (err) {
    console.error('Compare versions error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /assets/:assetId/versions — Add a new version
// ============================================

declareBody('POST', '/assets/:assetId/versions', createVersionSchema);
router.post('/assets/:assetId/versions', async (req, res) => {
  try {
    const { assetId } = req.params;
    const data = createVersionSchema.parse(req.body);
    const userId = req.user?.userId;

    // Only this server's uploads, or the same host the asset itself is served from.
    const asset = await activeAssetRow(assetId);
    if (!asset) return notFound(res);
    const origins = serverOrigins(req);
    for (const [field, value] of [['url', data.url], ['thumbnailUrl', data.thumbnailUrl]] as const) {
      if (value !== undefined && !isAllowedMediaUrl(value, { assetUrl: asset.url, serverOrigins: origins })) {
        fail(res, 400, 'invalid_request', `${field} must be an /uploads URL of this server or on the asset's own host`);
        return;
      }
    }
    // An own file only when it is the caller's: a version's file is its asset's.
    const caller = mediaCaller(req);
    await requireOwnReference(data.url, 'url', caller);
    await requireOwnReference(data.thumbnailUrl, 'thumbnailUrl', caller);

    // Next version number = current max + 1
    const [{ maxVersion }] = await db
      .select({ maxVersion: sql<number>`coalesce(max(${assetVersions.version}), 0)` })
      .from(assetVersions)
      .where(eq(assetVersions.assetId, assetId));

    const [row] = await db.insert(assetVersions).values({
      assetId,
      version: Number(maxVersion) + 1,
      url: data.url,
      thumbnailUrl: data.thumbnailUrl ?? null,
      width: data.width,
      height: data.height,
      metadata: data.metadata || {},
      status: 'active',
      createdBy: userId ?? null,
    }).returning();

    res.status(201).json({ data: toVersion(row) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Create asset version error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /assets/:assetId/versions/:versionId/promote
// ============================================

declareBody('POST', '/assets/:assetId/versions/:versionId/promote', NO_BODY);
router.post('/assets/:assetId/versions/:versionId/promote', async (req, res) => {
  try {
    const { assetId, versionId } = req.params;
    if (!(await activeAssetRow(assetId))) return notFound(res);
    const target = await db.query.assetVersions.findFirst({ where: eq(assetVersions.id, versionId) });

    if (!target || target.assetId !== assetId) {
      fail(res, 404, 'not_found', 'Version not found', { what: 'version' });
      return;
    }

    // Demote any currently promoted version back to active
    await db.update(assetVersions)
      .set({ status: 'active' })
      .where(and(eq(assetVersions.assetId, assetId), eq(assetVersions.status, 'promoted')));

    const [row] = await db.update(assetVersions)
      .set({ status: 'promoted' })
      .where(eq(assetVersions.id, versionId))
      .returning();

    res.json({ data: toVersion(row) });
  } catch (err) {
    console.error('Promote version error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /assets/:assetId/versions/:versionId/archive
// ============================================

declareBody('POST', '/assets/:assetId/versions/:versionId/archive', NO_BODY);
router.post('/assets/:assetId/versions/:versionId/archive', async (req, res) => {
  try {
    const { assetId, versionId } = req.params;
    if (!(await activeAssetRow(assetId))) return notFound(res);
    const target = await db.query.assetVersions.findFirst({ where: eq(assetVersions.id, versionId) });

    if (!target || target.assetId !== assetId) {
      fail(res, 404, 'not_found', 'Version not found', { what: 'version' });
      return;
    }

    const [row] = await db.update(assetVersions)
      .set({ status: 'archived' })
      .where(eq(assetVersions.id, versionId))
      .returning();

    res.json({ data: toVersion(row) });
  } catch (err) {
    console.error('Archive version error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// DELETE /assets/:assetId/versions/:versionId
// ============================================

router.delete('/assets/:assetId/versions/:versionId', async (req, res) => {
  try {
    const { assetId, versionId } = req.params;
    if (!(await activeAssetRow(assetId))) return notFound(res);

    const deleted = await db.delete(assetVersions)
      .where(and(eq(assetVersions.id, versionId), eq(assetVersions.assetId, assetId)))
      .returning({ id: assetVersions.id });

    if (deleted.length === 0) {
      fail(res, 404, 'not_found', 'Version not found', { what: 'version' });
      return;
    }

    res.json({ message: 'Version deleted' });
  } catch (err) {
    console.error('Delete asset version error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
