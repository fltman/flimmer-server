/**
 * Authorization helpers: the one place that decides what each role may do. Resolves any
 * resource id to the project/workspace it belongs to and requires membership (edit rights for
 * writes, admin rights for workspace administration) before a route handler runs.
 *
 *   router.patch('/shots/:shotId', authorize(project('shot', 'shotId'), 'write'), handler)
 *   router.get('/workspaces/:workspaceId/assets', authorize(workspace(param('workspaceId')), 'read'), handler)
 *
 * Access levels:
 *   read   any member (viewers included)
 *   write  project owner/editor; workspace owner/admin/editor
 *   admin  project owner; workspace owner/admin (settings, API keys, members, credits)
 *
 * Responses: 404 if the resource doesn't exist AND if the caller has no role where it is (block
 * 403→404: `noAccess`, byte for byte the answer for an id that does not exist, so a 404 never
 * says whether something is there); 403 only for a member whose role doesn't allow the action.
 * Resolution happens per request with a single indexed query.
 *
 * The WebSocket bridges use the same `canWriteProject` and `watchProjectRole`.
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

import { fail, failWith, type Answering } from '../lib/http-errors.js';
export type ProjectRole = 'owner' | 'editor' | 'viewer';
export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'viewer';
export type Access = 'read' | 'write' | 'admin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids we will look up at all (queries are parameterised; this just rejects junk early). */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Resource kinds that live inside a project, with the SQL that yields their project id.
 *
 * A story or a scene in the trash does not resolve (`story`, `scene`, and the scene links):
 * every route that names one answers 404, as if it were gone, so nothing can read or change it
 * while it is there. Only the restore routes use `anyStory`/`anyScene`. Shots, clips and takes
 * resolve whether deleted or not (a deleted shot must resolve to be restored); the handlers
 * scope those themselves (db/active.ts).
 *
 * A PROJECT in the trash (`projects.deleted_at`, services/project-trash.ts) resolves nothing:
 * not itself and not anything in it, whatever the kind (`databaseLookups.projectIdOf` checks
 * the project of every answer), and nobody has a role in it (`projectRole`). So every route
 * answers 404 for it, and a live connection is dropped at its next role check. The routes
 * that put a project in the trash and take it out read the tables themselves.
 */
const projectQueries = {
  project: (id: string) => sql`select id as project_id from projects where id = ${id}`,
  story: (id: string) => sql`select project_id from stories where id = ${id} and deleted_at is null`,
  scene: (id: string) => sql`select st.project_id from scenes sc join stories st on st.id = sc.story_id where sc.id = ${id} and sc.deleted_at is null and st.deleted_at is null`,
  // stories-scope: restore (the story in the trash must resolve to be restored)
  anyStory: (id: string) => sql`select project_id from stories where id = ${id}`,
  // stories-scope: restore   scenes-scope: restore (the scene in the trash must resolve to be restored)
  anyScene: (id: string) => sql`select st.project_id from scenes sc join stories st on st.id = sc.story_id where sc.id = ${id}`,
  // stories-scope: include-deleted   scenes-scope: include-deleted (shot, clip and take: see above)
  shot: (id: string) => sql`select st.project_id from shots sh join scenes sc on sc.id = sh.scene_id join stories st on st.id = sc.story_id where sh.id = ${id}`,
  // stories-scope: include-deleted   scenes-scope: include-deleted
  clip: (id: string) => sql`select st.project_id from clips c join shots sh on sh.id = c.shot_id join scenes sc on sc.id = sh.scene_id join stories st on st.id = sc.story_id where c.id = ${id}`,
  // stories-scope: include-deleted   scenes-scope: include-deleted
  take: (id: string) => sql`select st.project_id from takes t join shots sh on sh.id = t.shot_id join scenes sc on sc.id = sh.scene_id join stories st on st.id = sc.story_id where t.id = ${id}`,
  character: (id: string) => sql`select project_id from characters where id = ${id}`,
  location: (id: string) => sql`select project_id from locations where id = ${id}`,
  prop: (id: string) => sql`select project_id from props where id = ${id}`,
  entityState: (id: string) => sql`
    select coalesce(c.project_id, l.project_id, p.project_id) as project_id from entity_states es
    left join characters c on es.entity_type = 'character' and c.id = es.entity_id
    left join locations l on es.entity_type = 'location' and l.id = es.entity_id
    left join props p on es.entity_type = 'prop' and p.id = es.entity_id
    where es.id = ${id}`,
  script: (id: string) => sql`select project_id from scripts where id = ${id}`,
  crew: (id: string) => sql`select project_id from crew_members where id = ${id}`,
  shootDay: (id: string) => sql`select project_id from shoot_days where id = ${id}`,
  callSheet: (id: string) => sql`select project_id from call_sheets where id = ${id}`,
  callSheetEntry: (id: string) => sql`select cs.project_id from call_sheet_entries e join call_sheets cs on cs.id = e.call_sheet_id where e.id = ${id}`,
  audioTrack: (id: string) => sql`select project_id from audio_tracks where id = ${id}`,
  timelineTrack: (id: string) => sql`select project_id from timeline_tracks where id = ${id}`,
  sceneCharacter: (id: string) => sql`select st.project_id from scene_characters x join scenes sc on sc.id = x.scene_id join stories st on st.id = sc.story_id where x.id = ${id} and sc.deleted_at is null and st.deleted_at is null`,
  sceneLocation: (id: string) => sql`select st.project_id from scene_locations x join scenes sc on sc.id = x.scene_id join stories st on st.id = sc.story_id where x.id = ${id} and sc.deleted_at is null and st.deleted_at is null`,
  sceneProp: (id: string) => sql`select st.project_id from scene_props x join scenes sc on sc.id = x.scene_id join stories st on st.id = sc.story_id where x.id = ${id} and sc.deleted_at is null and st.deleted_at is null`,
  scriptVersion: (id: string) => sql`select s.project_id from script_versions v join scripts s on s.id = v.script_id where v.id = ${id}`,
  scriptBranch: (id: string) => sql`select s.project_id from script_branches b join scripts s on s.id = b.script_id where b.id = ${id}`,
  scriptStash: (id: string) => sql`select s.project_id from script_stash x join scripts s on s.id::text = x.script_id::text where x.id::text = ${id}`,
  scriptComment: (id: string) => sql`select s.project_id from script_comments x join scripts s on s.id::text = x.script_id::text where x.id::text = ${id}`,
  breakdown: (id: string) => sql`select project_id from script_breakdowns where id = ${id}`,
  voiceover: (id: string) => sql`select project_id from voiceovers where id::text = ${id}`,
  palette: (id: string) => sql`select project_id from palettes where id::text = ${id}`,
  moodBoard: (id: string) => sql`select project_id from mood_boards where id = ${id}`,
  styleReference: (id: string) => sql`select project_id from style_references where id = ${id}`,
  continuityIssue: (id: string) => sql`select project_id from continuity_issues where id = ${id}`,
  changeEvent: (id: string) => sql`select project_id from change_events where id = ${id}`,
  scoutReport: (id: string) => sql`select project_id from scout_reports where id = ${id}`,
  radioPlay: (id: string) => sql`select project_id from radio_plays where id = ${id}`,
  animatic: (id: string) => sql`select project_id from animatics where id = ${id}`,
  copilotMessage: (id: string) => sql`select project_id from copilot_messages where id = ${id}`,
} as const;
export type ProjectKind = keyof typeof projectQueries;

/** Resource kinds that live in a workspace (not necessarily a project). */
const workspaceQueries = {
  workspace: (id: string) => sql`select id as workspace_id from workspaces where id = ${id}`,
  project: (id: string) => sql`select workspace_id from projects where id = ${id}`,
  asset: (id: string) => sql`select workspace_id from assets where id = ${id}`,
  generation: (id: string) => sql`select workspace_id from generation_log where id = ${id}`,
  world3d: (id: string) => sql`select workspace_id from world3d_models where id = ${id}`,
  promptHistory: (id: string) => sql`select workspace_id from prompt_history where id = ${id}`,
  assetVersion: (id: string) => sql`select a.workspace_id from asset_versions v join assets a on a.id::text = v.asset_id::text where v.id::text = ${id}`,
} as const;
export type WorkspaceKind = keyof typeof workspaceQueries;

/**
 * Workspace kinds that are ROWS OF A PROJECT (or of no project): the project they belong to and
 * who made them. A workspace member who is not its owner or an admin may only reach such a row
 * when they are a member of its project, or, for a row of no project, made it themselves; any
 * other row is 404 (services/project-visibility.ts), so a read by id follows the same
 * rule as the workspace's lists. The kinds not listed (the workspace, a project, a 3D model) are
 * the workspace's own and are checked on the workspace alone.
 */
// assets-scope: access (whom an asset belongs to, trashed ones included)
const rowQueries: Partial<Record<WorkspaceKind, (id: string) => ReturnType<typeof sql>>> = {
  // A project named as a workspace target (DELETE /projects/:projectId/share-links, block
  // 403→404): its members and the workspace's owner and admins reach it; any other member of the
  // workspace gets the 404 of a project that does not exist, not a 403 that says it is there.
  project: (id) => sql`select id as project_id, created_by_id as maker_id from projects where id::text = ${id}`,
  asset: (id) => sql`select project_id, created_by_id as maker_id from assets where id::text = ${id}`,
  generation: (id) => sql`select project_id, user_id as maker_id from generation_log where id::text = ${id}`,
  promptHistory: (id) => sql`select project_id, user_id as maker_id from prompt_history where id::text = ${id}`,
  // assets-scope: access
  assetVersion: (id) => sql`select a.project_id, a.created_by_id as maker_id from asset_versions v join assets a on a.id::text = v.asset_id::text where v.id::text = ${id}`,
};
export type RowOf = { projectId: string | null; makerId: string | null };

async function firstValue(query: ReturnType<typeof sql>, column: string): Promise<string | null> {
  let result: any;
  try {
    result = await db.execute(query);
  } catch {
    return null; // e.g. a non-uuid id against a uuid column
  }
  const rows = Array.isArray(result) ? result : result?.rows ?? [];
  const value = rows[0]?.[column];
  return value ? String(value) : null;
}

/** Where ids and roles come from. The database by default; tests swap in a fixture. */
export interface AccessLookups {
  projectIdOf(kind: ProjectKind, id: string): Promise<string | null>;
  workspaceIdOf(kind: WorkspaceKind, id: string): Promise<string | null>;
  projectRole(projectId: string, userId: string): Promise<ProjectRole | null>;
  workspaceRole(workspaceId: string, userId: string): Promise<WorkspaceRole | null>;
  commentTarget(commentId: string): Promise<{ targetType: string; targetId: string } | null>;
  /** The project and maker of a row of a project (`rowQueries`). A fixture without it checks the workspace alone. */
  rowOf?(kind: WorkspaceKind, id: string): Promise<RowOf | null>;
  /**
   * THE TARGET AND THE ROLE IN ONE QUERY: the project of a `kind` row (not one
   * in the trash) and `userId`'s role in it; `undefined` when there is no such row. So an id that
   * does not exist and one where the caller has no role cost the same, one round trip, and the
   * time says no more than the bytes. A fixture without it: `projectIdOf`, then `projectRole`.
   */
  projectAndRole?(kind: ProjectKind, id: string, userId: string): Promise<ScopeAndRole<ProjectRole> | undefined>;
  /** The same for a workspace target: the row's workspace and `userId`'s role in it. */
  workspaceAndRole?(kind: WorkspaceKind, id: string, userId: string): Promise<ScopeAndRole<WorkspaceRole> | undefined>;
}

/** A target's scope and the caller's role there (null: none). */
export interface ScopeAndRole<R> { scopeId: string; role: R | null }

async function firstRow(query: ReturnType<typeof sql>): Promise<Record<string, unknown> | undefined> {
  let result: any;
  try {
    result = await db.execute(query);
  } catch {
    return undefined; // e.g. a non-uuid id against a uuid column
  }
  return (Array.isArray(result) ? result : result?.rows ?? [])[0];
}

const databaseLookups: AccessLookups = {
  async projectIdOf(kind, id) {
    const projectId = await firstValue(projectQueries[kind](id), 'project_id');
    if (!projectId) return null;
    // Not a project in the trash, whatever was asked for.
    return firstValue(sql`select id as project_id from projects where id = ${projectId} and deleted_at is null`, 'project_id');
  },
  workspaceIdOf: (kind, id) => firstValue(workspaceQueries[kind](id), 'workspace_id'),
  async projectRole(projectId, userId) {
    const role = await firstValue(
      sql`select pm.role from project_members pm join projects p on p.id = pm.project_id
          where pm.project_id = ${projectId} and pm.user_id = ${userId} and p.deleted_at is null`, 'role');
    return (role as ProjectRole | null) ?? null;
  },
  async workspaceRole(workspaceId, userId) {
    const role = await firstValue(
      sql`select role from workspace_members where workspace_id = ${workspaceId} and user_id = ${userId}`, 'role');
    return (role as WorkspaceRole | null) ?? null;
  },
  async rowOf(kind, id) {
    const q = rowQueries[kind];
    if (!q) return null;
    let result: any;
    try { result = await db.execute(q(id)); } catch { return null; }
    const row = (Array.isArray(result) ? result : result?.rows ?? [])[0];
    if (!row) return null;
    return { projectId: row.project_id ? String(row.project_id) : null, makerId: row.maker_id ? String(row.maker_id) : null };
  },
  async projectAndRole(kind, id, userId) {
    const row = await firstRow(sql`with t as (${projectQueries[kind](id)})
      select p.id as project_id, pm.role from t
      join projects p on p.id::text = t.project_id::text and p.deleted_at is null
      left join project_members pm on pm.project_id = p.id and pm.user_id::text = ${userId}
      limit 1`);
    if (!row?.project_id) return undefined;
    return { scopeId: String(row.project_id), role: (row.role ? String(row.role) : null) as ProjectRole | null };
  },
  async workspaceAndRole(kind, id, userId) {
    const row = await firstRow(sql`with t as (${workspaceQueries[kind](id)})
      select w.id as workspace_id, wm.role from t
      join workspaces w on w.id::text = t.workspace_id::text
      left join workspace_members wm on wm.workspace_id = w.id and wm.user_id::text = ${userId}
      limit 1`);
    if (!row?.workspace_id) return undefined;
    return { scopeId: String(row.workspace_id), role: (row.role ? String(row.role) : null) as WorkspaceRole | null };
  },
  async commentTarget(commentId) {
    const row: any = await db.execute(sql`select target_type, target_id from comments where id::text = ${commentId}`).catch(() => null);
    const r = (Array.isArray(row) ? row : row?.rows ?? [])[0];
    return r ? { targetType: String(r.target_type), targetId: String(r.target_id) } : null;
  },
};

let lookups: AccessLookups = databaseLookups;

/** Test hook: replace the database lookups (pass `null` to restore them). */
export function setAccessLookups(replacement: AccessLookups | null) {
  lookups = replacement ?? databaseLookups;
}

export async function projectIdOf(kind: ProjectKind, id: string): Promise<string | null> {
  if (!SAFE_ID.test(id)) return null;
  return lookups.projectIdOf(kind, id);
}

export async function workspaceIdOf(kind: WorkspaceKind, id: string): Promise<string | null> {
  if (!SAFE_ID.test(id)) return null;
  return lookups.workspaceIdOf(kind, id);
}

/**
 * Whether `userId`, whose role in the row's workspace is `role`, may reach the `kind` row `id`
 * (`rowQueries`): the owner and admins always; anyone else when they are a member of its
 * project, or it has no project and they made it. A kind that is not a row of a project: true.
 */
export async function reachesRow(kind: WorkspaceKind, id: string, userId: string, role: WorkspaceRole | null): Promise<boolean> {
  if (!rowQueries[kind] || !lookups.rowOf) return true;
  if (role === 'owner' || role === 'admin') return true;
  if (!role || !SAFE_ID.test(id)) return false;
  const row = await lookups.rowOf(kind, id);
  if (!row) return true; // gone: the route answers for it as before
  return reachesRowOf(row, userId, role);
}

/**
 * The same rule for a row already read: its project and maker, in a workspace where
 * `userId` has `role`. The owner and admins always; nobody without a role; anyone else when
 * they are a member of its project (not one in the trash), or it has no project and they made
 * it. The owners of an uploaded file are judged by it (lib/upload-owners.ts).
 */
export async function reachesRowOf(row: RowOf, userId: string, role: WorkspaceRole | null): Promise<boolean> {
  if (role === 'owner' || role === 'admin') return true;
  if (!role) return false;
  if (!row.projectId) return row.makerId === userId;
  return (await projectRole(row.projectId, userId)) !== null;
}

/** A `kind` row's project and `userId`'s role in it, in one query where the lookups can (`projectAndRole`). */
export async function projectAndRole(kind: ProjectKind, id: string, userId: string): Promise<ScopeAndRole<ProjectRole> | undefined> {
  if (!SAFE_ID.test(id)) return undefined;
  if (lookups.projectAndRole) return lookups.projectAndRole(kind, id, userId);
  const projectId = await lookups.projectIdOf(kind, id);
  return projectId ? { scopeId: projectId, role: await projectRole(projectId, userId) } : undefined;
}

/** A `kind` row's workspace and `userId`'s role in it, in one query where the lookups can (`workspaceAndRole`). */
export async function workspaceAndRole(kind: WorkspaceKind, id: string, userId: string): Promise<ScopeAndRole<WorkspaceRole> | undefined> {
  if (!SAFE_ID.test(id)) return undefined;
  if (lookups.workspaceAndRole) return lookups.workspaceAndRole(kind, id, userId);
  const workspaceId = await lookups.workspaceIdOf(kind, id);
  return workspaceId ? { scopeId: workspaceId, role: await workspaceRole(workspaceId, userId) } : undefined;
}

export async function projectRole(projectId: string, userId: string): Promise<ProjectRole | null> {
  if (!UUID.test(projectId)) return null;
  return lookups.projectRole(projectId, userId);
}

export async function workspaceRole(workspaceId: string, userId: string): Promise<WorkspaceRole | null> {
  if (!UUID.test(workspaceId)) return null;
  return lookups.workspaceRole(workspaceId, userId);
}

export const canWriteProject = (r: ProjectRole | null | undefined) => r === 'owner' || r === 'editor';
export const canWriteWorkspace = (r: WorkspaceRole | null | undefined) => r === 'owner' || r === 'admin' || r === 'editor';
export const canAdminProject = (r: ProjectRole | null | undefined) => r === 'owner';
export const canAdminWorkspace = (r: WorkspaceRole | null | undefined) => r === 'owner' || r === 'admin';

/** Whether `role` may perform `access` in a project or workspace. */
export function allows(scope: 'project' | 'workspace', role: ProjectRole | WorkspaceRole | null | undefined, access: Access): boolean {
  if (!role) return false;
  if (access === 'read') return true;
  if (scope === 'project') {
    const r = role as ProjectRole;
    return access === 'write' ? canWriteProject(r) : canAdminProject(r);
  }
  const r = role as WorkspaceRole;
  return access === 'write' ? canWriteWorkspace(r) : canAdminWorkspace(r);
}

/**
 * The 403 body for a member whose role doesn't allow `access`: `read_only` for a role that only
 * reads, `owner_required` and `admin_required` for what takes the project's owner or a
 * workspace admin.
 */
export function refusal(scope: 'project' | 'workspace', role: string, access: Access): { error: string; code: 'read_only' | 'owner_required' | 'admin_required'; role: string } {
  if (access !== 'admin') return { error: `Read-only access: your ${scope} role (${role}) cannot make changes`, code: 'read_only', role };
  return scope === 'project'
    ? { error: `Only the project owner can do this (your role: ${role})`, code: 'owner_required', role }
    : { error: `Workspace admin or owner access required (your role: ${role})`, code: 'admin_required', role };
}

/**
 * THE ANSWER FOR NO ROLE. A signed-in caller with no role in the project (for a
 * project target) or the workspace (for a workspace target) a request names gets exactly what
 * an id that does not exist gets: 404 `not_found` "Not found", the same status, headers and
 * bytes, so the answer never says whether the project, workspace or row is there. `authorize`
 * writes its own 404 for an unknown id with this same function, and every route that checks a
 * membership itself answers with it too (test/no-access-answer.test.ts: no other way, and no
 * `not_a_member` anywhere). A member whose role is not enough keeps the 403 of `refusal`: they
 * already know it is there.
 */
export function noAccess(res: Answering): void {
  fail(res, 404, 'not_found', 'Not found');
}

/** Why a live connection lost its role at once: the project went to the trash, or the user was taken out of it. */
export type RoleLostWhy = 'trashed' | 'removed';

/** Live connections per project that want to know at once when it goes to the trash or a member is removed. */
const roleWatchers = new Map<string, Set<{ userId: string; tell: (why: RoleLostWhy) => void }>>();

function tellWatchers(projectId: string, why: RoleLostWhy, userId?: string): number {
  const watchers = [...(roleWatchers.get(projectId) ?? [])].filter((w) => userId === undefined || w.userId === userId);
  for (const w of watchers) {
    try { w.tell(why); } catch (err) { console.error(`project ${why} watcher failed:`, err); }
  }
  return watchers.length;
}

/**
 * The project went to the trash, now: every live connection into it (`watchProjectRole`) is
 * told at once, with no role and the reason `'trashed'`, instead of at its next role check up
 * to 15 seconds later. Called by the route that puts a project in the trash, after the row is
 * marked. Returns how many connections were told.
 */
export function projectWentToTrash(projectId: string): number {
  return tellWatchers(projectId, 'trashed');
}

/**
 * `userId` was taken out of the project, now: each of their live connections
 * into it (canvas, screenplay, Hocuspocus, y-websocket) is told at once, with no role and the
 * reason `'removed'`, instead of at its next role check up to 15 seconds later. Called by
 * DELETE /projects/:projectId/members/:memberId after the row is gone and before it answers, so
 * the frames are on their way when the owner's answer arrives. Returns how many were told.
 */
export function projectMemberRemoved(projectId: string, userId: string): number {
  return tellWatchers(projectId, 'removed', userId);
}

/**
 * Re-checks a live connection's project role every `intervalMs` (WebSocket bridges decide
 * read-only at connect time; this keeps that decision current when a member is removed or
 * their role changes). `onChange` gets the new role, or `null` when they are no longer a
 * member or the project is in the trash; `why` is `'trashed'` when `projectWentToTrash` said
 * so and `'removed'` when `projectMemberRemoved` did (at once, not at the next check). Returns a
 * function that stops the checks.
 */
export function watchProjectRole(
  projectId: string, userId: string, initial: ProjectRole | null,
  onChange: (role: ProjectRole | null, why?: RoleLostWhy) => void, intervalMs = 15_000,
): () => void {
  let current = initial;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const next = await projectRole(projectId, userId);
      if (next !== current) { current = next; onChange(next); }
    } catch {
      // Keep the last known role on a transient lookup failure.
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref?.();
  const watcher = {
    userId,
    tell(why: RoleLostWhy) {
      if (current === null) return;
      current = null;
      onChange(null, why);
    },
  };
  let watchers = roleWatchers.get(projectId);
  if (!watchers) roleWatchers.set(projectId, (watchers = new Set()));
  watchers.add(watcher);
  return () => {
    clearInterval(timer);
    const set = roleWatchers.get(projectId);
    set?.delete(watcher);
    if (set && set.size === 0) roleWatchers.delete(projectId);
  };
}

/** The close of a live connection whose project went to the trash (code and reason). */
export const TRASHED_CLOSE = { code: 4410, reason: 'The project is in the trash' } as const;
/** The close of a live connection whose user is no longer a member (taken out, or found at a role check). */
export const REMOVED_CLOSE = { code: 4403, reason: 'No longer a project member' } as const;

// MARK: - Request targets

/** Where an id source reads: a route param, a JSON body field, a query parameter, or the body or else the query. */
export type IdFrom = 'param' | 'body' | 'query' | 'bodyOrQuery';
type IdSource = ((req: Request) => unknown) & { from?: IdFrom; field?: string };
const described = (fn: (req: Request) => unknown, from: IdFrom, field: string): IdSource => Object.assign(fn, { from, field });
export const param = (name: string): IdSource => described((req) => req.params[name], 'param', name);
export const body = (name: string): IdSource => described((req) => (req.body ?? {})[name], 'body', name);
export const query = (name: string): IdSource => described((req) => req.query[name], 'query', name);
/** First non-empty of several sources (e.g. body or query). */
export const either = (...sources: IdSource[]): IdSource => {
  const fn = (req: Request) => {
    for (const s of sources) { const v = s(req); if (v !== undefined && v !== null && v !== '') return v; }
    return undefined;
  };
  const [a, b] = sources;
  return sources.length === 2 && a.from === 'body' && b.from === 'query' && a.field === b.field ? described(fn, 'bodyOrQuery', a.field!) : fn;
};

/**
 * What a target reads, for the sweep (test/no-existence-leak-db.test.ts), which fills in ids of
 * each kind and compares the answers. It describes and changes nothing. A target without it
 * fails that test, so a new route is swept as soon as it has a policy entry.
 */
export interface TargetAbout {
  /** The kind of row the id names (`projectQueries`, `workspaceQueries`), or a comment or an in-memory registry. */
  kind: ProjectKind | WorkspaceKind | 'comment' | 'comfyWorkflow' | 'psdLink';
  from: IdFrom;
  /** The param or field: a dotted path into the body, `[]` for each element of an array (`assignments[].sceneId`). */
  name: string;
  /** Body (or query) fields the source reads its id only beside (`{ sourceType: 'scene' }`). */
  when?: Record<string, string>;
}

export interface Target {
  scope: 'project' | 'workspace';
  /** Returns the scope id, `undefined` if the resource doesn't exist, or `null` if the id is missing. */
  resolve(req: Request): Promise<string | null | undefined>;
  optional?: boolean;
  /** Rows of a project this target names (asset, generation …): each must be reachable (`reachesRow`), else 404. */
  rows?(req: Request): { kind: WorkspaceKind; id: string }[];
  about?: TargetAbout;
  /**
   * The scope and the caller's role in ONE lookup: what `authorize` uses when it is there
   * (`null`: the id is missing, `undefined`: no such row). Every target `project` and `workspace` make has it.
   */
  resolveWithRole?(req: Request, userId: string): Promise<ScopeAndRole<ProjectRole | WorkspaceRole> | null | undefined>;
}

function aboutOf(kind: TargetAbout['kind'], source: IdSource, given?: TargetAbout): TargetAbout | undefined {
  if (given) return given;
  return source.from && source.field ? { kind, from: source.from, name: source.field } : undefined;
}

/**
 * A project-scoped target: `kind` id taken from a route param name or a custom source. A custom
 * source that is not `param`/`body`/`query`/`either` says what it reads in `opts.about`.
 */
export function project(kind: ProjectKind, source: string | IdSource, opts: { optional?: boolean; about?: TargetAbout } = {}): Target {
  const get = typeof source === 'string' ? param(source) : source;
  return {
    scope: 'project',
    optional: opts.optional,
    about: aboutOf(kind, get, opts.about),
    async resolveWithRole(req, userId) {
      const id = get(req);
      if (id === undefined || id === null || id === '') return null;
      return projectAndRole(kind, String(id), userId);
    },
    async resolve(req) {
      const id = get(req);
      if (id === undefined || id === null || id === '') return null;
      return (await projectIdOf(kind, String(id))) ?? undefined;
    },
  };
}

/** A workspace-scoped target. Default kind is the workspace id itself. */
export function workspace(source: IdSource, kind: WorkspaceKind = 'workspace', opts: { optional?: boolean; about?: TargetAbout } = {}): Target {
  return {
    scope: 'workspace',
    optional: opts.optional,
    about: aboutOf(kind, source, opts.about),
    async resolveWithRole(req, userId) {
      const id = source(req);
      if (id === undefined || id === null || id === '') return null;
      return workspaceAndRole(kind, String(id), userId);
    },
    rows: rowQueries[kind] ? (req) => {
      const id = source(req);
      return id === undefined || id === null || id === '' ? [] : [{ kind, id: String(id) }];
    } : undefined,
    async resolve(req) {
      const id = source(req);
      if (id === undefined || id === null || id === '') return null;
      return (await workspaceIdOf(kind, String(id))) ?? undefined;
    },
  };
}

/**
 * Requires the caller (already authenticated by requireAuth) to be a member of every given
 * target's project/workspace, with edit rights for `write` and admin rights for `admin`.
 */
export function authorize(targets: Target | Target[], access: Access): RequestHandler {
  const list = Array.isArray(targets) ? targets : [targets];
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = req.user?.userId;
      if (!userId) { fail(res, 401, 'unauthenticated', 'Authentication required'); return; }
      const projectsSeen = new Set<string>();
      const workspacesSeen = new Set<string>();
      for (const target of list) {
        // One lookup for the target and the role where it can: an id that does not exist
        // and one where the caller has no role then cost the same.
        let known: ScopeAndRole<ProjectRole | WorkspaceRole> | undefined;
        let scopeId: string | null | undefined;
        if (target.resolveWithRole) {
          const found = await target.resolveWithRole(req, userId);
          scopeId = found === null ? null : found?.scopeId;
          known = found ?? undefined;
        } else {
          scopeId = await target.resolve(req);
        }
        if (scopeId === null) {
          if (target.optional) continue;
          fail(res, 400, 'invalid_request', `Missing ${target.scope} reference`);
          return;
        }
        // An id that does not exist, and (below) one where the caller has no role: one answer.
        if (scopeId === undefined) { noAccess(res); return; }
        if (scopeId === '__workspace__') {
          const role = await workspaceRole((req as any).__commentWorkspace, userId);
          if (!role) { noAccess(res); return; }
          // A comment on an asset of a project the caller does not see is not there for them.
          if (!(await reachesRow('asset', String((req as any).__commentAsset ?? ''), userId, role))) { noAccess(res); return; }
          if (!allows('workspace', role, access)) { failWith(res, 403, refusal('workspace', role, access)); return; }
          continue;
        }
        if (target.scope === 'project') {
          // The workspace's role does not count for a project target: an owner or admin of the
          // workspace with no role in the project gets the 404 too (they reach it through the
          // trash's and the share links' own routes).
          const role = (known ? known.role : await projectRole(scopeId, userId)) as ProjectRole | null;
          if (!role) { noAccess(res); return; }
          if (!allows('project', role, access)) { failWith(res, 403, refusal('project', role, access)); return; }
          projectsSeen.add(scopeId);
        } else {
          const role = (known ? known.role : await workspaceRole(scopeId, userId)) as WorkspaceRole | null;
          if (!role) { noAccess(res); return; }
          // A row of a project the caller is not a member of (or of no project, made by someone
          // else) is 404 for an editor or viewer of the workspace, as in the lists: never data,
          // and not a 403 that would say it is there.
          for (const row of target.rows?.(req) ?? []) {
            if (!(await reachesRow(row.kind, row.id, userId, role))) { noAccess(res); return; }
          }
          if (!allows('workspace', role, access)) { failWith(res, 403, refusal('workspace', role, access)); return; }
          workspacesSeen.add(scopeId);
        }
      }
      // Every id in one request must belong to the same project (and its workspace): being a
      // member of two projects must not let a request cross-link them.
      if (projectsSeen.size > 1) { fail(res, 403, 'forbidden', 'References span several projects'); return; }
      if (workspacesSeen.size > 1) { fail(res, 403, 'forbidden', 'References span several workspaces'); return; }
      if (projectsSeen.size === 1 && workspacesSeen.size === 1) {
        const projectWorkspace = await workspaceIdOf('project', [...projectsSeen][0]);
        if (projectWorkspace !== [...workspacesSeen][0]) {
          fail(res, 403, 'forbidden', 'References span several workspaces');
          return;
        }
      }
      next();
    } catch (err) {
      console.error('authorize error:', err);
      fail(res, 500, 'internal_error', 'Internal server error');
    }
  };
}

/** A comment target (asset → workspace, shot/scene → project) from a type/id pair. */
export function commentTarget(typeSource: IdSource, idSource: IdSource): Target[] {
  const pick = (want: string) => (req: Request) => (typeSource(req) === want ? idSource(req) : undefined);
  const about = (kind: 'asset' | 'shot' | 'scene'): TargetAbout => ({
    kind, from: idSource.from ?? 'body', name: idSource.field ?? 'targetId', when: { [typeSource.field ?? 'targetType']: kind },
  });
  return [
    workspace(pick('asset'), 'asset', { optional: true, about: about('asset') }),
    project('shot', pick('shot'), { optional: true, about: about('shot') }),
    project('scene', pick('scene'), { optional: true, about: about('scene') }),
  ];
}

/** Targets for an existing comment row (by id): resolves via its stored target. */
export function existingComment(source: string): Target {
  return {
    scope: 'project',
    about: { kind: 'comment', from: 'param', name: source },
    async resolve(req) {
      const id = String(req.params[source] ?? '');
      if (!SAFE_ID.test(id)) return undefined;
      const r = await lookups.commentTarget(id);
      if (!r) return undefined;
      if (r.targetType === 'shot') return (await projectIdOf('shot', r.targetId)) ?? undefined;
      if (r.targetType === 'scene') return (await projectIdOf('scene', r.targetId)) ?? undefined;
      // Asset comments: check workspace membership instead (handled by marking scope dynamically).
      const ws = await workspaceIdOf('asset', r.targetId);
      if (!ws) return undefined;
      (req as any).__commentWorkspace = ws;
      (req as any).__commentAsset = r.targetId;
      return '__workspace__';
    },
  };
}
