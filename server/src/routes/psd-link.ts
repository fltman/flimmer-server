import { Router } from 'express';
import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import {
  registerNodeWorkspace,
  unregisterNode,
  getWatchDir,
  isWatcherActive,
  getLinkedFiles,
} from '../services/psd-watcher.js';
import { requireAuth } from '../middleware/auth.js';
import { mediaCaller, readOwnMedia } from '../lib/own-media.js';
import { HttpError, errorBody, fail, failWith } from '../lib/http-errors.js';
import { db } from '../db/index.js';
import { workspaceMembers } from '../db/schema.js';
import { eq } from 'drizzle-orm';

import { isServerOperator } from '../services/server-admin.js';
import { declareBody } from '../lib/strict-body.js';
const router = Router();
router.use(requireAuth);

// ── POST /api/psd-link/send ──
// Downloads the canvas image to the watch directory using the nodeId as filename.
const sendSchema = z.object({
  // Used as a filename: canvas node ids only (no path separators or dots).
  nodeId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  imageUrl: z.string().min(1),
  workspaceId: z.string().uuid(),
});

declareBody('POST', '/psd-link/send', sendSchema);
router.post('/psd-link/send', async (req, res) => {
  const parsed = sendSchema.safeParse(req.body);
  if (!parsed.success) {
    return fail(res, 400, 'validation_failed', 'Validation failed', { details: parsed.error.flatten() });
  }

  const { nodeId, imageUrl, workspaceId } = parsed.data;
  const watchDir = getWatchDir();

  // Determine the extension from the source URL (default to .png)
  let ext = '.png';
  try {
    const urlPath = new URL(imageUrl, 'http://localhost').pathname;
    const sourceExt = path.extname(urlPath).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.psd'].includes(sourceExt)) {
      ext = sourceExt;
    }
  } catch {
    // keep default
  }

  const filename = `${nodeId}${ext}`;
  const destPath = path.join(watchDir, filename);

  try {
    // One of the caller's own uploads, read from disk. Nothing is fetched from an address a
    // client gives (the result ends up under the /uploads folder); anything else, another
    // workspace's file too, is 404 `not_found` and nothing is written (lib/own-media.ts).
    const media = await readOwnMedia(imageUrl, 'imageUrl', mediaCaller(req));
    fs.writeFileSync(destPath, media.data);

    // Register the node-workspace mapping so the watcher knows where to broadcast
    registerNodeWorkspace(nodeId, workspaceId);

    res.json({
      data: {
        nodeId,
        filename,
        // Where the file is on the server's disk: for whoever runs the server only.
        ...(await isServerOperator(req.user!.userId) ? { path: destPath } : {}),
        message: 'Image saved for Photoshop editing. Open the file, edit, and save to auto-update the canvas.',
      },
    });
  } catch (err) {
    if (err instanceof HttpError) { failWith(res, err.status, errorBody(err)); return; }
    console.error('PSD link send error:', err);
    fail(res, 500, 'internal_error', 'Failed to save image for Photoshop link');
  }
});

/** Workspaces the caller belongs to (linked files are listed/unlinked only within these). */
async function callerWorkspaces(userId: string): Promise<Set<string>> {
  const rows = await db.select({ id: workspaceMembers.workspaceId }).from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId));
  return new Set(rows.map((r) => r.id));
}

// ── GET /api/psd-link/status ──
router.get('/psd-link/status', async (req, res) => {
  const mine = await callerWorkspaces(req.user!.userId);
  res.json({
    data: {
      active: isWatcherActive(),
      // The watch folder's path on the server's disk is the operator's business: a server
      // administrator (`SERVER_ADMIN_EMAILS`) gets it, and in local mode the one local owner
      // (it is their own Mac). Everyone else gets the answer without it.
      ...(await isServerOperator(req.user!.userId) ? { watchDir: getWatchDir() } : {}),
      linkedFiles: getLinkedFiles().filter((f) => mine.has(f.workspaceId)),
    },
  });
});

// ── DELETE /api/psd-link/:nodeId ──
router.delete('/psd-link/:nodeId', async (req, res) => {
  const nodeId = String(req.params.nodeId);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(nodeId)) {
    fail(res, 400, 'invalid_request', 'Invalid node id');
    return;
  }
  const found = getLinkedFiles().find((f) => f.nodeId === nodeId);
  const mine = await callerWorkspaces(req.user!.userId);
  // A link in a workspace the caller is not in is not there for them: the same 404 as a node
  // that was never linked, byte for byte (the policy lets both through).
  const link = found && mine.has(found.workspaceId) ? found : undefined;
  if (!link) {
    fail(res, 404, 'not_found', 'Not linked', { what: 'link' });
    return;
  }
  const watchDir = getWatchDir();

  // Find and remove the file
  try {
    const entries = fs.readdirSync(watchDir);
    const match = entries.find((f) => {
      const ext = path.extname(f);
      return path.basename(f, ext) === nodeId;
    });

    if (match) {
      fs.unlinkSync(path.join(watchDir, match));
    }
  } catch {
    // File may already be gone
  }

  unregisterNode(nodeId);

  res.json({ data: { nodeId, unlinked: true } });
});

export default router;
