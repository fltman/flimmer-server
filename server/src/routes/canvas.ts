import { Router } from 'express';
import { eq, and, notInArray, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { canvasObjects } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { storedOwnAddresses } from '../lib/own-address.js';
import { declareBody } from '../lib/strict-body.js';

import { fail, HttpError, sendError } from '../lib/http-errors.js';
import { mediaCaller } from '../lib/own-media.js';
import { requireOwnCanvasMedia } from '../lib/canvas-media.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Canvas Objects (project-level)
// ============================================

const canvasNodeSchema = z.object({
  id: z.string(),
  type: z.enum(['image', 'sticky_note', 'text_label', 'group', 'video', 'freehand', 'arrow', 'shape', 'line', 'wormhole', 'audio']),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  rotation: z.number().default(0),
  zIndex: z.number().default(0),
  locked: z.boolean().default(false),
  groupId: z.string().optional(),
  data: z.record(z.unknown()).default({}),
});

/**
 * A node's `data` as it is stored: an own file's address a client sends back in an old absolute
 * form (`http://localhost:3001/uploads/…`) is stored as the path, like everything else the
 * server stores (lib/own-address.ts, `storedOwnAddresses`: the rule). Other hosts are untouched.
 */
const storedData = (data: Record<string, unknown>) => storedOwnAddresses(data);

const bulkUpsertSchema = z.object({
  nodes: z.array(canvasNodeSchema),
});

// GET /projects/:projectId/canvas — returns all canvas_objects for a project
router.get('/projects/:projectId/canvas', async (req, res) => {
  try {
    const { projectId } = req.params;

    const objects = await db.query.canvasObjects.findMany({
      where: eq(canvasObjects.projectId, projectId),
    });

    // Map DB rows to CanvasNode shape
    const nodes = objects.map((obj) => ({
      id: obj.id,
      type: obj.type,
      x: obj.x,
      y: obj.y,
      width: obj.width,
      height: obj.height,
      rotation: obj.rotation,
      zIndex: obj.zIndex,
      locked: obj.locked,
      groupId: obj.groupId ?? undefined,
      data: (obj.data ?? {}) as Record<string, unknown>,
    }));

    res.json({ data: nodes });
  } catch (err) {
    console.error('Get canvas objects error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// PUT /projects/:projectId/canvas — bulk upsert: full sync of canvas state
declareBody('PUT', '/projects/:projectId/canvas', bulkUpsertSchema);
router.put('/projects/:projectId/canvas', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { nodes } = bulkUpsertSchema.parse(req.body);
    // Every file the nodes name must be the caller's, before anything is written (lib/canvas-media.ts).
    await requireOwnCanvasMedia(nodes, mediaCaller(req), projectId);

    const incomingIds = nodes.map((n) => n.id);

    await db.transaction(async (tx) => {
      // Delete nodes that are no longer in the array
      if (incomingIds.length > 0) {
        await tx.delete(canvasObjects).where(
          and(
            eq(canvasObjects.projectId, projectId),
            notInArray(canvasObjects.id, incomingIds),
          ),
        );
      } else {
        // If no nodes, delete all for this project
        await tx.delete(canvasObjects).where(eq(canvasObjects.projectId, projectId));
      }

      // Upsert each node
      for (const node of nodes) {
        const data = storedData(node.data);
        const values = {
          id: node.id,
          projectId,
          type: node.type,
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height,
          rotation: node.rotation,
          zIndex: node.zIndex,
          locked: node.locked,
          groupId: node.groupId ?? null,
          data,
          updatedAt: new Date(),
        };

        await tx
          .insert(canvasObjects)
          .values(values)
          .onConflictDoUpdate({
            target: canvasObjects.id,
            // Node ids are global; never overwrite a node that belongs to another project.
            setWhere: eq(canvasObjects.projectId, projectId),
            set: {
              type: node.type,
              x: node.x,
              y: node.y,
              width: node.width,
              height: node.height,
              rotation: node.rotation,
              zIndex: node.zIndex,
              locked: node.locked,
              groupId: node.groupId ?? null,
              data,
              updatedAt: new Date(),
            },
          });
      }
    });

    res.json({ data: { saved: nodes.length } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Save canvas objects error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const deltaSchema = z.object({
  upsert: z.array(canvasNodeSchema).max(5000).default([]),
  remove: z.array(z.string()).max(5000).default([]),
});

// PATCH /projects/:projectId/canvas — incremental save used by the native client.
// Unlike PUT, it only touches the listed nodes, so a client with a partial or stale view
// can never delete other users' nodes. Owner/editor only (enforced by the policy in policy.ts,
// like PUT).
declareBody('PATCH', '/projects/:projectId/canvas', deltaSchema);
router.patch('/projects/:projectId/canvas', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { upsert, remove } = deltaSchema.parse(req.body);
    // Every file the nodes name must be the caller's, before anything is written (lib/canvas-media.ts).
    await requireOwnCanvasMedia(upsert, mediaCaller(req), projectId);

    await db.transaction(async (tx) => {
      if (remove.length > 0) {
        await tx.delete(canvasObjects).where(
          and(eq(canvasObjects.projectId, projectId), inArray(canvasObjects.id, remove)),
        );
      }
      for (const node of upsert) {
        const data = storedData(node.data);
        const fields = {
          type: node.type,
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height,
          rotation: node.rotation,
          zIndex: node.zIndex,
          locked: node.locked,
          groupId: node.groupId ?? null,
          data,
          updatedAt: new Date(),
        };
        await tx
          .insert(canvasObjects)
          .values({ id: node.id, projectId, ...fields })
          .onConflictDoUpdate({
            target: canvasObjects.id,
            set: fields,
            // Node ids are global; never let one project overwrite another's node.
            setWhere: eq(canvasObjects.projectId, projectId),
          });
      }
    });

    res.json({ data: { upserted: upsert.length, removed: remove.length } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Patch canvas objects error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Keep legacy route for backwards compatibility during migration
router.get('/scenes/:sceneId/canvas', async (_req, res) => {
  res.json({ data: [] });
});

export default router;
