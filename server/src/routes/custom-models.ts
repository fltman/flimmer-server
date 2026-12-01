import { maskKeyFor } from '../lib/key-mask.js';
import { Router } from 'express';
import { z } from 'zod';
import { validationAnswer } from '../lib/strict-body.js';
import { createCustomModel, deleteCustomModel, listCustomModels, type CustomModelInfo, type ReadSecret } from '../services/secret-store.js';
import { KEY_IS_SET } from '../lib/key-mask.js';
import { errorName, isSealed } from '../lib/secret-box.js';
import { requireAuth } from '../middleware/auth.js';
import { workspaceRole } from '../services/access.js';
import { checkOutboundAddress } from '../lib/outbound-address.js';
import { HttpError, errorBody, fail, failWith } from '../lib/http-errors.js';
import { declareBody } from '../lib/strict-body.js';

async function isWorkspaceAdmin(workspaceId: string, userId: string) {
  const role = await workspaceRole(workspaceId, userId);
  return role === 'owner' || role === 'admin';
}

const router = Router();
router.use(requireAuth);

/**
 * `role`: the caller's role in the workspace. A reader sees that a key is set and nothing of
 * it, and NOT the address the model is called at (`baseUrl` is left out): where a workspace
 * sends its prompts, often a private machine, is for those who can generate with it.
 */
function toPublic(row: CustomModelInfo & { key: ReadSecret }, role: string | null = 'owner') {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    modelId: row.modelId,
    baseUrl: role === 'owner' || role === 'admin' || role === 'editor' ? row.baseUrl : undefined,
    // A key that cannot be read (sealed with another encryption key) is shown as set, with
    // `keyProblem`; one the model does not have (local mode, before the app handed it over) as null.
    apiKeyMasked: 'unreadable' in row.key ? KEY_IS_SET : row.key.value ? maskKeyFor(role, row.key.value) : null,
    ...('unreadable' in row.key ? { keyProblem: row.key.unreadable.reason } : {}),
    type: row.type,
    createdAt: row.createdAt,
  };
}

// List custom models for a workspace
router.get('/workspaces/:workspaceId/custom-models', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const rows = await listCustomModels(workspaceId);
    const role = await workspaceRole(workspaceId, req.user!.userId);
    res.json({ data: rows.map((row) => toPublic(row, role)) });
  } catch (err) {
    console.error('List custom models error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const createSchema = z.object({
  name: z.string().min(1).max(100),
  modelId: z.string().min(1).max(200),
  baseUrl: z.string().url(),
  apiKey: z.string().min(1).max(500),
  type: z.enum(['image']).default('image'),
}).strict();

// Register a custom model
declareBody('POST', '/workspaces/:workspaceId/custom-models', createSchema);
router.post('/workspaces/:workspaceId/custom-models', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    // The server calls a custom model's baseUrl with its key: workspace admins only.
    if (!(await isWorkspaceAdmin(String(workspaceId), req.user!.userId))) {
      fail(res, 403, 'admin_required', 'Admin access required');
      return;
    }
    const body = createSchema.parse(req.body);
    if (isSealed(body.apiKey.trim())) { fail(res, 400, 'invalid_request', 'That is not an API key: it is the stored form of an encrypted one'); return; }
    // The server will call this address: not its own machine or a private network unless the
    // operator allows it (lib/outbound-address.ts). 400 `endpoint_not_allowed`. Checked again
    // at every call, since what a name resolves to can change.
    await checkOutboundAddress(body.baseUrl);
    const row = await createCustomModel({ workspaceId, name: body.name, modelId: body.modelId, baseUrl: body.baseUrl, apiKey: body.apiKey, type: body.type });
    res.status(201).json({ data: toPublic(row) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    if (err instanceof HttpError) { failWith(res, err.status, errorBody(err)); return; }
    // Never the error itself: a database error can quote the values of the statement it failed on.
    console.error('Create custom model error:', errorName(err));
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Delete a custom model
router.delete('/workspaces/:workspaceId/custom-models/:id', async (req, res) => {
  try {
    if (!(await isWorkspaceAdmin(String(req.params.workspaceId), req.user!.userId))) {
      fail(res, 403, 'admin_required', 'Admin access required');
      return;
    }
    const { workspaceId, id } = req.params;
    if (!(await deleteCustomModel(workspaceId, id))) {
      fail(res, 404, 'not_found', 'Custom model not found', { what: 'custom_model' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete custom model error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
