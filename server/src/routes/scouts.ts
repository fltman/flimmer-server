import { Router } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { scoutReports } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';

import { clientMessage } from '../lib/client-errors.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';
import { failUnexpected, fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// List Scout Reports for a Location
// ============================================

router.get('/locations/:locationId/scouts', async (req, res) => {
  try {
    const rows = await db.query.scoutReports.findMany({
      where: eq(scoutReports.locationId, req.params.locationId),
      orderBy: (sr, { desc }) => [desc(sr.createdAt)],
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List scout reports error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// Create Scout Report
// ============================================

const createScoutReportSchema = z.object({
  projectId: z.string().uuid(),
  visitDate: z.string().datetime().optional(),
  address: z.string().optional(),
  gpsCoordinates: z.object({
    lat: z.number(),
    lng: z.number(),
  }).optional(),
  photoAssetIds: z.array(z.string()).optional(),
  parkingNotes: z.string().optional(),
  powerNotes: z.string().optional(),
  soundNotes: z.string().optional(),
  lightNotes: z.string().optional(),
  permitRequired: z.boolean().optional(),
  permitNotes: z.string().optional(),
  estimatedCost: z.number().optional(),
  pros: z.string().optional(),
  cons: z.string().optional(),
  overallRating: z.number().int().min(1).max(5).optional(),
  notes: z.string().optional(),
});

declareBody('POST', '/locations/:locationId/scouts', createScoutReportSchema);
router.post('/locations/:locationId/scouts', async (req, res) => {
  try {
    const params = createScoutReportSchema.parse(req.body);
    const userId = req.user!.userId;

    const [report] = await db.insert(scoutReports).values({
      locationId: req.params.locationId,
      projectId: params.projectId,
      scoutedById: userId,
      visitDate: params.visitDate ? new Date(params.visitDate) : undefined,
      address: params.address,
      gpsCoordinates: params.gpsCoordinates,
      photoAssetIds: params.photoAssetIds,
      parkingNotes: params.parkingNotes,
      powerNotes: params.powerNotes,
      soundNotes: params.soundNotes,
      lightNotes: params.lightNotes,
      permitRequired: params.permitRequired,
      permitNotes: params.permitNotes,
      estimatedCost: params.estimatedCost,
      pros: params.pros,
      cons: params.cons,
      overallRating: params.overallRating,
      notes: params.notes,
    }).returning();

    res.json({ data: report });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create scout report error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// Update Scout Report
// ============================================

const updateScoutReportSchema = z.object({
  visitDate: z.string().datetime().optional(),
  address: z.string().optional(),
  gpsCoordinates: z.object({
    lat: z.number(),
    lng: z.number(),
  }).optional(),
  photoAssetIds: z.array(z.string()).optional(),
  parkingNotes: z.string().optional(),
  powerNotes: z.string().optional(),
  soundNotes: z.string().optional(),
  lightNotes: z.string().optional(),
  permitRequired: z.boolean().optional(),
  permitNotes: z.string().optional(),
  estimatedCost: z.number().optional(),
  pros: z.string().optional(),
  cons: z.string().optional(),
  overallRating: z.number().int().min(1).max(5).optional(),
  notes: z.string().optional(),
  status: z.enum(['draft', 'submitted', 'approved', 'rejected']).optional(),
});

declareBody('PATCH', '/scout-reports/:id', updateScoutReportSchema);
router.patch('/scout-reports/:id', async (req, res) => {
  try {
    const params = updateScoutReportSchema.parse(req.body);

    const updates: any = { ...params, updatedAt: new Date() };
    if (params.visitDate) {
      updates.visitDate = new Date(params.visitDate);
    }

    const [updated] = await db.update(scoutReports)
      .set(updates)
      .where(eq(scoutReports.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Scout report not found', { what: 'scout_report' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update scout report error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// Delete Scout Report
// ============================================

router.delete('/scout-reports/:id', async (req, res) => {
  try {
    const [deleted] = await db.delete(scoutReports)
      .where(eq(scoutReports.id, req.params.id))
      .returning();
    if (!deleted) {
      fail(res, 404, 'not_found', 'Scout report not found', { what: 'scout_report' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete scout report error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// Approve Scout Report
// ============================================

declareBody('POST', '/scout-reports/:id/approve', NO_BODY);
router.post('/scout-reports/:id/approve', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const [updated] = await db.update(scoutReports)
      .set({
        status: 'approved',
        approvedById: userId,
        approvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(scoutReports.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Scout report not found', { what: 'scout_report' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Approve scout report error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// Reject Scout Report
// ============================================

declareBody('POST', '/scout-reports/:id/reject', NO_BODY);
router.post('/scout-reports/:id/reject', async (req, res) => {
  try {
    const [updated] = await db.update(scoutReports)
      .set({
        status: 'rejected',
        updatedAt: new Date(),
      })
      .where(eq(scoutReports.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Scout report not found', { what: 'scout_report' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Reject scout report error:', err);
    failUnexpected(res, err);
  }
});

export default router;
