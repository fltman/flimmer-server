import { Router, type Response } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../middleware/auth.js';
import { eq } from 'drizzle-orm';
import { comfyuiBridge } from '../services/comfyui/bridge.js';
import path from 'path';
import { saveImageBuffer } from '../lib/save-image.js';
import { mediaCaller, readOwnMedia } from '../lib/own-media.js';
import { HttpError, errorBody, fail, failUnexpected, failWith } from '../lib/http-errors.js';
import { contentTypeOf } from '../services/safe-media.js';
import { UPLOADS_DIR } from '../services/file-download.js';
import { generateImageThumbnail } from '../services/thumbnails.js';
import { db } from '../db/index.js';
import { assets, users, workspaceMembers } from '../db/schema.js';
import { STANDALONE } from '../lib/runtime.js';

import { clientMessage } from '../lib/client-errors.js';
import { serverAdminRefusal } from '../services/server-admin.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';
const router = Router();
router.use(requireAuth);

// Connect to ComfyUI
const connectSchema = z.object({
  url: z.string().url().optional(),
});

/**
 * WHO MAY CHANGE THE BRIDGE. The bridge is one, shared by every user of the server, and
 * pointing it somewhere makes the server open a WebSocket and send HTTP requests there. So
 * only a SERVER ADMINISTRATOR may connect or disconnect it through the API: a user whose
 * e-mail address is in `SERVER_ADMIN_EMAILS`. When that variable is not set, NOBODY may through
 * the API, and the bridge is what the server's environment says (`COMFYUI_WS_URL`, connected
 * at startup and reconnected when it drops). Being owner or admin of a workspace is not
 * enough: every user owns a personal workspace, so that would be everyone.
 *
 * Local mode (the Flimmer app on one Mac): the single local owner is the operator, and may.
 *
 * The target host is limited by `COMFYUI_ALLOWED_HOSTS` for an administrator too.
 */
export type BridgeChangeRefusal = 'not_server_admin' | 'no_server_admins';

/** Null when the user may change the bridge; otherwise why not (services/server-admin.ts). */
export const bridgeChangeRefusal: (userId: string) => Promise<BridgeChangeRefusal | null> = serverAdminRefusal;

const REFUSAL_TEXT: Record<BridgeChangeRefusal, string> = {
  not_server_admin: 'Only a server administrator (SERVER_ADMIN_EMAILS) may change the ComfyUI connection.',
  no_server_admins: 'SERVER_ADMIN_EMAILS is not set, so the ComfyUI connection cannot be changed through the API. It is set in the server\'s environment (COMFYUI_WS_URL).',
};

/** 403 `server_admin_required` unless the caller may change the bridge. */
async function refuseBridgeChange(userId: string, res: Response): Promise<boolean> {
  const refusal = await bridgeChangeRefusal(userId);
  if (!refusal) return false;
  fail(res, 403, 'server_admin_required', REFUSAL_TEXT[refusal], { reason: refusal });
  return true;
}

/** Hosts the bridge may connect to (env COMFYUI_ALLOWED_HOSTS, default local machine). */
function allowedComfyHost(url: string): boolean {
  const allowed = (process.env.COMFYUI_ALLOWED_HOSTS || 'localhost,127.0.0.1,::1')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  try {
    const u = new URL(url);
    return (u.protocol === 'ws:' || u.protocol === 'wss:') && allowed.includes(u.hostname.replace(/^\[|\]$/g, '').toLowerCase());
  } catch {
    return false;
  }
}

async function callerWorkspaces(userId: string): Promise<Set<string>> {
  const rows = await db.select({ id: workspaceMembers.workspaceId }).from(workspaceMembers).where(eq(workspaceMembers.userId, userId));
  return new Set(rows.map((r) => r.id));
}

declareBody('POST', '/comfyui/connect', connectSchema);
router.post('/comfyui/connect', async (req, res) => {
  try {
    const { url } = connectSchema.parse(req.body);
    if (await refuseBridgeChange(req.user!.userId, res)) return;
    if (url && !allowedComfyHost(url)) {
      fail(res, 400, 'comfyui_host_not_allowed', 'ComfyUI host is not allowed (set COMFYUI_ALLOWED_HOSTS)');
      return;
    }
    await comfyuiBridge.connect(url);
    res.json({ data: comfyuiBridge.getStatus() });
  } catch (err) {
    fail(res, 500, 'internal_error', `Failed to connect: ${clientMessage(err)}`);
  }
});

// Disconnect from ComfyUI
declareBody('POST', '/comfyui/disconnect', NO_BODY);
router.post('/comfyui/disconnect', async (req, res) => {
  if (await refuseBridgeChange(req.user!.userId, res)) return;
  comfyuiBridge.disconnect();
  res.json({ data: comfyuiBridge.getStatus() });
});

// Get status. `canChange` and `changeRefusal` say whether THIS user may connect or disconnect
// the bridge, so that a client shows the control only to someone who can use it.
router.get('/comfyui/status', async (req, res) => {
  try {
    const changeRefusal = await bridgeChangeRefusal(req.user!.userId);
    res.json({ data: { ...comfyuiBridge.getStatus(), canChange: changeRefusal === null, changeRefusal } });
  } catch (err) {
    failUnexpected(res, err);
  }
});

// Send a canvas image to ComfyUI for processing
const sendSchema = z.object({
  imageUrl: z.string().min(1),
  nodeId: z.string().min(1),
  workspaceId: z.string().uuid(),
  workflowId: z.string().optional(),
  workflowJson: z.record(z.unknown()).optional(),
});

declareBody('POST', '/comfyui/send', sendSchema);
router.post('/comfyui/send', async (req, res) => {
  try {
    const { imageUrl, nodeId, workspaceId, workflowId, workflowJson } = sendSchema.parse(req.body);
    // One of the caller's own uploads, read from disk and given to ComfyUI as bytes: ComfyUI
    // is never handed an address a client chose. 404 `not_found` otherwise (lib/own-media.ts),
    // whether or not ComfyUI is connected.
    const picture = await readOwnMedia(imageUrl, 'imageUrl', mediaCaller(req));
    if (!comfyuiBridge.connected) {
      fail(res, 400, 'comfyui_not_connected', 'ComfyUI is not connected');
      return;
    }

    // Resolve workflow: either by ID from saved workflows, directly provided JSON, or default
    let resolvedWorkflow: Record<string, unknown> | undefined;
    if (workflowId) {
      const saved = comfyuiBridge.getWorkflow(workflowId);
      if (!saved || saved.workspaceId !== workspaceId) {
        fail(res, 404, 'not_found', `Workflow '${workflowId}' not found`, { what: 'workflow' });
        return;
      }
      resolvedWorkflow = saved.workflow;
    } else if (workflowJson) {
      resolvedWorkflow = workflowJson;
    }

    const result = await comfyuiBridge.sendToComfyUI(
      { data: picture.data, filename: `flimmer-${path.basename(picture.file)}`, contentType: contentTypeOf(picture.file) },
      nodeId, workspaceId, resolvedWorkflow,
    );
    res.json({ data: { promptId: result.prompt_id, number: result.number } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { failWith(res, err.status, errorBody(err)); return; }
    failUnexpected(res, err);
  }
});

/**
 * Queue a workflow: raw ComfyUI workflow JSON, passed on as it is (and `workflowJson` in
 * `/comfyui/send`, and a saved workflow, likewise). WHAT THAT IS: whoever may call this can
 * make the operator's ComfyUI do anything ComfyUI can do. A workflow names the nodes to run,
 * and ComfyUI's nodes (the built-in ones and whatever custom nodes are installed) load files
 * by path, fetch addresses, write files and, with some custom nodes, run code. The server does
 * not, and cannot, tell a harmless workflow from one that reads ComfyUI's disk or fetches an
 * address on ComfyUI's network: that would mean knowing every node. So the two limits are
 * WHO (the policy: owner, admin or editor of the workspace; a viewer is refused, see
 * policy.ts and test/client-addresses-db.test.ts) and WHERE COMFYUI STANDS (the operator's
 * choice: on a machine and network where that is acceptable). README, "ComfyUI".
 */
const queueSchema = z.object({
  workflow: z.record(z.unknown()),
  workspaceId: z.string().uuid(),
});

declareBody('POST', '/comfyui/queue', queueSchema);
router.post('/comfyui/queue', async (req, res) => {
  try {
    if (!comfyuiBridge.connected) {
      fail(res, 400, 'comfyui_not_connected', 'ComfyUI is not connected');
      return;
    }
    const { workflow, workspaceId } = queueSchema.parse(req.body);
    const result = await comfyuiBridge.queuePrompt(workflow, workspaceId);
    res.json({ data: result });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    failUnexpected(res, err);
  }
});

// Get history for a prompt
router.get('/comfyui/history/:promptId', async (req, res) => {
  try {
    if (!comfyuiBridge.connected) {
      fail(res, 400, 'comfyui_not_connected', 'ComfyUI is not connected');
      return;
    }
    const owner = comfyuiBridge.getPromptWorkspace(String(req.params.promptId));
    if (!owner || !(await callerWorkspaces(req.user!.userId)).has(owner)) {
      fail(res, 404, 'not_found', 'Prompt not found in history', { what: 'prompt' });
      return;
    }
    const entry = await comfyuiBridge.getHistory(String(req.params.promptId));
    if (!entry) {
      fail(res, 404, 'not_found', 'Prompt not found in history', { what: 'prompt' });
      return;
    }
    res.json({ data: entry });
  } catch (err) {
    failUnexpected(res, err);
  }
});

// ---- Saved Workflows ----

// List saved workflows
router.get('/comfyui/workflows', (req, res) => {
  res.json({ data: comfyuiBridge.getWorkflows(String(req.query.workspaceId ?? '')) });
});

// Save a workflow
const saveWorkflowSchema = z.object({
  id: z.string().optional(),
  workspaceId: z.string().uuid(),
  name: z.string().min(1).max(200),
  description: z.string().max(1000).default(''),
  workflow: z.record(z.unknown()),
});

declareBody('POST', '/comfyui/workflows', saveWorkflowSchema);
router.post('/comfyui/workflows', (req, res) => {
  try {
    const body = saveWorkflowSchema.parse(req.body);
    const id = body.id || uuidv4();
    const existing = comfyuiBridge.getWorkflow(id);
    if (existing && existing.workspaceId !== body.workspaceId) {
      fail(res, 409, 'already_exists', 'Workflow id already in use', { what: 'workflow' });
      return;
    }
    const saved = comfyuiBridge.saveWorkflow({
      id,
      workspaceId: body.workspaceId,
      name: body.name,
      description: body.description,
      workflow: body.workflow,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    res.json({ data: saved });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    failUnexpected(res, err);
  }
});

// Delete a saved workflow
router.delete('/comfyui/workflows/:id', async (req, res) => {
  const wf = comfyuiBridge.getWorkflow(String(req.params.id));
  if (!wf || !(await callerWorkspaces(req.user!.userId)).has(wf.workspaceId)) {
    fail(res, 404, 'not_found', 'Workflow not found', { what: 'workflow' });
    return;
  }
  const deleted = comfyuiBridge.deleteWorkflow(String(req.params.id));
  if (!deleted) {
    fail(res, 404, 'not_found', 'Workflow not found', { what: 'workflow' });
    return;
  }
  res.json({ data: { deleted: true } });
});

// Import generated images from ComfyUI into workspace assets
const importSchema = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
});

declareBody('POST', '/comfyui/import/:promptId', importSchema);
router.post('/comfyui/import/:promptId', async (req, res) => {
  try {
    if (!comfyuiBridge.connected) {
      fail(res, 400, 'comfyui_not_connected', 'ComfyUI is not connected');
      return;
    }

    const { workspaceId, projectId } = importSchema.parse(req.body);
    const userId = req.user!.userId;
    const { promptId } = req.params;

    if (comfyuiBridge.getPromptWorkspace(String(promptId)) !== workspaceId) {
      fail(res, 404, 'not_found', 'Prompt not found in history', { what: 'prompt' });
      return;
    }
    const entry = await comfyuiBridge.getHistory(String(promptId));
    if (!entry) {
      fail(res, 404, 'not_found', 'Prompt not found in history', { what: 'prompt' });
      return;
    }

    const importedAssets: Array<{ id: string; url: string; filename: string; width: number | null; height: number | null }> = [];

    // Walk all output nodes to find images
    for (const [nodeId, output] of Object.entries(entry.outputs)) {
      if (!output.images) continue;

      for (const img of output.images) {
        const imageBuffer = await comfyuiBridge.getImage(img.filename, img.subfolder, img.type);
        const filename = `comfyui-${promptId}-${nodeId}-${img.filename}`;

        // Save to /uploads/generated (like other generated media) instead of a data URL in
        // the database. The format comes from the image itself, not ComfyUI's filename.
        const assetId = uuidv4();
        const saved = await saveImageBuffer(imageBuffer, UPLOADS_DIR, 'comfyui', assetId);
        if (!saved) continue;
        const thumbnailUrl = await generateImageThumbnail(saved.filePath, assetId);

        const [asset] = await db.insert(assets).values({
          id: assetId,
          workspaceId,
          projectId: projectId ?? null,
          type: 'image',
          url: `/uploads/generated/${saved.fileName}`,
          thumbnailUrl,
          filename,
          mimeType: saved.mimeType,
          fileSize: imageBuffer.length,
          width: saved.width,
          height: saved.height,
          metadata: {
            source: 'comfyui',
            promptId,
            nodeId,
            originalFilename: img.filename,
          },
          createdById: userId,
        }).returning();

        importedAssets.push({ id: asset.id, url: asset.url, filename: asset.filename, width: asset.width, height: asset.height });
      }
    }

    res.json({ data: { imported: importedAssets.length, assets: importedAssets } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    failUnexpected(res, err);
  }
});

export default router;
