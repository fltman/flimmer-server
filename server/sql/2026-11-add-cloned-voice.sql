-- Speech made with a cloned voice: the same statements as migrations/0010_cloned_voice.sql, for a
-- database kept up to date by hand. Safe to run again. No existing row is changed: every clip gets
-- cloned_voice null and every voice-over voice_cloned false.

ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "cloned_voice" jsonb;
ALTER TABLE "voiceovers" ADD COLUMN IF NOT EXISTS "voice_cloned" boolean DEFAULT false NOT NULL;
