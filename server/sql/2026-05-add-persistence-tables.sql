-- Persistence tables for features that previously stored data only in memory.
-- Idempotent: safe to run against an existing database.
--
-- Apply EITHER by running `npm run db:push` (drizzle diffs the live DB and
-- creates these missing tables automatically) OR by running this file directly:
--   psql "$DATABASE_URL" -f server/sql/2026-05-add-persistence-tables.sql
--
-- Migrated features: reference boards, color palettes, asset versions,
-- canvas versions, custom export presets, share links + client feedback,
-- uploaded 3D models, generated voice-overs.

CREATE TABLE IF NOT EXISTS "reference_pins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shot_id" text NOT NULL,
	"scene_id" text NOT NULL,
	"project_id" text NOT NULL,
	"type" text NOT NULL,
	"url" text,
	"thumbnail_url" text,
	"title" text NOT NULL,
	"description" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"color" text,
	"position" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"created_by" text
);
CREATE INDEX IF NOT EXISTS "reference_pins_shot_idx" ON "reference_pins" USING btree ("shot_id");
CREATE INDEX IF NOT EXISTS "reference_pins_scene_idx" ON "reference_pins" USING btree ("scene_id");

CREATE TABLE IF NOT EXISTS "palettes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"colors" jsonb NOT NULL,
	"scene_id" text,
	"type" text DEFAULT 'custom' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "palettes_project_idx" ON "palettes" USING btree ("project_id");

CREATE TABLE IF NOT EXISTS "asset_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" text NOT NULL,
	"version" integer NOT NULL,
	"url" text NOT NULL,
	"thumbnail_url" text,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"created_by" text
);
CREATE INDEX IF NOT EXISTS "asset_versions_asset_idx" ON "asset_versions" USING btree ("asset_id");

CREATE TABLE IF NOT EXISTS "canvas_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scene_id" text NOT NULL,
	"name" text NOT NULL,
	"nodes" jsonb NOT NULL,
	"thumbnail" text,
	"node_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"created_by" text NOT NULL
);
CREATE INDEX IF NOT EXISTS "canvas_versions_scene_idx" ON "canvas_versions" USING btree ("scene_id");

CREATE TABLE IF NOT EXISTS "export_presets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"format" text NOT NULL,
	"resolution" jsonb NOT NULL,
	"watermark" jsonb,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "export_presets_ws_idx" ON "export_presets" USING btree ("workspace_id");

CREATE TABLE IF NOT EXISTS "share_links" (
	"token" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"created_by_id" text NOT NULL,
	"password" text,
	"expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "share_links_project_idx" ON "share_links" USING btree ("project_id");

CREATE TABLE IF NOT EXISTS "client_feedback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"share_token" text NOT NULL,
	"project_id" text NOT NULL,
	"shot_id" text,
	"author_name" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "client_feedback_token_idx" ON "client_feedback" USING btree ("share_token");
CREATE INDEX IF NOT EXISTS "client_feedback_project_idx" ON "client_feedback" USING btree ("project_id");

CREATE TABLE IF NOT EXISTS "world3d_models" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"filename" text NOT NULL,
	"original_name" text NOT NULL,
	"url" text NOT NULL,
	"format" text NOT NULL,
	"file_size" integer NOT NULL,
	"scene_data" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "world3d_models_ws_idx" ON "world3d_models" USING btree ("workspace_id");

CREATE TABLE IF NOT EXISTS "voiceovers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" text NOT NULL,
	"url" text NOT NULL,
	"duration" real DEFAULT 0 NOT NULL,
	"text" text NOT NULL,
	"voice_id" text NOT NULL,
	"voice_name" text NOT NULL,
	"scene_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "voiceovers_project_idx" ON "voiceovers" USING btree ("project_id");

CREATE TABLE IF NOT EXISTS "time_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"day" text NOT NULL,
	"seconds" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "time_entries_project_idx" ON "time_entries" USING btree ("project_id");
CREATE INDEX IF NOT EXISTS "time_entries_user_day_idx" ON "time_entries" USING btree ("user_id","day");
CREATE INDEX IF NOT EXISTS "time_entries_project_user_day_idx" ON "time_entries" USING btree ("project_id","user_id","day");

CREATE TABLE IF NOT EXISTS "custom_models" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"model_id" text NOT NULL,
	"base_url" text NOT NULL,
	"api_key" text NOT NULL,
	"type" text DEFAULT 'image' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "custom_models_ws_idx" ON "custom_models" USING btree ("workspace_id");
