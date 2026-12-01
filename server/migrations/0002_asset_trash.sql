-- The asset trash (same statements as sql/2026-11-add-asset-trash.sql, which PostgreSQL
-- servers built with `db:push` may already have run: both are safe to run again).
--
-- assets.deleted_at  set by DELETE /api/assets/:id (the asset is in the trash and hidden
--                    everywhere), cleared by POST /api/assets/:id/restore.

ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
CREATE INDEX IF NOT EXISTS "asset_deleted_idx" ON "assets" USING btree ("deleted_at");
