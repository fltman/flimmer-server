import { Router } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { db } from '../db/index.js';
import { projects, assets } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { mediaCaller, StoredMediaGate, type MediaCaller } from '../lib/own-media.js';
import { renderTimeline, hasAudioStream, requireRenderEncoders } from '../services/nle-render.js';
import { probeVideoColor } from '../services/video-color.js';
import { requireFfmpeg } from '../services/ffmpeg-exec.js';
import { HttpError, sendError, fail } from '../lib/http-errors.js';
import { getAudioTracks } from './audio.js';
import { listTracks } from '../services/timeline-tracks.js';
import { mixClips } from '../lib/render-filters.js';
import { broadcastToProject } from '../services/ws-broadcast.js';
import { buildExport, contentDisposition, exportFileName, gatherTimeline, loadPicture, packageEntries, timelineFormat } from '../services/exporters.js';
import { rateFromFps, reduceRate, type FrameRate } from '../lib/frame-rate.js';
import { renderInputs, type TimelineFormat } from '../lib/timeline-export.js';
import { planZip, writeZip, zipSize, ZipTooLarge } from '../lib/zip.js';
import type { RenderSegment, RenderAudioTrack } from '../services/nle-render.js';
import { uploadsDir } from '../lib/paths.js';

import { renderFailure, clientMessage } from '../lib/client-errors.js';
import { exportPreflight, manifestLines, missingMediaField, setMissingHeaders } from '../services/export-preflight.js';
import { declareBody } from '../lib/strict-body.js';
const router = Router();
router.use(requireAuth);

// ============================================
// Editorial exports: POST /export/fcpxml | edl | csv | davinci | fcpxml-package
//
// All of them are built from one description of the timeline (`gatherTimeline`, which uses
// the render's own picture plan), so shot order, lengths and cuts are the render's.
//
// The format (frame rate, frame size) is the PROJECT's (`projects.fps_num/fps_den`,
// `frame_width/frame_height`, set with PATCH /projects/:id). A request may override it for
// that one export or render, which is also how clients from before the project had a format
// keep working: they send `fps`, `width`, `height`, and get exactly those.
//   fpsNum + fpsDen   an exact rate, e.g. 24000/1001
//   fps               the older field: a whole number, or 23.976 / 29.97 (read as n×1000/1001)
//   width, height     pixels
// ============================================

/** The optional format fields of a render or export request. */
const formatFields = {
  fps: z.number().positive().max(60).optional(),
  fpsNum: z.number().int().positive().optional(),
  fpsDen: z.number().int().positive().optional(),
  width: z.number().int().min(640).max(3840).optional(),
  height: z.number().int().min(360).max(2160).optional(),
};
type FormatFields = { fps?: number; fpsNum?: number; fpsDen?: number; width?: number; height?: number };

/** The rate a request asks for, undefined when it asks for none, null when it is not a rate. */
function requestedRate(body: FormatFields): FrameRate | null | undefined {
  if (body.fpsNum !== undefined || body.fpsDen !== undefined) {
    const rate = body.fpsNum !== undefined && body.fpsDen !== undefined ? reduceRate(body.fpsNum, body.fpsDen) : null;
    return rate && rate.num / rate.den >= 1 && rate.num / rate.den <= 60 ? rate : null;
  }
  return body.fps === undefined ? undefined : rateFromFps(body.fps);
}

/** Refuses a rate that is none (zod reports it as a 400 like any other field). */
const checkRate = (body: FormatFields, ctx: z.RefinementCtx) => {
  if (requestedRate(body) === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: [body.fpsNum !== undefined || body.fpsDen !== undefined ? 'fpsNum' : 'fps'],
      message: 'Not a frame rate: send fpsNum and fpsDen (e.g. 24000 and 1001), or fps as a whole number, 23.976 or 29.97; 1 to 60 frames per second',
    });
  }
};

/** What the request overrides of the project's format. */
function formatOverride(body: FormatFields): Partial<TimelineFormat> {
  return { rate: requestedRate(body) ?? undefined, width: body.width, height: body.height };
}

const exportSchema = z.object({
  projectId: z.string().uuid(),
  sceneIds: z.array(z.string().uuid()).optional(),
  storyId: z.string().uuid().optional(),
  ...formatFields,
}).superRefine(checkRate);

/**
 * The Final Cut package also takes the story's subtitles as SRT, made by the app from the
 * transcripts (it knows which clips are heard and where each lies on the story's timeline;
 * the app's `StorySubtitles`). They go beside the FCPXML as `<name>.srt`, which Final Cut Pro
 * imports with File › Import › Captions. Checked as SRT before anything is written.
 */
const MAX_SUBTITLES = 900 * 1024;   // under the local helper's 1 MB JSON limit; a feature film's SRT is a few hundred kB
const packageSchema = z.object({
  projectId: z.string().uuid(),
  sceneIds: z.array(z.string().uuid()).optional(),
  storyId: z.string().uuid().optional(),
  ...formatFields,
  subtitles: z.string().max(MAX_SUBTITLES).refine(isSrt, 'subtitles must be SRT: numbered cues with "HH:MM:SS,mmm --> HH:MM:SS,mmm"').optional(),
}).superRefine(checkRate);

/** Text that is SRT: blocks of a number, a time line and text. Empty text is not. */
export function isSrt(text: string): boolean {
  const blocks = text.replace(/\r\n/g, '\n').trim().split(/\n{2,}/);
  if (blocks.length === 0 || blocks[0] === '') return false;
  const time = /^\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}$/;
  return blocks.every((block) => {
    const lines = block.split('\n');
    return lines.length >= 3 && /^\d+$/.test(lines[0]) && time.test(lines[1]);
  });
}

async function exportModel(body: z.infer<typeof exportSchema>, caller: MediaCaller) {
  const project = await db.query.projects.findFirst({ where: eq(projects.id, body.projectId) });
  if (!project) return null;
  return gatherTimeline(project, { sceneIds: body.sceneIds, storyId: body.storyId, format: formatOverride(body) }, caller);
}

/** Stored media left out of an export because they are not the user's files: counted, never read. */
export const SKIPPED_MEDIA_HEADER = 'X-Flimmer-Skipped-Media';
const setSkippedHeader = (res: import('express').Response, skipped: number | undefined) => { if (skipped) res.setHeader(SKIPPED_MEDIA_HEADER, String(skipped)); };

// GET /projects/:projectId/export/preflight: what an export of these scenes would be missing
// (services/export-preflight.ts), asked BEFORE any export, render, PDF or share link is made.
// `sceneIds` comma separated, `storyId`: the same scope the exports take. Read only.
router.get('/projects/:projectId/export/preflight', async (req, res) => {
  try {
    const scope = z.object({
      sceneIds: z.string().optional().transform((v) => (v ? v.split(',').filter(Boolean) : undefined)).pipe(z.array(z.string().uuid()).optional()),
      storyId: z.string().uuid().optional(),
    }).parse(req.query);
    const project = await db.query.projects.findFirst({ where: eq(projects.id, req.params.projectId), columns: { id: true } });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }
    const preflight = await exportPreflight(project.id, scope);
    if (!preflight) {
      fail(res, 500, 'internal_error', 'Internal server error');
      return;
    }
    res.json({ data: preflight });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Export pre-flight error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

for (const format of ['fcpxml', 'edl', 'csv', 'davinci'] as const) {
  declareBody('POST', `/export/${format}`, exportSchema);
  router.post(`/export/${format}`, async (req, res) => {
    try {
      const body = exportSchema.parse(req.body);
      const model = await exportModel(body, mediaCaller(req));
      if (!model) {
        fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
        return;
      }
      const built = buildExport(format, model)!;
      // The same numbers as the pre-flight, for a client that did not ask first.
      setMissingHeaders(res, await exportPreflight(body.projectId, { sceneIds: body.sceneIds, storyId: body.storyId }));
      setSkippedHeader(res, model.skippedMedia);
      res.setHeader('Content-Type', built.mimeType);
      res.setHeader('Content-Disposition', contentDisposition(exportFileName(model.projectName, built.suffix)));
      res.send(built.content);
    } catch (err) {
      if (err instanceof z.ZodError) {
        fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
        return;
      }
      console.error(`${format} export error:`, err);
      fail(res, 500, 'internal_error', 'Internal server error');
    }
  });
}

// POST /export/fcpxml-package: a zip with `<name>.fcpxml` and `media/` (every file the FCPXML
// refers to, by relative URL), so the timeline opens on another machine.
declareBody('POST', '/export/fcpxml-package', packageSchema);
router.post('/export/fcpxml-package', async (req, res) => {
  try {
    const body = packageSchema.parse(req.body);
    const model = await exportModel(body, mediaCaller(req));
    if (!model) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }
    const preflight = await exportPreflight(body.projectId, { sceneIds: body.sceneIds, storyId: body.storyId });
    const { entries } = packageEntries(model, exportFileName(model.projectName, '.fcpxml').name, manifestLines(preflight), body.subtitles);
    const planned = await planZip(entries);
    setMissingHeaders(res, preflight);
    setSkippedHeader(res, model.skippedMedia);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(zipSize(planned)));
    res.setHeader('Content-Disposition', contentDisposition(exportFileName(model.projectName, '_fcpxml.zip')));
    await writeZip(res, planned);
    res.end();
  } catch (err) {
    if (res.headersSent) {
      console.error('FCPXML package export failed mid-stream:', err);
      res.destroy();
      return;
    }
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    if (err instanceof ZipTooLarge) {
      fail(res, 413, 'package_too_large', 'package_too_large', { message: clientMessage(err) });
      return;
    }
    console.error('FCPXML package export error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /projects/:projectId/render — Render NLE timeline to video
// ============================================

// The film is rendered in the project's format unless the request overrides it (see above).
const renderSchema = z.object({
  ...formatFields,
  codec: z.enum(['h264', 'prores422', 'prores4444']),
  videoBitrate: z.number().optional(),
  includeAudio: z.boolean(),
  /** Mute the audio embedded in video clips (separate from uploaded audio tracks). */
  videoAudioMuted: z.boolean().optional(),
  audioCodec: z.enum(['aac', 'pcm']).optional(),
  audioBitrate: z.number().optional(),
  sceneIds: z.array(z.string().uuid()).optional(),
  audioTracks: z.array(z.object({
    id: z.string(),
    timelineOffset: z.number().min(0),
    volume: z.number().min(0).max(1),
    muted: z.boolean(),
  })).optional(),
}).superRefine(checkRate);

declareBody('POST', '/projects/:projectId/render', renderSchema);
router.post('/projects/:projectId/render', async (req, res) => {
  try {
    requireFfmpeg('Rendering');
    const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId;
    const body = renderSchema.parse(req.body);

    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
    });
    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }

    const workspaceId = project.workspaceId;
    const userId = req.user!.userId;
    const format = timelineFormat(project, formatOverride(body));

    // The picture, in timeline order: the same plan the editorial exports are built from
    // (`planPicture`), so an export's cuts are this film's cuts.
    const caller = mediaCaller(req);
    const { rows, picture, gate } = await loadPicture(projectId, { sceneIds: body.sceneIds }, caller);
    if (rows.storyCount === 0) {
      fail(res, 400, 'no_scenes', 'No stories found in project');
      return;
    }
    if (rows.scenes.length === 0) {
      fail(res, 400, 'no_scenes', 'No scenes found');
      return;
    }

    const videoAudioMuted = body.videoAudioMuted === true;
    const skippedShots = picture.skipped;
    // Every shot keeps its place (shots without a picture as black), so linked audio follows
    // its shot exactly as on the timeline.
    const shotStartTimes = picture.shotStarts;
    const segments: RenderSegment[] = renderInputs(picture, videoAudioMuted);
    console.log('[NLE Render] order:', picture.segments.map((s) => `${s.scene.name} / ${s.shot.name}`).join(', '));

    if (!segments.some((seg) => seg.type !== 'black')) {
      fail(res, 400, 'nothing_to_render', 'No renderable segments found', { skippedShots });
      return;
    }

    // Probe each video segment that wants embedded audio. If a file doesn't
    // actually have an audio stream, ffmpeg's filter parser will fail when
    // we reference `[i:a]`. Clear the flag for files without audio. Run
    // probes in parallel to minimize latency.
    // The same for each video's colour: an HLG or PQ clip is tone-mapped to SDR, and an SDR
    // clip is read with its own matrix (lib/hdr.ts).
    await Promise.all(segments.map(async (seg) => {
      if (seg.type !== 'video') return;
      const [hasAudio, color] = await Promise.all([seg.includeVideoAudio ? hasAudioStream(seg.sourcePath) : false, probeVideoColor(seg.sourcePath)]);
      if (seg.includeVideoAudio && !hasAudio) seg.includeVideoAudio = false;
      seg.color = color;
    }));

    // Build audio tracks for ffmpeg
    const renderAudio: RenderAudioTrack[] = [];
    let audioGate: StoredMediaGate | null = null;

    if (body.includeAudio) {
      // Shared track settings apply: a muted track is silent, a track's volume multiplies its
      // clips'. Solo is per user and preview-only, so the request has none (zod drops it).
      const [dbAudioTracks, tracks] = [await getAudioTracks(projectId), await listTracks(projectId)];
      // The clips' files, for the user who asks: only their own are read.
      audioGate = await StoredMediaGate.of(caller, dbAudioTracks);
      renderAudio.push(...mixClips({
        clips: dbAudioTracks,
        tracks,
        client: body.audioTracks,
        shotStarts: shotStartTimes,
        resolvePath: audioGate.resolve,
      }));
    }

    // Refuse now, with a typed error, if this ffmpeg has no encoder for what was asked for
    // (an LGPL build has no libx264; see lib/ffmpeg-caps.ts).
    requireRenderEncoders(body.codec, body.audioCodec,
      renderAudio.length > 0 || segments.some((seg) => seg.type === 'video' && seg.includeVideoAudio));

    // Generate output path
    const ext = body.codec === 'h264' ? 'mp4' : 'mov';
    const outputFilename = `${projectId}_render_${randomUUID()}.${ext}`;
    const outputPath = uploadsDir('generated', outputFilename);
    const outputUrl = `/uploads/generated/${outputFilename}`;

    const missingMedia = missingMediaField(await exportPreflight(projectId, { sceneIds: body.sceneIds }, rows));
    // Return immediately, render in background
    res.json({
      status: 'rendering',
      // What the film is rendered in (the project's format, or the request's override).
      format: { fpsNum: format.rate.num, fpsDen: format.rate.den, width: format.width, height: format.height },
      message: `Rendering ${segments.length} segments` + (skippedShots.length > 0 ? ` (${skippedShots.length} skipped)` : ''),
      skippedShots,
      // Shots whose file the server no longer has (services/export-preflight.ts): black in the film.
      ...(missingMedia ? { missingMedia } : {}),
      // Stored media that are not the user's files: left out, never read.
      ...(gate.skipped.size + (audioGate?.skipped.size ?? 0) > 0 ? { skippedMedia: gate.skipped.size + (audioGate?.skipped.size ?? 0) } : {}),
    });

    // Start render in background
    renderTimeline(
      {
        width: format.width,
        height: format.height,
        rate: format.rate,
        codec: body.codec,
        videoBitrate: body.videoBitrate,
        audioCodec: body.audioCodec,
        audioBitrate: body.audioBitrate,
        segments,
        audioTracks: renderAudio,
      },
      outputPath,
      (progress) => {
        void broadcastToProject(projectId, workspaceId, {
          type: 'render:progress',
          payload: { projectId, progress },
        });
      },
    ).then(async () => {
      // Create asset in DB
      try {
        const [asset] = await db.insert(assets).values({
          workspaceId,
          projectId,
          createdById: userId,
          type: 'video',
          url: outputUrl,
          filename: outputFilename,
          mimeType: ext === 'mp4' ? 'video/mp4' : 'video/quicktime',
          fileSize: 0,
          width: format.width,
          height: format.height,
        }).returning();

        void broadcastToProject(projectId, workspaceId, {
          type: 'render:complete',
          payload: { projectId, assetId: asset.id, url: outputUrl, filename: outputFilename },
        });
        console.log('[NLE Render] Complete:', outputFilename);
      } catch (dbErr) {
        console.error('[NLE Render] DB error after render:', dbErr);
        void broadcastToProject(projectId, workspaceId, {
          type: 'render:complete',
          payload: { projectId, url: outputUrl, filename: outputFilename },
        });
      }
    }).catch((err) => {
      // ffmpeg's own text (the command, the server's files) is for the log only. The workspace
      // gets a code and a sentence a user can act on (lib/client-errors.ts, `renderFailure`).
      console.error('[NLE Render] Failed:', err);
      void broadcastToProject(projectId, workspaceId, {
        type: 'render:error',
        payload: { projectId, ...renderFailure(err) },
      });
    });

  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { sendError(res, err); return; }
    console.error('Render error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
