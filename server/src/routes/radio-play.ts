import { requireProviderKey } from '../services/workspace-keys.js';
import { beginPaidJob } from '../services/paid-jobs.js';
import { Router, type Response } from 'express';
import type { RegistryModel } from '../lib/model-registry.js';
import { eq, and, inArray } from 'drizzle-orm';
import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import { v4 as uuid } from 'uuid';
import { db } from '../db/index.js';
import { radioPlays, animatics, scenes, shots, projects } from '../db/schema.js';
import { activeScene, activeShot } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError, fail } from '../lib/http-errors.js';
import { orderShotsByScene, segmentsFromShots, segmentsToSynthesize, voiceFor, RADIO_VOICE_SETTINGS, type RadioSegment } from '../lib/radio-play.js';
import { beginRun, endRun, cancelRun, runningHere, leftOver, settleLeftOver, claimForRun, saveLine, mayContinue, CANCEL_WAIT_MS, type PlayRun } from '../lib/radio-play-runs.js';
import { uploadsDir } from '../lib/paths.js';
import { plog } from '../lib/provider-log.js';
import { synthesizeSpeech, voiceModel, voicesById } from '../services/elevenlabs.js';
import { declareBody, NO_BODY } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);

const VOICEOVER_UPLOAD_DIR = uploadsDir('voiceover');
if (!fs.existsSync(VOICEOVER_UPLOAD_DIR)) {
  fs.mkdirSync(VOICEOVER_UPLOAD_DIR, { recursive: true });
}

/** This workspace's ElevenLabs key by the rules in services/workspace-keys.ts, or `missing_key`. */
function getElevenLabsKey(workspaceId?: string): Promise<string> {
  return requireProviderKey(workspaceId, 'elevenlabs');
}

/** Generate one TTS clip via ElevenLabs in the register's voice `model`, persist it, and return its url + duration. */
async function synthesizeSegment(apiKey: string, voiceId: string, text: string, model: RegistryModel): Promise<{ audioUrl: string; duration: number }> {
  const buffer = await synthesizeSpeech(apiKey, voiceId, text, model, RADIO_VOICE_SETTINGS);
  const id = uuid();
  const filename = `${id}.mp3`;
  fs.writeFileSync(path.join(VOICEOVER_UPLOAD_DIR, filename), buffer);
  // Estimate duration from file size (MP3 ~128kbps ≈ 16KB/s)
  const duration = Math.round((buffer.length / 16000) * 10) / 10;
  return { audioUrl: `/uploads/voiceover/${filename}`, duration };
}

// ============================================
// Radio Plays CRUD
// ============================================

// List radio plays for a project
router.get('/projects/:projectId/radio-plays', async (req, res) => {
  try {
    const rows = await db.query.radioPlays.findMany({
      where: eq(radioPlays.projectId, req.params.projectId),
      orderBy: (rp, { desc }) => [desc(rp.createdAt)],
    });
    // A play a stopped process left `generating` is shown as the draft it is (lib/radio-play-runs.ts).
    res.json({ data: await Promise.all(rows.map(settleLeftOver)) });
  } catch (err) {
    plog.error('List radio plays error:', err);
    sendError(res, err);
  }
});

// Create radio play from scenes
const createRadioPlaySchema = z.object({
  name: z.string().min(1).max(200),
  sceneIds: z.array(z.string().uuid()).min(1),
  voiceAssignments: z.record(z.string(), z.string()).default({}),
});

declareBody('POST', '/projects/:projectId/radio-play', createRadioPlaySchema);
router.post('/projects/:projectId/radio-play', async (req, res) => {
  try {
    const params = createRadioPlaySchema.parse(req.body);

    // Gather dialogue from shots in the selected scenes
    const sceneRows = await db.query.scenes.findMany({
      where: and(inArray(scenes.id, params.sceneIds), activeScene),
      orderBy: (s, { asc }) => [asc(s.sortOrder)],
    });

    const sceneIds = sceneRows.map((s) => s.id);
    if (sceneIds.length === 0) {
      fail(res, 400, 'no_scenes', 'No valid scenes found');
      return;
    }

    const allShots = await db.query.shots.findMany({
      where: and(inArray(shots.sceneId, sceneIds), activeShot),
    });

    // One segment per speaker turn of each shot's dialogue ("CHARACTER: line" per line, or
    // narration), in scene order and then shot order within each scene.
    const segments = segmentsFromShots(orderShotsByScene(sceneRows, allShots, params.sceneIds));

    const [radioPlay] = await db.insert(radioPlays).values({
      projectId: req.params.projectId,
      name: params.name,
      sceneIds: params.sceneIds,
      voiceAssignments: params.voiceAssignments,
      status: 'draft',
      segments,
      createdById: req.user!.userId,
    }).returning();

    res.json({ data: radioPlay });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    plog.error('Create radio play error:', err);
    sendError(res, err);
  }
});

// Get single radio play
router.get('/radio-plays/:id', async (req, res) => {
  try {
    const radioPlay = await db.query.radioPlays.findFirst({
      where: eq(radioPlays.id, req.params.id),
    });
    if (!radioPlay) {
      fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
      return;
    }
    res.json({ data: await settleLeftOver(radioPlay) });
  } catch (err) {
    plog.error('Get radio play error:', err);
    sendError(res, err);
  }
});

// Update radio play
const updateRadioPlaySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  voiceAssignments: z.record(z.string(), z.string()).optional(),
});

declareBody('PATCH', '/radio-plays/:id', updateRadioPlaySchema);
router.patch('/radio-plays/:id', async (req, res) => {
  try {
    const params = updateRadioPlaySchema.parse(req.body);
    const [updated] = await db.update(radioPlays)
      .set({ ...params, updatedAt: new Date() })
      .where(eq(radioPlays.id, req.params.id))
      .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    plog.error('Update radio play error:', err);
    sendError(res, err);
  }
});

// Delete radio play (animatics that reference it are unlinked, not deleted)
router.delete('/radio-plays/:id', async (req, res) => {
  try {
    const deleted = await db.transaction(async (tx) => {
      await tx.update(animatics)
        .set({ radioPlayId: null, updatedAt: new Date() })
        .where(eq(animatics.radioPlayId, req.params.id));
      const [row] = await tx.delete(radioPlays)
        .where(eq(radioPlays.id, req.params.id))
        .returning();
      return row;
    });
    if (!deleted) {
      fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
      return;
    }
    res.json({ data: { success: true } });
  } catch (err) {
    plog.error('Delete radio play error:', err);
    sendError(res, err);
  }
});

// Generate audio for radio play. Segments whose sound is still current (the same text, voice,
// model and settings: lib/radio-play.ts `lineIsCurrent`) are kept, so a retry or re-run only bills
// the missing ones; `force: true` regenerates everything.
//
// Each line is saved as soon as its sound is stored, the play is this process's run while it goes
// (a second generate is 409 `generation_in_progress`), Avbryt (`…/cancel`) stops it before the next
// line, and a play a process left `generating` is taken over (lib/radio-play-runs.ts).
const generateSchema = z.object({
  force: z.boolean().optional(),
  /** The register's voice model (lib/model-registry.ts); the default when left out. */
  model: z.string().optional(),
}).optional();

declareBody('POST', '/radio-plays/:id/generate', generateSchema);
router.post('/radio-plays/:id/generate', async (req, res) => {
  const parsed = generateSchema.safeParse(req.body);
  if (!parsed.success) {
    fail(res, 400, 'validation_failed', 'Validation failed', { details: parsed.error.errors });
    return;
  }
  const force = parsed.data?.force ?? false;
  // A voice model that is not the register's: 400 `unknown_model`, before anything else.
  let model: RegistryModel;
  try { model = voiceModel(parsed.data?.model); } catch (err) { sendError(res, err); return; }
  const id = req.params.id;
  let run: PlayRun | null = null;
  let jobDone = () => {};
  try {
    const radioPlay = await db.query.radioPlays.findFirst({
      where: eq(radioPlays.id, id),
    });
    if (!radioPlay) {
      fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
      return;
    }
    // Being generated: by this process, or (a shared database) lately by another one.
    if (radioPlay.status === 'generating' && !leftOver(radioPlay)) {
      inProgress(res, id);
      return;
    }

    const segments = (radioPlay.segments ?? []) as RadioSegment[];
    if (segments.length === 0) {
      fail(res, 400, 'no_dialogue', 'No dialogue segments to generate');
      return;
    }

    const voiceAssignments = (radioPlay.voiceAssignments || {}) as Record<string, string>;
    if (!Object.values(voiceAssignments)[0]) {
      fail(res, 400, 'no_voices_assigned', 'No voices assigned. Assign at least one character voice before generating.');
      return;
    }

    const todo = segmentsToSynthesize(segments, voiceAssignments, force, { model: model.id, settings: RADIO_VOICE_SETTINGS });
    if (todo.length === 0) {
      const [updated] = await db.update(radioPlays)
        .set({ status: 'completed', updatedAt: new Date() })
        .where(eq(radioPlays.id, id))
        .returning();
      res.json({ data: updated });
      return;
    }

    // Resolve the ElevenLabs key from the owning workspace
    const project = await db.query.projects.findFirst({ where: eq(projects.id, radioPlay.projectId) });
    const apiKey = await getElevenLabsKey(project?.workspaceId);
    // This process's run of the play (checked and set with no await between), and the play's
    // claim: one UPDATE, so that two processes on a shared database never both start it.
    run = beginRun(id);
    if (!run) { inProgress(res, id); return; }
    if (!(await claimForRun(id))) {
      endRun(id, run);
      run = null;
      inProgress(res, id);
      return;
    }
    // A paid job from here until every segment is stored (services/paid-jobs.ts).
    jobDone = beginPaidJob('radio-play');

    // Which voices are the user's own cloned ones (free; rule 9: a line made with one is marked,
    // and so is the clip it becomes on the timeline).
    const voices = await voicesById(apiKey);
    let stopped = false;
    for (const i of todo) {
      // Avbryt, or the play is gone: before the next line, never in the middle of one (a line
      // on its way is paid for: it is finished and saved).
      if (!(await mayContinue(id, run))) { stopped = true; break; }
      const seg = segments[i];
      const voiceId = voiceFor(seg, voiceAssignments)!;
      const { audioUrl, duration } = await synthesizeSegment(apiKey, voiceId, seg.line, model);
      const listed = voices.get(voiceId);
      const made: RadioSegment = {
        ...seg, audioUrl, duration, voiceId, voiceCloned: listed?.cloned === true, voiceModel: model.id,
        audioLine: seg.line, voiceSettings: { ...RADIO_VOICE_SETTINGS },
        ...(listed ? { voiceName: listed.name } : {}),
      };
      // SAVED AT ONCE: a process that ends after this line has it (the old sound of a changed
      // line stays on it until here).
      await saveLine(id, i, made);
    }

    const [updated] = stopped
      ? await db.select().from(radioPlays).where(eq(radioPlays.id, id))
      : await db.update(radioPlays)
        .set({ status: 'completed', updatedAt: new Date() })
        .where(eq(radioPlays.id, id))
        .returning();
    if (!updated) {
      fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
      return;
    }
    res.json({ data: updated });
  } catch (err) {
    // Revert to draft so the user can retry; the lines already made (and paid for) are saved.
    if (run) {
      await db.update(radioPlays)
        .set({ status: 'draft', updatedAt: new Date() })
        .where(and(eq(radioPlays.id, id), eq(radioPlays.status, 'generating')))
        .catch(() => {});
    }
    plog.error('Generate radio play error:', err);
    sendError(res, err);
  } finally {
    jobDone();
    if (run) endRun(id, run);
  }
});

/** 409 `generation_in_progress`: the play is being generated; the app reads it again and shows how far it has come. */
function inProgress(res: Response, id: string) {
  fail(res, 409, 'generation_in_progress', 'This radio play is being generated', { radioPlayId: id });
}

// Avbryt. The play goes back to `draft` at once and the run stops before its next
// line; a line already on its way is paid for, so it is finished and saved, and the answer (the
// play) comes when it is (at most CANCEL_WAIT_MS). Lines already made stay. 409 `not_generating`
// for a play that is not being generated.
declareBody('POST', '/radio-plays/:id/cancel', NO_BODY);
router.post('/radio-plays/:id/cancel', async (req, res) => {
  try {
    const id = req.params.id;
    const radioPlay = await db.query.radioPlays.findFirst({ where: eq(radioPlays.id, id) });
    if (!radioPlay) {
      fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
      return;
    }
    if (radioPlay.status !== 'generating' && !runningHere(id)) {
      fail(res, 409, 'not_generating', 'This radio play is not being generated');
      return;
    }
    const run = cancelRun(id);
    // In the database too: a run of another process (a shared PostgreSQL) reads it before its next line.
    await db.update(radioPlays)
      .set({ status: 'draft', updatedAt: new Date() })
      .where(and(eq(radioPlays.id, id), eq(radioPlays.status, 'generating')));
    if (run) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([run.finished, new Promise<void>((resolve) => { timer = setTimeout(resolve, CANCEL_WAIT_MS); })]);
      clearTimeout(timer);
    }
    const after = await db.query.radioPlays.findFirst({ where: eq(radioPlays.id, id) });
    if (!after) {
      fail(res, 404, 'not_found', 'Radio play not found', { what: 'radio_play' });
      return;
    }
    res.json({ data: after });
  } catch (err) {
    plog.error('Cancel radio play error:', err);
    sendError(res, err);
  }
});

export default router;
