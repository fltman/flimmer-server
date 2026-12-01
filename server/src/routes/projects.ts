import { Router } from 'express';
import { eq, and, inArray, gt, sql, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { flagMissing, missingCountsByProject } from '../services/missing-media.js';
import { projects, stories, scenes, shots, clips, workspaceMembers, projectMembers, users, takes, assets, audioTracks } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { logActivity } from '../services/activity.js';
import { broadcastToWorkspace, broadcastToProject, broadcastToUser } from '../services/ws-broadcast.js';
import { dueDateField } from '../lib/patch-fields.js';
import { validationAnswer } from '../lib/strict-body.js';
import { projectIdOf, workspaceIdOf, projectWentToTrash } from '../services/access.js';
import { projectRole, workspaceRole, noAccess, projectMemberRemoved } from '../services/access.js';
import { emailFor, seesMemberEmails } from '../lib/member-email.js';
import { activeAsset, activeScene, activeScenesWith, activeShot, activeShotsWith, activeStoriesWith, activeStory } from '../db/active.js';
import { broadcastClipsMoved, broadcastProjectTrash, broadcastShotsChanged, broadcastStructureTrash, broadcastTracksChanged } from '../services/timeline-tracks.js';
import { changeShotLength, moveShot, reorderScenes } from '../services/shot-moves.js';

/** `restoreTracks` (undo of a move): clip id → track id, and tracks to remove if empty. */
const restoreTracksSchema = z.object({
  clipTracks: z.record(z.string().uuid(), z.string().uuid()).optional(),
  removeTracks: z.array(z.string().uuid()).optional(),
}).strict();
import { restoreShot, softDeleteShot } from '../services/shot-trash.js';
import { projectTrash, restoreScene, restoreStory, trashScene, trashStory } from '../services/structure-trash.js';
import { PROJECT_TRASH_RETENTION, projectContents, projectManager, restoreProject, trashProject, trashedProjects } from '../services/project-trash.js';
import { FRAME_RATES, FRAME_SIZES, isSupportedRate, isSupportedSize } from '../lib/frame-rate.js';
import { sortShots } from '../lib/shot-order.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

import { fail, failWith, HttpError, sendError } from '../lib/http-errors.js';
import { mediaCaller, requireOwnReference, StoredMediaGate } from '../lib/own-media.js';
/** Who made a change, for the clients that are told about it: the user's name (or e-mail). */
async function actor(userId: string): Promise<{ userId: string; name: string }> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId), columns: { name: true, email: true } }).catch(() => undefined);
  return { userId, name: user?.name || user?.email || '' };
}

/** Resolve the workspace that owns a scene (scene -> story -> project). */
async function workspaceIdForScene(sceneId: string): Promise<string | null> {
  const scene = await db.query.scenes.findFirst({
    where: and(eq(scenes.id, sceneId), activeScene),
    with: { story: { with: { project: true } } },
  });
  return scene?.story?.project?.workspaceId ?? null;
}

/** Broadcast a shot create/update to every client in the owning workspace so
 * other views (Storyboard, Shot List, Kanban) and collaborators stay in sync. */
async function broadcastShotEvent(sceneId: string, type: 'shot:created' | 'shot:updated', shot: unknown) {
  try {
    const scene = await db.query.scenes.findFirst({
      where: and(eq(scenes.id, sceneId), activeScene),
      with: { story: { with: { project: true } } },
    });
    const project = scene?.story?.project;
    // Shots belong to a project: only its members get them, not the whole workspace.
    if (project) {
      await broadcastToProject(project.id, project.workspaceId, { type, payload: { shot }, timestamp: new Date().toISOString() });
    }
  } catch (err) {
    console.error('Shot broadcast failed:', err);
  }
}

/** Tell the project's other clients that a shot's clips or takes changed (the timeline,
 * storyboard and inspector re-read that scene). Clip and take routes sent nothing before,
 * so a split or slip made by a collaborator only showed after a reload. */
async function broadcastClipsChanged(shotId: string) {
  try {
    const shot = await db.query.shots.findFirst({
      where: and(eq(shots.id, shotId), activeShot),
      with: { scene: { with: { story: { with: { project: true } } } } },
    });
    const project = shot?.scene?.story?.project;
    if (shot && project) {
      await broadcastToProject(project.id, project.workspaceId, {
        type: 'clips:changed', payload: { projectId: project.id, shotId, sceneId: shot.sceneId }, timestamp: new Date().toISOString(),
      });
    }
  } catch (err) {
    console.error('Clip broadcast failed:', err);
  }
}

const router = Router();
router.use(requireAuth);

// ============================================
// Projects
// ============================================

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The caller's projects in the workspace `:workspaceId` ('auth': a workspace the caller is not in, or that is not there, gives []). */
router.get('/workspaces/:workspaceId/projects', async (req, res) => {
  try {
    const userId = req.user!.userId;

    // The projects the user is a member of
    const myMemberships = await db.select({ projectId: projectMembers.projectId, role: projectMembers.role })
      .from(projectMembers)
      .where(eq(projectMembers.userId, userId));

    const myProjectIds = myMemberships.map(m => m.projectId);

    if (myProjectIds.length === 0) {
      res.json({ data: [] });
      return;
    }

    // Only the workspace in the path (it used to list the caller's projects in every workspace,
    // and the app filtered them itself). Not a workspace id: no project.
    const workspaceId = req.params.workspaceId;
    if (!UUID_PATTERN.test(workspaceId)) {
      res.json({ data: [] });
      return;
    }
    const result = await db.query.projects.findMany({
      // A project in the trash is in no list (services/project-trash.ts).
      where: and(inArray(projects.id, myProjectIds), eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)),
      orderBy: (p, { desc }) => [desc(p.updatedAt)],
    });

    // Attach role info
    const roleMap = new Map(myMemberships.map(m => [m.projectId, m.role]));
    // How many of the project's originals are not on the server's disk (services/missing-media.ts).
    const missing = await missingCountsByProject().catch(() => null);
    const withRoles = result.map(p => ({ ...p, myRole: roleMap.get(p.id) || 'viewer', ...(missing ? { missingMediaCount: missing.get(p.id) ?? 0 } : {}) }));

    res.json({ data: withRoles });
  } catch (err) {
    console.error('Get projects error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const createProjectSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});

declareBody('POST', '/workspaces/:workspaceId/projects', createProjectSchema);
router.post('/workspaces/:workspaceId/projects', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const { name, description } = createProjectSchema.parse(req.body);

    const member = await db.query.workspaceMembers.findFirst({
      where: and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, req.user!.userId),
      ),
    });
    if (!member) { noAccess(res); return; } // the 404 of a workspace that does not exist
    if (member.role === 'viewer') {
      fail(res, 403, 'forbidden', 'Insufficient permissions');
      return;
    }

    const [project] = await db.insert(projects).values({
      workspaceId,
      name,
      description,
      createdById: req.user!.userId,
    }).returning();

    // Auto-add creator as project owner
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: req.user!.userId,
      role: 'owner',
    });

    logActivity(workspaceId, req.user!.userId, 'created_project', 'project', project.id, { name: project.name });
    res.status(201).json({ data: { ...project, myRole: 'owner' } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Create project error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.get('/projects/:projectId', async (req, res) => {
  try {
    const projectId = req.params.projectId;

    // Check project membership
    const membership = await db.query.projectMembers.findFirst({
      where: and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, req.user!.userId),
      ),
    });
    if (!membership) {
      noAccess(res); // the 404 of a project that does not exist
      return;
    }

    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      // What is in the trash is not part of the project's structure (GET …/trash lists it).
      with: { stories: { where: activeStoriesWith, with: { scenes: { where: activeScenesWith } } } },
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }
    res.json({ data: { ...project, myRole: membership.role } });
  } catch (err) {
    console.error('Get project error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// The project's own trash (services/project-trash.ts)
// ============================================

/** 404 for somebody with no role in the project and no say over its workspace, 403 for a member of the project who may not. */
async function manager(req: any, res: any): Promise<{ project: typeof projects.$inferSelect } | null> {
  const found = await projectManager(String(req.params.projectId), req.user!.userId);
  if (found === 'not_found') { fail(res, 404, 'not_found', 'Project not found', { what: 'project' }); return null; }
  if (found === 'forbidden') {
    fail(res, 403, 'owner_required', 'Only the project owner or a workspace admin can put a project in the trash or restore it');
    return null;
  }
  return found;
}

/** What goes with the project, for the confirmation: counted now, nothing is changed. */
router.get('/projects/:projectId/delete-preview', async (req, res) => {
  try {
    const found = await manager(req, res);
    if (!found) return;
    if (found.project.deletedAt) { fail(res, 404, 'not_found', 'Project not found', { what: 'project' }); return; }
    const contents = await projectContents(found.project.id);
    // `revokesShareLinks`: the links that stop working for good (a restore does not bring them
    // back). `trash`: how long the project stays there, as it is (nothing empties it by itself).
    res.json({ data: { id: found.project.id, name: found.project.name, contents, revokesShareLinks: contents.shareLinks, trash: PROJECT_TRASH_RETENTION } });
  } catch (err) {
    console.error('Project delete preview error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/**
 * Puts the project in the trash. Nothing in it is changed or removed, except that its share
 * links are revoked for good (`revokedShareLinks` in the answer): it disappears from every
 * list and every route answers 404 for it (reads AND writes; open sockets are closed at once), until
 * `POST /projects/:projectId/restore`. Only the project's owner or a workspace admin.
 */
router.delete('/projects/:projectId', async (req, res) => {
  try {
    const found = await manager(req, res);
    if (!found) return;
    const trashed = await trashProject(found.project.id, req.user!.userId);
    if (!trashed) { fail(res, 404, 'not_found', 'Project not found', { what: 'project' }); return; }
    // From here nothing in it can be written, also on a connection that is already open: the
    // canvas, screenplay and collaboration sockets of the project refuse changes and close
    // NOW (services/access.ts, `projectWentToTrash`), not at their next role check, and the
    // members who are connected are told what happened and who did it.
    projectWentToTrash(found.project.id);
    void broadcastProjectTrash(found.project.id, 'trashed', { name: trashed.name, by: await actor(req.user!.userId) });
    res.json({ data: trashed });
  } catch (err) {
    console.error('Delete project error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

declareBody('POST', '/projects/:projectId/restore', NO_BODY);
router.post('/projects/:projectId/restore', async (req, res) => {
  try {
    const found = await manager(req, res);
    if (!found) return;
    const restored = await restoreProject(found.project.id);
    if (!restored) { fail(res, 409, 'not_in_trash', 'The project is not in the trash'); return; }
    void broadcastProjectTrash(found.project.id, 'restored', { name: restored.name, by: await actor(req.user!.userId) });
    res.json({ data: restored });
  } catch (err) {
    console.error('Restore project error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** The workspace's trash of projects: all of them for a workspace admin, else the caller's own. */
router.get('/workspaces/:workspaceId/trash/projects', async (req, res) => {
  try {
    res.json({ data: await trashedProjects(String(req.params.workspaceId), req.user!.userId) });
  } catch (err) {
    console.error('Project trash list error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Project Members
// ============================================

router.get('/projects/:projectId/members', async (req, res) => {
  try {
    const projectId = req.params.projectId;

    // Check caller is a member
    const membership = await db.query.projectMembers.findFirst({
      where: and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, req.user!.userId),
      ),
    });
    if (!membership) {
      noAccess(res); // the 404 of a project that does not exist
      return;
    }

    const members = await db.query.projectMembers.findMany({
      where: eq(projectMembers.projectId, projectId),
      with: { user: true },
    });
    // The addresses are for the project's owner and the workspace's administrators
    // (lib/member-email.ts): everyone else gets names, and their own address.
    const owning = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { workspaceId: true } });
    const wsRole = owning ? await workspaceRole(owning.workspaceId, req.user!.userId) : null;
    const seesEmails = seesMemberEmails(wsRole, membership.role);

    res.json({
      data: members.map(m => ({
        id: m.id,
        role: m.role,
        createdAt: m.createdAt,
        user: { id: m.user.id, email: emailFor(seesEmails, req.user!.userId, m.user.id, m.user.email), name: m.user.name, avatarUrl: m.user.avatarUrl },
      })),
    });
  } catch (err) {
    console.error('Get project members error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const addMemberSchema = z.object({
  email: z.string().email(),
  role: z.enum(['editor', 'viewer']).default('editor'),
});

declareBody('POST', '/projects/:projectId/members', addMemberSchema);
router.post('/projects/:projectId/members', async (req, res) => {
  try {
    const projectId = req.params.projectId;
    const { email, role } = addMemberSchema.parse(req.body);

    // Check caller is owner
    const membership = await db.query.projectMembers.findFirst({
      where: and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, req.user!.userId),
      ),
    });
    if (!membership || membership.role !== 'owner') {
      fail(res, 403, 'owner_required', 'Only the project owner can add members');
      return;
    }

    // Find user by email
    const targetUser = await db.query.users.findFirst({
      where: eq(users.email, email),
    });
    if (!targetUser) {
      fail(res, 404, 'no_such_user', `No user found with email "${email}"`);
      return;
    }

    // Check not already a member
    const existing = await db.query.projectMembers.findFirst({
      where: and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, targetUser.id),
      ),
    });
    if (existing) {
      fail(res, 409, 'already_member', 'User is already a project member');
      return;
    }

    const [member] = await db.insert(projectMembers).values({
      projectId,
      userId: targetUser.id,
      role,
    }).returning();

    // Also ensure they're a workspace member
    const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
    if (project) {
      const wsMember = await db.query.workspaceMembers.findFirst({
        where: and(
          eq(workspaceMembers.workspaceId, project.workspaceId),
          eq(workspaceMembers.userId, targetUser.id),
        ),
      });
      if (!wsMember) {
        await db.insert(workspaceMembers).values({
          workspaceId: project.workspaceId,
          userId: targetUser.id,
          // Project viewers must not gain write access to the workspace (assets, settings…).
          role: role === 'viewer' ? 'viewer' : 'editor',
        });
      }
    }

    res.status(201).json({
      data: {
        id: member.id,
        role: member.role,
        createdAt: member.createdAt,
        user: { id: targetUser.id, email: targetUser.email, name: targetUser.name, avatarUrl: targetUser.avatarUrl },
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Add project member error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.delete('/projects/:projectId/members/:memberId', async (req, res) => {
  try {
    const { projectId, memberId } = req.params;

    // Check caller is owner
    const membership = await db.query.projectMembers.findFirst({
      where: and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, req.user!.userId),
      ),
    });
    if (!membership || membership.role !== 'owner') {
      fail(res, 403, 'owner_required', 'Only the project owner can remove members');
      return;
    }

    // Don't allow removing yourself (the owner)
    // Scope to this project: a membership id from another project must not be removable here.
    const target = await db.query.projectMembers.findFirst({
      where: and(eq(projectMembers.id, memberId), eq(projectMembers.projectId, projectId)),
    });
    if (!target) {
      fail(res, 404, 'not_found', 'Member not found', { what: 'member' });
      return;
    }
    if (target.userId === req.user!.userId) {
      fail(res, 400, 'cannot_remove_self', 'Cannot remove yourself from the project');
      return;
    }

    await db.delete(projectMembers).where(eq(projectMembers.id, memberId));
    // The removed member is told at once, before this answer goes, so the owner's
    // answer comes after the frames are on their way: each of their live connections into the
    // project gets `removed` and closes (4403), and their event socket `project:access-removed`,
    // to them alone. They knew the project and its owner, so the names say nothing new.
    projectMemberRemoved(projectId, target.userId);
    try {
      const [project, by] = await Promise.all([
        db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { name: true, workspaceId: true } }),
        db.query.users.findFirst({ where: eq(users.id, req.user!.userId), columns: { name: true, email: true } }),
      ]);
      broadcastToUser(target.userId, {
        type: 'project:access-removed',
        payload: {
          projectId, workspaceId: project?.workspaceId ?? null, name: project?.name ?? '',
          by: { userId: req.user!.userId, name: by?.name || by?.email || '' },
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      // The row is gone and the channels are told: the removal stands, the event is only late.
      console.error('project:access-removed broadcast failed:', err);
    }
    res.json({ data: { removed: true } });
  } catch (err) {
    console.error('Remove project member error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Stories
// ============================================

const postProjectsStoriesBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});
declareBody('POST', '/projects/:projectId/stories', postProjectsStoriesBody);
router.post('/projects/:projectId/stories', async (req, res) => {
  try {
    const { name, description } = postProjectsStoriesBody.parse(req.body);

    const [story] = await db.insert(stories).values({
      projectId: req.params.projectId,
      name,
      description,
    }).returning();

    res.status(201).json({ data: story });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Create story error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Scenes
// ============================================

const postStoriesScenesBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});
declareBody('POST', '/stories/:storyId/scenes', postStoriesScenesBody);
router.post('/stories/:storyId/scenes', async (req, res) => {
  try {
    const { name, description } = postStoriesScenesBody.parse(req.body);

    const [scene] = await db.insert(scenes).values({
      storyId: req.params.storyId,
      name,
      description,
    }).returning();

    res.status(201).json({ data: scene });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Create scene error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.get('/scenes/:sceneId', async (req, res) => {
  try {
    const scene = await db.query.scenes.findFirst({
      where: and(eq(scenes.id, req.params.sceneId), activeScene),
      with: {
        shots: {
          where: activeShotsWith,
          orderBy: (s, { asc }) => [asc(s.sortOrder)],
          with: {
            clips: {
              orderBy: (c, { asc }) => [asc(c.sortOrder)],
              with: {
                takes: {
                  with: { asset: true },
                  orderBy: (t, { asc }) => [asc(t.version)],
                },
              },
            },
            takes: {
              with: { asset: true },
              orderBy: (t, { asc }) => [asc(t.version)],
            },
          },
        },
      },
    });
    if (!scene) {
      fail(res, 404, 'not_found', 'Scene not found', { what: 'scene' });
      return;
    }
    // The one shot order (ties in sortOrder by name, then id), so a client that keeps the
    // order it was given shows what the render plays.
    // Takes carry `asset.fileMissing: true` where the original is not on disk (services/missing-media.ts).
    res.json({ data: await flagMissing({ ...scene, shots: sortShots(scene.shots) }) });
  } catch (err) {
    console.error('Get scene error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/**
 * Puts the scene in the trash with its shots (services/structure-trash.ts): restorable with
 * `POST /api/scenes/:id/restore`, never purged automatically. Its audio stays on the story's
 * timeline (with another scene of the story), as before.
 */
router.delete('/scenes/:sceneId', async (req, res) => {
  try {
    const sceneId = String(req.params.sceneId);
    const projectId = await projectIdOf('scene', sceneId);
    const result = projectId ? await trashScene(projectId, sceneId) : null;
    if (!projectId || !result) { fail(res, 404, 'not_found', 'Scene not found', { what: 'scene' }); return; }
    const workspaceId = await workspaceIdOf('project', projectId);
    if (workspaceId) logActivity(workspaceId, req.user!.userId, 'deleted_scene', 'scene', sceneId, { name: result.scene.name, shots: result.shotIds.length });
    // Whoever has the scene open is told that it went, and by whom (it is not a silent disappearance).
    void broadcastStructureTrash(projectId, 'trashed', { kind: 'scene', id: sceneId, name: result.scene.name, sceneIds: [sceneId], by: await actor(req.user!.userId) });
    res.json({ data: { success: true, sceneId, storyId: result.scene.storyId, shotIds: result.shotIds, restorable: true } });
  } catch (err) {
    console.error('Delete scene error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** Undoes a scene delete: the scene is back in its place with the shots that went with it. */
declareBody('POST', '/scenes/:sceneId/restore', NO_BODY);
router.post('/scenes/:sceneId/restore', async (req, res) => {
  try {
    const sceneId = String(req.params.sceneId);
    const projectId = await projectIdOf('anyScene', sceneId);
    const result = projectId ? await restoreScene(projectId, sceneId) : null;
    if (!result) { fail(res, 404, 'not_in_trash', 'No scene with that id in the trash', { what: 'scene' }); return; }
    if ('refused' in result) { failWith(res, result.refused.status, result.refused.body); return; }
    void broadcastStructureTrash(projectId!, 'restored', { kind: 'scene', id: sceneId, name: result.scene.name, sceneIds: [sceneId], by: await actor(req.user!.userId) });
    res.json({ data: { ...result.scene, restoredShotIds: result.shotIds } });
  } catch (err) {
    console.error('Restore scene error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/**
 * Puts the story in the trash with its scenes and their shots: restorable whole with
 * `POST /api/stories/:id/restore`, never purged automatically. (Before the trash existed a
 * story with scenes was refused here, because deleting it could not be undone.)
 */
router.delete('/stories/:storyId', async (req, res) => {
  try {
    const storyId = String(req.params.storyId);
    const projectId = await projectIdOf('story', storyId);
    const result = projectId ? await trashStory(projectId, storyId) : null;
    if (!projectId || !result) { fail(res, 404, 'not_found', 'Story not found', { what: 'story' }); return; }
    const workspaceId = await workspaceIdOf('project', projectId);
    if (workspaceId) {
      logActivity(workspaceId, req.user!.userId, 'deleted_story', 'story', storyId,
        { name: result.story.name, scenes: result.sceneIds.length, shots: result.shotIds.length });
    }
    void broadcastStructureTrash(projectId, 'trashed', { kind: 'story', id: storyId, name: result.story.name, sceneIds: result.sceneIds, by: await actor(req.user!.userId) });
    res.json({ data: { success: true, storyId, sceneIds: result.sceneIds, shotIds: result.shotIds, restorable: true } });
  } catch (err) {
    console.error('Delete story error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** Undoes a story delete: the story is back with the scenes and shots that went with it. */
declareBody('POST', '/stories/:storyId/restore', NO_BODY);
router.post('/stories/:storyId/restore', async (req, res) => {
  try {
    const storyId = String(req.params.storyId);
    const projectId = await projectIdOf('anyStory', storyId);
    const result = projectId ? await restoreStory(projectId, storyId) : null;
    if (!result) { fail(res, 404, 'not_in_trash', 'No story with that id in the trash', { what: 'story' }); return; }
    void broadcastStructureTrash(projectId!, 'restored', { kind: 'story', id: storyId, name: result.story.name, sceneIds: result.sceneIds, by: await actor(req.user!.userId) });
    res.json({ data: { ...result.story, restoredSceneIds: result.sceneIds, restoredShotIds: result.shotIds } });
  } catch (err) {
    console.error('Restore story error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** What the project has in the trash: stories, and scenes and shots deleted on their own. */
router.get('/projects/:projectId/trash', async (req, res) => {
  try {
    res.json({ data: await projectTrash(String(req.params.projectId)) });
  } catch (err) {
    console.error('Project trash error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Shots
// ============================================

const postScenesShotsBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  dialogue: z.string().optional(),
  thumbnailUrl: z.string().optional(),
  shotType: z.enum(['wide', 'medium', 'close_up', 'extreme_close_up', 'over_shoulder', 'pov', 'aerial', 'custom']).optional(),
  sortOrder: z.number().int().optional(),
});
declareBody('POST', '/scenes/:sceneId/shots', postScenesShotsBody);
router.post('/scenes/:sceneId/shots', async (req, res) => {
  try {
    const parsed = postScenesShotsBody.parse(req.body);
    await requireOwnReference(parsed.thumbnailUrl, 'thumbnailUrl', mediaCaller(req));

    // If the client didn't supply a sortOrder, append to the end of the scene
    // by reading the max existing sortOrder. Using length would be wrong when
    // there are gaps (e.g. after deletions or manual reorders). Falling back
    // to the DB default of 0 would cram every new shot next to existing ones
    // with sortOrder 0 and break the stable-sort-preserved display order.
    let sortOrder = parsed.sortOrder;
    if (sortOrder === undefined) {
      // shots-scope: include-deleted (a new shot goes after deleted ones too, so restoring one keeps its place)
      const existing = await db.query.shots.findMany({
        where: eq(shots.sceneId, req.params.sceneId),
        columns: { sortOrder: true },
      });
      sortOrder = existing.length > 0
        ? Math.max(...existing.map((s) => s.sortOrder)) + 1
        : 0;
    }

    // The shot and its default clip, all or nothing: a crash or an error between the two used to
    // leave a shot without a clip (test/shot-create-db.test.ts).
    const { shot, defaultClip } = await db.transaction(async (tx) => {
      const [shot] = await tx.insert(shots).values({
        sceneId: req.params.sceneId,
        name: parsed.name,
        description: parsed.description,
        dialogue: parsed.dialogue,
        thumbnailUrl: parsed.thumbnailUrl,
        shotType: parsed.shotType,
        sortOrder,
      }).returning();
      const [defaultClip] = await tx.insert(clips).values({
        shotId: shot.id,
        sortOrder: 0,
      }).returning();
      return { shot, defaultClip };
    });

    // Log activity — find workspaceId from scene->story->project chain
    const sceneForLog = await db.query.scenes.findFirst({ where: and(eq(scenes.id, req.params.sceneId), activeScene), with: { story: { with: { project: true } } } });
    const newShot = { ...shot, clips: [defaultClip] };
    if (sceneForLog?.story?.project) {
      logActivity(sceneForLog.story.project.workspaceId, req.user!.userId, 'created_shot', 'shot', shot.id, { name: shot.name, scene: sceneForLog.name });
      await broadcastToProject(sceneForLog.story.project.id, sceneForLog.story.project.workspaceId, {
        type: 'shot:created',
        payload: { shot: newShot },
        timestamp: new Date().toISOString(),
      });
    }
    res.status(201).json({ data: newShot });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Create shot error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PATCH /projects/:projectId — Update project (name, description, thumbnailUrl, format)
//
// The format is the project's frame rate and frame size: what the render, every export and
// the apps' timecode use. `fpsNum` + `fpsDen` are sent together (an exact rate, 24000/1001 for
// 23.976) and so are `frameWidth` + `frameHeight`; only the rates and sizes of
// `lib/frame-rate.ts` are accepted. Owners and editors (policy: write). The project's other
// clients get `project:updated`.
// ============================================

const projectPatchSchema = z.object({
  name: z.string().optional(),
  description: z.string().nullable().optional(),
  thumbnailUrl: z.string().nullable().optional(),
  fpsNum: z.number().int().positive().optional(),
  fpsDen: z.number().int().positive().optional(),
  frameWidth: z.number().int().positive().optional(),
  frameHeight: z.number().int().positive().optional(),
}).strict().superRefine((body, ctx) => {
  if ((body.fpsNum === undefined) !== (body.fpsDen === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['fpsNum'], message: 'fpsNum and fpsDen are sent together' });
  } else if (body.fpsNum !== undefined && !isSupportedRate({ num: body.fpsNum, den: body.fpsDen! })) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['fpsNum'],
      message: `Unsupported frame rate. Supported: ${FRAME_RATES.map((r) => `${r.num}/${r.den}`).join(', ')}`,
    });
  }
  if ((body.frameWidth === undefined) !== (body.frameHeight === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['frameWidth'], message: 'frameWidth and frameHeight are sent together' });
  } else if (body.frameWidth !== undefined && !isSupportedSize({ width: body.frameWidth, height: body.frameHeight! })) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['frameWidth'],
      message: `Unsupported frame size. Supported: ${FRAME_SIZES.map((r) => `${r.width}x${r.height}`).join(', ')}`,
    });
  }
});

declareBody('PATCH', '/projects/:projectId', projectPatchSchema);
router.patch('/projects/:projectId', async (req, res) => {
  try {
    const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId;
    const updates = projectPatchSchema.parse(req.body);
    await requireOwnReference(updates.thumbnailUrl, 'thumbnailUrl', mediaCaller(req));

    const [project] = await db.update(projects)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(projects.id, projectId))
      .returning();

    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }
    // The project's members only: a new frame rate changes their timecode and frame stepping.
    void broadcastToProject(project.id, project.workspaceId, {
      type: 'project:updated',
      payload: { projectId: project.id, project },
      timestamp: new Date().toISOString(),
    }).catch((err) => console.error('Project broadcast failed:', err));
    res.json({ data: project });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Update project error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const patchShotsBody = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  dialogue: z.string().optional(),
  thumbnailUrl: z.string().optional(),
  status: z.enum(['none', 'in_progress', 'needs_review', 'approved', 'done']).optional(),
  shotType: z.enum(['wide', 'medium', 'close_up', 'extreme_close_up', 'over_shoulder', 'pov', 'aerial', 'custom']).optional(),
  cameraMovement: z.string().optional(),
  duration: z.number().optional(),
  sortOrder: z.number().optional(),
  // `null` clears the assignee / due date; a missing field leaves it as it is.
  assigneeId: z.string().uuid().nullable().optional(),
  dueDate: dueDateField,
  priority: z.number().optional(),
  /** Move to this scene (of the same project; the policy checks it). */
  sceneId: z.string().uuid().optional(),
  /** 0-based place among the scene's shots; both scenes are renumbered 0…n-1. */
  position: z.number().int().min(0).optional(),
  /** Undo of a move: put these clips back in these tracks and remove these tracks if empty. */
  restoreTracks: restoreTracksSchema.optional(),
}).strict();
declareBody('PATCH', '/shots/:shotId', patchShotsBody);
router.patch('/shots/:shotId', async (req, res) => {
  try {
    const { sceneId: targetSceneId, position, restoreTracks, ...updates } = patchShotsBody.parse(req.body);
    await requireOwnReference(updates.thumbnailUrl, 'thumbnailUrl', mediaCaller(req));

    if (updates.assigneeId) {
      // Only someone in the shot's project can be responsible for it.
      const projectId = await projectIdOf('shot', req.params.shotId);
      if (projectId && !(await projectRole(projectId, updates.assigneeId))) {
        fail(res, 400, 'invalid_request', 'Assignee is not a member of the project');
        return;
      }
    }

    if (targetSceneId !== undefined || position !== undefined) {
      // One transaction: the move, both scenes renumbered, the other fields, and the linked
      // audio put in tracks where it fits (see services/shot-moves.ts).
      const projectId = await projectIdOf('shot', req.params.shotId);
      if (!projectId) { fail(res, 404, 'not_found', 'Shot not found', { what: 'shot' }); return; }
      delete updates.sortOrder; // the move decides the order
      const result = await moveShot(projectId, req.params.shotId, { sceneId: targetSceneId, position }, updates, restoreTracks);
      if ('refused' in result) { failWith(res, result.refused.status, result.refused.body); return; }
      res.json({ data: { ...result.shot, linkedAudio: result.linkedAudio } });
      void broadcastShotEvent(result.shot.sceneId, 'shot:updated', result.shot);
      void broadcastShotsChanged(projectId, [...new Set([result.from, result.to])]);
      const audio = result.linkedAudio;
      if (result.from !== result.to || audio.retracked.length > 0) void broadcastClipsMoved(projectId);
      if (audio.createdTracks.length > 0 || audio.removedTracks.length > 0) void broadcastTracksChanged(projectId);
      return;
    }

    if (updates.duration !== undefined) {
      // A new length moves the shots after it, and their linked audio: one transaction that
      // also puts clips that would now overlap in a track where they fit (shot-moves.ts).
      const projectId = await projectIdOf('shot', req.params.shotId);
      if (!projectId) { fail(res, 404, 'not_found', 'Shot not found', { what: 'shot' }); return; }
      const result = await changeShotLength(projectId, req.params.shotId, updates, restoreTracks);
      if ('refused' in result) { failWith(res, result.refused.status, result.refused.body); return; }
      res.json({ data: { ...result.shot, linkedAudio: result.linkedAudio } });
      void broadcastShotEvent(result.shot.sceneId, 'shot:updated', result.shot);
      const audio = result.linkedAudio;
      if (audio.retracked.length > 0) void broadcastClipsMoved(projectId);
      if (audio.createdTracks.length > 0 || audio.removedTracks.length > 0) void broadcastTracksChanged(projectId);
      return;
    }

    const [shot] = await db.update(shots)
      .set({ ...updates, updatedAt: new Date() })
      .where(and(eq(shots.id, req.params.shotId), activeShot))
      .returning();

    if (!shot) {
      fail(res, 404, 'not_found', 'Shot not found', { what: 'shot' });
      return;
    }
    res.json({ data: shot });
    // Notify other clients/views (Storyboard, Shot List, Kanban) of the change
    void broadcastShotEvent(shot.sceneId, 'shot:updated', shot);
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Update shot error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** Soft delete (see services/shot-trash.ts): restorable, never purged automatically. */
router.delete('/shots/:shotId', async (req, res) => {
  try {
    const shotId = String(req.params.shotId);
    const projectId = await projectIdOf('shot', shotId);
    const result = projectId ? await softDeleteShot(projectId, shotId) : null;
    if (!projectId || !result) { fail(res, 404, 'not_found', 'Shot not found', { what: 'shot' }); return; }
    const workspaceId = await workspaceIdOf('project', projectId);
    if (workspaceId) logActivity(workspaceId, req.user!.userId, 'deleted_shot', 'shot', shotId, { name: result.shot.name });
    res.json({ data: { success: true, shotId, sceneId: result.shot.sceneId, unlinkedAudio: result.unlinked } });
  } catch (err) {
    console.error('Delete shot error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** Undoes a delete: the shot is back in its place and its audio links to it again. */
declareBody('POST', '/shots/:shotId/restore', NO_BODY);
router.post('/shots/:shotId/restore', async (req, res) => {
  try {
    const shotId = String(req.params.shotId);
    const projectId = await projectIdOf('shot', shotId);
    const result = projectId ? await restoreShot(projectId, shotId) : null;
    if (!result) { fail(res, 404, 'not_in_trash', 'No deleted shot with that id', { what: 'shot' }); return; }
    if ('refused' in result) { failWith(res, result.refused.status, result.refused.body); return; }
    res.json({ data: { ...result.shot, relinkedAudio: result.relinked } });
    void broadcastShotEvent(result.shot.sceneId, 'shot:updated', result.shot);
  } catch (err) {
    console.error('Restore shot error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** Sets the order of a story's scenes. `sceneIds` must be exactly the story's scenes. */
const putStoriesSceneOrderBody = z.object({
  sceneIds: z.array(z.string().uuid()).min(1),
  restoreTracks: restoreTracksSchema.optional(),
}).strict();
declareBody('PUT', '/stories/:storyId/scene-order', putStoriesSceneOrderBody);
router.put('/stories/:storyId/scene-order', async (req, res) => {
  try {
    const { sceneIds, restoreTracks } = putStoriesSceneOrderBody.parse(req.body);
    const story = await db.query.stories.findFirst({ where: and(eq(stories.id, req.params.storyId), activeStory), with: { scenes: { where: activeScenesWith, columns: { id: true } } } });
    if (!story) { fail(res, 404, 'not_found', 'Story not found', { what: 'story' }); return; }
    const own = new Set(story.scenes.map((s) => s.id));
    if (new Set(sceneIds).size !== sceneIds.length || sceneIds.length !== own.size || !sceneIds.every((id) => own.has(id))) {
      fail(res, 400, 'invalid_request', 'sceneIds must be exactly the story\'s scenes, each once');
      return;
    }
    // One transaction with the linked audio, as a shot move (services/shot-moves.ts).
    const result = await reorderScenes(story.projectId, story.id, sceneIds, restoreTracks);
    if ('refused' in result) { failWith(res, result.refused.status, result.refused.body); return; }
    res.json({ data: result });
    void broadcastShotsChanged(story.projectId, sceneIds);
    if (result.linkedAudio.retracked.length > 0) void broadcastClipsMoved(story.projectId);
    if (result.linkedAudio.createdTracks.length > 0 || result.linkedAudio.removedTracks.length > 0) void broadcastTracksChanged(story.projectId);
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Scene order error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Clips
// ============================================

const postShotsClipsBody = z.object({
  name: z.string().optional(),
  duration: z.number().optional(),
});
declareBody('POST', '/shots/:shotId/clips', postShotsClipsBody);
router.post('/shots/:shotId/clips', async (req, res) => {
  try {
    const { shotId } = req.params;
    const { name, duration } = postShotsClipsBody.parse(req.body);

    // Get next sortOrder
    const existing = await db.query.clips.findMany({
      where: eq(clips.shotId, shotId),
    });
    const sortOrder = existing.length;

    const [clip] = await db.insert(clips).values({
      shotId,
      name,
      duration,
      sortOrder,
    }).returning();

    // Auto-assign orphan takes (clipId IS NULL) to this clip.
    // This is important for the split flow: if the shot has takes but no
    // clips, the first clip needs to adopt them before it can be split.
    const orphans = await db.select({ id: takes.id }).from(takes)
      .where(and(eq(takes.shotId, shotId), isNull(takes.clipId)));
    if (orphans.length > 0) {
      await db.update(takes)
        .set({ clipId: clip.id })
        .where(and(eq(takes.shotId, shotId), isNull(takes.clipId)));
    }

    res.status(201).json({ data: clip });
    void broadcastClipsChanged(shotId);
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Create clip error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const patchClipsBody = z.object({
  name: z.string().nullable().optional(),
  duration: z.number().nullable().optional(),
  clipStartOffset: z.number().min(0).optional(),
  sortOrder: z.number().optional(),
}).strict();
declareBody('PATCH', '/clips/:clipId', patchClipsBody);
router.patch('/clips/:clipId', async (req, res) => {
  try {
    const updates = patchClipsBody.parse(req.body);

    const [clip] = await db.update(clips)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(clips.id, req.params.clipId))
      .returning();

    if (!clip) {
      fail(res, 404, 'not_found', 'Clip not found', { what: 'clip' });
      return;
    }
    res.json({ data: clip });
    void broadcastClipsChanged(clip.shotId);
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Update clip error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.delete('/clips/:clipId', async (req, res) => {
  try {
    // Find the clip to get shotId
    const clip = await db.query.clips.findFirst({
      where: eq(clips.id, req.params.clipId),
    });
    if (!clip) {
      fail(res, 404, 'not_found', 'Clip not found', { what: 'clip' });
      return;
    }

    // Prevent deleting the last clip
    const siblings = await db.query.clips.findMany({
      where: eq(clips.shotId, clip.shotId),
    });
    if (siblings.length <= 1) {
      fail(res, 400, 'last_clip', 'Cannot delete the last clip in a shot');
      return;
    }

    await db.delete(clips).where(eq(clips.id, req.params.clipId));
    res.json({ data: { success: true } });
    void broadcastClipsChanged(clip.shotId);
  } catch (err) {
    console.error('Delete clip error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// POST /clips/:clipId/split — split a clip at a given time (relative to clip start)
// The original clip becomes the left half and a new clip is inserted after it
// with the remaining duration and a shifted clipStartOffset (slip edit). All
// takes are cloned to the new clip so both halves reference the same source
// video from different in-points.
const postClipsSplitBody = z.object({
  splitTime: z.number().positive(),
});
declareBody('POST', '/clips/:clipId/split', postClipsSplitBody);
router.post('/clips/:clipId/split', async (req, res) => {
  try {
    const { splitTime } = postClipsSplitBody.parse(req.body);

    const MIN_CLIP_DURATION = 0.2;

    const original = await db.query.clips.findFirst({
      where: eq(clips.id, req.params.clipId),
    });
    if (!original) {
      fail(res, 404, 'not_found', 'Clip not found', { what: 'clip' });
      return;
    }

    const origDuration = original.duration ?? 0;
    if (origDuration <= 0) {
      fail(res, 400, 'invalid_request', 'Clip has no duration');
      return;
    }
    if (splitTime < MIN_CLIP_DURATION || splitTime > origDuration - MIN_CLIP_DURATION) {
      fail(res, 400, 'invalid_request', `splitTime must be between ${MIN_CLIP_DURATION} and ${origDuration - MIN_CLIP_DURATION} seconds`);
      return;
    }

    const leftDuration = Math.round(splitTime * 1000) / 1000;
    const rightDuration = Math.round((origDuration - splitTime) * 1000) / 1000;
    const rightClipStartOffset = Math.round(((original.clipStartOffset ?? 0) + splitTime) * 1000) / 1000;

    // Fetch takes to clone: both clip-level (clipId = original) and
    // shot-level orphans (clipId IS NULL, same shotId). This ensures
    // splitting works even when the user has takes on the shot but
    // no clips yet (the shot was just split for the first time).
    // Uses two separate queries because drizzle's query API handles
    // or() unreliably with isNull inside.
    const clipTakes = await db.select().from(takes)
      .where(eq(takes.clipId, original.id));
    const orphanTakes = await db.select().from(takes)
      .where(and(eq(takes.shotId, original.shotId), isNull(takes.clipId)));
    const origTakes = [...clipTakes, ...orphanTakes];

    await db.transaction(async (tx) => {
      // 1. Shift sortOrder of clips after this one to make room
      await tx.update(clips)
        .set({ sortOrder: sql`${clips.sortOrder} + 1` })
        .where(and(
          eq(clips.shotId, original.shotId),
          gt(clips.sortOrder, original.sortOrder),
        ));

      // 2. Shorten the original clip to the left duration
      await tx.update(clips)
        .set({ duration: leftDuration, updatedAt: new Date() })
        .where(eq(clips.id, original.id));

      // 3. Insert the new right-half clip
      const [rightClip] = await tx.insert(clips).values({
        shotId: original.shotId,
        name: original.name ? `${original.name} (2)` : null,
        duration: rightDuration,
        clipStartOffset: rightClipStartOffset,
        sortOrder: original.sortOrder + 1,
      }).returning();

      // 4. Clone each take to the right clip (same asset, new clipId) so
      // both halves have something to render.
      if (origTakes.length > 0) {
        await tx.insert(takes).values(origTakes.map((t) => ({
          shotId: t.shotId,
          clipId: rightClip.id,
          assetId: t.assetId,
          version: t.version,
          isSelected: t.isSelected,
          notes: t.notes,
        })));
      }

      // 5. Assign orphan shot-level takes (clipId IS NULL) to the left clip
      // so they're no longer unassigned after the split.
      await tx.update(takes)
        .set({ clipId: original.id })
        .where(and(eq(takes.shotId, original.shotId), isNull(takes.clipId)));
    });

    // Return the entire shot's clips + takes so the client can refresh in one shot
    const updatedClips = await db.query.clips.findMany({
      where: eq(clips.shotId, original.shotId),
      orderBy: (c, { asc }) => [asc(c.sortOrder)],
      with: {
        takes: {
          with: { asset: true },
          orderBy: (t, { asc }) => [asc(t.version)],
        },
      },
    });

    res.json({ data: { shotId: original.shotId, clips: updatedClips } });
    void broadcastClipsChanged(original.shotId);
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Split clip error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Takes
// ============================================

// Get all takes for a shot (with asset data)
router.get('/shots/:shotId/takes', async (req, res) => {
  try {
    const shotTakes = await db.query.takes.findMany({
      where: eq(takes.shotId, req.params.shotId),
      with: { asset: true },
      orderBy: (t, { asc }) => [asc(t.version)],
    });
    res.json({ data: await flagMissing(shotTakes) });
  } catch (err) {
    console.error('Get takes error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Delete a take
router.delete('/takes/:takeId', async (req, res) => {
  try {
    const take = await db.query.takes.findFirst({
      where: eq(takes.id, req.params.takeId),
    });
    if (!take) {
      fail(res, 404, 'not_found', 'Take not found', { what: 'take' });
      return;
    }

    await db.delete(takes).where(eq(takes.id, req.params.takeId));

    // If the deleted take was selected, select the latest remaining take in the same scope
    if (take.isSelected) {
      const scope = take.clipId
        ? and(eq(takes.shotId, take.shotId), eq(takes.clipId, take.clipId))
        : eq(takes.shotId, take.shotId);
      const remaining = await db.query.takes.findMany({
        where: scope,
        orderBy: (t, { desc }) => [desc(t.version)],
      });
      if (remaining.length > 0) {
        await db.update(takes)
          .set({ isSelected: true })
          .where(eq(takes.id, remaining[0].id));
      }
    }

    res.json({ data: { success: true } });
    void broadcastClipsChanged(take.shotId);
  } catch (err) {
    console.error('Delete take error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Select a take (deselects others for the same shot)
declareBody('PATCH', '/takes/:takeId/select', NO_BODY);
router.patch('/takes/:takeId/select', async (req, res) => {
  try {
    // Find the take to get its shotId
    const take = await db.query.takes.findFirst({
      where: eq(takes.id, req.params.takeId),
    });
    if (!take) {
      fail(res, 404, 'not_found', 'Take not found', { what: 'take' });
      return;
    }

    // Deselect all takes for the same clip (or shot if no clip)
    if (take.clipId) {
      await db.update(takes)
        .set({ isSelected: false })
        .where(and(eq(takes.shotId, take.shotId), eq(takes.clipId, take.clipId)));
    } else {
      await db.update(takes)
        .set({ isSelected: false })
        .where(eq(takes.shotId, take.shotId));
    }

    // Select the target take
    const [updated] = await db.update(takes)
      .set({ isSelected: true })
      .where(eq(takes.id, req.params.takeId))
      .returning();

    // Also update the shot's thumbnailUrl to the selected take's asset
    const asset = await db.query.assets.findFirst({
      where: and(eq(assets.id, take.assetId), activeAsset),
    });
    if (asset) {
      // Ensure we have a proper image thumbnail, not a video URL
      let thumbUrl = asset.thumbnailUrl;
      if (!thumbUrl && asset.type === 'video') {
        // Try to generate thumbnail on demand
        const { generateVideoThumbnail } = await import('../services/thumbnails.js');
        // Only the user's own film is read: a stored path is not trusted.
        const sourcePath = (await StoredMediaGate.of(mediaCaller(req), asset.url)).file(asset.url);
        if (sourcePath) {
          thumbUrl = await generateVideoThumbnail(sourcePath, asset.id);
          if (thumbUrl) {
            await db.update(assets).set({ thumbnailUrl: thumbUrl }).where(eq(assets.id, asset.id));
          }
        }
      }
      await db.update(shots)
        .set({ thumbnailUrl: thumbUrl || (asset.type !== 'video' ? asset.url : undefined), updatedAt: new Date() })
        .where(eq(shots.id, take.shotId));
    }

    res.json({ data: updated });
    void broadcastClipsChanged(take.shotId);
  } catch (err) {
    console.error('Select take error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Create a take for a shot (from a URL or existing assetId)
declareBody('POST', '/shots/:shotId/takes', ['assetId', 'url', 'thumbnailUrl', 'filename', 'mimeType', 'width', 'height', 'clipId']);
router.post('/shots/:shotId/takes', async (req, res) => {
  try {
    const { shotId } = req.params;
    const { assetId, url, thumbnailUrl, filename, mimeType, width, height, clipId: requestedClipId } = req.body;
    // A take made from an address stores it as a new asset's url and thumbnail: the caller's files only.
    if (!assetId) {
      const caller = mediaCaller(req);
      await requireOwnReference(url, 'url', caller);
      await requireOwnReference(thumbnailUrl, 'thumbnailUrl', caller);
    }

    // Find the shot and traverse to get workspaceId
    const shot = await db.query.shots.findFirst({
      where: and(eq(shots.id, shotId), activeShot),
      with: {
        clips: {
          orderBy: (c, { asc }) => [asc(c.sortOrder)],
        },
        scene: {
          with: {
            story: {
              with: {
                project: true,
              },
            },
          },
        },
      },
    });
    if (!shot) {
      fail(res, 404, 'not_found', 'Shot not found', { what: 'shot' });
      return;
    }

    // Resolve clipId: use requested, or default to first clip
    const clipId = requestedClipId || shot.clips?.[0]?.id || null;

    const workspaceId = shot.scene.story.project.workspaceId;
    const projectId = shot.scene.story.project.id;

    // Get next version number scoped to clip
    const existingTakes = clipId
      ? await db.query.takes.findMany({ where: and(eq(takes.shotId, shotId), eq(takes.clipId, clipId)) })
      : await db.query.takes.findMany({ where: eq(takes.shotId, shotId) });
    const nextVersion = existingTakes.length + 1;

    let finalAssetId = assetId;
    // A take of an asset in the trash would bring it back into use unseen: refused.
    if (finalAssetId) {
      const existing = await db.query.assets.findFirst({ where: and(eq(assets.id, finalAssetId), activeAsset), columns: { id: true } });
      if (!existing) {
        fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' });
        return;
      }
    }

    // If no assetId, create an asset from URL
    if (!finalAssetId && url) {
      const isVideo = mimeType?.startsWith('video/') ||
        url.endsWith('.mp4') || url.endsWith('.webm') || url.endsWith('.mov');
      const [newAsset] = await db.insert(assets).values({
        workspaceId,
        projectId,
        type: isVideo ? 'video' : 'image',
        url,
        thumbnailUrl: thumbnailUrl || (isVideo ? undefined : url),
        filename: filename || `take-${nextVersion}${isVideo ? '.mp4' : '.png'}`,
        mimeType: mimeType || (isVideo ? (url.endsWith('.mov') ? 'video/quicktime' : url.endsWith('.webm') ? 'video/webm' : 'video/mp4') : 'image/png'),
        fileSize: 0,
        width: width ? Math.round(width) : undefined,
        height: height ? Math.round(height) : undefined,
        createdById: req.user!.userId,
      }).returning();
      finalAssetId = newAsset.id;
    }

    if (!finalAssetId) {
      fail(res, 400, 'invalid_request', 'Either assetId or url is required');
      return;
    }

    // Deselect existing takes within the same clip
    if (clipId) {
      await db.update(takes)
        .set({ isSelected: false })
        .where(and(eq(takes.shotId, shotId), eq(takes.clipId, clipId)));
    } else {
      await db.update(takes)
        .set({ isSelected: false })
        .where(eq(takes.shotId, shotId));
    }

    // Create the take (auto-selected)
    const [newTake] = await db.insert(takes).values({
      shotId,
      clipId,
      assetId: finalAssetId,
      version: nextVersion,
      isSelected: true,
    }).returning();

    // Update shot thumbnail to the new take's asset
    const asset = await db.query.assets.findFirst({
      where: and(eq(assets.id, finalAssetId), activeAsset),
    });
    if (asset) {
      let thumbUrl = asset.thumbnailUrl;
      if (!thumbUrl && asset.type === 'video') {
        const { generateVideoThumbnail } = await import('../services/thumbnails.js');
        // Only the user's own film is read: a stored path is not trusted.
        const sourcePath = (await StoredMediaGate.of(mediaCaller(req), asset.url)).file(asset.url);
        if (sourcePath) {
          thumbUrl = await generateVideoThumbnail(sourcePath, asset.id);
          if (thumbUrl) {
            await db.update(assets).set({ thumbnailUrl: thumbUrl }).where(eq(assets.id, asset.id));
          }
        }
      }
      const updateData: Record<string, unknown> = {
        thumbnailUrl: thumbUrl || (asset.type !== 'video' ? asset.url : undefined),
        updatedAt: new Date(),
      };
      if (asset.type === 'video') {
        updateData.videoUrl = asset.url;
      }
      await db.update(shots)
        .set(updateData)
        .where(eq(shots.id, shotId));
    }

    // Return the take with asset
    const takeWithAsset = await db.query.takes.findFirst({
      where: eq(takes.id, newTake.id),
      with: { asset: true },
    });

    res.status(201).json({ data: takeWithAsset });
    void broadcastClipsChanged(shotId);
  } catch (err) {
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Create take error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Workspaces
// ============================================

router.get('/workspaces', async (req, res) => {
  try {
    const memberships = await db.query.workspaceMembers.findMany({
      where: eq(workspaceMembers.userId, req.user!.userId),
      with: { workspace: true },
    });
    res.json({ data: memberships.map(m => ({ ...m.workspace, role: m.role })) });
  } catch (err) {
    console.error('Get workspaces error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
