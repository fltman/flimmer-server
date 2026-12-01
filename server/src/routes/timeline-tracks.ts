/**
 * Timeline tracks (the rows audio clips sit in): list, add, change and remove.
 *
 *   GET    /api/projects/:projectId/timeline-tracks          (read; puts clips without a track in one.
 *                                                             A project without audio has no tracks)
 *   POST   /api/projects/:projectId/timeline-tracks {name?, id?}  (appended at the end)
 *   PATCH  /api/timeline-tracks/:trackId {name?, position?, muted?, locked?, volume?}
 *   DELETE /api/timeline-tracks/:trackId?moveClipsTo=<trackId>
 *
 * Mute, lock and volume are shared and apply to the render. Solo is per user and lives only
 * in the app; this API has no solo. A track's clips are never deleted with it: a track with
 * clips needs `moveClipsTo` (409 otherwise), and a locked track's clips can't be moved (423).
 * The policy checks roles and that `moveClipsTo` is in the same project.
 */
import { Router } from 'express';
import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { audioTracks, timelineTracks } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import {
  broadcastTracksChanged, ensureAudioTracks, listTracks, lockProjectTracks, renumberTracks, TRACK_LOCKED,
} from '../services/timeline-tracks.js';
import { nextTrackName } from '../lib/audio-lanes.js';
import { currentTrackName } from '../lib/track-names.js';
import { declareBody } from '../lib/strict-body.js';

import { fail, failWith } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

const one = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : String(v ?? ''));

/** The 423 every edit of a locked track's clips gets. */
export { TRACK_LOCKED } from '../services/timeline-tracks.js';

router.get('/projects/:projectId/timeline-tracks', async (req, res) => {
  try {
    const projectId = one(req.params.projectId);
    const result = await ensureAudioTracks(projectId);
    res.json({ data: await listTracks(projectId) });
    if (result.changed) void broadcastTracksChanged(projectId);
  } catch (err) {
    console.error('List timeline tracks error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

/** `id`: the track's id, given by the client: a redo in the app puts a track it took away
 * back with the id it had (`server.redoIds`). Never an id that is in use (409). */
const postProjectsTimelineTracksBody = z.object({ name: z.string().trim().min(1).max(80).optional(), id: z.string().uuid().optional() });
declareBody('POST', '/projects/:projectId/timeline-tracks', postProjectsTimelineTracksBody);
router.post('/projects/:projectId/timeline-tracks', async (req, res) => {
  try {
    const projectId = one(req.params.projectId);
    const { name, id } = postProjectsTimelineTracksBody.parse(req.body ?? {});
    if (id && (await db.select({ id: timelineTracks.id }).from(timelineTracks).where(eq(timelineTracks.id, id))).length > 0) {
      fail(res, 409, 'already_exists', 'A timeline track with this id exists', { what: 'track' });
      return;
    }
    // The project's first tracks come from its clips (so a new track goes after them).
    await ensureAudioTracks(projectId);
    const track = await db.transaction(async (tx) => {
      await lockProjectTracks(tx, projectId);
      const existing = await listTracks(projectId, tx);
      const position = existing.reduce((m, t) => Math.max(m, t.position + 1), 0);
      const [row] = await tx.insert(timelineTracks).values({
        ...(id ? { id } : {}), projectId, kind: 'audio', name: name ?? nextTrackName(existing.map((t) => t.name), existing.length, currentTrackName()), position,
      }).returning();
      return row;
    });
    res.status(201).json({ data: track });
    void broadcastTracksChanged(projectId, track.id);
  } catch (err) {
    if (err instanceof z.ZodError) { fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors }); return; }
    console.error('Create timeline track error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

const patchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  /** 0-based place among the project's tracks; the others are renumbered. */
  position: z.number().int().min(0).optional(),
  muted: z.boolean().optional(),
  locked: z.boolean().optional(),
  volume: z.number().min(0).max(1).optional(),
}).strict();

declareBody('PATCH', '/timeline-tracks/:trackId', patchSchema);
router.patch('/timeline-tracks/:trackId', async (req, res) => {
  try {
    const trackId = one(req.params.trackId);
    const updates = patchSchema.parse(req.body ?? {});
    if (Object.keys(updates).length === 0) { fail(res, 400, 'invalid_request', 'No valid fields to update'); return; }
    const track = await db.query.timelineTracks.findFirst({ where: eq(timelineTracks.id, trackId) });
    if (!track) { fail(res, 404, 'not_found', 'Track not found', { what: 'track' }); return; }
    const updated = await db.transaction(async (tx) => {
      const { position, ...fields } = updates;
      if (Object.keys(fields).length > 0) {
        await tx.update(timelineTracks).set(fields).where(eq(timelineTracks.id, trackId));
      }
      if (position !== undefined) {
        await lockProjectTracks(tx, track.projectId);
        const ids = (await listTracks(track.projectId, tx)).map((t) => t.id).filter((id) => id !== trackId);
        ids.splice(Math.min(position, ids.length), 0, trackId);
        await renumberTracks(track.projectId, ids, tx);
      }
      const [row] = await tx.select().from(timelineTracks).where(eq(timelineTracks.id, trackId));
      return row;
    });
    res.json({ data: updated });
    void broadcastTracksChanged(track.projectId, trackId);
  } catch (err) {
    if (err instanceof z.ZodError) { fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors }); return; }
    console.error('Update timeline track error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

router.delete('/timeline-tracks/:trackId', async (req, res) => {
  try {
    const trackId = one(req.params.trackId);
    const moveClipsTo = req.query.moveClipsTo ? one(req.query.moveClipsTo) : undefined;
    const track = await db.query.timelineTracks.findFirst({ where: eq(timelineTracks.id, trackId) });
    if (!track) { fail(res, 404, 'not_found', 'Track not found', { what: 'track' }); return; }
    const [{ n: clipCount }] = await db.select({ n: sql<number>`count(*)::int` }).from(audioTracks)
      .where(eq(audioTracks.trackId, trackId));
    let target: typeof track | undefined;
    if (clipCount > 0) {
      if (!moveClipsTo) {
        fail(res, 409, 'track_has_clips', 'track_has_clips', { clipCount, message: 'The track has clips: say which track they move to (moveClipsTo)' });
        return;
      }
      if (moveClipsTo === trackId) { fail(res, 400, 'invalid_request', 'moveClipsTo must be another track'); return; }
      target = await db.query.timelineTracks.findFirst({
        where: and(eq(timelineTracks.id, moveClipsTo), eq(timelineTracks.projectId, track.projectId)),
      });
      if (!target) { fail(res, 400, 'invalid_request', 'moveClipsTo must be a track of the same project'); return; }
      if (track.locked || target.locked) { failWith(res, 423, TRACK_LOCKED); return; }
    }
    await db.transaction(async (tx) => {
      await lockProjectTracks(tx, track.projectId);
      if (target) await tx.update(audioTracks).set({ trackId: target.id }).where(eq(audioTracks.trackId, trackId));
      await tx.delete(timelineTracks).where(eq(timelineTracks.id, trackId));
      await renumberTracks(track.projectId, (await listTracks(track.projectId, tx)).map((t) => t.id), tx);
    });
    res.json({ data: { success: true, movedClips: target ? clipCount : 0, movedTo: target?.id ?? null } });
    void broadcastTracksChanged(track.projectId, trackId);
  } catch (err) {
    console.error('Delete timeline track error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
