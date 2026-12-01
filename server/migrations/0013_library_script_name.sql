-- A library entry's name in the screenplay (docs/api-reference.md, "Library").
-- The same statements as sql/2026-12-add-library-script-name.sql: safe to run again.
--
-- characters.script_name   the name the screenplay uses for the entry: a character's cue
-- locations.script_name    ("COBRA" for Otávio "O Cobra" Valente) or a location's place in the
-- props.script_name        scene heading. Optional, set by the user only (never guessed): null
--                          for every existing row and for an entry without one. Not unique.
--
-- ONLY ADDS: three nullable columns. No existing row is changed. No backfill.

ALTER TABLE "characters" ADD COLUMN IF NOT EXISTS "script_name" text;
ALTER TABLE "locations" ADD COLUMN IF NOT EXISTS "script_name" text;
ALTER TABLE "props" ADD COLUMN IF NOT EXISTS "script_name" text;
