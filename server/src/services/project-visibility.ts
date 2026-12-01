import { sql, type SQL, type AnyColumn } from 'drizzle-orm';
import { workspaceRole } from './access.js';

/**
 * WHAT A WORKSPACE'S OWN READS SHOW :
 *
 *   - the workspace's owner and administrators see everything;
 *   - an editor or a viewer of the workspace sees the rows of the projects they are a member of
 *     (`project_members`), and of the rows that belong to NO project only those they made
 *     themselves (`created_by_id` of an asset, `user_id` of a generation or a prompt);
 *   - what is shared with the whole workspace on purpose is seen by every member: the
 *     workspace's settings and enabled models, its custom models, export presets, 3D models
 *     (they have no project and no maker), and activity that is about no project or row.
 *
 * A row outside this is left out of a list and a sum, and asked for by id it is 404, in the
 * route and in the policy (services/access.ts: `rowOf` for the workspace kinds that are rows
 * of a project), so a list and a read by id can never disagree.
 *
 * The condition is a subquery on `project_members`, so it is one SQL condition beside the others
 * (`and(...)` drops it when there is no limit).
 */
export type ProjectScope = { all: true } | { all: false; userId: string };

export const seesEveryProject = (role: string | null | undefined) => role === 'owner' || role === 'admin';

export async function projectScopeOf(workspaceId: string, userId: string): Promise<ProjectScope> {
  const role = await workspaceRole(workspaceId, userId);
  return seesEveryProject(role) ? { all: true } : { all: false, userId };
}

/** The member condition on project `id` (an SQL expression) for a caller who does not see everything. */
const memberOf = (project: SQL | AnyColumn, userId: string) =>
  sql`exists (select 1 from project_members pm where pm.project_id = ${project} and pm.user_id = ${userId})`;

/**
 * The row's project (`column`) is one the caller sees, or the row has no project and the caller
 * made it (`maker`: the row's creator column). `undefined`: no limit.
 */
export function inVisibleProject(column: AnyColumn | SQL, scope: ProjectScope, maker: AnyColumn | SQL): SQL | undefined {
  if (scope.all) return undefined;
  return sql`((${column} is null and ${maker} = ${scope.userId}) or (${column} is not null and ${memberOf(column, scope.userId)}))`;
}

/** Whether `userId`, whose role in the row's workspace is `role`, sees a row of `projectId` made by `makerId`. */
export async function seesRowAs(role: string | null | undefined, userId: string, projectId: string | null | undefined, makerId: string | null | undefined): Promise<boolean> {
  if (!role) return false;
  if (seesEveryProject(role)) return true;
  if (!projectId) return !!makerId && makerId === userId;
  const { db } = await import('../db/index.js');
  const r: any = await db.execute(sql`select 1 as ok from project_members where project_id = ${projectId} and user_id = ${userId} limit 1`);
  return (Array.isArray(r) ? r : r?.rows ?? []).length > 0;
}

/** Whether the caller sees a row of `projectId` (null: a row of no project) made by `makerId`. */
export async function seesProjectRow(workspaceId: string, userId: string, projectId: string | null | undefined, makerId: string | null | undefined): Promise<boolean> {
  return seesRowAs(await workspaceRole(workspaceId, userId), userId, projectId, makerId);
}

/** For a project `p` in an SQL condition: the caller does NOT see it. */
export function projectHiddenFrom(scope: ProjectScope): SQL | undefined {
  if (scope.all) return undefined;
  return sql`not ${memberOf(sql`p.id`, scope.userId)}`;
}

/**
 * For the activity log: an activity row about an asset of no project that someone else made
 * (a caller who does not see everything sees only their own rows of no project).
 */
export function activityAboutOthersUnprojectedAsset(scope: ProjectScope): SQL | undefined {
  if (scope.all) return undefined;
  // assets-scope: access (whom an activity concerns: an asset in the trash still belongs to its maker)
  return sql`not exists (select 1 from assets a where activity_log.target_type = 'asset' and a.id = activity_log.target_id and a.project_id is null and a.created_by_id <> ${scope.userId})`;
}
