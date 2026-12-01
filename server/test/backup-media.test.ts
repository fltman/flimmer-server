/**
 * Backups cover the media (src/local/backup.ts): every backup is a database copy plus a manifest
 * of the files under `uploads/` as of the same instant, and the files themselves are in a store
 * the backups share. What is proven here:
 *
 *  - the store holds each file once, as a file of its own (never a link to a live file), and a
 *    backup costs nothing per file that is already there;
 *  - consistency: uploads and deletions during a backup never leave a row without its file;
 *  - rotation removes the media only the removed backups named, and a purged file neither
 *    comes back nor is lost from an older backup that still refers to it;
 *  - restore brings back the database and the media, also when the media folder is gone;
 *  - "nothing changed, no backup" still holds.
 * Own temporary folders and databases; runs the same whatever DB_DRIVER the suite uses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { PGlite } from '@electric-sql/pglite';
import {
  BackupManager, backupName, backupUsage, collectStore, listBackups, manifestName, MEDIA_STORE, readManifest, restoreBackup,
  restoreMedia, rotateBackups, snapshotMedia, systemCloner, trackWrites, writeBackup, type Cloner,
} from '../src/local/backup.js';
import { openPglite } from '../src/db/pglite.js';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

const tmp = () => fs.realpathSync(tempDir('media'));
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** Contents that depend on the name: a file with the wrong bytes is noticed. */
const bytesFor = (name: string, size = 2000) => Buffer.alloc(size, createHash('sha256').update(name).digest());

interface Library { dir: string; pgDir: string; uploads: string; backups: string; client: PGlite }

/** A library on disk: the migrated database plus a table of media rows, and an uploads folder. */
async function library(): Promise<Library> {
  const dir = tmp();
  const pgDir = path.join(dir, 'Local', 'pgdata');
  const uploads = path.join(dir, 'Local', 'uploads');
  fs.mkdirSync(uploads, { recursive: true });
  const { client } = await openPglite({ dir: pgDir });
  await client.exec('create table test_media (id serial primary key, url text not null unique)');
  return { dir, pgDir, uploads, backups: path.join(dir, 'Backups'), client };
}
const fileOf = (root: string, url: string) => path.join(root, url.slice('/uploads/'.length));

/** As the server does it: the file first, complete, then the row. */
async function upload(lib: Library, url: string, bytes = bytesFor(url)) {
  const file = fileOf(lib.uploads, url);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  await lib.client.query('insert into test_media (url) values ($1)', [url]);
}
/** As the server does it: the row first, then the file. */
async function remove(lib: Library, url: string) {
  await lib.client.query('delete from test_media where url = $1', [url]);
  fs.rmSync(fileOf(lib.uploads, url), { force: true });
}
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
const store = (lib: Library) => path.join(lib.backups, MEDIA_STORE);
const manifest = (lib: Library, name: string) => readManifest(path.join(lib.backups, manifestName(name)))!;
/** The file a backup holds for a URL (in the store), or null when its manifest does not name it. */
function inBackup(lib: Library, name: string, url: string): string | null {
  const entry = manifest(lib, name).find((e) => e.path === url.slice('/uploads/'.length));
  return entry ? path.join(store(lib), entry.stored) : null;
}
const storeFiles = (lib: Library) => (listDir(store(lib), { recursive: true }) as string[])
  .filter((f) => fs.statSync(path.join(store(lib), f)).isFile()).sort();
const backup = (lib: Library, when = new Date(), hook?: () => Promise<void> | void, cloner?: Cloner) =>
  writeBackup(lib.client, lib.backups, when, { uploadsDir: lib.uploads, betweenDumpAndMedia: hook, cloner });

async function urlsIn(pgDir: string): Promise<string[]> {
  const { client } = await openPglite({ dir: pgDir });
  try { return (await client.query<{ url: string }>('select url from test_media order by url')).rows.map((r) => r.url); } finally { await client.close(); }
}
/** The media rows of a backup's database copy (restored into a scratch folder). */
async function urlsInBackup(lib: Library, name: string): Promise<string[]> {
  const scratch = path.join(lib.dir, `check-${name}`);
  await restoreBackup(lib.backups, scratch, name);
  try { return await urlsIn(scratch); } finally { removeDir(scratch); }
}
async function done(lib: Library) {
  await lib.client.close().catch(() => {});
  removeDir(lib.dir);
}

test('a backup holds the media: a manifest of every file, and the files in the store, each a file of its own', async () => {
  const lib = await library();
  try {
    await upload(lib, '/uploads/user/a.png');
    await upload(lib, '/uploads/audio/deep/er/b.wav', bytesFor('b', 70_000));
    fs.mkdirSync(path.join(lib.uploads, 'empty'));
    fs.symlinkSync('/etc/hosts', path.join(lib.uploads, 'link-out'));
    const first = await backup(lib, at(10));
    assert.deepEqual(listBackups(lib.backups).map((b) => [b.name, b.media]), [[first, true]]);
    assert.deepEqual(manifest(lib, first).map((e) => e.path).sort(), ['audio/deep/er/b.wav', 'user/a.png'], 'symbolic links are not followed or listed');
    assert.deepEqual(storeFiles(lib), ['audio/deep/er/b.wav', 'user/a.png'], 'the store has the same folders and names as uploads');
    for (const url of ['/uploads/user/a.png', '/uploads/audio/deep/er/b.wav']) {
      const live = fileOf(lib.uploads, url);
      const copy = inBackup(lib, first, url)!;
      assert.equal(sha(copy), sha(live), url);
      assert.notEqual(fs.statSync(copy).ino, fs.statSync(live).ino, 'a file of its own, not a hard link to the live one');
      assert.equal(fs.statSync(copy).nlink, 1);
      assert.ok(Math.abs(fs.statSync(copy).mtimeMs - fs.statSync(live).mtimeMs) < 2, 'with the original modification time');
    }

    // A second backup: nothing is cloned again; only the new file is added to the store.
    await upload(lib, '/uploads/user/c.png');
    let clonedNow: string[] = [];
    const counting: Cloner = async (files, dir) => { clonedNow.push(...files.map((f) => path.basename(f))); await systemCloner(files, dir); };
    const inode = fs.statSync(inBackup(lib, first, '/uploads/user/a.png')!).ino;
    const second = await backup(lib, at(5), undefined, counting);
    assert.deepEqual(clonedNow, ['c.png'], 'unchanged files cost nothing');
    assert.equal(inBackup(lib, second, '/uploads/user/a.png'), inBackup(lib, first, '/uploads/user/a.png'), 'one file, two backups');
    assert.equal(fs.statSync(inBackup(lib, second, '/uploads/user/a.png')!).ino, inode);
    assert.equal(inBackup(lib, first, '/uploads/user/c.png'), null, 'an older backup does not grow');
    assert.equal(sha(inBackup(lib, second, '/uploads/user/c.png')!), sha(fileOf(lib.uploads, '/uploads/user/c.png')));

    // The live file is rewritten in place: no backup changes, and the next backup has the new bytes.
    const before = sha(inBackup(lib, second, '/uploads/user/a.png')!);
    fs.writeFileSync(fileOf(lib.uploads, '/uploads/user/a.png'), bytesFor('a, rewritten', 2000));
    fs.utimesSync(fileOf(lib.uploads, '/uploads/user/a.png'), new Date(), new Date(Date.now() + 5000));
    await lib.client.query(`update test_media set url = url where url = '/uploads/user/a.png'`);
    clonedNow = [];
    const third = await backup(lib, new Date(), undefined, counting);
    assert.deepEqual(clonedNow, ['a.png']);
    assert.equal(sha(inBackup(lib, first, '/uploads/user/a.png')!), before);
    assert.equal(sha(inBackup(lib, second, '/uploads/user/a.png')!), before);
    assert.equal(sha(inBackup(lib, third, '/uploads/user/a.png')!), sha(fileOf(lib.uploads, '/uploads/user/a.png')));
    assert.match(path.basename(inBackup(lib, third, '/uploads/user/a.png')!), /^a\.png~\d+-2000$/, 'a changed file is a second entry in the store');
    assert.equal(inBackup(lib, third, '/uploads/user/c.png'), inBackup(lib, second, '/uploads/user/c.png'));
    // And once more without changes: the changed file's entry is found again, nothing is cloned.
    await lib.client.query(`update test_media set url = url`);
    clonedNow = [];
    const fourth = await backup(lib, new Date(Date.now() + 1000), undefined, counting);
    assert.deepEqual(clonedNow, []);
    assert.deepEqual(manifest(lib, fourth), manifest(lib, third));
    assert.equal(listDir(lib.backups).filter((n) => n.startsWith('.')).length, 0, 'no temporary files left');
    assert.deepEqual(listDir(store(lib)).sort(), ['audio', 'user'], 'nor in the store');
    assert.equal(fs.statSync(store(lib)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(lib.backups, manifestName(third))).mode & 0o777, 0o600);
  } finally { await done(lib); }
});

test('consistency, step by step: an upload and a deletion that arrive in the middle of a backup', async () => {
  const lib = await library();
  try {
    await upload(lib, '/uploads/user/kept.png');
    await upload(lib, '/uploads/user/deleted-during.png');
    let pendingInsert: Promise<unknown> = Promise.resolve();
    let pendingDelete: Promise<unknown> = Promise.resolve();
    let insertDone = false;
    let deleteDone = false;
    const name = await backup(lib, new Date(), async () => {
      // The database copy is taken; the media are not yet. Now, as two requests would:
      // 1. an upload: its file is written, its row waits for the backup's lock;
      fs.writeFileSync(fileOf(lib.uploads, '/uploads/user/new-during.png'), bytesFor('new-during'));
      pendingInsert = lib.client.query(`insert into test_media (url) values ('/uploads/user/new-during.png')`).then(() => { insertDone = true; });
      // 2. a deletion: the row first (it waits for the lock too), and only then the file.
      pendingDelete = lib.client.query(`delete from test_media where url = '/uploads/user/deleted-during.png'`)
        .then(() => { fs.rmSync(fileOf(lib.uploads, '/uploads/user/deleted-during.png')); deleteDone = true; });
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual([insertDone, deleteDone], [false, false], 'no statement runs between the database copy and the media snapshot');
    });
    await Promise.all([pendingInsert, pendingDelete]);
    assert.deepEqual([insertDone, deleteDone], [true, true], 'both went through once the backup was done');

    // The copy still has the deleted row, and its file; it does not have the new row.
    const rows = await urlsInBackup(lib, name);
    assert.deepEqual(rows, ['/uploads/user/deleted-during.png', '/uploads/user/kept.png']);
    for (const url of rows) assert.equal(sha(inBackup(lib, name, url)!), sha256(bytesFor(url)), `${url} is in the backup, whole`);
    assert.equal(fs.existsSync(fileOf(lib.uploads, '/uploads/user/deleted-during.png')), false);

    // The next backup is the other way round.
    const next = await backup(lib);
    assert.deepEqual(await urlsInBackup(lib, next), ['/uploads/user/kept.png', '/uploads/user/new-during.png']);
    assert.equal(inBackup(lib, next, '/uploads/user/deleted-during.png'), null);
    assert.equal(sha(inBackup(lib, next, '/uploads/user/new-during.png')!), sha256(bytesFor('/uploads/user/new-during.png'.replace('/uploads/user/', '').replace('.png', ''))));
  } finally { await done(lib); }
});
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

test('consistency under load: uploads and deletions run all the time, and in every backup each row has its file', async () => {
  const lib = await library();
  try {
    let stop = false;
    let uploaded = 0;
    let deleted = 0;
    const live: string[] = [];
    const yieldNow = () => new Promise((r) => setImmediate(r));
    const uploader = async (seed: number) => {
      for (let n = 0; !stop; n++) {
        const url = `/uploads/${['user', 'audio', 'generated'][n % 3]}/u${seed}-${n}.bin`;
        // A file that is written in two steps, like a streamed upload: half, a pause, the rest.
        const file = fileOf(lib.uploads, url);
        const bytes = bytesFor(url, 3000 + (n % 7) * 500);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes.subarray(0, 1000));
        await yieldNow();
        fs.appendFileSync(file, bytes.subarray(1000));
        await lib.client.query('insert into test_media (url) values ($1)', [url]);
        live.push(url);
        uploaded++;
        await yieldNow();
      }
    };
    const deleter = async () => {
      while (!stop) {
        const url = live.length > 5 ? live.splice(Math.floor(live.length / 2), 1)[0] : null;
        if (url) { await remove(lib, url); deleted++; }
        await new Promise((r) => setTimeout(r, 2));
      }
    };
    const workers = [uploader(1), uploader(2), uploader(3), deleter()];

    const names: string[] = [];
    // Each backup is taken after a fixed amount of uploading and deleting since the last one,
    // not after a fixed time, so that a busy machine cannot fail the test for lack of throughput.
    const progressed = async (uploads: number, deletions: number) => {
      const deadline = Date.now() + 120_000;
      while (uploaded < uploads || deleted < deletions) {
        if (Date.now() > deadline) throw new Error(`the library stopped making progress at ${uploaded} of ${uploads} uploads, ${deleted} of ${deletions} deletions`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    for (let i = 0; i < 6; i++) {
      await progressed((i + 1) * 12, (i + 1) * 2);
      names.push(await backup(lib));
    }
    stop = true;
    await Promise.all(workers);
    assert.ok(uploaded >= 72 && deleted >= 12, `the library was busy during the backups (${uploaded} uploads, ${deleted} deletions)`);

    let previous = -1;
    for (const name of names) {
      const rows = await urlsInBackup(lib, name);
      assert.ok(rows.length >= previous || deleted > 0);
      previous = rows.length;
      assert.ok(rows.length > 0, name);
      for (const url of rows) {
        const copy = inBackup(lib, name, url);
        assert.ok(copy && fs.existsSync(copy), `${name}: the row ${url} has no file in the backup`);
        assert.equal(sha(copy), sha256(bytesFor(url, fs.statSync(copy).size)), `${name}: ${url} is not whole`);
        assert.equal(fs.statSync(copy).size, 3000 + (Number(/-(\d+)\.bin$/.exec(url)![1]) % 7) * 500, `${name}: ${url} is cut short`);
      }
    }
  } finally { await done(lib); }
});

test('rotation removes what only the removed backups named; a purged file stays while an older backup names it, and is in no newer one', async () => {
  const lib = await library();
  // All on one calendar day, whatever the time is when the test runs.
  const noon = new Date(); noon.setHours(12, 0, 0, 0);
  const day = (minutesBefore: number) => new Date(noon.getTime() - minutesBefore * 60_000);
  const rotationNow = new Date(noon.getTime() + 60_000);
  try {
    await upload(lib, '/uploads/user/stays.png');
    await upload(lib, '/uploads/user/purged.png');
    await upload(lib, '/uploads/user/gone-early.png');
    const old = await backup(lib, new Date(2025, 0, 1, 12));
    await remove(lib, '/uploads/user/gone-early.png');
    const withIt = await backup(lib, day(30));
    // Moved to the trash and purged: the row, then the file.
    await remove(lib, '/uploads/user/purged.png');
    const without = await backup(lib, day(20));

    assert.equal(sha(inBackup(lib, withIt, '/uploads/user/purged.png')!), sha256(bytesFor('/uploads/user/purged.png')), 'the older backup still has what it refers to');
    assert.equal(inBackup(lib, without, '/uploads/user/purged.png'), null, 'it is not in a backup taken after the purge');
    assert.deepEqual(await urlsInBackup(lib, without), ['/uploads/user/stays.png']);
    assert.deepEqual(storeFiles(lib), ['user/gone-early.png', 'user/purged.png', 'user/stays.png']);

    // Eight newer backups: the 2025 one is outside the 10 newest and the last 7 days, and goes.
    const newer: string[] = [];
    for (let i = 0; i < 8; i++) newer.push(await backup(lib, day(10 - i)));
    assert.deepEqual(rotateBackups(lib.backups, rotationNow), [old]);
    assert.equal(fs.existsSync(path.join(lib.backups, manifestName(old))), false, 'the manifest goes with its backup');
    assert.deepEqual(storeFiles(lib), ['user/purged.png', 'user/stays.png'], 'the file only the removed backup named is gone; the purged one is still named');
    assert.equal(sha(inBackup(lib, withIt, '/uploads/user/purged.png')!), sha256(bytesFor('/uploads/user/purged.png')));

    // One more: now the last backup that names the purged file goes, and the file with it.
    newer.push(await backup(lib, day(1)));
    // An interrupted backup's leftovers: a manifest without its dump, and a dead helper's temporary files.
    const dead = await deadPid();
    const orphan = path.join(lib.backups, 'flimmer-20240101T000000000Z.media.json');
    const staleManifest = path.join(lib.backups, `.flimmer-20240101T000000000Z.media.json.${dead}.tmp`);
    const staleDump = path.join(lib.backups, `.flimmer-20240101T000000000Z.tar.gz.${dead}.tmp`);
    const staleIncoming = path.join(store(lib), `.incoming-${dead}`);
    const ownTemp = path.join(lib.backups, `.flimmer-20240101T000000001Z.tar.gz.${process.pid}.tmp`);
    fs.writeFileSync(orphan, JSON.stringify({ version: 1, files: [['user/never.png', 1, 1, 0]] }));
    for (const f of [staleManifest, staleDump, ownTemp]) fs.writeFileSync(f, 'x');
    fs.mkdirSync(staleIncoming);
    fs.writeFileSync(path.join(staleIncoming, 'x.png'), 'x');
    fs.writeFileSync(path.join(lib.backups, 'notes.txt'), 'mine');

    assert.deepEqual(rotateBackups(lib.backups, rotationNow), [withIt]);
    assert.deepEqual([orphan, staleManifest, staleDump, staleIncoming].map((p) => fs.existsSync(p)), [false, false, false, false], 'leftovers of an interrupted backup are removed');
    assert.deepEqual([ownTemp, path.join(lib.backups, 'notes.txt')].map((p) => fs.existsSync(p)), [true, true],
      'a running backup\'s own temporary file and anything that is not a backup stay');
    assert.deepEqual(storeFiles(lib), ['user/stays.png'], 'the purged file left with the last backup that named it');
    for (const name of [without, ...newer]) {
      assert.equal(inBackup(lib, name, '/uploads/user/purged.png'), null);
      assert.equal(sha(inBackup(lib, name, '/uploads/user/stays.png')!), sha256(bytesFor('/uploads/user/stays.png')), 'what the remaining backups name is untouched');
    }
    assert.equal(listBackups(lib.backups).length, 10);

    // A manifest that cannot be read: nothing is collected, rather a file too many than one too few.
    fs.writeFileSync(path.join(store(lib), 'user', 'unnamed.png'), 'x');
    const damaged = path.join(lib.backups, manifestName(without));
    const good = fs.readFileSync(damaged);
    fs.writeFileSync(damaged, '{"version":1,"files":[["user/st');
    assert.equal(collectStore(lib.backups), 0);
    assert.ok(fs.existsSync(path.join(store(lib), 'user', 'unnamed.png')));
    fs.writeFileSync(damaged, good);
    assert.equal(collectStore(lib.backups), 1);
    assert.deepEqual(storeFiles(lib), ['user/stays.png']);
  } finally { await done(lib); }
});

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0']);
  await new Promise((r) => child.once('exit', r));
  return child.pid!;
}

test('restore: the database destroyed AND a media file deleted; both come back, the file byte for byte', async () => {
  const lib = await library();
  try {
    await upload(lib, '/uploads/user/a.png', bytesFor('a', 150_000));
    await upload(lib, '/uploads/audio/b.wav', bytesFor('b', 90_000));
    await upload(lib, '/uploads/user/damaged.png');
    const expected = Object.fromEntries(['/uploads/user/a.png', '/uploads/audio/b.wav', '/uploads/user/damaged.png'].map((u) => [u, sha(fileOf(lib.uploads, u))]));
    const name = await backup(lib, at(5));
    // After the backup: one more upload (lost by the restore, as the test says), then the disaster.
    await upload(lib, '/uploads/user/after.png');
    await lib.client.close();
    removeDir(lib.pgDir);
    fs.rmSync(fileOf(lib.uploads, '/uploads/audio/b.wav'));
    fs.writeFileSync(fileOf(lib.uploads, '/uploads/user/damaged.png'), 'half a file');

    const result = await restoreBackup(lib.backups, lib.pgDir, undefined, lib.uploads);
    assert.equal(result.name, name);
    assert.deepEqual({ restored: result.media?.restored, replaced: result.media?.replaced, missing: result.media?.missing }, { restored: 1, replaced: 1, missing: 0 });
    assert.deepEqual(await urlsIn(lib.pgDir), Object.keys(expected).sort(), 'the database of the backup');
    for (const [url, hash] of Object.entries(expected)) assert.equal(sha(fileOf(lib.uploads, url)), hash, `${url}: byte for byte`);
    // The damaged file was moved aside, not deleted; a file the backup does not know is left alone.
    assert.match(path.basename(result.media!.movedAside!), /^uploads\.replaced-/);
    assert.equal(fs.readFileSync(path.join(result.media!.movedAside!, 'user', 'damaged.png'), 'utf8'), 'half a file');
    assert.ok(fs.existsSync(fileOf(lib.uploads, '/uploads/user/after.png')), 'nothing is deleted by a restore');
    // The restored file is its own file: changing it does not change the backup.
    assert.notEqual(fs.statSync(fileOf(lib.uploads, '/uploads/audio/b.wav')).ino, fs.statSync(inBackup(lib, name, '/uploads/audio/b.wav')!).ino);
    fs.appendFileSync(fileOf(lib.uploads, '/uploads/audio/b.wav'), 'more');
    assert.equal(sha(inBackup(lib, name, '/uploads/audio/b.wav')!), expected['/uploads/audio/b.wav']);
  } finally { await done(lib); }
});

test('restore when the whole media folder is gone, and when the whole data folder is', async () => {
  const lib = await library();
  try {
    const urls = ['/uploads/user/a.png', '/uploads/audio/x/b.wav', '/uploads/generated/c.mp4'];
    for (const url of urls) await upload(lib, url);
    const name = await backup(lib, at(5));
    await lib.client.close();

    removeDir(lib.uploads);
    removeDir(lib.pgDir);
    let result = await restoreBackup(lib.backups, lib.pgDir, undefined, lib.uploads);
    assert.deepEqual([result.name, result.media], [name, { restored: 3, replaced: 0, movedAside: null, missing: 0 }]);
    for (const url of urls) assert.equal(sha(fileOf(lib.uploads, url)), sha256(bytesFor(url)));
    assert.deepEqual(await urlsIn(lib.pgDir), [...urls].sort());

    removeDir(path.join(lib.dir, 'Local'));
    result = await restoreBackup(lib.backups, lib.pgDir, name, lib.uploads);
    assert.deepEqual(result.media, { restored: 3, replaced: 0, movedAside: null, missing: 0 });
    for (const url of urls) assert.equal(sha(fileOf(lib.uploads, url)), sha256(bytesFor(url)));

    // Restoring again changes nothing.
    result = await restoreBackup(lib.backups, lib.pgDir, name, lib.uploads);
    assert.deepEqual(result.media, { restored: 0, replaced: 0, movedAside: null, missing: 0 });
  } finally { await done(lib); }
});

test('restore takes media from the restored backup only: a purged file does not come back with a newer backup, and does with the older one', async () => {
  const lib = await library();
  try {
    await upload(lib, '/uploads/user/stays.png');
    await upload(lib, '/uploads/user/purged.png');
    const older = await backup(lib, at(30));
    await remove(lib, '/uploads/user/purged.png');
    const newer = await backup(lib, at(5));
    await lib.client.close();

    removeDir(lib.pgDir);
    removeDir(lib.uploads);
    assert.equal((await restoreBackup(lib.backups, lib.pgDir, undefined, lib.uploads)).name, newer);
    assert.deepEqual(await urlsIn(lib.pgDir), ['/uploads/user/stays.png']);
    assert.deepEqual(listDir(path.join(lib.uploads, 'user')), ['stays.png'], 'the purged file did not come back');

    // Choosing the older backup is choosing the library with that file in it.
    await restoreBackup(lib.backups, lib.pgDir, older, lib.uploads);
    assert.deepEqual(await urlsIn(lib.pgDir), ['/uploads/user/purged.png', '/uploads/user/stays.png']);
    assert.equal(sha(fileOf(lib.uploads, '/uploads/user/purged.png')), sha256(bytesFor('/uploads/user/purged.png')));
  } finally { await done(lib); }
});

test('a backup from before media were covered still restores its database, and touches no media', async () => {
  const lib = await library();
  try {
    await upload(lib, '/uploads/user/a.png');
    const name = await writeBackup(lib.client, lib.backups, at(5));
    assert.deepEqual(listBackups(lib.backups).map((b) => b.media), [false]);
    await lib.client.close();
    removeDir(lib.pgDir);
    removeDir(lib.uploads);
    const result = await restoreBackup(lib.backups, lib.pgDir, undefined, lib.uploads);
    assert.deepEqual([result.name, result.media], [name, null]);
    assert.deepEqual(await urlsIn(lib.pgDir), ['/uploads/user/a.png']);
    assert.equal(fs.existsSync(lib.uploads), false);
  } finally { await done(lib); }
});

test('nothing changed, no backup: also with media; an upload (a file and its row) is a change', async () => {
  const lib = await library();
  try {
    await upload(lib, '/uploads/user/a.png');
    const manager = new BackupManager(lib.client, lib.backups, trackWrites(lib.client), () => {}, { uploadsDir: lib.uploads });
    assert.equal(await manager.backupIfChanged('timer'), null, 'nothing was written since the manager started');
    await lib.client.query('select count(*) from test_media');
    assert.equal(await manager.backupIfChanged('timer'), null, 'reading is not a change');
    assert.equal(fs.existsSync(lib.backups) ? listDir(lib.backups).length : 0, 0);

    await upload(lib, '/uploads/user/b.png');
    assert.equal(manager.dirty, true, 'an upload always ends with a row');
    const first = await manager.backupIfChanged('timer');
    assert.ok(first);
    assert.deepEqual(manifest(lib, first!).map((e) => e.path).sort(), ['user/a.png', 'user/b.png']);
    assert.equal(await manager.backupIfChanged('timer'), null, 'the backup itself is not a change');
    assert.equal(await manager.backupIfChanged('shutdown'), null);
    assert.equal(listBackups(lib.backups).length, 1);

    // A file that no row refers to (a cache, a half-finished upload) is not a change by itself;
    // it is in the next backup that something else causes.
    fs.writeFileSync(path.join(lib.uploads, 'user', 'no-row.tmp'), 'x');
    assert.equal(await manager.backupIfChanged('timer'), null);
    await remove(lib, '/uploads/user/a.png');
    const second = await manager.backupIfChanged('timer');
    assert.ok(second && second !== first);
    assert.deepEqual(manifest(lib, second!).map((e) => e.path).sort(), ['user/b.png', 'user/no-row.tmp']);
  } finally { await done(lib); }
});

test('the cloner: whole files with their times, names with spaces, a vanished file skipped, many files; and a copy where cp is no use', async () => {
  const dir = tmp();
  try {
    const from = path.join(dir, 'from');
    const to = path.join(dir, 'to');
    fs.mkdirSync(from); fs.mkdirSync(to);
    const names = ['plain.bin', 'med mellanslag och åäö.bin', '-dash.bin', "quote'\".bin", ...Array.from({ length: 230 }, (_, i) => `n${i}.bin`)];
    for (const n of names) fs.writeFileSync(path.join(from, n), bytesFor(n, 500 + n.length));
    fs.utimesSync(path.join(from, 'plain.bin'), new Date(2024, 4, 5, 6, 7, 8), new Date(2024, 4, 5, 6, 7, 8));
    await systemCloner([...names.map((n) => path.join(from, n)), path.join(from, 'vanished.bin')], to);
    assert.deepEqual(listDir(to).sort(), [...names].sort());
    for (const n of names) assert.equal(sha(path.join(to, n)), sha(path.join(from, n)), n);
    assert.equal(fs.statSync(path.join(to, 'plain.bin')).mtime.getFullYear(), 2024);
    assert.notEqual(fs.statSync(path.join(to, 'plain.bin')).ino, fs.statSync(path.join(from, 'plain.bin')).ino);
    // A destination cp cannot write into (a file where the folder should be): Node's copy reports it.
    fs.writeFileSync(path.join(dir, 'not-a-folder'), 'x');
    await assert.rejects(systemCloner([path.join(from, 'plain.bin')], path.join(dir, 'not-a-folder')));
  } finally { removeDir(dir); }
});

test('a volume that cannot clone: each file is copied once, however many backups; the media are stored once, not once per backup', async () => {
  const lib = await library();
  try {
    for (let i = 0; i < 5; i++) await upload(lib, `/uploads/user/f${i}.bin`, bytesFor(`f${i}`, 40_000));
    // What cloning is where the volume does not support it: an ordinary copy.
    let copies = 0;
    const plainCopy: Cloner = async (files, targetDir) => {
      for (const from of files) {
        copies++;
        const to = path.join(targetDir, path.basename(from));
        fs.writeFileSync(to, fs.readFileSync(from));
        fs.utimesSync(to, fs.statSync(from).atime, fs.statSync(from).mtime);
      }
    };
    for (let i = 0; i < 6; i++) {
      const result = await snapshotMedia(lib.uploads, store(lib), plainCopy);
      assert.deepEqual([result.entries.length, result.cloned, result.reused], i === 0 ? [5, 5, 0] : [5, 0, 5], `backup ${i + 1}`);
    }
    assert.equal(copies, 5, 'each file was copied once, for the first backup');
    assert.equal(storeFiles(lib).length, 5, 'six backups, five files on disk');
    const bytes = storeFiles(lib).reduce((sum, f) => sum + fs.statSync(path.join(store(lib), f)).size, 0);
    assert.equal(bytes, 5 * 40_000);
    // One new file: one more copy.
    await upload(lib, '/uploads/user/f5.bin', bytesFor('f5', 40_000));
    const result = await snapshotMedia(lib.uploads, store(lib), plainCopy);
    assert.deepEqual([result.entries.length, result.cloned, result.reused, copies], [6, 1, 5, 6]);
  } finally { await done(lib); }
});

test('what the backups hold: the store once, whatever the number of backups, and what only the backups still have', async () => {
  const lib = await library();
  try {
    await upload(lib, '/uploads/user/a.bin', bytesFor('a', 10_000));
    await upload(lib, '/uploads/user/b.bin', bytesFor('b', 30_000));
    const first = await backup(lib, at(10));
    const second = await backup(lib, at(5));
    let usage = backupUsage(lib.backups, lib.uploads);
    assert.deepEqual(usage.backups.map((b) => [b.name, b.mediaFiles, b.mediaBytes]), [[second, 2, 40_000], [first, 2, 40_000]]);
    assert.deepEqual([usage.mediaFiles, usage.mediaBytes], [2, 40_000], 'two backups, each file once');
    assert.equal(usage.mediaOnlyInBackupsBytes, 0, 'everything is also live');
    assert.equal(usage.databaseBytes, fs.statSync(path.join(lib.backups, first)).size + fs.statSync(path.join(lib.backups, second)).size);

    await remove(lib, '/uploads/user/b.bin');
    usage = backupUsage(lib.backups, lib.uploads);
    assert.deepEqual([usage.mediaBytes, usage.mediaOnlyInBackupsBytes], [40_000, 30_000], 'the deleted file is now held by the backups alone');
    assert.deepEqual(backupUsage(path.join(lib.dir, 'nowhere'), lib.uploads), { backups: [], databaseBytes: 0, mediaBytes: 0, mediaFiles: 0, mediaOnlyInBackupsBytes: 0, mediaCopy: null });
  } finally { await done(lib); }
});

test('restoreMedia by itself: missing, identical, same bytes with another time, different, a stored version, and a manifest that points elsewhere', async () => {
  const dir = tmp();
  try {
    const storeDir = path.join(dir, 'media');
    const uploads = path.join(dir, 'uploads');
    const put = (root: string, rel: string, body: string, when?: Date) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
      if (when) fs.utimesSync(path.join(root, rel), when, when);
    };
    const then = new Date(2026, 0, 2, 3, 4, 5);
    for (const [rel, body] of [['a/missing.bin', 'one'], ['a/same.bin', 'two'], ['touched.bin', 'three'], ['different.bin', 'four'],
      ['versioned.bin~1-7', 'version'], ['not-named.bin', 'only in the store']]) put(storeDir, rel, body, then);
    put(uploads, 'a/same.bin', 'two', then);
    put(uploads, 'touched.bin', 'three', new Date(2020, 0, 1));
    put(uploads, 'different.bin', 'FOUR', new Date(2021, 0, 1)); // same size, other bytes
    put(uploads, 'extra.bin', 'mine');
    const manifestFile = path.join(dir, 'flimmer-x.media.json');
    const row = (p: string, stored: string | 0 = 0) => [p, fs.statSync(path.join(storeDir, stored || p)).size, then.getTime(), stored];
    fs.writeFileSync(manifestFile, JSON.stringify({ version: 1, files: [
      row('a/missing.bin'), row('a/same.bin'), row('touched.bin'), row('different.bin'), row('versioned.bin', 'versioned.bin~1-7'),
      ['lost.bin', 3, 1, 0], ['../outside.bin', 3, 1, 'a/missing.bin'], ['inside.bin', 3, 1, '../../etc/hosts'],
    ] }));

    const result = await restoreMedia(manifestFile, storeDir, uploads, 'T');
    assert.deepEqual(result, { restored: 2, replaced: 1, movedAside: `${uploads}.replaced-T`, missing: 1 });
    assert.equal(fs.readFileSync(path.join(uploads, 'a/missing.bin'), 'utf8'), 'one');
    assert.equal(fs.readFileSync(path.join(uploads, 'different.bin'), 'utf8'), 'four');
    assert.equal(fs.readFileSync(path.join(uploads, 'versioned.bin'), 'utf8'), 'version', 'a stored version comes back under its real name');
    assert.equal(fs.statSync(path.join(uploads, 'versioned.bin')).mtime.getTime(), then.getTime());
    assert.equal(fs.readFileSync(path.join(uploads, 'extra.bin'), 'utf8'), 'mine');
    assert.deepEqual(listDir(uploads).sort(), ['a', 'different.bin', 'extra.bin', 'touched.bin', 'versioned.bin'],
      'what the manifest does not name stays in the store; nothing is written outside uploads');
    assert.equal(fs.existsSync(path.join(dir, 'outside.bin')), false);
    assert.deepEqual(listDir(`${uploads}.replaced-T`), ['different.bin'], 'same bytes with another time are left alone');
    assert.equal(fs.readFileSync(path.join(`${uploads}.replaced-T`, 'different.bin'), 'utf8'), 'FOUR');
    assert.equal(listDir(dir).some((n) => n.includes('restoring')), false);
    await assert.rejects(restoreMedia(path.join(dir, 'nope.json'), storeDir, uploads, 'T'), /cannot be read/);
  } finally { removeDir(dir); }
});

test('a failed backup leaves nothing behind and is not listed', async () => {
  const lib = await library();
  try {
    await upload(lib, '/uploads/user/a.png');
    await assert.rejects(backup(lib, new Date(), () => { throw new Error('disk full'); }), /disk full/);
    assert.deepEqual(listBackups(lib.backups), []);
    assert.deepEqual(listDir(lib.backups), [], 'the failure came before anything reached the store');
    // And the database is not left locked.
    await upload(lib, '/uploads/user/b.png');
    assert.equal(backupName(new Date()).length, (await backup(lib)).length);
  } finally { await done(lib); }
});
