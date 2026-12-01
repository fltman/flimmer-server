/**
 * COLLAPSED TAKES: the takes of one line are a take group, and one of them is its active take.
 *
 *   audio_tracks.take_group_id   the group (an opaque uuid: the root original's id when the app
 *                                makes it; no foreign key, so it outlives its original)
 *   audio_tracks.take_active     the group's active take (at most one, a unique partial index)
 *
 * THE ONE RULE: only `muted` decides what is heard. Every member that is not the active take is
 * muted; the active one may be muted too, and then the whole group is silent. The render, the
 * exports' sound and the preview never read `take_active`; it only says which member is chosen.
 * A group has two members or more; a lone clip left with a group id is shown as a plain clip.
 *
 * `PUT /api/projects/:projectId/take-groups/:groupId` writes a whole group at once: the body is
 * the group after the write (`members`), what leaves it (`released`, with its mute), and
 * optionally `ifActiveId` (409 `stale` when the active take is another now). The answer's
 * `before` is exactly the body that undoes it. This file is the pure part: the body, the
 * checks in their order, and the rows to write. The route (routes/audio.ts) reads the rows in a
 * transaction and writes what this returns.
 */
import { z } from 'zod';
import type { ErrorCode } from './http-errors.js';

const member = z.object({ id: z.string().uuid(), muted: z.boolean() }).strict();

/** The body: closed, every field checked. */
export const takeGroupBody = z.object({
  activeId: z.string().uuid().nullable(),
  members: z.array(member).max(1000),
  released: z.array(member).max(1000).optional(),
  /** The active take the client saw (null: none, or no group yet). Absent: not checked. */
  ifActiveId: z.string().uuid().nullable().optional(),
}).strict();
export type TakeGroupBody = z.infer<typeof takeGroupBody>;
export type TakeGroupMember = z.infer<typeof member>;

/** A clip as the check needs it. */
export interface TakeRow { id: string; takeGroupId: string | null; takeActive: boolean; muted: boolean; trackId: string | null }

export interface TakeGroupRefusal { status: number; code: ErrorCode; error: string; extra?: Record<string, unknown> }

/** What to write, the group after it, and the body that undoes it. */
export interface TakeGroupPlan {
  writes: Array<{ id: string; takeGroupId: string | null; takeActive: boolean; muted: boolean }>;
  group: { id: string; activeId: string | null; members: TakeGroupMember[] };
  before: Required<TakeGroupBody>;
}

const refuse = (status: number, code: ErrorCode, error: string, extra?: Record<string, unknown>): TakeGroupRefusal => ({ status, code, error, extra });

/** 400 `invalid_request` for what the schema cannot say; null when the body holds together. */
export function takeGroupShapeRefusal(body: TakeGroupBody): TakeGroupRefusal | null {
  const all = [...body.members, ...(body.released ?? [])].map((m) => m.id);
  const twice = all.find((id, i) => all.indexOf(id) !== i);
  if (twice) return refuse(400, 'invalid_request', `Clip ${twice} is in the body twice (members and released name each clip once)`, { clipId: twice });
  if (body.members.length === 0 && body.activeId !== null) {
    return refuse(400, 'invalid_request', 'activeId must be null when members is empty (that dissolves the group)');
  }
  if (body.activeId !== null && !body.members.some((m) => m.id === body.activeId)) {
    return refuse(400, 'invalid_request', 'activeId must be one of members');
  }
  return null;
}

/**
 * The checks after the shape, in this order, and the plan. `rows`: the project's clips named in
 * the body and the group's members now, read in the transaction. `locked`: the locked tracks
 * among theirs.
 */
export function planTakeGroup(groupId: string, body: TakeGroupBody, rows: TakeRow[], locked: Set<string>): TakeGroupRefusal | TakeGroupPlan {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const released = body.released ?? [];
  const named = [...body.members, ...released];

  // 404: a clip that is not the project's.
  const missing = named.find((m) => !byId.has(m.id));
  if (missing) return refuse(404, 'not_found', `Audio clip ${missing.id} is not in this project`, { what: 'audio_track', clipId: missing.id });

  const current = rows.filter((r) => r.takeGroupId === groupId);
  const activeNow = current.find((r) => r.takeActive)?.id ?? null;

  // 409: someone changed the group since the client read it.
  if (body.ifActiveId !== undefined && body.ifActiveId !== activeNow) {
    return refuse(409, 'stale', 'The take group changed since it was read: its active take is another now', { activeId: activeNow });
  }
  // 409: a clip of another group.
  const other = named.map((m) => byId.get(m.id)!).find((r) => r.takeGroupId !== null && r.takeGroupId !== groupId);
  if (other) {
    return refuse(409, 'in_other_group', `Audio clip ${other.id} is in another take group`, { clipId: other.id, takeGroupId: other.takeGroupId });
  }
  // 422: the group's own rules.
  if (body.members.length === 1) return refuse(422, 'group_too_small', 'A take group has at least two members (an empty members dissolves it)');
  const listed = new Set(named.map((m) => m.id));
  const unlisted = current.filter((r) => !listed.has(r.id)).map((r) => r.id);
  if (unlisted.length) {
    return refuse(422, 'unlisted_member', 'Every clip in the group now must be in members or released', { clipIds: unlisted });
  }
  const heard = body.members.find((m) => !m.muted && m.id !== body.activeId);
  if (heard) {
    return refuse(422, 'take_invariant', body.activeId === null
      ? `The group has no active take, so every member must be muted (${heard.id} is not)`
      : `Every member that is not the active take must be muted (${heard.id} is not)`, { clipId: heard.id });
  }

  const writes: TakeGroupPlan['writes'] = [
    ...body.members.map((m) => ({ id: m.id, takeGroupId: groupId, takeActive: m.id === body.activeId, muted: m.muted })),
    ...released.map((m) => ({ id: m.id, takeGroupId: null, takeActive: false, muted: m.muted })),
  ].filter((w) => {
    const r = byId.get(w.id)!;
    return r.takeGroupId !== w.takeGroupId || r.takeActive !== w.takeActive || r.muted !== w.muted;
  });

  // 423: a clip that changes sits in a locked track.
  const stuck = writes.map((w) => byId.get(w.id)!).find((r) => r.trackId !== null && locked.has(r.trackId));
  if (stuck) return refuse(423, 'track_locked', 'The timeline track is locked', { clipId: stuck.id });

  // The body that undoes this: the group as it was (a lone member left of it goes in released:
  // a group of one cannot be written), and every other clip back to its mute.
  const was = (r: TakeRow): TakeGroupMember => ({ id: r.id, muted: r.muted });
  const lone = current.length < 2;
  const before: Required<TakeGroupBody> = {
    activeId: lone ? null : activeNow,
    members: lone ? [] : current.map(was),
    released: [...(lone ? current : []), ...named.map((m) => byId.get(m.id)!).filter((r) => r.takeGroupId !== groupId)].map(was),
    ifActiveId: body.activeId,
  };
  return { writes, group: { id: groupId, activeId: body.activeId, members: body.members }, before };
}
