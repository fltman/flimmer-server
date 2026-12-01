/**
 * AN INVITE LINK, looked at and used ( lib/invites.ts, services/invites.ts,
 * docs/api-reference.md "Invite links"). Mounted at /api/invites before the policy: the preview
 * needs no session, the acceptance its own (`requireAuth`).
 *
 *   POST /api/invites/preview { token }  → { data: { workspace, role, invitedBy, expiresAt, email } }
 *   POST /api/invites/accept  { token }  → { data: { workspace, role, memberId } }, signed in
 *
 * A new account uses its link through `POST /api/auth/register` with `inviteToken` (auth.ts).
 * The token is only ever in a body (never the path or the query string) and is never logged.
 * Both routes are limited like registration (lib/attempt-limit.ts).
 *
 * Errors: 404 invite_not_found (not known, or revoked: the same answer), 410 invite_expired,
 * 409 invite_used, 403 invite_email_mismatch (accept: the link is for another address), 409
 * already_member (accept).
 */
import { Router } from 'express';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { declareBody, validationAnswer } from '../lib/strict-body.js';
import { fail, failWith, HttpError, errorBody } from '../lib/http-errors.js';
import { BUCKETS, countAttempt, refuseTooMany, senderOf, waitFor, type Counted } from '../lib/attempt-limit.js';
import { INVITE_TOKEN_MAX_LENGTH } from '../lib/invites.js';
import { acceptInvite, previewInvite } from '../services/invites.js';

const router = Router();

const tokenBody = z.object({ token: z.string().min(1).max(INVITE_TOKEN_MAX_LENGTH) }).strict();
declareBody('POST', '/invites/preview', tokenBody, { public: true });
declareBody('POST', '/invites/accept', tokenBody, { public: true });

function answerError(res: Parameters<typeof fail>[0], err: unknown, what: string): void {
  if (err instanceof z.ZodError) { failWith(res, 400, validationAnswer(err)); return; }
  if (err instanceof HttpError) { failWith(res, err.status, errorBody(err)); return; }
  // The message only: an error could carry the statement and its parameters.
  console.error(`${what} error:`, err instanceof Error ? err.message : 'unknown');
  fail(res, 500, 'internal_error', 'Internal server error');
}

/**
 * THE LIMIT, the same for looking at a link and using it: every preview and every accept from
 * one sender count together in one bucket (`BUCKETS.inviteSender`, 20 an hour), so whichever
 * of the two uses it up, the other is refused too, with the same 429. An accept is also counted
 * per account (`BUCKETS.inviteAccount`): a preview has no session, so only the sender counts.
 */
const perSender = (req: Parameters<typeof senderOf>[0]): Counted => [BUCKETS.inviteSender, senderOf(req)];

/** Counts the attempt; true when it was refused with 429. */
function limited(res: Parameters<typeof fail>[0], counted: Counted[]): boolean {
  const wait = waitFor(counted);
  if (wait) { refuseTooMany(res as any, wait, 'Too many invite attempts. Please try again later.'); return true; }
  countAttempt(counted);
  return false;
}

router.post('/preview', async (req, res) => {
  try {
    if (limited(res, [perSender(req)])) return;
    const { token } = tokenBody.parse(req.body);
    res.json({ data: await previewInvite(token) });
  } catch (err) {
    answerError(res, err, 'Invite preview');
  }
});

router.post('/accept', requireAuth, async (req, res) => {
  try {
    if (limited(res, [perSender(req), [BUCKETS.inviteAccount, req.user!.userId]])) return;
    const { token } = tokenBody.parse(req.body);
    const user = await db.query.users.findFirst({ where: eq(users.id, req.user!.userId) });
    if (!user) { fail(res, 401, 'unauthenticated', 'User not found'); return; }
    const claimed = await acceptInvite(token, { id: user.id, email: user.email });
    res.json({ data: { workspace: claimed.workspace, role: claimed.role, memberId: claimed.memberId } });
  } catch (err) {
    answerError(res, err, 'Invite accept');
  }
});

export default router;
