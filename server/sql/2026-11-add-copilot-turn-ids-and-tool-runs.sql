-- The Copilot's turn ids and the screenplay tools' runs: the same statements as
-- migrations/0012_copilot_client_turn_id.sql, for a database kept up to date by hand. Safe to run
-- again. Only adds a column, a table, their keys and indexes; no existing row is changed.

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
