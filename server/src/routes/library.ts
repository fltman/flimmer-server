import { Router } from 'express';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import { characters, locations, props, entityStates } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { declareBody } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
import { scriptNameField } from '../lib/script-name.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Entity States (shared across characters, locations, props)
// ============================================

const entityStateCreateSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  referenceAssetIds: z.array(z.string().uuid()).optional(),
});

const entityStateUpdateSchema = z.object({
  label: z.string().min(1).optional(),
  description: z.string().optional(),
  referenceAssetIds: z.array(z.string().uuid()).optional(),
  sortOrder: z.number().int().optional(),
});

// Generic helper to list states for an entity
async function listStates(entityType: 'character' | 'location' | 'prop', entityId: string) {
  return db.query.entityStates.findMany({
    where: and(eq(entityStates.entityType, entityType), eq(entityStates.entityId, entityId)),
    orderBy: (s, { asc }) => [asc(s.sortOrder), asc(s.label)],
  });
}

// GET /api/characters/:id/states
router.get('/characters/:id/states', async (req, res) => {
  try {
    const states = await listStates('character', req.params.id);
    res.json({ data: states });
  } catch (err) {
    console.error('List character states error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// POST /api/characters/:id/states
declareBody('POST', '/characters/:id/states', entityStateCreateSchema);
router.post('/characters/:id/states', async (req, res) => {
  try {
    const { label, description, referenceAssetIds } = entityStateCreateSchema.parse(req.body);
    const existing = await listStates('character', req.params.id);
    const [state] = await db.insert(entityStates).values({
      entityType: 'character',
      entityId: req.params.id,
      label,
      description,
      referenceAssetIds: referenceAssetIds || [],
      sortOrder: existing.length,
    }).returning();
    res.status(201).json({ data: state });
  } catch (err) {
    if (err instanceof z.ZodError) { fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors }); return; }
    console.error('Create character state error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// GET /api/locations/:id/states
router.get('/locations/:id/states', async (req, res) => {
  try {
    const states = await listStates('location', req.params.id);
    res.json({ data: states });
  } catch (err) {
    console.error('List location states error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// POST /api/locations/:id/states
declareBody('POST', '/locations/:id/states', entityStateCreateSchema);
router.post('/locations/:id/states', async (req, res) => {
  try {
    const { label, description, referenceAssetIds } = entityStateCreateSchema.parse(req.body);
    const existing = await listStates('location', req.params.id);
    const [state] = await db.insert(entityStates).values({
      entityType: 'location',
      entityId: req.params.id,
      label,
      description,
      referenceAssetIds: referenceAssetIds || [],
      sortOrder: existing.length,
    }).returning();
    res.status(201).json({ data: state });
  } catch (err) {
    if (err instanceof z.ZodError) { fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors }); return; }
    console.error('Create location state error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// GET /api/props/:id/states
router.get('/props/:id/states', async (req, res) => {
  try {
    const states = await listStates('prop', req.params.id);
    res.json({ data: states });
  } catch (err) {
    console.error('List prop states error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// POST /api/props/:id/states
declareBody('POST', '/props/:id/states', entityStateCreateSchema);
router.post('/props/:id/states', async (req, res) => {
  try {
    const { label, description, referenceAssetIds } = entityStateCreateSchema.parse(req.body);
    const existing = await listStates('prop', req.params.id);
    const [state] = await db.insert(entityStates).values({
      entityType: 'prop',
      entityId: req.params.id,
      label,
      description,
      referenceAssetIds: referenceAssetIds || [],
      sortOrder: existing.length,
    }).returning();
    res.status(201).json({ data: state });
  } catch (err) {
    if (err instanceof z.ZodError) { fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors }); return; }
    console.error('Create prop state error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// PATCH /api/entity-states/:id
declareBody('PATCH', '/entity-states/:id', entityStateUpdateSchema);
router.patch('/entity-states/:id', async (req, res) => {
  try {
    const updates = entityStateUpdateSchema.parse(req.body);
    const [state] = await db.update(entityStates)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(entityStates.id, req.params.id))
      .returning();
    if (!state) { fail(res, 404, 'not_found', 'Entity state not found', { what: 'entity_state' }); return; }
    res.json({ data: state });
  } catch (err) {
    if (err instanceof z.ZodError) { fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors }); return; }
    console.error('Update entity state error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// DELETE /api/entity-states/:id
router.delete('/entity-states/:id', async (req, res) => {
  try {
    await db.delete(entityStates).where(eq(entityStates.id, req.params.id));
    res.json({ message: 'Deleted' });
  } catch (err) {
    console.error('Delete entity state error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Characters
// ============================================

// Helper: attach states to entity list
async function attachStates<T extends { id: string }>(items: T[], entityType: 'character' | 'location' | 'prop') {
  if (items.length === 0) return items.map((i) => ({ ...i, states: [] }));
  const ids = items.map((i) => i.id);
  const allStates = await db.query.entityStates.findMany({
    where: eq(entityStates.entityType, entityType),
    orderBy: (s, { asc }) => [asc(s.sortOrder), asc(s.label)],
  });
  const statesByEntity = new Map<string, typeof allStates>();
  for (const s of allStates) {
    if (ids.includes(s.entityId)) {
      const arr = statesByEntity.get(s.entityId) || [];
      arr.push(s);
      statesByEntity.set(s.entityId, arr);
    }
  }
  return items.map((i) => ({ ...i, states: statesByEntity.get(i.id) || [] }));
}

router.get('/projects/:projectId/characters', async (req, res) => {
  try {
    const result = await db.query.characters.findMany({
      where: eq(characters.projectId, req.params.projectId),
      orderBy: (c, { asc }) => [asc(c.name)],
    });
    const withStates = await attachStates(result, 'character');
    res.json({ data: withStates });
  } catch (err) {
    console.error('Get characters error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const postProjectsCharactersBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  referenceAssetIds: z.array(z.string().uuid()).optional(),
  // The name the screenplay uses for it (lib/script-name.ts): trimmed; '' or null clears it.
  scriptName: scriptNameField.optional(),
});
declareBody('POST', '/projects/:projectId/characters', postProjectsCharactersBody);
router.post('/projects/:projectId/characters', async (req, res) => {
  try {
    const { name, description, referenceAssetIds, scriptName } = postProjectsCharactersBody.parse(req.body);

    const [character] = await db.insert(characters).values({
      projectId: req.params.projectId,
      name,
      description,
      referenceAssetIds: referenceAssetIds || [],
      scriptName: scriptName ?? null,
    }).returning();

    res.status(201).json({ data: character });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create character error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const patchCharactersBody = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  referenceAssetIds: z.array(z.string().uuid()).optional(),
  // The name the screenplay uses for it (lib/script-name.ts): trimmed; '' or null clears it.
  scriptName: scriptNameField.optional(),
});
declareBody('PATCH', '/characters/:id', patchCharactersBody);
router.patch('/characters/:id', async (req, res) => {
  try {
    const updates = patchCharactersBody.parse(req.body);

    const [character] = await db.update(characters)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(characters.id, req.params.id))
      .returning();

    if (!character) {
      fail(res, 404, 'not_found', 'Character not found', { what: 'character' });
      return;
    }
    res.json({ data: character });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update character error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.delete('/characters/:id', async (req, res) => {
  try {
    await db.delete(characters).where(eq(characters.id, req.params.id));
    res.json({ message: 'Deleted' });
  } catch (err) {
    console.error('Delete character error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Locations
// ============================================

router.get('/projects/:projectId/locations', async (req, res) => {
  try {
    const result = await db.query.locations.findMany({
      where: eq(locations.projectId, req.params.projectId),
      orderBy: (l, { asc }) => [asc(l.name)],
    });
    const withStates = await attachStates(result, 'location');
    res.json({ data: withStates });
  } catch (err) {
    console.error('Get locations error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const postProjectsLocationsBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  referenceAssetIds: z.array(z.string().uuid()).optional(),
  // The name the screenplay uses for it (lib/script-name.ts): trimmed; '' or null clears it.
  scriptName: scriptNameField.optional(),
});
declareBody('POST', '/projects/:projectId/locations', postProjectsLocationsBody);
router.post('/projects/:projectId/locations', async (req, res) => {
  try {
    const { name, description, referenceAssetIds, scriptName } = postProjectsLocationsBody.parse(req.body);

    const [location] = await db.insert(locations).values({
      projectId: req.params.projectId,
      name,
      description,
      referenceAssetIds: referenceAssetIds || [],
      scriptName: scriptName ?? null,
    }).returning();

    res.status(201).json({ data: location });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create location error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const patchLocationsBody = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  referenceAssetIds: z.array(z.string().uuid()).optional(),
  // The name the screenplay uses for it (lib/script-name.ts): trimmed; '' or null clears it.
  scriptName: scriptNameField.optional(),
});
declareBody('PATCH', '/locations/:id', patchLocationsBody);
router.patch('/locations/:id', async (req, res) => {
  try {
    const updates = patchLocationsBody.parse(req.body);

    const [location] = await db.update(locations)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(locations.id, req.params.id))
      .returning();

    if (!location) {
      fail(res, 404, 'not_found', 'Location not found', { what: 'location' });
      return;
    }
    res.json({ data: location });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update location error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.delete('/locations/:id', async (req, res) => {
  try {
    await db.delete(locations).where(eq(locations.id, req.params.id));
    res.json({ message: 'Deleted' });
  } catch (err) {
    console.error('Delete location error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// Props
// ============================================

router.get('/projects/:projectId/props', async (req, res) => {
  try {
    const result = await db.query.props.findMany({
      where: eq(props.projectId, req.params.projectId),
      orderBy: (p, { asc }) => [asc(p.name)],
    });
    const withStates = await attachStates(result, 'prop');
    res.json({ data: withStates });
  } catch (err) {
    console.error('Get props error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const postProjectsPropsBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  referenceAssetIds: z.array(z.string().uuid()).optional(),
  // The name the screenplay uses for it (lib/script-name.ts): trimmed; '' or null clears it.
  scriptName: scriptNameField.optional(),
});
declareBody('POST', '/projects/:projectId/props', postProjectsPropsBody);
router.post('/projects/:projectId/props', async (req, res) => {
  try {
    const { name, description, referenceAssetIds, scriptName } = postProjectsPropsBody.parse(req.body);

    const [prop] = await db.insert(props).values({
      projectId: req.params.projectId,
      name,
      description,
      referenceAssetIds: referenceAssetIds || [],
      scriptName: scriptName ?? null,
    }).returning();

    res.status(201).json({ data: prop });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Create prop error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const patchPropsBody = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  referenceAssetIds: z.array(z.string().uuid()).optional(),
  // The name the screenplay uses for it (lib/script-name.ts): trimmed; '' or null clears it.
  scriptName: scriptNameField.optional(),
});
declareBody('PATCH', '/props/:id', patchPropsBody);
router.patch('/props/:id', async (req, res) => {
  try {
    const updates = patchPropsBody.parse(req.body);

    const [prop] = await db.update(props)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(props.id, req.params.id))
      .returning();

    if (!prop) {
      fail(res, 404, 'not_found', 'Prop not found', { what: 'prop' });
      return;
    }
    res.json({ data: prop });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update prop error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.delete('/props/:id', async (req, res) => {
  try {
    await db.delete(props).where(eq(props.id, req.params.id));
    res.json({ message: 'Deleted' });
  } catch (err) {
    console.error('Delete prop error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
