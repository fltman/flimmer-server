-- Speech made with a cloned voice is marked as such (the provider rules: "a cloned voice
-- is marked as cloned in the project and in exported files' metadata where the format allows it").
-- The same statements as sql/2026-11-add-cloned-voice.sql: safe to run again.
--
-- audio_tracks.cloned_voice    null: the clip was not made with a cloned voice. Otherwise
--                              {"voiceName", "provider", "model"}: the voice it was made with
--                              (the clip's JSON `clonedVoice`). Set by PATCH …/audio/:id, never
--                              cleared by it; a take (source_track_id) gets its original's.
-- voiceovers.voice_cloned      the voice-over was made with one of the user's own cloned voices
--                              (ElevenLabs' categories `cloned` and `professional`), as the
--                              voice list said when it was made.
--
-- NO EXISTING ROW IS CHANGED: every clip gets cloned_voice null and every voice-over
-- voice_cloned false. No backfill, no UPDATE.

ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "cloned_voice" jsonb;
ALTER TABLE "voiceovers" ADD COLUMN IF NOT EXISTS "voice_cloned" boolean DEFAULT false NOT NULL;
