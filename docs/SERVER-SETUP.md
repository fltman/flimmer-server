<!-- Generated from Flimmer's app repository: Packages/SparkKit/Sources/SparkKit/Resources/server-setup.md, with the versions, digests and sums of Resources/requirements.json. Do not edit it here: change the source and write it again (Packages/SparkKit/Tests/SparkKitTests/ServerGuideExportTests.swift says how). -->

# Setting up a Flimmer server

Flimmer has two modes. **Work on This Mac** (local mode) is for one person and needs nothing
installed: everything it runs comes with Flimmer.app. **A Flimmer server** (server mode) is for
working together: accounts, workspaces and projects on one computer that everybody's Flimmer
connects to. Nobody hosts one for you: the user runs their own, on a Mac, a Linux computer or a
VPS. This guide sets one up, with a check after every step and the answer to expect.

## First: do you need a server?

Ask the user: **"Do you need to work together with other people (members, roles, live cursors,
team chat, client links)?"**

- **No:** say "Use Work on This Mac. Nothing to install." and stop here. Nothing else in this
  guide applies.
- **Yes:** go on.

## Rules for an agent

1. Run no command without the user's yes for each step that changes the machine.
2. No `curl … | sh`, and `sudo` only where the step says why.
3. Never open the database port to the outside.
4. Never print secrets.
5. Ask before anything that costs money, for example a VPS or a domain.

A check (a command that only reads) may be run when the user has said yes to its step. Every
download in this guide is named with its source and its sum or digest: show them to the user
before anything is fetched, and compare the sum after.

## From Work on This Mac to a server: the project package

Projects made with Work on This Mac stay on that Mac. To move one, the user exports it there
(**Arkiv › Exportera projekt…**, File › Export Project…: a `.flimmerproject` file), connects
Flimmer to the server, and imports it (**Arkiv › Importera projekt…**). The import makes a new
project with new ids, owned by whoever imports it; nothing on the server is written over.

The package carries the project: its stories, scenes, shots, clips and takes, the assets with
their details, the canvas, the screenplays, the timeline, and every picture, film and sound they
use. **It does not carry:** members and every other person, comments, team chat, client links
(share links), API keys and every other setting, the trash, the generation history, the
providers' ids and addresses, script versions and branches, and the library (characters,
locations, props). The package's manifest counts what was left out.

**ElevenLabs:** its key is in the Mac's keychain and never goes into a package, and a server
offers no ElevenLabs voices. Sound already made with ElevenLabs goes with the project as media.

## How safe Work on This Mac's database is

Work on This Mac keeps its database in PGlite (PostgreSQL in WebAssembly), inside Flimmer's own
helper process. **PGlite promises nothing about fsync.** Its documentation describes only the
option `relaxedDurability` (https://pglite.dev/docs/api), says of its Node file system only that
it "uses the Node.js file system API to implement a VFS" (https://pglite.dev/docs/filesystems),
and says nothing about durability elsewhere (https://pglite.dev/docs/about); the version Flimmer
uses has no fsync for files at all. A change is in the Mac's memory when Flimmer says it is
saved, and reaches the disk when macOS writes it there.

What was measured (one large made-up project: 200 scenes, 5,000 shots, 5,000 assets, 5,000 sound
clips, 20,000 canvas nodes, 20 screenplays; on a disk image):

- **A crash of Flimmer or its helper lost nothing that was saved.** 30 of 30 forced crashes
  (`SIGKILL` in the middle of 100 simultaneous writes, five of them killed again while starting
  after the crash) opened cleanly, with every confirmed change there, unconfirmed ones gone or
  whole, and no damage found by PostgreSQL's own checks (amcheck). None needed a backup.
- **A power cut or a kernel panic was not tried**; it cannot be with this setup. Without fsync it
  can leave the database damaged. That is what the automatic backups are for: every five minutes
  when something changed, and when Flimmer quits.
- A start took about a second (about five the very first time), and the helper used 0.2–0.9 GB
  of memory. A backup of that project took about 2 seconds and 26 MB; a restore took about 5
  seconds, and worked for a database that did not open, a damaged page, a missing data folder
  and a damaged newest backup (the one before it was used).
- A damaged page does not stop the database from opening: Flimmer found out only when it read
  that page (fixed since: see below).

What the measurement found, fixed since (2026-11-20):

- **What was written before a crash is backed up soon after the next start.** Flimmer now notes
  on disk that a backup is needed when the first change after a backup is made, and a start
  that finds the note takes a backup within five minutes. (Before, the count was in memory
  only: after a crash, those changes went into a backup only once something new was written.)
- **A new shot always has its clip.** The shot and its default clip are now written in one
  transaction. (Before, a crash between the two left a shot without its clip, twice in the 20
  crashes; the shot had not been confirmed.)
- **A damaged page is found when Flimmer starts.** Before the database is used, Flimmer reads
  every page of every table (about 70 ms for that project). A table that cannot be read stops
  the start: Flimmer says that part of the database is damaged and offers the newest intact
  backup. (Before, it opened as usual, and the damage came at the first read of that page.) It
  does not read indexes, or a row whose page looks whole.
- **A damaged backup is marked and never offered.** Every backup has its length and sha256
  beside it, and Flimmer reads the whole copy against them whenever it lists the backups. One
  that was cut short or changed on disk is listed as damaged, is not offered for restoring, and
  a restore skips it. (Before, a backup cut to half its length was listed like the others.)

For work that must survive a power cut without going back to the last backup, use a Flimmer
server: PostgreSQL there asks the system to write every change to disk before it confirms it.

## Choose the way

| | A Mac | A Linux computer | A VPS |
|---|---|---|---|
| Database | Postgres.app, or Docker Desktop with only the database in Docker | in `compose.production.yml` | as Linux |
| The server | on the Mac, with Node.js and ffmpeg | in its own container | as Linux |
| HTTPS | Caddy from its tarball, checked with SHA-512 | Caddy in the same compose file | as Linux, with a domain |
| Open to the network | 80 and 443 (Caddy) | 80 and 443 (Caddy) | 80 and 443, and SSH for the user |

On Linux and on a VPS everything runs in `compose.production.yml`, in the server's repository:
the database, the server in a container of its own, and Caddy, on a network of their own. Only
Caddy publishes ports, 80 and 443; the database and the server publish none.

**A VPS** is rented from a VPS provider, and its domain from a domain registrar. Both cost
money: ask the user before anything is bought, and let the user choose. Use a current Ubuntu LTS
or Debian. SSH: keys only, password sign-in off, and preferably only from the user's own
address; the provider's console is the way in if SSH is lost.

## Fixed versions

The versions this guide is written for. Flimmer's register (`GET /api/v1/requirements` in
Flimmer's agent API; the section "What Flimmer may need installed") has each one's source,
licence, sum or digest, where it goes and how it is removed.

- **Node.js 26.13.1** (LTS). On a Mac `node-v26.13.1-darwin-arm64.tar.xz`, sha256
  `af6202f5370a3a5209e85dc543758dfd9f44c8726626a236730cd603a67a8559`. In the server's container the official image
  `node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc`, of which only node and npm are taken.
- **PostgreSQL 16.16**: `postgres:16.16-alpine@sha256:1d5b02d3a9941fbd52437db4107f8c52d6297dac553ca1e5c299ebb3756b4857`, or Postgres.app with PostgreSQL
  16 on a Mac. PostgreSQL 17 and 18 are not tried.
- **Caddy 2.11.9**: `caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0`, or on a Mac `caddy_2.11.9_mac_arm64.tar.gz`, SHA-512
  `166a8fdd183dc597ebe3a12d71e2e8eb313ab673ae8d3e286cb92bb0078d04233c23347543f7d7e8285b44136416e6718b0d106afe973de8ede4d81b6809c6bb` (Caddy publishes SHA-512, not sha256).
- **ffmpeg 8.0 or later**, with ffprobe. The server's container has Ubuntu 26.04's.
- **Docker Desktop 4.27.0 or later**, on a Mac and only for its Docker way. Its
  licence asks larger organizations for a paid subscription: say so.

## The secrets

The server needs `JWT_SECRET`, `JWT_REFRESH_SECRET` and its database; this guide also sets
`SETTINGS_ENCRYPTION_KEY`, which encrypts the API keys that workspaces store. They are made on
the user's machine with `openssl rand`, written to `.env` in the repository's root folder with
mode 600, and never printed, not even in a check. In the repository's root folder:

```sh
( umask 077
  pg=$(openssl rand -hex 24)
  {
    echo "POSTGRES_PASSWORD=$pg"
    echo "DATABASE_URL=postgresql://flimmer:$pg@127.0.0.1:5432/flimmer"
    echo "JWT_SECRET=$(openssl rand -hex 32)"
    echo "JWT_REFRESH_SECRET=$(openssl rand -hex 32)"
    echo "SETTINGS_ENCRYPTION_KEY=$(openssl rand -base64 32)"
  } > .env
  chmod 600 .env )
```

Then the settings that are not secret, with the user's own domain and the address of the
server's administrator:

```sh
cat >> .env <<'END'
NODE_ENV=production
HOST=127.0.0.1
TRUST_PROXY=loopback
FLIMMER_DOMAIN=flimmer.example.com
FLIMMER_TLS=
PUBLIC_URL=https://flimmer.example.com
SERVER_ADMIN_EMAILS=admin@example.com
END
```

`FLIMMER_TLS` is what Caddy does for the certificate. **Empty with a real domain:** Caddy gets
one from Let's Encrypt. **Without a domain, and only for a trial:** `FLIMMER_TLS=tls internal`,
with a name of the user's own in `FLIMMER_DOMAIN` and `PUBLIC_URL`. Caddy then signs with its
own authority, which no client trusts until its user chooses to (the agent never changes a
keychain or a trust setting); never for a server that others use.

Check: `stat -c %a .env` (Linux) or `stat -f %Lp .env` (Mac) → `600`; `cut -d= -f1 .env` → the
names only, one a line: `POSTGRES_PASSWORD`, `DATABASE_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET`,
`SETTINGS_ENCRYPTION_KEY`, `NODE_ENV`, `HOST`, `TRUST_PROXY`, `FLIMMER_DOMAIN`, `FLIMMER_TLS`,
`PUBLIC_URL`, `SERVER_ADMIN_EMAILS`. Never `cat .env`. In compose, the container's own `HOST`, `TRUST_PROXY`
and `DATABASE_URL` replace the file's (`compose.production.yml`).

- With `NODE_ENV=production` the server does not start with a development password of the
  repository's `docker-compose.yml`, a known placeholder in a secret, a JWT secret shorter than
  32 bytes, the same value for `JWT_SECRET` and `JWT_REFRESH_SECRET`, or a
  `SETTINGS_ENCRYPTION_KEY` that is not 32 bytes: it names the variable, never the value. The
  lines above make 64 characters for each JWT secret and 32 bytes for the key. Never copy a
  value from `docker-compose.yml` or `.env.example` into `.env`.
- **`SETTINGS_ENCRYPTION_KEY` must never be in the same copy as a database backup**: a dump
  without the key gives nobody the stored keys; with it, it does. A changed or lost key makes
  the stored keys unreadable (they are entered again); a changed JWT secret signs everybody out.
- Optional, in the same file: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM`
  (needed when `SMTP_HOST` is set) for password reset mails; `OPENROUTER_API_KEY` for the
  Copilot, the screenplay tools and image descriptions. `.env.example` describes every variable.
  A key comes from the user; never read one out of another file.

## Linux or a VPS: everything in compose

In a terminal on that computer, as a user that is not root and is in the `docker` group.

### 1. The tools

```sh
docker version --format '{{.Server.Version}}'
docker compose version
git --version
openssl version
dpkg --print-architecture
```

Expect: a Docker Engine version; `Docker Compose version v2.24.0` or later; any git and openssl;
`arm64`. **Only arm64 for now:** the server's image checks two prebuilt binaries against sums
read on arm64 (step 6), and on any other architecture, `amd64` included (most VPSs), its build
stops at that check. Say so to the user before anything else is done; an arm64 VPS (Ampere,
Graviton) or computer works.
Docker Engine comes from the distribution's or Docker's signed package repository, never from a
script off the web: `sudo apt install docker.io docker-compose-v2` on Ubuntu (sudo: it installs
system packages).

### 2. The server's code

The repository has no release tags yet. Choose the commit with the user (the newest on `main`,
or the one they name), write it down, and check out exactly that one:

```sh
git clone https://github.com/fltman/flimmer-server flimmer-server
cd flimmer-server
git checkout <commit>
git rev-parse HEAD
```

Check: `git rev-parse HEAD` → the commit written down. Everything below runs in `flimmer-server`.

### 3. The secrets

As in "The secrets" above. Check: `600`, and the names only.

### 4. The domain

The domain's A record (and AAAA, with IPv6) points at this computer's public address, and ports
80 and 443 reach it: Let's Encrypt needs both before Caddy gets a certificate. Check:
`getent hosts flimmer.example.com` → this computer's public address. No domain, for a trial
only: `FLIMMER_TLS=tls internal` in `.env` ("The secrets"), and no step here.

### 5. The database

Compose gives the database, the server and Caddy a network of their own, `172.29.89.0/24`, with
Caddy at `172.29.89.10`. First see that no network on this computer has those addresses (both
commands only read):

```sh
docker network inspect --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}' $(docker network ls -q)
ip -4 route
```

Expect: no subnet that holds `172.29.89.0/24` or lies inside it (`172.29.0.0/16` and
`172.16.0.0/12` hold it; Docker's own `bridge`, usually `172.17.0.0/16`, does not), and no route
to `172.29.89.`…. When one does, `up` would stop with `Pool overlaps with other one on this
address space`. Then choose, with the user, another private /24 that no line above has, for
example `172.30.89.0/24`, and write its first three numbers in `.env`:

```sh
echo 'FLIMMER_SUBNET=172.30.89' >> .env
```

That one variable gives the network (`FLIMMER_SUBNET.0/24`), Caddy's fixed address
(`FLIMMER_SUBNET.10`) and the server's `TRUST_PROXY`, so the three always agree; nothing else
is changed. Its name is then on the list of `cut -d= -f1 .env` too. To change it after the
containers were made: `docker compose -f compose.production.yml down` (without `-v`: the
database and the uploads stay) and `up` again. Then:

```sh
docker compose -f compose.production.yml up -d postgres
```

The first time, this fetches `postgres:16.16-alpine@sha256:1d5b02d3a9941fbd52437db4107f8c52d6297dac553ca1e5c299ebb3756b4857`. Check:

```sh
docker compose -f compose.production.yml exec postgres pg_isready -U flimmer -d flimmer
docker compose -f compose.production.yml exec postgres psql -U flimmer -tAc 'show server_version'
docker compose -f compose.production.yml port postgres 5432
```

Expect: `/run/postgresql:5432 - accepting connections` (the image's socket folder);
`16.16`; and for the port `:0` or nothing (some Compose versions say
`no port 5432/tcp for container …` instead): the database publishes no port on this computer and
is reached on the compose network only. Not `ss -ltn | grep 5432`: that also finds another
PostgreSQL on this computer, which is not Flimmer's.

### 6. The server's image

`server/Dockerfile.production` builds it: node and npm from the Node image, on `ubuntu:26.04`
for its ffmpeg 8; `npm ci` checked against `server/package-lock.json`; the build; then only the
production dependencies, run by a user of its own. First its Node image:

```sh
grep '^ARG NODE_IMAGE=' server/Dockerfile.production
```

Expect: `ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc`. When it says anything else, stop and tell the user:
the server's code is not the version this guide is written for. Then:

```sh
docker compose -f compose.production.yml build server
```

This fetches the Node and Ubuntu images; Ubuntu's ffmpeg and the packages it needs, from Ubuntu's
signed archive (apt checks its signature): `archive.ubuntu.com` (resolute, -updates, -backports)
and `security.ubuntu.com` (resolute-security), also on arm64; the server's npm packages
(sharp's binaries among them, checked by the lock file); and the prebuilt binaries of canvas
and bcrypt, which their install scripts fetch from GitHub and the lock file does not check. Their sources publish no sum for them (bcrypt's archive goes straight into tar, so not
even its sum can be read), so right after `npm ci` the build compares the two installed files,
`bcrypt_lib.node` and `canvas.node`, with sha256 sums in `server/scripts/check-native-sums.sh`.
**Those sums are our own observation** of a build on arm64 (2026-11-20), not the sources': they
say the files are the same as then. Expect, in the build's output:
`check-native-sums: bcrypt/lib/binding/napi-v3/bcrypt_lib.node ok (linux/arm64)` and the same
for `canvas/build/Release/canvas.node`. A line `… has sha256 …, not …` or `… is missing` stops
the build: stop, and tell the user. On another architecture the build stops with `the sha256 of
bcrypt's and canvas's prebuilt binaries is not fixed for linux/amd64`: that is the check doing
its job, not a fault to work around; never edit the sums. Check:

```sh
docker compose -f compose.production.yml run --rm --no-deps server node --version
docker compose -f compose.production.yml run --rm --no-deps server ffmpeg -hide_banner -version
docker compose -f compose.production.yml run --rm --no-deps server node -e "require('bcrypt'); require('canvas'); require('sharp'); console.log('native ok')"
```

Expect: `v26.13.1`; a first line `ffmpeg version 8.`… (or later); `native ok`.

### 7. The schema

```sh
docker compose -f compose.production.yml run --rm server npm run db:migrate
```

Expect the first time `Schema 0 → N: 0001_init, …`, where N is the number of the newest file in
`server/migrations/`; run again, `Schema is up to date (version N).` Never `db:push` on a
server: it changes tables without a version, and the server then refuses the database.

### 8. The first administrator

```sh
docker compose -f compose.production.yml run --rm server npm run user:create -- --email admin@example.com --name "Admin Name" --server-admin
```

The address is the one in `SERVER_ADMIN_EMAILS`. **The user types the password** at the prompt,
twice, and nothing shows. Never type it for them, and never put it in the command. Expect:
`Made the account admin@example.com (the server administrator: SERVER_ADMIN_EMAILS), with the
workspace "…".` and exit status 0. More in "Accounts, registration and invites" below.

### 9. Start

```sh
docker compose -f compose.production.yml up -d
docker compose -f compose.production.yml ps
```

Expect: `postgres`, `server` (healthy) and `caddy` running. In the column `PORTS` only `caddy`
has published ports, the ones with an arrow: `0.0.0.0:80->80/tcp`, `0.0.0.0:443->443/tcp`.
`postgres` shows `5432/tcp` and `server` `3001/tcp` without an arrow: those ports are only
exposed, on the compose network, and published nowhere on this computer. Check that only Caddy
is published:

```sh
docker compose -f compose.production.yml port caddy 443
docker compose -f compose.production.yml port server 3001
docker compose -f compose.production.yml port postgres 5432
```

Expect: `0.0.0.0:443` for `caddy` (and `[::]:443` with IPv6); `:0` or nothing for `server` and
`postgres`, as in step 5. Then, through Caddy:

```sh
curl -sS https://flimmer.example.com/health
curl -sS https://flimmer.example.com/health/ready
```

Expect: `{"status":"ok","name":"flimmer-server","version":"…","mode":"server","timestamp":"…"}`
(`/health` is the process, and never asks the database) and `{"db":"ok"}` (`/health/ready`
asks the database; `503` with `"code":"db_unavailable"` when it does not answer). Without a
certificate yet, `docker compose -f compose.production.yml logs caddy` says why.

### 10. The client's real address

As in "Behind Caddy: the client's real address" below. In compose, `TRUST_PROXY` is Caddy's
fixed address on the compose network, `172.29.89.10` (`FLIMMER_SUBNET.10` when step 5 set
another network), set in `compose.production.yml`.

### 11. The firewall

```sh
sudo ufw default deny incoming
sudo ufw allow from <the user's address> to any port 22 proto tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status
```

sudo: the firewall is the system's. Allow SSH before `enable`, and keep the SSH session open
until a second one has signed in. Expect: `Status: active`, with only 22 (from that address), 80
and 443. Ports that Docker publishes go past ufw, which is why only Caddy publishes any. Check
from another computer: `nc -zv -w 3 flimmer.example.com 5432` → refused, or timed out.

## A Mac

The server runs on the Mac itself, as the user who is signed in, never as root.

### 1. The tools

Node.js 26.13.1 from nodejs.org, checked with its sum:

```sh
mkdir -p ~/flimmer && cd ~/flimmer
curl -fLO https://nodejs.org/dist/v26.13.1/node-v26.13.1-darwin-arm64.tar.xz
shasum -a 256 node-v26.13.1-darwin-arm64.tar.xz
```

Expect: `af6202f5370a3a5209e85dc543758dfd9f44c8726626a236730cd603a67a8559  node-v26.13.1-darwin-arm64.tar.xz`. Anything else: stop, and delete
the file. Then:

```sh
tar -xJf node-v26.13.1-darwin-arm64.tar.xz
export PATH="$HOME/flimmer/node-v26.13.1-darwin-arm64/bin:$PATH"
node --version
```

Expect: `v26.13.1`. ffmpeg 8.0 or later, with ffprobe: `brew install ffmpeg` (Homebrew's build,
GPL), or a static build for macOS linked from https://ffmpeg.org/download.html (check its sum as
its page gives it). What the server uses of it: an H.264 encoder (`libx264`, or
`h264_videotoolbox` on a Mac) and an AAC encoder (`aac`, or `aac_at` on a Mac) for MP4 renders;
`prores_ks` and `pcm_s16le` for ProRes and WAV; `png` for video thumbnails; ffmpeg 8's `scale`
with colour management, which brings HDR clips to SDR (an older ffmpeg leaves them untouched);
and the bitstream filters `setts` and `noise`, which end a film's sound on its last frame. Check:

```sh
ffmpeg -hide_banner -version | head -1
ffprobe -hide_banner -version | head -1
ffmpeg -hide_banner -encoders | grep -wE 'libx264|h264_videotoolbox|aac|aac_at|prores_ks|pcm_s16le|png'
ffmpeg -hide_banner -bsfs | grep -xE 'setts|noise'
```

Expect: `ffmpeg version 8.`… (or later) and `ffprobe version 8.`…; among the encoders at least
one H.264 encoder, one AAC encoder, `prores_ks`, `pcm_s16le` and `png`; and `noise` and `setts`.
Without an H.264 or AAC encoder the server still runs, and a render that needs one answers
`missing_encoder`.

### 2. The server's code and the secrets

As steps 2 and 3 of the Linux way, with the repository in `~/flimmer-server`.

### 3. The database, with Postgres.app

Postgres.app with PostgreSQL 16 from https://postgresapp.com/downloads.html (the
file the register's entry `postgres-app` names): drag it to Applications, open it, press
**Initialize**. Show the user its Team ID, which is not published:
`codesign -dv --verbose=2 /Applications/Postgres.app 2>&1 | grep TeamIdentifier`. Then the
database's user, with the password from `.env` and without printing it, in the repository's
root folder:

```sh
( set -a; . ./.env; set +a
  printf '%s\n' '\getenv pw POSTGRES_PASSWORD' "create role flimmer login password :'pw';" 'create database flimmer owner flimmer;' \
    | /Applications/Postgres.app/Contents/Versions/16/bin/psql -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 )
```

Expect: `CREATE ROLE` and `CREATE DATABASE`. Check: `lsof -nP -iTCP:5432 -sTCP:LISTEN` → only
`127.0.0.1:5432` and `[::1]:5432`.

### 3, the other way. The database, with Docker Desktop

```sh
docker compose -f compose.production.yml -f compose.mac.yml up -d postgres
```

`compose.mac.yml` publishes the database on the Mac's loopback, and nowhere else. Check:
`docker compose -f compose.production.yml -f compose.mac.yml exec postgres pg_isready -U flimmer -d flimmer`
→ `accepting connections`; `lsof -nP -iTCP:5432 -sTCP:LISTEN` → only `127.0.0.1:5432`.

### 4. Install and build

```sh
cd server
npm ci
npm run build
```

This fetches the server's npm packages (checked against `package-lock.json`) and the prebuilt
binaries of canvas and bcrypt, which nothing checks on a Mac: no sums for darwin-arm64 are read
(say so to the user). Check: `ls dist/index.js dist/cli/migrate.js` → both;
`node -e "require('bcrypt'); require('canvas'); require('sharp'); console.log('native ok')"` →
`native ok`.

### 5. The schema and the first administrator

In `server`: `npm run db:migrate`, with the answers of step 7 of the Linux way. Then
`npm run user:create -- --email admin@example.com --name "Admin Name" --server-admin`, where the
user types the password, as in step 8.

### 6. Start, with launchd

`~/Library/LaunchAgents/local.flimmer.server.plist`, with the user's own paths in place of
`/Users/me`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.flimmer.server</string>
  <key>ProgramArguments</key>
  <array><string>/Users/me/flimmer/node-v26.13.1-darwin-arm64/bin/node</string><string>dist/index.js</string></array>
  <key>WorkingDirectory</key><string>/Users/me/flimmer-server/server</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/me/flimmer/server.log</string>
  <key>StandardErrorPath</key><string>/Users/me/flimmer/server.log</string>
</dict>
</plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.flimmer.server.plist
```

It runs while the user is signed in to the Mac, and reads `.env` in the repository's root
folder. Check:

```sh
grep 'running on' ~/flimmer/server.log
curl -sS http://127.0.0.1:3001/health
curl -sS http://127.0.0.1:3001/health/ready
lsof -nP -iTCP:3001 -sTCP:LISTEN
```

Expect: `Flimmer server 1.0.0 running on http://127.0.0.1:3001`; the `/health` answer with
`"mode":"server"`; `{"db":"ok"}`; only `127.0.0.1:3001`.

### 7. Caddy

From Caddy's own releases, checked with its SHA-512:

```sh
cd ~/flimmer
curl -fLO https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_mac_arm64.tar.gz
curl -fLO https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_checksums.txt
shasum -a 512 caddy_2.11.9_mac_arm64.tar.gz
grep ' caddy_2.11.9_mac_arm64.tar.gz$' caddy_2.11.9_checksums.txt
```

Expect, both times: `166a8fdd183dc597ebe3a12d71e2e8eb313ab673ae8d3e286cb92bb0078d04233c23347543f7d7e8285b44136416e6718b0d106afe973de8ede4d81b6809c6bb`. Anything else: stop, and delete the files.
Then `mkdir caddy && tar -xzf caddy_2.11.9_mac_arm64.tar.gz -C caddy && ./caddy/caddy version` →
`v2.11.9` …. Never remove a quarantine flag and never turn Gatekeeper off: fetched
with curl the file has no such flag, and the SHA-512 is its check.

Run it with launchd too: `~/Library/LaunchAgents/local.flimmer.caddy.plist`, as the server's,
with `ProgramArguments` `/Users/me/flimmer/caddy/caddy`, `run`, `--config`,
`/Users/me/flimmer-server/Caddyfile`, `--adapter`, `caddyfile`, and `EnvironmentVariables`
`FLIMMER_DOMAIN` (the domain), `FLIMMER_UPSTREAM` `127.0.0.1:3001` and, without a real domain,
`FLIMMER_TLS` `tls internal`. The repository's `Caddyfile` sets `skip_install_trust`: Caddy never
puts its own authority into the Mac's keychain. With `tls internal`, every client Mac has to
trust Caddy's authority; that is the user's own choice, and the agent never changes a keychain
or a trust setting. A real domain needs its A record pointing at the studio and ports 80 and 443
forwarded to the Mac by the user's router. Check: `curl -sS https://flimmer.example.com/health`
→ the `/health` answer.

## Behind Caddy: the client's real address

The server counts sign-in, registration and share link password attempts per sender. Behind
Caddy every request comes from Caddy, unless the server is told to believe the address that
Caddy passes on: `TRUST_PROXY=loopback` on a Mac (Caddy on the same machine; with
`HOST=127.0.0.1` and no `TRUST_PROXY` the server does not start), Caddy's own address in
compose. Never `TRUST_PROXY=true`. Check, **from another computer** than the server:

```sh
curl -sS https://flimmer.example.com/health/client
curl -sS -H 'X-Forwarded-For: 203.0.113.9' https://flimmer.example.com/health/client
```

Expect, both times: `{"address":"…"}` with that computer's own address as the server sees it,
never `127.0.0.1`, `::1` or Caddy's `172.29.89.10` (or `FLIMMER_SUBNET.10`), and not `203.0.113.9`: a header the client
sends is not believed, because Caddy sets the address itself.

**The counters are in the server's memory:** a restart empties them, and two server processes
count apart. Run one server process.

## Accounts, registration and invites

- **The first administrator** is made on the server with `npm run user:create`, as above. An
  address in `SERVER_ADMIN_EMAILS` can never be registered through the API.
- **Registration is closed** (`REGISTRATION=closed`, the default with `NODE_ENV=production`).
  Check, from another computer:
  `curl -sS -X POST https://flimmer.example.com/api/auth/register -H 'Content-Type: application/json' -d '{"email":"nobody@example.invalid","password":"not-a-password","name":"Nobody"}'`
  → `"code":"registration_closed"` (status 403), and no account is made. Never set
  `REGISTRATION=open` on a server that others can reach.
- **Invites replace open registration.** A workspace's owner or administrator makes an invite
  link in Flimmer (**Workspace Settings › Members › Invite…**): for one person, as editor or
  viewer, once, within 7 days. Invite links are not for agents: never make, ask for or open
  one, even on a test server you set up yourself. More accounts by hand: `npm run user:create`
  again, without `--server-admin`.
- **Roles:** workspace owner, admin, editor and viewer; project owner, editor and viewer. What
  each may do: the manual's chapter "Workspace and account", section **Roles**, and the server's
  README, section **Roles**.

## Backups

Every night, the database first and the uploads after it, on a schedule: a systemd timer or
cron on Linux, launchd on a Mac. Keep 7 daily and 4 weekly copies, and never run `purge:*` while
a backup runs. The backups are as private as the server: their folder is the backing-up user's
own, mode 700, and every file in it mode 600. Make the folder once:

```sh
install -d -m 700 /srv/flimmer-backups
```

When `/srv` belongs to root, the user makes it instead with
`sudo install -d -m 700 -o "$(id -un)" /srv/flimmer-backups` (sudo: `/srv` is the system's). Then
every backup, with `umask 077` first so that what is written is 600. The compose way, in
`flimmer-server`:

```sh
( umask 077
  day=$(date +%F)
  docker compose -f compose.production.yml exec -T postgres pg_dump -U flimmer -Fc flimmer > /srv/flimmer-backups/flimmer-db-$day.dump
  docker compose -f compose.production.yml exec -T server tar czf - -C /app/server uploads > /srv/flimmer-backups/flimmer-uploads-$day.tgz )
```

On a Mac, in the repository's root folder, with Postgres.app's `pg_dump` (or the compose
command above, with `-f compose.mac.yml` added), and the folder made once with
`install -d -m 700 ~/flimmer-backups`:

```sh
( umask 077
  set -a; . ./.env; set +a
  PGPASSWORD="$POSTGRES_PASSWORD" /Applications/Postgres.app/Contents/Versions/16/bin/pg_dump -h 127.0.0.1 -U flimmer -Fc flimmer > ~/flimmer-backups/flimmer-db-$(date +%F).dump
  tar czf ~/flimmer-backups/flimmer-uploads-$(date +%F).tgz -C server uploads )
```

The scheduled job runs the same lines, `umask 077` included. Check, after the first backup:

```sh
stat -c '%a %U %n' /srv/flimmer-backups /srv/flimmer-backups/*
```

Expect: `700` and the backing-up user for the folder, `600` for every file, and no other number
(on a Mac: `stat -f '%Lp %Su %N' ~/flimmer-backups ~/flimmer-backups/*`). A file with `644` was
written without `umask 077`: `chmod 600` it, and put the `umask` into the job.

**Never in the same copy as the dumps:** `.env` (the JWT secrets, `SETTINGS_ENCRYPTION_KEY`, the
server's provider keys, `SMTP_PASS`) and Caddy's data (the `caddy_data` volume, or
`~/Library/Application Support/Caddy` on a Mac: the private keys of the certificates and of
Caddy's own authority). Keep a copy of `.env` somewhere else, as safe as the server. A dump has
the share links' tokens as they are: keep the dumps as private as the server, and if one gets
out, revoke the links (**Revoke All Links…** in the workspace's settings).

**Try a restore** once a month and after every update, into a database of its own. The compose
way:

```sh
docker compose -f compose.production.yml exec -T postgres createdb -U flimmer flimmer_restore
docker compose -f compose.production.yml exec -T postgres pg_restore -U flimmer -d flimmer_restore --no-owner < /srv/flimmer-backups/flimmer-db-<day>.dump
mkdir restore-test && tar xzf /srv/flimmer-backups/flimmer-uploads-<day>.tgz -C restore-test
FLIMMER_DATABASE=flimmer_restore docker compose -f compose.production.yml run --rm --no-deps \
  -v "$PWD/restore-test/uploads:/restore/uploads:ro" -e UPLOADS_DIR=/restore/uploads server npm run media:check
echo "status $?"
```

Expect: the counts per project and `status 0` (`3`: files are missing; `1`: the check failed).
Then remove the trial: `docker compose -f compose.production.yml exec -T postgres dropdb -U
flimmer flimmer_restore` and `rm -r restore-test`. On a Mac the same with Postgres.app's
`createdb -h 127.0.0.1 -O flimmer flimmer_restore` and `pg_restore -h 127.0.0.1 -U flimmer`, and
`npm run media:check` in `server` with `DATABASE_URL` naming `flimmer_restore` and `UPLOADS_DIR`
the unpacked folder, both set in a subshell from `.env`, so that nothing is printed.

## Updating

Back up first, and try that restore. Write down the commit that runs now (`git rev-parse HEAD`).
The compose way:

```sh
git fetch
git checkout <new commit>
docker compose -f compose.production.yml build server
docker compose -f compose.production.yml run --rm server npm run db:migrate
docker compose -f compose.production.yml up -d server
```

On a Mac: `git fetch && git checkout <new commit>`, then in `server` `npm ci && npm run build &&
npm run db:migrate`, and `launchctl kickstart -k gui/$(id -u)/local.flimmer.server`. Check:
`/health` → the new `"version"`, and `/health/ready` → `{"db":"ok"}`.

**The schema check:** the server reads the database's schema version when it starts. Older, or
none (a database built with `db:push`), and not migrated: it does not start, and names the
command. In compose (`compose.production.yml` sets `FLIMMER_DEPLOYMENT=compose` for it) that is
`docker compose -f compose.production.yml run --rm server npm run db:migrate`, in the
repository's root folder; on a Mac, `cd server && npm run db:migrate`. Newer than the server:
`database schema N is newer than this server (M); restore the dump or update`.

**Going back:** there are no down migrations. Go back from the dump taken before the update,
with the user's yes, and only with a dump whose restore was tried: stop the server, drop the
database and make it again, restore the dump, check out the commit written down, build, start.
The compose way:

```sh
docker compose -f compose.production.yml stop server
docker compose -f compose.production.yml exec -T postgres dropdb -U flimmer flimmer
docker compose -f compose.production.yml exec -T postgres createdb -U flimmer flimmer
docker compose -f compose.production.yml exec -T postgres pg_restore -U flimmer -d flimmer --no-owner < /srv/flimmer-backups/flimmer-db-<before>.dump
git checkout <the commit written down>
docker compose -f compose.production.yml build server
docker compose -f compose.production.yml up -d server
```

On a Mac: `launchctl bootout gui/$(id -u)/local.flimmer.server`, Postgres.app's `dropdb` and
`createdb -O flimmer flimmer`, `pg_restore -h 127.0.0.1 -U flimmer -d flimmer --no-owner`, the
old commit, `npm ci && npm run build` in `server`, and `launchctl bootstrap` as in step 6.

## Connecting the app

In Flimmer: **Flimmer › Settings… › Way of Working › Connect to a Server**, the address
`https://flimmer.example.com` on the sign-in card (or under the **Server** tab), and the
administrator's account. Flimmer needs server version 1.0.0 or later. Check, with Flimmer's
agent API: `GET /api/v1/status` → `"mode":"server"`, `"serverURL":"https://flimmer.example.com"`
and `"signedIn":true`.

- **The API keys belong to the workspace** in server mode: **Workspace Settings › API Keys**,
  added there by its owner or an administrator. `providerKeys` in `GET /api/v1/status` is the
  open workspace's.
- **ElevenLabs is not offered in server mode**: its key is personal, and its voices are only in
  Work on This Mac.
- **Automatic image analysis** is off unless the server's `.env` has
  `AUTO_ANALYZE_UPLOADS=true`. It runs on the server's own key (`OPENROUTER_API_KEY`); a
  workspace's own key only when its owner or an administrator chooses so in its settings. Every
  new image then costs money, at a price not known before. Turn it on only when the user asks
  for it, knowing that.
