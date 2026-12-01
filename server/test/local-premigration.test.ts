/**
 * The local helper and a pending migration, end to end: the real entry point
 * (src/local/main.ts) as a child process on a temporary data folder whose database is at
 * schema 11, the way the Flimmer app starts it.
 *
 *  - it backs the database up before it migrates (`flimmer-<time>-before-<LATEST>.tar.gz`, checked),
 *    migrates to the newest schema (LATEST: 12 when this was written, 13 since 0013), and says so once in `GET /local/status` (`migration`: from, to, backup), which
 *    the app turns into its line in the project browser;
 *  - when that backup cannot be written it does not migrate: it serves the recovery endpoints
 *    with the reason `backup_failed`, and the database is still at 11.
 *
 * No provider keys, no network beyond loopback.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { currentVersion, MIGRATIONS_DIR, readMigrations } from '../src/db/migrate.js';
import { openPglite, pgliteExecutor } from '../src/db/pglite.js';
import { killAtExit, removeDir, tempDir } from './helpers/tmp.js';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = randomBytes(32).toString('hex');
// A start here backs up, reads every table and migrates: next to the rest of test:bare running
// at the same time it has taken more than 60 s (the merge check of 2026-11-25), so it gets 180 s.
const START_LIMIT_MS = 180_000;
const roots: string[] = [];
const running = new Set<ChildProcess>();
after(() => {
  for (const child of running) child.kill('SIGKILL');
  for (const root of roots) { try { fs.chmodSync(path.join(root, 'Backups'), 0o700); } catch { /* not there */ } removeDir(root); }
});

interface Helper { child: ChildProcess; port: number; state: string; output: string[]; exit: Promise<number | null> }

async function start(dataDir: string, backupDir: string): Promise<Helper> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/local/main.ts'], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '',
      FLIMMER_MODE: 'local', DATA_DIR: dataDir, BACKUP_DIR: backupDir, FLIMMER_LOCAL_SECRET: SECRET, PORT: '0',
      FLIMMER_LOCAL_NAME: 'Testare', FLIMMER_LANG: 'sv',
      OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
      GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(killAtExit(child));
  const helper: Helper = { child, port: 0, state: '', output: [], exit: new Promise((r) => child.once('exit', (code) => { running.delete(child); r(code); })) };
  let buffer = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        helper.output.push(line);
        if (!line.startsWith('FLIMMER ')) continue;
        const event = JSON.parse(line.slice(8));
        if (event.event === 'listening') { helper.port = event.port; helper.state = event.state; resolve(); }
        if (event.event === 'fatal') reject(new Error(`fatal: ${line}`));
      }
    });
    child.stderr!.on('data', (chunk: Buffer) => helper.output.push(chunk.toString()));
    void helper.exit.then((code) => reject(new Error(`helper exited with ${code}:\n${helper.output.join('\n').slice(-2000)}`)));
    setTimeout(() => reject(new Error(`helper did not start in ${START_LIMIT_MS / 1000} s:\n${helper.output.join('\n').slice(-2000)}`)), START_LIMIT_MS).unref();
  });
  return helper;
}

async function call(h: Helper, method: string, url: string, token?: string) {
  const res = await fetch(`http://127.0.0.1:${h.port}${url}`, { method, headers: { 'X-Flimmer-Secret': SECRET, ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

async function stop(h: Helper) {
  await call(h, 'POST', '/local/shutdown');
  await h.exit;
}

/** The newest schema (the real migrations): a database at 11 is migrated to it, and its backup is named for it. */
const LATEST = readMigrations().length;
const LATEST4 = String(LATEST).padStart(4, '0');

/** A data folder whose database is at schema 11, with a project in it. */
async function folderAt11(): Promise<{ root: string; dataDir: string; backupDir: string; pgdata: string }> {
  const root = tempDir('helper-premigrate');
  roots.push(root);
  const dataDir = path.join(root, 'Local');
  const backupDir = path.join(root, 'Backups');
  const pgdata = path.join(dataDir, 'pgdata');
  const old = path.join(root, 'migrations-11');
  fs.mkdirSync(old, { recursive: true });
  for (const m of readMigrations().filter((x) => x.version <= 11)) {
    const file = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
    fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(old, file));
  }
  const opened = await openPglite({ dir: pgdata, migrationsDir: old });
  await opened.client.exec(`
    insert into users (id, email, password_hash, name) values ('00000000-0000-4000-8000-000000000001', 'owner@helper-premigrate.test', 'x', 'Owner');
    insert into workspaces (id, name, slug, owner_id) values ('00000000-0000-4000-8000-000000000002', 'W', 'w-helper-premigrate', '00000000-0000-4000-8000-000000000001');
    insert into projects (id, workspace_id, name, created_by_id) values ('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'Gamla filmen', '00000000-0000-4000-8000-000000000001');
  `);
  await opened.client.close();
  fs.mkdirSync(backupDir, { recursive: true });
  return { root, dataDir, backupDir, pgdata };
}

async function versionOf(pgdata: string): Promise<number> {
  const client = await PGlite.create({ dataDir: pgdata });
  try { return await currentVersion(pgliteExecutor(client)); } finally { await client.close(); }
}

test('the helper backs a schema 11 database up before it migrates it to the newest schema, and says so in /local/status', { timeout: 2 * START_LIMIT_MS + 60_000 }, async () => {
  const { dataDir, backupDir } = await folderAt11();
  const helper = await start(dataDir, backupDir);
  try {
    assert.equal(helper.state, 'ready');
    const before = fs.readdirSync(backupDir).filter((n) => n.endsWith(`-before-${LATEST4}.tar.gz`));
    assert.equal(before.length, 1, `one backup from before the update: ${fs.readdirSync(backupDir).join(', ')}`);
    const status = await call(helper, 'GET', '/local/status');
    assert.equal(status.status, 200, status.text);
    assert.deepEqual(status.json.migration, { from: 11, to: LATEST, backup: before[0] });
    assert.ok(status.json.backups.some((b: any) => b.name === before[0] && b.intact === true), 'listed and intact');
    assert.ok(helper.output.some((l) => l.includes(`schema 11 → ${LATEST}`)));
  } finally { await stop(helper); }
  // The next start has nothing to migrate and says nothing.
  const again = await start(dataDir, backupDir);
  try {
    assert.equal((await call(again, 'GET', '/local/status')).json.migration, null);
  } finally { await stop(again); }
});

test('when the backup before the migration cannot be written the helper does not migrate: recovery, reason backup_failed', { timeout: 2 * START_LIMIT_MS + 60_000, skip: process.getuid?.() === 0 ? 'root writes anywhere' : false }, async () => {
  const { dataDir, backupDir, pgdata } = await folderAt11();
  fs.chmodSync(backupDir, 0o500); // the backup folder cannot be written to
  const helper = await start(dataDir, backupDir);
  try {
    assert.equal(helper.state, 'recovery');
    const health = await call(helper, 'GET', '/health');
    assert.equal(health.json.recovery.reason, 'backup_failed');
    assert.ok(health.json.recovery.message.includes(`before the update to schema ${LATEST}`), health.json.recovery.message);
  } finally { await stop(helper); }
  fs.chmodSync(backupDir, 0o700);
  assert.equal(await versionOf(pgdata), 11, 'nothing was migrated');
});
