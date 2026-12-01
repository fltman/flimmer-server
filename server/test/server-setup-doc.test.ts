/**
 * docs/SERVER-SETUP.md, "Setting up a Flimmer server", agrees with this server.
 *
 * The text is GENERATED from the app repository (the Flimmer app's repository,
 * Packages/SparkKit/Sources/SparkKit/Resources/server-setup.md, with the versions of its
 * register), and the app's ServerGuideExportTests fails when this copy differs from that source,
 * whichever side changed. This test is the server's half: what the guide says about the server
 * is what the server does (its required variables, its scripts, its answers, the images and the
 * proxy address of compose.production.yml), so a change here that the guide does not follow
 * fails here, and the guide is then changed at its source and written again.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REQUIRED_VARS } from '../src/lib/env-check.js';
import { healthBody } from '../src/lib/server-info.js';
import { schemaVersionProblem } from '../src/db/migrate.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => fs.readFileSync(path.join(REPO, file), 'utf8');
const DOC = read('docs/SERVER-SETUP.md');
const COMPOSE = read('compose.production.yml');
const DOCKERFILE = read('server/Dockerfile.production');

/** The text of the guide's section under `## <title>`, to the next `## `. */
function section(title: string): string {
  const start = DOC.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `the guide has no section "${title}"`);
  const end = DOC.indexOf('\n## ', start + 4);
  return DOC.slice(start, end < 0 ? undefined : end);
}

/** Whether the guide has `words`, wrapped over lines anywhere between them. */
function says(words: string): boolean {
  const pattern = words.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  return new RegExp(pattern).test(DOC);
}

/** The guide's code blocks: what an agent runs. */
const codeBlocks = () => [...DOC.matchAll(/^```[a-z]*\n([\s\S]*?)^```$/gm)].map((m) => m[1]);

test('the guide says where it comes from: generated from the app repository, not edited here', () => {
  const first = DOC.split('\n')[0];
  assert.match(first, /^<!-- Generated from Flimmer's app repository: Packages\/SparkKit\/Sources\/SparkKit\/Resources\/server-setup\.md/);
  assert.match(first, /Do not edit it here/);
  assert.match(DOC, /^# Setting up a Flimmer server$/m);
});

test('the guide has none of the development passwords, no pipe into a shell and no open database port', () => {
  for (const word of ['videoproducer_dev', 'minioadmin']) assert.ok(!DOC.includes(word), `the guide names ${word}`);
  const code = codeBlocks().join('\n');
  assert.ok(code.length > 1000, 'the guide has its commands in code blocks');
  assert.ok(!/\|\s*(sudo\s+)?(ba|z)?sh\b/.test(code), 'a command pipes something into a shell');
  assert.ok(!/\bcat\s+\.env\b|\becho\s+"?\$(POSTGRES_PASSWORD|JWT_SECRET|JWT_REFRESH_SECRET|SETTINGS_ENCRYPTION_KEY)\b/.test(code), 'a command prints a secret');
  assert.ok(!/0\.0\.0\.0:5432|["\s-]5432:5432|db:push/.test(code), 'a command publishes the database port or pushes the schema');
  for (const sudo of code.split('\n').filter((l) => /^\s*sudo\b/.test(l))) assert.match(sudo, /^\s*sudo ufw /, `sudo without its reason in the step: ${sudo}`);
});

test('every variable the server requires is in the guide\'s secrets, made with openssl rand, mode 600', () => {
  const secrets = section('The secrets');
  for (const name of [...REQUIRED_VARS, 'SETTINGS_ENCRYPTION_KEY', 'POSTGRES_PASSWORD']) assert.match(secrets, new RegExp(`\\b${name}=`), name);
  assert.match(secrets, /openssl rand -hex 32/);
  assert.match(secrets, /chmod 600 \.env/);
  assert.match(secrets, /cut -d= -f1 \.env/);
  // FLIMMER_TLS is in the Linux way's .env too: empty with a real domain,
  // `tls internal` only for a trial without one.
  assert.match(secrets, /^FLIMMER_TLS=$/m);
  assert.match(secrets, /`FLIMMER_TLS=tls internal`/);
  assert.match(secrets, /\*\*Empty with a real domain:\*\*/);
  assert.match(secrets, /only for a trial/);
  assert.match(secrets, /`FLIMMER_DOMAIN`, `FLIMMER_TLS`,/);
  // Every name compose requires from .env is one the guide writes there.
  const required = [...new Set([...COMPOSE.matchAll(/\$\{([A-Z_]+):\?/g)].map((m) => m[1]))];
  for (const name of required) assert.match(secrets, new RegExp(`\\b${name}=`), `compose needs ${name} from .env`);
});

test('every npm run in the guide is a script of the server, and none needs tsx', () => {
  const pkg = JSON.parse(read('server/package.json'));
  const named = [...new Set([...DOC.matchAll(/npm run ([a-z:-]+)/g)].map((m) => m[1]))];
  assert.ok(named.includes('db:migrate') && named.includes('user:create') && named.includes('media:check'), named.join(', '));
  for (const name of named) {
    assert.ok(pkg.scripts[name], `npm run ${name} is not a script of server/package.json`);
    if (name !== 'build') assert.match(pkg.scripts[name], /^node dist\//, `${name} runs from dist`);
  }
});

test('the answers the guide expects are the server\'s', () => {
  const example = /\{"status":"ok"[^}]*\}/.exec(DOC);
  assert.ok(example, 'the guide shows /health');
  const { testServer: _ignored, ...body } = healthBody() as Record<string, unknown>;
  assert.deepEqual(Object.keys(JSON.parse(example[0])).sort(), Object.keys(body).sort());
  assert.match(DOC, /`\{"db":"ok"\}`/);
  assert.ok(read('server/src/index.ts').includes("app.get('/health/client'"), '/health/client exists');
  assert.match(DOC, /`\{"address":"…"\}`/);
  const newer = schemaVersionProblem(12, 11)!.replace('12', 'N').replace('11', 'M');
  assert.ok(says(newer), `the guide does not quote the server's words: ${newer}`);
  assert.ok(read('server/src/cli/migrate.ts').includes('`Schema is up to date (version ${result.to}).`'));
  assert.ok(says('`Schema is up to date (version N).`'));
  assert.ok(read('server/src/cli/user-create.ts').includes("console.log(`Made the account ${email}${admin ? ' (the server administrator: SERVER_ADMIN_EMAILS)' : ''}, with the workspace"));
  assert.ok(says('Made the account admin@example.com (the server administrator: SERVER_ADMIN_EMAILS), with the workspace'));
  // The words would be found if they were there: the rule's own check.
  assert.ok(!says('database schema N is older than'));
});

test('the images and Caddy\'s address in the guide are those of compose.production.yml', () => {
  const composeImages = [...COMPOSE.matchAll(/^\s+image:\s*(\S+)$/gm)].map((m) => m[1]).sort();
  const docImages = [...new Set([...DOC.matchAll(/\b((?:postgres|caddy):[A-Za-z0-9._-]+@sha256:[0-9a-f]{64})/g)].map((m) => m[1]))].sort();
  assert.deepEqual(docImages, composeImages);
  // TRUST_PROXY is FLIMMER_SUBNET's .10 (compose.production.yml); the guide names the default
  // address, the variable, and how to see which networks are taken before choosing another.
  const written = /TRUST_PROXY: (\S+)/.exec(COMPOSE)![1];
  const fallback = /^\$\{FLIMMER_SUBNET:-([0-9.]+)\}\.10$/.exec(written);
  assert.ok(fallback, `TRUST_PROXY in compose is not FLIMMER_SUBNET's .10: ${written}`);
  const proxy = `${fallback[1]}.10`;
  assert.ok(DOC.includes(`\`${proxy}\``), `the guide names Caddy's address ${proxy}`);
  assert.ok(DOC.includes(`\`${fallback[1]}.0/24\``), 'the guide names the network');
  const step5 = section('Linux or a VPS: everything in compose');
  assert.match(step5, /docker network inspect/);
  assert.match(step5, /FLIMMER_SUBNET=/);
  assert.ok(says('Pool overlaps with other one on this address space'), 'the guide quotes Docker\'s words for the overlap');
  for (const block of codeBlocks().filter((b) => b.includes('docker network'))) {
    assert.ok(!/docker network (create|rm|prune|connect|disconnect)\b/.test(block), `a network command that changes something: ${block}`);
  }
  for (const file of new Set([...DOC.matchAll(/-f (compose\.[a-z.]+\.yml)/g)].map((m) => m[1]))) {
    assert.ok(fs.existsSync(path.join(REPO, file)), `the guide uses ${file}, which is not in the repository`);
  }
});

test('the guide names the Node image of the Dockerfile, by its digest, and no longer says it is not read', () => {
  const arg = /^ARG NODE_IMAGE=(\S+)$/m.exec(DOCKERFILE);
  assert.ok(arg, 'the Dockerfile has ARG NODE_IMAGE');
  assert.ok(DOC.includes(`\`ARG NODE_IMAGE=${arg[1]}\``), 'step 6 expects the Dockerfile\'s line');
  assert.ok(DOC.includes(`\`${arg[1]}\``), 'the fixed versions name the image');
  assert.ok(!/Not read yet|NOT-READ-YET/.test(DOC), 'the Node digest is in the Dockerfile: take "Not read yet" out of the guide');
});

test('the backups are private: the folder made with 700, every dump written under umask 077, and a check for both', () => {
  const backups = section('Backups');
  const blocks = [...backups.matchAll(/^```[a-z]*\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
  assert.ok(blocks.some((b) => /^install -d -m 700 \/srv\/flimmer-backups$/m.test(b)), 'the folder is made with mode 700');
  // Every block that writes a dump or an archive into the backups starts with umask 077, in a subshell.
  const writers = blocks.filter((b) => /pg_dump|tar czf/.test(b));
  assert.equal(writers.length, 2, 'the compose way and the Mac way');
  for (const block of writers) {
    assert.match(block, /^\( umask 077\n/, `a backup written without umask 077:\n${block}`);
    assert.match(block.trimEnd(), /\)$/, 'the umask stays in its subshell');
  }
  assert.ok(blocks.some((b) => /^stat -c '%a %U %n' \/srv\/flimmer-backups \/srv\/flimmer-backups\/\*$/m.test(b)), 'the check');
  assert.ok(says('`700` and the backing-up user for the folder, `600` for every file'));
  assert.ok(says('install -d -m 700 ~/flimmer-backups'), 'the Mac\'s folder too');
  // The rule's own check: a block without the umask would be seen.
  assert.doesNotMatch('day=$(date +%F)\npg_dump > x\n', /^\( umask 077\n/);
});

test('the database\'s answers and the published ports are as the trial saw them', () => {
  const linux = section('Linux or a VPS: everything in compose');
  // postgres:16-alpine's socket folder is /run/postgresql.
  assert.ok(says('`/run/postgresql:5432 - accepting connections`'));
  assert.ok(!DOC.includes('/var/run/postgresql'), 'the old answer');
  // Published is checked with compose, not with a count of every 5432 on the machine.
  const code = codeBlocks().join('\n');
  assert.ok(!/ss -ltn \| grep -c/.test(code), 'a check that also counts another PostgreSQL');
  for (const [service, port] of [['postgres', 5432], ['server', 3001], ['caddy', 443]] as const) {
    assert.ok(code.includes(`docker compose -f compose.production.yml port ${service} ${port}`), `no port check for ${service}`);
  }
  // `ps` shows exposed ports too: the guide says which ones are published.
  assert.ok(/`5432\/tcp`/.test(linux) && /`3001\/tcp`/.test(linux), 'the exposed ports are named');
  assert.ok(says('without an arrow: those ports are only exposed'));
  assert.ok(says('`0.0.0.0:80->80/tcp`, `0.0.0.0:443->443/tcp`'));
  // What compose exposes and publishes agrees: the images expose 5432 and 3001, only Caddy publishes.
  assert.match(DOCKERFILE, /^EXPOSE 3001$/m);
});

test('the guide says what production refuses of the secrets, as env-check does', async () => {
  const { MIN_JWT_SECRET_BYTES } = await import('../src/lib/env-check.js');
  const secrets = section('The secrets');
  assert.ok(says(`a JWT secret shorter than ${MIN_JWT_SECRET_BYTES} bytes`));
  assert.ok(says('the same value for `JWT_SECRET` and `JWT_REFRESH_SECRET`'));
  // What the guide makes is long enough: openssl rand -hex 32 is 64 characters.
  assert.equal((secrets.match(/openssl rand -hex 32/g) ?? []).length, 2, 'each JWT secret made on its own');
  assert.ok(64 >= MIN_JWT_SECRET_BYTES);
});

test('the guide says how the build checks bcrypt\'s and canvas\'s binaries, that the sums are ours, and that amd64 stops', () => {
  const script = read('server/scripts/check-native-sums.sh');
  const linux = section('Linux or a VPS: everything in compose');
  assert.ok(linux.includes('`server/scripts/check-native-sums.sh`'));
  assert.ok(says('**Those sums are our own observation**'));
  assert.ok(says('never edit the sums'));
  // The lines the guide expects are the script's.
  assert.ok(script.includes('echo "check-native-sums: $file ok (linux/$arch)"'));
  assert.ok(says('`check-native-sums: bcrypt/lib/binding/napi-v3/bcrypt_lib.node ok (linux/arm64)`'));
  assert.ok(script.includes("is not fixed for linux/$arch; refusing to build"));
  assert.ok(says('bcrypt\'s and canvas\'s prebuilt binaries is not fixed for linux/amd64'));
  // Step 1 says it before anything is done.
  assert.ok(linux.indexOf('dpkg --print-architecture') < linux.indexOf('### 2. The server'), 'the architecture is checked in step 1');
  assert.ok(says('**Only arm64 for now:**'));
});

test('the guide and the Dockerfile name the hosts apt fetched from in the trial, and not ports.ubuntu.com', () => {
  for (const [name, text] of [['the guide', DOC], ['the Dockerfile', DOCKERFILE]] as const) {
    assert.ok(text.includes('archive.ubuntu.com') && text.includes('security.ubuntu.com'), `${name} names Ubuntu's hosts`);
    assert.ok(!text.includes('ports.ubuntu.com'), `${name} names ports.ubuntu.com, which the build did not use`);
  }
  assert.ok(says('from Ubuntu\'s signed archive (apt checks its signature)'));
});

test('invite links are not for agents, on a test server too, and the guide has no command for one', () => {
  assert.ok(says('Invite links are not for agents: never make, ask for or open one, even on a test server you set up yourself.'));
  const code = codeBlocks().join('\n');
  assert.ok(!/\/invites\b|inviteToken|flimmer:\/\/invite/.test(code), 'a command that makes, reads or uses an invite');
});
