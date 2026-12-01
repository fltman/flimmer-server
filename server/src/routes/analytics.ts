import { Router } from 'express';
import { activityOfLiveProject, activityNotAboutProject, assetOfLiveProject, generationOfLiveProject } from '../services/project-trash.js';
import { projectScopeOf, inVisibleProject, projectHiddenFrom, activityAboutOthersUnprojectedAsset } from '../services/project-visibility.js';
import { eq, and, sql, desc, gte } from 'drizzle-orm';
import { db } from '../db/index.js';
import { generationLog, activityLog, assets, users, workspaceMembers } from '../db/schema.js';
import { atMostRows, costBoundOf } from '../lib/cost-bound.js';
import { activeAsset } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';

import { fail, failWith } from '../lib/http-errors.js';
import { emailFor, seesMemberEmails } from '../lib/member-email.js';
import { noAccess, refusal } from '../services/access.js';
const router = Router();
router.use(requireAuth);

// Helper: verify workspace membership
async function verifyMembership(workspaceId: string, userId: string) {
  return db.query.workspaceMembers.findFirst({
    where: and(
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, userId),
    ),
  });
}

// Every figure and row below counts only what the caller may see: an editor or viewer of the
// workspace the projects they are a member of (and of what belongs to no project only what they
// made), the workspace's owner and admins everything (services/project-visibility.ts). Who spent
// what (analytics/users) shows an editor only their own row.

// ============================================
// Analytics Overview
// ============================================

router.get('/workspaces/:workspaceId/analytics/overview', async (req, res) => {
  try {
    const { workspaceId } = req.params;

    const member = await verifyMembership(workspaceId, req.user!.userId);
    if (!member) {
      noAccess(res); // the 404 of a workspace that does not exist
      return;
    }

    const oneWeekAgo = new Date();
    oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
    const scope = await projectScopeOf(workspaceId, req.user!.userId);

    const [assetCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(assets)
      .where(and(eq(assets.workspaceId, workspaceId), activeAsset, assetOfLiveProject, inVisibleProject(assets.projectId, scope, assets.createdById)));

    const [genStats] = await db
      .select({
        count: sql<number>`count(*)::int`,
        totalCost: sql<number>`coalesce(sum(${generationLog.cost}), 0)`,
        unpriced: sql<number>`(count(*) filter (where ${generationLog.cost} is null and ${generationLog.status} = 'completed'))::int`,
        atMost: atMostRows(),
      })
      .from(generationLog)
      .where(and(eq(generationLog.workspaceId, workspaceId), generationOfLiveProject, inVisibleProject(generationLog.projectId, scope, generationLog.userId)));

    const [weekStats] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(generationLog)
      .where(
        and(
          eq(generationLog.workspaceId, workspaceId),
          gte(generationLog.createdAt, oneWeekAgo),
          generationOfLiveProject,
          inVisibleProject(generationLog.projectId, scope, generationLog.userId),
        ),
      );

    res.json({
      data: {
        totalAssets: assetCount.count,
        totalGenerations: genStats.count,
        totalCost: Number(genStats.totalCost),
        // Completed generations whose cost is not known: NOT in `totalCost` (not counted as 0).
        unpricedGenerations: genStats.unpriced,
        // Rows whose cost is Flimmer's upper bound: the total is "at most" (lib/cost-bound.ts).
        ...costBoundOf(genStats.atMost),
        generationsThisWeek: weekStats.count,
      },
    });
  } catch (err) {
    console.error('Analytics overview error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Model Usage Breakdown
// ============================================

router.get('/workspaces/:workspaceId/analytics/models', async (req, res) => {
  try {
    const { workspaceId } = req.params;

    const member = await verifyMembership(workspaceId, req.user!.userId);
    if (!member) {
      noAccess(res); // the 404 of a workspace that does not exist
      return;
    }

    const rows = await db
      .select({
        model: generationLog.model,
        count: sql<number>`count(*)::int`,
        totalCost: sql<number>`coalesce(sum(${generationLog.cost}), 0)`,
        unpriced: sql<number>`(count(*) filter (where ${generationLog.cost} is null and ${generationLog.status} = 'completed'))::int`,
        atMost: atMostRows(),
      })
      .from(generationLog)
      .where(and(eq(generationLog.workspaceId, workspaceId), generationOfLiveProject, inVisibleProject(generationLog.projectId, await projectScopeOf(workspaceId, req.user!.userId), generationLog.userId)))
      .groupBy(generationLog.model)
      .orderBy(sql`count(*) desc`);

    res.json({
      data: rows.map((r) => ({
        model: r.model,
        count: r.count,
        totalCost: Number(r.totalCost),
        unpricedGenerations: r.unpriced,
        ...costBoundOf(r.atMost),
      })),
    });
  } catch (err) {
    console.error('Analytics models error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Top Generators (Users)
// ============================================

router.get('/workspaces/:workspaceId/analytics/users', async (req, res) => {
  try {
    const { workspaceId } = req.params;

    const member = await verifyMembership(workspaceId, req.user!.userId);
    if (!member) {
      noAccess(res); // the 404 of a workspace that does not exist
      return;
    }
    // Who generated how much is not for a reader (the policy refuses it first; this is the
    // route's own check), and the addresses are for administrators (lib/member-email.ts).
    if (member.role === 'viewer') { failWith(res, 403, refusal('workspace', member.role, 'write')); return; }
    const seesEmails = seesMemberEmails(member.role);
    const scope = await projectScopeOf(workspaceId, req.user!.userId);

    const rows = await db
      .select({
        userId: generationLog.userId,
        email: users.email,
        name: users.name,
        avatarUrl: users.avatarUrl,
        count: sql<number>`count(*)::int`,
        totalCost: sql<number>`coalesce(sum(${generationLog.cost}), 0)`,
        unpriced: sql<number>`(count(*) filter (where ${generationLog.cost} is null and ${generationLog.status} = 'completed'))::int`,
        atMost: atMostRows(),
      })
      .from(generationLog)
      .innerJoin(users, eq(generationLog.userId, users.id))
      // An editor sees only their own row (what each person spent is for the owner and admins).
      .where(and(eq(generationLog.workspaceId, workspaceId), generationOfLiveProject, inVisibleProject(generationLog.projectId, scope, generationLog.userId),
        scope.all ? undefined : eq(generationLog.userId, req.user!.userId)))
      .groupBy(generationLog.userId, users.email, users.name, users.avatarUrl)
      .orderBy(sql`count(*) desc`)
      .limit(20);

    res.json({
      data: rows.map((r) => ({
        userId: r.userId,
        email: emailFor(seesEmails, req.user!.userId, r.userId, r.email),
        name: r.name,
        avatarUrl: r.avatarUrl,
        count: r.count,
        totalCost: Number(r.totalCost),
        unpricedGenerations: r.unpriced,
        ...costBoundOf(r.atMost),
      })),
    });
  } catch (err) {
    console.error('Analytics users error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Activity Log (paginated)
// ============================================

router.get('/workspaces/:workspaceId/activity', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const actionFilter = req.query.action as string | undefined;

    const member = await verifyMembership(workspaceId, req.user!.userId);
    if (!member) {
      noAccess(res); // the 404 of a workspace that does not exist
      return;
    }

    // Nothing about a project in the trash (services/project-trash.ts): shown again after a restore.
    // Nor about a project the caller is not a member of (an editor or viewer of the workspace).
    // Nor about an asset of no project that someone else made (only its maker and the owner
    // and admins see such a row).
    const scope = await projectScopeOf(workspaceId, req.user!.userId);
    const hidden = projectHiddenFrom(scope);
    const othersUnprojected = activityAboutOthersUnprojectedAsset(scope);
    const conditions = [eq(activityLog.workspaceId, workspaceId), activityOfLiveProject, ...(hidden ? [activityNotAboutProject(hidden)] : []), ...(othersUnprojected ? [othersUnprojected] : [])];
    if (actionFilter) {
      conditions.push(eq(activityLog.action, actionFilter));
    }

    const offset = (page - 1) * limit;

    const [totalResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(activityLog)
      .where(and(...conditions));

    const rows = await db
      .select({
        id: activityLog.id,
        action: activityLog.action,
        targetType: activityLog.targetType,
        targetId: activityLog.targetId,
        metadata: activityLog.metadata,
        createdAt: activityLog.createdAt,
        userId: activityLog.userId,
        userName: users.name,
        userEmail: users.email,
        userAvatar: users.avatarUrl,
      })
      .from(activityLog)
      .innerJoin(users, eq(activityLog.userId, users.id))
      .where(and(...conditions))
      .orderBy(desc(activityLog.createdAt))
      .limit(limit)
      .offset(offset);

    // The addresses are for administrators (lib/member-email.ts).
    const seesEmails = seesMemberEmails(member.role);
    res.json({
      data: rows.map((r) => ({ ...r, userEmail: emailFor(seesEmails, req.user!.userId, r.userId, r.userEmail) })),
      pagination: {
        page,
        limit,
        total: totalResult.count,
        totalPages: Math.ceil(totalResult.count / limit),
      },
    });
  } catch (err) {
    console.error('Activity log error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
