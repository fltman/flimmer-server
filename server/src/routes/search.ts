import { assetOfLiveProject } from '../services/project-trash.js';
import { Router } from 'express';
import { eq, and, sql, inArray, gte, lte, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { assets, assetTags, users } from '../db/schema.js';
import { activeAsset } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';
import { containsPattern } from '../lib/sql-like.js';
import { declareBody } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
import { projectScopeOf, inVisibleProject, seesProjectRow } from '../services/project-visibility.js';
const router = Router();
router.use(requireAuth);

// ─── Full-text search across assets ───────────────────────────────
router.get('/workspaces/:workspaceId/search', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const {
      q,
      type,
      tags,
      creator,
      dateFrom,
      dateTo,
      page = '1',
      limit = '20',
    } = req.query as Record<string, string | undefined>;

    const pageNum = Math.max(1, parseInt(page || '1', 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit || '20', 10)));
    const offset = (pageNum - 1) * limitNum;

    // Build conditions
    // The assets of a project in the trash are hidden with it (services/project-trash.ts), and
    // an editor or viewer of the workspace finds only the projects they are a member of: no
    // file, prompt or transcript of another project (services/project-visibility.ts).
    const scope = await projectScopeOf(workspaceId, req.user!.userId);
    const conditions = [eq(assets.workspaceId, workspaceId), assetOfLiveProject, inVisibleProject(assets.projectId, scope, assets.createdById)];

    if (q && q.trim()) {
      const searchTerm = containsPattern(q.trim());
      conditions.push(
        // A film's own words too (its transcript, matched in this database: nothing is sent anywhere).
        sql`(${assets.filename} ILIKE ${searchTerm} OR ${assets.metadata}->>'prompt' ILIKE ${searchTerm} OR EXISTS (SELECT 1 FROM transcripts t WHERE t.asset_id = ${assets.id} AND t.text ILIKE ${searchTerm}))`
      );
    }

    if (type) {
      conditions.push(eq(assets.type, type as 'image' | 'video' | 'reference' | '3d_model'));
    }

    if (creator) {
      conditions.push(eq(assets.createdById, creator));
    }

    if (dateFrom) {
      conditions.push(gte(assets.createdAt, new Date(dateFrom)));
    }

    if (dateTo) {
      const endDate = new Date(dateTo);
      endDate.setHours(23, 59, 59, 999);
      conditions.push(lte(assets.createdAt, endDate));
    }

    const whereClause = and(...conditions);

    // If filtering by tags, we need a subquery
    let assetIdsFromTags: string[] | null = null;
    if (tags) {
      const tagList = tags.split(',').map((t) => t.trim()).filter(Boolean);
      if (tagList.length > 0) {
        const tagResults = await db
          .select({ assetId: assetTags.assetId })
          .from(assetTags)
          .where(inArray(assetTags.tag, tagList))
          .groupBy(assetTags.assetId);
        assetIdsFromTags = tagResults.map((r) => r.assetId);
        if (assetIdsFromTags.length === 0) {
          res.json({ data: [], pagination: { page: pageNum, total: 0, totalPages: 0 } });
          return;
        }
      }
    }

    // Add tag filter to conditions if needed
    const finalConditions = assetIdsFromTags
      ? and(whereClause!, inArray(assets.id, assetIdsFromTags))
      : whereClause;

    // Count total
    const countResult = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(assets)
      .where(and(finalConditions, activeAsset));
    const total = countResult[0]?.count ?? 0;

    // Fetch results with creator info
    const results = await db
      .select({
        id: assets.id,
        name: assets.filename,
        url: assets.url,
        thumbnailUrl: assets.thumbnailUrl,
        type: assets.type,
        createdAt: assets.createdAt,
        metadata: assets.metadata,
        creatorId: assets.createdById,
        creatorName: users.name,
      })
      .from(assets)
      .leftJoin(users, eq(assets.createdById, users.id))
      .where(and(finalConditions, activeAsset))
      .orderBy(desc(assets.createdAt))
      .limit(limitNum)
      .offset(offset);

    // Fetch tags for all returned assets
    const resultIds = results.map((r) => r.id);
    const tagRows = resultIds.length > 0
      ? await db
          .select({ assetId: assetTags.assetId, tag: assetTags.tag, category: assetTags.category })
          .from(assetTags)
          .where(inArray(assetTags.assetId, resultIds))
      : [];

    const tagMap = new Map<string, Array<{ tag: string; category: string }>>();
    for (const row of tagRows) {
      if (!tagMap.has(row.assetId)) tagMap.set(row.assetId, []);
      tagMap.get(row.assetId)!.push({ tag: row.tag, category: row.category });
    }

    const data = results.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      thumbnailUrl: r.thumbnailUrl,
      type: r.type,
      tags: (tagMap.get(r.id) || []).map((t) => t.tag),
      creator: { id: r.creatorId, name: r.creatorName || 'Unknown' },
      createdAt: r.createdAt,
      metadata: r.metadata || {},
    }));

    res.json({
      data,
      pagination: {
        page: pageNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    console.error('Search error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ─── Add tags to an asset ─────────────────────────────────────────
declareBody('POST', '/assets/:assetId/tags', ['tags', 'category']);
router.post('/assets/:assetId/tags', async (req, res) => {
  try {
    const { assetId } = req.params;
    const { tags: newTags, category = 'custom' } = req.body as { tags: string[]; category?: string };

    if (!Array.isArray(newTags) || newTags.length === 0) {
      fail(res, 400, 'invalid_request', 'tags must be a non-empty array');
      return;
    }

    // Get existing tags for this asset to avoid duplicates
    const existing = await db
      .select({ tag: assetTags.tag })
      .from(assetTags)
      .where(eq(assetTags.assetId, assetId));
    const existingSet = new Set(existing.map((e) => e.tag));

    const toInsert = newTags
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t && !existingSet.has(t))
      .map((tag) => ({ assetId, tag, category }));

    if (toInsert.length > 0) {
      await db.insert(assetTags).values(toInsert);
    }

    // Return updated tag list
    const allTags = await db
      .select({ tag: assetTags.tag, category: assetTags.category })
      .from(assetTags)
      .where(eq(assetTags.assetId, assetId));

    res.json({ data: allTags.map((t) => t.tag) });
  } catch (err) {
    console.error('Add tags error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ─── Remove a tag from an asset ──────────────────────────────────
router.delete('/assets/:assetId/tags/:tag', async (req, res) => {
  try {
    const { assetId, tag } = req.params;

    await db
      .delete(assetTags)
      .where(and(eq(assetTags.assetId, assetId), eq(assetTags.tag, tag)));

    // Return updated tag list
    const allTags = await db
      .select({ tag: assetTags.tag })
      .from(assetTags)
      .where(eq(assetTags.assetId, assetId));

    res.json({ data: allTags.map((t) => t.tag) });
  } catch (err) {
    console.error('Remove tag error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ─── Get all unique tags in a workspace ───────────────────────────
router.get('/workspaces/:workspaceId/tags', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const scope = await projectScopeOf(workspaceId, req.user!.userId);

    const result = await db
      .select({
        name: assetTags.tag,
        count: sql<number>`count(*)::int`,
      })
      .from(assetTags)
      .innerJoin(assets, eq(assetTags.assetId, assets.id))
      .where(and(eq(assets.workspaceId, workspaceId), activeAsset, inVisibleProject(assets.projectId, scope, assets.createdById)))
      .groupBy(assetTags.tag)
      .orderBy(sql`count(*) DESC`);

    res.json({ tags: result });
  } catch (err) {
    console.error('Get tags error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ─── Bulk tag multiple assets ─────────────────────────────────────
declareBody('POST', '/assets/bulk-tag', ['assetIds', 'tags', 'category']);
router.post('/assets/bulk-tag', async (req, res) => {
  try {
    const { assetIds, tags: newTags, category = 'custom' } = req.body as {
      assetIds: string[];
      tags: string[];
      category?: string;
    };

    if (!Array.isArray(assetIds) || !Array.isArray(newTags)) {
      fail(res, 400, 'invalid_request', 'assetIds and tags must be arrays');
      return;
    }

    // Get existing tags for all assets
    const existing = await db
      .select({ assetId: assetTags.assetId, tag: assetTags.tag })
      .from(assetTags)
      .where(inArray(assetTags.assetId, assetIds));

    const existingPairs = new Set(existing.map((e) => `${e.assetId}:${e.tag}`));

    const normalizedTags = newTags.map((t) => t.trim().toLowerCase()).filter(Boolean);

    const toInsert: Array<{ assetId: string; tag: string; category: string }> = [];
    for (const assetId of assetIds) {
      for (const tag of normalizedTags) {
        if (!existingPairs.has(`${assetId}:${tag}`)) {
          toInsert.push({ assetId, tag, category });
        }
      }
    }

    if (toInsert.length > 0) {
      await db.insert(assetTags).values(toInsert);
    }

    res.json({ data: { tagged: toInsert.length } });
  } catch (err) {
    console.error('Bulk tag error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
