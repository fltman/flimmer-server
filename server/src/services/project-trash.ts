/**
 * The trash for whole projects. A delete is soft, as for stories, scenes and shots
 * (services/structure-trash.ts): `projects.deleted_at` is set and NOTHING in the project is
 * changed. While it is set:
 *
 *   - the access layer does not resolve the project or anything in it (services/access.ts:
 *     `projectIdOf` and `projectRole`), so every route that names the project, a story, a
 *     shot, a script, an audio clip… answers 404 or refuses, and live connections are dropped
 *     at their next role check;
 *   - the project is in no project list, its assets are in no workspace asset list or search;
 *   - its share links are REVOKED, with the revocation that `DELETE /api/share/:token` does
 *     (the rows are removed, so each link answers exactly as an unknown link). They do NOT
 *     come back with a restore: a link that was out with a client must not start working
 *     again because somebody took the project out of the trash. New links are made after;
 *   - the workspace's statistics, generation list, prompt history, activity and each user's
 *     notifications leave out what belongs to it (`generationOfLiveProject`,
 *     `promptOfLiveProject`, services/notifications.ts), and show it again after a restore.
 *
 * `restoreProject` clears the mark, and everything but the share links is as it was. The
 * project itself is never removed for good, here or automatically: it stays in the trash
 * until whoever runs the server empties it, and `npm run purge:projects` only LISTS what is
 * there (final removal is not built).
 *
 * Who: the project's owner, and an admin or the owner of its workspace. Nobody else may put a
 * project in the trash, see it there, or restore it. The agent API of the app never does.
 */
import { and, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { assets, generationLog, projectMembers, projects, promptHistory, shareLinks, users, workspaceMembers } from '../db/schema.js';

export interface ProjectContents {
  stories: number;
  scenes: number;
  shots: number;
  /** Assets of the project that are not in the asset trash: hidden with the project. */
  assets: number;
  /**
   * Share links that have not run out. In the preview: the links that will be revoked, for
   * good, when the project goes to the trash. Afterwards 0: they are gone.
   */
  shareLinks: number;
  members: number;
}

async function count(query: ReturnType<typeof sql>): Promise<number> {
  const result: any = await db.execute(query);
  const rows = Array.isArray(result) ? result : result?.rows ?? [];
  return Number(rows[0]?.n ?? 0);
}

/** What goes with the project, counted now (what is already in a trash of its own is not counted). */
export async function projectContents(projectId: string): Promise<ProjectContents> {
  // stories-scope: explicit filter   scenes-scope: explicit filter   shots-scope: explicit filter   assets-scope: explicit filter
  const [storyCount, sceneCount, shotCount, assetCount, linkCount, memberCount] = await Promise.all([
    count(sql`select count(*)::int as n from stories where project_id = ${projectId} and deleted_at is null`),
    count(sql`select count(*)::int as n from scenes sc join stories st on st.id = sc.story_id where st.project_id = ${projectId} and st.deleted_at is null and sc.deleted_at is null`),
    count(sql`select count(*)::int as n from shots sh join scenes sc on sc.id = sh.scene_id join stories st on st.id = sc.story_id where st.project_id = ${projectId} and st.deleted_at is null and sc.deleted_at is null and sh.deleted_at is null`),
    count(sql`select count(*)::int as n from assets where project_id = ${projectId} and deleted_at is null`),
    count(sql`select count(*)::int as n from share_links where project_id = ${projectId} and (expires_at is null or expires_at > now())`),
    count(sql`select count(*)::int as n from project_members where project_id = ${projectId}`),
  ]);
  return { stories: storyCount, scenes: sceneCount, shots: shotCount, assets: assetCount, shareLinks: linkCount, members: memberCount };
}

export type ManageRefusal = 'not_found' | 'forbidden';

/**
 * Whether `userId` may put the project in the trash or restore it: the project's owner, or an
 * admin or the owner of its workspace. Read straight from the tables: the access layer does
 * not resolve a project that is in the trash, and this must.
 *
 * `'not_found'` (the route's 404 of a project that does not exist) for anybody who is neither a
 * member of the project nor the owner or an admin of its workspace: an editor or a viewer of the
 * workspace outside the project learns nothing about it either. `'forbidden'`
 * (403) only for the project's own editors and viewers, who know it is there.
 */
export async function projectManager(projectId: string, userId: string): Promise<{ project: typeof projects.$inferSelect } | ManageRefusal> {
  if (!/^[0-9a-f-]{36}$/i.test(projectId)) return 'not_found';
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!project) return 'not_found';
  const [member] = await db.select({ role: projectMembers.role }).from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)));
  const [inWorkspace] = await db.select({ role: workspaceMembers.role }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, project.workspaceId), eq(workspaceMembers.userId, userId)));
  // Somebody with no part in the project, and no say over its workspace, learns nothing about it.
  if (!member && inWorkspace?.role !== 'owner' && inWorkspace?.role !== 'admin') return 'not_found';
  const allowed = member?.role === 'owner' || inWorkspace?.role === 'owner' || inWorkspace?.role === 'admin';
  return allowed ? { project } : 'forbidden';
}

export interface TrashedProject {
  id: string;
  name: string;
  workspaceId: string;
  deletedAt: string;
  deletedById: string | null;
  deletedByName: string | null;
  contents: ProjectContents;
}

/** What `trashProject` answers: the project in the trash, and how many share links it revoked. */
export interface TrashedNow extends TrashedProject {
  /** Share links that worked until now and were revoked (they do not come back with a restore). */
  revokedShareLinks: number;
}

/**
 * How long a project stays in the trash, as a fact a client can show: nothing empties it
 * automatically, and only whoever runs the server can (today not even they: `purge:projects`
 * lists, and final removal is not built).
 */
export const PROJECT_TRASH_RETENTION = { automaticEmptying: false, emptiedBy: 'server_operator' } as const;

async function describe(project: typeof projects.$inferSelect): Promise<TrashedProject> {
  const [by] = project.deletedById ? await db.select({ name: users.name }).from(users).where(eq(users.id, project.deletedById)) : [];
  return {
    id: project.id, name: project.name, workspaceId: project.workspaceId,
    deletedAt: (project.deletedAt ?? new Date()).toISOString(),
    deletedById: project.deletedById ?? null, deletedByName: by?.name ?? null,
    contents: await projectContents(project.id),
  };
}

/**
 * Puts the project in the trash and revokes its share links, in one transaction. Null when it
 * is already there (or gone). `revokedShareLinks` counts the links that had not run out (the
 * number the preview gave); links that had run out are removed with them.
 */
export async function trashProject(projectId: string, userId: string): Promise<TrashedNow | null> {
  const done = await db.transaction(async (tx) => {
    const [row] = await tx.update(projects).set({ deletedAt: new Date(), deletedById: userId })
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).returning();
    if (!row) return null;
    const removed = await tx.delete(shareLinks).where(eq(shareLinks.projectId, projectId)).returning({ expiresAt: shareLinks.expiresAt });
    const now = Date.now();
    return { row, revoked: removed.filter((link) => !link.expiresAt || link.expiresAt.getTime() > now).length };
  });
  return done ? { ...(await describe(done.row)), revokedShareLinks: done.revoked } : null;
}

/** Takes the project out of the trash. Null when it is not in it. */
export async function restoreProject(projectId: string): Promise<{ id: string; name: string; contents: ProjectContents } | null> {
  const [row] = await db.update(projects).set({ deletedAt: null, deletedById: null })
    .where(and(eq(projects.id, projectId), isNotNull(projects.deletedAt))).returning();
  return row ? { id: row.id, name: row.name, contents: await projectContents(row.id) } : null;
}

/**
 * The workspace's trash: for an admin or the owner of the workspace every project in it; for
 * anybody else the ones they own. Newest first.
 */
export async function trashedProjects(workspaceId: string, userId: string): Promise<TrashedProject[]> {
  const [inWorkspace] = await db.select({ role: workspaceMembers.role }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
  const all = inWorkspace?.role === 'owner' || inWorkspace?.role === 'admin';
  const rows = await db.select().from(projects).where(and(eq(projects.workspaceId, workspaceId), isNotNull(projects.deletedAt)));
  let visible = rows;
  if (!all) {
    const owned = await db.select({ projectId: projectMembers.projectId }).from(projectMembers)
      .where(and(eq(projectMembers.userId, userId), eq(projectMembers.role, 'owner')));
    const mine = new Set(owned.map((o) => o.projectId));
    visible = rows.filter((row) => mine.has(row.id));
  }
  visible.sort((a, b) => (b.deletedAt?.getTime() ?? 0) - (a.deletedAt?.getTime() ?? 0));
  return Promise.all(visible.map(describe));
}

/** Every project in the trash on this server (for `npm run purge:projects`, which only lists). */
export async function allTrashedProjects(): Promise<TrashedProject[]> {
  const rows = await db.select().from(projects).where(isNotNull(projects.deletedAt));
  rows.sort((a, b) => (a.deletedAt?.getTime() ?? 0) - (b.deletedAt?.getTime() ?? 0));
  return Promise.all(rows.map(describe));
}

/** True when the project exists and is not in the trash. */
export async function projectIsLive(projectId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(projectId)) return false;
  const [row] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt)));
  return !!row;
}

/** `generation_log.project_id` is not a project in the trash (a generation of no project is fine). */
export const generationOfLiveProject = sql`(${generationLog.projectId} is null or not exists (select 1 from projects p where p.id = ${generationLog.projectId} and p.deleted_at is not null))`;

/** `prompt_history.project_id` is not a project in the trash. */
export const promptOfLiveProject = sql`(${promptHistory.projectId} is null or not exists (select 1 from projects p where p.id = ${promptHistory.projectId} and p.deleted_at is not null))`;

/**
 * An activity row (`activity_log`) is not about a project in the trash or something in one:
 * its target is the project, one of its assets, or a story, scene or shot of it.
 */
// What an activity row can be about, each resolved to the project `p` it belongs to. Rows that
// are themselves in a trash still belong to their project, so none of these is scoped.
// assets-scope: access (whom an activity concerns: an asset in the trash still belongs to its project)
const activityAsset = sql`(activity_log.target_type = 'asset' and exists (select 1 from assets a where a.id = activity_log.target_id and a.project_id = p.id))`;
// stories-scope: include-deleted
const activityStory = sql`(activity_log.target_type = 'story' and exists (select 1 from stories st where st.id = activity_log.target_id and st.project_id = p.id))`;
// stories-scope: include-deleted   scenes-scope: include-deleted
const activityScene = sql`(activity_log.target_type = 'scene' and exists (select 1 from scenes sc join stories st on st.id = sc.story_id where sc.id = activity_log.target_id and st.project_id = p.id))`;
// stories-scope: include-deleted   scenes-scope: include-deleted   shots-scope: include-deleted
const activityShot = sql`(activity_log.target_type = 'shot' and exists (select 1 from shots sh join scenes sc on sc.id = sh.scene_id join stories st on st.id = sc.story_id where sh.id = activity_log.target_id and st.project_id = p.id))`;
export const activityOfLiveProject = activityNotAboutProject(sql`p.deleted_at is not null`);

/**
 * An activity row is not about a project `p` (or something in one) for which `condition`, an SQL
 * condition on `p`, holds. With `p.deleted_at is not null` it is `activityOfLiveProject`; the
 * workspace's activity log uses it for the projects a caller is not a member of too
 * (services/project-visibility.ts).
 */
export function activityNotAboutProject(condition: SQL) {
  return sql`not exists (
  select 1 from projects p where ${condition} and (
    (activity_log.target_type = 'project' and activity_log.target_id = p.id)
    or ${activityAsset} or ${activityStory} or ${activityScene} or ${activityShot}
  ))`;
}

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Which of `items` are about a project in the trash. An item (a notification) names what it
 * is about in `metadata` (`projectId`, `generationId`, `targetType` + `targetId` of a comment)
 * or in its `link`; each is resolved to its project. An item that names nothing is about no
 * project and is never hidden. Returns the indexes to hide.
 */
export async function aboutTrashedProject(items: readonly { link?: string | null; metadata?: Record<string, unknown> | null }[]): Promise<Set<number>> {
  const text = (value: unknown) => (typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value) ? value.toLowerCase() : null);
  const candidates = items.map((item) => {
    const m = item.metadata ?? {};
    const targetType = typeof m.targetType === 'string' ? m.targetType : null;
    const targetId = text(m.targetId);
    return {
      projects: [text(m.projectId), ...(item.link?.match(UUID_IN_TEXT) ?? []).map((id) => id.toLowerCase())].filter((id): id is string => !!id),
      generation: text(m.generationId),
      target: targetType && targetId ? { type: targetType, id: targetId } : null,
    };
  });
  const ids = (list: (string | null | undefined)[]) => [...new Set(list.filter((id): id is string => !!id))];
  const rows = async (query: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> => {
    const result: any = await db.execute(query);
    return Array.isArray(result) ? result : result?.rows ?? [];
  };
  const inList = (list: string[]) => sql.join(list.map((id) => sql`${id}::uuid`), sql`, `);
  // Every id that could be a project (named so, or found in a link): which are projects in the trash.
  const named = ids(candidates.flatMap((c) => c.projects));
  const trashed = new Set<string>();
  if (named.length) for (const r of await rows(sql`select id from projects where deleted_at is not null and id in (${inList(named)})`)) trashed.add(String(r.id));
  // A generation, an asset, a shot or a scene: resolved to its project, kept when that is in the trash.
  const resolved = new Map<string, boolean>();
  const resolve = async (kind: string, list: string[], query: (l: ReturnType<typeof inList>) => ReturnType<typeof sql>) => {
    if (!list.length) return;
    for (const r of await rows(query(inList(list)))) resolved.set(`${kind}:${String(r.id)}`, true);
  };
  await resolve('generation', ids(candidates.map((c) => c.generation)), (l) => sql`select g.id from generation_log g join projects p on p.id = g.project_id where p.deleted_at is not null and g.id in (${l})`);
  const targets = (type: string) => ids(candidates.map((c) => (c.target?.type === type ? c.target.id : null)));
  await resolve('asset', targets('asset'), (l) => sql`select a.id from assets a join projects p on p.id = a.project_id where p.deleted_at is not null and a.id in (${l})`);
  await resolve('shot', targets('shot'), (l) => sql`select sh.id from shots sh join scenes sc on sc.id = sh.scene_id join stories st on st.id = sc.story_id join projects p on p.id = st.project_id where p.deleted_at is not null and sh.id in (${l})`);
  await resolve('scene', targets('scene'), (l) => sql`select sc.id from scenes sc join stories st on st.id = sc.story_id join projects p on p.id = st.project_id where p.deleted_at is not null and sc.id in (${l})`);
  const hidden = new Set<number>();
  candidates.forEach((c, index) => {
    if (c.projects.some((id) => trashed.has(id))
      || (c.generation && resolved.get(`generation:${c.generation}`))
      || (c.target && resolved.get(`${c.target.type}:${c.target.id}`))) hidden.add(index);
  });
  return hidden;
}

/** `assets.project_id` is not a project in the trash (an asset of no project is fine). */
export const assetOfLiveProject = sql`(${assets.projectId} is null or not exists (select 1 from projects p where p.id = ${assets.projectId} and p.deleted_at is not null))`;

/** What `npm run purge:projects` prints: a list, never a removal. */
export function purgeProjectsLines(list: TrashedProject[], opts: { olderThanMs: number; now: Date; apply: boolean }): string[] {
  const old = list.filter((p) => opts.now.getTime() - new Date(p.deletedAt).getTime() >= opts.olderThanMs);
  const lines = old.map((p) => {
    const c = p.contents;
    return `${p.deletedAt}  ${p.id}  "${p.name}"  ${c.stories} stories, ${c.scenes} scenes, ${c.shots} shots, ${c.assets} assets, ${c.shareLinks} share links${p.deletedByName ? `  (by ${p.deletedByName})` : ''}`;
  });
  lines.push(`${old.length} project${old.length === 1 ? '' : 's'} in the trash${opts.olderThanMs > 0 ? ' for that long' : ''} (${list.length} in all). Nothing was changed.`);
  if (opts.apply) lines.push('--apply: removing a project for good is not built. Nothing was removed; the projects stay in the trash and can be restored.');
  return lines;
}
