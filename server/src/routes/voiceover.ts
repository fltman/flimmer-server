import { requireProviderKey } from '../services/workspace-keys.js';
import { beginPaidJob } from '../services/paid-jobs.js';
import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuid } from 'uuid';
import fs from 'fs';
import path from 'path';
import { eq, and, desc } from 'drizzle-orm';
import { requireAuth } from '../middleware/auth.js';
import { db } from '../db/index.js';
import { voiceovers } from '../db/schema.js';
import { sendError, fail } from '../lib/http-errors.js';
import { uploadsDir } from '../lib/paths.js';
import { plog } from '../lib/provider-log.js';
import { elevenLabsVoices, listedVoices, synthesizeSpeech, voiceModel, voicesById } from '../services/elevenlabs.js';
import { declareBody } from '../lib/strict-body.js';

const router = Router();

const UPLOAD_DIR = uploadsDir('voiceover');

// Ensure upload directory exists
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

interface VoiceoverEntry {
  id: string;
  url: string;
  duration: number;
  text: string;
  voiceId: string;
  voiceName: string;
  /** Made with one of the user's own cloned voices (rule 9: the clip it becomes is marked). */
  voiceCloned: boolean;
  sceneId?: string;
  createdAt: string;
}

/** This workspace's ElevenLabs key by the rules in services/workspace-keys.ts, or `missing_key`. */
function getApiKey(workspaceId?: string): Promise<string> {
  return requireProviderKey(workspaceId, 'elevenlabs');
}

/** Safely extract a single string param (Express v5 params can be string | string[]) */
function param(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

// ============================================
// GET /api/voiceover/voices — List available voices
// ============================================
router.get('/voiceover/voices', requireAuth, async (req, res) => {
  try {
    const workspaceId = req.query.workspaceId as string | undefined;
    const apiKey = await getApiKey(workspaceId);
    const response = await elevenLabsVoices(apiKey);

    if (!response.ok) {
      const errBody = await response.text();
      plog.error('ElevenLabs voices error:', response.status, errBody);
      fail(res, 502, 'provider_error', 'Failed to fetch voices from ElevenLabs', { provider: 'elevenlabs' });
      return;
    }

    // Every voice of the account, the user's own cloned ones included and marked (`cloned`).
    const voices = listedVoices(await response.json());

    res.json({ data: voices });
  } catch (err) {
    plog.error('Voices error:', err);
    sendError(res, err);
  }
});

// ============================================
// POST /api/projects/:projectId/voiceover/generate — Generate TTS audio
// ============================================
const generateSchema = z.object({
  text: z.string().min(1).max(5000),
  voiceId: z.string().min(1),
  workspaceId: z.string().optional(),
  sceneId: z.string().optional(),
  stability: z.number().min(0).max(1).default(0.5),
  similarityBoost: z.number().min(0).max(1).default(0.75),
  /** The register's voice model (lib/model-registry.ts); the default when left out. */
  model: z.string().optional(),
});

declareBody('POST', '/projects/:projectId/voiceover/generate', generateSchema);
router.post('/projects/:projectId/voiceover/generate', requireAuth, async (req, res) => {
  let jobDone = () => {};
  try {
    const projectId = param(req.params.projectId);
    const params = generateSchema.parse(req.body);
    // A voice model that is not the register's: 400 `unknown_model`, before the key is read.
    const model = voiceModel(params.model);
    const apiKey = await getApiKey(params.workspaceId);
    // A paid job from here until the sound is stored (services/paid-jobs.ts).
    jobDone = beginPaidJob('voice');

    // ElevenLabs, in the chosen model (services/elevenlabs.ts). A refusal comes back in
    // ElevenLabs' own words (it used to be "Failed to generate speech from ElevenLabs"), and an
    // answer that is not sound stores nothing.
    const buffer = await synthesizeSpeech(apiKey, params.voiceId, params.text, model, {
      stability: params.stability, similarity: params.similarityBoost,
    });

    // Save MP3 file
    const id = uuid();
    const filename = `${id}.mp3`;
    const filePath = path.join(UPLOAD_DIR, filename);
    fs.writeFileSync(filePath, buffer);

    // Estimate duration from file size (MP3 at ~128kbps = ~16KB/s)
    const fileSizeBytes = buffer.length;
    const estimatedDuration = Math.round((fileSizeBytes / 16000) * 10) / 10;

    // The voice's name, and whether it is one of the user's own cloned voices, from the voice
    // list (free); without the list, the id is the name and nothing is marked.
    const listed = (await voicesById(apiKey)).get(params.voiceId);
    const voiceName = listed?.name ?? params.voiceId;
    const voiceCloned = listed?.cloned === true;

    const entry: VoiceoverEntry = {
      id,
      url: `/uploads/voiceover/${filename}`,
      duration: estimatedDuration,
      text: params.text,
      voiceId: params.voiceId,
      voiceName,
      voiceCloned,
      sceneId: params.sceneId,
      createdAt: new Date().toISOString(),
    };

    // Persist to DB
    await db.insert(voiceovers).values({
      id,
      projectId,
      url: entry.url,
      duration: estimatedDuration,
      text: params.text,
      voiceId: params.voiceId,
      voiceName,
      voiceCloned,
      sceneId: params.sceneId ?? null,
    });

    res.json({ data: entry });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    plog.error('TTS generate error:', err);
    sendError(res, err);
  } finally {
    jobDone();
  }
});

// ============================================
// GET /api/projects/:projectId/voiceover — List voiceovers
// ============================================
router.get('/projects/:projectId/voiceover', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const rows = await db.select().from(voiceovers)
      .where(eq(voiceovers.projectId, projectId))
      .orderBy(desc(voiceovers.createdAt));
    res.json({ data: rows });
  } catch (err) {
    plog.error('List voiceovers error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// DELETE /api/projects/:projectId/voiceover/:voiceoverId — Delete a voiceover
// ============================================
router.delete('/projects/:projectId/voiceover/:voiceoverId', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const voiceoverId = param(req.params.voiceoverId);

    const deleted = await db.delete(voiceovers)
      .where(and(eq(voiceovers.id, voiceoverId), eq(voiceovers.projectId, projectId)))
      .returning({ id: voiceovers.id });

    if (deleted.length === 0) {
      fail(res, 404, 'not_found', 'Voiceover not found', { what: 'voiceover' });
      return;
    }

    // Delete file
    const filename = `${voiceoverId}.mp3`;
    const filePath = path.join(UPLOAD_DIR, filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    res.json({ data: { success: true } });
  } catch (err) {
    plog.error('Delete voiceover error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
