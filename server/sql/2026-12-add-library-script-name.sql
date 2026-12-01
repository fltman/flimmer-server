-- A library entry's name in the screenplay: the same statements as
-- migrations/0013_library_script_name.sql, for a database kept up to date by hand. Safe to run
-- again. Only adds three nullable columns; no existing row is changed.

ALTER TABLE "characters" ADD COLUMN IF NOT EXISTS "script_name" text;
ALTER TABLE "locations" ADD COLUMN IF NOT EXISTS "script_name" text;
ALTER TABLE "props" ADD COLUMN IF NOT EXISTS "script_name" text;
