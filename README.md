# Flimmer server

[![Support me on Patreon](https://img.shields.io/badge/Patreon-Support%20my%20work-FF424D?style=flat&logo=patreon&logoColor=white)](https://www.patreon.com/AndersBjarby)

The server for **[Flimmer](https://flimmer.brattoo.com)**, a native macOS app for planning and
producing film and video: screenplays, stories, scenes and shots, an infinite canvas, a timeline,
and AI image, video and voice generation with your own provider keys.

The server is what lets several people work in the same projects at once: accounts, workspaces,
members and roles, invites, live editing, presence and team chat. It is a Node.js/TypeScript app
(Express) with a REST API under `/api`, WebSockets for real-time collaboration (Yjs) and events,
and the uploaded and generated media under `/uploads`. Data is kept in PostgreSQL, media files on
local disk.

**There is no hosted Flimmer server.** Every user or team runs their own and points the app at it.
Flimmer and this server are free and open source under the MIT license.

## Do you need a server?

Probably not to get started. The Flimmer app has a **local mode**, **Arbeta på den här Macen**
(Work on This Mac): no account, no server and nothing to install. Projects are kept on that Mac,
and everything from the canvas to rendering the film works there. The app runs this same server
code itself, as a private helper with an embedded database (PGlite) and automatic backups
([docs/STANDALONE.md](docs/STANDALONE.md)).

Run a server when you want to **work together**: several people in the same project, with
members, roles, invites, live cursors and chat. A project made in local mode can be moved to a
server as a project package (File › Export Project… in local mode, then File › Import Project…
while connected to the server; [docs/PROJECT-PACKAGE.md](docs/PROJECT-PACKAGE.md)).

## Requirements

- **Node.js 26.13.1** with npm (the version this server is tried with, and the one the app's local
  mode runs). The lock file allows `>=20.16.0 <21 || >=22.3.0`, but no other version is tried.
- **Docker** with Docker Compose v2.24 or later, for the bundled PostgreSQL 16 database. Any
  PostgreSQL 16 of your own works too.
- **ffmpeg and ffprobe 8.0 or later** on the `PATH` (or named with `FFMPEG_PATH` and
  `FFPROBE_PATH`), for audio, video, rendering and exports.
- `openssl`, to make the secrets.

`npm ci` installs native packages (`sharp`, `canvas`, `bcrypt`); `canvas` and `bcrypt` download
prebuilt binaries for your platform while they install.

## Quick start (one machine, for development or a trial)

From the repository's root folder:

```sh
# 1. Start PostgreSQL in Docker (the first time this downloads postgres:16-alpine)
docker compose up -d postgres

# 2. Create your configuration, with random secrets, and point it at that database.
#    The database credentials are the development ones in docker-compose.yml.
#    SETTINGS_ENCRYPTION_KEY encrypts the AI keys workspaces store; keep it with your backups.
( umask 077
  cp .env.example .env
  {
    echo "DATABASE_URL=postgresql://videoproducer:videoproducer_dev@localhost:5432/videoproducer"
    echo "JWT_SECRET=$(openssl rand -hex 32)"
    echo "JWT_REFRESH_SECRET=$(openssl rand -hex 32)"
    echo "SETTINGS_ENCRYPTION_KEY=$(openssl rand -base64 32)"
  } >> .env )

# 3. Install, build and create the tables
cd server
npm ci
npm run build        # db:migrate and the other server commands run from dist/
npm run db:migrate   # applies server/migrations/ to the database

# 4. Start it
npm run dev          # restarts when the code changes; `npm start` runs the build without watching
```

`.env.example` has empty `DATABASE_URL=`, `JWT_SECRET=` and `JWT_REFRESH_SECRET=` lines; the
lines appended in step 2 come later in the file and win. You can also edit `.env` by hand
instead. Never commit it, and never print it.

When the server is ready it prints `Flimmer server 1.0.0 running on http://localhost:3001`. If a
required variable is missing it names it and refuses to start; under `npm run dev` the process
then waits, so fix `.env`, press Control-C and start again. A macOS warning that
`Class GNotificationCenterDelegate is implemented in both` two libraries comes from `sharp` and
`canvas` each bundling GLib, and can be ignored.

Check it:

```sh
curl http://localhost:3001/health        # {"status":"ok","name":"flimmer-server","version":"1.0.0","mode":"server","timestamp":"…"}
curl http://localhost:3001/health/ready  # {"db":"ok"}, or 503 with "code":"db_unavailable"
```

`/health` only says that the process is alive; `/health/ready` also asks the database. Then
[connect the app](#connecting-the-flimmer-app) to `http://localhost:3001`.

Stop the server with Control-C and the database with `docker compose stop`. Next time,
`docker compose start postgres`, then `npm run dev` in `server/`.

**Without Docker, for a quick trial:** the server can run on the embedded database instead of
PostgreSQL. Leave `DATABASE_URL` empty and start it with
`DB_DRIVER=pglite PGLITE_DIR="$PWD/trial-db" npm run dev` in `server/` (after `npm ci` and
`npm run build`); the database is created and migrated by itself. The embedded database does not
force its writes to disk, so use PostgreSQL for anything you want to keep.

The development credentials in `docker-compose.yml` (`videoproducer_dev`) are for one machine
only. With `NODE_ENV=production` the server refuses to start with them.

## A server that other people reach

Follow **[docs/SERVER-SETUP.md](docs/SERVER-SETUP.md)**, "Setting up a Flimmer server": a Mac, a
Linux computer or a VPS, with `compose.production.yml` (PostgreSQL, the server in its own
container and Caddy for HTTPS, every image pinned by digest), a check after every step, the
firewall, the first administrator, backups and updates. In short:

- `NODE_ENV=production`, `PUBLIC_URL` set to the address the clients use, strong secrets made with
  `openssl rand`, and a database password of its own;
- only ports 80 and 443 open, to an HTTPS reverse proxy, with `TRUST_PROXY` set; never the
  database's port;
- registration closed (the default in production): make the first administrator with
  `npm run user:create`, and let everyone else in with invite links.

## Configuration

Everything is configured with environment variables, or a `.env` file in the repository root or
in `server/`. The real environment wins over `server/.env`, which wins over the root `.env`.
[`.env.example`](.env.example) lists every variable with a one-line comment and no values.

The server refuses to start, naming the variable (never its value), when `DATABASE_URL`,
`JWT_SECRET` or `JWT_REFRESH_SECRET` is missing, and with `NODE_ENV=production` also when
`DATABASE_URL` has the development password, a variable contains `minioadmin`, a secret contains a
known placeholder (`changeme`, `placeholder`, `change-this…` and the like), a JWT secret is
shorter than 32 bytes, or both JWT secrets are the same. `SETTINGS_ENCRYPTION_KEY`, when set, must
be exactly 32 bytes after decoding.

### Core

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | **Required** (unless `DB_DRIVER=pglite`). PostgreSQL connection string. |
| `JWT_SECRET` | **Required.** Signs access tokens. A long random string (`openssl rand -hex 32`). Changing it signs everyone out. |
| `JWT_REFRESH_SECRET` | **Required.** Signs refresh tokens. Another long random string, different from `JWT_SECRET`. |
| `SETTINGS_ENCRYPTION_KEY` | Recommended. Encrypts the API keys workspaces store (AES-256-GCM). 32 random bytes: `openssl rand -base64 32`. Without it they are stored in plain text and the server warns. See [Secrets](#secrets). |
| `MEDIA_SIGNING_SECRET` | Recommended in production. Signs the picture addresses of a share link's page for an hour. Unset in production: nothing is signed and such pages show no pictures; unset otherwise: a random key per run. |

### Server

| Variable | Meaning |
|---|---|
| `NODE_ENV` | `production` for a server others use: the stricter checks above, CORS limited to `CORS_ORIGIN`, registration closed by default. Otherwise unset or `development`. |
| `PORT` | HTTP and WebSocket port. Default `3001`. |
| `HOST` | Interface to listen on. Default: every interface (IPv4 and IPv6). `127.0.0.1`: this machine only. |
| `PUBLIC_URL` | The address clients use, e.g. `https://flimmer.example.com`. Recognised as the server's own origin in media addresses. |
| `API_URL` | Another address the server is reachable under, treated as its own. Default `http://localhost:$PORT`. |
| `UPLOADS_ORIGINS` | Comma-separated former addresses of the server; media addresses stored with them are still recognised. Nothing is fetched from them. |
| `CORS_ORIGIN` | The one browser origin CORS allows in production. The macOS app needs none. |
| `CLIENT_URL` | Base of the link in password-reset mails (`$CLIENT_URL/reset-password?token=…`). Default `http://localhost:5173`. |

### Accounts

| Variable | Meaning |
|---|---|
| `REGISTRATION` | `open` or `closed`: whether `POST /api/auth/register` (the app's **Skapa konto**, Create Account) makes accounts. Default `closed` with `NODE_ENV=production`, `open` otherwise. |
| `SERVER_ADMIN_EMAILS` | Comma-separated addresses of the server's administrators: who may connect or move the ComfyUI bridge and read the missing-media report. Such an address can only be made with `npm run user:create -- --server-admin`. |
| `TRUST_PROXY` | Which reverse proxy is believed about the client's address (`X-Forwarded-For`), for the per-sender limits on sign-in, registration and share link passwords: `none`, `loopback`, an address or range, or a number of proxies. `true` is refused. With `NODE_ENV=production` and `HOST=127.0.0.1` it must be set. |

### Email

| Variable | Meaning |
|---|---|
| `SMTP_HOST` | Mail server for password-reset mails. Unset: the mails, with their links, are printed to the server's console. |
| `SMTP_PORT` | Default `587`. |
| `SMTP_SECURE` | `true` for implicit TLS (usually port 465). Default `false`. |
| `SMTP_USER`, `SMTP_PASS` | Login, if the mail server needs one. |
| `SMTP_FROM` | Sender address. **Required when `SMTP_HOST` is set.** |

### AI providers

All optional: the server runs without any key. These are server-wide fallbacks; a workspace's own
key, added in the app, comes first. See [AI features use your own keys](#ai-features-use-your-own-keys).

| Variable | Meaning |
|---|---|
| `OPENROUTER_API_KEY` | OpenRouter: LLM text, the Copilot, the screenplay tools, image analysis, some image models. |
| `OPENAI_API_KEY` | OpenAI: LLM text when `LLM_PROVIDER=openai` (or there is no OpenRouter key), and OpenAI's image models. |
| `FAL_KEY` or `FAL_API_KEY` | fal.ai: image and video models, lip sync, upscaling. One name is enough. |
| `ELEVENLABS_API_KEY` | ElevenLabs: used only in the app's local mode. A server never offers ElevenLabs, since its terms make a key personal. |
| `GOOGLE_AI_API_KEY` or `GOOGLE_API_KEY` | Google's Gemini API: text, and Google's own image and video models. |
| `ANTHROPIC_API_KEY`, `XAI_API_KEY`, `BERGET_API_KEY`, `GRUNDEN_API_KEY` | Text providers. |
| `HEDRA_API_KEY` | Hedra: talking-portrait video. |
| `LLM_PROVIDER` | `openrouter` or `openai` for the text features. Default: OpenRouter when it has a key, else OpenAI. |
| `LLM_MODEL` | Model id for that provider. Default `google/gemini-2.5-flash` (OpenRouter) or `gpt-4o` (OpenAI). |
| `OPENROUTER_EXTRA_MODELS` | Extra OpenRouter image models, comma-separated `id:Display Name:costPerImage`. |
| `AUTO_ANALYZE_UPLOADS` | `true` sends every new image to a paid vision model for a description. Off by default. |
| `SCRIPT_CHAT_STREAM_TIMEOUT_MS` | Timeout of one streamed script-chat answer. Default `180000`. |
| `CUSTOM_MODEL_ALLOW_PRIVATE` | `true` lets a workspace's custom model endpoint be on a private network or the server's own machine. Off by default: with it, every workspace owner and admin can make the server call any address it reaches. |

### ComfyUI

| Variable | Meaning |
|---|---|
| `COMFYUI_WS_URL` | WebSocket address of a ComfyUI of your own, e.g. `ws://localhost:8188/ws`. Read [ComfyUI](#comfyui-optional) first. |
| `COMFYUI_ALLOWED_HOSTS` | Hosts an administrator may point the bridge at. Default `localhost,127.0.0.1,::1`. |

### Files, media tools and the embedded database

| Variable | Meaning |
|---|---|
| `DATA_DIR` | Folder for everything the server writes. Default: the server's working directory. |
| `UPLOADS_DIR` | Folder for the media alone. Default `uploads/` in the working directory (`server/uploads` with `npm run dev`). |
| `PSD_LINK_DIR` | Folder watched for linked Photoshop and image files. Default `<uploads>/psd-link`. |
| `PACKAGE_STAGING_DIR` | Folder for project packages being made or read. Default `package-staging` in the data folder. |
| `PACKAGE_MAX_BYTES`, `PACKAGE_MAX_MEDIA`, `PACKAGE_MAX_JSON_BYTES` | Lower (never raise) the limits for imported project packages. |
| `WORLD3D_MAX_UPLOAD_MB` | Largest 3D model upload, in MB. Default `500`. |
| `FFMPEG_PATH`, `FFPROBE_PATH` | The media tools, when they are not on the `PATH`. |
| `DB_DRIVER` | `pglite`: the embedded database instead of PostgreSQL (a trial; `DATABASE_URL` is then not needed). |
| `PGLITE_DIR` | The embedded database's folder. Unset: in memory, gone when the server stops. |

### compose.production.yml

Read by Docker Compose, not by the server: `POSTGRES_PASSWORD` (required), `FLIMMER_DOMAIN`
(required), `FLIMMER_TLS` (empty with a real domain; `tls internal` only for a trial),
`FLIMMER_SUBNET` (default `172.29.89`), `FLIMMER_DATABASE` (default `flimmer`). Compose sets
`FLIMMER_DEPLOYMENT=compose` for the server itself. See docs/SERVER-SETUP.md.

### Set by the app or by the tests

Never set these on a server; they are listed in `.env.example` so that the list is complete.
The app's local mode sets `FLIMMER_MODE`, `FLIMMER_LOCAL_SECRET`, `FLIMMER_LOCAL_NAME`,
`FLIMMER_LANG`, `BACKUP_DIR` and `FLIMMER_RECOVERY` ([docs/STANDALONE.md](docs/STANDALONE.md)).
Development and tests use `FLIMMER_NO_DOTENV`, `FLIMMER_TEST_SERVER`, `DB_TX_GUARD`,
`AUDIO_FREE_BYTES`, `PACKAGE_FREE_BYTES`, `FLIMMER_FFMPEG_ENCODERS`, `FLIMMER_FFMPEG_EXACT_END`,
`FLIMMER_FFMPEG_TONEMAP`, `FLIMMER_VIDEOTOOLBOX_SOFTWARE`, `TEST_DATABASE_URL`,
`FLIMMER_TEST_TMP`, `FLIMMER_BUNDLED_FFMPEG_DIR` and `APPS_HELD_LOCKS`.

## Connecting the Flimmer app

1. In Flimmer, choose **Anslut till en server** (Connect to a Server) on the first-start card,
   or later under **Flimmer › Inställningar… › Arbetssätt** (Settings › Way of Working).
2. The sign-in card, **Logga in i Flimmer** (Sign In to Flimmer), has **Serveradress** (Server
   Address) at the top, `http://localhost:3001` by default. Type the full address with `http://`
   or `https://` and the port, for example `http://studio-mac.local:3001` from another Mac on the
   same network, or `https://flimmer.example.com` behind a proxy.
3. Sign in with **E-post** (Email) and **Lösenord** (Password), or click **Skapa konto** (Create
   Account) when registration is open. Every new account gets a workspace of its own. With
   registration closed, use **Har du en inbjudningslänk?** (Have an Invite Link?) with a link from
   a workspace's owner or administrator, or ask the operator to make an account.

The app keeps the sign-in in the macOS keychain, per server address. While signed out, the
address can also be changed under **Flimmer › Inställningar… › Server**; to go back to local mode,
choose **Arbeta på den här Macen** under **Arbetssätt**.

The app needs server version **1.0.0** or later (the `version` in `/health`) and says so if the
server is older. When the sign-in fails it says which problem it is: nothing answers at the
address (**Kunde inte nå servern…**, Could not reach the server), something that is not a Flimmer
server answers there, or the address is incomplete.

## Accounts, registration and invites

- **`REGISTRATION`** decides whether `POST /api/auth/register` makes accounts: `closed` is the
  default with `NODE_ENV=production` (`403 registration_closed`), `open` otherwise. Never open it
  on a server that strangers can reach.
- **Invite links** let a colleague make their own account while registration is closed: a
  workspace's owner or administrator makes one in the app (Workspace Settings › Members ›
  Invite…), as editor or viewer, for 7 days or less, optionally locked to an address; it works
  once. Only the token's SHA-256 is stored.
- **Accounts made on the server**, which is also how the server administrator is made:

  ```sh
  cd server
  npm run build
  npm run user:create -- --email anna@example.com --name "Anna Andersson" [--lang sv]
  npm run user:create -- --email you@example.com --name "You" --server-admin
  ```

  `user:create` asks for the password twice without showing it (never as an argument). Put the
  address in `SERVER_ADMIN_EMAILS` first for `--server-admin`; such an address can never be
  registered through the API.
- **Attempts are limited** per sender and per address on registration, sign-in, token refresh and
  invite links (`429 too_many_attempts` with `Retry-After`). Nobody can lock someone else out:
  an address that many senders try only gets slower answers. The counts are in memory. Behind a
  reverse proxy set `TRUST_PROXY`, or every client counts as the proxy.

## Secrets

Set `SETTINGS_ENCRYPTION_KEY` (`openssl rand -base64 32`) and the API keys that workspaces store,
and the keys of custom models, are encrypted in the database. After setting it, restart and seal
what is already stored:

```sh
cd server
npm run secrets:encrypt               # counts only; nothing is changed
npm run secrets:encrypt -- --apply    # encrypts stored keys and hashes share link passwords, in place
```

Keep the key out of the database's backups: a dump without the key gives nobody the keys. A
changed or lost key makes the stored keys unreadable (they are entered again). Account and share
link passwords are bcrypt hashes; password-reset tokens are stored as SHA-256. Share link tokens
are stored as they are, so that the app can show a link again; revoke them all at once if a dump
gets out. The full list of what the server and the app keep secret, where and how is
**[docs/SECRETS.md](docs/SECRETS.md)**.

## AI features use your own keys

Flimmer provides no AI service and ships no model weights. AI features (images, video, voice, text)
call third-party APIs such as OpenRouter, OpenAI, fal.ai and Hedra, with **the server's keys**
(environment variables) or **each workspace's own keys**, which its owner and administrators add in
the app (Workspace Settings › API Keys). A workspace's key comes first. You pay the providers
directly; the server needs no key to run. [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) lists
the services and models the code refers to.

**Automatic image description** (`AUTO_ANALYZE_UPLOADS=true`) is off by default and stays the
operator's explicit choice. When on, every new image in a project (uploaded or generated) is sent
to OpenRouter (Gemini 2.5 Flash) on the server's `OPENROUTER_API_KEY`, one paid call per image at a
price not known in advance (it is billed per token). A workspace's own key is used for it only when
its owner or an administrator turns that on in the workspace's settings. Video, sound, 3D models
and new versions of an existing picture are never sent. Signed-in users are told in the app that it
is on, where images go and that it costs money.

## ComfyUI (optional)

The server can pass pictures and workflows to a ComfyUI of your own over one connection (the
"bridge") shared by every user: `COMFYUI_WS_URL`. Only a server administrator (an address in
`SERVER_ADMIN_EMAILS`) may connect, move or disconnect it through the API, and only to hosts in
`COMFYUI_ALLOWED_HOSTS`.

**Whoever may queue workflows (a workspace's owner, admin or editor) can make your ComfyUI do
anything ComfyUI can do:** read and write files by path on its machine, fetch addresses its network
reaches, and run its custom nodes. The server passes a workflow on as it is and cannot tell a
harmless one from a harmful one. Connect only a ComfyUI on a machine and network where that is
acceptable for everyone with edit rights on your server.

## Roles

Every project member has a role, and the server enforces it on every REST route and on the canvas
and screenplay WebSockets (`server/src/policy.ts`, `server/src/services/access.ts`):

| Role | May |
|---|---|
| Project **viewer** | Read everything in the project, comment, resolve comments, use team chat, show presence. No edits, no generation, no uploads, no share links. Live canvas and screenplay connections are read-only. |
| Project **editor** | Everything a viewer may, plus edit, generate, upload and create client share links. |
| Project **owner** | Everything an editor may, plus add and remove project members. |
| Workspace **admin** / **owner** | Workspace settings, API keys, models, custom models and workspace members. |

A refused action gets `403` with a message that names the caller's role.

## Database schema and migrations

The schema is the numbered migrations in `server/migrations/`, applied with
`npm run db:migrate` in `server/` (after `npm run build`). It prints `Schema 0 → N: 0001_init, …`
the first time and `Schema is up to date (version N).` after that.

The server checks the version when it starts and refuses a database that is older (it names the
command; it never migrates PostgreSQL by itself) or newer (`database schema N is newer than this
server (M); restore the dump or update`). There are no down migrations: going back means restoring
the dump taken before the update. `npm run db:push` (Drizzle) exists for development only; a
database it changes has no version, and the server refuses it until `db:migrate` has run. The SQL
files in `server/sql/` are idempotent scripts for applying some of the same changes by hand.

## Backups

Back up the database and the uploads folder together, so that rows and files match. With the
bundled development database, from the repository's root folder:

```sh
( umask 077
  day=$(date +%F)
  # The database, in PostgreSQL's own format
  docker compose exec -T postgres pg_dump -U videoproducer -Fc videoproducer > flimmer-db-$day.dump
  # The media files (server/uploads, or UPLOADS_DIR / DATA_DIR if you set them)
  tar czf flimmer-uploads-$day.tgz -C server uploads )
```

Restore into an empty database with `pg_restore -d "$DATABASE_URL" --no-owner flimmer-db-<day>.dump`
and unpack the uploads archive into `server/`; then `npm run media:check` in `server/` says whether
any media file is missing. Try a restore now and then. docs/SERVER-SETUP.md ("Backups") has the
commands for `compose.production.yml` and a Mac, on a schedule.

Keep `.env` somewhere safe and **apart from the dumps**: it holds the JWT secrets (changing them
signs everyone out), `SETTINGS_ENCRYPTION_KEY` (without it the stored keys in a dump cannot be read;
with it, they can) and your provider keys. A dump also holds share link tokens as they are: keep
dumps as private as the server.

## Updating

Back up first: the dump is the only way back. Then:

```sh
git pull
cd server
npm ci
npm run build
npm run db:migrate
```

and restart the server. It does not start on an older database until `db:migrate` has run, and
says the command. For `compose.production.yml` and a Mac with launchd, see docs/SERVER-SETUP.md
("Updating"). The app checks the server's version at sign-in.

## Maintenance commands

Run in `server/` after `npm run build`. Nothing is removed without `--apply`; without it each
command only lists what it would do. Back up first.

| Command | What it does |
|---|---|
| `npm run purge:assets -- --older-than 30d [--apply]` | Removes assets that have been in the trash longer than the age (`30d`, `12h`, `45m`, `90s`), with their files. Each one is checked again; files that anything still refers to are kept. Logged in `uploads/.purge-log/`. |
| `npm run purge:structure -- --older-than 30d [--apply]` | Removes stories, scenes and shots that have been in the project's trash longer than the age. Removes rows only, never files. |
| `npm run purge:projects [-- --older-than 30d]` | Lists the projects in the trash. Final removal of a project is not built. |
| `npm run media:check [-- --json]` | Lists media files the database names but the disk lacks; exit status 3 when any are missing. Changes nothing. |
| `npm run normalize:urls [-- --apply] [--also-host old.example.com]` | Rewrites stored media addresses on this server's own hosts to plain `/uploads/…` paths, after a move. Never touches text users wrote. |
| `npm run secrets:encrypt [-- --apply]` | Encrypts stored keys with `SETTINGS_ENCRYPTION_KEY` (see [Secrets](#secrets)). |
| `npm run user:create -- --email … --name … [--server-admin]` | Makes an account and its workspace (see [Accounts](#accounts-registration-and-invites)). |

Nothing is ever purged automatically. Deleting in the app puts things in a trash, from which they
can be restored until a purge.

## The API

The app talks to the server through the REST API and WebSockets described in
[docs/api-reference.md](docs/api-reference.md). Request bodies are strict: an unknown key is
refused by name (`400` with `"code":"unknown_field"`). **The fields that are open on purpose** are
stored as they come, so a misspelt key inside one of them is kept, not refused (`openPathsOf` in
`server/src/lib/strict-body.ts`; `server/test/strict-body-routes.test.ts` fails when this list and
the code differ):

| Route | Open field | Why |
|---|---|---|
| `PUT` and `PATCH /api/projects/:projectId/canvas` | `nodes.*.data`, `upsert.*.data` | a canvas node's content is the client's own, different for each kind of node |
| `POST /api/scenes/:sceneId/versions` | `nodes.*.data` | the same nodes, saved as a version |
| `POST /api/assets/:assetId/versions` | `metadata` | whatever the maker of the version knows about it |
| `PATCH /api/scripts/:scriptId`, `PATCH /api/scripts/:scriptId/branches/:branchId` | `screenplayJson` | the editor's document, stored whole |
| `PATCH /api/breakdowns/:breakdownId` | `breakdown` | the breakdown as edited, stored whole |
| `PATCH /api/projects/:projectId/screenplay/clock-assignments` | `storyClockData` | the story clock's analysis and adjustments |
| `POST /api/comfyui/queue`, `POST /api/comfyui/workflows` | `workflow` | ComfyUI's own format |
| `POST /api/comfyui/send` | `workflowJson` | ComfyUI's own format |
| `POST /api/projects/:projectId/copilot/chat` | `clientTools.*.parameters`, `toolResults.*.args`, `toolResults.*.result` | a sibling app's schema, arguments and answer |
| `POST /api/projects/:projectId/radio-play`, `PATCH /api/radio-plays/:id` | `voiceAssignments` (any key) | a map from character name to voice; the values are checked |
| `PATCH /api/shots/:shotId`, `PUT /api/stories/:storyId/scene-order` | `restoreTracks.clipTracks` (any key) | a map from clip id to track id; the values are checked |

## Running the tests

```sh
cd server
npm test           # every test/*.test.ts; database tests are skipped without a database
npm run test:bare  # the same in a bare environment, on the embedded database (no .env read)
```

The database tests need a separate database in `TEST_DATABASE_URL` (never your real one), or
`DB_DRIVER=pglite` as `test:bare` sets. No test calls an AI provider: the test processes refuse
every network connection. The TLS tests make a throwaway certificate authority and a certificate
for `models.example` when they run (`server/test/helpers/test-tls.ts`, with the `openssl`
command), so no key is stored in the repository. Some media tests also use `ffmpeg` and `ffprobe`.

## Repository layout

| Path | What it is |
|---|---|
| `server/` | The server: `src/` (code), `migrations/` (the schema), `sql/` (hand-applied SQL), `test/`, `scripts/`, the two Dockerfiles. |
| `shared/` | TypeScript types shared with the server's build. |
| `docs/` | [SERVER-SETUP.md](docs/SERVER-SETUP.md), [api-reference.md](docs/api-reference.md), [SECRETS.md](docs/SECRETS.md), [STANDALONE.md](docs/STANDALONE.md) (the app's local mode), [PROJECT-PACKAGE.md](docs/PROJECT-PACKAGE.md). |
| `docker-compose.yml` | PostgreSQL for development (and an optional development container for the server). |
| `compose.production.yml`, `compose.mac.yml`, `Caddyfile` | A production server, as docs/SERVER-SETUP.md sets it up. |
| `scripts/third-party-notices.mjs` | Regenerates `THIRD_PARTY_NOTICES.md` from the installed packages. |

## License

[MIT](LICENSE), Copyright (c) 2026 Anders Bjarby. Third-party packages and the AI services the
server can call are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
