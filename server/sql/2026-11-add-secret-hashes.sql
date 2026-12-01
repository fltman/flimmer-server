-- Secrets at rest (docs/SECRETS.md): the same statements as migrations/0006_secret_hashes.sql, for a
-- database kept up to date by hand. Safe to run again.
-- two old columns stay readable.
--
-- share_links.password_hash         the bcrypt hash of a share link's password. New links are
--                                   written here only. `share_links.password` (plain text,
--                                   from before) is left as it is: the server still accepts
--                                   such a password ONCE, and then hashes it into this column
--                                   and empties the old one; `npm run secrets:encrypt -- --apply`
--                                   does the same for every row at once.
-- users.password_reset_token_hash   the SHA-256 of a password reset token (the token itself is
--                                   only in the mail). New tokens are written here only.
--
-- ONE CHANGE TO EXISTING ROWS: reset tokens that are waiting in plain text
-- (`users.password_reset_token`, each valid for at most an hour) are emptied, so no plain
-- token is left in the database. Whoever asked for one in the last hour asks again. Nothing
-- else is changed: no password, no key, no link.

ALTER TABLE "share_links" ADD COLUMN IF NOT EXISTS "password_hash" text;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "password_reset_token_hash" text;
UPDATE "users" SET "password_reset_token" = NULL, "password_reset_expires" = NULL WHERE "password_reset_token" IS NOT NULL;
