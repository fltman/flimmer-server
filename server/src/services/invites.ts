/**
 * INVITE LINKS: what is read and written (lib/invites.ts has the rules, docs/api-reference.md
 * "Invite links" the routes).
 *
 * The token is never stored, logged or put in an audit row: only `inviteTokenHash(token)` is
 * looked up. Every use goes through `claimInvite` inside the transaction that makes the
 * membership (and, at registration, the account), so that the claim and the membership are
 * one: `UPDATE workspace_invites SET used_at = … WHERE token_hash = … AND used_at IS NULL AND
 * revoked_at IS NULL AND expires_at > … RETURNING`. Of two uses at once, the second waits for
 * the first's row lock and then finds `used_at` set: it gets no row and answers 409.
 *
 * The audit log is `activity_log` (action `invite.created`, `invite.used`, `invite.revoked`,
 * target the invite's id): who did it and when, the role, never the token, its hash or the
 * locked address.
 */
import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { activityLog, users, workspaceInvites, workspaceMembers, workspaces } from '../db/schema.js';
import { HttpError } from '../lib/http-errors.js';
import { normalizeEmail } from '../lib/registration.js';
import { inviteExpiry, inviteState, inviteTokenHash, mayGrant, newInviteToken, INVITE_TOKEN_MAX_LENGTH, type InviteRole, type InviteState } from '../lib/invites.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;
type InviteRow = typeof workspaceInvites.$inferSelect;

export const inviteNotFound = () => new HttpError(404, 'This invite link does not work: it is not known, or it was revoked', 'invite_not_found');
export const inviteExpired = () => new HttpError(410, 'This invite link has expired: ask for a new one', 'invite_expired');
export const inviteUsed = () => new HttpError(409, 'This invite link has already been used: ask for a new one', 'invite_used');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The invite's row for a token, or undefined. A token that cannot be one is not looked up. */
async function rowOfToken(ex: Executor, token: string): Promise<InviteRow | undefined> {
  if (!token || token.length > INVITE_TOKEN_MAX_LENGTH) return undefined;
  return ex.query.workspaceInvites.findFirst({ where: eq(workspaceInvites.tokenHash, inviteTokenHash(token)) });
}

/** The maker's role in the invite's workspace now, if they still may give that role. */
async function makerStillMay(ex: Executor, row: InviteRow): Promise<boolean> {
  const member = await ex.query.workspaceMembers.findFirst({
    where: and(eq(workspaceMembers.workspaceId, row.workspaceId), eq(workspaceMembers.userId, row.createdById)),
  });
  return mayGrant(member?.role, row.role);
}

/** Why an invite cannot be used now, as the error to answer; null when it can. Revoked and unknown are the same answer. */
async function refusalOf(ex: Executor, row: InviteRow | undefined, now: Date): Promise<HttpError | null> {
  if (!row) return inviteNotFound();
  const state = inviteState(row, now);
  if (state === 'revoked') return inviteNotFound();
  if (state === 'used') return inviteUsed();
  if (state === 'expired') return inviteExpired();
  if (!(await makerStillMay(ex, row))) return inviteNotFound();
  return null;
}

async function audit(ex: Executor, row: { workspaceId: string; id: string }, userId: string, action: 'invite.created' | 'invite.used' | 'invite.revoked', metadata: Record<string, unknown>) {
  await ex.insert(activityLog).values({ workspaceId: row.workspaceId, userId, action, targetType: 'invite', targetId: row.id, metadata });
}

// MARK: - Making, listing, revoking (the workspace's owner and administrators)

export interface MadeInvite { invite: InviteView; token: string }

export async function createInvite(input: { workspaceId: string; makerId: string; makerRole: string; role: InviteRole; email?: string | null; hours?: number }): Promise<MadeInvite> {
  if (!mayGrant(input.makerRole, input.role)) {
    throw new HttpError(403, 'Only the workspace\'s owner or an administrator can invite, and only to a role they have themselves', 'admin_required', { role: input.makerRole });
  }
  const token = newInviteToken();
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const [made] = await tx.insert(workspaceInvites).values({
      workspaceId: input.workspaceId,
      tokenHash: inviteTokenHash(token),
      role: input.role,
      email: input.email ? normalizeEmail(input.email) : null,
      createdById: input.makerId,
      createdAt: now,
      expiresAt: inviteExpiry(now, input.hours),
    }).returning();
    await audit(tx, made, input.makerId, 'invite.created', { role: made.role, emailLocked: !!made.email, expiresAt: made.expiresAt.toISOString() });
    return made;
  });
  const [view] = await viewsOf([row]);
  return { invite: view, token };
}

export interface InviteView {
  id: string;
  role: string;
  email: string | null;
  state: InviteState;
  createdAt: string;
  expiresAt: string;
  createdBy: { id: string; name: string } | null;
  usedAt: string | null;
  usedBy: { id: string; name: string } | null;
  revokedAt: string | null;
  revokedBy: { id: string; name: string } | null;
}

async function viewsOf(rows: InviteRow[]): Promise<InviteView[]> {
  const ids = [...new Set(rows.flatMap((r) => [r.createdById, r.usedById, r.revokedById]).filter((id): id is string => !!id))];
  const people = ids.length ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
  const person = (id: string | null) => (id ? people.find((p) => p.id === id) ?? null : null);
  const now = new Date();
  // Never the token or its hash.
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    email: r.email,
    state: inviteState(r, now),
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    createdBy: person(r.createdById),
    usedAt: r.usedAt?.toISOString() ?? null,
    usedBy: person(r.usedById),
    revokedAt: r.revokedAt?.toISOString() ?? null,
    revokedBy: person(r.revokedById),
  }));
}

/** The workspace's invites, newest first (at most 200): every state, so a client can show the open ones. */
export async function listInvites(workspaceId: string): Promise<InviteView[]> {
  const rows = await db.select().from(workspaceInvites)
    .where(eq(workspaceInvites.workspaceId, workspaceId))
    .orderBy(desc(workspaceInvites.createdAt))
    .limit(200);
  return viewsOf(rows);
}

/** Revokes an open (or expired) invite of this workspace. 404 when there is none; 409 when it was used. */
export async function revokeInvite(workspaceId: string, inviteId: string, byUserId: string): Promise<InviteView> {
  if (!UUID.test(inviteId)) throw inviteNotFound();
  const row = await db.transaction(async (tx) => {
    const [revoked] = await tx.update(workspaceInvites)
      .set({ revokedAt: new Date(), revokedById: byUserId })
      .where(and(eq(workspaceInvites.id, inviteId), eq(workspaceInvites.workspaceId, workspaceId), isNull(workspaceInvites.revokedAt), isNull(workspaceInvites.usedAt)))
      .returning();
    if (!revoked) {
      const existing = await tx.query.workspaceInvites.findFirst({ where: and(eq(workspaceInvites.id, inviteId), eq(workspaceInvites.workspaceId, workspaceId)) });
      if (existing?.usedAt && !existing.revokedAt) throw inviteUsed();
      throw inviteNotFound();
    }
    await audit(tx, revoked, byUserId, 'invite.revoked', { role: revoked.role });
    return revoked;
  });
  const [view] = await viewsOf([row]);
  return view;
}

// MARK: - Looking at and using a link

export interface InvitePreview {
  workspace: { id: string; name: string };
  role: string;
  invitedBy: { name: string };
  expiresAt: string;
  /** The locked address, or null: anybody with the link. */
  email: string | null;
}

/** What a link is for, without using it. The same errors as a use. */
export async function previewInvite(token: string): Promise<InvitePreview> {
  const row = await rowOfToken(db, token);
  const refusal = await refusalOf(db, row, new Date());
  if (refusal) throw refusal;
  const [workspace] = await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.id, row!.workspaceId));
  const [maker] = await db.select({ name: users.name }).from(users).where(eq(users.id, row!.createdById));
  return {
    workspace: { id: workspace.id, name: workspace.name },
    role: row!.role,
    invitedBy: { name: maker?.name ?? '' },
    expiresAt: row!.expiresAt.toISOString(),
    email: row!.email,
  };
}

export interface ClaimedInvite { inviteId: string; workspace: { id: string; name: string }; role: string; memberId: string }

/**
 * Uses the invite for `user` INSIDE `tx`, and makes the membership in the same transaction:
 * the claim (`UPDATE … WHERE used_at IS NULL … RETURNING`), the address check, the maker's
 * right, the membership and the audit row. Any refusal throws, and the caller's transaction
 * rolls back with it: the invite stays unused.
 */
export async function claimInvite(tx: Tx, token: string, user: { id: string; email: string }, via: 'register' | 'accept'): Promise<ClaimedInvite> {
  const now = new Date();
  const hash = token && token.length <= INVITE_TOKEN_MAX_LENGTH ? inviteTokenHash(token) : '';
  const [row] = hash ? await tx.update(workspaceInvites)
    .set({ usedAt: now, usedById: user.id })
    .where(and(
      eq(workspaceInvites.tokenHash, hash),
      isNull(workspaceInvites.usedAt),
      isNull(workspaceInvites.revokedAt),
      gt(workspaceInvites.expiresAt, now),
    ))
    .returning() : [];
  if (!row) {
    // Not ours: say why (it was never ours, someone else's use came first, or it ran out).
    throw (await refusalOf(tx, await rowOfToken(tx, token), now)) ?? inviteUsed();
  }
  if (!(await makerStillMay(tx, row))) throw inviteNotFound();
  if (row.email && row.email !== normalizeEmail(user.email)) {
    throw new HttpError(403, 'This invite link is for another email address', 'invite_email_mismatch');
  }
  const existing = await tx.query.workspaceMembers.findFirst({
    where: and(eq(workspaceMembers.workspaceId, row.workspaceId), eq(workspaceMembers.userId, user.id)),
  });
  if (existing) throw new HttpError(409, 'You are a member of this workspace already', 'already_member');
  const [member] = await tx.insert(workspaceMembers).values({ workspaceId: row.workspaceId, userId: user.id, role: row.role }).returning();
  await audit(tx, row, user.id, 'invite.used', { role: row.role, createdById: row.createdById, via });
  const [workspace] = await tx.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.id, row.workspaceId));
  return { inviteId: row.id, workspace, role: row.role, memberId: member.id };
}

/** `claimInvite` in a transaction of its own: an account that exists accepts. */
export async function acceptInvite(token: string, user: { id: string; email: string }): Promise<ClaimedInvite> {
  return db.transaction((tx) => claimInvite(tx, token, user, 'accept'));
}
