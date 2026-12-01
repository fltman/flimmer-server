/**
 * WHO RUNS THE SERVER, as far as the API can tell: a user whose e-mail address is in
 * `SERVER_ADMIN_EMAILS`. When that variable is not set, nobody is. Being owner or admin of a
 * workspace is not enough: every user owns a personal workspace, so that would be everyone.
 *
 * Local mode (the Flimmer app on one Mac): the single local owner is the operator.
 *
 * Used for what only the operator may do (changing the ComfyUI connection, routes/comfyui.ts)
 * and what only the operator may see (where on the server's disk a folder is, routes/psd-link.ts).
 */
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { STANDALONE } from '../lib/runtime.js';

import { serverAdmins } from '../lib/server-admin-emails.js';

/** The configured administrators' e-mail addresses, lower case (lib/server-admin-emails.ts). */
export { serverAdmins };

/** Null when the user is the server's operator; otherwise why not. */
export async function serverAdminRefusal(userId: string): Promise<'not_server_admin' | 'no_server_admins' | null> {
  if (STANDALONE) return null;
  const admins = serverAdmins();
  if (admins.length === 0) return 'no_server_admins';
  const user = await db.query.users.findFirst({ where: eq(users.id, userId), columns: { email: true } });
  return user && admins.includes(user.email.toLowerCase()) ? null : 'not_server_admin';
}

/** Whether the user is the server's operator (an administrator, or the local owner). */
export async function isServerOperator(userId: string): Promise<boolean> {
  return (await serverAdminRefusal(userId)) === null;
}
