/**
 * A SAVED CANVAS NAMES ONLY FILES THE CALLER REACHES. A canvas node's `data` is JSON
 * the client writes, and `canvas_objects.data` and `canvas_versions.nodes` are columns of
 * `FILE_REFERENCES`: a row that names a file is one of its owners (lib/upload-owners.ts). So a
 * canvas that took any `/uploads/…` string would let anyone make another workspace's file
 * theirs by writing its path into a node. Before anything is written, every string in the
 * nodes that names a file in uploads (`uploadsReferenceOf`: `/uploads/…`, `uploads/…`, an
 * absolute address on an own origin) must be one the caller reaches; the first node that names
 * one they do not (another workspace's, a path no row names, `..`, a hidden name) refuses the
 * save with `CanvasMediaNotFoundError` (404 `not_found`, `what: "media"`, `field`, `nodeId`,
 * `nodeIds`). Nothing is deleted, rewritten or written: not the nodes sent, not what is stored.
 *
 * THE COST: a canvas has up to thousands of nodes. The distinct paths are collected first
 * (one walk), then:
 *  1. the paths the project's own stored canvas already names (one query, the canvas rows of
 *     the project, read once) are the caller's when the caller reaches the project's canvas
 *     row (the visibility rule): exactly what the registry would answer for them, without a lookup per
 *     path. A save that moves, resizes or retitles nodes asks nothing more;
 *  2. the rest (what is new in this save: a file just uploaded, a node pasted from another
 *     project) in ONE batched owner lookup (`reachableFor` → `reachableUploads`, a fixed
 *     number of queries however many paths).
 * The upload comes first and the canvas after: `POST /api/assets/upload` (and the audio and
 * 3D uploads) write the row that names the file before they answer, so a file the app has just
 * uploaded is the caller's when the canvas that shows it is saved.
 */
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { reachesRowOf, workspaceRole } from '../services/access.js';
import { CanvasMediaNotFoundError, reachableFor, referencePathOrNull, uploadsReferenceOf, type MediaCaller } from './own-media.js';

/** What of a node is looked at: its id and its `data`. */
export interface CanvasNodeMedia { id: string; data?: unknown }

/** Every string in `value` that names a file in uploads, with where it is (`data.takes[2].url`). */
function* referencesIn(value: unknown, at: string, origins: ReadonlySet<string>, depth = 0): Generator<{ ref: string; field: string }> {
  if (depth > 64) return;
  if (typeof value === 'string') {
    const ref = uploadsReferenceOf(value, origins);
    if (ref) yield { ref, field: at };
    return;
  }
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) yield* referencesIn(value[i], `${at}[${i}]`, origins, depth + 1); return; }
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) yield* referencesIn(v, `${at}.${k}`, origins, depth + 1);
}

const rowsOf = (result: any): any[] => (Array.isArray(result) ? result : result?.rows ?? []);

/** Every string of a JSON value. */
function* stringsIn(value: unknown, depth = 0): Generator<string> {
  if (depth > 64) return;
  if (typeof value === 'string') { yield value; return; }
  if (Array.isArray(value)) { for (const v of value) yield* stringsIn(v, depth + 1); return; }
  if (value && typeof value === 'object') for (const v of Object.values(value)) yield* stringsIn(v, depth + 1);
}

/**
 * The paths the project's stored canvas names, when `caller` reaches its canvas row, else
 * none. One query; nothing is written.
 */
async function storedCanvasPaths(projectId: string, caller: MediaCaller): Promise<Set<string>> {
  const out = new Set<string>();
  const [project] = rowsOf(await db.execute(sql`select workspace_id::text as workspace_id from projects where id::text = ${projectId}`));
  if (!project?.workspace_id) return out;
  const role = await workspaceRole(String(project.workspace_id), caller.userId);
  if (!(await reachesRowOf({ projectId, makerId: null }, caller.userId, role))) return out;
  const rows = rowsOf(await db.execute(sql`select data::text as data from canvas_objects where project_id::text = ${projectId} and data::text like ${'%uploads/%'}`));
  for (const row of rows) {
    let parsed: unknown;
    try { parsed = JSON.parse(String(row.data)); } catch { continue; }
    for (const s of stringsIn(parsed)) {
      const ref = uploadsReferenceOf(s, caller.origins);
      const urlPath = ref ? referencePathOrNull(ref, caller.origins) : null;
      if (urlPath) out.add(urlPath);
    }
  }
  return out;
}

export interface CanvasMediaCheck {
  /** Distinct own-uploads references in the nodes. */
  references: number;
  /** Of those, found in the project's stored canvas. */
  stored: number;
  /** Asked in the batched owner lookup. */
  looked: number;
}

/**
 * Refuses (throws `CanvasMediaNotFoundError`) a save whose nodes name a file in uploads the
 * caller does not reach; otherwise resolves, with what was looked at. `projectId`: the project
 * whose canvas this is (its stored canvas is the first, cheap answer); null for a canvas of no
 * project yet (a package being imported).
 */
export async function requireOwnCanvasMedia(nodes: readonly CanvasNodeMedia[], caller: MediaCaller, projectId: string | null): Promise<CanvasMediaCheck> {
  /** Each distinct reference: its path (null: refused by the text alone) and the nodes that name it. */
  const refs = new Map<string, { urlPath: string | null; uses: { nodeId: string; field: string }[] }>();
  for (const node of nodes) {
    for (const { ref, field } of referencesIn(node.data, 'data', caller.origins)) {
      let entry = refs.get(ref);
      if (!entry) { entry = { urlPath: referencePathOrNull(ref, caller.origins), uses: [] }; refs.set(ref, entry); }
      entry.uses.push({ nodeId: node.id, field });
    }
  }
  const check: CanvasMediaCheck = { references: refs.size, stored: 0, looked: 0 };
  if (refs.size === 0) return check;
  const paths = new Set([...refs.values()].flatMap((e) => (e.urlPath ? [e.urlPath] : [])));
  const known = projectId ? await storedCanvasPaths(projectId, caller) : new Set<string>();
  const rest = [...paths].filter((p) => !known.has(p));
  check.stored = paths.size - rest.length;
  check.looked = rest.length;
  const reached = await reachableFor(caller, rest);
  const refused: { nodeId: string; field: string }[] = [];
  for (const entry of refs.values()) {
    if (entry.urlPath && (known.has(entry.urlPath) || reached.has(entry.urlPath))) continue;
    refused.push(...entry.uses);
  }
  if (refused.length === 0) return check;
  // The first in the order the nodes were sent.
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  refused.sort((a, b) => (order.get(a.nodeId) ?? 0) - (order.get(b.nodeId) ?? 0));
  const nodeIds = [...new Set(refused.map((r) => r.nodeId))].slice(0, 100);
  throw new CanvasMediaNotFoundError(refused[0].field, refused[0].nodeId, nodeIds);
}
