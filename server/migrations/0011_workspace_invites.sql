-- Invite links to a workspace (docs/api-reference.md, "Invite links"; lib/invites.ts). The same
-- statements as sql/2026-11-add-workspace-invites.sql: safe to run again.
--
-- workspace_invites.token_hash   the SHA-256 (hex) of the link's token. The token itself is
--                                never stored: it is in the answer that made the invite, once.
-- workspace_invites.role         editor or viewer, never owner or admin (the CHECK).
-- workspace_invites.email        a locked address in lower case, or null (anybody with the link).
-- workspace_invites.expires_at   7 days after it was made unless a shorter time was asked for.
-- workspace_invites.used_at      set once, in the same transaction that makes the membership.
-- workspace_invites.revoked_at   revoked: the row stays, the link no longer works.
--
-- ONLY ADDS: a new table, its keys and indexes. No existing row is changed. No backfill.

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
