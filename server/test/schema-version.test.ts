/**
 * THE SCHEMA VERSION IS CHECKED AT START, in server mode and in local mode:
 *
 *  - a database NEWER than the server is refused with "database schema N is newer than this
 *    server (M); restore the dump or update", by the server at start (PostgreSQL and the
 *    embedded database) and by the migration runner (local mode, `npm run db:migrate`);
 *  - an OLDER one (PostgreSQL: the server does not migrate it itself) is refused with the
 *    command, `npm run db:migrate`, also one built with `db:push` (no version);
 *  - a database that cannot be reached is refused at start, with no password in the words;
 *  - nothing is ever migrated down: the runner refuses instead.
 *
 * Own in-memory and temporary embedded databases; the server is started as a child process.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { checkSchemaVersion } from '../src/db/schema-check.js';
import { migrate, migrateCommand, readMigrations, schemaVersionProblem, SchemaVersionError } from '../src/db/migrate.js';
import { pgliteExecutor } from '../src/db/pglite.js';
import { killAtExit, tempDir } from './helpers/tmp.js';

const SERVER = path.resolve(import.meta.dirname, '..');
const LATEST = readMigrations().length;
const fixtures = (name: string) => path.join(import.meta.dirname, 'fixtures', name);
const NEWER = (n: number, m: number) => `database schema ${n} is newer than this server (${m}); restore the dump or update`;

test('the words: newer says restore the dump or update; older and none say the command', () => {
  assert.equal(schemaVersionProblem(11, 10), NEWER(11, 10));
  assert.equal(schemaVersionProblem(10, 10), null);
  assert.match(schemaVersionProblem(8, 10)!, /^database schema 8 is older than this server \(10\); .*cd server && npm run db:migrate$/);
  assert.match(schemaVersionProblem(0, 10)!, /^the database has no schema version .*db:push.*npm run db:migrate$/);
});

test('in compose (FLIMMER_DEPLOYMENT=compose, set by compose.production.yml) older and none name the compose command; newer is the same', () => {
  const compose = { FLIMMER_DEPLOYMENT: 'compose' };
  const command = 'docker compose -f compose.production.yml run --rm server npm run db:migrate';
  assert.equal(migrateCommand(compose), command);
  assert.equal(schemaVersionProblem(8, 10, compose), `database schema 8 is older than this server (10); take a pg_dump, then apply the migrations in the repository's root folder: ${command}`);
  assert.match(schemaVersionProblem(0, 10, compose)!, new RegExp(`^the database has no schema version .*db:push.*: ${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  assert.ok(!schemaVersionProblem(0, 10, compose)!.includes('cd server'));
  assert.equal(schemaVersionProblem(11, 10, compose), NEWER(11, 10));
  // Unset, empty or anything else: the repository on this machine.
  for (const env of [{}, { FLIMMER_DEPLOYMENT: '' }, { FLIMMER_DEPLOYMENT: 'kubernetes' }]) {
    assert.equal(migrateCommand(env), 'cd server && npm run db:migrate');
    assert.match(schemaVersionProblem(8, 10, env)!, /apply the migrations: cd server && npm run db:migrate$/);
  }
  // compose.production.yml sets it for the server, and the guide quotes the command.
  const composeFile = fs.readFileSync(path.join(SERVER, '..', 'compose.production.yml'), 'utf8');
  assert.match(composeFile, /^ {6}FLIMMER_DEPLOYMENT: compose$/m);
  const guide = fs.readFileSync(path.join(SERVER, '..', 'docs', 'SERVER-SETUP.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(guide.includes(`\`${command}\``), 'the guide\'s schema check quotes the compose command');
});

test('checkSchemaVersion: the current schema passes; newer, older and none are refused', async () => {
  const client = await PGlite.create();
  try {
    const db = pgliteExecutor(client);
    await assert.rejects(checkSchemaVersion(db), (err: unknown) => err instanceof SchemaVersionError && err.database === 0 && /npm run db:migrate/.test(err.message));
    await migrate(db, { dir: fixtures('migrations-v1') });
    await assert.rejects(checkSchemaVersion(db, { dir: fixtures('migrations-v2') }), (err: unknown) =>
      err instanceof SchemaVersionError && err.message === `database schema 1 is older than this server (2); take a pg_dump, then apply the migrations: cd server && npm run db:migrate`);
    await migrate(db, { dir: fixtures('migrations-v2') });
    assert.deepEqual(await checkSchemaVersion(db, { dir: fixtures('migrations-v2') }), { version: 2 });
    await assert.rejects(checkSchemaVersion(db, { dir: fixtures('migrations-v1') }), (err: unknown) =>
      err instanceof SchemaVersionError && err.message === NEWER(2, 1));
  } finally { await client.close(); }
});

test('the migration runner refuses a newer database with the same words, and never migrates down', async () => {
  const client = await PGlite.create();
  try {
    await migrate(pgliteExecutor(client), { dir: fixtures('migrations-v2') });
    await assert.rejects(migrate(pgliteExecutor(client), { dir: fixtures('migrations-v1') }), (err: unknown) =>
      err instanceof SchemaVersionError && err.message === NEWER(2, 1));
    const versions = (await client.query<{ version: number }>('select version from schema_migrations order by version')).rows.map((r) => r.version);
    assert.deepEqual(versions, [1, 2], 'nothing was undone');
  } finally { await client.close(); }
});

/** Starts the server (src/index.ts) and waits for it to exit or to listen. */
function startServer(env: Record<string, string>): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: SERVER,
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', FLIMMER_NO_DOTENV: '1',
        NODE_ENV: 'test', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64), SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64),
        PORT: '0', HOST: '127.0.0.1', UPLOADS_DIR: tempDir('schema-start-uploads'), ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const onData = (d: Buffer) => {
      out += d;
      if (/running on http/.test(out)) child.kill('SIGTERM');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('exit', (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
}

test('the server refuses to start on a newer embedded database, before it listens', { timeout: 180_000 }, async () => {
  const dir = tempDir('schema-newer');
  const client = await PGlite.create({ dataDir: dir });
  await migrate(pgliteExecutor(client));
  await client.query('insert into schema_migrations (version, name) values ($1, $2)', [LATEST + 1, 'from_a_newer_flimmer']);
  await client.close();
  const started = await startServer({ DB_DRIVER: 'pglite', PGLITE_DIR: dir });
  assert.equal(started.status, 1, started.out);
  assert.ok(started.out.includes(NEWER(LATEST + 1, LATEST)), started.out);
  assert.doesNotMatch(started.out, /running on http/);
});

test('the server refuses to start when PostgreSQL cannot be reached, and never prints the password', { timeout: 180_000 }, async () => {
  const started = await startServer({ DATABASE_URL: 'postgresql://flimmer:made-up-db-password@127.0.0.1:1/flimmer_test_none' });
  assert.equal(started.status, 1, started.out);
  assert.match(started.out, /refusing to start/);
  assert.ok(!started.out.includes('made-up-db-password'));
  assert.doesNotMatch(started.out, /running on http/);
});

test('a database at this server\'s version starts as before', { timeout: 180_000 }, async () => {
  const started = await startServer({ DB_DRIVER: 'pglite' });
  assert.match(started.out, /running on http/, started.out);
  assert.doesNotMatch(started.out, /refusing to start/);
});

test('local mode: a newer database is not opened; the helper serves its recovery with the same words', { timeout: 180_000 }, async () => {
  const root = tempDir('schema-local');
  const dataDir = path.join(root, 'Local');
  fs.mkdirSync(path.join(dataDir, 'pgdata'), { recursive: true });
  const client = await PGlite.create({ dataDir: path.join(dataDir, 'pgdata') });
  await migrate(pgliteExecutor(client));
  await client.query('insert into schema_migrations (version, name) values ($1, $2)', [LATEST + 3, 'from_a_newer_flimmer']);
  await client.close();
  const secret = 'f'.repeat(64);
  const child = killAtExit(spawn(process.execPath, ['--import', 'tsx', 'src/local/main.ts'], {
    cwd: SERVER,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '',
      FLIMMER_MODE: 'local', DATA_DIR: dataDir, BACKUP_DIR: path.join(root, 'Backups'), FLIMMER_LOCAL_SECRET: secret, PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  try {
    const event = await new Promise<any>((resolve, reject) => {
      let buffer = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        buffer += chunk;
        const line = buffer.split('\n').find((l) => l.startsWith('FLIMMER ') && l.includes('"listening"'));
        if (line) resolve(JSON.parse(line.slice(8)));
      });
      child.once('exit', (code) => reject(new Error(`the helper exited (${code}) before listening`)));
      setTimeout(() => reject(new Error('the helper did not listen in 60 s')), 60_000).unref();
    });
    assert.equal(event.state, 'recovery');
    const res = await fetch(`http://127.0.0.1:${event.port}/health`, { headers: { 'X-Flimmer-Secret': secret } });
    const health = await res.json() as any;
    assert.equal(health.status, 'recovery');
    assert.equal(health.recovery.message, NEWER(LATEST + 3, LATEST));
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r(null) : child.once('exit', r)));
  }
  // The database was not changed: still the newer version.
  const after = await PGlite.create({ dataDir: path.join(dataDir, 'pgdata') });
  try {
    assert.equal((await after.query<{ v: number }>('select max(version)::int as v from schema_migrations')).rows[0].v, LATEST + 3);
  } finally { await after.close(); }
});
