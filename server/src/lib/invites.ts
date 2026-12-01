/**
 * INVITE LINKS TO A WORKSPACE: the rules that need no database. The routes are
 * routes/invites.ts (the workspace's owner and administrators make, list and revoke them) and
 * routes/invite-links.ts (the link is looked at and used), the transaction services/invites.ts.
 *
 *   THE TOKEN   32 bytes from the operating system's CSPRNG (`randomBytes`), 256 bits, written
 *               as base64url (43 characters). Only its SHA-256 (hex) is stored; the token is
 *               in the answer that made the invite, once, and in no log, no audit row and no
 *               other answer.
 *   THE ROLE    editor or viewer, never admin or owner (and the table's CHECK says the same).
 *               Whoever makes it must be the workspace's owner or an administrator, and must
 *               have at least the role the invite gives (`mayGrant`). The maker must still be
 *               one when the link is used, or the invite does not work (404 invite_not_found).
 *   EXPIRY      7 days unless a shorter time is asked for (1 to 168 hours).
 *   ONE USE     `used_at` is set by `UPDATE … WHERE used_at IS NULL … RETURNING` in the same
 *               transaction that makes the membership: of two at once only one gets the row.
 *   AN ADDRESS  optional: then only an account with that address (compared in lower case) may
 *               use it.
 */
import { createHash, randomBytes } from 'node:crypto';

export const INVITE_ROLES = ['editor', 'viewer'] as const;
export type InviteRole = typeof INVITE_ROLES[number];
export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'viewer';

/** Bytes of randomness in a token: 256 bits. */
export const INVITE_TOKEN_BYTES = 32;
export const INVITE_DEFAULT_HOURS = 7 * 24;
export const INVITE_MAX_HOURS = INVITE_DEFAULT_HOURS;
/** A token is never longer than this; anything longer is not looked up at all. */
export const INVITE_TOKEN_MAX_LENGTH = 200;

const RANK: Record<WorkspaceRole, number> = { viewer: 1, editor: 2, admin: 3, owner: 4 };

export function isInviteRole(role: unknown): role is InviteRole {
  return (INVITE_ROLES as readonly unknown[]).includes(role);
}

/** Whether a member with `makerRole` may make an invite that gives `inviteRole`. */
export function mayGrant(makerRole: string | null | undefined, inviteRole: string): boolean {
  if (makerRole !== 'owner' && makerRole !== 'admin') return false;
  if (!isInviteRole(inviteRole)) return false;
  return RANK[makerRole] >= RANK[inviteRole];
}

/** A new token: 256 bits from the CSPRNG, base64url. */
export function newInviteToken(): string {
  return randomBytes(INVITE_TOKEN_BYTES).toString('base64url');
}

/** What is stored of a token: its SHA-256, as hex. */
export function inviteTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** When an invite made at `now` for `hours` (default 7 days) runs out. */
export function inviteExpiry(now: Date, hours: number = INVITE_DEFAULT_HOURS): Date {
  return new Date(now.getTime() + hours * 60 * 60 * 1000);
}

export type InviteState = 'open' | 'used' | 'expired' | 'revoked';

/** An invite's state at `now`. A revoked one is revoked whatever else is true of it. */
export function inviteState(row: { usedAt: Date | null; revokedAt: Date | null; expiresAt: Date }, now = new Date()): InviteState {
  if (row.revokedAt) return 'revoked';
  if (row.usedAt) return 'used';
  if (row.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'open';
}
