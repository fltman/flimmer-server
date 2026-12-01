-- Collapsed takes (docs/api-reference.md, "Take groups"): the takes of one line are a group, and
-- one of them is the group's active take. The same statements as sql/2026-11-add-take-groups.sql:
-- safe to run again.
--
-- audio_tracks.take_group_id   the group the clip is in (null: in none). An opaque label (the
--                              root original's id when the group is made), no foreign key: the
--                              group outlives its original being deleted or restored with a new id.
-- audio_tracks.take_active     true: the group's active take (at most one per group, the unique
--                              partial index; only a clip in a group, the CHECK). Never read by
--                              the render, an export's sound or the preview: they read `muted`.
--
-- NO EXISTING ROW IS CHANGED: every clip gets take_group_id null and take_active false, so no
-- clip is in a group and everything sounds exactly as before. No backfill, no UPDATE.

ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "take_group_id" uuid;
ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "take_active" boolean DEFAULT false NOT NULL;
DO $$ BEGIN
  ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_take_active_in_group"
    CHECK (NOT "take_active" OR "take_group_id" IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN null; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "audio_tracks_one_active_take" ON "audio_tracks" ("take_group_id") WHERE "take_active";
CREATE INDEX IF NOT EXISTS "audio_tracks_take_group_idx" ON "audio_tracks" ("take_group_id");
