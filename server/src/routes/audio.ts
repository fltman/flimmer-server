import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuid } from 'uuid';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { and, eq, ne, or } from 'drizzle-orm';
import { requireAuth } from '../middleware/auth.js';
import { db } from '../db/index.js';
import { assets, audioTracks as audioTracksTable, shots, projects, timelineTracks, transcripts } from '../db/schema.js';
import { checkTranscript, textOf, transcriptBody, transcriptHits, transcriptJSON } from '../lib/transcript.js';
import { ownFileOf } from '../services/missing-media.js';
import { mediaCaller, StoredMediaGate, type MediaCaller } from '../lib/own-media.js';
import { inArray, isNull } from 'drizzle-orm';
import { activeShot } from '../db/active.js';
import { broadcastTracksChanged, ensureAudioTracks } from '../services/timeline-tracks.js';
import { TRACK_LOCKED } from './timeline-tracks.js';
import { broadcastToProject } from '../services/ws-broadcast.js';
import { afterUpload } from '../policy.js';
import { errorBody, fail, failWith, failUnexpected } from '../lib/http-errors.js';
import { runMedia, refusedFormat, MediaFormatRefusedError } from '../services/ffmpeg-exec.js';
import { readWavComment, readWavInfo, wavPeaks } from '../lib/wav.js';
import { storedDuration } from '../lib/media-duration.js';
import { utf8Names } from '../lib/upload-name.js';
import { uploadsDir } from '../lib/paths.js';

import { clientMessage } from '../lib/client-errors.js';
import { NO_BODY, declareBody, declareForm, unknownFieldAnswer } from '../lib/strict-body.js';
import { freeBytes } from '../services/project-package/jobs.js';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import { onlyTypes, receiveFile } from '../lib/form-upload.js';
import { planTakeGroup, takeGroupBody, takeGroupShapeRefusal, type TakeGroupBody, type TakeGroupPlan, type TakeGroupRefusal, type TakeRow } from '../lib/take-groups.js';
import { clonedVoiceFromNote, clonedVoiceOf, clonedVoiceSchema, type ClonedVoice } from '../lib/cloned-voice.js';
import { REDO_KEPT_MAX_AGE_MS, dropKeptAudio, keepAudioFile, keptAudio, takeBackKeptAudio } from '../services/redo-kept-audio.js';
const router = Router();

const UPLOAD_DIR = uploadsDir('audio');

// Ensure upload directory exists
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// Multer config for audio uploads
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, _file, cb) => {
    const id = uuid();
    const ext = path.extname(_file.originalname) || '.wav';
    cb(null, `${id}${ext}`);
  },
});

const AUDIO_MAX_BYTES = 100 * 1024 * 1024; // 100MB
const upload = multer(utf8Names({
  storage,
  limits: { fileSize: AUDIO_MAX_BYTES },
  // A file that is not sound is refused by name (415), never a 500 (lib/form-upload.ts).
  fileFilter: onlyTypes((file) => file.mimetype.startsWith('audio/'), 'audio files (audio/*: WAV, MP3, AAC/M4A, FLAC, OGG, WebM)'),
}));

// In-memory store
interface AudioEntry {
  id: string;
  projectId: string;
  sceneId?: string;
  filename: string;
  originalName: string;
  url: string;
  duration: number;
  waveform: number[];
  startTime: number;
  endTime: number;
  timelineOffset: number;
  volume: number;
  /** Silenced with a flag (a sibling take's original): volume, fades and trim are kept. The
   * render leaves it out and an export writes it disabled. */
  muted: boolean;
  linkedShotId?: string;
  clipRelativeOffset: number;
  fadeIn: number;
  fadeOut: number;
  /** The track this one was made from (a new take from a sibling app), if any. */
  sourceTrackId?: string;
  /** The timeline track (row) the clip sits in. */
  trackId?: string;
  /** The take group it is in (collapsed takes, lib/take-groups.ts); left out when in none. */
  takeGroupId?: string;
  /** It is its group's active take. Always there (false when in no group). */
  takeActive: boolean;
  /** Made with a cloned voice (rule 9, lib/cloned-voice.ts); left out when not. */
  clonedVoice?: ClonedVoice;
  createdAt: string;
}

/** Whether a timeline track is locked (its clips can't be edited, moved or deleted). */
async function isLocked(trackId: string | null | undefined): Promise<boolean> {
  if (!trackId) return false;
  const row = await db.query.timelineTracks.findFirst({ where: eq(timelineTracks.id, trackId), columns: { locked: true } });
  return row?.locked === true;
}

/** The clip's current timeline track, if any. */
async function trackOf(clipId: string): Promise<string | null> {
  const [row] = await db.select({ trackId: audioTracksTable.trackId }).from(audioTracksTable).where(eq(audioTracksTable.id, clipId));
  return row?.trackId ?? null;
}

/** Get audio tracks for a project (used by lipsync generation) */
export async function getAudioTracks(projectId: string): Promise<AudioEntry[]> {
  // Every clip sits in a timeline track (the project's first read creates them).
  const ensured = await ensureAudioTracks(projectId);
  if (ensured.created > 0) void broadcastTracksChanged(projectId);
  const rows = await db.select().from(audioTracksTable).where(eq(audioTracksTable.projectId, projectId));

  // Self-heal: a track linked to a shot but missing sceneId can't be story-scoped
  // by the client filters, so it leaks into every story. Backfill sceneId from the
  // linked shot's scene once, here, so old data stops leaking across episodes.
  const needHeal = rows.filter((r) => !r.sceneId && r.linkedShotId);
  for (const r of needHeal) {
    const [shotRow] = await db.select({ sceneId: shots.sceneId })
      .from(shots).where(and(eq(shots.id, r.linkedShotId!), activeShot));
    if (shotRow?.sceneId) {
      r.sceneId = shotRow.sceneId;
      await db.update(audioTracksTable)
        .set({ sceneId: shotRow.sceneId })
        .where(eq(audioTracksTable.id, r.id));
    }
  }

  return rows.map((r) => ({
    id: r.id,
    projectId: r.projectId,
    sceneId: r.sceneId ?? undefined,
    filename: r.filename,
    originalName: r.originalName,
    url: r.url,
    duration: r.duration,
    waveform: (r.waveform || []) as number[],
    startTime: r.startTime,
    endTime: r.endTime,
    timelineOffset: r.timelineOffset,
    volume: r.volume,
    muted: r.muted === true,
    linkedShotId: r.linkedShotId ?? undefined,
    clipRelativeOffset: r.clipRelativeOffset,
    fadeIn: r.fadeIn,
    fadeOut: r.fadeOut,
    sourceTrackId: r.sourceTrackId ?? undefined,
    trackId: r.trackId ?? undefined,
    takeGroupId: r.takeGroupId ?? undefined,
    takeActive: r.takeActive === true,
    ...(clonedVoiceOf(r.clonedVoice) ? { clonedVoice: clonedVoiceOf(r.clonedVoice)! } : {}),
    createdAt: r.createdAt.toISOString(),
  }));
}

/** Tell the project's other clients that its audio tracks changed (the timeline reloads
 * them). The audio routes sent nothing before, so a collaborator's move, trim, fade or new
 * clip only showed after a reload. */
async function broadcastAudioChanged(projectId: string, trackId: string) {
  try {
    const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { workspaceId: true } });
    if (project) {
      await broadcastToProject(projectId, project.workspaceId, {
        type: 'audio:changed', payload: { projectId, trackId }, timestamp: new Date().toISOString(),
      });
    }
  } catch (err) {
    console.error('Audio broadcast failed:', err);
  }
}

/** Safely extract a single string param (Express v5 params can be string | string[]) */
function param(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

/**
 * Waveform peaks of an audio file at ~100 per second (at most 10 000), normalised so the
 * loudest is 1. A WAV file is read in its own sample format (16 or 24-bit integer, float…: the
 * upload keeps a WAV as it is) and in pieces, never whole: a one-hour mix is about 1 GB. Any
 * other file is read as 16-bit samples, a usable approximation (uploads are converted to WAV).
 */
export function extractWaveform(filePath: string, durationSec: number): number[] {
  const samplesPerSecond = 100;
  const totalPeaks = Math.min(10000, Math.max(1, Math.round(durationSec * samplesPerSecond)));
  const info = readWavInfo(filePath);
  const peaks = info ? wavPeaks(filePath, info, totalPeaks)
    : wavPeaks(filePath, { format: 1, channels: 1, sampleRate: 1, bitsPerSample: 16, blockAlign: 2, dataStart: 0,
      dataBytes: fs.statSync(filePath).size, duration: 0 }, totalPeaks);
  if (!peaks.some((p) => p > 0) && (!info || info.dataBytes === 0)) {
    // Nothing to read: a synthetic waveform, as before.
    return Array.from({ length: totalPeaks }, () => Math.random() * 0.6 + 0.1);
  }
  let maxPeak = 0.001;
  for (const p of peaks) { if (p > maxPeak) maxPeak = p; }
  return peaks.map((p) => p / maxPeak);
}

/**
 * Get accurate audio duration using ffprobe, stored to the millisecond and never longer than
 * the file (see `storedDuration`). Falls back to file-size estimate if ffprobe fails.
 */
export function getAccurateDuration(filePath: string, _mimetype?: string): number {
  // Try ffprobe first for accurate duration
  try {
    const result = runMedia('ffprobe', ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath], 10000)
      .toString().trim();
    const dur = parseFloat(result);
    if (dur > 0 && isFinite(dur)) {
      return storedDuration(dur);
    }
  } catch { /* fall through to estimate */ }

  // Fallback (no ffprobe: a local helper started without ffmpeg): a WAV's length from its own
  // header, whatever its sample format and whatever chunks come before the samples.
  const info = readWavInfo(filePath);
  if (info && info.duration > 0) return storedDuration(info.duration);
  const bytes = fs.statSync(filePath).size;

  // Generic fallback (~128kbps)
  return storedDuration(bytes / 16000);
}

/**
 * Records an uploaded file (already in UPLOAD_DIR as `filename`) as a new audio clip of the
 * project and puts it in a timeline track. A new take (`sourceTrackId`) starts where its
 * original is unless an offset was given (the app then copies the original's mix), so the
 * track it is put in has room for it there: next to the original, not on top of it, unless a
 * `trackId` says which track.
 */
async function recordAudioClip(o: {
  id: string; projectId: string; sceneId?: string; sourceTrackId?: string; trackId?: string;
  timelineOffset: number; offsetGiven: boolean;
  filename: string; originalName: string; duration: number; waveform: number[];
}): Promise<{ entry: AudioEntry; ensured: { created: number } }> {
  const entry: AudioEntry = {
    id: o.id,
    projectId: o.projectId,
    sceneId: o.sceneId || undefined,
    filename: o.filename,
    originalName: o.originalName,
    url: `/uploads/audio/${o.filename}`,
    duration: o.duration,
    waveform: o.waveform,
    startTime: 0,
    endTime: o.duration,
    timelineOffset: o.timelineOffset,
    volume: 1,
    muted: false,
    clipRelativeOffset: 0,
    fadeIn: 0,
    fadeOut: 0,
    sourceTrackId: o.sourceTrackId,
    // A new clip is in no take group (only PUT …/take-groups/:id puts it in one).
    takeActive: false,
    createdAt: new Date().toISOString(),
  };
  let placement: { timelineOffset: number; linkedShotId: string | null; clipRelativeOffset: number } | null = null;
  let clonedVoice: ClonedVoice | null = null;
  if (o.sourceTrackId) {
    const [source] = await db.select().from(audioTracksTable).where(eq(audioTracksTable.id, o.sourceTrackId));
    // A take of speech made with a cloned voice is still that voice: it gets its original's mark.
    clonedVoice = source ? clonedVoiceOf(source.clonedVoice) : null;
    if (clonedVoice) entry.clonedVoice = clonedVoice;
    if (source && !o.offsetGiven) {
      placement = { timelineOffset: source.timelineOffset, linkedShotId: source.linkedShotId, clipRelativeOffset: source.clipRelativeOffset };
      entry.timelineOffset = source.timelineOffset;
      entry.linkedShotId = source.linkedShotId ?? undefined;
      entry.clipRelativeOffset = source.clipRelativeOffset;
    }
  }
  // A WAV that says it contains speech made with a cloned voice (its LIST/INFO comment, which
  // Jämmer's Overdub writes) is marked as such.
  if (!clonedVoice) {
    clonedVoice = clonedVoiceFromNote(readWavComment(path.join(UPLOAD_DIR, o.filename)));
    if (clonedVoice) entry.clonedVoice = clonedVoice;
  }
  await db.insert(audioTracksTable).values({
    id: entry.id,
    projectId: o.projectId,
    sceneId: o.sceneId || null,
    filename: entry.filename,
    originalName: entry.originalName,
    url: entry.url,
    duration: entry.duration,
    waveform: entry.waveform,
    startTime: entry.startTime,
    endTime: entry.endTime,
    timelineOffset: placement?.timelineOffset ?? o.timelineOffset,
    linkedShotId: placement?.linkedShotId ?? null,
    clipRelativeOffset: placement?.clipRelativeOffset ?? 0,
    sourceTrackId: o.sourceTrackId ?? null,
    trackId: o.trackId ?? null,
    clonedVoice,
  });
  const ensured = await ensureAudioTracks(o.projectId);
  entry.trackId = (await trackOf(entry.id)) ?? undefined;
  return { entry, ensured };
}

// ============================================
// POST /api/projects/:projectId/audio/upload — Upload audio file
// ============================================
const audioForm = declareForm('POST', '/projects/:projectId/audio/upload', ['sceneId', 'sourceTrackId', 'trackId', 'timelineOffset']);
router.post(
  '/projects/:projectId/audio/upload',
  requireAuth,
  receiveFile(upload.single('file'), { fileFields: ['file'], maxBytes: AUDIO_MAX_BYTES }),
  afterUpload,
  audioForm,
  async (req, res) => {
    try {
      const projectId = param(req.params.projectId);
      const file = req.file;

      if (!file) {
        fail(res, 400, 'no_file', 'No audio file provided');
        return;
      }

      const sceneId = req.body?.sceneId as string | undefined;
      // Optional: the track this file is a new take of (the policy checked it is in this project).
      const sourceTrackId = typeof req.body?.sourceTrackId === 'string' && req.body.sourceTrackId
        ? req.body.sourceTrackId as string : undefined;
      if (sourceTrackId && !z.string().uuid().safeParse(sourceTrackId).success) {
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
        fail(res, 400, 'invalid_request', 'sourceTrackId must be an audio track id');
        return;
      }
      // Optional: the timeline track to put it in (the policy checked it is in this project)
      // and where on the timeline it starts. Without a track it goes to the first track with
      // room at that place.
      const trackId = typeof req.body?.trackId === 'string' && req.body.trackId ? req.body.trackId as string : undefined;
      const offsetField = Number(req.body?.timelineOffset ?? 0);
      const timelineOffset = Number.isFinite(offsetField) && offsetField > 0 ? Math.round(offsetField * 1000) / 1000 : 0;
      if (trackId && !z.string().uuid().safeParse(trackId).success) {
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
        fail(res, 400, 'invalid_request', 'trackId must be a timeline track id');
        return;
      }
      if (await isLocked(trackId)) {
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
        failWith(res, 423, TRACK_LOCKED);
        return;
      }
      const id = path.basename(file.filename, path.extname(file.filename));

      // Convert to WAV on import to eliminate VBR MP3 seeking inconsistencies
      // between browser <audio> element and ffmpeg (causes growing lipsync offset)
      let audioPath = file.path;
      let audioFilename = file.filename;
      const isWav = file.mimetype === 'audio/wav' || file.mimetype === 'audio/wave' || file.mimetype === 'audio/x-wav';
      if (!isWav) {
        const wavFilename = `${id}.wav`;
        const wavPath = path.join(UPLOAD_DIR, wavFilename);
        try {
          runMedia('ffmpeg', ['-y', '-i', file.path, '-c:a', 'pcm_s16le', wavPath], 300000);
          // Remove original compressed file
          if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
          audioPath = wavPath;
          audioFilename = wavFilename;
          console.log(`[Audio] Converted ${file.originalname} to WAV: ${wavFilename}`);
        } catch (convErr) {
          // A file this server's ffmpeg will not open at all (a format that is not on the
          // list of services/ffmpeg-exec.ts, or nothing ffmpeg knows) is refused here, with
          // its format and what to do, instead of being kept as a track nothing can play or
          // render. Anything else (no ffmpeg on this machine, a codec it lacks) keeps the
          // original, as before.
          const refused = refusedFormat(file.path);
          if (refused) {
            for (const leftover of [file.path, wavPath]) if (fs.existsSync(leftover)) fs.unlinkSync(leftover);
            throw new MediaFormatRefusedError(refused, file.originalname);
          }
          console.warn('[Audio] WAV conversion failed, using original:', convErr);
          // Fall through with original file
        }
      }

      const duration = getAccurateDuration(audioPath, isWav ? 'audio/wav' : file.mimetype);
      const waveform = extractWaveform(audioPath, duration);

      const { entry, ensured } = await recordAudioClip({
        id, projectId, sceneId, sourceTrackId, trackId, timelineOffset, offsetGiven: !!req.body?.timelineOffset,
        filename: audioFilename, originalName: file.originalname, duration, waveform,
      });

      res.json({ data: entry });
      void broadcastAudioChanged(projectId, entry.id);
      if (ensured.created > 0) void broadcastTracksChanged(projectId);
    } catch (err) {
      if (err instanceof MediaFormatRefusedError) { failWith(res, err.status, { ...errorBody(err), format: err.format }); return; }
      console.error('Audio upload error:', err);
      failUnexpected(res, err);
    }
  },
);

// ============================================
// POST /api/projects/:projectId/audio/upload-wav?name=… — a WAV file as the body, streamed
// ============================================
/** A WAV this route takes may be this large: a one-hour 24-bit stereo mix at 48 kHz is about
 * 1 GB (a sibling app's "Send to Flimmer"). The form upload above stays at 100 MB. */
export const WAV_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const WAV_TYPES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave']);
const WAV_QUERY = ['name', 'sceneId', 'sourceTrackId', 'trackId', 'timelineOffset', 'id'] as const;

/** Streams the request's body to `file`, at most `max` bytes (false when it was more). */
async function receiveBody(req: import('express').Request, file: string, max: number): Promise<boolean> {
  let seen = 0;
  let over = false;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      if (seen > max) { over = true; done(new Error('too large')); return; }
      done(null, chunk);
    },
  });
  try {
    await pipeline(req, limit, fs.createWriteStream(file, { mode: 0o600, flags: 'wx' }));
    return true;
  } catch (err) {
    if (over) return false;
    throw err;
  }
}

declareBody('POST', '/projects/:projectId/audio/upload-wav', NO_BODY, {
  why: 'the body is the WAV file itself (audio/wav), streamed to disk; the query takes name, sceneId, sourceTrackId, trackId, timelineOffset and id',
});
router.post('/projects/:projectId/audio/upload-wav', requireAuth, async (req, res) => {
  const projectId = param(req.params.projectId);
  const unknown = Object.keys(req.query).filter((k) => k !== 'token' && !(WAV_QUERY as readonly string[]).includes(k)).sort();
  if (unknown.length) { failWith(res, 400, unknownFieldAnswer(unknown, [...WAV_QUERY])); return; }
  const q = (k: (typeof WAV_QUERY)[number]) => (typeof req.query[k] === 'string' && req.query[k] ? String(req.query[k]) : undefined);
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!WAV_TYPES.has(type)) {
    fail(res, 415, 'unsupported_file_type', 'Send the WAV file itself as the body, with Content-Type audio/wav');
    return;
  }
  const name = (q('name') ?? 'audio.wav').replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200);
  for (const key of ['sceneId', 'sourceTrackId', 'trackId', 'id'] as const) {
    const v = q(key);
    if (v && !z.string().uuid().safeParse(v).success) { fail(res, 400, 'invalid_request', `${key} must be an id`); return; }
  }
  // `id`: the clip's id, given by the client: a redo in the app puts a clip it took away back
  // with the id it had (`server.redoIds`), so what refers to it (a transcript, a sibling's
  // export) still finds it. Never an id that is in use.
  const givenId = q('id');
  if (givenId) {
    const [taken] = await db.select({ id: audioTracksTable.id }).from(audioTracksTable).where(eq(audioTracksTable.id, givenId));
    if (taken) { fail(res, 409, 'already_exists', 'An audio clip with this id exists', { what: 'audio_track' }); return; }
  }
  const offsetField = Number(q('timelineOffset') ?? 0);
  const timelineOffset = Number.isFinite(offsetField) && offsetField > 0 ? Math.round(offsetField * 1000) / 1000 : 0;
  const trackId = q('trackId');
  if (await isLocked(trackId)) { failWith(res, 423, TRACK_LOCKED); return; }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > WAV_UPLOAD_MAX_BYTES) {
    fail(res, 413, 'file_too_large', 'The WAV file is over the size limit', { maxBytes: WAV_UPLOAD_MAX_BYTES });
    return;
  }
  // Room for the file and a margin, before a byte is written.
  // `AUDIO_FREE_BYTES` (tests only) says what the volume has instead of asking it.
  const forced = Number(process.env.AUDIO_FREE_BYTES);
  const free = process.env.AUDIO_FREE_BYTES && Number.isFinite(forced) ? forced : freeBytes(UPLOAD_DIR);
  const needed = (Number.isFinite(declared) && declared > 0 ? declared : 0) + 64 * 1024 * 1024;
  if (free !== null && free < needed) {
    fail(res, 507, 'not_enough_space', 'There is not enough free space on the server for this file', { needed, available: free });
    return;
  }
  const id = givenId ?? uuid();
  const filename = `${id}.wav`;
  const target = path.join(UPLOAD_DIR, filename);
  const partial = `${target}.part`;
  const removeAll = () => { for (const f of [partial, target]) if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch { /* gone */ } } };
  try {
    if (!(await receiveBody(req, partial, WAV_UPLOAD_MAX_BYTES))) {
      removeAll();
      fail(res, 413, 'file_too_large', 'The WAV file is over the size limit', { maxBytes: WAV_UPLOAD_MAX_BYTES });
      return;
    }
    // Decided by the content, not the name or the type.
    const info = readWavInfo(partial);
    if (!info || info.format !== 1 || ![16, 24, 32].includes(info.bitsPerSample) || info.dataBytes < info.blockAlign) {
      removeAll();
      fail(res, 415, 'unsupported_file_type', 'The body is not a WAV file with integer PCM samples (16, 24 or 32 bit)');
      return;
    }
    fs.renameSync(partial, target);
    const duration = getAccurateDuration(target);
    const waveform = extractWaveform(target, duration);
    const { entry, ensured } = await recordAudioClip({
      id, projectId, sceneId: q('sceneId'), sourceTrackId: q('sourceTrackId'), trackId, timelineOffset,
      offsetGiven: q('timelineOffset') !== undefined, filename, originalName: name, duration, waveform,
    });
    res.json({ data: entry });
    void broadcastAudioChanged(projectId, entry.id);
    if (ensured.created > 0) void broadcastTracksChanged(projectId);
  } catch (err) {
    removeAll();
    if (res.headersSent) return;
    console.error('WAV upload error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// GET /api/projects/:projectId/audio — List audio tracks
// ============================================
router.get('/projects/:projectId/audio', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const entries = await getAudioTracks(projectId);
    res.json({ data: entries });
  } catch (err) {
    console.error('List audio error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// DELETE /api/projects/:projectId/audio/:audioId — Delete audio track
// `?keepFile=true` (an undo in the app, `server.redoKeepsFiles`): the row goes, the file is
// kept for the redo (services/redo-kept-audio.ts) and the answer says `kept: true`.
// ============================================
router.delete('/projects/:projectId/audio/:audioId', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const audioId = param(req.params.audioId);
    const keepFile = req.query.keepFile === 'true';
    const entries = await getAudioTracks(projectId);
    const entry = entries.find((e) => e.id === audioId);

    if (!entry) {
      fail(res, 404, 'not_found', 'Audio track not found', { what: 'audio_track' });
      return;
    }
    if (await isLocked(entry.trackId)) {
      failWith(res, 423, TRACK_LOCKED);
      return;
    }

    // The row first, then the file: a backup taken in between must never hold a row whose
    // file is gone (docs/STANDALONE.md, "Durability and backups").
    await db.delete(audioTracksTable).where(eq(audioTracksTable.id, audioId));

    let kept = false;
    if (keepFile) {
      try { kept = keepAudioFile(UPLOAD_DIR, { id: audioId, projectId, filename: entry.filename }); }
      catch (err) { console.warn('Keep audio file for a redo:', err); }
    }
    const filePath = path.join(UPLOAD_DIR, entry.filename);
    if (!kept && fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch (err) { console.warn('Delete audio file:', err); }
    }

    res.json({ data: keepFile ? { success: true, kept } : { success: true } });
    void broadcastAudioChanged(projectId, audioId);
  } catch (err) {
    console.error('Delete audio error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /api/projects/:projectId/audio/:audioId/restore-kept — A redo: the clip an undo took
// away with `?keepFile=true` is recorded again with its id, from the file the server kept.
// The body places it as `upload-wav`'s query does. 410 kept_file_gone when the file is no
// longer kept (its undo step went, or it was older than seven days), 409 when the id is in use.
// ============================================
const restoreKeptSchema = z.object({
  name: z.string().max(200).optional(),
  sceneId: z.string().uuid().optional(),
  sourceTrackId: z.string().uuid().optional(),
  trackId: z.string().uuid().optional(),
  timelineOffset: z.number().min(0).optional(),
}).strict();
declareBody('POST', '/projects/:projectId/audio/:audioId/restore-kept', restoreKeptSchema);
router.post('/projects/:projectId/audio/:audioId/restore-kept', requireAuth, async (req, res) => {
  const projectId = param(req.params.projectId);
  const audioId = param(req.params.audioId);
  try {
    if (!z.string().uuid().safeParse(audioId).success) { fail(res, 400, 'invalid_request', 'audioId must be an id'); return; }
    const body = restoreKeptSchema.parse(req.body ?? {});
    const [taken] = await db.select({ id: audioTracksTable.id }).from(audioTracksTable).where(eq(audioTracksTable.id, audioId));
    if (taken) { fail(res, 409, 'already_exists', 'An audio clip with this id exists', { what: 'audio_track' }); return; }
    const record = keptAudio(UPLOAD_DIR, audioId, projectId);
    if (!record) {
      fail(res, 410, 'kept_file_gone', `The file of audio clip ${audioId} is no longer kept on the server (it is kept while the undo step that took the clip away exists, at most ${REDO_KEPT_MAX_AGE_MS / 86_400_000} days)`);
      return;
    }
    if (await isLocked(body.trackId)) { failWith(res, 423, TRACK_LOCKED); return; }
    const target = takeBackKeptAudio(UPLOAD_DIR, record);
    const duration = getAccurateDuration(target);
    const waveform = extractWaveform(target, duration);
    const name = (body.name ?? record.filename).replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200);
    const offset = body.timelineOffset !== undefined ? Math.round(body.timelineOffset * 1000) / 1000 : 0;
    const { entry, ensured } = await recordAudioClip({
      id: audioId, projectId, sceneId: body.sceneId, sourceTrackId: body.sourceTrackId, trackId: body.trackId, timelineOffset: offset,
      offsetGiven: body.timelineOffset !== undefined, filename: record.filename, originalName: name, duration, waveform,
    });
    res.json({ data: entry });
    void broadcastAudioChanged(projectId, entry.id);
    if (ensured.created > 0) void broadcastTracksChanged(projectId);
  } catch (err) {
    if (res.headersSent) return;
    console.error('Restore kept audio error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// DELETE /api/projects/:projectId/audio/:audioId/kept — The undo step that kept the file is
// gone in the app (its history was cleared, the project closed): the file is deleted.
// ============================================
router.delete('/projects/:projectId/audio/:audioId/kept', requireAuth, async (req, res) => {
  try {
    const removed = dropKeptAudio(UPLOAD_DIR, param(req.params.audioId), param(req.params.projectId));
    res.json({ data: { removed } });
  } catch (err) {
    console.error('Drop kept audio error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// POST /api/projects/:projectId/audio/:audioId/relink-takes — An undo of the original's delete:
// the takes that were made of it (and were not deleted with it) lost their link when it went
// (source_track_id ON DELETE SET NULL); this links them to it again. Every take must be a clip
// of this project (the policy, and 404 here). A take without a link gets this one; a take that
// has it already is left (`unchanged`); a take linked to another clip is left as it is
// (`skipped`): it was linked again some other way. All or nothing, in one transaction.
// ============================================
const relinkTakesSchema = z.object({ takes: z.array(z.string().uuid()).min(1).max(500) }).strict();
declareBody('POST', '/projects/:projectId/audio/:audioId/relink-takes', relinkTakesSchema);
router.post('/projects/:projectId/audio/:audioId/relink-takes', requireAuth, async (req, res) => {
  const projectId = param(req.params.projectId);
  const audioId = param(req.params.audioId);
  try {
    const parsed = relinkTakesSchema.safeParse(req.body ?? {});
    if (!parsed.success) { fail(res, 400, 'invalid_request', 'The body is {"takes": [audio clip ids]}', { details: parsed.error.errors }); return; }
    const takes = [...new Set(parsed.data.takes)];
    if (takes.includes(audioId)) { fail(res, 400, 'invalid_request', 'A clip cannot be a take of itself', { clipId: audioId }); return; }
    type Refusal = { status: number; code: 'not_found' | 'invalid_request' | 'track_locked'; error: string; extra: Record<string, unknown> };
    const refuse = (status: number, code: Refusal['code'], error: string, extra: Record<string, unknown>) =>
      ({ refused: { status, code, error, extra } as Refusal, relinked: [] as string[], unchanged: [] as string[], skipped: [] as string[] });
    const outcome = await db.transaction(async (tx) => {
      const [original] = await tx.select({ id: audioTracksTable.id, sourceTrackId: audioTracksTable.sourceTrackId }).from(audioTracksTable)
        .where(and(eq(audioTracksTable.id, audioId), eq(audioTracksTable.projectId, projectId)));
      if (!original) return refuse(404, 'not_found', 'Audio track not found', { what: 'audio_track', clipId: audioId });
      const rows = await tx.select({ id: audioTracksTable.id, sourceTrackId: audioTracksTable.sourceTrackId, trackId: audioTracksTable.trackId })
        .from(audioTracksTable).where(and(inArray(audioTracksTable.id, takes), eq(audioTracksTable.projectId, projectId))).for('update');
      const missing = takes.find((id) => !rows.some((r) => r.id === id));
      if (missing) return refuse(404, 'not_found', 'Audio track not found', { what: 'audio_track', clipId: missing });
      // No take may be the original's own source, near or far: the link would make a circle.
      const chain = new Set<string>();
      for (let at: string | null = original.sourceTrackId, steps = 0; at && steps < 1000 && !chain.has(at); steps++) {
        chain.add(at);
        const [up] = await tx.select({ s: audioTracksTable.sourceTrackId }).from(audioTracksTable).where(eq(audioTracksTable.id, at));
        at = up?.s ?? null;
      }
      const circle = takes.find((id) => chain.has(id));
      if (circle) return refuse(400, 'invalid_request', 'That take is a source of the original: the link would make a circle', { clipId: circle });
      const relink = rows.filter((r) => r.sourceTrackId === null);
      const trackIds = [...new Set(relink.map((r) => r.trackId).filter((t): t is string => !!t))];
      const locked = new Set(trackIds.length
        ? (await tx.select({ id: timelineTracks.id }).from(timelineTracks).where(and(inArray(timelineTracks.id, trackIds), eq(timelineTracks.locked, true)))).map((t) => t.id)
        : []);
      const inLocked = relink.find((r) => r.trackId && locked.has(r.trackId));
      if (inLocked) return refuse(423, 'track_locked', TRACK_LOCKED.message, { clipId: inLocked.id });
      if (relink.length) await tx.update(audioTracksTable).set({ sourceTrackId: audioId }).where(inArray(audioTracksTable.id, relink.map((r) => r.id)));
      return { refused: null,
        relinked: takes.filter((id) => relink.some((r) => r.id === id)),
        unchanged: takes.filter((id) => rows.some((r) => r.id === id && r.sourceTrackId === audioId)),
        skipped: takes.filter((id) => rows.some((r) => r.id === id && r.sourceTrackId !== null && r.sourceTrackId !== audioId)),
      };
    });
    if (outcome.refused) {
      const r = outcome.refused;
      if (r.status === 423) { failWith(res, 423, { ...TRACK_LOCKED, ...r.extra }); return; }
      fail(res, r.status, r.code, r.error, r.extra);
      return;
    }
    res.json({ data: { relinked: outcome.relinked, unchanged: outcome.unchanged, skipped: outcome.skipped } });
    if (outcome.relinked.length) void broadcastAudioChanged(projectId, audioId);
  } catch (err) {
    if (res.headersSent) return;
    console.error('Relink takes error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// POST /api/projects/:projectId/audio/:audioId/trim — Trim audio
// ============================================
const trimSchema = z.object({
  startTime: z.number().min(0),
  endTime: z.number().min(0),
});

declareBody('POST', '/projects/:projectId/audio/:audioId/trim', trimSchema);
router.post('/projects/:projectId/audio/:audioId/trim', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const audioId = param(req.params.audioId);
    const { startTime, endTime } = trimSchema.parse(req.body);

    const entries = await getAudioTracks(projectId);
    const entry = entries.find((e) => e.id === audioId);

    if (!entry) {
      fail(res, 404, 'not_found', 'Audio track not found', { what: 'audio_track' });
      return;
    }

    if (endTime <= startTime) {
      fail(res, 400, 'invalid_request', 'endTime must be greater than startTime');
      return;
    }

    if (endTime > entry.duration) {
      fail(res, 400, 'invalid_request', 'endTime exceeds audio duration');
      return;
    }
    if (await isLocked(entry.trackId)) {
      failWith(res, 423, TRACK_LOCKED);
      return;
    }

    // Update trim points in database
    await db.update(audioTracksTable)
      .set({ startTime, endTime })
      .where(eq(audioTracksTable.id, audioId));
    entry.startTime = startTime;
    entry.endTime = endTime;

    // Slice waveform to match trimmed region
    const totalPeaks = entry.waveform.length;
    const startIdx = Math.round((startTime / entry.duration) * totalPeaks);
    const endIdx = Math.round((endTime / entry.duration) * totalPeaks);
    const trimmedWaveform = entry.waveform.slice(startIdx, endIdx);

    void broadcastAudioChanged(projectId, audioId);
    res.json({
      data: {
        ...entry,
        trimmedWaveform,
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Trim audio error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PATCH /api/projects/:projectId/audio/:audioId — Update audio track settings
// ============================================
const updateSchema = z.object({
  timelineOffset: z.number().min(0).optional(),
  volume: z.number().min(0).max(1).optional(),
  /** Silence the clip for everyone and in the render, keeping its volume, fades and trim. */
  muted: z.boolean().optional(),
  linkedShotId: z.string().uuid().nullable().optional(),
  clipRelativeOffset: z.number().min(0).optional(),
  fadeIn: z.number().min(0).optional(),
  fadeOut: z.number().min(0).optional(),
  startTime: z.number().min(0).optional(),
  endTime: z.number().min(0).optional(),
  /** Move the clip to another timeline track of the project (the policy checks the project). */
  trackId: z.string().uuid().optional(),
  /** Mark the clip as made with a cloned voice (rule 9, lib/cloned-voice.ts). Only set: null and
   * every other way to take the mark away are refused (400), so the mark stays. */
  clonedVoice: clonedVoiceSchema.optional(),
});

declareBody('PATCH', '/projects/:projectId/audio/:audioId', updateSchema);
router.patch('/projects/:projectId/audio/:audioId', requireAuth, async (req, res) => {
  try {
    const audioId = param(req.params.audioId);
    const updates = updateSchema.parse(req.body);

    // A locked track's clips stay as they are, and nothing moves into a locked track.
    const current = await trackOf(audioId);
    if (await isLocked(current) || (updates.trackId && updates.trackId !== current && await isLocked(updates.trackId))) {
      failWith(res, 423, TRACK_LOCKED);
      return;
    }

    // A take that is not its group's active take cannot be heard on its own (lib/take-groups.ts):
    // it becomes heard by being made the active take. A lone clip left with a group id is no group.
    if (updates.muted === false) {
      const [row] = await db.select({ takeGroupId: audioTracksTable.takeGroupId, takeActive: audioTracksTable.takeActive })
        .from(audioTracksTable).where(eq(audioTracksTable.id, audioId));
      if (row?.takeGroupId && !row.takeActive) {
        const members = await db.select({ id: audioTracksTable.id }).from(audioTracksTable)
          .where(eq(audioTracksTable.takeGroupId, row.takeGroupId));
        if (members.length >= 2) {
          fail(res, 409, 'take_not_active', 'This clip is a take that is not its group\'s active take: make it the active take to hear it',
            { takeGroupId: row.takeGroupId });
          return;
        }
      }
    }

    const setObj: Record<string, unknown> = {};
    if (updates.trackId !== undefined) setObj.trackId = updates.trackId;
    if (updates.timelineOffset !== undefined) setObj.timelineOffset = updates.timelineOffset;
    if (updates.volume !== undefined) setObj.volume = updates.volume;
    if (updates.muted !== undefined) setObj.muted = updates.muted;
    if (updates.linkedShotId !== undefined) {
      setObj.linkedShotId = updates.linkedShotId;
      // Linking or freeing it by hand forgets the shot it followed before that shot was deleted.
      setObj.unlinkedFromShotId = null;
      // Stamp the track's sceneId from the linked shot's scene. Without this the
      // track stays story-unscoped and shows up in every episode's NLE — the
      // "audio follows the film into a new story" bug.
      if (updates.linkedShotId) {
        const [shotRow] = await db.select({ sceneId: shots.sceneId })
          .from(shots).where(and(eq(shots.id, updates.linkedShotId), activeShot));
        if (!shotRow) {
          fail(res, 400, 'invalid_request', 'linkedShotId: no such shot (it may be deleted)');
          return;
        }
        if (shotRow.sceneId) setObj.sceneId = shotRow.sceneId;
      }
    }
    if (updates.clipRelativeOffset !== undefined) setObj.clipRelativeOffset = updates.clipRelativeOffset;
    if (updates.fadeIn !== undefined) setObj.fadeIn = updates.fadeIn;
    if (updates.fadeOut !== undefined) setObj.fadeOut = updates.fadeOut;
    if (updates.startTime !== undefined) setObj.startTime = updates.startTime;
    if (updates.endTime !== undefined) setObj.endTime = updates.endTime;
    if (updates.clonedVoice !== undefined) setObj.clonedVoice = clonedVoiceOf(updates.clonedVoice);

    if (Object.keys(setObj).length === 0) {
      fail(res, 400, 'invalid_request', 'No valid fields to update');
      return;
    }

    await db.update(audioTracksTable)
      .set(setObj as any)
      .where(eq(audioTracksTable.id, audioId));

    res.json({ data: { success: true } });
    void broadcastAudioChanged(param(req.params.projectId), audioId);
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Update audio error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PUT /api/projects/:projectId/take-groups/:groupId — A whole take group at once (collapsed
// takes, lib/take-groups.ts): the body is the group after the write, `released` what leaves it
// with its mute, `ifActiveId` the active take the client saw (409 stale otherwise). All or
// nothing in one transaction; the answer's `before` is the body that undoes it.
// ============================================
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** One group's check and write inside a transaction: the refusal, or the plan it carried out. */
async function writeTakeGroup(tx: Tx, projectId: string, groupId: string, body: TakeGroupBody): Promise<TakeGroupRefusal | TakeGroupPlan> {
  const named = [...body.members, ...(body.released ?? [])].map((m) => m.id);
  // The group id is the project's own: another project's group is never written into.
  const [elsewhere] = await tx.select({ id: audioTracksTable.id }).from(audioTracksTable)
    .where(and(eq(audioTracksTable.takeGroupId, groupId), ne(audioTracksTable.projectId, projectId))).limit(1);
  if (elsewhere) return { status: 409, code: 'already_exists', error: 'A take group with this id exists in another project', extra: { what: 'take_group' } };
  const inGroup = eq(audioTracksTable.takeGroupId, groupId);
  const rows: TakeRow[] = await tx.select({
    id: audioTracksTable.id, takeGroupId: audioTracksTable.takeGroupId, takeActive: audioTracksTable.takeActive,
    muted: audioTracksTable.muted, trackId: audioTracksTable.trackId,
  }).from(audioTracksTable)
    .where(and(eq(audioTracksTable.projectId, projectId), named.length ? or(inArray(audioTracksTable.id, named), inGroup) : inGroup))
    .for('update');
  const trackIds = [...new Set(rows.map((r) => r.trackId).filter((t): t is string => !!t))];
  const locked = new Set(trackIds.length
    ? (await tx.select({ id: timelineTracks.id }).from(timelineTracks)
      .where(and(inArray(timelineTracks.id, trackIds), eq(timelineTracks.locked, true)))).map((t) => t.id)
    : []);
  const plan = planTakeGroup(groupId, body, rows, locked);
  if ('status' in plan) return plan;
  // No active take while the rows change (one per group, the unique index), then the new one.
  for (const w of plan.writes) {
    await tx.update(audioTracksTable).set({ takeGroupId: w.takeGroupId, takeActive: false, muted: w.muted })
      .where(eq(audioTracksTable.id, w.id));
  }
  const activeWrite = plan.writes.find((w) => w.takeActive);
  if (activeWrite) await tx.update(audioTracksTable).set({ takeActive: true }).where(eq(audioTracksTable.id, activeWrite.id));
  return plan;
}

declareBody('PUT', '/projects/:projectId/take-groups/:groupId', takeGroupBody);
router.put('/projects/:projectId/take-groups/:groupId', requireAuth, async (req, res) => {
  const projectId = param(req.params.projectId);
  const groupId = param(req.params.groupId);
  try {
    if (!z.string().uuid().safeParse(groupId).success) { fail(res, 400, 'invalid_request', 'groupId must be an id'); return; }
    const parsed = takeGroupBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      fail(res, 400, 'invalid_request', 'The body is not a take group: activeId (an id or null), members and released ([{ id, muted }]), ifActiveId (an id or null)',
        { details: parsed.error.errors });
      return;
    }
    const body = parsed.data;
    const shape = takeGroupShapeRefusal(body);
    if (shape) { fail(res, shape.status, shape.code, shape.error, shape.extra); return; }
    const outcome = await db.transaction((tx) => writeTakeGroup(tx, projectId, groupId, body));
    if ('status' in outcome) { fail(res, outcome.status, outcome.code, outcome.error, outcome.extra); return; }
    res.json({ data: { group: outcome.group, before: outcome.before } });
    if (outcome.writes.length > 0) void broadcastAudioChanged(projectId, outcome.group.activeId ?? groupId);
  } catch (err) {
    if (res.headersSent) return;
    console.error('Take group error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// PUT /api/projects/:projectId/take-groups — Several take groups at once, in ONE transaction:
// each with its own `ifActiveId`; when one group is refused (409 stale among them) NO group is
// written, and the answer names that group (`groupId`, `index`). A sibling plan's undo, redo and
// cancel write every group of the plan this way.
// ============================================
const takeGroupBatchBody = z.object({
  groups: z.array(takeGroupBody.extend({ id: z.string().uuid() })).min(1).max(100),
}).strict();
/** A group of a batch was refused: the transaction rolls back, and the answer names the group. */
class TakeGroupBatchRefused extends Error {
  constructor(readonly refusal: TakeGroupRefusal, readonly groupId: string, readonly index: number) { super(refusal.error); }
}
declareBody('PUT', '/projects/:projectId/take-groups', takeGroupBatchBody);
router.put('/projects/:projectId/take-groups', requireAuth, async (req, res) => {
  const projectId = param(req.params.projectId);
  try {
    const parsed = takeGroupBatchBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      fail(res, 400, 'invalid_request', 'The body is {"groups": [take groups, each with its id]}: id, activeId (an id or null), members and released ([{ id, muted }]), ifActiveId (an id or null)',
        { details: parsed.error.errors });
      return;
    }
    const groups = parsed.data.groups;
    const twice = groups.find((g, i) => groups.findIndex((o) => o.id === g.id) !== i);
    if (twice) { fail(res, 400, 'invalid_request', 'A take group is named twice in the batch', { groupId: twice.id }); return; }
    for (const [index, g] of groups.entries()) {
      const { id, ...body } = g;
      const shape = takeGroupShapeRefusal(body);
      if (shape) { fail(res, shape.status, shape.code, shape.error, { ...shape.extra, groupId: id, index }); return; }
    }
    let written: { id: string; plan: TakeGroupPlan }[];
    try {
      written = await db.transaction(async (tx) => {
        const done: { id: string; plan: TakeGroupPlan }[] = [];
        for (const [index, g] of groups.entries()) {
          const { id, ...body } = g;
          const outcome = await writeTakeGroup(tx, projectId, id, body);
          if ('status' in outcome) throw new TakeGroupBatchRefused(outcome, id, index);
          done.push({ id, plan: outcome });
        }
        return done;
      });
    } catch (err) {
      if (err instanceof TakeGroupBatchRefused) {
        fail(res, err.refusal.status, err.refusal.code, err.refusal.error, { ...err.refusal.extra, groupId: err.groupId, index: err.index });
        return;
      }
      throw err;
    }
    // `before` undoes the whole batch: each group's own before, in the opposite order.
    res.json({ data: {
      groups: written.map((w) => ({ group: w.plan.group, before: w.plan.before })),
      before: { groups: [...written].reverse().map((w) => ({ id: w.id, ...w.plan.before })) },
    } });
    const changed = written.find((w) => w.plan.writes.length > 0);
    if (changed) void broadcastAudioChanged(projectId, changed.plan.group.activeId ?? changed.id);
  } catch (err) {
    if (res.headersSent) return;
    console.error('Take group batch error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// The clip's transcript: GET / PUT / DELETE /api/projects/:projectId/audio/:audioId/transcript
// ============================================
async function clipOf(projectId: string, audioId: string) {
  const [row] = await db.select({ id: audioTracksTable.id, duration: audioTracksTable.duration })
    .from(audioTracksTable).where(and(eq(audioTracksTable.id, audioId), eq(audioTracksTable.projectId, projectId)));
  return row ?? null;
}

router.get('/projects/:projectId/audio/:audioId/transcript', requireAuth, async (req, res) => {
  try {
    const clip = await clipOf(param(req.params.projectId), param(req.params.audioId));
    if (!clip) { fail(res, 404, 'not_found', 'Audio clip not found', { what: 'audio_track' }); return; }
    const [row] = await db.select().from(transcripts).where(eq(transcripts.audioTrackId, clip.id));
    if (!row) { fail(res, 404, 'not_found', 'The clip has no transcript', { what: 'transcript' }); return; }
    res.json({ data: transcriptJSON(row) });
  } catch (err) { failUnexpected(res, err); }
});

declareBody('PUT', '/projects/:projectId/audio/:audioId/transcript', transcriptBody);
router.put('/projects/:projectId/audio/:audioId/transcript', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const parsed = transcriptBody.safeParse(req.body);
    if (!parsed.success) { fail(res, 400, 'validation_failed', 'Validation failed', { details: parsed.error.errors }); return; }
    const body = parsed.data;
    const clip = await clipOf(projectId, param(req.params.audioId));
    if (!clip) { fail(res, 404, 'not_found', 'Audio clip not found', { what: 'audio_track' }); return; }
    const refusal = checkTranscript(body, clip.duration);
    if (refusal) { const { status, ...answer } = refusal; failWith(res, status, answer); return; }
    const [existing] = await db.select().from(transcripts).where(eq(transcripts.audioTrackId, clip.id));
    // A hand-corrected transcript is never replaced unless that is asked for.
    if (existing?.edited && body.replaceEdited !== true) {
      fail(res, 409, 'transcript_edited_exists', 'The clip has a transcript a person corrected; send replaceEdited: true to replace it');
      return;
    }
    const values = {
      projectId, audioTrackId: clip.id, language: body.language ?? null, text: textOf(body), words: body.words,
      speakers: body.speakers ?? [], source: body.source, edited: body.edited === true,
      mediaDuration: body.media.duration, mediaBytes: body.media.bytes ?? null, schema: 1,
      createdById: req.user?.userId ?? null, updatedAt: new Date(),
    };
    const [row] = existing
      ? await db.update(transcripts).set(values).where(eq(transcripts.id, existing.id)).returning()
      : await db.insert(transcripts).values(values).returning();
    res.json({ data: { transcript: transcriptJSON(row), replaced: !!existing, replacedEdited: !!existing?.edited } });
    void broadcastAudioChanged(projectId, clip.id);
  } catch (err) { failUnexpected(res, err); }
});

router.delete('/projects/:projectId/audio/:audioId/transcript', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const clip = await clipOf(projectId, param(req.params.audioId));
    if (!clip) { fail(res, 404, 'not_found', 'Audio clip not found', { what: 'audio_track' }); return; }
    const gone = await db.delete(transcripts).where(eq(transcripts.audioTrackId, clip.id)).returning({ id: transcripts.id });
    if (gone.length === 0) { fail(res, 404, 'not_found', 'The clip has no transcript', { what: 'transcript' }); return; }
    res.json({ data: { deleted: gone[0].id } });
    void broadcastAudioChanged(projectId, clip.id);
  } catch (err) { failUnexpected(res, err); }
});

// ============================================
// A video's own sound: its transcript belongs to the take's ASSET.
// GET / PUT / DELETE /api/projects/:projectId/assets/:assetId/transcript, checked like a clip's,
// against the length of the asset's own file (ffprobe; else its `metadata.duration`).
// ============================================
async function videoOf(projectId: string, assetId: string, caller: MediaCaller): Promise<{ id: string; duration: number } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(assetId)) return null;
  const [row] = await db.select({ id: assets.id, type: assets.type, url: assets.url, metadata: assets.metadata })
    .from(assets).where(and(eq(assets.id, assetId), eq(assets.projectId, projectId), isNull(assets.deletedAt)));
  if (!row || row.type !== 'video') return null;
  // Only the user's own film is probed: a stored path is not trusted.
  const own = (await StoredMediaGate.of(caller, row.url)).reaches(row.url) ? ownFileOf(row.url) : null;
  let duration = -1;
  if (own && fs.existsSync(own.file)) {
    try {
      duration = parseFloat(runMedia('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', own.file], 10000).toString().trim());
    } catch { duration = -1; }
  }
  if (!(duration > 0)) duration = Number((row.metadata as Record<string, unknown> | null)?.duration) || 0;
  return { id: row.id, duration: storedDuration(duration) };
}

router.get('/projects/:projectId/assets/:assetId/transcript', requireAuth, async (req, res) => {
  try {
    const video = await videoOf(param(req.params.projectId), param(req.params.assetId), mediaCaller(req));
    if (!video) { fail(res, 404, 'not_found', 'No such film in the project', { what: 'asset' }); return; }
    const [row] = await db.select().from(transcripts).where(eq(transcripts.assetId, video.id));
    if (!row) { fail(res, 404, 'not_found', 'The film has no transcript', { what: 'transcript' }); return; }
    res.json({ data: transcriptJSON(row) });
  } catch (err) { failUnexpected(res, err); }
});

declareBody('PUT', '/projects/:projectId/assets/:assetId/transcript', transcriptBody);
router.put('/projects/:projectId/assets/:assetId/transcript', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const parsed = transcriptBody.safeParse(req.body);
    if (!parsed.success) { fail(res, 400, 'validation_failed', 'Validation failed', { details: parsed.error.errors }); return; }
    const body = parsed.data;
    const video = await videoOf(projectId, param(req.params.assetId), mediaCaller(req));
    if (!video) { fail(res, 404, 'not_found', 'No such film in the project', { what: 'asset' }); return; }
    if (!(video.duration > 0)) { fail(res, 422, 'invalid_request', 'The film\'s length cannot be read on the server, so a transcript cannot be checked against it'); return; }
    const refusal = checkTranscript(body, video.duration);
    if (refusal) { const { status, ...answer } = refusal; failWith(res, status, answer); return; }
    const [existing] = await db.select().from(transcripts).where(eq(transcripts.assetId, video.id));
    if (existing?.edited && body.replaceEdited !== true) {
      fail(res, 409, 'transcript_edited_exists', 'The film has a transcript a person corrected; send replaceEdited: true to replace it');
      return;
    }
    const values = {
      projectId, assetId: video.id, audioTrackId: null, language: body.language ?? null, text: textOf(body), words: body.words,
      speakers: body.speakers ?? [], source: body.source, edited: body.edited === true,
      mediaDuration: body.media.duration, mediaBytes: body.media.bytes ?? null, schema: 1,
      createdById: req.user?.userId ?? null, updatedAt: new Date(),
    };
    const [row] = existing
      ? await db.update(transcripts).set(values).where(eq(transcripts.id, existing.id)).returning()
      : await db.insert(transcripts).values(values).returning();
    res.json({ data: { transcript: transcriptJSON(row), replaced: !!existing, replacedEdited: !!existing?.edited } });
  } catch (err) { failUnexpected(res, err); }
});

router.delete('/projects/:projectId/assets/:assetId/transcript', requireAuth, async (req, res) => {
  try {
    const video = await videoOf(param(req.params.projectId), param(req.params.assetId), mediaCaller(req));
    if (!video) { fail(res, 404, 'not_found', 'No such film in the project', { what: 'asset' }); return; }
    const gone = await db.delete(transcripts).where(eq(transcripts.assetId, video.id)).returning({ id: transcripts.id });
    if (gone.length === 0) { fail(res, 404, 'not_found', 'The film has no transcript', { what: 'transcript' }); return; }
    res.json({ data: { deleted: gone[0].id } });
  } catch (err) { failUnexpected(res, err); }
});

/**
 * GET /api/projects/:projectId/transcripts/search?q=… — the project's transcripts that say
 * `q`, on THIS server only: matched in its own database, no text is sent to any service.
 * Per transcript: `clipId` (an audio clip) or `assetId` (a film's own sound), and up to 20
 * `hits` with the word's index and its start and end IN THE FILE (the app maps them to the
 * timeline, as it shows the words). At most 50 transcripts; `q` of at least 2 characters.
 */
router.get('/projects/:projectId/transcripts/search', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length < 2 || q.length > 200) { fail(res, 400, 'invalid_request', 'q must be 2 to 200 characters'); return; }
    // The texts first (folded here, as the words are), then the words of those that say it all.
    const fold = (t: string) => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const parts = fold(q).split(/\s+/).filter(Boolean);
    const texts = await db.select({ id: transcripts.id, text: transcripts.text }).from(transcripts).where(eq(transcripts.projectId, projectId));
    const said = texts.filter((t) => { const f = fold(t.text); return parts.every((p) => f.includes(p.replace(/[\p{P}]+/gu, ''))); }).map((t) => t.id).slice(0, 200);
    const rows = said.length === 0 ? [] : await db.select({ id: transcripts.id, audioTrackId: transcripts.audioTrackId, assetId: transcripts.assetId, words: transcripts.words, language: transcripts.language })
      .from(transcripts).where(inArray(transcripts.id, said));
    const data = rows.flatMap((row) => {
      const hits = transcriptHits(row.words, q);
      return hits.length ? [{ transcriptId: row.id, clipId: row.audioTrackId, assetId: row.assetId, language: row.language, hits }] : [];
    }).slice(0, 50);
    res.json({ data });
  } catch (err) { failUnexpected(res, err); }
});

export default router;
