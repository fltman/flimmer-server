/**
 * MAKING AN ACCOUNT: the user, and the personal workspace every account gets with the user as
 * its owner. One place for `POST /api/auth/register` (routes/auth.ts) and `npm run
 * user:create` on the server (src/cli/user-create.ts).
 *
 * The address is stored in lower case (lib/registration.ts `normalizeEmail`), and an account
 * whose address differs only in case from one made before (when it was not lowered) counts as
 * the same: `findAccountByEmail` compares in lower case.
 */
import bcrypt from 'bcrypt';
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users, workspaces, workspaceMembers } from '../db/schema.js';
import { defaultWorkspaceName } from '../lib/workspace-name.js';
import { normalizeEmail } from '../lib/registration.js';

export const PASSWORD_MIN_LENGTH = 8;
/** The bcrypt cost of an account's password hash (and of the stand-in a sign-in without an account is compared with). */
export const BCRYPT_COST = 12;
const BCRYPT_ROUNDS = BCRYPT_COST;

export class EmailTakenError extends Error {
  readonly code = 'email_taken';
  constructor() { super('Email already registered'); this.name = 'EmailTakenError'; }
}

/** The account with this address, compared in lower case. */
export async function findAccountByEmail(email: string) {
  const lowered = normalizeEmail(email);
  return db.query.users.findFirst({ where: sql`lower(${users.email}) = ${lowered}` });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Makes the account and its workspace in one transaction. Throws `EmailTakenError` when the
 * address has one. `alsoInTransaction` runs in the same transaction after the account is made
 * (an invite link's claim, services/invites.ts): when it throws, no account is made.
 */
export async function createAccount<T = undefined>(input: { email: string; password: string; name: string; lang?: unknown; alsoInTransaction?: (tx: Tx, user: typeof users.$inferSelect) => Promise<T> }) {
  const email = normalizeEmail(input.email);
  if (await findAccountByEmail(email)) throw new EmailTakenError();
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
  try {
    return await db.transaction(async (tx) => {
      const [user] = await tx.insert(users).values({ email, passwordHash, name: input.name }).returning();
      const slug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      const [workspace] = await tx.insert(workspaces).values({
        name: defaultWorkspaceName(input.name, input.lang),
        slug: `${slug}-${user.id.slice(0, 8)}`,
        ownerId: user.id,
      }).returning();
      await tx.insert(workspaceMembers).values({ workspaceId: workspace.id, userId: user.id, role: 'owner' });
      const also = input.alsoInTransaction ? await input.alsoInTransaction(tx, user) : undefined;
      return { user, workspace, also };
    });
  } catch (err) {
    // Two at once: the unique index on users.email decides.
    if ((err as { code?: string; cause?: { code?: string } })?.code === '23505' || (err as { cause?: { code?: string } })?.cause?.code === '23505') {
      throw new EmailTakenError();
    }
    throw err;
  }
}

