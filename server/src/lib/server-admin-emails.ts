/**
 * The server administrators' e-mail addresses (`SERVER_ADMIN_EMAILS`, comma-separated), in lower
 * case. Pure: no database, so the check at start and the account routes can read it.
 * Who is an administrator is decided in services/server-admin.ts.
 */
export function serverAdmins(env: Record<string, string | undefined> = process.env): string[] {
  return (env.SERVER_ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}
