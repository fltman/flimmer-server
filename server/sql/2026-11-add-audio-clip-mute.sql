-- A shared mute flag on an audio clip: the same statement as migrations/0007_audio_clip_mute.sql,
-- for a database kept up to date by hand. Safe to run again. No existing row is changed: a clip
-- muted earlier with volume 0 keeps volume 0 and gets muted = false.

ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "muted" boolean DEFAULT false NOT NULL;
