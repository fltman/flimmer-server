-- A project's frame rate and frame size. Additive only; safe to run again.
--
-- Apply EITHER with `npm run db:push` (drizzle diffs the live DB) OR directly:
--   psql "$DATABASE_URL" -f server/sql/2026-11-add-project-format.sql
-- As a versioned migration (standalone mode) the same statements are the next
-- `server/migrations/NNNN_project_format.sql`: plain SQL, no BEGIN/COMMIT, nothing that only
-- PostgreSQL has beyond what the other migrations use.
--
-- projects.fps_num / fps_den   the frame rate as an exact rational: 24/1, 25/1, 24000/1001
--                              (23.976), 30000/1001 (29.97). Never a rounded decimal.
-- projects.frame_width / frame_height   the picture size in pixels.
--
-- The defaults (24/1, 1920x1080) are what the render and the exports used before the columns
-- existed, so every existing project behaves exactly as it did. The server only accepts the
-- rates and sizes listed in src/lib/frame-rate.ts (PATCH /api/projects/:id).

ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "fps_num" integer DEFAULT 24 NOT NULL;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "fps_den" integer DEFAULT 1 NOT NULL;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "frame_width" integer DEFAULT 1920 NOT NULL;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "frame_height" integer DEFAULT 1080 NOT NULL;
