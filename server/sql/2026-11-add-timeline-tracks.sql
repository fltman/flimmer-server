-- Timeline tracks for audio, and soft-deleted shots. Additive only; safe to run again.
--
-- Apply EITHER with `npm run db:push` (drizzle diffs the live DB) OR directly:
--   psql "$DATABASE_URL" -f server/sql/2026-11-add-timeline-tracks.sql
-- then put existing clips in tracks (rerunnable, changes nothing the second time):
--   npm run migrate:audio-tracks
--
-- timeline_tracks       one row per track ("Ljud 1"…); mute, lock and volume are shared and
--                       apply to the render. Solo is per user and never stored.
-- audio_tracks.track_id the track a clip sits in (NULL until placed; SET NULL if the track goes).
-- audio_tracks.unlinked_from_shot_id
--                       the shot a clip followed before the shot was deleted (restore relinks).
-- shots.deleted_at      soft delete; nothing is purged automatically.

CREATE TABLE IF NOT EXISTS "timeline_tracks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text DEFAULT 'audio' NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"muted" boolean DEFAULT false NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"volume" real DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
DO $$ BEGIN
	ALTER TABLE "timeline_tracks" ADD CONSTRAINT "timeline_tracks_project_id_projects_id_fk"
		FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS "timeline_tracks_project_idx" ON "timeline_tracks" USING btree ("project_id");

ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "track_id" uuid;
DO $$ BEGIN
	ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_track_id_timeline_tracks_id_fk"
		FOREIGN KEY ("track_id") REFERENCES "public"."timeline_tracks"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS "audio_tracks_track_idx" ON "audio_tracks" USING btree ("track_id");

ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "unlinked_from_shot_id" uuid;
DO $$ BEGIN
	ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_unlinked_from_shot_id_shots_id_fk"
		FOREIGN KEY ("unlinked_from_shot_id") REFERENCES "public"."shots"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "shots" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
