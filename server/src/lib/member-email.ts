/**
 * Who is given other members' e-mail addresses.
 *
 * A member list says who is in the workspace or the project: the name, the role, the avatar.
 * The ADDRESS is what an administrator needs to invite and remove people, and nobody else: a
 * reader or an editor sees names. Everyone still gets their own address in their own row.
 *
 * - A workspace list (`GET /workspaces/:id/settings`, the activity log, the per-user costs and
 *   analytics): the workspace's owner and its administrators.
 * - A project list (`GET /projects/:id/members`): the project's owner, and the workspace's
 *   owner and administrators.
 *
 * An address that is not given is LEFT OUT of the answer (no key), never an empty string.
 */
export function seesMemberEmails(workspaceRole: string | null | undefined, projectRole?: string | null): boolean {
  return workspaceRole === 'owner' || workspaceRole === 'admin' || projectRole === 'owner';
}

/** `email` for the caller's own row and for someone who sees addresses; otherwise undefined. */
export function emailFor(sees: boolean, callerId: string, rowUserId: string | null | undefined, email: string | null | undefined): string | undefined {
  return (sees || (rowUserId != null && rowUserId === callerId)) && email ? email : undefined;
}
