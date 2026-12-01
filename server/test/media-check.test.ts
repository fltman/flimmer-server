/**
 * Missing media and the cloning fallback (src/local/media-check.ts, src/local/backup.ts).
 *
 *  - which rows count as a reference to a file under uploads (every table and column of
 *    FILE_REFERENCES), and what does not (external URLs, data: URLs, text, `..`);
 *  - the schema has no file column the list does not know;
 *  - a referenced file that is deleted is reported, with whether the backups hold it; restoring
 *    brings back identical bytes, reports a file that was never backed up as not restorable,
 *    and changes nothing else on disk; a file that exists is never overwritten;
 *  - a backup taken while a file is missing does not forget it: the manifest goes on naming the
 *    store's copy and rotation keeps it, for as long as the database refers to it;
 *  - a first-frame picture of an animated still (`thumbs/<name>.first-frame.png`): nothing to
 *    report while its source is referenced, an orphan when it is not, never "missing";
 *  - cloning that is refused: the backup copies instead, succeeds, says so once, and reports it;
 *  - what the check costs for 5 000 files.
 * Own temporary folders and embedded databases with the real schema; no helper process.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import {
  BackupManager, backupUsage, cloningWith, collectStore, listBackups, locateInStore, manifestName, MEDIA_STORE, readManifest,
  readMediaCopy, rotateBackups, systemCloner, trackWrites, writeBackup, type Cloner, type MediaCopy,
} from '../src/local/backup.js';
import { findMissing, MAX_NAMES, MediaChecker, orphanedFirstFrames, referencedFiles, restoreFiles, uploadsRelative } from '../src/local/media-check.js';
import { FILE_REFERENCES } from '../src/lib/file-references.js';
import { openPglite } from '../src/db/pglite.js';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

const tmp = () => fs.realpathSync(tempDir('mediacheck'));
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const bytesFor = (name: string, size = 3000) => Buffer.alloc(size, createHash('sha256').update(name).digest());

interface Library { dir: string; uploads: string; backups: string; client: PGlite; user: string; workspace: string; project: string }

/** A library with the real schema: one user, workspace and project to hang rows on. */
async function library(): Promise<Library> {
  const dir = tmp();
  const uploads = path.join(dir, 'Local', 'uploads');
  fs.mkdirSync(uploads, { recursive: true });
  const { client } = await openPglite({ dir: path.join(dir, 'Local', 'pgdata') });
  const [user, workspace, project] = [randomUUID(), randomUUID(), randomUUID()];
  await client.query(`insert into users (id, email, password_hash, name) values ($1, 'a@b.test', 'x', 'A')`, [user]);
  await client.query(`insert into workspaces (id, name, slug, owner_id) values ($1, 'W', 'w', $2)`, [workspace, user]);
  await client.query(`insert into projects (id, workspace_id, name, created_by_id) values ($1, $2, 'P', $3)`, [project, workspace, user]);
  return { dir, uploads, backups: path.join(dir, 'Backups'), client, user, workspace, project };
}
async function done(lib: Library) {
  await lib.client.close().catch(() => {});
  removeDir(lib.dir);
}
function put(lib: Library, rel: string, bytes = bytesFor(rel)) {
  const file = path.join(lib.uploads, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}
/** As the server does it: the file first, then the row. An asset with its picture. */
async function asset(lib: Library, rel: string, opts: { thumb?: string; write?: boolean; bytes?: Buffer } = {}) {
  if (opts.write !== false) put(lib, rel, opts.bytes);
  if (opts.thumb && opts.write !== false) put(lib, opts.thumb);
  await lib.client.query(
    `insert into assets (workspace_id, project_id, type, url, thumbnail_url, filename, mime_type, file_size, created_by_id)
     values ($1, $2, 'image', $3, $4, $5, 'image/png', 1, $6)`,
    [lib.workspace, lib.project, `/uploads/${rel}`, opts.thumb ? `/uploads/${opts.thumb}` : null, path.basename(rel), lib.user]);
}
const backup = (lib: Library, when = new Date(), extra: Parameters<typeof writeBackup>[3] = {}) =>
  writeBackup(lib.client, lib.backups, when, { uploadsDir: lib.uploads, ...extra });
const manifest = (lib: Library, name: string) => readManifest(path.join(lib.backups, manifestName(name)))!;
const stored = (lib: Library, rel: string) => path.join(lib.backups, MEDIA_STORE, rel);

/** Every file and folder under `root` with what identifies its content. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of listDir(root, { recursive: true }) as string[]) {
    const stat = fs.lstatSync(path.join(root, rel));
    out[rel] = stat.isFile() ? `${stat.size} ${Math.floor(stat.mtimeMs)} ${sha(path.join(root, rel))}` : stat.isDirectory() ? 'dir' : 'other';
  }
  return out;
}

test('what names a file under uploads, and what does not', () => {
  const root = '/data/Application Support/Local/uploads';
  const cases: [unknown, string | null][] = [
    ['/uploads/user/a.png', 'user/a.png'],
    ['uploads/user/a.png', 'user/a.png'],
    ['/uploads/psd-link/x.psd?t=1731700000', 'psd-link/x.psd'],
    ['/uploads/user/a%20b.png#frag', 'user/a b.png'],
    ['http://localhost:3001/uploads/generated/v.mp4', 'generated/v.mp4'],
    ['http://127.0.0.1:52011/uploads/generated/v.mp4?x=1', 'generated/v.mp4'],
    [`${root}/script-chat-attachments/att.png`, 'script-chat-attachments/att.png'],
    ['uploads/ are mentioned here', null],
    ['/uploads/user/5f0c.my clip', 'user/5f0c.my clip'],     // an upload keeps its extension, whatever it is
    ['uploads/user/a b.png', null],
    ['https://cdn.example.com/uploads/user/a.png', null],   // someone else's server
    ['https://fal.media/files/x.png', null],
    ['data:image/png;base64,AAAA', null],
    ['/uploads/', null],
    ['/uploads/../secrets.json', null],
    ['/uploads/user/%2e%2e/%2e%2e/secrets.json', null],
    ['/uploadsX/a.png', null],
    ['/uploads/.purge-log/purge.jsonl', null],
    ['see /uploads/user/a.png for the picture', null],
    ['/data/Application Support/Local/uploads-other/a.png', null],
    ['', null], [null, null], [17, null], [{ url: '/uploads/user/a.png' }, null],
  ];
  for (const [value, expected] of cases) assert.equal(uploadsRelative(value, root), expected, JSON.stringify(value));
});

test('every table and column that stores a file is read: assets, versions, canvas, pictures, audio, voice-overs, 3D, avatars, attachments', async () => {
  const lib = await library();
  try {
    const q = (sql: string, params: unknown[] = []) => lib.client.query(sql, params);
    await asset(lib, 'user/still.png', { thumb: 'thumbs/still.webp' });
    await asset(lib, 'generated/take.mp4');
    await q(`update assets set deleted_at = now() where url = '/uploads/generated/take.mp4'`); // in the trash: still counts
    await asset(lib, 'user/remote.png', { write: false });
    await q(`update assets set url = 'https://fal.media/files/remote.png' where filename = 'remote.png'`);
    const assetId = (await lib.client.query<{ id: string }>(`select id from assets limit 1`)).rows[0].id;
    await q(`insert into asset_versions (asset_id, version, url, thumbnail_url, width, height) values ($1, 1, '/uploads/user/v1.png', '/uploads/thumbs/v1.webp', 1, 1)`, [assetId]);
    await q(`insert into canvas_objects (id, project_id, type, data) values ('n1', $1, 'image', $2)`,
      [lib.project, JSON.stringify({ url: '/uploads/user/node.png', thumbnailUrl: 'http://localhost:3001/uploads/thumbs/node.webp', text: 'about /uploads/user/prose.png' })]);
    await q(`insert into canvas_objects (id, project_id, type, data) values ('n2', $1, 'sticky_note', $2)`,
      [lib.project, JSON.stringify({ text: 'uploads/ are mentioned here', nested: { list: [{ src: '/uploads/user/deep.png' }] } })]);
    await q(`insert into canvas_versions (scene_id, name, nodes, thumbnail, created_by) values ('s', 'v', $1, '/uploads/thumbs/canvas.webp', 'x')`,
      [JSON.stringify([{ data: { url: '/uploads/user/saved-node.png' } }])]);
    await q(`update projects set thumbnail_url = '/uploads/user/project.png' where id = $1`, [lib.project]);
    await q(`update users set avatar_url = '/uploads/avatars/me.png' where id = $1`, [lib.user]);
    await q(`insert into audio_tracks (project_id, filename, original_name, url) values ($1, 'a.wav', 'a.wav', '/uploads/audio/a.wav')`, [lib.project]);
    await q(`insert into world3d_models (id, workspace_id, filename, original_name, url, format, file_size) values ('m', $1, 'w.glb', 'w.glb', '/uploads/3d-models/w.glb', 'glb', 1)`, [lib.workspace]);
    await q(`insert into script_chat_attachments (project_id, user_id, name, mime_type, size_bytes, kind, storage_path) values ($1, $2, 'bild.png', 'image/png', 1, 'image', $3)`,
      [lib.project, lib.user, path.join(lib.uploads, 'script-chat-attachments', 'att.png')]);
    await q(`insert into radio_plays (project_id, name, segments) values ($1, 'r', $2)`, [lib.project, JSON.stringify([{ characterName: 'A', line: 'hej', audioUrl: '/uploads/voiceover/line.mp3' }])]);
    await q(`insert into animatics (project_id, name, timeline) values ($1, 'a', $2)`, [lib.project, JSON.stringify([{ shotId: 'x', thumbnailUrl: '/uploads/thumbs/animatic.webp' }])]);
    await q(`insert into reference_pins (shot_id, scene_id, project_id, type, url, thumbnail_url, title, position) values ('s', 'c', $1, 'image', '/uploads/user/pin.png', '/uploads/thumbs/pin.webp', 'pin', '{"column":0,"order":0}')`, [lib.project]);

    const files = [...await referencedFiles(lib.client, lib.uploads)].sort();
    assert.deepEqual(files, [
      '3d-models/w.glb', 'audio/a.wav', 'avatars/me.png', 'generated/take.mp4', 'script-chat-attachments/att.png',
      'thumbs/animatic.webp', 'thumbs/canvas.webp', 'thumbs/node.webp', 'thumbs/pin.webp', 'thumbs/still.webp', 'thumbs/v1.webp',
      'user/deep.png', 'user/node.png', 'user/pin.png', 'user/project.png', 'user/saved-node.png', 'user/still.png', 'user/v1.png',
      'voiceover/line.mp3',
    ]);
  } finally { await done(lib); }
});

test('the schema has no file column that FILE_REFERENCES does not know', async () => {
  const lib = await library();
  try {
    const known = new Set(FILE_REFERENCES.flatMap((r) => r.columns.map((c) => `${r.table}.${c.replace('::text', '')}`)));
    // Text columns that look like a file reference and are not one.
    const notFiles = new Set([
      'custom_models.base_url',      // an API endpoint
    ]);
    const { rows } = await lib.client.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns
       where table_schema = 'public' and data_type = 'text'
         and (column_name ~ '(^|_)(url|thumbnail|path)$' or column_name ~ '^(url|thumbnail)')`);
    const unknown = rows.map((r) => `${r.table_name}.${r.column_name}`).filter((c) => !known.has(c) && !notFiles.has(c)).sort();
    assert.deepEqual(unknown, [], 'a new column that stores an upload path belongs in src/lib/file-references.ts (or in this test\'s list of columns that are not files)');
    // And every listed column exists.
    for (const ref of FILE_REFERENCES) {
      for (const column of ref.columns) await lib.client.query(`select ${column} from ${ref.table} limit 0`);
    }
  } finally { await done(lib); }
});

test('first-frame pictures: one whose source is referenced is nothing to report, one whose source is gone is an orphan, a missing one is not "missing"', async () => {
  const lib = await library();
  try {
    // An animated still that a film was made with: its first frame is in thumbs, named after it.
    await asset(lib, 'user/anim.gif', { thumb: 'thumbs/anim.webp' });
    put(lib, 'thumbs/anim.first-frame.png');
    // One in the trash counts as referenced: it can be restored.
    await asset(lib, 'generated/trashed.png');
    await lib.client.query(`update assets set deleted_at = now() where url = '/uploads/generated/trashed.png'`);
    put(lib, 'thumbs/trashed.first-frame.png');
    // An animated still no film was made with yet (or whose first frame was deleted): nothing is missing.
    await asset(lib, 'user/never-rendered.gif');
    // First frames whose source no row names: left by a purge before this was known, or by hand.
    put(lib, 'thumbs/gone.first-frame.png');
    put(lib, 'thumbs/anim.gif.first-frame.png');   // not `anim`'s: its source would be a file called `anim.gif.<ext>`
    // Not first frames, and not the check's business: an unreferenced thumbnail, and a look-alike elsewhere.
    put(lib, 'thumbs/gone.webp');
    put(lib, 'user/other.first-frame.png');
    put(lib, 'thumbs/.first-frame.png');
    await backup(lib, new Date(Date.now() - 60_000));
    const log: string[] = [];
    const checker = new MediaChecker(lib.client, lib.uploads, lib.backups, { log: (line) => log.push(line) });
    const before = tree(lib.uploads);

    let report = await checker.check();
    assert.deepEqual([report.referenced, report.missing, report.files], [4, 0, []], 'a first frame that is not there is not a missing file');
    assert.deepEqual([report.orphanedFirstFrames, report.orphanedFirstFrameFiles], [2, ['thumbs/anim.gif.first-frame.png', 'thumbs/gone.first-frame.png']]);
    assert.deepEqual(log.length, 1);
    assert.match(log[0], /^\[media\] 2 first-frame picture\(s\) in uploads\/thumbs belong to no file the database refers to any more \(nothing is deleted\)$/);
    assert.deepEqual(orphanedFirstFrames(new Set(['user/anim.gif', 'generated/trashed.png']), lib.uploads), report.orphanedFirstFrameFiles);
    assert.deepEqual(orphanedFirstFrames(new Set(), path.join(lib.dir, 'no-such-folder')), []);

    // The asset goes (as a purge removes it, here without its first frame): now that one is an orphan too.
    await lib.client.query(`delete from assets where url = '/uploads/user/anim.gif'`);
    fs.rmSync(path.join(lib.uploads, 'user/anim.gif'));
    fs.rmSync(path.join(lib.uploads, 'thumbs/anim.webp'));
    report = await checker.check();
    assert.deepEqual([report.missing, report.orphanedFirstFrames], [0, 3]);
    assert.deepEqual(report.orphanedFirstFrameFiles, ['thumbs/anim.first-frame.png', 'thumbs/anim.gif.first-frame.png', 'thumbs/gone.first-frame.png']);
    assert.equal(log.length, 2, 'said again when the number changed');
    await checker.check();
    assert.equal(log.length, 2, 'and not once per check');

    // The check and a restore delete nothing and write nothing: the orphans are only reported.
    const restored = await checker.restoreMissing();
    assert.deepEqual([restored.restored, restored.notRestored, restored.missingMedia.orphanedFirstFrames], [0, 0, 3]);
    delete before['user/anim.gif']; delete before['thumbs/anim.webp'];
    assert.deepEqual(tree(lib.uploads), before);

    // Only `MAX_NAMES` are listed; the count is complete.
    for (let i = 0; i < MAX_NAMES + 3; i++) put(lib, `thumbs/many-${String(i).padStart(2, '0')}.first-frame.png`, Buffer.alloc(1));
    report = await checker.check();
    assert.deepEqual([report.orphanedFirstFrames, report.orphanedFirstFrameFiles.length], [MAX_NAMES + 6, MAX_NAMES]);
  } finally { await done(lib); }
});

test('a deleted file is reported; restoring brings back identical bytes, says what it could not restore, and changes nothing else', async () => {
  const lib = await library();
  try {
    await asset(lib, 'user/a.png', { thumb: 'thumbs/a.webp' });
    await asset(lib, 'user/b.png');
    await asset(lib, 'audio/c.wav', { bytes: bytesFor('c', 70_000) });
    put(lib, 'user/unreferenced.bin');
    await backup(lib, new Date(Date.now() - 60_000));
    await asset(lib, 'user/never-backed-up.png'); // after the backup
    const log: string[] = [];
    const checker = new MediaChecker(lib.client, lib.uploads, lib.backups, { log: (line) => log.push(line) });

    let report = await checker.check();
    assert.deepEqual([report.referenced, report.missing, report.restorable, report.files, report.truncated], [5, 0, 0, [], false]);
    assert.deepEqual(log, [], 'nothing missing, nothing said');

    const shaA = sha(path.join(lib.uploads, 'user/a.png'));
    const shaC = sha(path.join(lib.uploads, 'audio/c.wav'));
    const mtimeC = fs.statSync(path.join(lib.uploads, 'audio/c.wav')).mtimeMs;
    fs.rmSync(path.join(lib.uploads, 'user/a.png'));
    fs.rmSync(path.join(lib.uploads, 'audio/c.wav'));
    fs.rmSync(path.join(lib.uploads, 'user/never-backed-up.png'));
    fs.rmSync(path.join(lib.uploads, 'user/unreferenced.bin')); // no row: not the check's business

    report = await checker.check();
    assert.deepEqual([report.referenced, report.missing, report.restorable], [5, 3, 2]);
    assert.deepEqual(report.files, [
      { path: 'audio/c.wav', inBackup: true }, { path: 'user/a.png', inBackup: true }, { path: 'user/never-backed-up.png', inBackup: false },
    ]);
    assert.equal(checker.last, report);
    assert.equal(log.length, 1);
    assert.match(log[0], /3 of 5 referenced media file\(s\) are missing; 2 can be restored/);
    await checker.check();
    assert.equal(log.length, 1, 'the same count is not logged again');

    const uploadsBefore = tree(lib.uploads);
    const backupsBefore = tree(lib.backups);
    const result = await checker.restoreMissing();
    assert.equal(result.restored, 2);
    assert.deepEqual(result.restoredFiles, ['audio/c.wav', 'user/a.png']);
    assert.equal(result.notRestored, 1);
    assert.deepEqual(result.notRestoredFiles, [{ path: 'user/never-backed-up.png', reason: 'not_in_backup' }]);
    assert.deepEqual([result.missingMedia.missing, result.missingMedia.restorable], [1, 0]);
    assert.deepEqual(result.missingMedia.files, [{ path: 'user/never-backed-up.png', inBackup: false }]);

    assert.equal(sha(path.join(lib.uploads, 'user/a.png')), shaA, 'identical bytes');
    assert.equal(sha(path.join(lib.uploads, 'audio/c.wav')), shaC);
    assert.ok(Math.abs(fs.statSync(path.join(lib.uploads, 'audio/c.wav')).mtimeMs - mtimeC) < 2, 'with its modification time: the next backup sees it as unchanged');
    for (const rel of ['user/a.png', 'audio/c.wav']) {
      const live = fs.statSync(path.join(lib.uploads, rel));
      assert.equal(live.nlink, 1, 'a file of its own');
      assert.notEqual(live.ino, fs.statSync(stored(lib, rel)).ino, 'not a link into the store');
    }
    const uploadsAfter = tree(lib.uploads);
    assert.deepEqual(Object.keys(uploadsAfter).filter((k) => !(k in uploadsBefore)).sort(), ['audio/c.wav', 'user/a.png'], 'only the two files are new');
    for (const [rel, was] of Object.entries(uploadsBefore)) assert.equal(uploadsAfter[rel], was, `${rel} is untouched`);
    assert.deepEqual(tree(lib.backups), backupsBefore, 'the backup folder is exactly as it was');
    assert.deepEqual(listDir(path.dirname(lib.uploads)).sort(), ['pgdata', 'uploads'], 'no staging folder left');
    assert.equal(fs.existsSync(path.join(lib.uploads, 'user/unreferenced.bin')), false, 'a file no row refers to is not brought back');

    // Once more: nothing to do, nothing changes.
    const again = await checker.restoreMissing();
    assert.deepEqual([again.restored, again.notRestored], [0, 1]);
    assert.deepEqual(tree(lib.uploads), uploadsAfter);
  } finally { await done(lib); }
});

test('restoring never overwrites: a file that exists is left alone, also one that appears while the copy is made', async () => {
  const lib = await library();
  try {
    await asset(lib, 'user/a.png');
    await asset(lib, 'user/b.png');
    await backup(lib);
    // a.png is rewritten by hand with other bytes: it exists, so it is none of the restore's business.
    fs.writeFileSync(path.join(lib.uploads, 'user/a.png'), 'mine now');
    fs.rmSync(path.join(lib.uploads, 'user/b.png'));
    // b.png comes back by other means while the restore is cloning it.
    const racing: Cloner = async (files, targetDir) => {
      await systemCloner(files, targetDir);
      fs.writeFileSync(path.join(lib.uploads, 'user/b.png'), 'put back by someone else');
    };
    const checker = new MediaChecker(lib.client, lib.uploads, lib.backups, { cloner: racing, log: () => {} });
    const result = await checker.restoreMissing();
    assert.deepEqual([result.restored, result.notRestored, result.missingMedia.missing], [0, 0, 0]);
    assert.equal(fs.readFileSync(path.join(lib.uploads, 'user/a.png'), 'utf8'), 'mine now');
    assert.equal(fs.readFileSync(path.join(lib.uploads, 'user/b.png'), 'utf8'), 'put back by someone else');
    assert.deepEqual(listDir(path.dirname(lib.uploads)).sort(), ['pgdata', 'uploads']);

    // A store copy that is damaged (shorter than it says) or a cloner that fails: reported, nothing half-written.
    fs.rmSync(path.join(lib.uploads, 'user/b.png'));
    const failing: Cloner = async () => { throw new Error('disk full'); };
    const { missing } = await findMissing(await referencedFiles(lib.client, lib.uploads), lib.uploads, lib.backups);
    const failed = await restoreFiles(missing, lib.uploads, lib.backups, failing);
    assert.deepEqual(failed, { restored: [], failed: [{ path: 'user/b.png', reason: 'failed', message: 'disk full' }] });
    assert.equal(fs.existsSync(path.join(lib.uploads, 'user/b.png')), false);
    // A manifest that points out of the store restores nothing from there.
    const outside = await restoreFiles(new Map([['user/b.png', '../../../etc/hosts']]), lib.uploads, lib.backups);
    assert.equal(outside.failed[0].reason, 'failed');
    assert.equal(fs.existsSync(path.join(lib.uploads, 'user/b.png')), false);
  } finally { await done(lib); }
});

test('a file changed in place and then lost comes back as its latest backed-up version; the list of names is bounded', async () => {
  const lib = await library();
  try {
    await asset(lib, 'user/a.png');
    await backup(lib, new Date(Date.now() - 120_000));
    fs.writeFileSync(path.join(lib.uploads, 'user/a.png'), bytesFor('a, second version', 4000));
    fs.utimesSync(path.join(lib.uploads, 'user/a.png'), new Date(), new Date(Date.now() + 5000));
    const second = await backup(lib, new Date(Date.now() - 60_000));
    const latest = sha(path.join(lib.uploads, 'user/a.png'));
    assert.match(manifest(lib, second)[0].stored, /^user\/a\.png~\d+-4000$/);
    fs.rmSync(path.join(lib.uploads, 'user/a.png'));
    assert.deepEqual([...locateInStore(lib.backups, ['user/a.png', 'user/nope.png'])], [['user/a.png', manifest(lib, second)[0].stored]]);
    const checker = new MediaChecker(lib.client, lib.uploads, lib.backups, { log: () => {} });
    assert.equal((await checker.restoreMissing()).restored, 1);
    assert.equal(sha(path.join(lib.uploads, 'user/a.png')), latest);

    for (let i = 0; i < MAX_NAMES + 5; i++) await asset(lib, `user/many-${String(i).padStart(2, '0')}.png`, { write: false });
    const report = await checker.check();
    assert.deepEqual([report.missing, report.restorable, report.files.length, report.truncated], [MAX_NAMES + 5, 0, MAX_NAMES, true]);
    assert.equal(report.files[0].path, 'user/many-00.png');
  } finally { await done(lib); }
});

test('a backup taken while a file is missing does not forget it: the manifests go on naming the store copy, and rotation keeps it', async () => {
  const lib = await library();
  const noon = new Date(); noon.setHours(12, 0, 0, 0);
  const day = (minutesBefore: number) => new Date(noon.getTime() - minutesBefore * 60_000);
  const rotationNow = new Date(noon.getTime() + 60_000);
  try {
    await asset(lib, 'user/lost.png');
    await asset(lib, 'user/stays.png');
    await asset(lib, 'user/purged.png');
    const original = sha(path.join(lib.uploads, 'user/lost.png'));
    const old = await backup(lib, new Date(2025, 0, 1, 12));
    const checker = new MediaChecker(lib.client, lib.uploads, lib.backups, { log: () => {} });

    // lost.png disappears although its row is there; purged.png is deleted the server's way (row, then file).
    fs.rmSync(path.join(lib.uploads, 'user/lost.png'));
    await lib.client.query(`delete from assets where url = '/uploads/user/purged.png'`);
    fs.rmSync(path.join(lib.uploads, 'user/purged.png'));

    // Ten newer backups, each told what is missing, as the helper's BackupManager does.
    const newer: string[] = [];
    for (let i = 0; i < 10; i++) {
      const missing = await checker.missingPaths();
      assert.deepEqual([...missing!], ['user/lost.png']);
      newer.push(await backup(lib, day(30 - i), { missing }));
    }
    for (const name of newer) {
      assert.deepEqual(manifest(lib, name).map((e) => e.path), ['user/lost.png', 'user/stays.png'], 'the missing file is still named; the purged one is not');
      assert.equal(manifest(lib, name).find((e) => e.path === 'user/lost.png')!.stored, 'user/lost.png');
    }
    // The only backup taken while the file existed goes.
    assert.deepEqual(rotateBackups(lib.backups, rotationNow, await checker.missingPaths()), [old]);
    assert.equal(sha(stored(lib, 'user/lost.png')), original, 'the store copy outlives the backup that made it');
    assert.equal(fs.existsSync(stored(lib, 'user/purged.png')), false, 'a file that was deleted on purpose leaves with the last backup that named it');
    const report = await checker.check();
    assert.deepEqual([report.missing, report.restorable], [1, 1]);
    assert.equal((await checker.restoreMissing()).restored, 1);
    assert.equal(sha(path.join(lib.uploads, 'user/lost.png')), original);
  } finally { await done(lib); }
});

test('rotation never removes the store copy of a missing referenced file, whatever the manifests say; not knowing removes nothing', async () => {
  const lib = await library();
  try {
    await asset(lib, 'user/lost.png');
    await asset(lib, 'user/other.png');
    const first = await backup(lib, new Date(Date.now() - 120_000));
    fs.rmSync(path.join(lib.uploads, 'user/lost.png'));
    // A backup that was NOT told (as before this check existed): its manifest forgets the file.
    const second = await backup(lib, new Date(Date.now() - 60_000));
    assert.deepEqual(manifest(lib, second).map((e) => e.path), ['user/other.png']);
    // The first backup is removed by hand, so no manifest names the store copy any more.
    fs.rmSync(path.join(lib.backups, first));
    fs.rmSync(path.join(lib.backups, manifestName(first)));
    fs.writeFileSync(path.join(lib.backups, MEDIA_STORE, 'user', 'lost.png~1700000000000-12'), 'an older version');
    fs.writeFileSync(path.join(lib.backups, MEDIA_STORE, 'user', 'nobody.png'), 'unnamed');

    assert.equal(collectStore(lib.backups, new Set(['user/lost.png'])), 1, 'only the file nobody names or misses goes');
    assert.deepEqual(listDir(path.join(lib.backups, MEDIA_STORE, 'user')).sort(), ['lost.png', 'lost.png~1700000000000-12', 'other.png']);
    // The next backup that is told finds the copy by its path and names it again.
    const checker = new MediaChecker(lib.client, lib.uploads, lib.backups, { log: () => {} });
    const third = await backup(lib, new Date(), { missing: await checker.missingPaths() });
    assert.deepEqual(manifest(lib, third).map((e) => e.path), ['user/lost.png', 'user/other.png']);

    // Through the manager: a check that fails (null) removes nothing from the store.
    fs.writeFileSync(path.join(lib.backups, MEDIA_STORE, 'user', 'nobody.png'), 'unnamed');
    fs.writeFileSync(path.join(lib.backups, 'flimmer-20240101T000000000Z.media.json'), JSON.stringify({ version: 1, files: [] })); // an orphan: rotation has work
    const manager = new BackupManager(lib.client, lib.backups, trackWrites(lib.client), () => {}, { uploadsDir: lib.uploads, missingMedia: async () => null });
    assert.ok(await manager.backupNow('test'));
    assert.ok(fs.existsSync(path.join(lib.backups, MEDIA_STORE, 'user', 'nobody.png')), 'not known what is missing: nothing is collected');
    assert.ok(fs.existsSync(stored(lib, 'user/lost.png')));
    // And one that answers: the unnamed file goes, the missing file's copy stays and is named.
    fs.writeFileSync(path.join(lib.backups, 'flimmer-20240101T000000000Z.media.json'), JSON.stringify({ version: 1, files: [] }));
    const telling = new BackupManager(lib.client, lib.backups, trackWrites(lib.client), () => {}, { uploadsDir: lib.uploads, missingMedia: () => checker.missingPaths() });
    await new Promise((r) => setTimeout(r, 5)); // a later name than the backup before
    const name = await telling.backupNow('test');
    assert.ok(name);
    assert.equal(fs.existsSync(path.join(lib.backups, MEDIA_STORE, 'user', 'nobody.png')), false);
    assert.deepEqual(manifest(lib, name!).map((e) => e.path), ['user/lost.png', 'user/other.png']);
    assert.equal(manager.lastError, null);
  } finally { await done(lib); }
});

test('cloning refused: the backup copies instead, succeeds, says so in one line, and reports it', async () => {
  const lib = await library();
  try {
    for (let i = 0; i < 7; i++) await asset(lib, `user/f${i}.bin`, { bytes: bytesFor(`f${i}`, 20_000 + i) });
    await asset(lib, 'audio/deep/g.wav');
    let attempts = 0;
    const refused = cloningWith(async () => { attempts++; throw Object.assign(new Error('spawn /bin/cp EPERM'), { code: 'EPERM' }); });
    const log: string[] = [];
    let noted: MediaCopy | null = null;
    const name = await backup(lib, new Date(Date.now() - 60_000), { cloner: refused, log: (line) => log.push(line), onMedia: (m) => { noted = m; } });

    assert.ok(attempts >= 1);
    assert.deepEqual(listBackups(lib.backups).map((b) => b.name), [name], 'the backup is there');
    assert.equal(manifest(lib, name).length, 8);
    for (const entry of manifest(lib, name)) {
      assert.equal(sha(stored(lib, entry.stored)), sha(path.join(lib.uploads, entry.path)), entry.path);
      assert.ok(Math.abs(fs.statSync(stored(lib, entry.stored)).mtimeMs - fs.statSync(path.join(lib.uploads, entry.path)).mtimeMs) < 2);
    }
    assert.equal(log.length, 1, 'one line for the backup, not one per file or folder');
    assert.match(log[0], /8 media file\(s\) were copied instead of cloned \(\/bin\/cp may not be run \(EPERM\)\)/);
    const expected = { method: 'copied', cloned: 0, copied: 8, reused: 0, reason: '/bin/cp may not be run (EPERM)' };
    assert.deepEqual({ ...noted!, bytes: undefined, spaceUsed: undefined }, { ...expected, bytes: undefined, spaceUsed: undefined });
    assert.deepEqual(readMediaCopy(path.join(lib.backups, manifestName(name))), noted);
    const usage = backupUsage(lib.backups, lib.uploads);
    assert.equal(usage.mediaCopy?.method, 'copied');
    assert.equal(usage.mediaCopy?.backup, name);
    assert.equal(usage.mediaCopy?.copied, 8);

    // The next backup has nothing new: no line, and the report still tells how the media got there.
    await lib.client.query(`update assets set filename = filename`);
    const second = await backup(lib, new Date(), { cloner: refused, log: (line) => log.push(line) });
    assert.equal(log.length, 1);
    assert.equal(readMediaCopy(path.join(lib.backups, manifestName(second)))?.method, 'unchanged');
    assert.equal(backupUsage(lib.backups, lib.uploads).mediaCopy?.backup, name);

    // Through the manager the same: a refused clone is not a failed backup.
    await asset(lib, 'user/later.bin');
    const manager = new BackupManager(lib.client, lib.backups, trackWrites(lib.client), () => {}, { uploadsDir: lib.uploads, cloner: refused, log: (line) => log.push(line) });
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(await manager.backupNow('test'));
    assert.equal(manager.lastError, null);
    assert.equal(log.length, 2);
    assert.equal(backupUsage(lib.backups, lib.uploads).mediaCopy?.copied, 1);
  } finally { await done(lib); }
});

test('cloning unavailable in other ways: no cp at all, a cp that copies nothing, a file that vanishes; and the real cloner says cloned', async () => {
  const dir = tmp();
  try {
    const from = path.join(dir, 'from');
    const to = path.join(dir, 'to');
    fs.mkdirSync(from); fs.mkdirSync(to);
    const names = Array.from({ length: 120 }, (_, i) => `n${i}.bin`);
    for (const n of names) fs.writeFileSync(path.join(from, n), bytesFor(n, 800));
    const files = names.map((n) => path.join(from, n));

    const noCp = cloningWith(async () => { throw Object.assign(new Error('spawn /bin/cp ENOENT'), { code: 'ENOENT' }); });
    assert.deepEqual(await noCp(files, to), { copied: 120, reason: '/bin/cp is not available' });
    for (const n of names) assert.equal(sha(path.join(to, n)), sha(path.join(from, n)));

    // A step that fails with a message of its own after producing half of a chunk.
    removeDir(to); fs.mkdirSync(to);
    const half = cloningWith(async (chunk, target) => {
      for (const f of chunk.slice(0, chunk.length / 2)) fs.copyFileSync(f, path.join(target, path.basename(f)));
      throw Object.assign(new Error('Command failed'), { stderr: 'cp: clonefile failed: Operation not supported\n' });
    });
    const outcome = await half(files, to);
    assert.deepEqual(outcome, { copied: 60, reason: 'cp: clonefile failed: Operation not supported' });
    assert.equal(listDir(to).length, 120);

    // A file that is gone is not "copied instead": nothing was refused.
    removeDir(to); fs.mkdirSync(to);
    const vanished = await systemCloner([files[0], path.join(from, 'vanished.bin')], to);
    if (process.platform === 'darwin') assert.deepEqual(vanished, { copied: 0, reason: null }, 'cp cloned the one that exists');
    assert.deepEqual(listDir(to), ['n0.bin']);
  } finally { removeDir(dir); }

  const lib = await library();
  try {
    await asset(lib, 'user/a.png');
    const name = await backup(lib);
    const copy = readMediaCopy(path.join(lib.backups, manifestName(name)))!;
    if (process.platform === 'darwin') {
      assert.deepEqual([copy.method, copy.cloned, copy.copied, copy.reason], ['cloned', 1, 0, null]);
    } else {
      assert.deepEqual([copy.method, copy.copied], ['copied', 1], 'no cloning cp here: a copy, and it says so');
    }
    assert.equal(copy.bytes, 3000);
  } finally { await done(lib); }
});

test('what the check costs: 5 000 referenced files', async (t) => {
  const lib = await library();
  try {
    const N = 5000;
    fs.mkdirSync(path.join(lib.uploads, 'user'), { recursive: true });
    const values: string[] = [];
    for (let i = 0; i < N; i++) {
      fs.writeFileSync(path.join(lib.uploads, 'user', `f${i}.png`), 'x');
      values.push(`('${lib.workspace}', '${lib.project}', 'image', '/uploads/user/f${i}.png', 'f${i}.png', 'image/png', 1, '${lib.user}')`);
    }
    for (let i = 0; i < N; i += 500) {
      await lib.client.exec(`insert into assets (workspace_id, project_id, type, url, filename, mime_type, file_size, created_by_id) values ${values.slice(i, i + 500).join(',')}`);
    }
    // Canvas nodes that show half of them: the JSON columns are the expensive part.
    const nodes: string[] = [];
    for (let i = 0; i < N / 2; i++) nodes.push(`('n${i}', '${lib.project}', 'image', '{"url":"/uploads/user/f${i}.png","assetId":"x","w":1}')`);
    for (let i = 0; i < nodes.length; i += 500) await lib.client.exec(`insert into canvas_objects (id, project_id, type, data) values ${nodes.slice(i, i + 500).join(',')}`);
    fs.rmSync(path.join(lib.uploads, 'user', 'f17.png'));

    const timings: number[][] = [];
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now();
      const referenced = await referencedFiles(lib.client, lib.uploads);
      const t1 = performance.now();
      const found = await findMissing(referenced, lib.uploads, lib.backups);
      const t2 = performance.now();
      assert.equal(referenced.size, N);
      assert.deepEqual(found.report.files, [{ path: 'user/f17.png', inBackup: false }]);
      timings.push([t1 - t0, t2 - t1]);
    }
    const best = timings.reduce((a, b) => (a[0] + a[1] < b[0] + b[1] ? a : b));
    t.diagnostic(`5 000 files: queries ${best[0].toFixed(1)} ms, stat calls ${best[1].toFixed(1)} ms (best of 3; all: ${timings.map((x) => `${x[0].toFixed(0)}+${x[1].toFixed(0)}`).join(', ')})`);
    // Not a benchmark: a guard against the check becoming something else (reading files, a query per row).
    assert.ok(best[0] + best[1] < 3000, `the check took ${(best[0] + best[1]).toFixed(0)} ms`);
  } finally { await done(lib); }
});
