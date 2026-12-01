/**
 * The embedded database gets a verified backup BEFORE a pending migration: `backupBeforeMigration` (src/local/backup.ts) through
 * `openPglite`'s `beforeMigrate` (src/db/pglite.ts), on databases of their own:
 *
 *  - a database at schema 11 opened with the newest schema (LATEST: 12 when this was written, 13
 *    since 0013) is backed up first, as `flimmer-<time>-before-<LATEST>.tar.gz`
 *    with its media manifest and its sum, checked against the sum (length and sha256) before the
 *    migration runs; the copy holds schema 11 and the rows;
 *  - a backup that fails, or does not read back as it was written, means no migration: the
 *    database stays at 11;
 *  - an empty database (a first start) and one at the latest version get no such backup;
 *  - rotation keeps the newest backup from before a migration until the next migration.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { currentVersion, MIGRATIONS_DIR, readMigrations } from '../src/db/migrate.js';
import { openPglite, pgliteExecutor } from '../src/db/pglite.js';
import { backupBeforeMigration, backupName, backupsToKeep, backupTime, listBackups, sumName, verifyBackupFile } from '../src/local/backup.js';
import { removeDir, tempDir } from './helpers/tmp.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
/** The newest schema (the real migrations): a database at 11 is migrated to it, and its backup is named for it. */
const LATEST = readMigrations().length;
const LATEST4 = String(LATEST).padStart(4, '0');

/** A data folder at schema 11 with a user, a workspace, a project and two Copilot turns. */
async function atSchema11(dir: string): Promise<string> {
  const old = path.join(dir, 'migrations-11');
  fs.mkdirSync(old);
  for (const m of readMigrations().filter((x) => x.version <= 11)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
  const pgdata = path.join(dir, 'pgdata');
  const opened = await openPglite({ dir: pgdata, migrationsDir: old });
  assert.equal(opened.migration.to, 11);
  await opened.client.exec(`
    insert into users (id, email, password_hash, name) values ('${id(1)}', 'owner@premigrate.test', 'x', 'Owner');
    insert into workspaces (id, name, slug, owner_id) values ('${id(2)}', 'W', 'w-premigrate', '${id(1)}');
    insert into projects (id, workspace_id, name, created_by_id) values ('${id(3)}', '${id(2)}', 'Gamla filmen', '${id(1)}');
    insert into copilot_messages (project_id, user_id, role, content) values ('${id(3)}', '${id(1)}', 'user', 'Gör tre varianter'), ('${id(3)}', '${id(1)}', 'assistant', 'Här är tre');
  `);
  await opened.client.close();
  return pgdata;
}

/** The version and rows a data folder has, read without migrating it. */
async function readFolder(pgdata: string) {
  const client = await PGlite.create({ dataDir: pgdata });
  try {
    return {
      version: await currentVersion(pgliteExecutor(client)),
      projects: (await client.query<{ name: string }>('select name from projects')).rows.map((r) => r.name),
    };
  } finally { await client.close(); }
}

test('a database at schema 11 started with the newest schema is backed up first, checked, and the copy holds schema 11 and the rows', async () => {
  const dir = tempDir('premigrate');
  try {
    const pgdata = await atSchema11(dir);
    const backups = path.join(dir, 'Backups');
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(path.join(uploads, 'user'), { recursive: true });
    fs.writeFileSync(path.join(uploads, 'user', 'still.png'), 'not really a picture');
    const asked: unknown[] = [];
    const opened = await openPglite({
      dir: pgdata,
      beforeMigrate: async (client, pending) => {
        asked.push(pending);
        // Still at 11 while the copy is taken.
        assert.equal(await currentVersion(pgliteExecutor(client)), 11);
        return backupBeforeMigration(client, backups, pending, { uploadsDir: uploads });
      },
    });
    try {
      assert.deepEqual(asked, [{ from: 11, to: LATEST }]);
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to }, { from: 11, to: LATEST });
      const name = opened.beforeMigration;
      assert.ok(name, 'the backup is named in the result');
      assert.match(name, new RegExp(`^flimmer-\\d{8}T\\d{9}Z-before-${LATEST4}\\.tar\\.gz$`));
      assert.ok(backupTime(name), 'its time is read from the name');
      // Listed like any backup, intact, with its manifest and its sum.
      const listed = listBackups(backups).find((b) => b.name === name);
      assert.deepEqual({ intact: listed?.intact, media: listed?.media }, { intact: true, media: true });
      const sum = JSON.parse(fs.readFileSync(path.join(backups, sumName(name)), 'utf8'));
      assert.equal(sum.size, fs.statSync(path.join(backups, name)).size);
      assert.match(sum.sha256, /^[0-9a-f]{64}$/);
      assert.equal(verifyBackupFile(backups, name), null);
      assert.ok(fs.existsSync(path.join(backups, 'media', 'user', 'still.png')), 'the media are in the store');
    } finally { await opened.client.close(); }

    // What the copy holds: schema 11 and the rows, as before the migration.
    const name = listBackups(backups)[0].name;
    const tar = zlib.gunzipSync(fs.readFileSync(path.join(backups, name)));
    const copy = await PGlite.create({ loadDataDir: new Blob([tar], { type: 'application/x-tar' }) });
    try {
      assert.equal(await currentVersion(pgliteExecutor(copy)), 11);
      assert.deepEqual((await copy.query<{ name: string }>('select name from projects')).rows.map((r) => r.name), ['Gamla filmen']);
      assert.equal((await copy.query<{ n: number }>('select count(*)::int as n from copilot_messages')).rows[0].n, 2);
      assert.equal((await copy.query(`select 1 from information_schema.tables where table_name = 'screenplay_tool_runs'`)).rows.length, 0, 'from before 0012');
    } finally { await copy.close(); }
  } finally { removeDir(dir); }
});

test('a backup before a migration that fails, or does not read back as written, means no migration: the database stays at 11', async () => {
  const dir = tempDir('premigrate-fail');
  try {
    const pgdata = await atSchema11(dir);
    // The backup folder cannot be written: a file stands where it would be.
    const blocked = path.join(dir, 'Backups');
    fs.writeFileSync(blocked, 'a file, not a folder');
    await assert.rejects(
      openPglite({ dir: pgdata, beforeMigrate: (client, pending) => backupBeforeMigration(client, blocked, pending) }),
      (err: Error) => err.name === 'PreMigrationBackupError' && err.message.includes(`before the update to schema ${LATEST}`) && /not migrated/.test(err.message));
    assert.deepEqual(await readFolder(pgdata), { version: 11, projects: ['Gamla filmen'] });

    // Written, but not what was written when it is read back (a byte changed on the disk).
    const backups = path.join(dir, 'Backups2');
    await assert.rejects(
      openPglite({ dir: pgdata, beforeMigrate: (client, pending) => backupBeforeMigration(client, backups, pending, {
        afterWrite: (file) => { const bytes = fs.readFileSync(file); bytes[bytes.length - 1] ^= 0xff; fs.writeFileSync(file, bytes); },
      }) }),
      (err: Error) => err.name === 'PreMigrationBackupError' && /checksum/.test(err.message));
    assert.deepEqual(await readFolder(pgdata), { version: 11, projects: ['Gamla filmen'] });

    // Once the backup works, the next start migrates.
    const opened = await openPglite({ dir: pgdata, beforeMigrate: (client, pending) => backupBeforeMigration(client, path.join(dir, 'Backups3'), pending) });
    assert.equal(opened.migration.to, LATEST);
    await opened.client.close();
  } finally { removeDir(dir); }
});

test('no backup is taken for an empty database (a first start) or one at the latest version', async () => {
  const dir = tempDir('premigrate-none');
  try {
    let asked = 0;
    const beforeMigrate = async () => { asked++; return 'never'; };
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), beforeMigrate });
    assert.equal(opened.migration.from, 0);
    assert.equal(opened.beforeMigration, null);
    await opened.client.close();
    opened = await openPglite({ dir: path.join(dir, 'pgdata'), beforeMigrate });
    assert.deepEqual(opened.migration.applied, []);
    await opened.client.close();
    assert.equal(asked, 0);
  } finally { removeDir(dir); }
});

test('rotation keeps the newest backup from before a migration until the next migration, whatever its age', () => {
  const now = new Date(2026, 10, 25, 18);
  const ordinary = Array.from({ length: 20 }, (_v, i) => backupName(new Date(2026, 10, 25, 9, i)));
  const before11 = backupName(new Date(2026, 9, 1, 12), 'before-0011');
  const before12 = backupName(new Date(2026, 9, 20, 12), 'before-0012');
  assert.equal(before12, `flimmer-${new Date(2026, 9, 20, 12).toISOString().replace(/[-:.]/g, '')}-before-0012.tar.gz`);
  let keep = backupsToKeep([...ordinary, before11], now);
  assert.ok(keep.has(before11), 'older than every rule, but the newest from before a migration');
  keep = backupsToKeep([...ordinary, before11, before12], now);
  assert.ok(keep.has(before12));
  assert.ok(!keep.has(before11), 'a later migration\'s backup takes its place');
  assert.equal([...keep].filter((n) => ordinary.includes(n)).length, 10, 'the ordinary rules are as before');
});
