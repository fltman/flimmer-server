# Secrets: what Flimmer keeps secret, where, and in what form

Every secret the server and the Flimmer app handle, in one list: where it is, in what form,
who can read it, whether it leaves the server or the Mac, and how it is changed.
`server/test/secrets-inventory.test.ts` fails when the database schema, the server's
environment or the app's Keychain gets a name that looks like a secret (`key`, `secret`,
`token`, `password`) and this file does not name it.

Words used below: **plain** = readable as it is; **hash** = cannot be turned back (bcrypt,
SHA-256); **sealed** = encrypted with `SETTINGS_ENCRYPTION_KEY` (AES-256-GCM, see "Encryption
at rest").

## On a server

| Secret | Where | Form | Who can read it | Leaves the server? | How it is changed |
|---|---|---|---|---|---|
| A workspace's API key for a provider | database: `workspace_settings`, the rows named `api_key:<provider>` (`value`) | **sealed** when the server has `SETTINGS_ENCRYPTION_KEY`; **plain** without it, and for a row stored before it was set until `npm run secrets:encrypt -- --apply` | the server process; whoever has the database AND the encryption key. An owner or administrator of the workspace sees its first and last four characters, an editor and a reader `****`, nobody the key | to that provider only, with the calls the workspace asks for (never to an address taken from an answer or a redirect: `lib/provider-hosts.ts`) | an owner or administrator stores a new one (`PUT /api/workspaces/:id/api-keys`) or removes it (`DELETE /api/workspaces/:id/api-keys/:provider`) |
| A custom model's key | database: `custom_models.api_key` | as above: **sealed**, or **plain** without the key | as above | to the address the workspace registered for that model, and nowhere else | remove the model and register it again |
| The server's own provider keys | environment: `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `FAL_KEY` / `FAL_API_KEY`, `ELEVENLABS_API_KEY` (read only in local mode: a server never uses an ElevenLabs key, its terms make one personal), `GOOGLE_AI_API_KEY` / `GOOGLE_API_KEY`, and for text `ANTHROPIC_API_KEY`, `XAI_API_KEY`, `BERGET_API_KEY`, `GRUNDEN_API_KEY`, and Hedra's `HEDRA_API_KEY` (talking portraits) (`.env`) | **plain**, in the file and in the process | the operator; the server process | to that provider only | edit `.env`, restart |
| The encryption key | environment: `SETTINGS_ENCRYPTION_KEY` (`.env`) | **plain**, in the file and in the process. Never in the database, an answer or a log | the operator; the server process | no | see "Changing the encryption key" |
| Token signing secrets | environment: `JWT_SECRET`, `JWT_REFRESH_SECRET` (`.env`) | **plain** | the operator; the server process | no | edit `.env`, restart: every user is signed out |
| Media token and media cookie | the cookie `flimmer_media` in the app's own cookie store, for the server's host and port and `/uploads` only (HttpOnly, SameSite=Strict, Secure when asked for over https: TLS, or `X-Forwarded-Proto` from the proxy `TRUST_PROXY` names; over plain http not, like the Bearer token on the same http); made by `POST /api/auth/media-cookie`, signed with `JWT_SECRET`, `scope: "media"` | **plain** in the app's memory (a session cookie, never on disk) | the app; the server checks it on `/uploads` and every other route refuses it | to its server's `/uploads` only | it expires with the access token it was made from; the app removes it at sign-out |
| Share thumbnail signing key | environment: `MEDIA_SIGNING_SECRET` (`.env`), its own value, never a JWT secret's | **plain**, in the file and in the process. Never in an answer or a log | the operator; the server process | no: only the signatures (HMAC-SHA256 of a path and an expiry, an hour) are in a share link page's addresses | edit `.env`, restart: the signed addresses already handed out stop working. Unset with `NODE_ENV=production`: nothing is signed (a share page has no pictures) |
| Account passwords | database: `users.password_hash` | **hash** (bcrypt, cost 12) | nobody can read the password. `npm run user:create` on the server asks for it without echo and never takes it as an argument (a command line is seen in `ps` and kept in the shell's history) | no | the user (`PUT /api/auth/password`) or a reset |
| Password reset token | database: `users.password_reset_token_hash` (with `users.password_reset_expires`, one hour) | **hash** (SHA-256); the token itself is only in the mail. `users.password_reset_token` is the old plain column: never written or read, emptied by migration 0006 | the person who gets the mail. Without `SMTP_HOST` the mail is printed to the server's console, so on a server without mail the token is in the console output: set up mail on a server other people use | in the mail | it is used up by the reset, replaced by a new request, and runs out after an hour |
| Invite link token | database: `workspace_invites.token_hash` (with `expires_at`, 7 days or less, `used_at`, `revoked_at`) | **hash** (SHA-256); the token (256 bits, base64url) is in the answer that made the invite once, and in the `flimmer://invite` link the maker hands on. Never in another answer, a log line or the audit log (`activity_log`), and only ever in a request's body | whoever has the link, until it is used, revoked or runs out; nobody can read it from the database | in the link, to the person invited | it works once (used in the same transaction as the membership), the maker or another owner or administrator revokes it (`DELETE /api/workspaces/:id/invites/:inviteId`), and it runs out |
| Share link token | database: `share_links.token` (and `client_feedback.share_token`) | **plain**, deliberately: see "Share link tokens" | whoever has the link; the person who made it and the project's owner, in the app; whoever has the database | it IS the address that is handed to a client | revoke the link (one, a project's, or the whole workspace's) |
| Share link password | database: `share_links.password_hash` | **hash** (bcrypt, cost 10). `share_links.password` is the old plain column: never written; a password there is accepted once and hashed then, or hashed by `npm run secrets:encrypt -- --apply` | nobody can read it. It is given in a request's body or the header `X-Share-Password`, never in an address | no | make a new link |
| Mail server password | environment: `SMTP_PASS` (`.env`) | **plain** | the operator; the server process | to the mail server | edit `.env`, restart |
| Sessions | nothing is stored: access and refresh tokens are signed (JWT) and held by the client. An access token is sent in the `Authorization` header; the server also takes it as `?token=` (`middleware/auth.ts`), which a client should use only where a header cannot be set, since an address ends up in logs | | the client that signed in | to that client | sign out; changing the signing secrets ends all |

With `NODE_ENV=production` a server refuses to start when `DATABASE_URL` holds the bundled
development database password, any variable holds MinIO's development credentials, or
`JWT_SECRET`, `JWT_REFRESH_SECRET` or `SETTINGS_ENCRYPTION_KEY` holds a known placeholder,
a JWT secret is shorter than 32 bytes, or the two JWT secrets are the same
(`server/src/lib/env-check.ts`); the message names the variable, never the value. A set
`SETTINGS_ENCRYPTION_KEY` is exactly 32 bytes after decoding, in every mode.

Not secrets, though the words appear: `SERVER_ADMIN_EMAILS` (who may see everything about
missing media and change the ComfyUI connection), `COMFYUI_ALLOWED_HOSTS`, and the
`workspace_settings.key` column, which is the setting's NAME.

## In the app, and in local mode ("Arbeta på den här Macen")

The app's Keychain items have the build's own service (`com.brattoo.flimmer`, or
`com.brattoo.flimmer.debug`), so a debug build never sees a release build's. One place in the
app touches the Keychain (`Keychain` in SparkKit), and with the Debug launch switch
`-ai.noKeychain YES` it touches nothing and keeps everything in memory for that run.

| Secret | Where | Form | Who can read it | Leaves the Mac? | How it is changed |
|---|---|---|---|---|---|
| The user's own provider keys (local mode) | the app's Keychain: accounts `local-ai-key.<provider>` | Keychain item | the app; the user, through Keychain Access | to that provider only. Handed to the helper in its environment at launch and, for every change after that, over the helper's own channel (`PUT /local/keys`). Never in the local database, a file, a log or a command line | Inställningar → Arbetssätt |
| A custom model's key (local mode) | the app's Keychain: accounts `custom-model.<model id>` | Keychain item | as above | to that model's address only. Handed to the running helper (`PUT /local/keys`); never in the local database (`custom_models.api_key` is empty there). A key an older version left in the database is moved to the Keychain at start and the column emptied | remove the model and add it again |
| The local encryption key | the app's Keychain: account `settings-encryption-key`; handed to the helper as `SETTINGS_ENCRYPTION_KEY` | Keychain item (32 random bytes, base64) | the app | no | it is made the first time local mode starts. Nothing is stored with it today (a helper stores no key at all); it is there so that nothing a later version stores is ever in plain text |
| Sign-in tokens (server mode) | the app's Keychain: one account per server address (`tokens@<host>`) | Keychain item | the app | to that server | sign out |
| The helper's secret | made by the app at every launch of the helper (`FLIMMER_LOCAL_SECRET`), in memory in both; in the app's own cookie store for the media players | **plain**, in memory | the app and its helper | no (127.0.0.1 only) | a new one at every launch |
| The helper's token signing secrets | `secrets.json` (mode 0600) in the data folder | **plain** | the user | no | delete the file while Flimmer is not running: new ones are made |
| The agent API | no token: it listens on 127.0.0.1, requires the header `X-Flimmer-Agent: 1` and refuses requests from web pages. It can never read or set a key (`status.get` says which providers have one, as names) | | any program the user runs on the Mac | no | Inställningar → Agenter (where it answers, and the folders an agent may read and write project packages in) |
| The update signing key (Sparkle, EdDSA) | the developer's login Keychain, account `flimmer`; never in the repository. The public half is `SUPublicEDKey` in the app | Keychain item | the developer | no | the app's release tooling (a new key means users must install the next version by hand) |

Headers that carry no secret, for completeness: `X-Flimmer-Track-Name` (the app's name pattern for tracks the server makes, in the app's language; checked, and refused with 400 `invalid_track_name` when it is not a pattern the server takes; docs/api-reference.md, "The app's own headers") and `X-Sibling` (on the app's local agent API: which sibling app asks; logged, no extra rights).

## Backups

- **A server's `pg_dump`** holds everything in the "database" rows above: sealed keys stay
  sealed (useless without `SETTINGS_ENCRYPTION_KEY`, which is NOT in the dump: keep the two
  apart), plain keys are plain, hashes are hashes, share tokens are plain.
- **A backup of `.env`** holds the server's own keys, the signing secrets and the encryption
  key in plain text. Keep it somewhere else than the database dumps.
- **Local mode's automatic backups** (`flimmer-<time>.tar.gz` in the backup folder) are a copy
  of the embedded database's folder. They hold no provider key (a helper never stores one)
  and, since the scrub, no custom model's key. A backup made BEFORE the scrub still holds a
  custom model's key in plain text until it rotates out (the ten newest, and one per day for
  seven days), and the database's write-ahead log can hold the emptied value until it is
  reused. `secrets.json` is not part of a backup.
- **Project snapshots** (`project_snapshots`) hold a project's content, never a setting or a key.
- **A project package** (`.flimmerproject`, docs/PROJECT-PACKAGE.md) holds a project's content
  and media, never a setting, a key, a token, a person (no member, no e-mail address) or a
  provider's id; `server/test/project-package-db.test.ts` searches an exported package for them.

## Encryption at rest

`SETTINGS_ENCRYPTION_KEY`: 32 random bytes, base64 (`openssl rand -base64 32`) or 64 hex
characters, in the server's environment (`.env`).

- AES-256-GCM. Every value has its own random nonce. The workspace's id and the row's own
  name (`api_key:fal`, `custom_model:<id>`) are bound in as additional data, so a value copied
  to another row or another workspace does not open.
- The stored form is `enc:v1:<nonce>:<ciphertext>:<tag>` (base64url), so a plain value from
  before is told apart and still read.
- One place in the server reads and writes these values (`services/secret-store.ts`).
- **Without the key** the server starts, warns in one line, and stores new keys in plain text
  as it always did. The app tells the workspace's owner and administrators (Inställningar för
  arbetsytan → API-nycklar).
- **With the key, and rows that do not open** (another key, or a moved value): an error for
  that row, `500 secret_unreadable` with `row` and `reason` (`wrong_key`, or `no_key` when the
  variable was taken away). The call is not made: never on an empty key, never on the
  server's own key instead, and the server never writes over such a row. An administrator
  removes it or stores a new key.

### Turning it on

1. Take a `pg_dump`.
2. Apply the migrations (`npm run db:migrate` in `server/`): migration 0006 adds the two hash
   columns and empties waiting reset tokens. It does not touch a key, a password or a link.
3. Make a key (`openssl rand -base64 32`), put it in `.env` as `SETTINGS_ENCRYPTION_KEY`, and
   keep a copy somewhere that is not with the database's backups.
4. Restart the server. New keys are sealed from now on; old ones are still read.
5. `npm run secrets:encrypt` (in `server/`): prints how many stored keys and share link
   passwords are in plain text. Numbers only, nothing is changed.
6. `npm run secrets:encrypt -- --apply`: seals the keys and hashes the passwords in place. It
   can be run again; a second run changes nothing. The server can run meanwhile.

### Changing the encryption key

There is no re-keying command yet. With the old key still set: write down which workspaces
have keys, set the new key, restart, and have each key entered again (the app shows the
unreadable ones to the administrators). Losing the key loses the stored keys, not anything
else: the providers' keys are then entered again.

## Share link tokens

A share link's token is stored as it is, not as a hash, because the app shows the link again
to the person who made it and to the project's owner ("Dela med kund" lists the links with
their addresses), and a hash cannot be shown. What limits a token instead:

- it gives a client the project's storyboard and nothing else, read-only, plus leaving comments;
- a link can have a password (kept as a hash) and an end date;
- guessing a password is limited: five wrong ones per sender and link in fifteen minutes,
  thirty per link, then `429 too_many_attempts` with the wait (in memory: a restart forgets
  the counts). Behind a reverse proxy every sender has the proxy's address unless the proxy
  is named in `TRUST_PROXY` (`loopback` for one on the same machine), so without it the limit
  is in effect per link. Sign-in, registration and token refresh are limited the same way, per
  sender and per address (README, "Accounts, registration and invites");
- a link is revoked by its maker or the project's owner; the workspace's owner or an
  administrator can revoke **every link of a project** (`DELETE /api/projects/:id/share-links`)
  or **of the whole workspace** (`DELETE /api/workspaces/:id/share-links`), for instance when a
  database dump has been somewhere it should not; a project in the trash has no links;
- the app's agent API can revoke one link at a time, by an id that is not the token, and
  never all of them.

A share token is part of an address, so it is in the access log of whatever sits in front of
the server, like every address.

## What is never logged

A key, a password, a token's value, the encryption key, a request's body, a query string of a
share route. The routes that take a secret log the kind of an error, never the error itself
(a database error can quote the values of the statement that failed).
