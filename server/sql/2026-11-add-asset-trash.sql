-- The asset trash. Additive only; safe to run again.
--
-- Apply EITHER with `npm run db:push` (drizzle diffs the live DB) OR directly:
--   psql "$DATABASE_URL" -f server/sql/2026-11-add-asset-trash.sql
--
-- assets.deleted_at  set by DELETE /api/assets/:id (the asset is in the trash and hidden
--                    everywhere), cleared by POST /api/assets/:id/restore. Nothing is ever
--                    purged automatically: `npm run purge:assets -- --older-than 30d` removes
--                    trashed rows and their unshared files, and logs every file it deletes.

ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
CREATE INDEX IF NOT EXISTS "asset_deleted_idx" ON "assets" USING btree ("deleted_at");
