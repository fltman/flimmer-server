/**
 * INVITE LINKS, made, listed and revoked by the workspace's owner and administrators (
 * lib/invites.ts, services/invites.ts, docs/api-reference.md "Invite links"). The policy
 * (policy.ts) lets only them through; the role check is made again here (`mayGrant`).
 *
 *   POST   /workspaces/:workspaceId/invites            { role, email?, expiresInHours? }
 *          → 201 { data: invite, token }: the token is in this answer ONCE, and nowhere else
 *   GET    /workspaces/:workspaceId/invites            → { data: [invite] }, never a token
 *   DELETE /workspaces/:workspaceId/invites/:inviteId  → { data: invite } (revoked)
 */
import { Router } from 'express';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { workspaceMembers } from '../db/schema.js';
import { declareBody, validationAnswer } from '../lib/strict-body.js';
import { fail, failWith, HttpError, errorBody } from '../lib/http-errors.js';
import { INVITE_MAX_HOURS, isInviteRole } from '../lib/invites.js';
import { createInvite, listInvites, revokeInvite } from '../services/invites.js';

const router = Router();

const createBody = z.object({
  role: z.enum(['owner', 'admin', 'editor', 'viewer']),
  email: z.string().trim().email().max(320).nullable().optional(),
  expiresInHours: z.number().int().min(1).max(INVITE_MAX_HOURS).optional(),
}).strict();
declareBody('POST', '/workspaces/:workspaceId/invites', createBody);

function answerError(res: Parameters<typeof fail>[0], err: unknown, what: string): void {
  if (err instanceof z.ZodError) { failWith(res, 400, validationAnswer(err)); return; }
  if (err instanceof HttpError) { failWith(res, err.status, errorBody(err)); return; }
  console.error(`${what} error:`, err instanceof Error ? err.message : 'unknown');
  fail(res, 500, 'internal_error', 'Internal server error');
}

async function roleOf(workspaceId: string, userId: string): Promise<string | null> {
  const member = await db.query.workspaceMembers.findFirst({
    where: and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
  });
  return member?.role ?? null;
}

router.post('/workspaces/:workspaceId/invites', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const body = createBody.parse(req.body);
    if (!isInviteRole(body.role)) {
      fail(res, 400, 'invite_role_not_allowed', 'An invite gives the role editor or viewer, never admin or owner');
      return;
    }
    const made = await createInvite({
      workspaceId,
      makerId: req.user!.userId,
      makerRole: (await roleOf(workspaceId, req.user!.userId)) ?? '',
      role: body.role,
      email: body.email ?? null,
      hours: body.expiresInHours,
    });
    res.status(201).json({ data: made.invite, token: made.token });
  } catch (err) {
    answerError(res, err, 'Create invite');
  }
});

router.get('/workspaces/:workspaceId/invites', async (req, res) => {
  try {
    res.json({ data: await listInvites(req.params.workspaceId) });
  } catch (err) {
    answerError(res, err, 'List invites');
  }
});

router.delete('/workspaces/:workspaceId/invites/:inviteId', async (req, res) => {
  try {
    res.json({ data: await revokeInvite(req.params.workspaceId, req.params.inviteId, req.user!.userId) });
  } catch (err) {
    answerError(res, err, 'Revoke invite');
  }
});

export default router;
