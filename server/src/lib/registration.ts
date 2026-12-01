/**
 * WHO MAY MAKE AN ACCOUNT through the API (`POST /api/auth/register`).
 *
 *   REGISTRATION=open     anybody who reaches the server may register
 *   REGISTRATION=closed   nobody may: 403 `registration_closed`; accounts are made on the server
 *                         with `npm run user:create` (src/cli/user-create.ts)
 *   unset                 closed when NODE_ENV=production, open otherwise (development, tests)
 *
 * Whatever the setting, an address in SERVER_ADMIN_EMAILS is never registered through the API
 * (403 `email_reserved`): the server's administrator is made with `npm run user:create
 * -- --server-admin`. Otherwise the first person to register that address would be the
 * server's administrator.
 *
 * An address is stored and looked up in lower case (`normalizeEmail`).
 */
import { serverAdmins } from './server-admin-emails.js';

export const REGISTRATION_VALUES = ['open', 'closed'] as const;
export type Registration = typeof REGISTRATION_VALUES[number];

/** The setting's value, or null when it is set to something else than open or closed. */
export function registrationSetting(env: Record<string, string | undefined> = process.env): Registration | null {
  const raw = (env.REGISTRATION ?? '').trim().toLowerCase();
  if (!raw) return (env.NODE_ENV ?? '').trim() === 'production' ? 'closed' : 'open';
  return (REGISTRATION_VALUES as readonly string[]).includes(raw) ? raw as Registration : null;
}

/** Whether `POST /api/auth/register` makes accounts. A value the check at start refused counts as closed. */
export function registrationOpen(env: Record<string, string | undefined> = process.env): boolean {
  return registrationSetting(env) === 'open';
}

/** An e-mail address as it is stored and compared: without the spaces around it, in lower case. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Whether the address is one of the server administrators' (SERVER_ADMIN_EMAILS). */
export function isServerAdminEmail(email: string, env: Record<string, string | undefined> = process.env): boolean {
  return serverAdmins(env).includes(normalizeEmail(email));
}
