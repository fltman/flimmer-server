-- A project's frame rate and frame size (same statements as sql/2026-11-add-project-format.sql,
-- which PostgreSQL servers built with `db:push` may already have run: safe to run again).
--
-- projects.fps_num / fps_den   the frame rate as an exact rational: 24/1, 25/1, 24000/1001
--                              (23.976), 30000/1001 (29.97). Never a rounded decimal.
-- projects.frame_width / frame_height   the picture size in pixels.
--
-- The defaults (24/1, 1920x1080) are what the render and the exports used before the columns
-- existed, so every existing project behaves exactly as it did.

ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "fps_num" integer DEFAULT 24 NOT NULL;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "fps_den" integer DEFAULT 1 NOT NULL;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "frame_width" integer DEFAULT 1920 NOT NULL;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "frame_height" integer DEFAULT 1080 NOT NULL;
