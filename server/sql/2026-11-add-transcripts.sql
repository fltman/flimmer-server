-- Transcripts (docs/api-reference.md, "Transcripts"; the app's agent API `audio.setTranscript`).
-- The same statements as migrations/0008_transcripts.sql, for a database kept up to date by hand. Safe to run again.
--
-- ONE NEW TABLE, `transcripts`: the words spoken in one media file, with times in that file.
-- One row per file: an audio clip's (`audio_track_id`) or a video's sound (`asset_id`), exactly
-- one of them (a CHECK); a unique index on each. Removed with its clip or asset (cascade) and
-- with its project. NO EXISTING TABLE OR ROW IS CHANGED, and nothing is moved: no data exists yet.

CREATE TABLE IF NOT EXISTS "transcripts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "project_id" uuid NOT NULL,
  "audio_track_id" uuid,
  "asset_id" uuid,
  "language" text,
  "text" text DEFAULT '' NOT NULL,
  "words" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "speakers" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "source" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "edited" boolean DEFAULT false NOT NULL,
  "media_duration" double precision,
  "media_bytes" double precision,
  "schema" integer DEFAULT 1 NOT NULL,
  "created_by_id" uuid,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "transcripts_one_owner" CHECK (("transcripts"."audio_track_id" IS NULL) <> ("transcripts"."asset_id" IS NULL))
);

DO $$ BEGIN
  ALTER TABLE "transcripts" ADD CONSTRAINT "transcripts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "transcripts" ADD CONSTRAINT "transcripts_audio_track_id_audio_tracks_id_fk" FOREIGN KEY ("audio_track_id") REFERENCES "public"."audio_tracks"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "transcripts" ADD CONSTRAINT "transcripts_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "transcripts" ADD CONSTRAINT "transcripts_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "transcripts_audio_track_idx" ON "transcripts" USING btree ("audio_track_id");
CREATE UNIQUE INDEX IF NOT EXISTS "transcripts_asset_idx" ON "transcripts" USING btree ("asset_id");
CREATE INDEX IF NOT EXISTS "transcripts_project_idx" ON "transcripts" USING btree ("project_id");
