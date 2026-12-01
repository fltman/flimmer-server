-- Stories and scenes go to the trash instead of being deleted (same statements as
-- migrations/0004_structure_trash.sql: safe to run again). Additive only: six nullable
-- columns; no row is changed, nothing is dropped or rewritten.
--
-- stories.deleted_at   set by DELETE /api/stories/:id, cleared by POST /api/stories/:id/restore.
-- scenes.deleted_at    set by DELETE /api/scenes/:id (or with its story), cleared by
--                      POST /api/scenes/:id/restore (or with its story).
-- scenes.deleted_with  the story the scene went to the trash with; null when deleted on its own.
-- shots.deleted_with   the scene or story the shot went to the trash with; null when deleted on
--                      its own (shots.deleted_at is from migration 1).
-- audio_tracks.moved_from_scene_id   the trashed scene a free audio clip belonged to before it
--                      moved to another scene of the story; a restore moves it back.
-- script_chat_messages.turn_log   on the answer that ends a script-chat turn: what the turn
--                      changed, so that the app can show it again when the chat is reopened.

ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
ALTER TABLE "scenes" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
ALTER TABLE "scenes" ADD COLUMN IF NOT EXISTS "deleted_with" uuid;
ALTER TABLE "shots" ADD COLUMN IF NOT EXISTS "deleted_with" uuid;
ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "moved_from_scene_id" uuid;
ALTER TABLE "script_chat_messages" ADD COLUMN IF NOT EXISTS "turn_log" jsonb;
