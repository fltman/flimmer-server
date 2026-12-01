/**
 * compose.production.yml, its server image (server/Dockerfile.production), compose.mac.yml and
 * the Caddyfile are fit for a server that others reach (docs/SERVER-SETUP.md):
 *  - every image is pinned by its registry digest, and none is `latest` or a bare name;
 *  - only Caddy publishes ports, exactly 80 and 443; the database never, and on the Mac way only
 *    on the loopback;
 *  - no Redis, no MinIO, and none of the development passwords or placeholders;
 *  - every secret comes from .env, required (`${NAME:?…}`), never written in the file;
 *  - the image runs as its own user with the production dependencies, and fetches nothing at run;
 *  - Caddy never installs its authority into a trust store and keeps no access log;
 *  - one variable, FLIMMER_SUBNET (.env, documented in .env.example), gives the network, Caddy's
 *    fixed address and TRUST_PROXY, so the three always agree (in a trial,
 *    172.29.89.0/24 overlapped a network already on the Mac, and three places had to change);
 *  - FLIMMER_TLS is optional and empty by default (a real domain); .env.example says when
 *    `tls internal` is for (a trial without a domain), as the guide's Linux way does.
 * The files are read as text: nothing is started and nothing is fetched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVELOPMENT_DATABASE_PASSWORD, DEVELOPMENT_MINIO_CREDENTIAL, PLACEHOLDER_WORDS, REQUIRED_VARS } from '../src/lib/env-check.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => fs.readFileSync(path.join(REPO, file), 'utf8');
const COMPOSE = read('compose.production.yml');
const MAC = read('compose.mac.yml');
const DOCKERFILE = read('server/Dockerfile.production');
const CADDYFILE = read('Caddyfile');
const ENV_EXAMPLE = read('.env.example');

/** The lines that are not comments. */
const code = (text: string) => text.split('\n').filter((line) => !/^\s*#/.test(line)).map((line) => line.replace(/\s+#.*$/, ''));

/** The services of a compose file, each with its lines (two-space indented keys under `services:`). */
export function services(text: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  let inServices = false;
  let current: string[] | null = null;
  for (const line of code(text)) {
    if (/^\S/.test(line)) { inServices = /^services:\s*$/.test(line); current = null; continue; }
    if (!inServices) continue;
    const name = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (name) { current = []; found.set(name[1], current); continue; }
    current?.push(line);
  }
  return found;
}

/** The `ports:` entries of a service's lines. */
export function ports(lines: string[]): string[] {
  const out: string[] = [];
  let inPorts = false;
  for (const line of lines) {
    if (/^ {4}ports:\s*$/.test(line)) { inPorts = true; continue; }
    if (inPorts && /^ {6}- /.test(line)) { out.push(line.replace(/^ {6}- /, '').replace(/["']/g, '').trim()); continue; }
    if (/^ {4}\S/.test(line)) inPorts = false;
  }
  return out;
}

/** An image reference pinned by digest: name:tag@sha256:<64 hex>. */
const PINNED = /^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;

/** Every image the Dockerfile names: in FROM, and the default of an ARG that a FROM uses. */
export function dockerfileImages(text: string): string[] {
  const lines = code(text);
  const args = new Map<string, string>();
  for (const line of lines) {
    const arg = /^ARG\s+([A-Z_]+)=(\S+)/.exec(line);
    if (arg) args.set(arg[1], arg[2]);
  }
  const stages = new Set<string>();
  const images: string[] = [];
  for (const line of lines) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (!from) continue;
    const ref = from[1].replace(/^\$\{([A-Z_]+)\}$/, (_m, name: string) => args.get(name) ?? `\${${name}}`);
    if (!stages.has(ref)) images.push(ref);
    if (from[2]) stages.add(from[2]);
  }
  return images;
}

test('every image of compose.production.yml is pinned by its digest, none is latest', () => {
  const images = code(COMPOSE).map((l) => /^\s+image:\s*(\S+)/.exec(l)?.[1]).filter((i): i is string => !!i);
  assert.deepEqual(images.map((i) => i.split(':')[0]).sort(), ['caddy', 'postgres']);
  for (const image of images) {
    assert.match(image, PINNED, `${image} is not pinned by its digest`);
    assert.ok(!/:latest\b/.test(image), `${image} is latest`);
  }
  assert.ok(!/:latest\b/.test(COMPOSE + MAC + DOCKERFILE), 'a latest tag');
});

test('every image of the server\'s Dockerfile is pinned by its digest', () => {
  const images = dockerfileImages(DOCKERFILE);
  assert.equal(images.length, 2, images.join(', '));
  for (const image of images) assert.match(image, PINNED, `${image} is not pinned by its digest`);
  assert.ok(images.some((i) => i.startsWith('ubuntu:26.04@sha256:')), 'runs on Ubuntu 26.04 (ffmpeg 8)');
  assert.ok(images.some((i) => i.startsWith('node:26.13.1-')), 'Node 26.13.1');
  // The rule's own check: a reference as compose or docker would read it.
  assert.ok(!PINNED.test('postgres:16-alpine') && !PINNED.test('postgres@sha256:' + 'a'.repeat(64)) && !PINNED.test('caddy:latest'));
  assert.ok(!PINNED.test('node:26.13.1-trixie-slim@sha256:NOT-READ-YET'), 'a placeholder is not a digest');
});

test('the Node image\'s digest is read (2026-11-20, the index digest of node:26.13.1-trixie-slim)', () => {
  const node = dockerfileImages(DOCKERFILE).find((i) => i.startsWith('node:'));
  assert.ok(node, 'the Dockerfile takes Node from its image');
  assert.match(node, /^node:26\.13\.1-trixie-slim@sha256:[0-9a-f]{64}$/);
  assert.ok(!/NOT-READ-YET|NOT READ YET/.test(DOCKERFILE), 'the Dockerfile still says the digest is not read');
});

test('only Caddy publishes ports, exactly 80 and 443; the database and the server none', () => {
  const all = services(COMPOSE);
  assert.deepEqual([...all.keys()].sort(), ['caddy', 'postgres', 'server']);
  assert.deepEqual(ports(all.get('caddy')!), ['80:80', '443:443']);
  assert.deepEqual(ports(all.get('postgres')!), []);
  assert.deepEqual(ports(all.get('server')!), []);
  assert.ok(!/\bexpose:|network_mode:\s*host|5432:|3001:/.test(code(COMPOSE).join('\n')), 'a port published another way');
  // The rule's own check: it sees a port under a service.
  assert.deepEqual(ports(services('services:\n  db:\n    image: x\n    ports:\n      - "5432:5432"\n    volumes: []\n').get('db')!), ['5432:5432']);
});

test('compose.mac.yml publishes the database on the loopback only, and nothing else', () => {
  const mac = services(MAC);
  assert.deepEqual([...mac.keys()], ['postgres']);
  assert.deepEqual(ports(mac.get('postgres')!), ['127.0.0.1:5432:5432']);
});

test('no Redis, no MinIO, no development password or placeholder in the production files', () => {
  const text = [COMPOSE, MAC, DOCKERFILE, CADDYFILE].map((t) => code(t).join('\n')).join('\n').toLowerCase();
  for (const word of ['redis', 'minio', DEVELOPMENT_DATABASE_PASSWORD, DEVELOPMENT_MINIO_CREDENTIAL, ...PLACEHOLDER_WORDS]) {
    assert.ok(!text.includes(word.toLowerCase()), `the production files have ${word}`);
  }
});

test('every secret comes from .env, required, and is never written in the file', () => {
  const lines = code(COMPOSE);
  for (const name of ['POSTGRES_PASSWORD', ...REQUIRED_VARS.filter((v) => v !== 'DATABASE_URL'), 'SETTINGS_ENCRYPTION_KEY']) {
    const line = lines.find((l) => new RegExp(`^\\s+${name}:`).test(l));
    assert.ok(line, `${name} is not set for its service`);
    assert.match(line!, new RegExp(`^\\s+${name}:\\s*\\$\\{${name}:\\?[^}]+\\}\\s*$`), `${name} is not taken from .env as required`);
  }
  const url = lines.find((l) => /^\s+DATABASE_URL:/.test(l))!;
  assert.match(url, /postgresql:\/\/flimmer:\$\{POSTGRES_PASSWORD:\?[^}]+\}@postgres:5432\//, 'the database address takes its password from .env');
  assert.match(lines.join('\n'), /^ {4}env_file: \.env$/m);
  for (const fixed of ['NODE_ENV: production', 'REGISTRATION: closed', 'TRUST_PROXY: ${FLIMMER_SUBNET:-172.29.89}.10']) assert.ok(lines.some((l) => l.trim() === fixed), fixed);
  // Caddy's fixed address is the one TRUST_PROXY names.
  assert.ok(lines.some((l) => l.trim() === 'ipv4_address: ${FLIMMER_SUBNET:-172.29.89}.10'));
});

/** Compose's interpolation of `${NAME:-default}` (and `${NAME}`), with `env` as .env would give it. */
export function interpolate(text: string, env: Record<string, string>): string {
  return text.replace(/\$\{([A-Z_][A-Z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => env[name] || (fallback ?? ''));
}

/** The network, Caddy's address and TRUST_PROXY of compose.production.yml with `env`. */
function addresses(env: Record<string, string>) {
  const lines = code(interpolate(COMPOSE, env));
  const one = (pattern: RegExp) => {
    const found = lines.map((l) => pattern.exec(l)?.[1]).filter((v): v is string => !!v);
    assert.equal(found.length, 1, `${pattern}: ${found.join(', ')}`);
    return found[0];
  };
  return { subnet: one(/^\s+- subnet:\s*(\S+)$/), caddy: one(/^\s+ipv4_address:\s*(\S+)$/), trustProxy: one(/^\s+TRUST_PROXY:\s*(\S+)$/) };
}

/** A line with an IPv4 address other than the server's own (0.0.0.0, 127.0.0.1) and the variable's default. */
const writtenOut = (line: string) => [...line.replace(/\$\{FLIMMER_SUBNET:-[^}]*\}/g, '').matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g)]
  .some((m) => m[0] !== '0.0.0.0' && m[0] !== '127.0.0.1');

const inside = (address: string, subnet: string) => {
  const [net, bits] = subnet.split('/');
  assert.equal(bits, '24');
  return address.split('.').slice(0, 3).join('.') === net.split('.').slice(0, 3).join('.') && net.endsWith('.0');
};

test('one variable, FLIMMER_SUBNET, gives the network, Caddy\'s fixed address and TRUST_PROXY', () => {
  const lines = code(COMPOSE);
  // No address of the network is written anywhere else in the file.
  assert.deepEqual(lines.filter(writtenOut), [], 'an address written out instead of taken from FLIMMER_SUBNET');
  const uses = lines.join('\n').match(/\$\{FLIMMER_SUBNET[^}]*\}/g) ?? [];
  assert.deepEqual(uses, Array(3).fill('${FLIMMER_SUBNET:-172.29.89}'), 'the three places, each with the same default');
  // Unset: the default; set: the three follow it, and Caddy's address is in the network.
  for (const [env, prefix] of [[{}, '172.29.89'], [{ FLIMMER_SUBNET: '172.30.89' }, '172.30.89'], [{ FLIMMER_SUBNET: '10.123.45' }, '10.123.45']] as const) {
    const a = addresses(env);
    assert.deepEqual(a, { subnet: `${prefix}.0/24`, caddy: `${prefix}.10`, trustProxy: `${prefix}.10` });
    assert.ok(inside(a.caddy, a.subnet), `${a.caddy} is not in ${a.subnet}`);
  }
  // The rule's own check: a second, written-out address would be seen.
  assert.ok(writtenOut('      TRUST_PROXY: 172.29.89.10') && writtenOut('        - subnet: 172.30.0.0/24'));
  assert.ok(!writtenOut('      HOST: 0.0.0.0') && !writtenOut('      ipv4_address: ${FLIMMER_SUBNET:-172.29.89}.10'));
});

test('.env.example documents FLIMMER_SUBNET with compose\'s default, and how to see what is taken', () => {
  const line = /^# FLIMMER_SUBNET=(\S+)$/m.exec(ENV_EXAMPLE);
  assert.ok(line, '.env.example has no "# FLIMMER_SUBNET=" line');
  const fallback = /\$\{FLIMMER_SUBNET:-([^}]+)\}/.exec(COMPOSE)![1];
  assert.equal(line[1], fallback, 'the example and compose\'s default differ');
  assert.match(ENV_EXAMPLE, /^# Default: 172\.29\.89$/m);
  assert.match(ENV_EXAMPLE, /docker network inspect/);
  // The default and the example's other value are the first three numbers of a private /24.
  for (const prefix of [fallback, '172.30.89']) {
    const parts = prefix.split('.').map(Number);
    assert.equal(parts.length, 3, prefix);
    assert.ok(parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255), prefix);
    assert.ok(parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168), `${prefix} is not private`);
  }
  assert.ok(ENV_EXAMPLE.includes('e.g. 172.30.89'));
});

test('the server\'s image: npm ci, production dependencies, its own user, node dist/index.js', () => {
  const lines = code(DOCKERFILE).join('\n');
  assert.match(lines, /npm ci\b/);
  assert.ok(!/npm install\b|\bnpx\b|curl|wget/.test(lines), 'the image installs or fetches another way');
  assert.match(lines, /npm prune --omit=dev/);
  assert.match(lines, /^USER flimmer$/m);
  assert.match(lines, /^CMD \["node", "dist\/index\.js"\]$/m);
  assert.match(lines, /test "\$\(node --version\)" = v26\.13\.1/);
  // The scripts it runs are built: none of them goes through tsx (a dev dependency).
  const pkg = JSON.parse(read('server/package.json'));
  for (const name of ['db:migrate', 'user:create', 'media:check', 'secrets:encrypt', 'purge:assets', 'purge:structure', 'purge:projects', 'start']) {
    assert.match(pkg.scripts[name], /^node dist\//, `${name} runs without tsx`);
  }
});

test('the Caddyfile never installs its authority, keeps no access log, and passes to the server', () => {
  const lines = code(CADDYFILE).map((l) => l.trim()).filter(Boolean);
  assert.ok(lines.includes('skip_install_trust'));
  assert.ok(!lines.some((l) => /^log\b/.test(l)), 'an access log has share links\' tokens in it');
  assert.ok(lines.includes('reverse_proxy {$FLIMMER_UPSTREAM:server:3001}'));
  assert.ok(lines.includes('{$FLIMMER_DOMAIN} {'));
});

test('FLIMMER_TLS: empty by default for a real domain, "tls internal" only for a trial, in compose, the Caddyfile and .env.example', () => {
  const caddy = services(COMPOSE).get('caddy')!;
  assert.ok(caddy.some((l) => l.trim() === 'FLIMMER_TLS: ${FLIMMER_TLS:-}'), 'compose passes FLIMMER_TLS on, empty when unset');
  assert.ok(caddy.some((l) => /^\s+FLIMMER_DOMAIN: \$\{FLIMMER_DOMAIN:\?[^}]+\}$/.test(l)), 'FLIMMER_DOMAIN is required');
  assert.ok(code(CADDYFILE).map((l) => l.trim()).includes('{$FLIMMER_TLS}'));
  assert.match(ENV_EXAMPLE, /^# FLIMMER_TLS=$/m);
  assert.match(ENV_EXAMPLE, /^# FLIMMER_DOMAIN=$/m);
  const about = ENV_EXAMPLE.slice(ENV_EXAMPLE.indexOf('# Optional. What Caddy does for the certificate'), ENV_EXAMPLE.indexOf('# FLIMMER_TLS='));
  assert.match(about, /EMPTY with a real domain/);
  assert.match(about, /"tls internal" without a domain, ONLY FOR A TRIAL/);
  assert.match(about, /never for a server that others use/);
});
