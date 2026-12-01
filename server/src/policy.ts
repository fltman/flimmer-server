/**
 * Central authorization policy for every authenticated `/api` route.
 *
 * Each entry names the resources a route touches (route params, and ids taken from the
 * body/query) and the access it needs. `policyMiddleware` runs after `requireAuth` and before
 * the routers; it requires project/workspace membership for every target, and:
 *   read   any member, viewers included
 *   write  owner/editor (project) or owner/admin/editor (workspace)
 *   admin  owner (project) or owner/admin (workspace): members, settings, API keys, credits
 * A caller with no role where a target is gets the 404 of an id that does not exist, byte for
 * byte (`noAccess`); refusals for a role that is not enough are 403 with a
 * message naming the caller's role (see access.ts).
 *
 * Every router route must appear here — `checkPolicyCoverage()` lists any that don't, and
 * unmatched requests are refused (default deny) so a new route can't ship unprotected.
 *
 * `auth` = any logged-in user (self-scoped, static data, or in-memory/global features with no
 * tenant to check — see notes).
 */
import fs from 'fs';
import type { Request, Response, NextFunction, RequestHandler, Express } from 'express';
import {
  authorize, project, workspace, param, body, query, either, commentTarget, existingComment,
  projectIdOf, workspaceIdOf, workspaceRole,
  type Target, type ProjectKind, type WorkspaceKind,
} from './services/access.js';

import { fail } from './lib/http-errors.js';
type Access = 'read' | 'write' | 'admin' | 'auth';
/** `multipart`: targets read form fields, so authorization runs after multer via `afterUpload`. */
type Entry = [method: string, path: string, targets: Target[], access: Access, opts?: { multipart?: boolean }];

// Shorthands
const P = (kind: ProjectKind, name: string) => project(kind, param(name));
const PB = (kind: ProjectKind, name: string) => project(kind, body(name), { optional: true });
const PQ = (kind: ProjectKind, name: string) => project(kind, query(name), { optional: true });
// (`memberOr404` and `PRun`, blocks K1e and fix2, made a non-member's answer 404 for the routes
// whose ids must not leak. Every target does that (`noAccess`), so they are
// plain `P` now; the tool-runs tests stay as regression tests.)
const W = (name: string, kind: WorkspaceKind = 'workspace') => workspace(param(name), kind);
const WB = (name: string) => workspace(body(name));
const WBopt = (name: string) => workspace(body(name), 'workspace', { optional: true });
const WQ = (name: string) => workspace(query(name));
const WBQ = (name: string) => workspace(either(body(name), query(name)));
/** Each id in a body array must belong to a project the caller can access. */
const PBeach = (kind: ProjectKind, name: string, opts: { optional?: boolean } = { optional: true }): Target => ({
  scope: 'project',
  optional: opts.optional,
  about: { kind, from: 'body', name: `${name}[]` },
  async resolve(req) {
    const ids = (req.body ?? {})[name];
    if (!Array.isArray(ids) || ids.length === 0) return null;
    // Resolve all; refuse if any is unknown or spans several projects.
    const projects = new Set<string>();
    for (const id of ids) {
      const p = await projectIdOf(kind, String(id));
      if (!p) return undefined;
      projects.add(p);
    }
    if (projects.size !== 1) return undefined;
    return [...projects][0];
  },
});
/**
 * The ids in a shot move's or scene reorder's `restoreTracks` (an undo): every clip (key of
 * `clipTracks`) and track (its values, and `removeTracks`) must be in one project.
 */
const PBrestoreTracks: Target = {
  scope: 'project',
  optional: true,
  about: { kind: 'timelineTrack', from: 'body', name: 'restoreTracks.removeTracks[]' },
  async resolve(req) {
    const r = (req.body ?? {}).restoreTracks;
    if (!r || typeof r !== 'object') return null;
    const refs: [ProjectKind, string][] = [];
    if (r.clipTracks && typeof r.clipTracks === 'object') {
      for (const [clip, track] of Object.entries(r.clipTracks)) refs.push(['audioTrack', clip], ['timelineTrack', String(track)]);
    }
    if (Array.isArray(r.removeTracks)) for (const t of r.removeTracks) refs.push(['timelineTrack', String(t)]);
    if (refs.length === 0) return null;
    const projects = new Set<string>();
    for (const [kind, id] of refs) {
      const p = await projectIdOf(kind, id);
      if (!p) {
        // A track the undo would remove may already be gone: that is not a foreign id.
        if (kind === 'timelineTrack' && Array.isArray(r.removeTracks) && r.removeTracks.includes(id)) continue;
        return undefined;
      }
      projects.add(p);
    }
    if (projects.size === 0) return null;
    return projects.size === 1 ? [...projects][0] : undefined;
  },
};
const WBeachAsset = (name: string): Target => ({
  scope: 'workspace',
  optional: true,
  about: { kind: 'asset', from: 'body', name: `${name}[]` },
  // Each asset must also be one the caller sees (its project, or of no project their own).
  rows(req) {
    const ids = (req.body ?? {})[name];
    return Array.isArray(ids) ? ids.map((id) => ({ kind: 'asset' as const, id: String(id) })) : [];
  },
  async resolve(req) {
    const ids = (req.body ?? {})[name];
    if (!Array.isArray(ids) || ids.length === 0) return null;
    const set = new Set<string>();
    for (const id of ids) {
      const w = await workspaceIdOf('asset', String(id));
      if (!w) return undefined;
      set.add(w);
    }
    return set.size === 1 ? [...set][0] : undefined;
  },
});

/**
 * A workspace target looked up from an in-memory registry by the `:id`/`:nodeId` param.
 * `unknownToOthers` (an optional target whose route answers for an unknown id itself): an entry
 * in a workspace where the caller has no role resolves as unknown (`null`), so the route gives
 * both the same answer (psd-link's "Not linked").
 */
const inMemoryWorkspace = (
  kind: 'comfyWorkflow' | 'psdLink', name: string,
  lookup: (id: string) => Promise<string | undefined>, opts: { optional?: boolean; unknownToOthers?: boolean } = {},
): Target => ({
  scope: 'workspace',
  optional: opts.optional,
  about: { kind, from: 'param', name },
  async resolve(req) {
    const id = String(req.params[name] ?? '');
    if (!id) return null;
    const ws = await lookup(id).catch(() => undefined);
    if (ws && opts.unknownToOthers) {
      const userId = (req as Request & { user?: { userId?: string } }).user?.userId;
      if (!userId || !(await workspaceRole(ws, userId))) return null;
    }
    if (ws) return ws;
    return opts.optional ? null : undefined;
  },
});

export const policy: Entry[] = [
  // ---- auth.ts (mounted before) is public/self; listed for coverage only
  ['GET', '/auth/me', [], 'auth'],
  ['PUT', '/auth/password', [], 'auth'],
  ['PUT', '/auth/profile', [], 'auth'],
  ['POST', '/auth/avatar', [], 'auth'],

  // ---- projects.ts
  ['GET', '/workspaces/:workspaceId/projects', [], 'auth'], // self-filtered (the caller's projects in that workspace; [] for another)
  ['POST', '/workspaces/:workspaceId/projects', [W('workspaceId')], 'write'],
  ['GET', '/workspaces', [], 'auth'],
  ['GET', '/projects/:projectId', [P('project', 'projectId')], 'read'],
  ['PATCH', '/projects/:projectId', [P('project', 'projectId')], 'write'],
  ['GET', '/projects/:projectId/members', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/members', [P('project', 'projectId')], 'admin'], // project owner only
  ['DELETE', '/projects/:projectId/members/:memberId', [P('project', 'projectId')], 'admin'], // route scopes memberId (fixed)
  ['POST', '/projects/:projectId/stories', [P('project', 'projectId')], 'write'],
  ['POST', '/stories/:storyId/scenes', [P('story', 'storyId')], 'write'],
  ['DELETE', '/stories/:storyId', [P('story', 'storyId')], 'write'], // to the trash, with its scenes and shots
  ['POST', '/stories/:storyId/restore', [P('anyStory', 'storyId')], 'write'],
  ['GET', '/projects/:projectId/trash', [P('project', 'projectId')], 'read'],
  // The project's own trash (services/project-trash.ts). Decided in the route, from the tables:
  // the project's owner, or an admin or the owner of its workspace (who need not be a member
  // of the project). The access layer does not resolve a project that is in the trash, and
  // the restore must reach one.
  ['GET', '/projects/:projectId/delete-preview', [], 'auth'],
  ['DELETE', '/projects/:projectId', [], 'auth'],
  ['POST', '/projects/:projectId/restore', [], 'auth'],
  ['GET', '/workspaces/:workspaceId/trash/projects', [W('workspaceId')], 'read'], // narrowed in the route
  ['GET', '/scenes/:sceneId', [P('scene', 'sceneId')], 'read'],
  ['DELETE', '/scenes/:sceneId', [P('scene', 'sceneId')], 'write'], // to the trash, with its shots
  ['POST', '/scenes/:sceneId/restore', [P('anyScene', 'sceneId')], 'write'],
  ['POST', '/scenes/:sceneId/shots', [P('scene', 'sceneId')], 'write'],
  ['PATCH', '/shots/:shotId', [P('shot', 'shotId'), PB('scene', 'sceneId'), PBrestoreTracks], 'write'], // sceneId: move to a scene of the same project
  ['DELETE', '/shots/:shotId', [P('shot', 'shotId')], 'write'], // soft delete
  ['POST', '/shots/:shotId/restore', [P('shot', 'shotId')], 'write'],
  ['PUT', '/stories/:storyId/scene-order', [P('story', 'storyId'), PBeach('scene', 'sceneIds'), PBrestoreTracks], 'write'],
  ['POST', '/shots/:shotId/clips', [P('shot', 'shotId')], 'write'],
  ['GET', '/shots/:shotId/takes', [P('shot', 'shotId')], 'read'],
  ['POST', '/shots/:shotId/takes', [P('shot', 'shotId'), PB('clip', 'clipId'), workspace(body('assetId'), 'asset', { optional: true })], 'write'],
  ['PATCH', '/clips/:clipId', [P('clip', 'clipId')], 'write'],
  ['DELETE', '/clips/:clipId', [P('clip', 'clipId')], 'write'],
  ['POST', '/clips/:clipId/split', [P('clip', 'clipId')], 'write'],
  ['DELETE', '/takes/:takeId', [P('take', 'takeId')], 'write'],
  ['PATCH', '/takes/:takeId/select', [P('take', 'takeId')], 'write'],

  // ---- assets.ts
  ['GET', '/workspaces/:workspaceId/assets', [W('workspaceId'), PQ('project', 'projectId')], 'read'],
  // ---- missing-media.ts: which assets' own files are not on disk (reads only).
  // The whole server's report is for server administrators (SERVER_ADMIN_EMAILS), checked in the route.
  ['GET', '/admin/media/missing', [], 'auth'],
  ['GET', '/projects/:projectId/media/missing', [P('project', 'projectId')], 'read'],
  ['GET', '/workspaces/:workspaceId/assets/search', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/assets/trash', [W('workspaceId')], 'read'],
  ['DELETE', '/assets/:assetId', [W('assetId', 'asset')], 'write'], // to the trash; 409 asset_in_use while used
  ['POST', '/assets/:assetId/restore', [W('assetId', 'asset')], 'write'], // out of the trash
  ['PATCH', '/assets/:assetId/project', [W('assetId', 'asset'), PB('project', 'projectId')], 'write'],
  ['GET', '/assets/lookup', [], 'auth'], // handler restricts to the caller's workspaces (see assets.ts)
  ['GET', '/assets/of-url', [], 'auth'], // the asset a URL is a version of; handler restricts to the caller's workspaces
  ['GET', '/assets/:assetId', [W('assetId', 'asset')], 'read'],
  ['GET', '/assets/:assetId/thumbnail', [W('assetId', 'asset')], 'read'],
  ['POST', '/assets/upload', [WBQ('workspaceId'), project('project', either(body('projectId'), query('projectId')), { optional: true })], 'write', { multipart: true }],

  // ---- library.ts
  ...(['character', 'location', 'prop'] as const).flatMap((k) => {
    const plural = k === 'character' ? 'characters' : k === 'location' ? 'locations' : 'props';
    return [
      ['GET', `/${plural}/:id/states`, [P(k, 'id')], 'read'],
      ['POST', `/${plural}/:id/states`, [P(k, 'id'), WBeachAsset('referenceAssetIds')], 'write'],
      ['GET', `/projects/:projectId/${plural}`, [P('project', 'projectId')], 'read'],
      ['POST', `/projects/:projectId/${plural}`, [P('project', 'projectId'), WBeachAsset('referenceAssetIds')], 'write'],
      ['PATCH', `/${plural}/:id`, [P(k, 'id'), WBeachAsset('referenceAssetIds')], 'write'],
      ['DELETE', `/${plural}/:id`, [P(k, 'id')], 'write'],
    ] as Entry[];
  }),
  ['PATCH', '/entity-states/:id', [P('entityState', 'id'), WBeachAsset('referenceAssetIds')], 'write'],
  ['DELETE', '/entity-states/:id', [P('entityState', 'id')], 'write'],

  // ---- generation/*
  ['GET', '/ai/models', [WQ('workspaceId')], 'read'],
  ['POST', '/ai/estimate', [], 'auth'],
  ['POST', '/ai/generate', [WB('workspaceId'), PB('project', 'projectId'), PB('scene', 'sceneId'), PB('styleReference', 'styleReferenceId')], 'write'],
  ['POST', '/ai/generate-video', [WB('workspaceId'), PB('project', 'projectId'), PB('scene', 'sceneId')], 'write'],
  ['POST', '/ai/generate-lipsync', [WB('workspaceId'), PB('project', 'projectId'), PB('shot', 'shotId'), PB('clip', 'clipId'), PB('audioTrack', 'audioTrackId')], 'write'],
  ['POST', '/ai/generate-talking-portrait', [WB('workspaceId'), PB('project', 'projectId'), PB('shot', 'shotId'), PB('audioTrack', 'audioTrackId')], 'write'],
  ['GET', '/workspaces/:workspaceId/generations', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/generations/export/json', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/generations/export/csv', [W('workspaceId')], 'read'],
  ['GET', '/generations/:id', [W('id', 'generation')], 'read'],
  ['GET', '/generations/:id/provenance', [W('id', 'generation')], 'read'],

  // ---- workflows.ts
  ['POST', '/workflows/execute', [WB('workspaceId'), PB('project', 'projectId'), PB('scene', 'sceneId')], 'write'],
  ['GET', '/workflows/types', [], 'auth'],

  // ---- analytics.ts (also checked in-route)
  ['GET', '/workspaces/:workspaceId/analytics/overview', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/analytics/models', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/analytics/users', [W('workspaceId')], 'write'], // what each PERSON spent and made: not for a reader
  ['GET', '/workspaces/:workspaceId/activity', [W('workspaceId')], 'read'],

  // ---- comments.ts
  ['POST', '/comments', [...commentTarget(body('targetType'), body('targetId')), WBopt('workspaceId')], 'read'], // commenting is allowed for viewers
  ['GET', '/comments', commentTarget(query('targetType'), query('targetId')), 'read'],
  ['PATCH', '/comments/:id', [existingComment('id')], 'read'], // author-only in route
  ['DELETE', '/comments/:id', [existingComment('id')], 'read'], // author-only in route
  ['POST', '/comments/:id/resolve', [existingComment('id')], 'read'],

  // ---- settings.ts: workspace administration is owner/admin (the routes check again)
  ['GET', '/workspaces/:workspaceId/settings', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/text-costs', [W('workspaceId')], 'read'], // copilot.ts: what a message is priced from, names and figures only
  ['PATCH', '/workspaces/:workspaceId/settings', [W('workspaceId')], 'admin'],
  ['PUT', '/workspaces/:workspaceId/api-keys', [W('workspaceId')], 'admin'],
  ['DELETE', '/workspaces/:workspaceId/api-keys/:provider', [W('workspaceId')], 'admin'],
  ['PUT', '/workspaces/:workspaceId/audio-consent', [W('workspaceId')], 'admin'], // sound to a cloud model: owner/admin says yes or withdraws
  ['GET', '/workspaces/:workspaceId/credits', [W('workspaceId')], 'read'],
  ['POST', '/workspaces/:workspaceId/credits/allocate', [W('workspaceId')], 'admin'],
  ['GET', '/workspaces/:workspaceId/costs/per-user', [W('workspaceId')], 'write'], // what each PERSON spent and made: not for a reader
  ['GET', '/workspaces/:workspaceId/models/discover', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/models/enabled', [W('workspaceId')], 'read'],
  ['PUT', '/workspaces/:workspaceId/models/enabled', [W('workspaceId')], 'admin'],
  ['PATCH', '/workspaces/:workspaceId/members/:memberId/role', [W('workspaceId')], 'admin'], // route scopes memberId (fixed)
  ['POST', '/workspaces/:workspaceId/members', [W('workspaceId')], 'admin'],

  // ---- invites.ts: invite links, made, listed and revoked by the owner and administrators only
  // (the route checks again that the role given is one the maker has: lib/invites.ts mayGrant).
  // Looking at and using a link is routes/invite-links.ts, mounted before the policy.
  ['POST', '/workspaces/:workspaceId/invites', [W('workspaceId')], 'admin'],
  ['GET', '/workspaces/:workspaceId/invites', [W('workspaceId')], 'admin'],
  ['DELETE', '/workspaces/:workspaceId/invites/:inviteId', [W('workspaceId')], 'admin'], // the route scopes inviteId to the workspace

  // ---- export.ts
  ['GET', '/projects/:projectId/export/preflight', [P('project', 'projectId')], 'read'],
  ['POST', '/export/fcpxml', [PB('project', 'projectId')], 'read'],
  ['POST', '/export/edl', [PB('project', 'projectId')], 'read'],
  ['POST', '/export/csv', [PB('project', 'projectId')], 'read'],
  ['POST', '/export/davinci', [PB('project', 'projectId')], 'read'],
  ['POST', '/export/fcpxml-package', [PB('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/render', [P('project', 'projectId'), PBeach('scene', 'sceneIds')], 'write'],

  // ---- export-presets.ts
  ['GET', '/workspaces/:workspaceId/export-presets', [W('workspaceId')], 'read'],
  ['POST', '/workspaces/:workspaceId/export-presets', [W('workspaceId')], 'write'],
  ['PUT', '/workspaces/:workspaceId/export-presets/:presetId', [W('workspaceId')], 'write'],
  ['DELETE', '/workspaces/:workspaceId/export-presets/:presetId', [W('workspaceId')], 'write'],
  ['POST', '/projects/:projectId/batch-export', [P('project', 'projectId'), PBeach('scene', 'sceneIds')], 'write'],

  // ---- comfyui.ts — a single server-wide bridge; workspace-scoped actions checked here.
  // Connecting and disconnecting it is for server administrators only (SERVER_ADMIN_EMAILS),
  // checked in the route: no workspace role gives it.
  ['POST', '/comfyui/connect', [], 'auth'],
  ['POST', '/comfyui/disconnect', [], 'auth'],
  ['GET', '/comfyui/status', [], 'auth'],
  ['POST', '/comfyui/send', [WB('workspaceId')], 'write'],
  ['POST', '/comfyui/queue', [WB('workspaceId')], 'write'],
  ['GET', '/comfyui/history/:promptId', [], 'auth'],
  ['GET', '/comfyui/workflows', [WQ('workspaceId')], 'read'],
  ['POST', '/comfyui/workflows', [WB('workspaceId')], 'write'],
  ['DELETE', '/comfyui/workflows/:id', [inMemoryWorkspace('comfyWorkflow', 'id', async (id) =>
    (await import('./services/comfyui/bridge.js')).comfyuiBridge.getWorkflow(id)?.workspaceId)], 'write'],
  ['POST', '/comfyui/import/:promptId', [WB('workspaceId'), PB('project', 'projectId')], 'write'],

  // ---- world3d.ts
  ['POST', '/world3d/upload', [WB('workspaceId')], 'write', { multipart: true }],
  ['GET', '/world3d/models', [WQ('workspaceId')], 'read'],
  ['GET', '/world3d/models/:modelId', [W('modelId', 'world3d')], 'read'],
  ['POST', '/world3d/models/:modelId/parse', [W('modelId', 'world3d')], 'write'],
  ['POST', '/world3d/generate', [WB('workspaceId'), PB('project', 'projectId')], 'write'],
  ['GET', '/world3d/status/:jobId', [], 'auth'], // handler: job owner or member of the job's workspace
  ['POST', '/world3d/capture', [WB('workspaceId')], 'write'],

  // ---- voiceover.ts
  ['GET', '/voiceover/voices', [WQ('workspaceId')], 'read'],
  ['POST', '/projects/:projectId/voiceover/generate', [P('project', 'projectId'), WB('workspaceId')], 'write'],
  ['GET', '/projects/:projectId/voiceover', [P('project', 'projectId')], 'read'],
  ['DELETE', '/projects/:projectId/voiceover/:voiceoverId', [P('project', 'projectId')], 'write'],

  // ---- versions.ts (canvas versions per scene)
  ['POST', '/scenes/:sceneId/versions', [P('scene', 'sceneId')], 'write'],
  ['GET', '/scenes/:sceneId/versions', [P('scene', 'sceneId')], 'read'],
  ['GET', '/scenes/:sceneId/versions/:versionId', [P('scene', 'sceneId')], 'read'],
  ['DELETE', '/scenes/:sceneId/versions/:versionId', [P('scene', 'sceneId')], 'write'],
  ['POST', '/scenes/:sceneId/versions/:versionId/restore', [P('scene', 'sceneId')], 'write'],

  // ---- script-chat.ts
  ['POST', '/projects/:projectId/script-chat/message', [P('project', 'projectId')], 'write'],
  ['POST', '/projects/:projectId/script-chat/message/stream', [P('project', 'projectId')], 'write'],
  ['POST', '/projects/:projectId/script-chat/proposals/:proposalId', [P('project', 'projectId')], 'write'], // own proposals only
  ['GET', '/projects/:projectId/script-chat/structure', [P('project', 'projectId')], 'read'],
  ['GET', '/projects/:projectId/script-chat/history', [P('project', 'projectId')], 'read'],
  ['DELETE', '/projects/:projectId/script-chat/history', [P('project', 'projectId')], 'read'], // own history
  ['GET', '/projects/:projectId/script-chat/attachments', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/script-chat/attachments', [P('project', 'projectId')], 'write'],
  ['DELETE', '/projects/:projectId/script-chat/attachments/:attachmentId', [P('project', 'projectId')], 'write'],

  // ---- upscale.ts
  ['POST', '/ai/upscale', [WB('workspaceId'), PB('project', 'projectId')], 'write'],
  ['GET', '/ai/upscale/:jobId/status', [], 'auth'], // handler: job owner or member of the job's workspace
  // ---- jobs.ts
  ['GET', '/projects/:projectId/jobs', [P('project', 'projectId')], 'read'], // only the caller's own jobs
  ['DELETE', '/jobs/:jobId', [], 'auth'], // handler: only the job's own starter may cancel it (a 404 for anyone else)
  // ---- project-package.ts (the .flimmerproject package)
  ['POST', '/projects/:projectId/package', [P('project', 'projectId')], 'write'], // owner and editor export, never a reader
  ['POST', '/projects/import-package', [WQ('workspaceId')], 'write'], // a new project in the workspace
  ['GET', '/project-packages/:jobId', [], 'auth'], // the caller's own jobs only (a 404 for anyone else's)
  ['GET', '/project-packages/:jobId/file', [], 'auth'],
  ['DELETE', '/project-packages/:jobId', [], 'auth'],

  // ---- storyboard-pdf.ts
  ['POST', '/projects/:projectId/storyboard/pdf', [P('project', 'projectId'), PBeach('scene', 'sceneIds')], 'read'],

  // ---- notifications.ts (per user)
  ['GET', '/workspaces/:workspaceId/notifications', [W('workspaceId')], 'read'],
  ['POST', '/notifications/:id/read', [], 'auth'],
  ['POST', '/notifications/read-all', [], 'auth'],
  ['DELETE', '/notifications/:id', [], 'auth'],

  // ---- palette.ts
  ['POST', '/palette/extract', [], 'auth'],
  ['POST', '/palette/suggest', [], 'auth'],
  ['POST', '/projects/:projectId/palette', [P('project', 'projectId'), PB('scene', 'sceneId')], 'write'],
  ['GET', '/projects/:projectId/palettes', [P('project', 'projectId')], 'read'],
  ['DELETE', '/projects/:projectId/palette/:paletteId', [P('project', 'projectId')], 'write'],

  // ---- search.ts
  ['GET', '/workspaces/:workspaceId/search', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/tags', [W('workspaceId')], 'read'],
  ['POST', '/assets/:assetId/tags', [W('assetId', 'asset')], 'write'],
  ['DELETE', '/assets/:assetId/tags/:tag', [W('assetId', 'asset')], 'write'],
  ['POST', '/assets/bulk-tag', [WBeachAsset('assetIds')], 'write'],

  // ---- presence.ts
  ['POST', '/presence/heartbeat', [WB('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/presence', [W('workspaceId')], 'read'],

  // ---- asset-versions.ts
  ['GET', '/assets/:assetId/versions', [W('assetId', 'asset')], 'read'],
  ['GET', '/assets/:assetId/versions/compare', [W('assetId', 'asset')], 'read'],
  ['POST', '/assets/:assetId/versions', [W('assetId', 'asset')], 'write'],
  ['POST', '/assets/:assetId/versions/:versionId/promote', [W('assetId', 'asset'), W('versionId', 'assetVersion')], 'write'],
  ['POST', '/assets/:assetId/versions/:versionId/archive', [W('assetId', 'asset'), W('versionId', 'assetVersion')], 'write'],
  ['DELETE', '/assets/:assetId/versions/:versionId', [W('assetId', 'asset')], 'write'],

  // ---- suggestions.ts
  // paid LLM; a non-member gets 404 (with `clientRunId`, lib/tool-runs.ts)
  ['POST', '/projects/:projectId/suggestions/analyze', [P('project', 'projectId')], 'write'],
  ['POST', '/projects/:projectId/suggestions/apply', [P('project', 'projectId'),
    project('scene', (req) => req.body?.suggestion?.sceneId, { optional: true, about: { kind: 'scene', from: 'body', name: 'suggestion.sceneId' } }),
    project('shot', body('afterShotId'), { optional: true })], 'write'],

  // ---- templates.ts
  ['GET', '/templates', [], 'auth'],
  ['GET', '/templates/:templateId', [], 'auth'],
  ['POST', '/templates/:templateId/apply', [WB('workspaceId')], 'write'],

  // ---- audio.ts
  ['POST', '/projects/:projectId/audio/upload', [P('project', 'projectId'), PB('scene', 'sceneId'), PB('audioTrack', 'sourceTrackId'), PB('timelineTrack', 'trackId')], 'write', { multipart: true }],
  ['GET', '/projects/:projectId/audio/:audioId/transcript', [P('project', 'projectId'), P('audioTrack', 'audioId')], 'read'],
  ['PUT', '/projects/:projectId/audio/:audioId/transcript', [P('project', 'projectId'), P('audioTrack', 'audioId')], 'write'],
  ['DELETE', '/projects/:projectId/audio/:audioId/transcript', [P('project', 'projectId'), P('audioTrack', 'audioId')], 'write'],
  ['GET', '/projects/:projectId/assets/:assetId/transcript', [P('project', 'projectId')], 'read'], // handler: a film of this project
  ['PUT', '/projects/:projectId/assets/:assetId/transcript', [P('project', 'projectId')], 'write'],
  ['DELETE', '/projects/:projectId/assets/:assetId/transcript', [P('project', 'projectId')], 'write'],
  ['GET', '/projects/:projectId/transcripts/search', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/audio/upload-wav', [P('project', 'projectId'), PQ('scene', 'sceneId'), PQ('audioTrack', 'sourceTrackId'), PQ('timelineTrack', 'trackId')], 'write'], // the body is the WAV, streamed
  ['GET', '/projects/:projectId/audio', [P('project', 'projectId')], 'read'],
  ['DELETE', '/projects/:projectId/audio/:audioId', [P('project', 'projectId'), P('audioTrack', 'audioId')], 'write'],
  // A clip an undo took away has no row: its kept file's record names the project (handler).
  ['POST', '/projects/:projectId/audio/:audioId/restore-kept', [P('project', 'projectId'), PB('scene', 'sceneId'), PB('audioTrack', 'sourceTrackId'), PB('timelineTrack', 'trackId')], 'write'],
  ['DELETE', '/projects/:projectId/audio/:audioId/kept', [P('project', 'projectId')], 'write'],
  ['POST', '/projects/:projectId/audio/:audioId/trim', [P('project', 'projectId'), P('audioTrack', 'audioId')], 'write'],
  // Takes linked to their original again (an undo of the original's delete): every take must be this project's.
  ['POST', '/projects/:projectId/audio/:audioId/relink-takes', [P('project', 'projectId'), P('audioTrack', 'audioId'), PBeach('audioTrack', 'takes', { optional: false })], 'write'],
  ['PATCH', '/projects/:projectId/audio/:audioId', [P('project', 'projectId'), P('audioTrack', 'audioId'), PB('shot', 'linkedShotId'), PB('timelineTrack', 'trackId')], 'write'],
  // A whole take group: every clip named in the body must be the project's (the handler, 404).
  ['PUT', '/projects/:projectId/take-groups/:groupId', [P('project', 'projectId')], 'write'],
  // Several take groups at once (one transaction): every clip named must be the project's (the handler, 404).
  ['PUT', '/projects/:projectId/take-groups', [P('project', 'projectId')], 'write'],

  // ---- timeline-tracks.ts (the rows audio clips sit in; moveClipsTo must be in the same project)
  ['GET', '/projects/:projectId/timeline-tracks', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/timeline-tracks', [P('project', 'projectId')], 'write'],
  ['PATCH', '/timeline-tracks/:trackId', [P('timelineTrack', 'trackId')], 'write'],
  ['DELETE', '/timeline-tracks/:trackId', [P('timelineTrack', 'trackId'), PQ('timelineTrack', 'moveClipsTo')], 'write'],

  // ---- references.ts
  ['GET', '/shots/:shotId/references', [P('shot', 'shotId')], 'read'],
  ['POST', '/shots/:shotId/references', [P('shot', 'shotId'), PB('scene', 'sceneId'), PB('project', 'projectId')], 'write'],
  ['PUT', '/shots/:shotId/references/:refId', [P('shot', 'shotId')], 'write'],
  ['DELETE', '/shots/:shotId/references/:refId', [P('shot', 'shotId')], 'write'],
  ['POST', '/shots/:shotId/references/reorder', [P('shot', 'shotId')], 'write'],
  ['GET', '/scenes/:sceneId/references', [P('scene', 'sceneId')], 'read'],

  // ---- prompt-history.ts
  ['GET', '/workspaces/:workspaceId/prompt-history', [W('workspaceId')], 'read'],
  ['GET', '/workspaces/:workspaceId/prompt-templates', [W('workspaceId')], 'read'],
  ['DELETE', '/workspaces/:workspaceId/prompt-history/unfavorited', [W('workspaceId')], 'write'],
  ['POST', '/prompt-history', [WB('workspaceId'), PB('project', 'projectId')], 'write'],
  ['POST', '/prompt-history/:id/favorite', [W('id', 'promptHistory')], 'write'],
  ['POST', '/prompt-history/:id/rate', [W('id', 'promptHistory')], 'write'],
  ['POST', '/prompt-history/:id/reuse', [W('id', 'promptHistory')], 'write'],
  ['DELETE', '/prompt-history/:id', [W('id', 'promptHistory')], 'write'],

  // ---- copilot.ts
  ['POST', '/projects/:projectId/copilot/chat', [P('project', 'projectId')], 'write'],
  ['GET', '/projects/:projectId/copilot/history', [P('project', 'projectId')], 'read'],
  ['DELETE', '/projects/:projectId/copilot/history', [P('project', 'projectId')], 'read'], // own history
  ['PATCH', '/projects/:projectId/copilot/messages/:messageId', [P('project', 'projectId'), P('copilotMessage', 'messageId')], 'write'],

  // ---- canvas.ts
  ['GET', '/projects/:projectId/canvas', [P('project', 'projectId')], 'read'],
  ['PUT', '/projects/:projectId/canvas', [P('project', 'projectId')], 'write'],
  ['PATCH', '/projects/:projectId/canvas', [P('project', 'projectId')], 'write'],
  ['GET', '/scenes/:sceneId/canvas', [P('scene', 'sceneId')], 'read'],

  // ---- psd-link.ts (in-memory)
  ['POST', '/psd-link/send', [WB('workspaceId')], 'write'],
  ['GET', '/psd-link/status', [], 'auth'],
  ['DELETE', '/psd-link/:nodeId', [inMemoryWorkspace('psdLink', 'nodeId', async (id) =>
    (await import('./services/psd-watcher.js')).getLinkedFiles().find((f) => f.nodeId === id)?.workspaceId,
    { optional: true, unknownToOthers: true })], 'write'], // an unknown node and another workspace's: the route's one 404, Not linked

  // ---- mood-board.ts
  ['GET', '/projects/:projectId/mood-boards', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/mood-boards', [P('project', 'projectId'), WBeachAsset('imageAssetIds')], 'write'],
  ['POST', '/projects/:projectId/mood-boards/generate-from-script', [P('project', 'projectId')], 'write'],
  ['PATCH', '/mood-boards/:id', [P('moodBoard', 'id'), WBeachAsset('imageAssetIds')], 'write'],
  ['DELETE', '/mood-boards/:id', [P('moodBoard', 'id')], 'write'],
  ['POST', '/mood-boards/:id/analyze', [P('moodBoard', 'id')], 'write'],
  ['POST', '/mood-boards/:id/create-style-ref', [P('moodBoard', 'id')], 'write'],

  // ---- style-reference.ts
  ['GET', '/projects/:projectId/style-references', [P('project', 'projectId')], 'read'],
  ['PATCH', '/style-references/:id', [P('styleReference', 'id')], 'write'],
  ['DELETE', '/style-references/:id', [P('styleReference', 'id')], 'write'],

  // ---- chain-of-title.ts
  ['GET', '/projects/:projectId/chain-of-title', [P('project', 'projectId')], 'read'],
  ['GET', '/projects/:projectId/chain-of-title/export/json', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/chain-of-title/scan', [P('project', 'projectId')], 'write'],

  // ---- script-breakdown.ts
  ['GET', '/projects/:projectId/scripts', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/scripts', [P('project', 'projectId')], 'write'],
  ['PATCH', '/scripts/:scriptId', [P('script', 'scriptId'), PB('story', 'storyId')], 'write'],
  ['DELETE', '/scripts/:scriptId', [P('script', 'scriptId')], 'write'],
  ['POST', '/scripts/:scriptId/import', [P('script', 'scriptId')], 'write'],
  ['POST', '/scripts/:scriptId/import/preview', [P('script', 'scriptId')], 'write'],
  ['POST', '/scripts/:scriptId/breakdown', [P('script', 'scriptId')], 'write'],
  ['GET', '/breakdowns/:breakdownId', [P('breakdown', 'breakdownId')], 'read'],
  ['PATCH', '/breakdowns/:breakdownId', [P('breakdown', 'breakdownId')], 'write'],
  ['POST', '/breakdowns/:breakdownId/apply', [P('breakdown', 'breakdownId'), PB('story', 'storyId')], 'write'],

  // ---- continuity.ts
  ...(['character', 'location', 'prop'] as const).flatMap((k) => {
    const plural = k === 'character' ? 'characters' : k === 'location' ? 'locations' : 'props';
    const linkKind = (k === 'character' ? 'sceneCharacter' : k === 'location' ? 'sceneLocation' : 'sceneProp') as ProjectKind;
    const linkPath = k === 'character' ? 'scene-characters' : k === 'location' ? 'scene-locations' : 'scene-props';
    return [
      ['GET', `/scenes/:sceneId/${plural}`, [P('scene', 'sceneId')], 'read'],
      ['POST', `/scenes/:sceneId/${plural}`, [P('scene', 'sceneId'), PB(k, `${k}Id`), PB('entityState', 'entityStateId')], 'write'],
      ['PATCH', `/${linkPath}/:id`, [P(linkKind, 'id'), PB('entityState', 'entityStateId')], 'write'],
      ['DELETE', `/${linkPath}/:id`, [P(linkKind, 'id')], 'write'],
    ] as Entry[];
  }),
  ['GET', '/projects/:projectId/continuity', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/continuity/check', [P('project', 'projectId')], 'write'],
  ['PATCH', '/continuity-issues/:id', [P('continuityIssue', 'id')], 'write'],
  ['GET', '/characters/:id/appearances', [P('character', 'id')], 'read'],
  ['GET', '/projects/:projectId/scene-entity-counts', [P('project', 'projectId')], 'read'],

  // ---- crew.ts
  ['GET', '/projects/:projectId/crew', [P('project', 'projectId')], 'read'],
  ['GET', '/projects/:projectId/crew/by-department', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/crew', [P('project', 'projectId')], 'write'],
  ['PATCH', '/crew/:id', [P('crew', 'id')], 'write'],
  ['DELETE', '/crew/:id', [P('crew', 'id')], 'write'],

  // ---- schedule.ts
  ['GET', '/projects/:projectId/shoot-days', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/shoot-days', [P('project', 'projectId'), PB('location', 'locationId')], 'write'],
  ['PATCH', '/shoot-days/:id', [P('shootDay', 'id'), PB('location', 'locationId')], 'write'],
  ['DELETE', '/shoot-days/:id', [P('shootDay', 'id')], 'write'],
  ['POST', '/shoot-days/:id/scenes', [P('shootDay', 'id'), PBeach('scene', 'sceneIds')], 'write'],
  ['DELETE', '/shoot-days/:id/scenes/:sceneId', [P('shootDay', 'id')], 'write'],
  ['POST', '/shoot-days/:id/auto-schedule', [P('shootDay', 'id')], 'write'],
  ['GET', '/projects/:projectId/dood', [P('project', 'projectId')], 'read'],

  // ---- call-sheets.ts
  ['GET', '/shoot-days/:shootDayId/call-sheet', [P('shootDay', 'shootDayId')], 'read'],
  ['POST', '/shoot-days/:shootDayId/call-sheet', [P('shootDay', 'shootDayId')], 'write'],
  ['PATCH', '/call-sheets/:id', [P('callSheet', 'id')], 'write'],
  ['POST', '/call-sheets/:id/publish', [P('callSheet', 'id')], 'write'],
  ['GET', '/call-sheets/:id/entries', [P('callSheet', 'id')], 'read'],
  ['POST', '/call-sheets/:id/entries', [P('callSheet', 'id'), PB('crew', 'crewMemberId'), PB('character', 'characterId')], 'write'],
  ['PATCH', '/call-sheet-entries/:id', [P('callSheetEntry', 'id')], 'write'],

  // ---- changes.ts
  ['GET', '/projects/:projectId/changes', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/changes/propagate', [P('project', 'projectId'),
    project('scene', (req) => (req.body?.sourceType === 'scene' ? req.body?.sourceId : undefined),
      { optional: true, about: { kind: 'scene', from: 'body', name: 'sourceId', when: { sourceType: 'scene' } } }),
    project('script', (req) => (req.body?.sourceType === 'script' ? req.body?.sourceId : undefined),
      { optional: true, about: { kind: 'script', from: 'body', name: 'sourceId', when: { sourceType: 'script' } } })], 'write'],
  ['POST', '/changes/:id/apply', [P('changeEvent', 'id')], 'write'],
  ['POST', '/changes/:id/dismiss', [P('changeEvent', 'id')], 'write'],

  // ---- scouts.ts
  ['GET', '/locations/:locationId/scouts', [P('location', 'locationId')], 'read'],
  ['POST', '/locations/:locationId/scouts', [P('location', 'locationId'), PB('project', 'projectId'), WBeachAsset('photoAssetIds')], 'write'],
  ['PATCH', '/scout-reports/:id', [P('scoutReport', 'id')], 'write'],
  ['DELETE', '/scout-reports/:id', [P('scoutReport', 'id')], 'write'],
  ['POST', '/scout-reports/:id/approve', [P('scoutReport', 'id')], 'write'],
  ['POST', '/scout-reports/:id/reject', [P('scoutReport', 'id')], 'write'],

  // ---- radio-play.ts
  ['GET', '/projects/:projectId/radio-plays', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/radio-play', [P('project', 'projectId'), PBeach('scene', 'sceneIds')], 'write'],
  ['GET', '/radio-plays/:id', [P('radioPlay', 'id')], 'read'],
  ['PATCH', '/radio-plays/:id', [P('radioPlay', 'id')], 'write'],
  ['DELETE', '/radio-plays/:id', [P('radioPlay', 'id')], 'write'],
  ['POST', '/radio-plays/:id/generate', [P('radioPlay', 'id')], 'write'],
  // Avbryt: a member who may write, as for PATCH; a non-member gets 404, never 403.
  ['POST', '/radio-plays/:id/cancel', [P('radioPlay', 'id')], 'write'],

  // ---- animatic.ts
  ['GET', '/projects/:projectId/animatics', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/animatic', [P('project', 'projectId'), PBeach('scene', 'sceneIds'), PB('radioPlay', 'radioPlayId')], 'write'],
  ['GET', '/animatics/:id', [P('animatic', 'id')], 'read'],
  ['PATCH', '/animatics/:id', [P('animatic', 'id'), PB('radioPlay', 'radioPlayId')], 'write'], // radio play must be in the same project
  ['DELETE', '/animatics/:id', [P('animatic', 'id')], 'write'],
  ['POST', '/animatics/:id/generate', [P('animatic', 'id')], 'write'],

  // ---- screenplay/analysis.ts
  ...['analyze', 'analyze-space-lens', 'analyze-arcs', 'analyze-relationships', 'analyze-dialogue-voice',
    'what-if', 'compare-genre', 'analyze-themes', 'rewrite', 'rewrite-chat']
    // Paid LLM calls: editors and owners only. A non-member gets 404, with `clientRunId` too (lib/tool-runs.ts).
    .map((a) => ['POST', `/projects/:projectId/screenplay/${a}`, [P('project', 'projectId')], 'write'] as Entry),
  ['POST', '/projects/:projectId/screenplay/analyze-clock', [P('project', 'projectId'), PB('story', 'storyId'), PB('script', 'scriptId')], 'write'],
  // The saved runs (lib/tool-runs.ts): any member reads them; a non-member gets 404, never 403.
  ['GET', '/projects/:projectId/screenplay/tool-runs', [P('project', 'projectId')], 'read'],
  ['PATCH', '/projects/:projectId/screenplay/clock-assignments', [P('project', 'projectId'), PB('story', 'storyId'),
    // Every assigned scene (not just the first) must be in the route's project.
    {
      scope: 'project',
      optional: true,
      about: { kind: 'scene', from: 'body', name: 'assignments[].sceneId' },
      async resolve(req) {
        const ids = (req.body?.assignments ?? []).map((a: any) => a?.sceneId).filter(Boolean);
        if (!ids.length) return null;
        const projects = new Set<string>();
        for (const id of ids) {
          const p = await projectIdOf('scene', String(id));
          if (!p) return undefined;
          projects.add(p);
        }
        return projects.size === 1 ? [...projects][0] : undefined;
      },
    } as Target], 'write'],

  // ---- screenplay/crud.ts
  ['POST', '/projects/:projectId/screenplay/sync-scenes', [P('project', 'projectId'), PB('story', 'storyId')], 'write'],
  ['GET', '/projects/:projectId/screenplay/autocomplete', [P('project', 'projectId')], 'read'],

  // ---- screenplay/versioning.ts
  ['GET', '/scripts/:scriptId/branches', [P('script', 'scriptId')], 'read'],
  ['POST', '/scripts/:scriptId/branches', [P('script', 'scriptId')], 'write'],
  ['GET', '/scripts/:scriptId/branches/:branchId', [P('script', 'scriptId'), P('scriptBranch', 'branchId')], 'read'],
  ['PATCH', '/scripts/:scriptId/branches/:branchId', [P('script', 'scriptId'), P('scriptBranch', 'branchId')], 'write'],
  ['POST', '/scripts/:scriptId/branches/:branchId/merge', [P('script', 'scriptId'), P('scriptBranch', 'branchId')], 'write'],
  ['DELETE', '/scripts/:scriptId/branches/:branchId', [P('script', 'scriptId'), P('scriptBranch', 'branchId')], 'write'],
  ['GET', '/scripts/:scriptId/stash', [P('script', 'scriptId')], 'read'],
  ['POST', '/scripts/:scriptId/stash', [P('script', 'scriptId')], 'write'],
  ['DELETE', '/scripts/:scriptId/stash/:itemId', [P('script', 'scriptId'), P('scriptStash', 'itemId')], 'write'],
  ['GET', '/scripts/:scriptId/comments', [P('script', 'scriptId')], 'read'],
  ['POST', '/scripts/:scriptId/comments', [P('script', 'scriptId')], 'read'], // viewers may comment
  ['DELETE', '/scripts/:scriptId/comments/:commentId', [P('script', 'scriptId'), P('scriptComment', 'commentId')], 'write'],
  ['GET', '/scripts/:scriptId/versions', [P('script', 'scriptId')], 'read'],
  ['POST', '/scripts/:scriptId/versions', [P('script', 'scriptId')], 'write'],
  ['POST', '/scripts/:scriptId/versions/:versionId/restore', [P('script', 'scriptId'), P('scriptVersion', 'versionId')], 'read'],
  ['POST', '/scripts/:scriptId/revisions', [P('script', 'scriptId')], 'write'],
  ['GET', '/scripts/:scriptId/versions/:versionA/diff/:versionB', [P('script', 'scriptId'), P('scriptVersion', 'versionA'), P('scriptVersion', 'versionB')], 'read'],

  // ---- snapshots.ts
  ['POST', '/projects/:projectId/snapshots', [P('project', 'projectId')], 'write'],
  ['GET', '/projects/:projectId/snapshots', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/snapshots/:snapshotId/restore', [P('project', 'projectId')], 'write'],
  ['DELETE', '/projects/:projectId/snapshots/:snapshotId', [P('project', 'projectId')], 'write'],
  ['GET', '/projects/:projectId/snapshots/config', [P('project', 'projectId')], 'read'],
  ['PUT', '/projects/:projectId/snapshots/config', [P('project', 'projectId')], 'write'],

  // ---- chat.ts, time.ts
  ['POST', '/projects/:projectId/chat', [P('project', 'projectId')], 'read'], // viewers may chat
  ['GET', '/projects/:projectId/chat', [P('project', 'projectId')], 'read'],
  ['POST', '/projects/:projectId/time/heartbeat', [P('project', 'projectId')], 'read'],
  ['GET', '/projects/:projectId/time', [P('project', 'projectId')], 'read'],

  // ---- custom-models.ts
  ['GET', '/workspaces/:workspaceId/custom-models', [W('workspaceId')], 'read'],
  ['POST', '/workspaces/:workspaceId/custom-models', [W('workspaceId')], 'admin'],
  ['DELETE', '/workspaces/:workspaceId/custom-models/:id', [W('workspaceId')], 'admin'],

  // ---- share.ts authenticated routes (share.ts is mounted before the policy, so these
  // run policyMiddleware() inline). A client link exposes the project outside its members,
  // so creating one is owner/editor only.
  ['POST', '/share', [project('project', body('projectId'))], 'write'],
  // Listing hands out the links themselves: owner/editor only (the route narrows an editor to
  // their own). Revoking is decided in the route: the link's maker or the project's owner.
  ['GET', '/projects/:projectId/share-links', [P('project', 'projectId')], 'write'],
  ['DELETE', '/share/:token', [], 'auth'],
  // Every link of a project or of a workspace at once: the workspace's owner or an administrator.
  ['GET', '/workspaces/:workspaceId/share-links/summary', [W('workspaceId')], 'admin'],
  ['DELETE', '/projects/:projectId/share-links', [W('projectId', 'project')], 'admin'],
  ['DELETE', '/workspaces/:workspaceId/share-links', [W('workspaceId')], 'admin'],
  ['GET', '/projects/:projectId/feedback', [P('project', 'projectId')], 'read'],
];

// MARK: - Matching

interface Compiled { method: string; regex: RegExp; keys: string[]; entry: Entry }

function compile(path: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  const pattern = path.split('/').map((seg) => {
    if (seg.startsWith(':')) { keys.push(seg.slice(1)); return '([^/]+)'; }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  return { regex: new RegExp(`^${pattern}/?$`, 'i'), keys };
}

const compiled: Compiled[] = policy.map((entry) => ({ method: entry[0], ...compile(entry[1]), entry }));

export function findPolicy(method: string, path: string): { entry: Entry; params: Record<string, string> } | null {
  // Prefer the most specific match (fewest params) when several patterns match.
  let best: { entry: Entry; params: Record<string, string>; score: number } | null = null;
  for (const c of compiled) {
    if (c.method !== method) continue;
    const m = c.regex.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    c.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    const score = c.keys.length;
    if (!best || score < best.score) best = { entry: c.entry, params, score };
  }
  return best && { entry: best.entry, params: best.params };
}

/** Runs after requireAuth; refuses requests to routes without a policy (default deny). */
export function policyMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    if (method === 'OPTIONS') return next();
    const found = findPolicy(method, req.path);
    if (!found) {
      fail(res, 404, 'not_found', 'Not found');
      return;
    }
    const [, , targets, access, opts] = found.entry;
    if (access === 'auth' || targets.length === 0) return next();
    if (opts?.multipart && req.is('multipart/form-data')) {
      // Form fields aren't parsed yet; `afterUpload` (placed after multer) finishes the check.
      (req as any)[DEFERRED] = { targets, access };
      return next();
    }
    // Expose matched params to the resolvers (Express sets its own later during routing).
    const original = req.params;
    req.params = found.params as any;
    authorize(targets, access)(req, res, (err?: unknown) => {
      req.params = original;
      next(err as any);
    });
  };
}

const DEFERRED = Symbol('deferredAuthorization');

/**
 * Place right after multer on routes whose policy entry is `multipart`. Runs the deferred
 * authorization now that form fields are parsed, and deletes uploaded files when refused.
 */
export const afterUpload: RequestHandler = (req, res, next) => {
  const pending = (req as any)[DEFERRED] as { targets: Target[]; access: 'read' | 'write' | 'admin' } | undefined;
  if (!pending) return next(); // non-multipart request: already authorized by policyMiddleware
  delete (req as any)[DEFERRED];
  let allowed = false;
  res.once('finish', () => {
    if (allowed) return;
    const files = [
      ...(req.file ? [req.file] : []),
      ...(Array.isArray(req.files) ? req.files : Object.values(req.files ?? {}).flat()),
    ];
    for (const f of files) if (f?.path) fs.promises.unlink(f.path).catch(() => {});
  });
  authorize(pending.targets, pending.access)(req, res, (err?: unknown) => {
    allowed = !err;
    next(err as any);
  });
};

/** Routes registered on the app that have no policy entry (for tests/startup checks). */
export function checkPolicyCoverage(app: Express, routers: Array<{ stack: any[] }>): string[] {
  void app;
  const missing: string[] = [];
  const visit = (stack: any[]) => {
    for (const layer of stack) {
      // Nested routers mounted without a prefix (generation/, screenplay/).
      if (!layer.route && layer.handle?.stack) { visit(layer.handle.stack); continue; }
      const route = layer.route;
      if (!route) continue;
      for (const method of Object.keys(route.methods)) {
        const m = method.toUpperCase();
        const paths: string[] = Array.isArray(route.path) ? route.path : [route.path];
        for (const p of paths) {
          const c = compiled.find((c) => c.method === m && c.regex.source === compile(p).regex.source);
          if (!c) missing.push(`${m} ${p}`);
          else if (c.entry[4]?.multipart && !route.stack.some((l: any) => l.handle === afterUpload)) {
            missing.push(`${m} ${p} (multipart policy without afterUpload)`);
          }
        }
      }
    }
  };
  for (const router of routers) visit(router.stack);
  return missing;
}
