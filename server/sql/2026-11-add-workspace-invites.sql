-- Invite links: the same statements as migrations/0011_workspace_invites.sql, for a database kept up
-- to date by hand. Safe to run again. Only adds a table, its keys and indexes; no existing row is changed.

CREATE TABLE IF NOT EXISTS "workspace_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"role" "workspace_role" NOT NULL,
	"email" text,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"used_at" timestamp,
	"used_by_id" uuid,
	"revoked_at" timestamp,
	"revoked_by_id" uuid,
	CONSTRAINT "workspace_invites_role_not_admin" CHECK ("workspace_invites"."role" IN ('editor', 'viewer'))
);
DO $$ BEGIN
  ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN
  ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN
  ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_used_by_id_users_id_fk" FOREIGN KEY ("used_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN
  ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_revoked_by_id_users_id_fk" FOREIGN KEY ("revoked_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "workspace_invites_token_hash_idx" ON "workspace_invites" USING btree ("token_hash");
CREATE INDEX IF NOT EXISTS "workspace_invites_workspace_idx" ON "workspace_invites" USING btree ("workspace_id");
