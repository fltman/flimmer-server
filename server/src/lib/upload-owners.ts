/**
 * WHOSE IS AN UPLOADED FILE: the owners of a file in the uploads folder are the rows that name
 * it, and a signed-in user may use the file when they reach one of those rows. The registry
 * stands beside `FILE_REFERENCES` (lib/file-references.ts), which lists every column that may
 * name a file: for each of its tables, the SQL that says which workspace, project and maker a
 * row belongs to, or why the table's files are never anyone's to read by path. A table in one
 * list and not in the other fails test/upload-owners-db.test.ts.
 *
 * Who reaches a row (`reachesUpload`):
 *  - a row of a project, or of a workspace and no project (assets, prompts, jobs …): the visibility rule (services/access.ts `reachesRowOf`): the workspace's owner and admins; a member of
 *    the row's project (not a project in the trash); for a row of no project, whoever made it;
 *  - a 3D model (`world3d_models`, a workspace's own and of no project): every member of the
 *    workspace, as the workspace's 3D list;
 *  - an avatar (`users.avatar_url`): the user, and whoever shares a workspace with them;
 *  - `script_chat_attachments`: nobody. Its column is a path on the server's disk that only the
 *    server reads (routes/script-chat.ts); the folder `uploads/script-chat-attachments/` is
 *    nobody's by path, whatever row names a file in it.
 * A file no row names is nobody's: a file the server made for itself (`thumbs/_tmp_…`), an
 * export of the presets, an orphan.
 *
 * How a row names the file: a text column holds it as `/uploads/<path>` (the one form the
 * server stores), `uploads/<path>`, or the old absolute form on one of the server's own
 * addresses (`http://localhost:3001/uploads/<path>`, lib/own-address.ts), each with or without
 * a query or fragment; a JSON column holds it as one of its string values, in the same forms.
 * The match is the whole path: `a.png` is not named by a row that has `a.png2`. A LIKE on the
 * path is only the database's first sieve; what it finds is compared here, exactly.
 *
 * Text columns are asked first, JSON columns (canvas objects, saved canvases, animatics, radio
 * plays) only when no reachable row was found. Nothing here reads the disk: the owners are
 * looked up before anyone asks whether the file is there (lib/own-media.ts).
 */
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { reachesRowOf, workspaceRole, type WorkspaceRole } from '../services/access.js';
import { configuredOrigins, ownUploadsAddress } from './own-address.js';
import { escapeLike } from './sql-like.js';
import { FILE_REFERENCES } from './file-references.js';

/** What a row of a table is, for whom may reach it. */
export type OwnerSort = 'row' | 'workspace' | 'avatar';

export interface OwnerSource {
  sort: OwnerSort;
  /** FROM clause, the table itself as `t`. */
  from: string;
  /** SQL (text) for the row's workspace, project and maker; `null` for none. */
  workspace: string | null;
  project: string | null;
  maker: string | null;
}

export interface NeverServed { never: string }

/**
 * For every table in `FILE_REFERENCES`: where its rows belong. The columns are
 * `FILE_REFERENCES`' own.
 */
export const UPLOAD_OWNERS: Record<string, OwnerSource | NeverServed> = {
  // assets-scope: access (whom a file belongs to: an asset in the trash is still its project's)
  assets: { sort: 'row', from: 'assets t', workspace: 't.workspace_id', project: 't.project_id', maker: 't.created_by_id' },
  // assets-scope: access (a version's file is its asset's, trashed or not)
  asset_versions: { sort: 'row', from: 'asset_versions t join assets a on a.id::text = t.asset_id', workspace: 'a.workspace_id', project: 'a.project_id', maker: 'a.created_by_id' },
  canvas_objects: { sort: 'row', from: 'canvas_objects t join projects p on p.id = t.project_id', workspace: 'p.workspace_id', project: 't.project_id', maker: null },
  // stories-scope: include-deleted   scenes-scope: include-deleted (whose project a saved canvas is in)
  canvas_versions: { sort: 'row', from: 'canvas_versions t join scenes sc on sc.id::text = t.scene_id join stories st on st.id = sc.story_id join projects p on p.id = st.project_id', workspace: 'p.workspace_id', project: 'p.id', maker: null },
  projects: { sort: 'row', from: 'projects t', workspace: 't.workspace_id', project: 't.id', maker: null },
  // shots-scope: include-deleted   stories-scope: include-deleted   scenes-scope: include-deleted (whose project a shot is in)
  shots: { sort: 'row', from: 'shots t join scenes sc on sc.id = t.scene_id join stories st on st.id = sc.story_id join projects p on p.id = st.project_id', workspace: 'p.workspace_id', project: 'p.id', maker: null },
  reference_pins: { sort: 'row', from: 'reference_pins t join projects p on p.id::text = t.project_id', workspace: 'p.workspace_id', project: 'p.id', maker: null },
  audio_tracks: { sort: 'row', from: 'audio_tracks t join projects p on p.id = t.project_id', workspace: 'p.workspace_id', project: 'p.id', maker: null },
  voiceovers: { sort: 'row', from: 'voiceovers t join projects p on p.id::text = t.project_id', workspace: 'p.workspace_id', project: 'p.id', maker: null },
  prompt_history: { sort: 'row', from: 'prompt_history t', workspace: 't.workspace_id', project: 't.project_id', maker: 't.user_id' },
  async_jobs: { sort: 'row', from: 'async_jobs t', workspace: 't.workspace_id', project: 't.project_id', maker: 't.user_id' },
  world3d_models: { sort: 'workspace', from: 'world3d_models t', workspace: 't.workspace_id', project: null, maker: null },
  users: { sort: 'avatar', from: 'users t', workspace: null, project: null, maker: 't.id' },
  animatics: { sort: 'row', from: 'animatics t join projects p on p.id = t.project_id', workspace: 'p.workspace_id', project: 'p.id', maker: null },
  radio_plays: { sort: 'row', from: 'radio_plays t join projects p on p.id = t.project_id', workspace: 'p.workspace_id', project: 'p.id', maker: null },
  script_chat_attachments: { never: 'a path on the server\'s disk that only the server reads (routes/script-chat.ts); never anyone\'s by path' },
};

/** Folders under uploads that are nobody's by path, whatever names a file in them. */
const NEVER_FOLDERS = ['/uploads/script-chat-attachments/'];

/** One row that names the file: where it belongs. */
export interface UploadOwner {
  table: string;
  sort: OwnerSort;
  workspaceId: string | null;
  projectId: string | null;
  makerId: string | null;
}

/** The decoded path a stored value names (`/uploads/…`, no query or fragment), or null. */
function storedPath(value: string, origins: ReadonlySet<string>): string | null {
  const v = value.trim();
  const address = v.startsWith('uploads/') ? `/${v}` : ownUploadsAddress(v, origins);
  if (!address) return null;
  const bare = address.replace(/[?#].*$/s, '');
  try { return decodeURIComponent(bare); } catch { return bare; }
}

/** Every string inside a JSON value. */
function* stringsIn(value: unknown, depth = 0): Generator<string> {
  if (depth > 64) return;
  if (typeof value === 'string') { yield value; return; }
  if (Array.isArray(value)) { for (const v of value) yield* stringsIn(v, depth + 1); return; }
  if (value && typeof value === 'object') for (const v of Object.values(value)) yield* stringsIn(v, depth + 1);
}

/** Whether a column's value (text, or JSON as text) names `target` (a decoded `/uploads/…` path). */
export function namesUpload(value: unknown, target: string, json: boolean, origins: ReadonlySet<string> = configuredOrigins()): boolean {
  if (typeof value !== 'string' || !value) return false;
  if (!json) return storedPath(value, origins) === target;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return false; }
  for (const s of stringsIn(parsed)) if (storedPath(s, origins) === target) return true;
  return false;
}

const isJson = (column: string) => column.endsWith('::text');
const rowsOf = (result: any): any[] => (Array.isArray(result) ? result : result?.rows ?? []);

async function ownersIn(table: string, columns: string[], target: string, origins: ReadonlySet<string>): Promise<UploadOwner[]> {
  const source = UPLOAD_OWNERS[table];
  if (!source || 'never' in source) return [];
  // The first sieve: the path without its leading slash, so that `/uploads/…`, `uploads/…` and
  // `http://host/uploads/…` all pass; as written and percent-encoded (a name with a space).
  const needles = [...new Set([target, encodeURI(target)])].map((n) => `%${escapeLike(n.slice(1))}%`);
  const cols = columns.map((c) => `t.${c}`);
  const where = sql.join(cols.flatMap((c) => needles.map((n) => sql`${sql.raw(c)} like ${n}`)), sql` or `);
  const text = (expr: string | null) => sql.raw(expr ? `${expr}::text` : 'null');
  const values = sql.join(cols.map((c, i) => sql`${sql.raw(c)} as ${sql.raw(`v${i}`)}`), sql`, `);
  const result = await db.execute(sql`select ${text(source.workspace)} as workspace_id, ${text(source.project)} as project_id, ${text(source.maker)} as maker_id, ${values} from ${sql.raw(source.from)} where (${where}) limit 1000`);
  return rowsOf(result)
    .filter((row) => columns.some((c, i) => namesUpload(row[`v${i}`], target, isJson(c), origins)))
    .map((row) => ({
      table, sort: source.sort,
      workspaceId: row.workspace_id ? String(row.workspace_id) : null,
      projectId: row.project_id ? String(row.project_id) : null,
      makerId: row.maker_id ? String(row.maker_id) : null,
    }));
}

/** `FILE_REFERENCES` split: the text columns' tables first, then the JSON ones. */
async function* ownersOf(target: string, origins: ReadonlySet<string>): AsyncGenerator<UploadOwner> {
  for (const json of [false, true]) {
    for (const ref of FILE_REFERENCES) {
      const columns = ref.columns.filter((c) => isJson(c) === json);
      if (columns.length === 0) continue;
      for (const owner of await ownersIn(ref.table, columns, target, origins)) yield owner;
    }
  }
}

/** Every row that names the file `target` (a decoded `/uploads/…` path). For tests and diagnostics. */
export async function uploadOwners(target: string, origins: ReadonlySet<string> = configuredOrigins()): Promise<UploadOwner[]> {
  const all: UploadOwner[] = [];
  for await (const owner of ownersOf(target, origins)) all.push(owner);
  return all;
}

async function sharesWorkspace(userId: string, otherId: string): Promise<boolean> {
  const result = await db.execute(sql`select 1 as ok from workspace_members a join workspace_members b on b.workspace_id = a.workspace_id
    where a.user_id::text = ${userId} and b.user_id::text = ${otherId} limit 1`);
  return rowsOf(result).length > 0;
}

/** How many paths one query asks about (the exact pass), and how many LIKE patterns (the sieve). */
const EXACT_CHUNK = 500;
const SIEVE_CHUNK = 100;
const chunks = <T>(all: T[], size: number): T[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

/**
 * The files of `targets` (decoded `/uploads/…` paths, no query or fragment) that `userId`
 * reaches a row of, by the rules above: MANY PATHS AT ONCE, in a fixed number of queries
 * whatever their number (a canvas of thousands of nodes, a project being exported). The same
 * answer, path by path, as `reachesUpload`, which is this for one path. No disk access.
 *
 *  1. The exact pass: every text column, `= any(the stored forms)`: `/uploads/…` and
 *     `uploads/…`, as written and percent-encoded. That is how the server stores a path, so it
 *     finds nearly every owner, and an index on a column would serve it (none is made here:
 *     ).
 *  2. For the paths no reachable row was found for: the first sieve of `reachesUpload` (a LIKE
 *     on the path, `like any(…)`, the old absolute form, a query or fragment), text columns
 *     first, then JSON columns; what it finds is compared exactly (`namesUpload`).
 * Whose a row is (its workspace, project and maker) is asked once per distinct owner.
 */
export async function reachableUploads(targets: Iterable<string>, userId: string, origins: ReadonlySet<string> = configuredOrigins()): Promise<Set<string>> {
  const reached = new Set<string>();
  const pending = new Set([...targets].filter((t) => typeof t === 'string' && t.startsWith('/uploads/') && !NEVER_FOLDERS.some((f) => t.startsWith(f))));
  if (pending.size === 0) return reached;
  const roles = new Map<string, WorkspaceRole | null>();
  const roleIn = async (workspaceId: string) => {
    if (!roles.has(workspaceId)) roles.set(workspaceId, await workspaceRole(workspaceId, userId));
    return roles.get(workspaceId) ?? null;
  };
  const verdicts = new Map<string, boolean>();
  const reaches = async (owner: Omit<UploadOwner, 'table'>): Promise<boolean> => {
    const key = `${owner.sort}|${owner.workspaceId}|${owner.projectId}|${owner.makerId}`;
    if (!verdicts.has(key)) {
      let ok = false;
      if (owner.sort === 'avatar') ok = !!owner.makerId && (owner.makerId === userId || await sharesWorkspace(userId, owner.makerId));
      else if (owner.workspaceId) {
        const role = await roleIn(owner.workspaceId);
        ok = owner.sort === 'workspace' ? !!role : await reachesRowOf({ projectId: owner.projectId, makerId: owner.makerId }, userId, role);
      }
      verdicts.set(key, ok);
    }
    return verdicts.get(key)!;
  };
  const text = (expr: string | null) => sql.raw(expr ? `${expr}::text` : 'null');
  /** The rows of `table` that `where` finds; each value that names a pending path is judged. */
  const judge = async (table: string, columns: string[], where: ReturnType<typeof sql>) => {
    const source = UPLOAD_OWNERS[table];
    if (!source || 'never' in source) return;
    const values = sql.join(columns.map((c, i) => sql`${sql.raw(`t.${c}`)} as ${sql.raw(`v${i}`)}`), sql`, `);
    const result = await db.execute(sql`select ${text(source.workspace)} as workspace_id, ${text(source.project)} as project_id, ${text(source.maker)} as maker_id, ${values} from ${sql.raw(source.from)} where (${where})`);
    for (const row of rowsOf(result)) {
      const named = new Set<string>();
      columns.forEach((c, i) => {
        const v = row[`v${i}`];
        if (typeof v !== 'string' || !v) return;
        if (!isJson(c)) { const p = storedPath(v, origins); if (p && pending.has(p)) named.add(p); return; }
        let parsed: unknown;
        try { parsed = JSON.parse(v); } catch { return; }
        for (const s of stringsIn(parsed)) { const p = storedPath(s, origins); if (p && pending.has(p)) named.add(p); }
      });
      if (named.size === 0) continue;
      const owner = {
        sort: source.sort,
        workspaceId: row.workspace_id ? String(row.workspace_id) : null,
        projectId: row.project_id ? String(row.project_id) : null,
        makerId: row.maker_id ? String(row.maker_id) : null,
      };
      if (!(await reaches(owner))) continue;
      for (const p of named) { pending.delete(p); reached.add(p); }
    }
  };

  // 1. The exact pass, text columns.
  for (const ref of FILE_REFERENCES) {
    for (const column of ref.columns.filter((c) => !isJson(c))) {
      for (const part of chunks([...pending], EXACT_CHUNK)) {
        if (part.length === 0) continue;
        const forms = [...new Set(part.flatMap((t) => [t, encodeURI(t)]).flatMap((f) => [f, f.slice(1)]))];
        await judge(ref.table, [column], sql`${sql.raw(`t.${column}`)} in (${sql.join(forms.map((f) => sql`${f}`), sql`, `)})`);
      }
      if (pending.size === 0) return reached;
    }
  }
  // 2. The sieve for the rest: text columns, then JSON columns.
  for (const json of [false, true]) {
    for (const ref of FILE_REFERENCES) {
      const columns = ref.columns.filter((c) => isJson(c) === json);
      if (columns.length === 0) continue;
      for (const part of chunks([...pending], SIEVE_CHUNK)) {
        if (part.length === 0) continue;
        const needles = [...new Set(part.flatMap((t) => [t, encodeURI(t)]))].map((n) => `%${escapeLike(n.slice(1))}%`);
        const any = sql`any(array[${sql.join(needles.map((n) => sql`${n}`), sql`, `)}]::text[])`;
        await judge(ref.table, columns, sql.join(columns.map((c) => sql`${sql.raw(`t.${c}`)} like ${any}`), sql` or `));
      }
      if (pending.size === 0) return reached;
    }
  }
  return reached;
}

/**
 * Whether `userId` reaches a row that names the file `target` (a decoded `/uploads/…` path,
 * no query or fragment), by the rules above. False for a file no row names. No disk access.
 * `reachableUploads` for one path.
 */
export async function reachesUpload(target: string, userId: string, origins: ReadonlySet<string> = configuredOrigins()): Promise<boolean> {
  return (await reachableUploads([target], userId, origins)).has(target);
}

// MARK: - Serving a file: `/uploads` (middleware/uploads-access.ts)

/**
 * Paths that carry their owner: an export of the presets, `exports/<projectId>/<name>`
 * (routes/export-presets.ts), which no row names; a render, `generated/<projectId>_render_<uuid>`
 * (routes/export.ts), whose asset row is written only when the render is done. The project is
 * read from the path and asked for as a row of it (its workspace from the database).
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PATH_OWNERS = [new RegExp(`^/uploads/exports/(${UUID})/[^/]+$`, 'i'), new RegExp(`^/uploads/generated/(${UUID})_render_[^/]+$`, 'i')];

async function pathOwners(target: string): Promise<Omit<UploadOwner, 'table'>[]> {
  const projectId = PATH_OWNERS.map((re) => re.exec(target)?.[1]).find(Boolean);
  if (!projectId) return [];
  const result = await db.execute(sql`select workspace_id::text as workspace_id from projects where id::text = ${projectId.toLowerCase()} limit 1`);
  const row = rowsOf(result)[0];
  return row?.workspace_id ? [{ sort: 'row', workspaceId: String(row.workspace_id), projectId: projectId.toLowerCase(), makerId: null }] : [];
}

/**
 * THE OWNER CACHE: whose a file is, per path, for 60 s (at most 5 000 paths, the oldest first
 * out). Only the OWNERS are kept (the rows' workspace, project and maker), never whether a user
 * reaches them: the role is asked on every request, so a member taken out of a project gets 404
 * on the very next one. An entry is kept only when it found an owner (a path nobody has is
 * asked again: a file just uploaded is its uploader's at once). `forgetUploadOwners` empties it
 * early (an asset moved to another project).
 *
 * Three tiers, each asked only when the one before found nobody the user reaches, each kept on
 * its own: the exact pass on the text columns (the stored forms, as `reachableUploads`), the
 * LIKE sieve on the text columns (old absolute forms, a query), the JSON columns.
 */
const OWNER_CACHE_MS = 60_000;
const OWNER_CACHE_MAX = 5_000;
type Tier = 'exact' | 'sieve' | 'json';
const ownerCache = new Map<string, { at: number; tiers: Partial<Record<Tier, Omit<UploadOwner, 'table'>[]>> }>();

/** Empties the owner cache (all of it, or the given decoded `/uploads/…` paths). */
export function forgetUploadOwners(paths?: Iterable<string>): void {
  if (!paths) { ownerCache.clear(); return; }
  for (const p of paths) ownerCache.delete(p);
}

/** For tests: how many paths are cached. */
export function cachedUploadOwnerCount(): number { return ownerCache.size; }

const ownerKey = (o: Omit<UploadOwner, 'table'>) => `${o.sort}|${o.workspaceId}|${o.projectId}|${o.makerId}`;
const distinct = (owners: Omit<UploadOwner, 'table'>[]) => [...new Map(owners.map((o) => [ownerKey(o), o])).values()];

async function tierOwners(target: string, tier: Tier, origins: ReadonlySet<string>): Promise<Omit<UploadOwner, 'table'>[]> {
  const found: Omit<UploadOwner, 'table'>[] = [];
  for (const ref of FILE_REFERENCES) {
    const columns = ref.columns.filter((c) => isJson(c) === (tier === 'json'));
    if (columns.length === 0) continue;
    if (tier === 'exact') {
      const forms = [...new Set([target, encodeURI(target)].flatMap((f) => [f, f.slice(1)]))];
      const source = UPLOAD_OWNERS[ref.table];
      if (!source || 'never' in source) continue;
      for (const column of columns) {
        const text = (expr: string | null) => sql.raw(expr ? `${expr}::text` : 'null');
        const result = await db.execute(sql`select ${text(source.workspace)} as workspace_id, ${text(source.project)} as project_id, ${text(source.maker)} as maker_id, ${sql.raw(`t.${column}`)} as v0 from ${sql.raw(source.from)} where ${sql.raw(`t.${column}`)} in (${sql.join(forms.map((f) => sql`${f}`), sql`, `)}) limit 1000`);
        for (const row of rowsOf(result)) {
          if (!namesUpload(row.v0, target, false, origins)) continue;
          found.push({ sort: source.sort, workspaceId: row.workspace_id ? String(row.workspace_id) : null, projectId: row.project_id ? String(row.project_id) : null, makerId: row.maker_id ? String(row.maker_id) : null });
        }
      }
    } else {
      for (const owner of await ownersIn(ref.table, columns, target, origins)) found.push(owner);
    }
  }
  return distinct(found);
}

async function cachedTier(target: string, tier: Tier, origins: ReadonlySet<string>, now: number): Promise<Omit<UploadOwner, 'table'>[]> {
  let entry = ownerCache.get(target);
  if (entry && now - entry.at > OWNER_CACHE_MS) { ownerCache.delete(target); entry = undefined; }
  const kept = entry?.tiers[tier];
  if (kept) {
    ownerCache.delete(target); ownerCache.set(target, entry!);   // the most recently used last
    return kept;
  }
  const owners = await tierOwners(target, tier, origins);
  if (owners.length > 0) {
    const fresh = entry ?? { at: now, tiers: {} };
    fresh.tiers[tier] = owners;
    ownerCache.delete(target);
    ownerCache.set(target, fresh);
    while (ownerCache.size > OWNER_CACHE_MAX) ownerCache.delete(ownerCache.keys().next().value!);
  }
  return owners;
}

/** Whether `userId` reaches `owner` (the rules at the top of this file), asked now: never cached. */
async function reachesOwner(owner: Omit<UploadOwner, 'table'>, userId: string, roles: Map<string, WorkspaceRole | null>): Promise<boolean> {
  if (owner.sort === 'avatar') return !!owner.makerId && (owner.makerId === userId || await sharesWorkspace(userId, owner.makerId));
  if (!owner.workspaceId) return false;
  if (!roles.has(owner.workspaceId)) roles.set(owner.workspaceId, await workspaceRole(owner.workspaceId, userId));
  const role = roles.get(owner.workspaceId) ?? null;
  return owner.sort === 'workspace' ? !!role : reachesRowOf({ projectId: owner.projectId, makerId: owner.makerId }, userId, role);
}

/**
 * Whether `userId` may be served the file `target` (a decoded `/uploads/…` path): the same
 * answer as `reachesUpload`, plus the paths that carry their owner, with the owners cached
 * (above) and the roles asked now. No disk access. False for `script-chat-attachments/`.
 */
export async function reachesServedUpload(target: string, userId: string, origins: ReadonlySet<string> = configuredOrigins(), now = Date.now()): Promise<boolean> {
  if (!target.startsWith('/uploads/') || NEVER_FOLDERS.some((f) => target.startsWith(f))) return false;
  const roles = new Map<string, WorkspaceRole | null>();
  for (const owner of await pathOwners(target)) if (await reachesOwner(owner, userId, roles)) return true;
  for (const tier of ['exact', 'sieve', 'json'] as const) {
    for (const owner of await cachedTier(target, tier, origins, now)) if (await reachesOwner(owner, userId, roles)) return true;
  }
  return false;
}
