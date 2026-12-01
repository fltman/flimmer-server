import { Router, type Request } from 'express';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { projects, stories, scenes, shots, workspaceMembers, projectMembers } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { TEMPLATES, createdFromTemplateDescription, localizeTemplate, resolveTemplateLang } from '../lib/templates.js';
import { declareBody } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
import { noAccess } from '../services/access.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Helpers
// ============================================

/** Map template shotType strings to valid DB enum values */
function normalizeShotType(raw: string): 'wide' | 'medium' | 'close_up' | 'extreme_close_up' | 'over_shoulder' | 'pov' | 'aerial' | 'custom' {
  const mapped: Record<string, 'wide' | 'medium' | 'close_up' | 'extreme_close_up' | 'over_shoulder' | 'pov' | 'aerial' | 'custom'> = {
    'wide': 'wide',
    'medium': 'medium',
    'medium_wide': 'wide',
    'close-up': 'close_up',
    'close_up': 'close_up',
    'extreme_close-up': 'extreme_close_up',
    'extreme_close_up': 'extreme_close_up',
    'over_shoulder': 'over_shoulder',
    'pov': 'pov',
    'aerial': 'aerial',
    'full': 'wide',
    'various': 'custom',
  };
  return mapped[raw] ?? 'custom';
}

/** Template text follows `?lang=sv|en` (English when absent). */
function langOf(req: Request) {
  return resolveTemplateLang(req.query.lang);
}

// ============================================
// Routes
// ============================================

/** List all templates */
router.get('/templates', (req, res) => {
  const lang = langOf(req);
  res.setHeader('Content-Language', lang);
  const summaries = TEMPLATES.map((tmpl) => localizeTemplate(tmpl, lang)).map((t) => {
    let sceneCount = 0;
    let shotCount = 0;
    for (const story of t.stories) {
      sceneCount += story.scenes.length;
      for (const scene of story.scenes) {
        shotCount += scene.shots.length;
      }
    }
    return {
      id: t.id,
      name: t.name,
      description: t.description,
      category: t.category,
      estimatedDuration: t.estimatedDuration,
      storyCount: t.stories.length,
      sceneCount,
      shotCount,
    };
  });
  res.json({ data: summaries });
});

/** Get a single template with full details */
router.get('/templates/:templateId', (req, res) => {
  const lang = langOf(req);
  const template = TEMPLATES.find((t) => t.id === req.params.templateId);
  if (!template) {
    fail(res, 404, 'not_found', 'Template not found', { what: 'template' });
    return;
  }
  res.setHeader('Content-Language', lang);
  res.json({ data: localizeTemplate(template, lang) });
});

/** Apply a template to create a new project */
const applySchema = z.object({
  workspaceId: z.string().uuid(),
  projectName: z.string().min(1),
});

declareBody('POST', '/templates/:templateId/apply', applySchema);
router.post('/templates/:templateId/apply', async (req, res) => {
  try {
    const lang = langOf(req);
    const found = TEMPLATES.find((t) => t.id === req.params.templateId);
    if (!found) {
      fail(res, 404, 'not_found', 'Template not found', { what: 'template' });
      return;
    }
    // The new project's stories, scenes and shots are written in the requested language.
    const template = localizeTemplate(found, lang);

    const { workspaceId, projectName } = applySchema.parse(req.body);

    // Verify workspace membership
    const member = await db.query.workspaceMembers.findFirst({
      where: and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, req.user!.userId),
      ),
    });
    if (!member) { noAccess(res); return; } // the 404 of a workspace that does not exist
    if (member.role === 'viewer') {
      fail(res, 403, 'forbidden', 'Insufficient permissions');
      return;
    }

    // Create project
    const [project] = await db.insert(projects).values({
      workspaceId,
      name: projectName,
      description: createdFromTemplateDescription(template.name, lang),
      createdById: req.user!.userId,
    }).returning();
    // The creator owns the project (access is checked against project_members).
    await db.insert(projectMembers).values({ projectId: project.id, userId: req.user!.userId, role: 'owner' });

    // Create stories, scenes, and shots
    for (let si = 0; si < template.stories.length; si++) {
      const tStory = template.stories[si];
      const [story] = await db.insert(stories).values({
        projectId: project.id,
        name: tStory.name,
        sortOrder: si,
      }).returning();

      for (let sci = 0; sci < tStory.scenes.length; sci++) {
        const tScene = tStory.scenes[sci];
        const [scene] = await db.insert(scenes).values({
          storyId: story.id,
          name: tScene.name,
          description: tScene.description,
          sortOrder: sci,
        }).returning();

        for (let shi = 0; shi < tScene.shots.length; shi++) {
          const tShot = tScene.shots[shi];
          await db.insert(shots).values({
            sceneId: scene.id,
            name: `Shot ${shi + 1}`,
            description: tShot.description,
            shotType: normalizeShotType(tShot.shotType),
            cameraMovement: tShot.cameraMovement,
            duration: tShot.duration,
            sortOrder: shi,
          });
        }
      }
    }

    res.status(201).json({ data: project });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Apply template error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
