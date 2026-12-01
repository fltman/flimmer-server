# VideoProducer API & Architecture Reference

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Authentication](#authentication)
- [REST API Endpoints](#rest-api-endpoints)
- [Invite links](#invite-links)
- [Error codes](#error-codes)
- [WebSocket Events](#websocket-events)
- [Database Schema](#database-schema)
- [Server Services](#server-services)
- [Client Stores](#client-stores)

---

## Architecture Overview

| Layer | Technology |
|---|---|
| Frontend | React + TypeScript, Vite, Tailwind CSS, Zustand, Konva (canvas) |
| Backend | Express.js + TypeScript, Drizzle ORM |
| Database | PostgreSQL with JSONB |
| Real-time | WebSocket (ws) at `/ws/events`, Yjs for collaborative editing |
| AI | OpenRouter, fal.ai, OpenAI (text), ElevenLabs: the register `lib/model-registry.json` |
| External | ComfyUI (optional), ElevenLabs (TTS) |

All routes are prefixed with `/api` (except auth which is `/api/auth`).
All authenticated routes require `Authorization: Bearer <token>` header.
Response format: `{ data: ... }` on success, `{ error: "message", code: "…" }` on failure. Every error has a stable `code`: see [Error codes](#error-codes).

### The app's own headers

| Header | Sent by | What it does |
|---|---|---|
| `X-Flimmer-Track-Name` | the Flimmer app, on every API call | The name pattern, in the app's language, for every timeline track the request makes the server create (the first tracks from the clips, a new clip's track, the track a shot move makes, "+ Track" without a name), percent-encoded UTF-8: `Audio%20%7Bn%7D`, `Ljud%20%7Bn%7D`. Exactly one `{n}` (the first free number), at most 40 characters, no control characters, something besides the number. Anything else refuses the request before anything is done: 400 `invalid_track_name` with `reason` (`not_percent_encoded`, `needs_one_n`, `too_long`, `control_characters`, `only_the_number`). Without the header the server's English default applies: `Audio n`. The name is stored as the track's content: it does not change when the app's language does. The app's local agent API never sends or takes it: an agent that makes a track names it, or gets the default. |
| `X-Flimmer-Secret` | the app, to its own helper in local mode | The helper's one-time secret (docs/SECRETS.md). |

---

## Health

| Method | Path | Description |
|---|---|---|
| GET | `/health` | The process is alive: `{"status":"ok","name":"flimmer-server","version":…,"mode":"server","timestamp":…}`. Never asks the database. No login |
| GET | `/health/ready` | The database answers `select 1`: `200 {"db":"ok"}`; else `503 db_unavailable` with `"db":"unavailable"` (an error, or no answer within three seconds; nothing of the error is in the answer). `Cache-Control: no-store`. No login |
| GET | `/health/client` | The caller's own address as the server sees it, which is what the limits on sign-in, registration and share link passwords count per sender: `200 {"address":"203.0.113.7"}`. Behind a reverse proxy that `TRUST_PROXY` names it is the client's address, never the proxy's (docs/SERVER-SETUP.md checks it so). `Cache-Control: no-store`. Asks the database nothing. No login |

---

## Authentication

| Method | Path | Description |
|---|---|---|
| POST | `/api/auth/register` | Register new user (email, password, name); also creates their first workspace, named in Swedish with `?lang=sv`. The address is stored in lower case. `403 registration_closed` when the server's registration is closed (`REGISTRATION=closed`, the default with `NODE_ENV=production`: accounts are made on the server with `npm run user:create`); `403 email_reserved` for an address in `SERVER_ADMIN_EMAILS`, always (also with an invite link); `409 email_taken` for an address that has an account in any case of letters. With `inviteToken` (an [invite link](#invite-links)) the account is made also when registration is closed, joins the invite's workspace with its role in the same transaction, and the answer has `invite` (`workspace`, `role`, `memberId`) |
| POST | `/api/auth/login` | Login, returns access + refresh tokens. The address is compared in lower case |
| POST | `/api/auth/refresh` | Refresh access token |
| POST | `/api/auth/media-cookie` | The media cookie for this session ([Media files](#media-files-uploads-needs-a-session)): `Set-Cookie: flimmer_media=<media token>; Path=/uploads; Max-Age=…; Expires=…; HttpOnly; SameSite=Strict` and `; Secure` when the request came over https (TLS on the server itself, or `X-Forwarded-Proto: https` from the reverse proxy `TRUST_PROXY` names; the header is not believed from anybody else), never over plain http, localhost and a LAN address such as `http://192.168.1.20:3001` too, where a Secure cookie would never be sent; the same in the body, `{"data": {"name", "value", "path", "expiresAt", "httpOnly", "sameSite", "secure"}}`. Needs `Authorization: Bearer <access token>`; expires when that token does. A media token is refused by every API route (401) |

**Attempts are limited** (`server/src/lib/attempt-limit.ts`): `register` 20 an hour from one
sender and 10 an hour for one address from one sender, every attempt; `login` 20 wrong ones in
15 minutes for one address from one sender and 50 from one sender for every address (a right
password starts that address and sender from nothing, not the others); `refresh` 120 in 15
minutes from one sender, 20 invalid tokens from one sender, 30 for one account (counted only
for a valid token); invite links (`preview`, `accept`) 20 an hour from one sender, `accept` 10
an hour for one account. Over a limit: `429 too_many_attempts` with `retryAfterSeconds` in the
body and the same seconds in the `Retry-After` header, also for an attempt that would have been
right. The sender is the connection's address, or behind a reverse proxy named in `TRUST_PROXY`
the client's address from `X-Forwarded-For`. With `NODE_ENV=production` and `HOST` on the
loopback the server does not start until `TRUST_PROXY` is set (`loopback`, or `none` when it is
reached directly).

**Nobody can lock someone else out**. A limit that refuses counts an address only
together with the sender, so another sender's wrong attempts never use up yours. Over every
sender an address has a higher limit that never refuses: past 200 wrong sign-ins in 15 minutes
(100 registrations in an hour) each attempt for that address is answered 0.1 s later for every
attempt over it, at most 10 s later, the right password too. The answer to a sign-in is the
same for an address that has an account and one that has none, in status, words and about the
time it takes (a password is compared with a stand-in bcrypt hash when there is no account),
so the limits never tell which addresses are registered. Nothing is counted per invite token.
**The counts are in memory**, and that is accepted: a restart forgets them, and two server
processes count apart (so behind a load balancer each process allows the numbers above).
| GET | `/api/auth/me` | Get current user profile; beside `data`, `server` tells a signed-in client about this server (below) |

`GET /api/auth/me` answers `{"data": {…user}, "server": {"autoAnalyze": false}}`.
`server.autoAnalyze` is `true` when the operator set `AUTO_ANALYZE_UPLOADS=true`: the server
then describes new images with a paid vision model (see
[Automatic image analysis](#automatic-image-analysis)). Only then `server.autoAnalyzeBy` says
where the images go and on whose key: `{"serviceId": "openrouter", "service": "OpenRouter", "model":
"google/gemini-2.5-flash", "modelName": "Gemini 2.5 Flash", "price": null, "key": "server",
"ownKeyByChoice": true}`, `price` being the register's price for one call in the shape of
`GET /api/ai/models`, or `null` when it is unknown (as here: OpenRouter bills the model per
token); `key` is `server` when the server has its own key for the service and `none` when it
has none (then nothing is analysed and nothing is charged, unless a workspace chose its own);
`ownKeyByChoice: true` says that a workspace's owner or administrator can choose the
workspace's own key instead (one workspace's answer: `autoAnalysis` in
`GET /workspaces/:id/settings`). A workspace that set its own
`default_vision_model` may use another model. It is only told to a signed-in
client; `GET /health` and the sign-in answers do not say it. A server from before 2026-11-16
sends no `server`.

**What a workspace's own reads show** (services/project-visibility.ts): the
generation history (`GET /api/workspaces/:id/generations`, its JSON and CSV exports, and one
generation and its provenance by id), the search and the tags, the asset library (`/assets`,
`/assets/search`, `/assets/trash`), the prompt history, the analytics (overview, models,
users) and the activity log give a workspace **editor or viewer** only the rows of the projects
they are a member of (`project_members`), and the rows of no project. Another project's rows are
left out of a list and a sum; one of its generations by id is 404, and so is `?projectId=` naming it
The workspace's **owner and admins** see every project. Before, every workspace member saw
every project's rows here.

**Reads by id follow the same rule, and so do rows of no project** (
services/access.ts `reachesRow`, services/project-visibility.ts). Every route that names a
workspace row of a project by id answers **404** to a workspace editor or viewer who is not a
member of its project, never data: `GET /api/assets/:id`, its `thumbnail`, `versions` and
`versions/compare`, `GET /api/comments?targetType=asset&targetId=…`, `GET /api/assets/lookup` and
`/assets/of-url`, `GET /api/generations/:id` and its `provenance`, `GET /api/ai/upscale/:jobId/status`
and `GET /api/world3d/status/:jobId`, and the writes that name such a row (an asset's tags, trash,
project and versions, `bulk-tag`, a body's `referenceAssetIds`/`imageAssetIds`, a prompt's favorite,
rating, reuse and delete). A row of **no project** (an asset, a generation, a prompt, a job) is seen
by **the one who made it** and by the workspace's owner and admins, in the lists and by id. What is
shared with the whole workspace on purpose is read by every member: its settings and enabled
models, custom models, export presets, 3D models, and activity that is about no project or row.
Routes that name the project itself (`/api/projects/:id/…`) answer 404 too: see [No role is 404](#no-role-is-404).

| Read | Who sees a row |
|---|---|
| assets, generations, prompt history, upscale/3D jobs, comments on an asset, tags, search, analytics, activity | project: members of its project, and the workspace's owner and admins |
| the same rows with no project | the one who made it, and the workspace's owner and admins |
| `GET /workspaces/:id/credits` | `balance`: every member (the pool everyone draws from); `used`, `dailyUsage`, `history`: the caller's own (`scope: "own"`), everyone's for the owner and admins (`scope: "everyone"`) |
| `GET /workspaces/:id/costs/per-user`, `GET /workspaces/:id/analytics/users` | the caller's own row; every row for the owner and admins (viewers are refused as before) |
| notifications (list, read, read-all, delete) | the recipient only, also against the workspace's owner |
| settings, enabled and custom models, export presets, 3D models | every member of the workspace |

`GET /api/auth/me` says `server.workspaceScopedProjects: true` on a server that lists a
workspace's projects for that workspace only and follows these rules; a client that does not
see it (an older server) filters the project list on `workspaceId` itself.

---

## REST API Endpoints

### Workspaces & Projects

| Method | Path | Description |
|---|---|---|
| GET | `/api/workspaces` | List user's workspaces |
| GET | `/api/workspaces/:id/settings` | Get workspace settings. `falUploadAccess` (`restricted` or `public_expiring`) is how lip sync uploads the video and the sound to fal; `lipsyncModels` are the lip-sync models the server runs |
| PATCH | `/api/workspaces/:id/settings` | Update workspace settings (owner or admin; anyone else 403 `admin_required`). `falUploadAccess` takes only those two values (`400 invalid_fal_upload_access` otherwise). `autoAnalyzeOwnKey` (`true`/`false`, `400 invalid_auto_analyze_own_key` otherwise): "Use Our Key for Automatic Image Analysis", off by default (see [Automatic image analysis](#automatic-image-analysis)) |
| PUT | `/api/workspaces/:id/api-keys` | Set API keys (fal, openrouter, etc.) |
| DELETE | `/api/workspaces/:id/api-keys/:provider` | Remove the workspace's stored key for a provider (owner or administrator) |
| PUT | `/api/workspaces/:id/audio-consent` | `{"allowed": true\|false}`: allow, or withdraw, the Copilot sending a segment of a clip's sound to a cloud model (owner/admin). The state is `audioCloudConsent` in the settings |
| GET | `/api/workspaces/:id/credits` | Get credit balance & usage. A sum that holds a cost that is Flimmer's upper bound (an image priced per megapixel whose cost fal did not state: the row's `metadata.costBound` is `"atMost"`) has `costBound: "atMost"` and `atMostGenerations` (how many such rows) beside it: it is at most that (2026-11-19) |
| POST | `/api/workspaces/:id/credits/allocate` | Allocate credits to user |
| GET | `/api/workspaces/:id/costs/per-user` | Per-user cost breakdown. Not for a reader (`viewer`): 403 `read_only`. `userEmail` only for the workspace's owner and administrators (and in one's own row). A sum that holds a cost that is Flimmer's upper bound (an image priced per megapixel whose cost fal did not state: the row's `metadata.costBound` is `"atMost"`) has `costBound: "atMost"` and `atMostGenerations` (how many such rows) beside it: it is at most that (2026-11-19) |
| GET | `/api/workspaces/:id/models/discover` | Discover available AI models |
| GET | `/api/workspaces/:id/models/enabled` | Get enabled models list |
| PUT | `/api/workspaces/:id/models/enabled` | Set enabled models |
| PATCH | `/api/workspaces/:id/members/:memberId/role` | Change member role |
| POST | `/api/workspaces/:id/members` | Add an existing account by email (owner or admin); `404 no_such_user` when the address has none: then an [invite link](#invite-links) |
| POST | `/api/workspaces/:id/invites` | Make an [invite link](#invite-links) (owner or admin). The token is in this answer once |
| GET | `/api/workspaces/:id/invites` | The workspace's invites, every state, never a token (owner or admin) |
| DELETE | `/api/workspaces/:id/invites/:inviteId` | Revoke an invite (owner or admin) |
| GET | `/api/workspaces/:id/projects` | The caller's projects in this workspace (each with `myRole`); a workspace the caller has no project in, or that is not there, gives `[]`. (Before 2026-11-16 it listed the caller's projects in every workspace.) |
| POST | `/api/workspaces/:id/projects` | Create project |
| GET | `/api/projects/:id` | Get project with stories/scenes, and its format (`fpsNum`, `fpsDen`, `frameWidth`, `frameHeight`) |
| PATCH | `/api/projects/:id` | Update name, description, thumbnail or format (owners and editors) |
| GET | `/api/projects/:id/members` | List project members. `user.email` is left out for other members unless the caller is the project's owner or an owner/administrator of the workspace (`lib/member-email.ts`); the same rule for `members[].userEmail` in `GET /api/workspaces/:id/settings` and `userEmail` in the activity log |
| POST | `/api/projects/:id/members` | Add member by email |
| DELETE | `/api/projects/:id/members/:memberId` | Remove member |

**The project's format.** A project has a frame rate and a frame size; the render, every export and the apps' timecode use them. The rate is an exact rational, never a decimal: `fpsNum`/`fpsDen` is `24/1`, `25/1`, `24000/1001` (23.976), `30000/1001` (29.97), `30/1`, `50/1` or `60/1`. The size is `1280×720`, `1920×1080`, `2560×1440`, `3840×2160` or `1080×1920`. A project that has never set one is 24 fps, 1920×1080. `PATCH /api/projects/:id` takes `fpsNum` and `fpsDen` together and `frameWidth` and `frameHeight` together; anything else than the values above is 400. The project's other members get `project:updated`.

**The order of shots.** Everything that puts a scene's shots in order uses one rule (`server/src/lib/shot-order.ts`): `sortOrder`, then the name (composed, by Unicode code point), then the id. `GET /api/scenes/:id` returns its shots in that order.

### Invite links

An owner or administrator of a workspace makes a link that lets one person join it, with a
new account or one they have ( `server/src/lib/invites.ts`,
`server/src/services/invites.ts`, `server/src/routes/invites.ts` and `invite-links.ts`). The
Flimmer app turns the token into `flimmer://invite?server=<the server's address>&token=<token>`.

| Method | Path | Description |
|---|---|---|
| POST | `/api/workspaces/:id/invites` | `{"role": "editor"\|"viewer", "email"?: "…", "expiresInHours"?: 1–168}` → `201 {"data": invite, "token": "…"}`. Owner or admin only (anyone else 403 `admin_required`); `admin` or `owner` as the role is `400 invite_role_not_allowed`. `email` locks the link to that address (stored and compared in lower case) |
| GET | `/api/workspaces/:id/invites` | `{"data": [invite]}`, newest first, at most 200, every state: never the token or its hash |
| DELETE | `/api/workspaces/:id/invites/:inviteId` | Revoke: `{"data": invite}` with `state: "revoked"`. `404 invite_not_found` for one that is not there or was revoked already, `409 invite_used` for one that was used |
| POST | `/api/invites/preview` | `{"token"}`, no session: `{"data": {"workspace": {"id", "name"}, "role", "invitedBy": {"name"}, "expiresAt", "email"}}` (`email` null when it is not locked). Nothing is used |
| POST | `/api/invites/accept` | `{"token"}`, signed in: the account joins the workspace with the invite's role, `{"data": {"workspace", "role", "memberId"}}`. `403 invite_email_mismatch` when the link is locked to another address, `409 already_member` when the account is a member (the link stays unused) |
| POST | `/api/auth/register` | `{"email", "password", "name", "inviteToken"}`: a new account, also when `REGISTRATION=closed` |

An `invite` is `{"id", "role", "email", "state": "open"|"used"|"expired"|"revoked", "createdAt",
"expiresAt", "createdBy": {"id", "name"}, "usedAt", "usedBy", "revokedAt", "revokedBy"}`.

- **The token** is 32 bytes (256 bits) from the operating system's CSPRNG, written as base64url
  (43 characters). Only its SHA-256 is stored (`workspace_invites.token_hash`). It is in the
  answer that made the invite once, and in no other answer, no log line and no audit row; it is
  only ever sent in a body, never in a path or a query string. The server's log filter takes a
  `flimmer://` address down to its host and a `token=` in a query string out
  (`lib/provider-log.ts`), and the local helper's request log never writes a query string.
- **The role** is `editor` or `viewer`, never `admin` or `owner` (also a CHECK on the table).
  Whoever makes it must be the workspace's owner or an administrator and have at least that
  role, and must still be one when the link is used: otherwise the link answers `404
  invite_not_found`.
- **Expiry**: 7 days, or the shorter `expiresInHours`. Then `410 invite_expired`.
- **One use**, in the same transaction as the membership (and at registration the account):
  `UPDATE workspace_invites SET used_at = … WHERE token_hash = … AND used_at IS NULL AND
  revoked_at IS NULL AND expires_at > … RETURNING`. Of two uses at once one gets the row; the
  other is `409 invite_used`, and nothing of it is kept (its account is rolled back too).
- **Unknown and revoked are one answer**: `404 invite_not_found`, word for word the same. A
  registration with a made-up `inviteToken` says that before it says whether the address has an
  account (`409 email_taken`), so a token cannot be used to find out which addresses are registered.
- **An address in `SERVER_ADMIN_EMAILS`** is never registered, with an invite link or without
  (`403 email_reserved`); the link stays unused.
- **Attempts are limited like registration** (`lib/attempt-limit.ts`, in memory): `preview` and
  `accept` 20 an hour from one sender, counted together (whichever uses it up, the other is
  refused too, with the same answer), `accept` also 10 an hour for one account; a registration with
  `inviteToken` counts under register's own limits. Over a limit `429 too_many_attempts` with
  `Retry-After`.
- **The audit log** is the workspace's activity log (`activity_log`): `invite.created` (by the
  maker), `invite.used` (by the account that used it; `metadata.createdById`, `via`
  `register` or `accept`) and `invite.revoked` (by whoever revoked it), each with its time, the
  invite's id as `targetId` and the role. Never the token, its hash or the locked address.
- **Local mode** (Work on This Mac) has no invite links: every route answers `403 local_mode`.
- `GET /api/auth/me` says `server.invites: true` on a server that has them.

### Stories, Scenes, Shots, Takes

| Method | Path | Description |
|---|---|---|
| POST | `/api/projects/:id/stories` | Create story arc |
| POST | `/api/stories/:id/scenes` | Create scene |
| GET | `/api/scenes/:id` | Get scene with shots |
| DELETE | `/api/scenes/:id` | Delete scene |
| POST | `/api/scenes/:id/shots` | Create shot |
| PATCH | `/api/shots/:id` | Update shot (name, status, type, etc.) |
| GET | `/api/shots/:id/takes` | List takes for shot |
| POST | `/api/shots/:id/takes` | Create take (assign asset to shot) |
| PATCH | `/api/takes/:id/select` | Select a take as active |

### Canvas

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/canvas` | Get canvas nodes |
| PUT | `/api/projects/:id/canvas` | Save canvas nodes |
| GET | `/api/scenes/:id/canvas` | Get scene-specific canvas |

### Assets

| Method | Path | Description |
|---|---|---|
| GET | `/api/workspaces/:id/assets` | List workspace assets |
| GET | `/api/workspaces/:id/assets/search` | Search assets (q, type, tags) |
| GET | `/api/assets/lookup` | Lookup asset by URL |
| GET | `/api/assets/:id` | Get single asset |
| POST | `/api/assets/upload` | Upload files (multipart field `files`, max 20; `workspaceId`, `projectId`, `autoAnalyze` as fields or in the query). Each file in the answer: `url`, `filename`, `mimeType`, `size`, and `hdr` (`hlg` or `pq`) for an HDR film |
| GET | `/api/assets/:id/file` | Redirect to the asset's file (`/uploads/…`). In server mode the same credentials as `/uploads` (Bearer, or the media cookie) and an asset the caller reaches; no session 401, another's or none the same 404 `not_found` (`what: "asset"`). Kept because the app's local mode and tests name it |

#### Automatic image analysis

With `AUTO_ANALYZE_UPLOADS=true` the server sends each **new image** to a vision model in the
background (one call per image) and stores a description and keywords on the asset. Off by
default; it is the operator's explicit choice.

**Whose key** (services/workspace-keys.ts rule 4): the server's own `OPENROUTER_API_KEY`. A
workspace's own OpenRouter key is used only when its owner or an administrator set
`autoAnalyzeOwnKey: true` with `PATCH /workspaces/:id/settings` ("Använd vår nyckel för
automatisk bildanalys", off by default; stored as the row `auto_analyze_workspace_pays` in
`workspace_settings`, no row when off; anyone else gets `403 admin_required`) and the workspace
has a key stored. With neither key, nothing is analysed, no provider is asked and nothing is
charged. `GET /workspaces/:id/settings` gives every member
`"autoAnalysis": {"on": true, "ownKey": false, "key": "server"}`, `key` being `workspace`,
`server` or `none`. Analysis a user asks for (`?analyze=1`) runs on the workspace's key, else the
server's, as every other call.

`POST /api/assets/upload` takes `autoAnalyze`, as a multipart text field or a query parameter:

| `autoAnalyze` | What happens |
|---|---|
| `0` or `false` (any case, spaces around it ignored) | No image of this upload is analysed automatically, whatever the server's setting. |
| absent, empty, `1`, `true`, `yes`, anything else | The server's setting decides, as before. |
| repeated, or sent both as a field and in the query | One `0` or `false` among the values is enough to turn it off. |

The parameter can only turn the analysis **off** for that upload. It cannot turn it on: with
`AUTO_ANALYZE_UPLOADS` unset, nothing is analysed whatever is sent. A client sends
`autoAnalyze=0` for what is a new version of something that already exists (a save from an
editing app, an edit fetched in later) and for uploads nobody agreed to pay for (an agent
without `allowPaid`). Flimmer does.

Every place an analysis can start:

| Where | When | Who triggers it |
|---|---|---|
| `POST /api/assets/upload` | Setting on, the file is an image, and the upload did not send `autoAnalyze=0` | Whoever uploads (an editor of the workspace) |
| `POST /api/ai/generate` (each generated image, when its job finishes) | Setting on | Whoever started the generation, which is itself a paid action |
| `GET /api/assets/lookup?url=…&analyze=1` | Always (the setting does not matter), if the asset has no description yet; needs edit rights | A user who chose "Analysera" |

Nothing else starts one: video and audio uploads, versions recorded with
`POST /api/assets/:id/versions`, 3D models, upscales, exports, lip sync, ComfyUI and workflow
results are never analysed automatically.

### Asset Versions

| Method | Path | Description |
|---|---|---|
| GET | `/api/assets/:id/versions` | List versions |
| POST | `/api/assets/:id/versions` | Create version |
| POST | `/api/assets/:id/versions/:vid/promote` | Promote version |
| POST | `/api/assets/:id/versions/:vid/archive` | Archive version |
| DELETE | `/api/assets/:id/versions/:vid` | Delete version |
| GET | `/api/assets/:id/versions/compare` | Compare two versions |

### Asset Tags & Search

| Method | Path | Description |
|---|---|---|
| GET | `/api/workspaces/:id/search` | Full-text search across entities |
| POST | `/api/assets/:id/tags` | Add tag |
| DELETE | `/api/assets/:id/tags/:tag` | Remove tag |
| GET | `/api/workspaces/:id/tags` | List all tags |
| POST | `/api/assets/bulk-tag` | Tag multiple assets |

### Library (Characters, Locations, Props)

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/characters` | List characters |
| POST | `/api/projects/:id/characters` | Create character |
| PATCH | `/api/characters/:id` | Update character |
| DELETE | `/api/characters/:id` | Delete character |
| GET | `/api/projects/:id/locations` | List locations |
| POST | `/api/projects/:id/locations` | Create location |
| PATCH | `/api/locations/:id` | Update location |
| DELETE | `/api/locations/:id` | Delete location |
| GET | `/api/projects/:id/props` | List props |
| POST | `/api/projects/:id/props` | Create prop |
| PATCH | `/api/props/:id` | Update prop |
| DELETE | `/api/props/:id` | Delete prop |

**Name in the Screenplay** (`scriptName`, 2026-12-01; `server/src/lib/script-name.ts`,
migration 0013). Every character, location and prop has `scriptName`: the name the screenplay
uses for it, a character's cue (`"COBRA"` for `Otávio "O Cobra" Valente`) or a location's place in
the scene heading (`"SUPPER CLUB – ROOFTOP"`). Optional and set by the user only: the server never
makes one up from the name (no nickname guessing), and an entry without one is `null`, every
entry from before the field included.

- **GET** (`/api/projects/:id/characters`, `/locations`, `/props`) and the answers of POST and
  PATCH return `scriptName`: a string, or `null` when there is none.
- **POST** `/api/projects/:id/{characters,locations,props}` and **PATCH** `/api/{characters,locations,props}/:id`
  take `scriptName`: a string, trimmed, at most 200 characters, one line (no line break, tab or
  other control character), or `null`. An empty string (also one of spaces only) or `null` clears
  it. Left out of a PATCH, it is not touched. Anything else is 400 `validation_failed`, and
  nothing is changed. Kept as typed (not upper-cased).
- **Not unique:** two entries may have the same `scriptName` (twins with one cue, one set seen
  from two sides). A client that matches a cue against it may find more than one entry.
- `GET /api/auth/me` says `server.libraryScriptName: true`; an older server refuses the field
  (400 `unknown_field`), so a client that does not see the flag sends no `scriptName`.
- The project package carries it (`docs/PROJECT-PACKAGE.md`, `library`).

### Entity States (Visual Variants)

| Method | Path | Description |
|---|---|---|
| GET | `/api/characters/:id/states` | Get character states |
| POST | `/api/characters/:id/states` | Create character state |
| GET | `/api/locations/:id/states` | Get location states |
| POST | `/api/locations/:id/states` | Create location state |
| GET | `/api/props/:id/states` | Get prop states |
| POST | `/api/props/:id/states` | Create prop state |
| PATCH | `/api/entity-states/:id` | Update state |
| DELETE | `/api/entity-states/:id` | Delete state |

### Scene-Entity Linking & Continuity

| Method | Path | Description |
|---|---|---|
| GET | `/api/scenes/:id/characters` | Characters in scene |
| POST | `/api/scenes/:id/characters` | Link character to scene |
| PATCH | `/api/scene-characters/:id` | Update link (costume, notes) |
| DELETE | `/api/scene-characters/:id` | Unlink character |
| GET | `/api/scenes/:id/locations` | Locations in scene |
| POST | `/api/scenes/:id/locations` | Link location |
| PATCH | `/api/scene-locations/:id` | Update link |
| DELETE | `/api/scene-locations/:id` | Unlink location |
| GET | `/api/scenes/:id/props` | Props in scene |
| POST | `/api/scenes/:id/props` | Link prop |
| PATCH | `/api/scene-props/:id` | Update link |
| DELETE | `/api/scene-props/:id` | Unlink prop |
| GET | `/api/projects/:id/continuity` | List continuity issues |
| POST | `/api/projects/:id/continuity/check` | AI continuity check |
| PATCH | `/api/continuity-issues/:id` | Update issue status |
| GET | `/api/characters/:id/appearances` | Character scene appearances |
| GET | `/api/projects/:id/scene-entity-counts` | Entity counts per scene |

### AI Generation

| Method | Path | Description |
|---|---|---|
| GET | `/api/ai/models` | The image and video models of the providers the workspace has a key for, from the register (`server/src/lib/model-registry.json`). Each has `price`: `{"amount", "currency": "USD", "per", "source", "asOf"}` or `null` when unknown. `per`: `image`, `megapixel`, `second`, `minute`, `clip`, `request` or `1000 characters`. `source`: the provider's price page (a price of the register, read 2026-11-19), `fal-api`, `openrouter-api` or `environment`. A price of the register also has `rule` (the provider's own words for how it bills), `quote` (the price word for word, byte for byte from the page's raw HTML, its markup included: `<strong>`, and React's `<!-- -->` between the words of what fal renders) and how it is reckoned for a call: `roundUp` (the page says every started megapixel counts), `includedSeconds` + `extraPerSecond` (a clip's first seconds, then per second: Kling), `upToSeconds` + `thenPerSecond` (up to that length the amount, longer per second of the whole: LatentSync), `byAudio` `{off, on}` (Veo 3) or `byResolution` (Wan 2.5, Hedra) with `resolutionFromSize: true` where the resolution follows the size asked for (Wan 2.5) and `call` (`{audio}` or `{resolution}`: what Flimmer's request sends when it names nothing; `amount` is the price at that), and `bound: "atMost"` on every price per megapixel: fal does not define a megapixel, so Flimmer counts 10^6 pixels and every started one (SD 3.5 too), and what that works out to is the most a call can cost, the real price may be lower (2026-11-19); where the page says nothing of rounding (no `roundUp`: SD 3.5) the reckoning also says the amount without rounding (`unrounded`), while sums use the bound; `referencePictures` (the price is only for the call with, `true`, or without, `false`, reference pictures; the other goes to an endpoint whose price was not read and is unknown). A price that holds for one route of the provider only says which (`endpoint`: ElevenLabs' `text-to-speech`). An unknown price of the register has `priceUnknown` `{why, source: {url, date, quote}}` (priced by tokens, compute time or an estimate, or sent through a route the page has no price for: Eleven v4 goes through Text to Dialogue, which has no listed price). The older fields `costPerImage` / `costPerSecond` / `costPerGeneration` with `priceSource`, `priceAsOf`, `priceFetchedAt` say the same price only where one number is the whole price (absent when unknown, and for a price by audio, resolution, megapixel, reference pictures or a clip's length). A video model that takes only some lengths has `durations`; one with a shortest length `minDuration`; one whose length cannot be chosen `fixedDuration: true`; one that needs a start picture `imageRequired: true`; one whose sound can be turned off with `generateAudio` `audioChoice: true`. An image model has `referenceImages` (how many reference pictures it takes, 0 for none). Besides: `voiceModels`, `portraitModels` and `lipsyncModels`, the register's ElevenLabs voice models (local mode only: empty on a server), Hedra talking-portrait models and fal lip-sync models (`id`, `name`, `provider`, `tried`, `price`, and `priceNote` where the register has one), whatever keys the workspace has |
| POST | `/api/ai/estimate` | Estimate generation cost: `{cost}` (null: unknown), with `bound: "atMost"` when `cost` is the most it can be (a price per megapixel) |
| POST | `/api/ai/generate` | Generate image(s). The answer's `estimatedCost` (null: unknown) has `estimatedCostBound: "atMost"` beside it for a price per megapixel |
| POST | `/api/ai/generate-video` | Generate video. Optional `generateAudio` (boolean): sound on or off for a model with the choice (`audioChoice: true` in `/api/ai/models`: Veo 3, sent as `generate_audio`; absent: on, fal's default; another model is sent nothing for it), and its price follows it ($0.20 or $0.40 a second); Wan 2.5 is asked for at the `resolution` of fal's schema that the request's `width` × `height` is (the smallest of `480p`, `720p`, `1080p` at least its shorter side: 1280 × 720 is 720p, 1024 × 1024 1080p; before 2026-11-19 always fal's default 1080p), and its price is reckoned at that. An image-to-video model without `sourceImageUrl` is refused (`400 reference_required`), a start picture for a model without a picture input too (`400 reference_not_supported`); `/api/ai/generate` refuses reference pictures for an image model that takes none the same way |
| POST | `/api/ai/generate-talking-portrait` | A talking portrait (Hedra): `imageUrl` (the shot's still, one of this server's uploads), `audioTrackId` with `shotStartTime`, `shotDuration`, `audioTimelineOffset`, `audioTrimStart` (the sound under the shot, cut here), `model` (one of `portraitModels`, else `400 unknown_model`), optional `prompt`, `workspaceId`, `projectId`, `shotId`. The picture and the sound are uploaded to Hedra as bytes; the film becomes the shot's selected take. Needs ffmpeg and a Hedra key |
| POST | `/api/ai/generate-lipsync` | Lip sync a shot's video to sound. `model` must be one of `lipsyncModels` (`400 unknown_lipsync_model`). The video and the sound are uploaded to fal's storage and deleted when the job is over; see [STANDALONE.md](STANDALONE.md), "fal: what is sent, kept and removed" |
| POST | `/api/ai/upscale` | Upscale image |
| GET | `/api/ai/upscale/:id/status` | Check upscale status |
| DELETE | `/api/jobs/:jobId` | Cancels the caller's own running job: a picture, a film, a lip sync or a talking portrait (the `generationId`), an upscale or a 3D world (the `jobId`). The server asks the provider to stop where it has a way (fal's queue: films, upscales, lip sync, by `PUT` on the request's `cancel_url`) and otherwise stops waiting (fal's `fal.run` pictures, OpenAI, OpenRouter, Google, Hedra, a custom model). Nothing that arrives after the cancel becomes an asset or a file. `200 {data: {id, kind, status: "canceled", providerSent, providerCancel, mayHaveBeenCharged}}`: `providerCancel` is `removed` (fal took it out of its queue before it ran: not charged), `requested` (asked to stop while running), `too_late`, `not_found`, `failed` or `none` (no cancel at the provider, or nothing had been sent); `mayHaveBeenCharged` is true unless nothing was sent or fal removed it. The row says `canceled` with the same in `metadata.canceled` and `cost` null; clients are told with `generation:canceled` (`generationId`, `generationType`, `mayHaveBeenCharged`, `providerCancel`), `upscale:canceled` or `world3d:canceled` (`jobId`, …). `409 job_finished` (`status`) when it has finished or is storing its result; `404` for anyone but the job's own starter. `GET /api/auth/me` says `server.jobCancel: true` |
| GET | `/api/workspaces/:id/generations` | Generation history |
| GET | `/api/generations/:id` | Get single generation |
| GET | `/api/generations/:id/provenance` | Generation provenance chain |
| GET | `/api/workspaces/:id/generations/export/json` | Export as JSON |
| GET | `/api/workspaces/:id/generations/export/csv` | Export as CSV |

### Scripts & Screenplay

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/scripts` | List scripts |
| POST | `/api/projects/:id/scripts` | Create script; with `content`, the document is made from it (as Fountain) |
| PATCH | `/api/scripts/:id` | Update a script: `name`, `storyId`, or `screenplayJson` (the document; it replaces an open editor's document too). `content` alone for a script that has a document: 409 `content_follows_document`, nothing changed; for one without a document it is the text the document is made from |
| DELETE | `/api/scripts/:id` | Delete script |
| POST | `/api/scripts/:id/import/preview` | Read a script file (upload) as the import would: `content`, `format`, `screenplayJson`; writes nothing |
| POST | `/api/scripts/:id/import` | Import a script file (upload): the text before is saved as the version "Före import av <file> <time>" (`previous`), then `content`, `screenplayJson` and the open document get the file's text |
| POST | `/api/scripts/:id/breakdown` | AI script breakdown |
| GET | `/api/breakdowns/:id` | Get breakdown result |
| PATCH | `/api/breakdowns/:id` | Update breakdown |
| POST | `/api/breakdowns/:id/apply` | Apply breakdown to project |

**A script's `content` is derived from its document, and never written freely** (
`server/src/yjs/screenplay-text.ts`, `contentOf`). The document is the Yjs state the editor works
on (`yjsBinary`), and `screenplayJson` made from it; `content` is the plain text of its blocks, one
per line, what the breakdown, the AI writer, the Copilot, search and the exports read. Every path
that stores a document sets `content` from it: the collaboration server's store (an emptied
screenplay gets `content` ''), POST with a text, PATCH with `screenplayJson`, the import, the AI
writer's `create_screenplay`, `assemble_screenplay` and `update_screenplay`, a branch merge, and a
package import (from the Yjs state, else the JSON). A screenplay with only a text (from before)
gets its document from the text the first time it is opened. A package export stores an open
editor's document first. `npm run scripts:repair-content` finds (and with `--apply` sets) a
`content` that is not its document's text.

### The native screenplay channel and the app's script journal

`/native/screenplay/<scriptId>` (the app's JSON bridge into the collaborative document,
`server/src/yjs/native-screenplay.ts`) says what the app needs to keep text that has not been
stored on its Mac, and to retire it only when it is stored. An older app ignores the new fields
and frames; an older server sends none of them (the app then counts an `ack` as stored).

| Frame | Direction | What it says |
|---|---|---|
| `{"type":"ack","seq":N,"stored":true\|false}` | server → app | The batch was applied. The bridge's store runs before the ack: `stored: true` when it wrote the row, `false` when the store failed (logged; the batch is in the server's memory only, and the next `stored: true` covers it, since a store writes the whole document). Before, a failed store was swallowed and the ack said nothing |
| `{"type":"gone"}` | server → app | Instead of the ack: the batch's store wrote no row, the screenplay was deleted. The connection closes with `4404` "The screenplay no longer exists"; nothing is applied after it |
| `{"type":"deleted","by":{"userId","name"}}` | server → app | `DELETE /api/scripts/:id` deleted the screenplay while the connection was open (who did it); closed with `4404` |
| `snapshot.fp` | server → app | SHA-256 (hex) of the snapshot's `blocks` as JSON (`JSON.stringify`, as sent) |
| `snapshot.replaced` | server → app | `"restore"` or `"script-chat"` when the change since this connection's last snapshot replaced the whole document: a version or project snapshot restored, a branch merged (`restore`); the script chat's `update_screenplay`, `PATCH /api/scripts/:id` with `screenplayJson`, an import (`script-chat`). Absent otherwise, and said once |
| `{"type":"ops","seq":N,"ifBlocks":"<fp>","ops":[…]}` | app → server | Optional. Applied only when the document is still exactly the snapshot with that `fp`; else `{"type":"conflict","seq":N,"error","reason":"ifBlocks"}` and a new snapshot. The app's journal replay sends it, so a replay sent twice is refused instead of doubling a paragraph (`insert` has no `old` to check) |

### Script Versions & Branches

| Method | Path | Description |
|---|---|---|
| GET | `/api/scripts/:id/versions` | List versions |
| POST | `/api/scripts/:id/versions` | Create version snapshot |
| POST | `/api/scripts/:id/versions/:vid/restore` | Restore version |
| POST | `/api/scripts/:id/revisions` | Create colored revision |
| GET | `/api/scripts/:id/versions/:a/diff/:b` | Diff two versions |
| GET | `/api/scripts/:id/branches` | List branches |
| POST | `/api/scripts/:id/branches` | Create branch |
| GET | `/api/scripts/:id/branches/:bid` | Get branch |
| PATCH | `/api/scripts/:id/branches/:bid` | Update branch |
| POST | `/api/scripts/:id/branches/:bid/merge` | Merge branch |
| DELETE | `/api/scripts/:id/branches/:bid` | Delete branch |
| GET | `/api/scripts/:id/stash` | List stash items |
| POST | `/api/scripts/:id/stash` | Create stash item |
| DELETE | `/api/scripts/:id/stash/:itemId` | Delete stash item |
| GET | `/api/scripts/:id/comments` | List script comments |
| POST | `/api/scripts/:id/comments` | Create comment |
| DELETE | `/api/scripts/:id/comments/:cid` | Delete comment |

### AI Screenplay Analysis

| Method | Path | Description |
|---|---|---|
| POST | `/api/projects/:id/screenplay/analyze` | AI script analysis |
| POST | `/api/projects/:id/screenplay/analyze-arcs` | Character arc analysis |
| POST | `/api/projects/:id/screenplay/analyze-relationships` | Relationship analysis |
| POST | `/api/projects/:id/screenplay/analyze-dialogue-voice` | Dialogue voice analysis |
| POST | `/api/projects/:id/screenplay/analyze-themes` | Theme analysis |
| POST | `/api/projects/:id/screenplay/what-if` | What-if scenario |
| POST | `/api/projects/:id/screenplay/compare-genre` | Genre comparison |
| POST | `/api/projects/:id/screenplay/rewrite` | AI rewrite |
| POST | `/api/projects/:id/screenplay/sync-scenes` | Sync scenes from screenplay |
| GET | `/api/projects/:id/screenplay/autocomplete` | AI autocomplete |

**Paid runs are kept by the app's id**. The eleven paid routes (`analyze`,
`analyze-clock`, `analyze-space-lens`, `analyze-arcs`, `analyze-relationships`,
`analyze-dialogue-voice`, `what-if`, `compare-genre`, `analyze-themes`, `rewrite`, `rewrite-chat`)
take an optional `clientRunId`, a UUID the app makes per run. With it, the run is a row of
`screenplay_tool_runs`, `running` before the model is called; the route's answer is written to
it (`done` with the answer, `failed` with the error answer) BEFORE it is sent, so a client that
went away (Flimmer quit, the window closed) finds the paid result afterwards. The same
`clientRunId` again runs nothing: the saved answer is sent as it was (status and body), or 409
`run_in_progress` while the first is on its way; a run a stopped server left `running` is
`failed` with `run_interrupted`. A `clientRunId` of another project is 404 (never shown, never
run), one of another tool 400, one that is not a UUID 400. A non-member who sends one gets 404,
not 403. Without `clientRunId` a route works as before (no row). `GET /api/auth/me` says
`server.toolRunIds: true`; an older server refuses the field (400 `unknown_field`).

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/screenplay/tool-runs?ids=<clientRunId>,…` | 1–100 run ids (else 400): `{data: {runs: [{clientRunId, kind, status: running\|done\|failed, startedBy, createdAt, finishedAt, result, error, errorStatus}], unknown: [ids not found]}}`. `result` is the route's JSON answer as it would have been sent (`{data, …}`), `error` its error answer. 404 when none is a run of this project. Any member of the project reads them; a non-member gets 404. A finished run goes once the user who started it has fetched it, and every run after 30 days. The rows go with the project (`ON DELETE CASCADE`) |

### AI Script Writer & Copilot

| Method | Path | Description |
|---|---|---|
| POST | `/api/projects/:id/script/generate` | Generate full script |
| POST | `/api/projects/:id/script/dialogue` | Generate dialogue |
| POST | `/api/projects/:id/script/enhance` | Enhance existing script |
| POST | `/api/projects/:id/copilot/chat` | AI copilot conversation. Its listening tool sends nothing without the workspace's consent; the reply then carries one `audio_consent_required` action (where the sound would go, who pays, `canAllow`). With consent, every listening call stops the turn and the reply carries an `audio_analysis_request` action per call (`id`, `args`, `trackId`, `clipName`, `startTime`, `endTime`, `seconds`, `service`, `model`, `modelProvider`, `paidBy`, `price`: null, unknown in advance; or `ready: false` for a call that cannot run). The app asks the user and continues with `toolResults: [{id, tool: "analyze_audio", args, result: {"decision": "run" \| "declined"}}]`: only `run` sends the segment; `declined` tells the model the user declined and sends nothing. `GET /api/auth/me` says `server.audioAnalysisAsks: true` on a server that asks like this. A client that does not see it sends `disableAudioAnalysis: true`: the listening tool is not offered in that turn, a call the model makes anyway reads and sends nothing (`status: not_offered`), and `toolResults` for `analyze_audio` in such a request are 400 |
| POST | `/api/projects/:id/copilot/chat` with `clientTurnId` | `clientTurnId`, a UUID the app makes per turn, goes with a `message` (not with `toolResults` alone: 400). The question is kept with it BEFORE the model is called, and the reply after it, both with the id. The answer has `turnIds: {user, assistant}` (the server's ids of the question and the reply; `user` null for a `toolResults` continuation) and `clientTurnId`. The same id again runs nothing: with the reply kept, the answer is the kept turn as it was (`replayed: true`); while this server is still waiting for the model, 409 `turn_in_progress`; the same id with another `message` is 400. A turn whose model call failed is released (its question goes), so the same id runs again; so is a question a stopped server left without its reply. Without `clientTurnId` the chat is as before (no idempotency). `GET /api/auth/me` says `server.copilotClientTurnId: true` on a server that takes it; an older server refuses the field (400 `unknown_field`), so a client sends it only when it saw that |
| GET | `/api/projects/:id/copilot/history` | The caller's conversation in the project. Without query: the oldest 100 turns, oldest first, `{data: [{id, role, content, actions, executedActions, timestamp}]}` (as before, which an older app reads). With `order=newest` or `before=<turn id>`: the newest first, `limit` turns (default 100, at most 500; 400 outside) older than `before` when given (the oldest turn already shown; 400 when it is not a turn of this conversation), each with `clientTurnId` (null for a turn without one), and `nextCursor`: the id to send as `before` for the next older page, null when there is none |
| DELETE | `/api/projects/:id/copilot/history` | Clears the caller's conversation in the project |

### Mood Boards & Style References

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/mood-boards` | List mood boards |
| POST | `/api/projects/:id/mood-boards` | Create mood board |
| PATCH | `/api/mood-boards/:id` | Update mood board |
| DELETE | `/api/mood-boards/:id` | Delete mood board |
| POST | `/api/mood-boards/:id/analyze` | AI visual analysis |
| POST | `/api/mood-boards/:id/create-style-ref` | Generate style reference |
| GET | `/api/projects/:id/style-references` | List style references |
| PATCH | `/api/style-references/:id` | Update style reference |
| DELETE | `/api/style-references/:id` | Delete style reference |

### Comments

| Method | Path | Description |
|---|---|---|
| POST | `/api/comments` | Create comment (targetType, targetId) |
| GET | `/api/comments` | List comments for target |
| PATCH | `/api/comments/:id` | Edit comment |
| DELETE | `/api/comments/:id` | Delete comment |
| POST | `/api/comments/:id/resolve` | Resolve/unresolve |

### Production: Crew

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/crew` | List crew members |
| POST | `/api/projects/:id/crew` | Add crew member |
| PATCH | `/api/crew/:id` | Update crew member |
| DELETE | `/api/crew/:id` | Remove crew member |
| GET | `/api/projects/:id/crew/by-department` | Crew grouped by department |

### Production: Schedule

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/shoot-days` | List shoot days |
| POST | `/api/projects/:id/shoot-days` | Create shoot day |
| PATCH | `/api/shoot-days/:id` | Update shoot day |
| DELETE | `/api/shoot-days/:id` | Delete shoot day |
| POST | `/api/shoot-days/:id/scenes` | Add scene to shoot day |
| DELETE | `/api/shoot-days/:id/scenes/:sceneId` | Remove scene |
| POST | `/api/shoot-days/:id/auto-schedule` | AI auto-schedule |
| GET | `/api/projects/:id/dood` | Day Out of Days report |

### Production: Call Sheets

| Method | Path | Description |
|---|---|---|
| GET | `/api/shoot-days/:id/call-sheet` | Get call sheet |
| POST | `/api/shoot-days/:id/call-sheet` | Create/generate call sheet |
| PATCH | `/api/call-sheets/:id` | Update call sheet |
| POST | `/api/call-sheets/:id/publish` | Publish call sheet |
| GET | `/api/call-sheets/:id/entries` | List entries |
| POST | `/api/call-sheets/:id/entries` | Add entry |
| PATCH | `/api/call-sheet-entries/:id` | Update entry |

### Production: Change Tracking

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/changes` | List change events |
| POST | `/api/projects/:id/changes/propagate` | Propagate changes |
| POST | `/api/changes/:id/apply` | Apply change |
| POST | `/api/changes/:id/dismiss` | Dismiss change |

### Production: Location Scouts

| Method | Path | Description |
|---|---|---|
| GET | `/api/locations/:id/scouts` | List scout reports |
| POST | `/api/locations/:id/scouts` | Create scout report |
| PATCH | `/api/scout-reports/:id` | Update report |
| DELETE | `/api/scout-reports/:id` | Delete report |
| POST | `/api/scout-reports/:id/approve` | Approve location |
| POST | `/api/scout-reports/:id/reject` | Reject location |

### Radio Plays & Animatics

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/radio-plays` | List radio plays |
| POST | `/api/projects/:id/radio-play` | Create radio play |
| GET | `/api/radio-plays/:id` | Get radio play |
| PATCH | `/api/radio-plays/:id` | Update radio play |
| DELETE | `/api/radio-plays/:id` | Delete radio play |
| POST | `/api/radio-plays/:id/generate` | Generate audio (paid: ElevenLabs, local mode only). Optional `model`: one of `voiceModels` (`400 unknown_model`); the default is the first. Only the lines whose sound is missing or no longer current are made (see below); `force: true` makes them all. 409 `generation_in_progress` while the play is being generated |
| POST | `/api/radio-plays/:id/cancel` | Avbryt: the play goes back to `draft` and its run stops before the next line. A line already on its way is paid for: it is finished and saved, and the answer (the play) comes when it is (at most 30 s). The lines already made stay. 409 `not_generating` when the play is not being generated; a non-member gets 404, as for PATCH. No body |
| GET | `/api/projects/:id/animatics` | List animatics |
| POST | `/api/projects/:id/animatic` | Create animatic |
| GET | `/api/animatics/:id` | Get animatic |
| PATCH | `/api/animatics/:id` | Update animatic |
| DELETE | `/api/animatics/:id` | Delete animatic |
| POST | `/api/animatics/:id/generate` | Generate video |

**A radio play that is being generated** (`server/src/lib/radio-play-runs.ts`). `GET /api/auth/me` says `server.radioPlayResume: true` on a server that has all of this; a client that does not see it offers no Avbryt.

- **Each line is saved as soon as its sound is stored:** `segments[i]` gets `audioUrl`, `duration`, `voiceId`, `voiceModel` and, since this block, `audioLine` (the text the sound was made from) and `voiceSettings` (`{stability, similarity}`). Status and `updatedAt` show how far it has come: a client reads `GET /api/radio-plays/:id` while the status is `generating` and counts the lines with `audioUrl`. A process that ends in the middle (a quit of the helper, a crash, a restart) loses only the line that was on its way.
- **Which lines are made again:** a line with `audioLine` is kept while its text, its voice (the character's assignment, else the first one), the voice model and the settings are the ones it was made with; one that has changed is made again, and its old sound stays on it until the new one is stored. A line from before (no `audioLine`) is kept unless it was made with another voice, as before.
- **One run at a time:** the plays a process is generating are in its memory; a second `generate` is 409 `generation_in_progress` (with `radioPlayId`). A play in `generating` that no process runs any more is left over: the next `generate` takes it over and makes the lines still missing, and a read (`GET /api/radio-plays/:id`, the list) shows it as the `draft` it is.
- **At start** every left-over play goes back to `draft`, with the lines already made, and the log says how many. With the embedded database (Work on This Mac) that is every play in `generating`: one process alone opens it (the helper's folder lock). With PostgreSQL, which several server processes can share, only a play nobody has touched for ten minutes is left over; the claim of a play for a run is one conditional update, and Avbryt reaches a run of another process through the play's status, which the run reads before each line.

### Voice-over (ElevenLabs)

**Only in local mode** (the Flimmer app on its own on one Mac, `FLIMMER_MODE=local`, with the user's own key from the app's Keychain). ElevenLabs' terms make a key personal, so a server never shares one between its users: in server mode the voice list, voice-over, radio plays, `eleven_v4` and cloned voices answer 403 `provider_not_offered` with `provider: "elevenlabs"`, and nothing is sent to ElevenLabs. Neither a workspace's stored ElevenLabs key nor `ELEVENLABS_API_KEY` is used; the key tab (`GET /api/workspaces/:id/settings` `apiKeys`) has no ElevenLabs, a key cannot be set or removed for it (403 `provider_not_offered`), and `voiceModels` in `/api/ai/models` is empty. A key a workspace stored before 2026-11-17 is left in the database as it is, unused.

| Method | Path | Description |
|---|---|---|
| GET | `/api/voiceover/voices` | List available voices |
| POST | `/api/projects/:id/voiceover/generate` | Generate voice-over. Optional `model`: one of `voiceModels` (`eleven_multilingual_v2`, `eleven_v4`; `400 unknown_model`); Eleven v4 goes to ElevenLabs' Text to Dialogue API in parts of at most 2,000 characters, and its price is unknown (ElevenLabs' API page has no price for Text to Dialogue); Multilingual v2 goes to Text to Speech, $0.08 per 1,000 characters. ElevenLabs' refusal comes back in its own words (`provider_error`) |
| GET | `/api/projects/:id/voiceover` | List voice-overs (each with `voiceCloned`: made with one of the user's own cloned voices, see Cloned voices below) |
| DELETE | `/api/projects/:id/voiceover/:vid` | Delete voice-over |

### Audio

| Method | Path | Description |
|---|---|---|
| POST | `/api/projects/:id/audio/upload` | Upload audio file (multipart, field `file`, at most 100 MB; converted to WAV unless it is one) |
| POST | `/api/projects/:id/audio/upload-wav?name=…` | Upload a WAV file as the body (`Content-Type: audio/wav`), streamed to disk, at most 2 GB. Kept as it is (16, 24 or 32-bit integer PCM, decided by the content: anything else is 415 `unsupported_file_type`). Query: `name` (the clip's file name), `sceneId`, `sourceTrackId` (the clip it is a new take of), `trackId`, `timelineOffset`, `id` (the clip's id, chosen by the client: an app's redo puts a clip it took away back with the id it had; 409 `already_exists` when an audio clip has that id); any other field is 400 `unknown_field`. 413 `file_too_large`, 507 `not_enough_space`. Made for a sibling app's "Send to Flimmer", which the app passes on |
| GET | `/api/projects/:id/audio` | List audio clips (each with `muted`, the clip's own shared mute; `takeGroupId`, left out when the clip is in no take group, and `takeActive`, always there: see Take groups below; `clonedVoice`, left out when the clip was not made with a cloned voice: see Cloned voices below) |
| PATCH | `/api/projects/:id/audio/:aid` | Change a clip: `timelineOffset`, `volume`, `muted`, `linkedShotId`, `clipRelativeOffset`, `fadeIn`, `fadeOut`, `startTime`, `endTime`, `trackId`, `clonedVoice` (set only: see Cloned voices below). `muted: true` silences the clip for everyone and in the render, with its volume, fades and trim kept; exports write it disabled (FCPXML `enabled="0"` and `com.brattoo.flimmer.clipMuted` 1). `muted: false` on a take that is not its group's active take (a group of two or more) is 409 `take_not_active` with `takeGroupId`: make it the active take instead. The group fields are never changed here |
| DELETE | `/api/projects/:id/audio/:aid` | Delete audio. `?keepFile=true` (an app's undo, `server.redoKeepsFiles`): the row goes, the file is kept for a redo out of sight (`uploads/audio/.redo-kept/`, never served) and the answer is `{success: true, kept: true}` |
| POST | `/api/projects/:id/audio/:aid/restore-kept` | A redo: the clip that `?keepFile=true` took away is recorded again with its id and file, placed by the body (`name`, `sceneId`, `sourceTrackId`, `trackId`, `timelineOffset`, as `upload-wav`'s query). 410 `kept_file_gone` when the file is no longer kept, 409 `already_exists` when a clip has the id |
| DELETE | `/api/projects/:id/audio/:aid/kept` | The app's undo step is gone: the kept file is deleted. `{removed}` |
| POST | `/api/projects/:id/audio/:aid/relink-takes` | An undo of an original's delete links its takes to it again: the takes made of it that were not deleted with it lost their link when it went (`source_track_id` ON DELETE SET NULL). Body (closed): `{"takes": [clip ids]}` (1–500), every one a clip of this project (else 404 from the policy). In one transaction: a take without a link gets `:aid` as its source; one that has it already is left; one linked to another clip is left as it is. Answer: `{"data": {"relinked": [ids], "unchanged": [ids], "skipped": [ids]}}`, then `audio:changed`. Refused with nothing changed: 400 `unknown_field`, 400 `invalid_request` (not a list of ids, the clip itself as its take, or a take that is a source of the original, near or far: a circle), 403 `read_only`, 404 `not_found` (`what: "audio_track"`, `clipId`), 423 `track_locked` (`clipId`) for a take to relink in a locked track. `GET /api/auth/me` says `server.relinkTakes: true` |
| POST | `/api/projects/:id/audio/:aid/trim` | Trim audio |

**Transcripts** (one per audio clip; times are seconds in the clip's own FILE, never on the timeline; the app's agent API `audio.setTranscript` passes a sibling's on):

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/audio/:aid/transcript` | The clip's transcript: `id`, `clipId`, `language`, `text`, `words` (`text`, `start`, `end`, `confidence`?, `speaker`?), `speakers`, `source` (`app`, `engine`, `model`, `local`, `provider`), `edited`, `media` (`duration`, `bytes`), times. 404 `not_found` (`what: "transcript"`) when it has none |
| PUT | `/api/projects/:id/audio/:aid/transcript` | Stores it (replaces the one there). Body: `timeBase: "file"` (else 422 `transcript_time_base`), `words`, `media.duration` within 0.05 s of the clip's file (422 `transcript_duration_mismatch` with `expected`), words inside the file and running forward (`transcript_words_out_of_range`, `transcript_words_not_ordered` with `word`), `source.local` and, when the sound left the Mac, `source.provider` (`transcript_source_provider`), at most 50 000 words (413 `transcript_too_large`); optional `language`, `text`, `speakers`, `edited`; a corrected transcript (`edited`) is replaced only with `replaceEdited: true` (409 `transcript_edited_exists`). Answer: `transcript`, `replaced`, `replacedEdited` |
| DELETE | `/api/projects/:id/audio/:aid/transcript` | Removes it |
| GET / PUT / DELETE | `/api/projects/:id/assets/:assetId/transcript` | A film's own sound (the take's asset, `type` video): the same form and checks as a clip's, against the film's length (ffprobe of its own file, else its `metadata.duration`; 422 `invalid_request` when neither is known). The answer has `assetId` instead of a `clipId`. 404 for a picture or another project's asset |
| GET | `/api/projects/:id/transcripts/search?q=` | The project's transcripts that say `q` (2–200 characters; every word, in order, case and diacritics folded, a word matching on its beginning), matched on this server: no text is sent to any service. `data`: per transcript `transcriptId`, `clipId` or `assetId`, `language`, `hits` (up to 20: `word` index, `start`, `end` in the file's own seconds). At most 50. The workspace's asset search (`/api/workspaces/:id/search?q=`) also finds a film by the words of its transcript |

`GET /api/auth/me` says `server.transcripts: true`. A server without it answers 404 on these routes; the app then has no transcripts.

The waveform of a WAV file is read in its own sample format (16 or 24-bit integer, float) and in pieces, never the whole file at once. The length comes from ffprobe, and without ffprobe (a local helper started without ffmpeg) from the WAV's own header. `GET /api/auth/me` says `server.audioClipMute` and `server.audioWavUpload` (both `true`) on a server that has the two. `server.redoIds: true`: `upload-wav` takes `id` and `POST /api/projects/:id/timeline-tracks` takes `{"id"}` beside `name` (a uuid no clip or track has; 409 `already_exists` otherwise), so an app's redo puts a clip and its new track back with the ids they had (a transcript, which goes with its clip, is then put back on the same id). `server.redoKeepsFiles: true`: the three routes above, so a redo needs no file from the sibling (Jämmer deletes its uploads right after a plan). A kept file is kept while the app's undo step exists (the app lets it go when the step goes) and at most seven days; in local mode every kept file is deleted when the helper starts (services/redo-kept-audio.ts).

### Take groups (collapsed takes)

The takes of one line (an original and the takes a sibling app made of it) can be a **take group**: clips of one project with the same `take_group_id`, two or more, and at most one of them the group's **active take** (`take_active`, a unique partial index; only a clip in a group can be active, a CHECK). The group's id is an opaque uuid: the app gives the root original's id when it makes the group, and there is no foreign key, so the group outlives its original being deleted or put back with a new id.

**Only `muted` decides what is heard.** Every member that is not the active take is muted. The active one may be muted too; then the whole group is silent (a group whose active take was deleted has none and is silent: nothing starts to sound by itself). The render, the exports' sound and the app's preview never read `take_active`: it only says which member is chosen. Upload, `upload-wav`, `restore-kept` and PATCH never change the group fields; a new clip is in no group.

| Method | Path | Description |
|---|---|---|
| PUT | `/api/projects/:id/take-groups/:groupId` | Writes the whole group at once, in one transaction (all or nothing), then `audio:changed`. Body (closed): `activeId` (a member's id or `null`), `members` (`[{id, muted}]`: the group AFTER the write; empty dissolves it), `released` (optional, `[{id, muted}]`: clips that leave the group, or are in no group, with their mute), `ifActiveId` (optional: the active take the client saw, `null` for none or no group yet; the Flimmer app always sends it) |

| PUT | `/api/projects/:id/take-groups` | **Several groups in ONE transaction.** Body (closed): `{"groups": [{"id", "activeId", "members", "released", "ifActiveId"}, …]}` (1–100 groups, each the single PUT's body with its group `id`; a group named twice is 400 `invalid_request` with `groupId`). The groups are written in order, each checked against what the ones before it wrote, each with its own `ifActiveId`. **When one group is refused, no group is written** (the transaction rolls back), and the refusal is the single PUT's with `groupId` and `index` (0-based) of that group added, for example 409 `{"code": "stale", "activeId": "<the active take now>", "groupId": "<g>", "index": 1}`. Answer 200: `{"data": {"groups": [{"group", "before"}, …], "before": {"groups": [{"id", "activeId", "members", "released", "ifActiveId"}, …]}}}`: `before` is the body of the batch that undoes this one (each group's own `before`, in the opposite order). `GET /api/auth/me` says `server.takeGroupBatch: true`. The Flimmer app writes a sibling plan's groups this way in ⌘Z, ⇧⌘Z and a cancel's take-back |

Answer 200: `{"data": {"group": {"id", "activeId", "members": [{"id", "muted"}]}, "before": {"activeId", "members", "released", "ifActiveId"}}}`. `before` is exactly the body that undoes the call: the group as it was, every other clip named back to its mute, and `ifActiveId` set to the active take this call made (so an undo after a colleague's change is `stale`). A group that had only one clip left is put in `before.released` (a group of one cannot be written).

Refused, and then nothing is changed:

- 400 `unknown_field`: a field the body does not have (`fields`); 400 `invalid_request`: a value that is not a uuid, a group id that is not one, a clip named twice (in `members` and `released` together), `activeId` not among `members`, `activeId` set with empty `members` (`details` for schema failures);
- 403 `read_only` for a viewer;
- 404 `not_found` (`what: "audio_track"`, `clipId`) when a clip is not the project's;
- 409 `stale` (`activeId`: the active take now, or `null`) when `ifActiveId` is given and is not the active take now; 409 `in_other_group` (`clipId`, `takeGroupId`) for a clip of another group; 409 `already_exists` (`what: "take_group"`) when another project uses the group id;
- 422 `group_too_small` for one member; 422 `take_invariant` (`clipId`) when a member that is not active has `muted: false`, or `activeId` is `null` while a member is heard; 422 `unlisted_member` (`clipIds`) when a clip in the group now is in neither `members` nor `released`;
- 423 `track_locked` (`clipId`) when a clip that would change sits in a locked track (a clip that does not change is no reason).

The checks run in that order. `GET /api/auth/me` says `server.takeGroups: true`; against a server without it the app shows no take groups and works as before.

**Exports** (`exportVersion` stays 2: the shape is the same): every member is written, the ones that are not active disabled because they are muted (FCPXML `enabled="0"`, FCP7 `<enabled>FALSE</enabled>`, CSV and JSON `muted`), with two more values beside `clipMuted` and `sourceTrackId` for a clip in a group: FCPXML metadata `com.brattoo.flimmer.takeGroupId` (the group's id) and `com.brattoo.flimmer.takeActive` (1 or 0); FCP7 the clip's `<comments>` (`<clipcommenta>com.brattoo.flimmer.takeGroupId=…</clipcommenta>`, `<clipcommentb>com.brattoo.flimmer.takeActive=1|0</clipcommentb>`); CSV the columns `Take Group` and `Active Take` (`yes`/`no`, empty for a clip in no group); JSON `takeGroupId` and `takeActive` (`null` for a clip in no group). The EDL is picture only.

### Cloned voices

Speech made with a cloned voice is marked as such in the project and in the exports' metadata. The words are Jämmer's (its Overdub): "made with a cloned voice", and in metadata, in English, `Contains speech made with a cloned voice: <voiceName> (<provider>, <model>).` (`(<provider>)` alone when the model is not known). The mark is on the audio clip, `audio_tracks.cloned_voice` (migration 0010, additions only), in the clips' JSON as `clonedVoice`:

```json
{"id": "…", "originalName": "Påhittad röst – Hej och välkommen", "clonedVoice": {"voiceName": "Påhittad röst", "provider": "elevenlabs", "model": "eleven_multilingual_v2"}}
```

- `clonedVoice` is left out for a clip that was not made with one. `model` is `null` when it is not known (a voice-over: the voice-over row does not keep its model).
- **Set, never taken away:** PATCH `…/audio/:aid` with `{"clonedVoice": {"voiceName", "provider", "model"?}}` (a closed object) sets it; `null`, a half object or an unknown field in it is 400 `validation_failed`, and no other PATCH changes it. The Flimmer app sets it when it puts a voice-over or a radio play's line made with a cloned voice on the timeline.
- **A take inherits it:** a clip recorded with `sourceTrackId` (`upload`, `upload-wav`, `restore-kept`: a sibling's new take, a take of a take) gets its original's mark.
- **A WAV that says so is marked:** a WAV recorded by `upload`, `upload-wav` or `restore-kept` whose LIST/INFO comment (`ICMT`) begins `Contains speech made with a cloned voice: ` is marked with the first voice it names (`<name> (<provider>, <model>)`). Jämmer's Overdub writes that line in an exported WAV; the Flimmer app writes the same line in the WAV it hands to Jämmer for a marked clip.
- Where it comes from: `GET /api/projects/:id/voiceover` rows have `voiceCloned` (and the generate answer), and a radio play's `segments[]` have `voiceCloned`, `voiceName` and `voiceModel` for lines made since 2026-11-19, from the voice list's `cloned` (ElevenLabs' categories `cloned` and `professional`) when the sound was made.
- **Exports:** FCPXML metadata `com.brattoo.flimmer.clonedVoice` with the line above; FCP7/DaVinci the clip's `<comments>`, `<mastercomment1>com.brattoo.flimmer.clonedVoice=<the line></mastercomment1>` (before the take group's `clipcommenta`/`clipcommentb`); CSV the column `Cloned Voice` (the line, empty when none, after `Active Take`); JSON `clonedVoice` (`{voiceName, provider, model, note}`, `null` when none). The EDL is picture only. `exportVersion` stays 2.
- **Project package:** `audioClips[].clonedVoice` (optional, only on a marked clip; docs/PROJECT-PACKAGE.md).
- `GET /api/auth/me` says `server.clonedVoice: true`; against a server without it the app marks nothing (a PATCH with the field would be 400 `unknown_field` there).

### Scene Versions

| Method | Path | Description |
|---|---|---|
| POST | `/api/scenes/:id/versions` | Create scene version |
| GET | `/api/scenes/:id/versions` | List versions |
| GET | `/api/scenes/:id/versions/:vid` | Get version |
| DELETE | `/api/scenes/:id/versions/:vid` | Delete version |
| POST | `/api/scenes/:id/versions/:vid/restore` | Restore version |

### Shot References

| Method | Path | Description |
|---|---|---|
| GET | `/api/shots/:id/references` | List shot references |
| POST | `/api/shots/:id/references` | Add reference |
| PUT | `/api/shots/:id/references/:rid` | Update reference |
| DELETE | `/api/shots/:id/references/:rid` | Delete reference |
| POST | `/api/shots/:id/references/reorder` | Reorder references |
| GET | `/api/scenes/:id/references` | All references in scene |

### Export

| Method | Path | Description |
|---|---|---|
| POST | `/api/export/fcpxml` | FCPXML 1.11: picture and audio (connected clips with volume, fades, mute, Flimmer metadata) |
| POST | `/api/export/fcpxml-package` | A zip with that FCPXML and a `media/` folder, referenced by relative URL. Optional `subtitles`: the story's subtitles as SRT (the app makes them from the transcripts, in the story's time; at most 900 kB, numbered cues with `HH:MM:SS,mmm --> HH:MM:SS,mmm`, else 400), stored beside the FCPXML as `<name>.srt` (Final Cut Pro: File › Import › Captions) |
| POST | `/api/export/edl` | CMX3600 EDL: the picture's cuts only |
| POST | `/api/export/csv` | Shot list, then the audio clips |
| POST | `/api/export/davinci` | FCP7 XML for DaVinci Resolve: picture, audio tracks, levels |
| POST | `/api/projects/:id/storyboard/pdf` | Export storyboard PDF |
| GET | `/api/workspaces/:id/export-presets` | List export presets |
| POST | `/api/workspaces/:id/export-presets` | Create preset |
| PUT | `/api/workspaces/:id/export-presets/:pid` | Update preset |
| DELETE | `/api/workspaces/:id/export-presets/:pid` | Delete preset |
| POST | `/api/projects/:id/batch-export` | Batch export. Each file is written to `/uploads/exports/<projectId>/<name>` (the path names its project, so the project's members are served it; files from before in `/uploads/exports/<name>` are nobody's and 404) |
| POST | `/api/projects/:id/render` | Render the timeline to a video file (ffmpeg); progress as `render:*` events. The film is SDR, BT.709 (primaries, transfer and matrix tagged, limited range): an HLG or PQ clip is tone-mapped (below) |

### Project package (`.flimmerproject`)

One project, Flimmer to Flimmer (docs/PROJECT-PACKAGE.md has the format and every rule).

| Method | Path | Description |
|---|---|---|
| POST | `/api/projects/:id/package` | Export the project as a package: 202 with `{ data: { job } }`. No body. Owners and editors of the project only |
| POST | `/api/projects/import-package?workspaceId=…` | Import a package as a NEW project in the workspace (owners, administrators, editors). The body is the package (`application/zip`); it is checked before the job starts (400 `package_invalid` with `reason`, 400 `package_newer_format`, 413 `file_too_large`, 507 `not_enough_space`). 202 with `{ data: { job, package: { name, formatVersion, counts, omitted, ignoredFields, library } } }`; `library` (since 2026-12-01) says what of the package's library is restored: `characters`, `locations`, `props`, `states`, `skipped` (`[{kind, id, name, reason}]`, an entry or look that cannot be restored) and `droppedReferences` (docs/PROJECT-PACKAGE.md) |
| GET | `/api/project-packages/:jobId` | The job: `status` `queued`, `running`, `done`, `failed` (with `error.code`) or `canceled`; `phase`, `progress` 0…1; once done `result` (export: `fileName`, `size`, `download`; import: `projectId`, `name`, `ignoredFields`, `library`). The starter's own jobs only, kept 30 minutes after they end |
| GET | `/api/project-packages/:jobId/file` | A done export's package (409 `not_ready` before). An export's status and file need the starter's role in the project when they are asked for, not only when the job started: a member taken out of the project gets the 404 of a job that is not there. The cancel needs no role |
| DELETE | `/api/project-packages/:jobId` | Cancel a queued or running job (`canceled`: an import leaves no row and no file); a finished one is discarded with its file |

**HDR clips.** An HLG (ARIB STD-B67) or PQ (SMPTE ST 2084) video is tone-mapped to SDR BT.709 in the render and in its thumbnail, with ffmpeg 8's colour-managed `scale` (`intent=perceptual`; HLG at its nominal 1000 nits, PQ by its mastering display, 10 000 nits without one). Every other picture is converted to BT.709's matrix (an untagged video is read as BT.709 from 720 lines, BT.601 below), and the film is tagged BT.709. An upload of an HLG or PQ film says `hdr: "hlg"` or `"pq"` in its answer and on the asset (`metadata.hdr`). `GET /api/auth/me` says `server.hdrToSdr`: `false` when this server's ffmpeg has no colour management (older than 8) or there is no ffmpeg; such a server renders an HDR clip without tone mapping (flat), still tagged BT.709. The FCPXML package carries the original file: Final Cut Pro converts it itself.

The exports and the render are made in the project's format. A request may override it for that one file with `fpsNum` + `fpsDen` (an exact rate), or the older `fps` (a whole number, or `23.976` / `29.97`, read as n×1000/1001), and `width` / `height`; all are optional, and clients that always send `fps`, `width` and `height` get exactly those. Timecode is non-drop at every rate (FCPXML `tcFormat="NDF"`, xmeml `<ntsc>TRUE</ntsc>` with timebase 24 or 30, EDL `FCM: NON-DROP FRAME` plus a comment naming an NTSC rate): it counts 24 frames a second at 23.976 and so runs 3.6 s an hour behind the clock. Drop-frame timecode is not written.

### Chain of Title

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects/:id/chain-of-title` | Get chain of title |
| GET | `/api/projects/:id/chain-of-title/export/json` | Export as JSON |
| POST | `/api/projects/:id/chain-of-title/scan` | AI IP scan |

### Share & Feedback

| Method | Path | Description |
|---|---|---|
| POST | `/api/share` | Create share link |
| GET | `/api/share/:token` | Get shared content (public). A link with a password: the password in the header `X-Share-Password` (percent-encoded UTF-8); one in the query string is not read (`401 password_required`). Every picture of this server's (`project.thumbnailUrl`, each shot's `thumbnailUrl`) is **signed** for the page, which has no session: `/uploads/<path>?exp=<unix seconds>&sig=<base64url HMAC-SHA256>`, good for that path for one hour ([Media files](#media-files-uploads-needs-a-session)); a link revoked meanwhile leaves the addresses already given working until then. With `NODE_ENV=production` and no `MEDIA_SIGNING_SECRET` the pictures are `null` |
| POST | `/api/share/:token/open` | The same answer, with `{"password": …}` in the body (public): what a page uses, so that the password is never in an address. `403 wrong_password`; after five wrong ones in fifteen minutes `429 too_many_attempts` with `retryAfterSeconds` |
| POST | `/api/share/:token/feedback` | Submit feedback (public); `password` in the body, or the header |
| GET | `/api/share/:token/feedback` | Get feedback for share (the password in the header, when the link has one) |
| GET | `/api/workspaces/:id/share-links/summary` | How many share links there are, per project: numbers and names, never a token (workspace owner or administrator) |
| DELETE | `/api/projects/:id/share-links` | Revoke EVERY link of the project (workspace owner or administrator). Answers `revoked`: how many |
| DELETE | `/api/workspaces/:id/share-links` | Revoke every link of every project of the workspace (workspace owner or administrator) |
| GET | `/api/projects/:id/feedback` | All project feedback |

### Color Palette

| Method | Path | Description |
|---|---|---|
| POST | `/api/palette/extract` | Extract palette from image |
| POST | `/api/projects/:id/palette` | Save palette |
| GET | `/api/projects/:id/palettes` | List palettes |
| DELETE | `/api/projects/:id/palette/:pid` | Delete palette |
| POST | `/api/palette/suggest` | AI palette suggestion |

### Prompt History & Templates

| Method | Path | Description |
|---|---|---|
| GET | `/api/workspaces/:id/prompt-history` | List prompt history |
| POST | `/api/prompt-history` | Save prompt |
| POST | `/api/prompt-history/:id/favorite` | Toggle favorite |
| POST | `/api/prompt-history/:id/rate` | Rate prompt result |
| POST | `/api/prompt-history/:id/reuse` | Mark as reused |
| GET | `/api/workspaces/:id/prompt-templates` | List templates |

### Project Templates

| Method | Path | Description |
|---|---|---|
| GET | `/api/templates` | List project templates |
| GET | `/api/templates/:id` | Get template |
| POST | `/api/templates/:id/apply` | Apply template to project |

All three take `?lang=en|sv` (default `en`): the template's names and descriptions, and the
stories, scenes and shots that `apply` creates, are in that language. Ids, shot types, camera
movements and durations are the same in every language.

### AI Suggestions

| Method | Path | Description |
|---|---|---|
| POST | `/api/projects/:id/suggestions/analyze` | AI project analysis |
| POST | `/api/projects/:id/suggestions/apply` | Apply suggestion |

### Workflows (Multi-step Generation)

| Method | Path | Description |
|---|---|---|
| POST | `/api/workflows/execute` | Execute generation workflow |
| GET | `/api/workflows/types` | List workflow types |

### ComfyUI Integration

| Method | Path | Description |
|---|---|---|
| POST | `/api/comfyui/connect` | Connect to ComfyUI |
| POST | `/api/comfyui/disconnect` | Disconnect |
| GET | `/api/comfyui/status` | Connection & queue status |
| POST | `/api/comfyui/send` | Send image for processing |
| POST | `/api/comfyui/queue` | Queue custom workflow |
| GET | `/api/comfyui/history/:promptId` | Get result history |
| GET | `/api/comfyui/workflows` | List saved workflows |
| POST | `/api/comfyui/workflows` | Save workflow |
| DELETE | `/api/comfyui/workflows/:id` | Delete workflow |
| POST | `/api/comfyui/import/:promptId` | Import result as asset |

### 3D World (Point Cloud)

| Method | Path | Description |
|---|---|---|
| POST | `/api/world3d/upload` | Upload 3D model (PLY, etc.) |
| GET | `/api/world3d/models` | List uploaded models |
| GET | `/api/world3d/models/:id` | Get model details |
| POST | `/api/world3d/models/:id/parse` | Parse model data |
| POST | `/api/world3d/generate` | Generate 3D from image |
| GET | `/api/world3d/status/:jobId` | Check generation status |
| POST | `/api/world3d/capture` | Capture 3D viewport as asset |

### Photoshop Live Link

| Method | Path | Description |
|---|---|---|
| POST | `/api/psd-link/send` | Send image to PSD watch folder |
| GET | `/api/psd-link/status` | Watcher status |
| DELETE | `/api/psd-link/:nodeId` | Unlink PSD node |

### Presence & Notifications

| Method | Path | Description |
|---|---|---|
| POST | `/api/presence/heartbeat` | User presence heartbeat. The answer, and the `presence:update` each client of the workspace gets, is the list as that user may see it: another user's `currentPage: "project:<id>"` and its `currentPageLabel` (the project's name) only for a member of that project; anybody else sees `currentPage: "workspace"` and no label. The memberships are read at each heartbeat, never cached |
| GET | `/api/workspaces/:id/presence` | Online users, as the caller may see them (the same rule) |
| GET | `/api/workspaces/:id/notifications` | List notifications |
| POST | `/api/notifications/:id/read` | Mark read |
| POST | `/api/notifications/read-all` | Mark all read |
| DELETE | `/api/notifications/:id` | Delete notification |

### Analytics

| Method | Path | Description |
|---|---|---|
| GET | `/api/workspaces/:id/analytics/overview` | Usage overview. A sum that holds a cost that is Flimmer's upper bound (an image priced per megapixel whose cost fal did not state: the row's `metadata.costBound` is `"atMost"`) has `costBound: "atMost"` and `atMostGenerations` (how many such rows) beside it: it is at most that (2026-11-19) |
| GET | `/api/workspaces/:id/analytics/models` | Per-model usage. A sum that holds a cost that is Flimmer's upper bound (an image priced per megapixel whose cost fal did not state: the row's `metadata.costBound` is `"atMost"`) has `costBound: "atMost"` and `atMostGenerations` (how many such rows) beside it: it is at most that (2026-11-19) |
| GET | `/api/workspaces/:id/analytics/users` | Per-user usage. Not for a reader (`viewer`): 403 `read_only`. `email` only for the workspace's owner and administrators (and in one's own row). A sum that holds a cost that is Flimmer's upper bound (an image priced per megapixel whose cost fal did not state: the row's `metadata.costBound` is `"atMost"`) has `costBound: "atMost"` and `atMostGenerations` (how many such rows) beside it: it is at most that (2026-11-19) |
| GET | `/api/workspaces/:id/activity` | Activity log |

### Project Snapshots (Backup/Restore)

| Method | Path | Description |
|---|---|---|
| POST | `/api/projects/:id/snapshots` | Create manual snapshot |
| GET | `/api/projects/:id/snapshots` | List snapshots (without data blob) |
| POST | `/api/projects/:id/snapshots/:sid/restore` | Restore from snapshot |
| DELETE | `/api/projects/:id/snapshots/:sid` | Delete snapshot |
| GET | `/api/projects/:id/snapshots/config` | Get auto-snapshot config |
| PUT | `/api/projects/:id/snapshots/config` | Set auto-snapshot interval |

### Project Chat

| Method | Path | Description |
|---|---|---|
| POST | `/api/projects/:id/chat` | Send message (content, isAlert) |
| GET | `/api/projects/:id/chat` | Get history (?limit=30&before=ISO) |

### Stopping workflows, keeping paid answers, naming an import

`GET /api/auth/me` says `server.workflowCancel: true` and `server.suggestionRunIds: true` (lib/run-flags.ts).

| Method | Path | Description |
|---|---|---|
| DELETE | `/api/jobs/wf-…` | Cancels a running workflow (`POST /api/workflows/execute`, whose `workflowId` is `wf-<uuid>`) like a picture: the steps that have not started never start, the provider requests that are open are ended, and nothing that answers after the cancel becomes an asset or a file; the pictures of steps stored before it stay. `200 {data: {id, kind: "workflow", status: "canceled", providerSent, providerCancel, mayHaveBeenCharged}}`. The cancel writes a `generation_log` row (`provider: "workflow"`, `status: "canceled"`, `resultAssetIds` the steps stored before it, `metadata.workflowId` and `metadata.canceled`) and sends `generation:canceled` with `generationId` the workflow's id and `generationType: "workflow"`. `409 job_finished` once the last step is stored; `404` for anyone but its starter and after it ended. An older server answers 404 (it could not stop a workflow) |
| POST | `/api/projects/:id/suggestions/analyze` | Takes `clientRunId` (a UUID, optional) as the screenplay tools do (lib/tool-runs.ts, kind `suggestions-analyze`): the run is saved before it is answered, the same id again gets the saved answer and the model is not called again (409 `run_in_progress` while it is still on its way), an id of another project is 404, and `GET …/screenplay/tool-runs?ids=` reads it. A client that goes away does not stop the model call: it is paid for already. The model gets 180 s (the app waits 200 s). Without `clientRunId` it runs as before and leaves no row. An older server refuses the field (400 `unknown_field`) |
| POST | `/api/projects/:id/screenplay/analyze-relationships` | As before (K1e: `clientRunId`); the model gets 180 s, the app waits 200 s |
| POST | `/api/projects/import-package?workspaceId=…` | Takes the header `X-Flimmer-Package-Job: pkg_<32 hex digits>`: the job gets that id, so the client can stop the import with `DELETE /api/project-packages/<that id>` before it has read the 202 (an id not of that form, or one in use, is 400 `validation_failed`). An import stopped while it was being received answers 202 with the job `canceled`. An upload that breaks off halfway leaves no job and no file. An older server ignores the header |


### Media references in a request: the caller's own files only

Every field that names a media file (`referenceImageUrls[i]` of `POST /api/ai/generate`, `sourceImageUrl` of `/api/ai/generate-video` and `/api/workflows/execute`, `videoUrl` of `/api/ai/generate-lipsync`, `imageUrl` of `/api/ai/generate-talking-portrait`, `/api/ai/upscale`, `/api/palette/extract`, `/api/psd-link/send` and `/api/comfyui/send`, `imageUrls[i]` of `/api/world3d/generate`) takes `/uploads/…` (or that path on one of the server's own addresses) only when it is **one of the caller's own files**: a row the caller reaches names it (an asset, a version, a take's picture, a canvas node, a project's or shot's picture, a reference pin, audio, a voice-over, a prompt or job result, a saved canvas, an animatic, a radio play: the caller must be a member of its project, or the workspace's owner or admin, or, for a row of no project, its maker; a 3D model: any member of its workspace; an avatar: the user and whoever shares a workspace with them). The owners are looked up before the disk is asked about the file, and the file's real path, every link followed, must be inside the uploads folder.

Everything else is **404** `{"error": "<field>: no such media file. …", "code": "not_found", "what": "media", "field": "<field>"}`, the same answer byte for byte whatever the reason: a file that is not there, **another workspace's file** (before 2026-11-27 it was read: copied for Photoshop, analysed, sent to a provider on the caller's key), a project the caller is not in, `..` or `%2e%2e`, double slashes, a link out of uploads, an absolute path, another host, another scheme. Never 403. Before, all but the first two were `400 media_reference_refused` with a `reason`. What is not a reference at all (not a text, empty, longer than 4096, a NUL), an inline picture where the route takes none or that is not a picture, and a file of the caller's that is too large stay `400 media_reference_refused` with `field` and `reason`.

### Stored media references: the caller's own files only

A row that names a file is one of its owners (above), so **a value that is stored** is held to the same rule: before 2026-11-27 any `/uploads/…` path was stored as it came, and whoever wrote another workspace's path into a row of their own became one of the file's owners. Now every field that a client writes into a column that names files takes a value that names a file of this server's uploads (`/uploads/…`, `uploads/…`, or that path on one of the server's own addresses) only when the caller already reaches a row that names it; otherwise it is the same **404** `{"error": "<field>: no such media file. …", "code": "not_found", "what": "media", "field": "<field>"}` as above, byte for byte the answer for a path nobody has, and **nothing is written**. The fields: `thumbnailUrl` of `POST /api/scenes/:sceneId/shots`, `PATCH /api/shots/:shotId` and `PATCH /api/projects/:projectId`; `url` and `thumbnailUrl` of `POST /api/shots/:shotId/takes` (a take made from an address) and `POST /api/assets/:assetId/versions`; `url` of `POST /api/shots/:shotId/references` and `PATCH /api/references/:id`; `timeline[i].thumbnailUrl` of `PATCH /api/animatics/:id`; `resultUrl` and `resultThumbnail` of `POST /api/prompt-history`; `thumbnail` of `POST /api/scenes/:sceneId/versions`. A value that names no file of this server's (another host, a `data:` picture, empty) is stored as before. A file the caller has just uploaded is theirs: `POST /api/assets/upload` (with its `workspaceId`; an upload without one is refused) and the audio and 3D uploads write the row that names the file before they answer.

**A canvas** (`PUT` and `PATCH /api/projects/:projectId/canvas`, `POST /api/scenes/:sceneId/versions`, and the canvas of `POST /api/projects/import-package`): every string anywhere in a node's `data` that names a file of this server's uploads must be one the caller reaches. The first node that names one they do not refuses the whole save with 404, the node named:

```json
{ "error": "data.takes[1].thumbnailUrl: no such media file. …", "code": "not_found", "what": "media",
  "field": "data.takes[1].thumbnailUrl", "nodeId": "b-foreign", "nodeIds": ["b-foreign", "b-also"] }
```

`field` is the place in the node (`data.url`, `data.takes[1].thumbnailUrl`), `nodeId` the first node in the order sent, `nodeIds` every node that names such a file (at most 100). Nothing of the save is written or deleted (a `PATCH`'s `remove` and a `PUT`'s implicit removals included), and nothing stored is touched. Free text that quotes a path (a note's `text` that is more than the path) names no file. The cost: the paths the project's stored canvas already names are the caller's at once (one query), the rest are looked up together (a fixed number of queries); a canvas of 5 000 nodes naming 10 000 files is checked in about 0.13 s new and 0.03 s saved again on the test database. A client keeps the change and says which node it is (Flimmer keeps it in its canvas journal and does not send it again until the node changes).

**Readers of stored paths** read only the requesting user's own files: the storyboard PDF, the render, the FCPXML/EDL/CSV/DaVinci exports and the FCPXML package, the export presets, the project package, the vision analysis of an asset (`GET /api/assets/lookup?analyze=1`), mood-board analysis, an asset's thumbnail, a take's video thumbnail and a video's transcript length. A stored path the user does not reach is never read and is left out like a missing file, and said: `X-Flimmer-Skipped-Media: <n>` on the storyboard PDF (and a line under the frame, "Picture left out: not one of your files"), the exports and the FCPXML package; `skippedMedia` in the render's answer, an export preset's result and a package job's result; `skippedImages` in a mood-board analysis.
### Media files: `/uploads` needs a session

In server mode `GET` and `HEAD` `/uploads/<path>` serve a file only to a signed-in user who reaches a row that names it, by the rule above (a member of its project, the workspace's owner or admin, the maker of a row of no project; a 3D model to the workspace; an avatar to whoever shares a workspace with its user); a preset export (`exports/<projectId>/…`) and a render (`generated/<projectId>_render_…`) to the members of the project the path names. Local mode is unchanged: the helper's secret, in the header or the `flimmer_secret` cookie (docs/STANDALONE.md).

- **The session:** `Authorization: Bearer <access token>`, or the cookie `flimmer_media` from `POST /api/auth/media-cookie` (what AVFoundation and image loads carry; it holds a media token, never an access token). `?token=` is never read here. The cookie is `Secure` only when it was asked for over https (directly, or through the proxy `TRUST_PROXY` names); over plain http it is not, so the app's players get media from a server on the LAN as well, and it then travels exactly as the Bearer token does.
- **No session:** `401 unauthenticated`, the same answer for every path, whether the file is there or not; never a 304, 206 or 416.
- **Not the user's file**, a path with `..`, `%2e%2e`, an empty segment, a backslash, a hidden name, a link out of uploads, anything under `uploads/script-chat-attachments/` (never served), a folder: `404` `text/plain` `Not found`, byte for byte the answer for a file that is not there. Whose a file is is looked up before the disk is asked anything. The owners are cached 60 s per path; the roles never, so a member taken out of a project gets 404 on the next request.
- **A signed share thumbnail** (`?exp=&sig=`, from `GET /api/share/:token`) is served without a session for exactly its path until `exp`; expired, altered or for another path: the same 404. The key is `MEDIA_SIGNING_SECRET` (its own; `openssl rand -hex 32`); the signature is compared in constant time.
- Other methods: `405` with `Allow: GET, HEAD`, the same for every path.
- Range (206), `ETag` and `If-None-Match` (304) work as before, after the check. `Cache-Control: private, no-cache`; no `Access-Control-Allow-Origin` and no `Cross-Origin-Resource-Policy: cross-origin` any more (the web client is gone).

An app built before media access control sends no cookie and gets 401 on every picture and film from such a server.

### No role is 404

A signed-in user with **no role** in the project (for a route that names a project or anything in it) or in the workspace (for one that names a workspace or a row of it) gets **exactly the answer of an id that does not exist**: `404 {"error": "Not found", "code": "not_found"}`, the same status, headers and bytes (services/access.ts `noAccess`). So a 404 never says whether a project, a workspace or a row is there. 401 means only "not signed in".

- **The workspace's role does not count for a project:** the workspace's owner or an admin who is not a member of the project gets the 404 on the project's routes too. They reach it through the trash's routes and the share links' (below).
- **A role that is not enough keeps its 403:** a project viewer who writes (`read_only` with `role`), an editor where the owner is needed (`owner_required`), a workspace editor or viewer on its settings (`admin_required`), a comment that is not one's own (`own_comments_only`), a built-in export preset (`builtin_preset`), and `forbidden` for ids that span several projects or workspaces (only reached with a role in all of them). The user already knows it is there.
- **The project's own trash** (`GET …/delete-preview`, `DELETE /api/projects/:id`, `POST …/restore`): 404 "Project not found" (`what: "project"`) for anybody who is neither a member of the project nor the owner or an admin of its workspace, the answer of a project that does not exist; 403 `owner_required` only for the project's own editors and viewers.
- **`DELETE /api/projects/:id/share-links`:** a workspace editor or viewer outside the project gets the 404; 403 `admin_required` only for the project's members.
- **`DELETE /api/psd-link/:nodeId`** for a link in another workspace: `404 "Not linked"` (`what: "link"`), byte for byte the answer for a node that was never linked.
- **A project package's export job** (`GET /api/project-packages/:jobId` and `…/file`): the role in the project is asked again at each request.
- **The live connections** (`/native/canvas/<id>`, `/native/screenplay/<scriptId>`, `/yjs/project-<id>`, Hocuspocus): see [Live connections and a removed member](#live-connections-and-a-removed-member).
- `not_a_member` is gone: no route answers it. An app keeps its text for older servers.

### Live connections and a removed member

- **The handshakes** of `/native/canvas/<projectId>`, `/native/screenplay/<scriptId>` and `/yjs/project-<projectId>` answer a caller with no role exactly as a project or a screenplay that does not exist: `HTTP/1.1 404 Not Found` with no body, the same bytes (before: 403 for no role, also for another project's screenplay, whose id so said it was there). Hocuspocus refuses both with the one error `Not found`. 401 (`Unauthorized`) is only for a missing or wrong token.
- **`DELETE /api/projects/:projectId/members/:memberId`** tells the member it removes at once, after the row is gone and before it answers: each of their live connections into the project gets the frame `{"type":"removed"}` (canvas and screenplay bridges), refuses every change from then on, and closes with `4403` "No longer a project member" (Hocuspocus and y-websocket close with 4403 alone); and their event socket gets `project:access-removed` (below), to them alone. Before, nothing was sent, and the channels closed at the next role check, up to 15 s later; a role check that finds no role still closes with 4403, without the frame.
- A connection that had a role and lost it keeps the close code 4403, so older apps are unchanged. An older app ignores the frame and the event.

---

## Error codes

Every error answer has a stable `code` beside its `error`, and some have more (`what`, `provider`,
`fields`, `details` …):

```json
{ "error": "Project not found", "code": "not_found", "what": "project" }
```

`error` is English, written for logs and agents, and may be reworded. `code` does not change: it
is what a client acts on, and what the Flimmer app shows its own text for, in the user's
language. A provider's error keeps the provider's own words in `error`, with `provider` and one
of three codes: `provider_out_of_credits` when the provider says the account has no credits or
quota left, `provider_key_rejected` when it does not take the API key, else `provider_error`.
They are told apart from the status the provider answered with (402; 401) and from its words;
the words themselves are the same in all three. The HTTP status says the kind of failure as before.

**Errors that are not HTTP answers have the same code.** A failed generation keeps its words in
`generation_log.error` and its code in the row's `metadata` (`errorCode`, and `errorProvider`
for a provider's error); the `generation:failed` event has `code` (and `provider`) beside
`error`. A row from before 2026-11-17 has no `errorCode`.

**An upload of several files where one is of the wrong type is refused whole** (415
`unsupported_file_type`): nothing of the other files is kept, and the answer names the refused
file in `file` (and `files`, `fileName`), with the type it was sent as in `mimeType`.

**What is missing has `requirement`** (2026-11-20). An error that comes from something not
installed names it by its id in the Flimmer app's register of what may need installing (the
app's `GET /api/v1/requirements`; the ids are `server/src/lib/requirements.json`):

```json
{ "error": "Rendering needs ffmpeg, …", "code": "needs_ffmpeg", "requirement": "ffmpeg" }
```

`needs_ffmpeg`, `missing_encoder` (`ffmpeg`), `comfyui_not_connected` (`comfyui`) and
`model_unavailable` (`ollama`) always have it; `unknown_model` and `model_missing` have it when
the model has an entry (`ollama-qwen3-8b`), and no field when it has none. The codes are
unchanged; `requirement` is new beside them. A local model Ollama does not have is
`model_missing` (422; it was `provider_error`), and Ollama not answering is `model_unavailable`
(503; it was a connection error). A render's failure says `needs_ffmpeg` with
`"alias": "ffmpeg_missing"`, the code it had before, for a while.

The list is `server/src/lib/error-codes.json`; every route answers through `fail` in
`server/src/lib/http-errors.ts`, and `server/test/error-codes.test.ts` fails an error answer
written any other way.

| Code | Meaning |
|---|---|
| `internal_error` | The server failed in a way that has no meaning of its own (every 500 without one). `detail` has the failure's own words when there are any. |
| `provider_error` | A provider (fal.ai, OpenRouter, ElevenLabs …) answered with an error. `error` is the provider's own text, word for word; `provider` says which. |
| `provider_out_of_credits` | A provider answered that the account has no credits or quota left. `error` is the provider's own text, word for word; `provider` says which. |
| `provider_key_rejected` | A provider did not take the API key (invalid, revoked, not authorised). `error` is the provider's own text, word for word; `provider` says which. |
| `validation_failed` | The body or the query did not pass its schema. `details` lists the fields. |
| `invalid_request` | The request is wrong in a way no schema describes; `error` says how (a missing parameter, two values that do not fit together). |
| `unknown_field` | The body has a field the route does not know. `fields` names them. |
| `unauthenticated` | No session, or one that has expired: sign in again. |
| `invalid_credentials` | Wrong email or password at sign-in. |
| `too_many_attempts` | Too many attempts: at sign-in, registration, a token refresh or an invite link, from this sender, or for this address from this sender (lib/attempt-limit.ts), or too many wrong passwords for a share link. `retryAfterSeconds`, and the `Retry-After` header, say how many seconds to wait. |
| `wrong_current_password` | The current password given for a password change is wrong. |
| `invalid_reset_token` | The password reset token is wrong or has expired. |
| `email_taken` | An account with that email exists already. |
| `db_unavailable` | `GET /health/ready`: the server's database did not answer `select 1` (an error, or no answer within three seconds). `db` is "unavailable". `GET /health` says only that the process is alive. |
| `registration_closed` | The server does not make accounts through the API (REGISTRATION=closed, the default with NODE_ENV=production): its operator makes them on the server (`npm run user:create`). |
| `email_reserved` | The address is one of the server administrators' (SERVER_ADMIN_EMAILS): such an account is never made through the API, only on the server with `npm run user:create -- --server-admin`. |
| `invite_not_found` | The invite link does not work: its token is not known, or the invite was revoked (the same answer for both), or whoever made it is no longer the workspace's owner or an administrator. |
| `invite_expired` | The invite link has expired (7 days after it was made, or the shorter time it was made with): ask for a new one. |
| `invite_used` | The invite link has been used already (each link works once), or, when revoking, the invite was used and cannot be revoked. |
| `invite_role_not_allowed` | An invite gives the role editor or viewer, never admin or owner. |
| `invite_email_mismatch` | The invite link is locked to another email address than the account's (compared in lower case). |
| `forbidden` | The signed-in user may not do this, and no narrower code below says why. |
| `read_only` | The user's role only reads: a viewer tried to change something. `role` says which role. |
| `admin_required` | Needs a workspace admin or owner. `role` says the user's role when it is known. |
| `owner_required` | Needs the project's owner (or, where the text says so, a workspace admin). |
| `server_admin_required` | Needs the server's administrator; `reason` says why this user is not. |
| `own_comments_only` | A comment is changed or deleted only by the one who wrote it. |
| `builtin_preset` | A built-in export preset is not changed or deleted. |
| `cannot_remove_self` | A member does not remove themself from the project. |
| `owner_role_fixed` | The owner's role is not changed. |
| `not_found` | What was asked for does not exist (or is not the user's to see). `what` names the kind of thing when the route knows it. |
| `no_such_user` | No account has that email (when adding a member). |
| `not_in_trash` | The thing is not in the trash, so it cannot be restored or deleted from it. `what` names the kind of thing. |
| `story_in_trash` | The story is in the trash: restore it first. |
| `scene_in_trash` | The scene is in the trash: restore it first. |
| `already_exists` | Something with that id or in that place exists already. `what` names the kind of thing. |
| `already_member` | The user is a member already. |
| `asset_in_use` | The asset is used somewhere; `usedBy` lists where. |
| `track_locked` | The timeline track is locked. |
| `in_other_group` | A clip in a take group's body is in another take group (`clipId`, `takeGroupId`). |
| `group_too_small` | A take group has at least two members (or none, which dissolves it). |
| `take_invariant` | A take group's body breaks its rule: every member that is not active is muted, and a group without an active take has no member that is heard (`clipId`). |
| `unlisted_member` | A clip in the take group now is in neither `members` nor `released` (`clipIds`). |
| `take_not_active` | `muted: false` on a take that is not its group's active take (`takeGroupId`): make it the active take. |
| `stale` | The take group changed since the client read it: `ifActiveId` is not its active take now (`activeId`). |
| `turn_in_progress` | The Copilot turn with this `clientTurnId` is still waiting for the model (the same turn sent again while the first is on its way): nothing ran again. Read the history again: the reply is kept with the id when it comes. |
| `run_in_progress` | The screenplay tool run with this `clientRunId` is still on its way: nothing ran again. `GET …/screenplay/tool-runs?ids=` gives its answer once it is there. |
| `run_interrupted` | The screenplay tool run has no answer: the server stopped in the middle of it. A new run is a new (paid) call. |
| `generation_in_progress` | The radio play is being generated (by this server, or lately by another one on the same database): nothing was started again. `GET /radio-plays/:id` shows how far it has come; each line is saved as it is made. |
| `not_generating` | The radio play is not being generated: there is nothing to stop (`POST /radio-plays/:id/cancel`). |
| `track_has_clips` | The track has clips: the request must say where they move (`moveClipsTo`). |
| `last_clip` | The last clip of a shot is not deleted. |
| `share_link_expired` | The share link has expired. |
| `password_required` | The share link has a password and none was sent. |
| `wrong_password` | The password for the share link is wrong. |
| `no_file` | The upload had no file in it. |
| `file_too_large` | The file is over the size limit; `maxBytes` says the limit when it is known. |
| `package_too_large` | The export package is over the size limit. |
| `package_invalid` | The file is not a Flimmer project package, or a damaged or unsafe one: nothing was imported. `reason` says what, `entry` names the entry when there is one. |
| `package_newer_format` | The project package was written by a newer Flimmer (`formatVersion`) than this server reads (`supported`). |
| `package_media_mismatch` | A media file in the package is not what its manifest says (`reason`: `checksum`, `size`, `content_type`, `damaged`; `file`). |
| `not_enough_space` | Not enough free space on the server's disk for the package; `needed` and `available` in bytes. |
| `unsupported_file_type` | The file is of a kind the route does not take. |
| `upload_refused` | The upload was refused for another reason; `error` says which. |
| `attachment_unreadable` | No text could be read from the attached file. |
| `pdf_unreadable` | The PDF could not be read. |
| `pdf_no_text` | The PDF has no text layer (a scanned PDF). |
| `model_format` | The 3D model file is not a format the server reads. |
| `model_too_large` | The 3D model file is over the size limit. |
| `model_not_glb` | The file is named .glb but is not a GLB file. |
| `model_not_gltf` | The file is named .gltf but is not a glTF file. |
| `model_not_ply` | The file is named .ply but is not a PLY file. |
| `model_not_usdz` | The file is named .usdz but is not a USDZ file. |
| `model_truncated` | The 3D model file is cut short. |
| `model_version` | The 3D model file is a version of its format the server does not read. |
| `gltf_external_files` | The glTF file refers to files beside it; only a self-contained file is taken. |
| `media_format_refused` | ffmpeg cannot open the file; `format` says what it is. |
| `film_not_readable` | The film file cannot be read; `reason` says what is wrong. |
| `media_reference_refused` | A media reference in the request is not a reference at all, an inline picture the route does not take or that is not a picture, or a file of the caller's that is too large. `field` and `reason` say which. A reference that is not one of the caller's own files is `404 not_found` with `what: "media"`. |
| `needs_ffmpeg` | The operation needs ffmpeg, and the server has none. `requirement` is "ffmpeg" (the app's register of what may need installing). A render's failure says it too (it said `ffmpeg_missing` until 2026-11-20). |
| `ffmpeg_missing` | Alias of needs_ffmpeg in a render's failure (`render:error` has `"code": "needs_ffmpeg", "alias": "ffmpeg_missing"`) during a change: the old code, sent beside the new one until it is removed. |
| `missing_encoder` | ffmpeg lacks an encoder the export needs. `requirement` is "ffmpeg". |
| `missing_key` | The provider has no API key. `provider` says which. |
| `unknown_model` | No model with that id. `model` has the id when the route knows it, and `requirement` names the model's entry in the app's register when it has one (a local model: `ollama-qwen3-8b`); an id with no entry has no `requirement`, since there is nothing to install. |
| `model_missing` | A local model the request needs is not installed: Ollama has no model by that name (it was `provider_error` until 2026-11-20). 422; `model` has the name and `requirement` names its entry in the app's register when it has one. |
| `model_unavailable` | The local model server does not answer: nothing answers on Ollama's port on this Mac, or the connection broke. 503; `requirement` is "ollama". |
| `unknown_lipsync_model` | No lip sync model with that id. |
| `reference_not_supported` | The model takes no picture of that kind, or fewer than were sent (`model`, `max`). |
| `reference_required` | The model cannot run without a picture (`model`). |
| `endpoint_not_allowed` | The address of a custom endpoint is not one the server calls. |
| `provider_host_refused` | A provider address is not on the provider's own hosts. |
| `fal_upload_refused` | The file may not be uploaded to fal.ai under the workspace's setting. |
| `invalid_fal_upload_access` | `falUploadAccess` has a value that is not one of the allowed ones. |
| `invalid_auto_analyze_own_key` | `autoAnalyzeOwnKey` is not `true` or `false`. |
| `result_not_stored` | The provider's result could not be fetched and stored. |
| `secret_unreadable` | A stored key cannot be read with the server's encryption key (SETTINGS_ENCRYPTION_KEY): it was stored with another key, or the server has none. `row` names the stored key, `reason` is `no_key` or `wrong_key`. Nothing was sent. |
| `comfyui_not_connected` | ComfyUI is not connected. `requirement` is "comfyui". |
| `comfyui_host_not_allowed` | The ComfyUI host is not on the server's list (COMFYUI_ALLOWED_HOSTS). |
| `ai_response_unreadable` | The model's answer could not be read as what was asked for. |
| `ai_timeout` | The model did not answer in time. |
| `proposal_settled` | The AI writer's proposal was already applied or dismissed. `state` says which. |
| `nothing_to_render` | There is nothing to render: no timeline entries or no renderable segments. |
| `no_scenes` | There are no scenes (or no stories) to work on. |
| `no_images` | The mood board has no images, or none that can be read. |
| `no_visual_description` | The mood board has not been analyzed yet. |
| `no_dialogue` | There are no lines to generate speech for. |
| `no_voices_assigned` | No character has a voice. |
| `empty_script` | The screenplay has no content. |
| `not_ready` | What the request builds on is not finished yet. |
| `local_mode` | Not offered when Flimmer works on this Mac. |
| `shutting_down` | The local helper is shutting down. |
| `bad_host` | Local helper: unexpected Host header. |
| `web_origin` | Local helper: requests from web pages are not allowed. |
| `bad_secret` | Local helper: missing or wrong local secret. |
| `recovery_needed` | Local helper: the local database needs recovery before anything else is answered. |
| `restore_failed` | Local helper: restoring the backup failed; `error` has the reason. |
| `reset_failed` | Local helper: starting over with an empty database failed; `error` has the reason. |

## WebSocket Events

Connect to `ws://<host>/ws/events?token=<jwt>&workspaceId=<id>`

All events follow the format: `{ type: string, payload: {...}, timestamp: string }`

### Generation Events

| Type | Payload | Description |
|---|---|---|
| `generation:completed` | generationId, images[], video, prompt, model, provider, cost, userId, userName | Image/video generation finished |
| `generation:progress` | generationId, progress (0-100), message | Generation in progress |
| `generation:failed` | generationId, error, code, provider (a provider's error) | Generation failed; `code` as an HTTP error would have had it |

### Chat Events

| Type | Payload | Description |
|---|---|---|
| `chat:message` | id, projectId, userId, content, isAlert, createdAt, user | New chat message |
| `chat:alert` | id, projectId, userId, content, isAlert, createdAt, user | Alert message (shows overlay) |

### Collaboration Events

| Type | Payload | Description |
|---|---|---|
| `notification:new` | id, type, title, message, link, metadata | New notification |
| `presence:update` | users[] | Online users changed; each client gets the list as its user may see it (a page in a project it is not a member of is `workspace`, with no label) |
| `asset:analyzed` | assetId, imageUrl, aiDescription, aiKeywords | Vision analysis complete |
| `project:updated` | projectId, project | The project's name, description or format changed (to the project's members) |
| `project:access-removed` | projectId, workspaceId, name, by: {userId, name} | The signed-in user was taken out of the project (to that user alone, at once) |

### 3D World Events

| Type | Payload | Description |
|---|---|---|
| `world3d:progress` | progress (0-100), message | 3D generation progress |
| `world3d:completed` | (empty) | 3D generation done |
| `world3d:failed` | error | 3D generation failed |

### ComfyUI Events

| Type | Payload | Description |
|---|---|---|
| `comfyui:execution_start` | promptId, nodeId | Processing started |
| `comfyui:progress` | promptId, node, nodeId | Executing node |
| `comfyui:step_progress` | promptId, value, max, nodeId | Step progress |
| `comfyui:execution_complete` | promptId, nodeId | Processing done |
| `comfyui:execution_error` | promptId, error, nodeId | Processing failed |

### Photoshop Live Link

| Type | Payload | Description |
|---|---|---|
| `psd-link:updated` | nodeId, url, filename, timestamp | PSD file changed on disk |

---

## Database Schema

### Core (6 tables)

- **users** - id, email, passwordHash, name, avatarUrl
- **workspaces** - id, name, slug, ownerId
- **workspace_members** - workspaceId, userId, role (owner/admin/editor/viewer)
- **workspace_invites** - workspaceId, tokenHash (SHA-256 of the token; never the token), role (editor/viewer), email, createdById, createdAt, expiresAt, usedAt, usedById, revokedAt, revokedById (migration 0011)
- **projects** - id, workspaceId, name, description, createdById, fpsNum, fpsDen, frameWidth, frameHeight
- **project_members** - projectId, userId, role (owner/editor/viewer)

### Production Structure (4 tables)

- **stories** - projectId, name, sortOrder
- **scenes** - storyId, name, intExt, timeOfDay, scriptDay, estimatedDuration, yjsDocument
- **shots** - sceneId, name, shotType, status, dialogue, duration, assigneeId, priority
- **takes** - shotId, assetId, version, isSelected

### Assets (2 tables)

- **assets** - workspaceId, projectId, type, url, filename, mimeType, fileSize, width, height, metadata (JSONB)
- **asset_tags** - assetId, tag, category

### Library (4 tables)

- **characters** - projectId, name, scriptName (nullable, migration 0013), description, referenceAssetIds (JSONB)
- **locations** - projectId, name, scriptName (nullable, migration 0013), description, referenceAssetIds (JSONB)
- **props** - projectId, name, scriptName (nullable, migration 0013), description, referenceAssetIds (JSONB)
- **entity_states** - entityType, entityId, label, description, referenceAssetIds

### Scene-Entity Links (3 tables)

- **scene_characters** - sceneId, characterId, entityStateId, costume, makeup, notes
- **scene_locations** - sceneId, locationId, entityStateId, setDressing, notes
- **scene_props** - sceneId, propId, entityStateId, quantity, notes

### Canvas & Comments (2 tables)

- **canvas_objects** - projectId, sceneId, type, x, y, width, height, rotation, zIndex, locked, data (JSONB)
- **comments** - targetType, targetId, userId, content, pinX/pinY, parentId, resolved

### Scripts (5 tables)

- **scripts** - projectId, name, content, format, screenplayJson, yjsBinary
- **script_versions** - scriptId, content, screenplayJson, wordCount, label, revisionColor
- **script_branches** - scriptId, name, content, screenplayJson, parentBranchId
- **script_stash** - scriptId, text, type, sceneContext
- **script_comments** - scriptId, text, quotedText, author, parentId
- **script_breakdowns** - scriptId, projectId, breakdown (JSONB), status

### Production (7 tables)

- **crew_members** - projectId, userId, name, department, role, dailyRate
- **shoot_days** - projectId, date, dayNumber, unit, callTime, locationId, status
- **shoot_day_scenes** - shootDayId, sceneId, estimatedMinutes, sortOrder
- **call_sheets** - shootDayId, projectId, status, generalNotes, data (JSONB)
- **call_sheet_entries** - callSheetId, crewMemberId, characterId, callTime, status
- **continuity_issues** - projectId, type, severity, description, sceneIds, status
- **change_events** - projectId, sourceType, sourceId, changeType, changeSummary, propagationStatus

### Media & References (4 tables)

- **mood_boards** - projectId, name, imageAssetIds, visualDescription, analysisStatus
- **style_references** - projectId, moodBoardId, name, promptFragment, structured (JSONB), isActive
- **radio_plays** - projectId, name, sceneIds, voiceAssignments, status, audioAssetId
- **animatics** - projectId, name, sceneIds, fps, status, videoAssetId, timeline (JSONB)

### Other (5 tables)

- **scout_reports** - locationId, projectId, address, gps, photos, pros, cons, rating, status
- **project_chat_messages** - projectId, userId, content, isAlert
- **project_snapshots** - projectId, name, data (JSONB), dataSize, tableRowCounts, isAutomatic
- **workspace_settings** - workspaceId, key, value
- **workspace_enabled_models** - workspaceId, modelId

### Logging (2 tables)

- **activity_log** - workspaceId, userId, action, targetType, targetId, metadata
- **generation_log** - workspaceId, userId, provider, model, prompt, cost, status, resultAssetIds, styleReferenceId

---

## Server Services

### AI Generation

| Service | Key Functions |
|---|---|
| **ai/index.ts** (AIProviderManager) | `generate()`, `generateVideo()`, `estimateCost()`, `getAllModels()`, `findModelProvider()` |
| **ai/fal-provider.ts** | Fal.ai image generation (Flux, SDXL) |
| **ai/openai-provider.ts** | DALL-E image generation |
| **ai/openrouter-provider.ts** | OpenRouter text-to-image |
| **ai/video-providers.ts** | fal.ai video generation (the register's models) |
| **llm.ts** | `callLLM()` - shared text generation (OpenRouter/OpenAI) |
| **vision-analyze.ts** | `analyzeImage()`, `analyzeAndUpdateAsset()` - vision LLM analysis |
| **mood-analyze.ts** | `analyzeMoodBoardImages()`, `createStyleReferenceFromDescription()`, `scanPromptForIP()` |

### Real-time

| Service | Key Functions |
|---|---|
| **ws-broadcast.ts** | `setupEventWebSocket()`, `broadcastToWorkspace()`, `broadcastToUser()` |
| **presence.ts** | `setPresence()`, `removePresence()`, `getWorkspacePresence()` |
| **notifications.ts** | `createNotification()`, `getUserNotifications()`, `markAsRead()` |

### Production

| Service | Key Functions |
|---|---|
| **snapshot-service.ts** | `collectProjectSnapshot()` (34 tables), `restoreProjectSnapshot()` |
| **snapshot-scheduler.ts** | `startAutoSnapshot()`, `stopAutoSnapshot()`, `initAutoSnapshots()` |
| **workflows/engine.ts** | `buildWorkflow()` - 8 workflow types for multi-step generation |

### Integrations

| Service | Key Functions |
|---|---|
| **comfyui/bridge.ts** | `connect()`, `sendToComfyUI()`, `queuePrompt()`, `getImage()` |
| **psd-watcher.ts** | `startPsdWatcher()` - polls PSD files every 1s for Photoshop Live Link |
| **ply-parser.ts** | `parsePly()` - ASCII & binary PLY point cloud parsing |

---

## Client Stores (Zustand)

### Core

| Store | State | Key Actions |
|---|---|---|
| **authStore** | user, isAuthenticated | login, register, logout, loadUser |
| **workspaceStore** | workspaces, currentWorkspace, projects | loadWorkspaces, loadProjects, createProject |
| **canvasStore** | nodes, selectedIds, viewOptions, activeTool | loadCanvas, saveCanvas, addNode, updateNode, removeNode |

### Generation

| Store | State | Key Actions |
|---|---|---|
| **generationStore** | models, prompt, dimensions, jobs, stylePresets | generate, generateVideo, setPrompt, updateJob |
| **comfyuiStore** | connected, workflows, activeJobs | connect, sendToComfyUI, queueWorkflow |
| **world3dStore** | sceneData, status, progress | generateWorld, uploadModel, enterXR |
| **upscaleStore** | - | upscale image via API |

### Script & Screenplay

| Store | State | Key Actions |
|---|---|---|
| **scriptwriterStore** | isOpen, isGenerating | generate, enhanceDialogue |
| **screenplayStore** | - | AI analysis (arcs, themes, relationships) |
| **scriptBreakdownStore** | - | generateBreakdown, applyBreakdown |

### Production

| Store | State | Key Actions |
|---|---|---|
| **shotStore** | shots, scenes, selectedShotId | loadAllShots, createShot, updateShot, moveToStatus |
| **crewStore** | - | loadCrew, addMember |
| **callSheetStore** | - | generateCallSheet, publishCallSheet |
| **scheduleStore** | - | loadShootDays, autoSchedule |
| **continuityStore** | - | runCheck, resolveIssue |

### Communication

| Store | State | Key Actions |
|---|---|---|
| **chatStore** | messages, unreadCount, activeAlert | sendMessage, pollNewMessages, showAlert, loadOlderMessages |
| **notificationStore** | notifications, unreadCount | loadNotifications, markAsRead |
| **presenceStore** | onlineUsers | startHeartbeat, updatePage |

### Media & UI

| Store | State | Key Actions |
|---|---|---|
| **assetVersionStore** | versions, compareMode | loadVersions, promoteVersion |
| **moodBoardStore** | - | loadBoards, analyze |
| **styleReferenceStore** | - | loadRefs, activate |
| **paletteStore** | isOpen | extractPalette, savePalette |
| **snapshotStore** | snapshots, autoInterval | createSnapshot, restoreSnapshot, setAutoInterval |
| **versionStore** | - | undo, redo, pushSnapshot (canvas) |
| **exportPresetStore** | isOpen | loadPresets, batchExport |
| **libraryStore** | - | loadCharacters, loadLocations, loadProps |
| **promptHistoryStore** | - | loadHistory, savePrompt |
| **searchStore** | - | search across entities |
| **templateStore** | - | loadTemplates, applyTemplate |
| **psdLinkStore** | linkedNodes | sendToPhotoshop, unlinkNode |
| **radioPlayStore** | - | generate audio from scenes |
