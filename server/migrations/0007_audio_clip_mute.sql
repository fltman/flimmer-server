-- A shared mute flag on an audio clip (a take's original is muted with a
-- flag, its volume, fades and trim are not changed). The same statement as
-- sql/2026-11-add-audio-clip-mute.sql: safe to run again.
--
-- audio_tracks.muted   true: the clip is silent for everyone and in the render, and an export
--                      writes it disabled. New column, false for every existing row.
--
-- NO EXISTING ROW IS CHANGED. A clip that an earlier take muted by setting its volume to 0 keeps
-- volume 0 and gets muted = false: it sounds exactly as before.

ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "muted" boolean DEFAULT false NOT NULL;
