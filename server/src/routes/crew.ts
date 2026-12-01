import { Router } from 'express';
import { eq, asc } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { crewMembers, callSheetEntries } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { declareBody } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Validation schemas
// ============================================

const departmentValues = [
  'production', 'direction', 'camera', 'lighting', 'sound', 'art',
  'costume', 'makeup', 'props', 'locations', 'vfx', 'editing', 'music', 'stunts', 'transport', 'catering',
] as const;

const crewRoleValues = [
  'producer', 'executive_producer', 'line_producer', 'director', 'ad_1st', 'ad_2nd',
  'dp', 'camera_op', 'steadicam_op', 'focus_puller', 'dit',
  'gaffer', 'best_boy_electric', 'key_grip', 'best_boy_grip',
  'sound_mixer', 'boom_op',
  'production_designer', 'art_director', 'set_decorator',
  'costume_designer', 'wardrobe_supervisor', 'makeup_head', 'hair_stylist', 'sfx_makeup',
  'prop_master', 'prop_buyer',
  'location_manager', 'location_scout',
  'vfx_supervisor', 'editor', 'colorist', 'composer',
  'stunt_coordinator', 'transport_captain', 'craft_services',
  'script_supervisor', 'pa', 'other',
] as const;

const createCrewSchema = z.object({
  name: z.string().min(1).max(200),
  department: z.enum(departmentValues),
  role: z.enum(crewRoleValues),
  userId: z.string().uuid().optional(),
  email: z.string().email().optional(),
  phone: z.string().max(50).optional(),
  customRoleTitle: z.string().max(200).optional(),
  dailyRate: z.number().min(0).optional(),
  notes: z.string().max(5000).optional(),
});

const updateCrewSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  department: z.enum(departmentValues).optional(),
  role: z.enum(crewRoleValues).optional(),
  userId: z.string().uuid().nullable().optional(),
  email: z.string().email().nullable().optional(),
  phone: z.string().max(50).nullable().optional(),
  customRoleTitle: z.string().max(200).nullable().optional(),
  dailyRate: z.number().min(0).nullable().optional(),
  notes: z.string().max(5000).nullable().optional(),
});

// ============================================
// List crew for project
// ============================================

router.get('/projects/:projectId/crew', async (req, res) => {
  try {
    const rows = await db.query.crewMembers.findMany({
      where: eq(crewMembers.projectId, req.params.projectId),
      orderBy: [asc(crewMembers.department), asc(crewMembers.name)],
    });
    res.json({ data: rows });
  } catch (err) {
    console.error('List crew error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Add crew member
// ============================================

declareBody('POST', '/projects/:projectId/crew', createCrewSchema);
router.post('/projects/:projectId/crew', async (req, res) => {
  try {
    const data = createCrewSchema.parse(req.body);

    const [member] = await db.insert(crewMembers).values({
      projectId: req.params.projectId,
      name: data.name,
      department: data.department,
      role: data.role,
      userId: data.userId ?? null,
      email: data.email ?? null,
      phone: data.phone ?? null,
      customRoleTitle: data.customRoleTitle ?? null,
      dailyRate: data.dailyRate ?? null,
      notes: data.notes ?? null,
    }).returning();

    res.status(201).json({ data: member });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    console.error('Create crew member error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Update crew member
// ============================================

declareBody('PATCH', '/crew/:id', updateCrewSchema);
router.patch('/crew/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const data = updateCrewSchema.parse(req.body);

    const existing = await db.query.crewMembers.findFirst({
      where: eq(crewMembers.id, id),
    });

    if (!existing) {
      fail(res, 404, 'not_found', 'Crew member not found', { what: 'crew_member' });
      return;
    }

    const [updated] = await db
      .update(crewMembers)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(crewMembers.id, id))
      .returning();

    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid input', { details: err.errors });
      return;
    }
    console.error('Update crew member error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Delete crew member
// ============================================

router.delete('/crew/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await db.query.crewMembers.findFirst({
      where: eq(crewMembers.id, id),
    });

    if (!existing) {
      fail(res, 404, 'not_found', 'Crew member not found', { what: 'crew_member' });
      return;
    }

    // Call sheet entries reference crew without ON DELETE CASCADE; remove them with the member.
    await db.transaction(async (tx) => {
      await tx.delete(callSheetEntries).where(eq(callSheetEntries.crewMemberId, id));
      await tx.delete(crewMembers).where(eq(crewMembers.id, id));
    });

    res.json({ message: 'Crew member deleted' });
  } catch (err) {
    console.error('Delete crew member error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Crew grouped by department
// ============================================

router.get('/projects/:projectId/crew/by-department', async (req, res) => {
  try {
    const rows = await db.query.crewMembers.findMany({
      where: eq(crewMembers.projectId, req.params.projectId),
      orderBy: [asc(crewMembers.department), asc(crewMembers.name)],
    });

    const grouped: Record<string, typeof rows> = {};
    for (const row of rows) {
      if (!grouped[row.department]) {
        grouped[row.department] = [];
      }
      grouped[row.department].push(row);
    }

    res.json({ data: grouped });
  } catch (err) {
    console.error('Crew by department error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
