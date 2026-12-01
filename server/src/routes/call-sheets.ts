import { Router } from 'express';
import { eq, and, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { inActiveScene } from '../db/active.js';
import {
  callSheets,
  callSheetEntries,
  shootDays,
  shootDayScenes,
  sceneCharacters,
  crewMembers,
  characters,
} from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';

import { clientMessage } from '../lib/client-errors.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';
import { fail, failUnexpected } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Call Sheet for a Shoot Day
// ============================================

// Get call sheet for a shoot day (with entries)
router.get('/shoot-days/:shootDayId/call-sheet', async (req, res) => {
  try {
    const sheet = await db.query.callSheets.findFirst({
      where: eq(callSheets.shootDayId, req.params.shootDayId),
      with: {
        entries: {
          with: {
            crewMember: true,
            character: true,
          },
          orderBy: (e, { asc }) => [asc(e.sortOrder)],
        },
      },
    });
    if (!sheet) {
      fail(res, 404, 'not_found', 'Call sheet not found for this shoot day', { what: 'call_sheet' });
      return;
    }
    res.json({ data: sheet });
  } catch (err) {
    console.error('Get call sheet error:', err);
    failUnexpected(res, err);
  }
});

// Generate / create call sheet for a shoot day
declareBody('POST', '/shoot-days/:shootDayId/call-sheet', NO_BODY);
router.post('/shoot-days/:shootDayId/call-sheet', async (req, res) => {
  try {
    const shootDayId = req.params.shootDayId;

    // Check if call sheet already exists
    const existing = await db.query.callSheets.findFirst({
      where: eq(callSheets.shootDayId, shootDayId),
    });
    if (existing) {
      fail(res, 409, 'already_exists', 'Call sheet already exists for this shoot day', { what: 'call_sheet' });
      return;
    }

    // 1. Get shoot day
    const shootDay = await db.query.shootDays.findFirst({
      where: eq(shootDays.id, shootDayId),
    });
    if (!shootDay) {
      fail(res, 404, 'not_found', 'Shoot day not found', { what: 'shoot_day' });
      return;
    }

    // 2. Get scenes assigned to this shoot day
    const dayScenes = await db.query.shootDayScenes.findMany({
      where: and(eq(shootDayScenes.shootDayId, shootDayId), inActiveScene(shootDayScenes.sceneId)),
    });
    const sceneIds = dayScenes.map((ds) => ds.sceneId);

    // 3. Get characters needed (via sceneCharacters for those scenes)
    let neededCharacters: { id: string; name: string }[] = [];
    if (sceneIds.length > 0) {
      const sceneChars = await db.query.sceneCharacters.findMany({
        where: inArray(sceneCharacters.sceneId, sceneIds),
      });
      const characterIds = [...new Set(sceneChars.map((sc) => sc.characterId))];
      if (characterIds.length > 0) {
        neededCharacters = await db.query.characters.findMany({
          where: inArray(characters.id, characterIds),
          columns: { id: true, name: true },
        });
      }
    }

    // 4. Get crew members for the project
    const crew = await db.query.crewMembers.findMany({
      where: eq(crewMembers.projectId, shootDay.projectId),
    });

    // 5. Create call sheet
    const [sheet] = await db.insert(callSheets).values({
      shootDayId,
      projectId: shootDay.projectId,
      crewCall: shootDay.callTime,
    }).returning();

    // 6. Create entries for characters
    let sortOrder = 0;
    for (const char of neededCharacters) {
      await db.insert(callSheetEntries).values({
        callSheetId: sheet.id,
        characterId: char.id,
        callTime: shootDay.callTime,
        sortOrder: sortOrder++,
      });
    }

    // 7. Create entries for crew members
    for (const member of crew) {
      await db.insert(callSheetEntries).values({
        callSheetId: sheet.id,
        crewMemberId: member.id,
        callTime: shootDay.callTime,
        sortOrder: sortOrder++,
      });
    }

    // Return with entries
    const result = await db.query.callSheets.findFirst({
      where: eq(callSheets.id, sheet.id),
      with: {
        entries: {
          with: {
            crewMember: true,
            character: true,
          },
          orderBy: (e, { asc }) => [asc(e.sortOrder)],
        },
      },
    });

    res.json({ data: result });
  } catch (err) {
    console.error('Generate call sheet error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// Call Sheet CRUD
// ============================================

// Update call sheet
const updateCallSheetSchema = z.object({
  generalNotes: z.string().optional(),
  crewCall: z.string().optional(),
});

declareBody('PATCH', '/call-sheets/:id', updateCallSheetSchema);
router.patch('/call-sheets/:id', async (req, res) => {
  try {
    const params = updateCallSheetSchema.parse(req.body);
    const [updated] = await db.update(callSheets)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(callSheets.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Call sheet not found', { what: 'call_sheet' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update call sheet error:', err);
    failUnexpected(res, err);
  }
});

// Publish call sheet
declareBody('POST', '/call-sheets/:id/publish', NO_BODY);
router.post('/call-sheets/:id/publish', async (req, res) => {
  try {
    const [updated] = await db.update(callSheets)
      .set({
        status: 'published',
        publishedAt: new Date(),
        publishedById: req.user!.userId,
        updatedAt: new Date(),
      })
      .where(eq(callSheets.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Call sheet not found', { what: 'call_sheet' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    console.error('Publish call sheet error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// Call Sheet Entries
// ============================================

// List entries with relations
router.get('/call-sheets/:id/entries', async (req, res) => {
  try {
    const entries = await db.query.callSheetEntries.findMany({
      where: eq(callSheetEntries.callSheetId, req.params.id),
      with: {
        crewMember: true,
        character: true,
      },
      orderBy: (e, { asc }) => [asc(e.sortOrder)],
    });
    res.json({ data: entries });
  } catch (err) {
    console.error('List call sheet entries error:', err);
    failUnexpected(res, err);
  }
});

// Update entry
const updateEntrySchema = z.object({
  callTime: z.string().optional(),
  onSetTime: z.string().optional(),
  wrapTime: z.string().optional(),
  notes: z.string().optional(),
  status: z.enum(['expected', 'in', 'wrapped', 'cancelled']).optional(),
});

declareBody('PATCH', '/call-sheet-entries/:id', updateEntrySchema);
router.patch('/call-sheet-entries/:id', async (req, res) => {
  try {
    const params = updateEntrySchema.parse(req.body);
    const [updated] = await db.update(callSheetEntries)
      .set(params)
      .where(eq(callSheetEntries.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Entry not found', { what: 'entry' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update call sheet entry error:', err);
    failUnexpected(res, err);
  }
});

// Add entry manually
const createEntrySchema = z.object({
  crewMemberId: z.string().uuid().nullable().optional(),
  characterId: z.string().uuid().nullable().optional(),
  callTime: z.string().optional(),
  onSetTime: z.string().optional(),
  wrapTime: z.string().optional(),
  notes: z.string().optional(),
  sortOrder: z.number().int().optional(),
});

declareBody('POST', '/call-sheets/:id/entries', createEntrySchema);
router.post('/call-sheets/:id/entries', async (req, res) => {
  try {
    const params = createEntrySchema.parse(req.body);

    // Verify call sheet exists
    const sheet = await db.query.callSheets.findFirst({
      where: eq(callSheets.id, req.params.id),
      columns: { id: true },
    });
    if (!sheet) {
      fail(res, 404, 'not_found', 'Call sheet not found', { what: 'call_sheet' });
      return;
    }

    // Determine sort order if not provided
    let sortOrder = params.sortOrder;
    if (sortOrder === undefined) {
      const existing = await db.query.callSheetEntries.findMany({
        where: eq(callSheetEntries.callSheetId, req.params.id),
        columns: { sortOrder: true },
      });
      sortOrder = existing.length > 0
        ? Math.max(...existing.map((e) => e.sortOrder)) + 1
        : 0;
    }

    const [entry] = await db.insert(callSheetEntries).values({
      callSheetId: req.params.id,
      crewMemberId: params.crewMemberId ?? null,
      characterId: params.characterId ?? null,
      callTime: params.callTime,
      onSetTime: params.onSetTime,
      wrapTime: params.wrapTime,
      notes: params.notes,
      sortOrder,
    }).returning();

    res.json({ data: entry });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Add call sheet entry error:', err);
    failUnexpected(res, err);
  }
});

export default router;
