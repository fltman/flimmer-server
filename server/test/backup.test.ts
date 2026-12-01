/**
 * Automatic backups of the embedded database (src/local/backup.ts): rotation, "nothing
 * changed, no backup", that a copy taken in the middle of concurrent transactions is
 * consistent, and restoring after the data folder was corrupted or destroyed.
 * Own temporary databases; runs the same whatever DB_DRIVER the suite uses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import {
  BackupManager, backupName, backupTime, backupsToKeep, checkBackup, listBackups, restoreBackup, rotateBackups, sumName, trackWrites, writeBackup,
} from '../src/local/backup.js';
import { hasDatabaseFiles, openPglite } from '../src/db/pglite.js';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

const tmp = () => tempDir('backup');
const local = (y: number, mo: number, d: number, h = 12, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s);

test('backup names carry their time and sort by it', () => {
  const at = new Date(Date.UTC(2026, 10, 15, 10, 15, 0, 123));
  assert.equal(backupName(at), 'flimmer-20261115T101500123Z.tar.gz');
  assert.equal(backupTime(backupName(at))!.getTime(), at.getTime());
  assert.equal(backupTime('flimmer-latest.tar.gz'), null);
  assert.equal(backupTime('.flimmer-20261115T101500123Z.tar.gz.77.tmp'), null, 'a half-written backup is not a backup');
  assert.equal(backupTime('notes.txt'), null);
});

test('rotation keeps the 10 newest plus the newest of each of the last 7 days', () => {
  const now = local(2026, 11, 15, 18);
  const names: string[] = [];
  // Today: 14 backups, five minutes apart (10:00–11:05).
  for (let i = 0; i < 14; i++) names.push(backupName(local(2026, 11, 15, 10, i * 5)));
  // Each of the 9 days before: three backups (09:00, 13:00, 17:00).
  for (let day = 1; day <= 9; day++) for (const h of [9, 13, 17]) names.push(backupName(local(2026, 11, 15 - day, h)));
  const keep = backupsToKeep(names, now);

  const today = names.slice(0, 14);
  assert.deepEqual([...keep].filter((n) => today.includes(n)).sort(), today.slice(4).sort(), 'the 10 newest of today');
  for (let day = 1; day <= 6; day++) {
    assert.ok(keep.has(backupName(local(2026, 11, 15 - day, 17))), `the newest of day -${day}`);
    assert.ok(!keep.has(backupName(local(2026, 11, 15 - day, 13))), `not an older one of day -${day}`);
  }
  for (let day = 7; day <= 9; day++) {
    for (const h of [9, 13, 17]) assert.ok(!keep.has(backupName(local(2026, 11, 15 - day, h))), `nothing of day -${day}`);
  }
  assert.equal(keep.size, 10 + 6);
});

test('rotation never removes the last backups, however old, and ignores other files', () => {
  const dir = tmp();
  try {
    const old = [1, 2, 3].map((d) => backupName(local(2025, 1, d)));
    for (const n of [...old, 'notes.txt', '.flimmer-20250101T000000000Z.tar.gz.1.tmp']) fs.writeFileSync(path.join(dir, n), 'x');
    assert.deepEqual(rotateBackups(dir, local(2026, 11, 15)), []);
    assert.equal(listDir(dir).length, 5);
    // Twelve newer ones push the two oldest out; the other files stay.
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(dir, backupName(local(2026, 11, 15, 10, i))), 'x');
    const removed = rotateBackups(dir, local(2026, 11, 15, 12));
    assert.deepEqual(removed.sort(), [...old, backupName(local(2026, 11, 15, 10, 0)), backupName(local(2026, 11, 15, 10, 1))].sort());
    assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));
    assert.equal(listBackups(dir).length, 10);
    assert.equal(listBackups(dir)[0].name, backupName(local(2026, 11, 15, 10, 11)), 'newest first');
  } finally { removeDir(dir); }
});

test('rotation removes a backup\'s sum with it, and a sum whose dump is gone', () => {
  const dir = tmp();
  try {
    const names = Array.from({ length: 11 }, (_, i) => backupName(local(2026, 11, 15, 10, i)));
    for (const n of names) { fs.writeFileSync(path.join(dir, n), 'x'); fs.writeFileSync(path.join(dir, sumName(n)), '{}'); }
    const orphan = sumName(backupName(local(2026, 11, 15, 9)));
    fs.writeFileSync(path.join(dir, orphan), '{}');
    assert.deepEqual(rotateBackups(dir, local(2026, 11, 15, 12)), [names[0]]);
    assert.ok(!fs.existsSync(path.join(dir, sumName(names[0]))), 'the sum went with its dump');
    assert.ok(!fs.existsSync(path.join(dir, orphan)), 'a sum without its dump is removed');
    assert.equal(listDir(dir).length, 20);
  } finally { removeDir(dir); }
});

test('no backup when nothing changed; one when something was written; reads do not count', async () => {
  const dir = tmp();
  const client = await PGlite.create();
  try {
    await client.exec('create table t (i int)');
    const events: string[] = [];
    const manager = new BackupManager(client, dir, trackWrites(client), (name, reason) => events.push(`${reason}:${name}`));
    assert.equal(manager.dirty, false);
    assert.equal(await manager.backupIfChanged('timer'), null);
    await client.query('select * from t');
    await client.query('  SELECT 1');
    await client.exec('show server_version');
    await client.exec('create table if not exists t (i int)'); // the idempotent first-use statements
    assert.equal(await manager.backupIfChanged('timer'), null, 'reads are not changes');
    assert.equal(listBackups(dir).length, 0);

    await client.query('insert into t values ($1)', [1]);
    assert.equal(manager.dirty, true);
    const first = await manager.backupIfChanged('timer');
    assert.ok(first && backupTime(first));
    assert.equal(manager.dirty, false);
    assert.equal(manager.lastBackupAt, backupTime(first!)!.toISOString());
    assert.equal(await manager.backupIfChanged('timer'), null, 'the backup itself is not a change');
    assert.equal(await manager.backupIfChanged('shutdown'), null);

    await client.transaction(async (tx) => { await tx.query('update t set i = i + 1'); });
    const second = await manager.backupIfChanged('shutdown');
    assert.ok(second && second !== first);
    assert.deepEqual(events, [`timer:${first}`, `shutdown:${second}`]);
    assert.deepEqual(listBackups(dir).map((b) => b.name), [second, first]);
    assert.equal(listDir(dir).filter((n) => n.endsWith('.tmp')).length, 0);
    assert.equal(fs.statSync(path.join(dir, first!)).mode & 0o777, 0o600);
  } finally {
    await client.close();
    removeDir(dir);
  }
});

test('a start after a crash knows a backup is needed: the first write after a backup leaves a marker', async () => {
  const dir = tmp();
  const dataDir = path.join(dir, 'Local');
  const pgDir = path.join(dataDir, 'pgdata');
  const backupDir = path.join(dir, 'Backups');
  const pendingFile = path.join(dataDir, 'changes-since-backup');
  const open = async () => {
    const client = await PGlite.create({ dataDir: pgDir });
    let manager: BackupManager | null = null;
    const writes = trackWrites(client, () => manager?.noteWrite());
    manager = new BackupManager(client, backupDir, writes, () => {}, { pendingFile });
    return { client, manager };
  };
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    let { client, manager } = await open();
    await client.exec('create table t (i int)');
    assert.ok(fs.existsSync(pendingFile), 'the first write leaves the marker');
    assert.ok(await manager.backupNow('timer'));
    assert.ok(!fs.existsSync(pendingFile), 'a backup with nothing written meanwhile removes it');

    await client.query('insert into t values (1)');
    assert.ok(fs.existsSync(pendingFile));
    await client.query('insert into t values (2)');
    // The crash: no backup, no shutdown. (The process would die here; the client is only closed.)
    await client.close();

    ({ client, manager } = await open());
    assert.equal(manager.pendingAtStart, true);
    assert.equal(manager.dirty, true, 'counted as changed without a new write (before: dirty only after the next write)');
    const name = await manager.backupIfChanged('timer');
    assert.ok(name, 'the timer takes the backup');
    assert.ok(!fs.existsSync(pendingFile));
    await client.close();

    // A clean start after that: nothing pending, no backup.
    ({ client, manager } = await open());
    assert.equal(manager.pendingAtStart, false);
    assert.equal(manager.dirty, false);
    assert.equal(await manager.backupIfChanged('timer'), null);
    await client.close();

    // What the backup holds: both rows written before the crash.
    const tar = zlib.gunzipSync(fs.readFileSync(path.join(backupDir, name!)));
    const check = await PGlite.create({ loadDataDir: new Blob([tar], { type: 'application/x-tar' }) });
    try { assert.deepEqual((await check.query<{ i: number }>('select i from t order by i')).rows.map((r) => r.i), [1, 2]); } finally { await check.close(); }
  } finally { removeDir(dir); }
});

test('a write during a backup keeps the marker; without a marker file the count stays in memory as before', async () => {
  const dir = tmp();
  const client = await PGlite.create();
  try {
    const pendingFile = path.join(dir, 'changes-since-backup');
    let manager: BackupManager | null = null;
    const writes = trackWrites(client, () => manager?.noteWrite());
    manager = new BackupManager(client, path.join(dir, 'Backups'), writes, () => {}, {
      pendingFile,
      betweenDumpAndMedia: () => { void client.query('create table during (i int)'); }, // waits for the lock, counts after the dump
    });
    await client.exec('create table t (i int)');
    assert.ok(await manager.backupNow('timer'));
    for (let i = 0; i < 100 && !manager.dirty; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(manager.dirty, true, 'the write that waited is newer than the backup');
    assert.ok(fs.existsSync(pendingFile), 'and its marker stays');

    const plain = new BackupManager(client, path.join(dir, 'Plain'), trackWrites(client));
    assert.equal(plain.pendingAtStart, false);
    await client.query('insert into t values (1)');
    assert.equal(plain.dirty, true);
  } finally {
    await client.close();
    removeDir(dir);
  }
});

test('the timer takes a backup only when there were changes', async () => {
  const dir = tmp();
  const client = await PGlite.create();
  try {
    await client.exec('create table t (i int)');
    const manager = new BackupManager(client, dir, trackWrites(client));
    manager.start(40);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(listBackups(dir).length, 0, 'idle: no backups');
    await client.exec('insert into t values (1)');
    // Wait for the backup itself, not for a time: on a loaded machine a dump takes seconds
    // (1.5 s was not enough at load 60). Then let some more ticks pass: still one.
    for (let i = 0; i < 1200 && listBackups(dir).length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(listBackups(dir).length, 1, 'the change was backed up');
    await new Promise((r) => setTimeout(r, 300));
    manager.stop();
    assert.equal(listBackups(dir).length, 1, 'one change, one backup, however many ticks');
  } finally {
    await client.close();
    removeDir(dir);
  }
});

test('a backup taken in the middle of concurrent transactions is consistent', async () => {
  const dir = tmp();
  const pgDir = path.join(dir, 'pgdata');
  const { client } = await openPglite({ dir: pgDir });
  const ACCOUNTS = 20;
  const TOTAL = ACCOUNTS * 1000;
  try {
    await client.exec(`create table accounts (id int primary key, balance int not null);
      create table ledger (id serial primary key, from_id int not null, to_id int not null, amount int not null);
      insert into accounts select g, 1000 from generate_series(1, ${ACCOUNTS}) g;`);

    // Writers: each transfer is one transaction of three statements. A copy that caught one
    // half-done would not add up, or would have a ledger row without its two updates.
    let stop = false;
    let committed = 0;
    const writer = async (seed: number) => {
      for (let n = seed; !stop; n += 7) {
        const from = (n % ACCOUNTS) + 1;
        const to = ((n * 3 + 1) % ACCOUNTS) + 1;
        const amount = (n % 9) + 1;
        if (n % 5 === 0) {
          // Some transfers fail on purpose after their first statement: they must leave nothing.
          await client.transaction(async (tx) => {
            await tx.query('update accounts set balance = balance - $1 where id = $2', [amount, from]);
            throw new Error('abort');
          }).catch(() => {});
          continue;
        }
        await client.transaction(async (tx) => {
          await tx.query('update accounts set balance = balance - $1 where id = $2', [amount, from]);
          await new Promise((r) => setImmediate(r)); // let a backup try to slip in between
          await tx.query('update accounts set balance = balance + $1 where id = $2', [amount, to]);
          await tx.query('insert into ledger (from_id, to_id, amount) values ($1, $2, $3)', [from, to, amount]);
        });
        committed++;
      }
    };
    const writers = [1, 2, 3, 4].map(writer);

    const backups: { name: string; committedBefore: number }[] = [];
    // Each backup is taken after the writers have done a fixed amount of work since the last
    // one, not after a fixed time: a slow or busy machine then only makes the test take longer,
    // it cannot make it fail for lack of throughput.
    const progressed = async (target: number) => {
      const deadline = Date.now() + 120_000;
      while (committed < target) {
        if (Date.now() > deadline) throw new Error(`the writers stopped making progress at ${committed} of ${target} transfers`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    for (let i = 0; i < 6; i++) {
      await progressed((i + 1) * 20);
      const committedBefore = committed;
      backups.push({ name: await writeBackup(client, path.join(dir, 'Backups')), committedBefore });
    }
    stop = true;
    await Promise.all(writers);
    assert.ok(committed >= 120, `the writers were busy during the backups (${committed} transfers)`);

    let previousLedger = -1;
    for (const b of backups) {
      const restoreDir = path.join(dir, `restore-${b.name}`);
      await restoreBackup(path.join(dir, 'Backups'), restoreDir, b.name);
      const copy = await PGlite.create({ dataDir: restoreDir });
      try {
        const sum = (await copy.query<{ s: number }>('select sum(balance)::int as s from accounts')).rows[0].s;
        assert.equal(sum, TOTAL, `${b.name}: money was created or lost in the copy`);
        const ledger = (await copy.query<{ n: number }>('select count(*)::int as n from ledger')).rows[0].n;
        // Every account's balance is exactly what the ledger rows in the copy say.
        const mismatches = (await copy.query<{ n: number }>(`
          select count(*)::int as n from accounts a where a.balance <> 1000
            - coalesce((select sum(amount) from ledger where from_id = a.id), 0)
            + coalesce((select sum(amount) from ledger where to_id = a.id), 0)`)).rows[0].n;
        assert.equal(mismatches, 0, `${b.name}: a balance without its ledger row (half a transaction)`);
        assert.ok(ledger >= b.committedBefore, `${b.name}: everything committed before the backup is in it (${ledger} ≥ ${b.committedBefore})`);
        assert.ok(ledger >= previousLedger, 'later backups are not older');
        previousLedger = ledger;
        // The copy is a working database: it takes writes and passes an index check.
        await copy.exec(`insert into ledger (from_id, to_id, amount) values (1, 2, 0); reindex table accounts;`);
      } finally { await copy.close(); }
    }
  } finally {
    await client.close().catch(() => {});
    removeDir(dir);
  }
});

/** A small project database on disk, with a backup, closed again. */
async function seed(dir: string) {
  const pgDir = path.join(dir, 'Local', 'pgdata');
  const backupDir = path.join(dir, 'Backups');
  const { client } = await openPglite({ dir: pgDir });
  await client.exec(`insert into users (id, email, password_hash, name) values ('00000000-0000-4000-8000-000000000001', 'local@flimmer.local', '!', 'Me')`);
  await client.exec(`insert into workspaces (id, name, slug, owner_id) values ('00000000-0000-4000-8000-000000000002', 'W', 'w', '00000000-0000-4000-8000-000000000001')`);
  await client.exec(`insert into projects (id, workspace_id, name, created_by_id) values ('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'Min film', '00000000-0000-4000-8000-000000000001')`);
  const name = await writeBackup(client, backupDir, new Date(Date.now() - 60_000));
  // Written after the backup: lost by a restore, and the test says so.
  await client.exec(`update projects set name = 'Min film (omdöpt efter kopian)'`);
  await client.close();
  return { pgDir, backupDir, name };
}
const projectNames = async (pgDir: string) => {
  const { client } = await openPglite({ dir: pgDir });
  try { return (await client.query<{ name: string }>('select name from projects order by name')).rows.map((r) => r.name); } finally { await client.close(); }
};

test('a corrupted data folder does not open; restoring the latest backup brings the data back', async () => {
  const dir = tmp();
  try {
    const { pgDir, backupDir, name } = await seed(dir);
    assert.deepEqual(await projectNames(pgDir), ['Min film (omdöpt efter kopian)']);

    // Power loss, simulated: the control file and the write-ahead log are garbage.
    fs.writeFileSync(path.join(pgDir, 'global', 'pg_control'), Buffer.alloc(8192, 0x5a));
    for (const f of listDir(path.join(pgDir, 'pg_wal'))) {
      const p = path.join(pgDir, 'pg_wal', f);
      if (fs.statSync(p).isFile()) fs.writeFileSync(p, 'garbage');
    }
    await assert.rejects(openPglite({ dir: pgDir }), 'the corrupted database must not open');

    const result = await restoreBackup(backupDir, pgDir);
    assert.equal(result.name, name);
    assert.ok(result.movedAside && fs.existsSync(path.join(result.movedAside, 'global', 'pg_control')), 'the broken folder is kept, moved aside');
    assert.match(path.basename(result.movedAside!), /^pgdata\.broken-/);
    assert.deepEqual(await projectNames(pgDir), ['Min film'], 'the state of the backup: the later rename is gone');
    assert.equal(listDir(path.dirname(pgDir)).filter((n) => n.includes('restoring')).length, 0);
  } finally { removeDir(dir); }
});

test('a destroyed data folder: restore recreates it from the backup', async () => {
  const dir = tmp();
  try {
    const { pgDir, backupDir, name } = await seed(dir);
    removeDir(path.join(dir, 'Local'));
    assert.equal(hasDatabaseFiles(pgDir), false);
    fs.mkdirSync(path.join(dir, 'Local'));
    const result = await restoreBackup(backupDir, pgDir);
    assert.deepEqual(result, { name, movedAside: null, media: null });
    assert.equal(hasDatabaseFiles(pgDir), true);
    assert.deepEqual(await projectNames(pgDir), ['Min film']);
  } finally { removeDir(dir); }
});

test('restore skips a damaged newest backup and takes the newest that opens; with none it says so', async () => {
  const dir = tmp();
  try {
    const { pgDir, backupDir, name } = await seed(dir);
    const damaged = backupName(new Date());
    fs.writeFileSync(path.join(backupDir, damaged), fs.readFileSync(path.join(backupDir, name)).subarray(0, 4000));
    assert.equal(listBackups(backupDir)[0].name, damaged);
    assert.equal(listBackups(backupDir)[0].intact, false, 'listed, but as damaged');
    removeDir(pgDir);
    const result = await restoreBackup(backupDir, pgDir);
    assert.equal(result.name, name, 'fell back to the older, good backup');
    assert.deepEqual(await projectNames(pgDir), ['Min film']);
    // Asked for the damaged one by name: an error, and the data folder is left as it is.
    await assert.rejects(restoreBackup(backupDir, pgDir, damaged), /No backup could be restored/);
    assert.deepEqual(await projectNames(pgDir), ['Min film']);
    await assert.rejects(restoreBackup(backupDir, pgDir, 'flimmer-nope.tar.gz'), /No such backup/);
    await assert.rejects(restoreBackup(path.join(dir, 'empty'), pgDir), /There is no backup to restore/);
  } finally { removeDir(dir); }
});

test('a backup cut short or changed on disk is listed as damaged and never restored', async () => {
  const dir = tmp();
  try {
    const { pgDir, backupDir, name: good } = await seed(dir);
    const { client } = await openPglite({ dir: pgDir });
    const cut = await writeBackup(client, backupDir, new Date(Date.now() - 30_000));
    const changed = await writeBackup(client, backupDir, new Date(Date.now() - 20_000));
    await client.close();
    // Each backup has its length and sum beside it, and is intact as written.
    for (const n of [good, cut, changed]) {
      const sum = JSON.parse(fs.readFileSync(path.join(backupDir, sumName(n)), 'utf8'));
      assert.equal(sum.size, fs.statSync(path.join(backupDir, n)).size);
      assert.match(sum.sha256, /^[0-9a-f]{64}$/);
    }
    assert.deepEqual(listBackups(backupDir).map((b) => [b.name, b.intact, b.damage]), [[changed, true, null], [cut, true, null], [good, true, null]]);

    // The durability test's case: the newest-but-one cut to half its length. The newest: one byte changed in the
    // middle, the length the same (what gzip notices only when it unpacks it all).
    const cutFile = path.join(backupDir, cut);
    fs.truncateSync(cutFile, Math.floor(fs.statSync(cutFile).size / 2));
    const changedFile = path.join(backupDir, changed);
    const bytes = fs.readFileSync(changedFile);
    bytes[bytes.length >> 1] ^= 0xff;
    fs.writeFileSync(changedFile, bytes);
    const listed = listBackups(backupDir);
    assert.deepEqual(listed.map((b) => [b.name, b.intact, b.damage]), [[changed, false, 'checksum'], [cut, false, 'length'], [good, true, null]],
      'listed with the others, but marked');
    // Asked by name: refused, and the data folder is not touched.
    await assert.rejects(restoreBackup(backupDir, pgDir, cut), /damaged \(length\), not restored/);
    await assert.rejects(restoreBackup(backupDir, pgDir, changed), /damaged \(checksum\), not restored/);
    assert.deepEqual(await projectNames(pgDir), ['Min film (omdöpt efter kopian)']);
    // Without a name: the newest intact one, and the damaged ones are not even unpacked.
    const result = await restoreBackup(backupDir, pgDir);
    assert.equal(result.name, good);
    assert.deepEqual(await projectNames(pgDir), ['Min film']);

    // A backup from before sums: gzip checks its length and CRC-32, and an intact one gets its sum.
    fs.rmSync(path.join(backupDir, sumName(good)));
    const before = listDir(backupDir).length;
    assert.equal(checkBackup(backupDir, good), null);
    assert.ok(fs.existsSync(path.join(backupDir, sumName(good))), 'given its sum once checked');
    assert.equal(listDir(backupDir).length, before + 1);
    fs.rmSync(path.join(backupDir, sumName(cut)));
    assert.equal(checkBackup(backupDir, cut), 'unreadable', 'without a sum, a cut-short dump is refused by gzip');
    assert.ok(!fs.existsSync(path.join(backupDir, sumName(cut))), 'a damaged backup gets no sum');
  } finally { removeDir(dir); }
});
