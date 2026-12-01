-- The Copilot's turn ids and the screenplay tools' runs (docs/api-reference.md,
-- "Copilot" and "Screenplay tool runs"). The same statements as
-- sql/2026-11-add-copilot-turn-ids-and-tool-runs.sql: safe to run again.
--
-- copilot_messages.client_turn_id   the id the app gave the turn (`clientTurnId`, a UUID), on the
--                                   user's turn and on its reply; null for every turn before it,
--                                   and for a request without one. At most one user turn and one
--                                   reply per conversation (project and user) with the same id:
--                                   the unique partial index, which is what makes a second send
--                                   of the same turn run nothing.
-- screenplay_tool_runs              one paid run of a screenplay tool that the app gave an id
--                                   (`clientRunId`): running before the model is called, done
--                                   with the answer, or failed with the error answer, saved
--                                   BEFORE the answer is sent. Gone with its project (CASCADE).
--
-- ONLY ADDS: a column, a table, their keys and indexes. No existing row is changed. No backfill.

ALTER TABLE "copilot_messages" ADD COLUMN IF NOT EXISTS "client_turn_id" text;
CREATE UNIQUE INDEX IF NOT EXISTS "copilot_msg_client_turn_idx" ON "copilot_messages" USING btree ("project_id","user_id","role","client_turn_id") WHERE "copilot_messages"."client_turn_id" IS NOT NULL;
CREATE TABLE IF NOT EXISTS "screenplay_tool_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"client_run_id" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"result" jsonb,
	"error" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	CONSTRAINT "screenplay_tool_runs_status" CHECK ("screenplay_tool_runs"."status" IN ('running', 'done', 'failed'))
);
DO $$ BEGIN
  ALTER TABLE "screenplay_tool_runs" ADD CONSTRAINT "screenplay_tool_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN
  ALTER TABLE "screenplay_tool_runs" ADD CONSTRAINT "screenplay_tool_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "screenplay_tool_runs_client_run_idx" ON "screenplay_tool_runs" USING btree ("client_run_id","user_id");
CREATE INDEX IF NOT EXISTS "screenplay_tool_runs_project_idx" ON "screenplay_tool_runs" USING btree ("project_id");
