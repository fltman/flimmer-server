-- Collapsed takes: the same statements as migrations/0009_take_groups.sql, for a database kept up
-- to date by hand. Safe to run again. No existing row is changed: every clip gets take_group_id
-- null and take_active false (in no group), so everything sounds exactly as before.

ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "take_group_id" uuid;
ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "take_active" boolean DEFAULT false NOT NULL;
DO $$ BEGIN
  ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_take_active_in_group"
    CHECK (NOT "take_active" OR "take_group_id" IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN null; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "audio_tracks_one_active_take" ON "audio_tracks" ("take_group_id") WHERE "take_active";
CREATE INDEX IF NOT EXISTS "audio_tracks_take_group_idx" ON "audio_tracks" ("take_group_id");
