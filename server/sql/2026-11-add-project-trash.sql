-- A project goes to the trash instead of being deleted (same statements as
-- migrations/0005_project_trash.sql: safe to run again). Additive only: two nullable
-- columns; no row is changed, nothing is dropped or rewritten.
--
-- projects.deleted_at     set by DELETE /api/projects/:id, cleared by POST /api/projects/:id/restore.
--                         While it is set the project is in no list and no search, every route
--                         that names it or anything in it answers 404, and its share links
--                         answer as unknown links. Nothing in the project is changed.
-- projects.deleted_by_id  who put it there (shown in the workspace's trash).

ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "deleted_by_id" uuid;
