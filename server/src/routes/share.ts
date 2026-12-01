import { missingAssetIds, stateOf, type MissingAsset } from '../services/missing-media.js';
import { exportPreflight, missingMediaField } from '../services/export-preflight.js';
import { Router } from 'express';
import { eq, and, inArray, desc } from 'drizzle-orm';
import { z } from 'zod';
import { validationAnswer } from '../lib/strict-body.js';
import crypto from 'crypto';
import { db } from '../db/index.js';
import { projects, stories, scenes, shots, takes, shareLinks, clientFeedback, users } from '../db/schema.js';
import { isNull, sql } from 'drizzle-orm';
import { projectRole } from '../services/access.js';
import { projectIsLive } from '../services/project-trash.js';
import { activeScene, activeShot, activeStory } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';
import { policyMiddleware } from '../policy.js';
import { sortShots } from '../lib/shot-order.js';
import { posterTake } from '../lib/timeline-export.js';
import { declareBody } from '../lib/strict-body.js';

import { fail, failWith } from '../lib/http-errors.js';
import type { Request, Response } from 'express';
import { referencePathOrNull, uploadsReferenceOf } from '../lib/own-media.js';
import { configuredOrigins } from '../lib/own-address.js';
import { signMediaPath } from '../lib/media-signature.js';
import { workspaceRole } from '../services/access.js';
import {
  attemptsBlockedFor, checkSharePassword, clearAttempts, forgetLink, givenSharePassword, hasPassword, hashSharePassword, recordWrongAttempt,
} from '../lib/share-password.js';
/** The app's own marks (SparkKit `MediaAvailability`), so the page says what the app says. */
/**
 * The words the share page puts on a shot. Only where NOTHING can be shown (`gone`): a shot
 * whose thumbnail is left (`thumbnailOnly`) is shown as it is, without a strip: the page only
 * ever shows thumbnails, so to the person looking nothing is missing. `mediaState` still says
 * `thumbnailOnly`, and the one who makes the link is told the numbers before it is made.
 */
export const SHARE_MARK = { thumbnailOnly: null, gone: 'Filen finns inte kvar på servern' } as const;

const router = Router();

// ============================================
// POST /share - Create share link (auth required)
// ============================================

// share.ts is mounted before the central policy, so its authenticated routes run it inline:
// creating a client link is owner/editor only (see policy.ts).
const postShareBody = z.object({
  projectId: z.string().uuid(),
  expiresInDays: z.number().int().positive().optional(),
  password: z.string().min(1).optional(),
  // A misspelt `password` or `expiresInDays` must not make an open link that never ends.
}).strict();
declareBody('POST', '/share', postShareBody);
router.post('/share', requireAuth, policyMiddleware(), async (req, res) => {
  try {
    const { projectId, expiresInDays, password } = postShareBody.parse(req.body);

    // Verify project exists
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }

    const token = crypto.randomUUID();
    const now = new Date();
    let expiresAt: Date | null = null;
    if (expiresInDays) {
      expiresAt = new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000);
    }

    await db.insert(shareLinks).values({
      token,
      projectId,
      createdById: req.user!.userId,
      // Only its bcrypt hash is kept (lib/share-password.ts); the plain column is never written.
      passwordHash: password ? await hashSharePassword(password) : null,
      expiresAt,
    });

    // A link to a project with missing originals says so when it is made (the same answer as
    // GET /projects/:id/export/preflight); the page then marks those shots.
    const missingMedia = missingMediaField(await exportPreflight(projectId));
    res.status(201).json({
      data: {
        token,
        url: `/shared/${token}`,
        expiresAt: expiresAt?.toISOString() || null,
        hasPassword: !!password,
        ...(missingMedia ? { missingMedia } : {}),
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Create share error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// The links of a project, and revoking one (auth required)
// ============================================

/**
 * `GET /projects/:projectId/share-links`: the links that exist for the project. The project's
 * owner sees every link; an editor sees the ones they made (a link is its token, so a list of
 * other people's links would hand them out). Links that have run out are listed with
 * `expired: true` until somebody opens or revokes them.
 */
router.get('/projects/:projectId/share-links', requireAuth, policyMiddleware(), async (req, res) => {
  try {
    const projectId = String(req.params.projectId);
    const userId = req.user!.userId;
    const role = await projectRole(projectId, userId);
    const rows = await db.select({
      token: shareLinks.token, createdById: shareLinks.createdById,
      // Whether the link has a password: never the password or its hash.
      hasPassword: sql<boolean>`(${shareLinks.passwordHash} is not null or ${shareLinks.password} is not null)`,
      expiresAt: shareLinks.expiresAt, createdAt: shareLinks.createdAt,
    }).from(shareLinks).where(eq(shareLinks.projectId, projectId)).orderBy(desc(shareLinks.createdAt));
    const visible = rows.filter((row) => role === 'owner' || row.createdById === userId);
    const makerIds = [...new Set(visible.map((row) => row.createdById))].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    const makers = makerIds.length
      ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, makerIds))
      : [];
    const nameOf = new Map(makers.map((maker) => [maker.id, maker.name]));
    const now = new Date();
    res.json({
      data: visible.map((row) => ({
        token: row.token,
        url: `/shared/${row.token}`,
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt?.toISOString() ?? null,
        expired: !!row.expiresAt && now > row.expiresAt,
        hasPassword: !!row.hasPassword,
        createdById: row.createdById,
        createdByName: nameOf.get(row.createdById) ?? null,
        mine: row.createdById === userId,
      })),
    });
  } catch (err) {
    console.error('List share links error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/**
 * `DELETE /share/:token`: revokes ONE link. Allowed for the person who made it and for the
 * project's owner; another editor and a viewer get 403, and a caller who is no member of the
 * project gets the same 404 as for a token that does not exist. The row is removed, so the
 * link answers exactly as an unknown link from then on (`GET /share/:token` → 404). The
 * client feedback that came in through it stays with the project.
 */
router.delete('/share/:token', requireAuth, policyMiddleware(), async (req, res) => {
  try {
    const token = String(req.params.token);
    const userId = req.user!.userId;
    const entry = await db.query.shareLinks.findFirst({ where: eq(shareLinks.token, token) });
    const role = entry ? await projectRole(entry.projectId, userId) : null;
    const mine = entry?.createdById === userId;
    if (!entry || (!mine && !role)) {
      fail(res, 404, 'not_found', 'Share link not found', { what: 'share_link' });
      return;
    }
    if (!mine && role !== 'owner') {
      fail(res, 403, 'owner_required', 'Only the person who made the link or the project owner can revoke it', { role });
      return;
    }
    await db.delete(shareLinks).where(eq(shareLinks.token, token));
    forgetLink(token);
    res.json({ data: { token, revoked: true } });
  } catch (err) {
    console.error('Revoke share link error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Revoking EVERY link of a project or of a workspace (auth required; the workspace's owner
// or an administrator). The same removal as revoking one: the rows go, and each link answers
// as an unknown link from then on. Feedback that came in stays with its project.
//
// A share token is stored as it is (the person who made a link must be able to see it again:
// docs/SECRETS.md), so this is how a workspace takes every link back at once, for instance
// after a backup of the database has been somewhere it should not.
// ============================================

/** `GET /workspaces/:workspaceId/share-links/summary`: how many links there are, per project. Numbers and names only, never a token. */
router.get('/workspaces/:workspaceId/share-links/summary', requireAuth, policyMiddleware(), async (req, res) => {
  try {
    const workspaceId = String(req.params.workspaceId);
    const rows = await db.select({ projectId: projects.id, name: projects.name, links: sql<number>`count(${shareLinks.token})::int` })
      .from(shareLinks).innerJoin(projects, sql`${projects.id}::text = ${shareLinks.projectId}`)
      .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)))
      .groupBy(projects.id, projects.name);
    res.json({ data: { total: rows.reduce((sum, row) => sum + row.links, 0), projects: rows.sort((a, b) => a.name.localeCompare(b.name)) } });
  } catch (err) {
    console.error('Share link summary error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** Removes the links of these projects and answers how many went. */
async function revokeLinksOf(projectIds: string[]): Promise<number> {
  if (projectIds.length === 0) return 0;
  const removed = await db.delete(shareLinks).where(inArray(shareLinks.projectId, projectIds)).returning({ token: shareLinks.token });
  for (const row of removed) forgetLink(row.token);
  return removed.length;
}

/** `DELETE /projects/:projectId/share-links`: every link of ONE project. */
router.delete('/projects/:projectId/share-links', requireAuth, policyMiddleware(), async (req, res) => {
  try {
    const projectId = String(req.params.projectId);
    const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { workspaceId: true } });
    // The policy has required a workspace administrator; the route checks again.
    const role = project ? await workspaceRole(project.workspaceId, req.user!.userId) : null;
    if (role !== 'owner' && role !== 'admin') { fail(res, 403, 'admin_required', 'Admin access required', { role }); return; }
    res.json({ data: { projectId, revoked: await revokeLinksOf([projectId]) } });
  } catch (err) {
    console.error('Revoke project share links error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** `DELETE /workspaces/:workspaceId/share-links`: every link of EVERY project of the workspace. */
router.delete('/workspaces/:workspaceId/share-links', requireAuth, policyMiddleware(), async (req, res) => {
  try {
    const workspaceId = String(req.params.workspaceId);
    const role = await workspaceRole(workspaceId, req.user!.userId);
    if (role !== 'owner' && role !== 'admin') { fail(res, 403, 'admin_required', 'Admin access required', { role }); return; }
    const ids = (await db.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, workspaceId))).map((row) => row.id);
    res.json({ data: { workspaceId, revoked: await revokeLinksOf(ids) } });
  } catch (err) {
    console.error('Revoke workspace share links error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// The public page of a link (NO auth)
// ============================================

type ShareEntry = typeof shareLinks.$inferSelect;

/**
 * The link's password, for every public route (lib/share-password.ts). True when the request
 * may go on; otherwise the answer has been sent:
 *
 *   401 `password_required`   the link has a password and none was given (in the body or the
 *                             header; one in the query string is not read)
 *   403 `wrong_password`      and the attempt is counted
 *   429 `too_many_attempts`   too many wrong ones from this sender, or at this link, in the
 *                             last 15 minutes; `retryAfterSeconds` and `Retry-After` say how long
 */
async function passwordGate(req: Request, res: Response, entry: ShareEntry): Promise<boolean> {
  if (!hasPassword(entry)) return true;
  const sender = req.ip || req.socket.remoteAddress || 'unknown';
  const wait = attemptsBlockedFor(entry.token, sender);
  if (wait > 0) {
    res.setHeader('Retry-After', String(wait));
    fail(res, 429, 'too_many_attempts', 'Too many wrong passwords for this link. Try again later.', { retryAfterSeconds: wait, passwordRequired: true });
    return false;
  }
  const given = givenSharePassword(req);
  if (given === undefined) {
    fail(res, 401, 'password_required', 'Password required', { passwordRequired: true });
    return false;
  }
  const { ok, upgrade } = await checkSharePassword(entry, given);
  if (!ok) {
    recordWrongAttempt(entry.token, sender);
    fail(res, 403, 'wrong_password', 'Invalid password', { passwordRequired: true });
    return false;
  }
  clearAttempts(entry.token, sender);
  // A password from before the hashes was given right: it is hashed now and its plain text emptied.
  if (upgrade) {
    await db.update(shareLinks).set({ passwordHash: await hashSharePassword(given), password: null })
      .where(and(eq(shareLinks.token, entry.token), isNull(shareLinks.passwordHash)));
  }
  return true;
}

// `GET /share/:token`: the page of a link without a password, or with the password in the
// header `X-Share-Password`. `POST /share/:token/open` with `{ "password": … }` in the body is
// the same answer, for a page: the password is never in an address.
router.get('/share/:token', (req, res) => openShared(req, res));
declareBody('POST', '/share/:token/open', ['password'], { public: true });
router.post('/share/:token/open', (req, res) => openShared(req, res));

/**
 * A picture on a share link's page: the page has no
 * session, and `/uploads` needs one, so a file of this server's uploads is handed out SIGNED
 * for that one path, for an hour (lib/media-signature.ts). Another host's address is passed on
 * as it is; a path the text rules refuse, or one that cannot be signed (production without
 * MEDIA_SIGNING_SECRET), is null: no picture, never an address that does not work.
 */
function sharedPicture(value: string | null | undefined): string | null {
  if (!value) return null;
  const origins = configuredOrigins();
  const ref = uploadsReferenceOf(value, origins);
  if (!ref) return value;
  const urlPath = referencePathOrNull(ref, origins);
  return urlPath ? signMediaPath(urlPath) : null;
}

async function openShared(req: Request, res: Response) {
  try {
    const token = String(req.params.token);
    const entry = await db.query.shareLinks.findFirst({ where: eq(shareLinks.token, token) });

    // A project in the trash has no links (they are revoked when it goes there, for good); a row
    // that exists all the same must not work either.
    if (!entry || !(await projectIsLive(entry.projectId))) {
      fail(res, 404, 'not_found', 'Share link not found or expired', { what: 'share_link' });
      return;
    }

    // Check expiry
    if (entry.expiresAt && new Date() > entry.expiresAt) {
      await db.delete(shareLinks).where(eq(shareLinks.token, token));
      forgetLink(token);
      fail(res, 410, 'share_link_expired', 'Share link has expired');
      return;
    }

    if (!(await passwordGate(req, res, entry))) return;

    // Fetch full project data
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, entry.projectId),
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project no longer exists', { what: 'project' });
      return;
    }

    const projectStories = await db.query.stories.findMany({
      where: and(eq(stories.projectId, project.id), activeStory),
      orderBy: (s, { asc }) => [asc(s.sortOrder)],
    });

    const storyIds = projectStories.map((s) => s.id);
    const projectScenes = storyIds.length > 0
      ? await db.query.scenes.findMany({
          where: and(inArray(scenes.storyId, storyIds), activeScene),
          orderBy: (s, { asc }) => [asc(s.sortOrder)],
        })
      : [];

    const sceneIds = projectScenes.map((s) => s.id);
    const projectShots = sceneIds.length > 0
      ? await db.query.shots.findMany({
          where: and(inArray(shots.sceneId, sceneIds), activeShot),
          orderBy: (s, { asc }) => [asc(s.sortOrder)],
          with: {
            takes: {
              with: { asset: true },
            },
            clips: { columns: { id: true, sortOrder: true } },
          },
        })
      : [];

    // Build nested structure
    const sceneShotsMap = new Map<string, typeof projectShots>();
    // The one shot order (ties in sortOrder by name, then id), as the timeline and the render.
    for (const shot of sortShots(projectShots)) {
      const list = sceneShotsMap.get(shot.sceneId) || [];
      list.push(shot);
      sceneShotsMap.set(shot.sceneId, list);
    }

    const storySceneMap = new Map<string, typeof projectScenes>();
    for (const scene of projectScenes) {
      const list = storySceneMap.get(scene.storyId) || [];
      list.push(scene);
      storySceneMap.set(scene.storyId, list);
    }

    // Shots whose picture is a file the server no longer has (`mediaState`): the thumbnail is
    // shown when it is still there, with no mark; where nothing is left, the app's own words
    // instead of a broken picture (`mediaMark`).
    const missingAssets = await missingAssetIds().catch(() => new Map<string, MissingAsset>());
    let missingShots = 0;
    const data = {
      project: {
        id: project.id,
        name: project.name,
        description: project.description,
        thumbnailUrl: sharedPicture(project.thumbnailUrl),
      },
      stories: projectStories.map((story) => ({
        id: story.id,
        name: story.name,
        description: story.description,
        scenes: (storySceneMap.get(story.id) || []).map((scene) => ({
          id: scene.id,
          name: scene.name,
          description: scene.description,
          shots: (sceneShotsMap.get(scene.id) || []).map((shot) => {
            // The picture the film shows first in the shot (the same choice as the render).
            const activeTake = posterTake(shot.takes, shot.clips);
            const gone = activeTake?.asset ? missingAssets.get(activeTake.asset.id) : undefined;
            if (gone) missingShots += 1;
            return {
              id: shot.id,
              name: shot.name,
              description: shot.description,
              dialogue: shot.dialogue,
              status: shot.status,
              shotType: shot.shotType,
              cameraMovement: shot.cameraMovement,
              duration: shot.duration,
              sortOrder: shot.sortOrder,
              thumbnailUrl: sharedPicture(gone ? gone.thumbnailUrl : activeTake?.asset?.thumbnailUrl || activeTake?.asset?.url || null),
              mediaState: gone ? stateOf(gone.hasThumbnail) : null,
              mediaMark: gone ? SHARE_MARK[stateOf(gone.hasThumbnail)] : null,
            };
          }),
        })),
      })),
    };

    res.json({ data: { ...data, missingMedia: missingShots } });
  } catch (err) {
    console.error('Get shared project error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
}

// ============================================
// POST /share/:token/feedback - Submit feedback (NO auth)
// ============================================

declareBody('POST', '/share/:token/feedback', ['authorName', 'content', 'shotId', 'password'], { public: true });
router.post('/share/:token/feedback', async (req, res) => {
  try {
    const { token } = req.params;
    const entry = await db.query.shareLinks.findFirst({ where: eq(shareLinks.token, token) });

    // A project in the trash has no links (revoked when it went there); a row that exists all the same must not work.
    if (!entry || !(await projectIsLive(entry.projectId))) {
      fail(res, 404, 'not_found', 'Share link not found', { what: 'share_link' });
      return;
    }

    if (entry.expiresAt && new Date() > entry.expiresAt) {
      fail(res, 410, 'share_link_expired', 'Share link has expired');
      return;
    }

    if (!(await passwordGate(req, res, entry))) return;

    const { authorName, content, shotId } = z.object({
      authorName: z.string().min(1).max(100),
      content: z.string().min(1).max(5000),
      shotId: z.string().uuid().optional(),
      password: z.string().optional(),
    }).parse(req.body);

    const [feedback] = await db.insert(clientFeedback).values({
      shareToken: token,
      projectId: entry.projectId,
      shotId: shotId || null,
      authorName,
      content,
    }).returning();

    res.status(201).json({ data: feedback });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Submit feedback error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /share/:token/feedback - Get feedback (NO auth)
// ============================================

router.get('/share/:token/feedback', async (req, res) => {
  try {
    const { token } = req.params;
    const entry = await db.query.shareLinks.findFirst({ where: eq(shareLinks.token, token) });

    // A project in the trash has no links (revoked when it went there); a row that exists all the same must not work.
    if (!entry || !(await projectIsLive(entry.projectId))) {
      fail(res, 404, 'not_found', 'Share link not found', { what: 'share_link' });
      return;
    }

    // The comments of a link with a password are behind the same password as its page.
    if (entry.expiresAt && new Date() > entry.expiresAt) { fail(res, 410, 'share_link_expired', 'Share link has expired'); return; }
    if (!(await passwordGate(req, res, entry))) return;

    const projectFeedback = await db.select().from(clientFeedback)
      .where(eq(clientFeedback.shareToken, token))
      .orderBy(desc(clientFeedback.createdAt));
    res.json({ data: projectFeedback });
  } catch (err) {
    console.error('Get feedback error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /projects/:projectId/feedback - Get all feedback for project (auth required)
// ============================================

router.get('/projects/:projectId/feedback', requireAuth, policyMiddleware(), async (req, res) => {
  try {
    const projectId = String(req.params.projectId);
    const projectFeedback = await db.select().from(clientFeedback)
      .where(eq(clientFeedback.projectId, projectId))
      .orderBy(desc(clientFeedback.createdAt));
    res.json({ data: projectFeedback });
  } catch (err) {
    console.error('Get project feedback error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
