/**
 * The local owner: the one user of a standalone Flimmer. Created on first start together
 * with a workspace. It has no password (the stored hash matches nothing) and no real e-mail;
 * the app gets its session from `POST /local/session` with the one-time secret instead.
 */
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users, workspaces, workspaceMembers } from '../db/schema.js';
import { defaultWorkspaceName } from '../lib/workspace-name.js';
import { LOCAL_OWNER_EMAIL } from './protocol.js';

/** Not a bcrypt hash, so no password can ever match it. */
const NO_PASSWORD = '!local-no-password';

export async function ensureLocalOwner(opts: { name?: string; lang?: string } = {}): Promise<{ user: typeof users.$inferSelect; created: boolean }> {
  const existing = await db.query.users.findFirst({ where: eq(users.email, LOCAL_OWNER_EMAIL) });
  if (existing) return { user: existing, created: false };
  const name = opts.name?.trim() || (opts.lang === 'sv' ? 'Jag' : 'Me');
  const user = await db.transaction(async (tx) => {
    const [user] = await tx.insert(users).values({ email: LOCAL_OWNER_EMAIL, passwordHash: NO_PASSWORD, name }).returning();
    const [workspace] = await tx.insert(workspaces).values({
      name: defaultWorkspaceName(name, opts.lang),
      slug: `local-${user.id.slice(0, 8)}`,
      ownerId: user.id,
    }).returning();
    await tx.insert(workspaceMembers).values({ workspaceId: workspace.id, userId: user.id, role: 'owner' });
    return user;
  });
  return { user, created: true };
}
