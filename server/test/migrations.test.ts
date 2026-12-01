/**
 * The versioned migration runner (src/db/migrate.ts) on the embedded database:
 * a fresh database, an upgrade that keeps data, a failing migration that leaves nothing
 * behind, adoption of a drizzle-push database, and the check that the real migrations and
 * src/db/schema.ts describe the same schema. Own in-memory/temporary databases.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { migrate, readMigrations, currentVersion, MigrationError, MIGRATIONS_DIR } from '../src/db/migrate.js';
import { openPglite, pgliteExecutor } from '../src/db/pglite.js';
import { removeDir, tempDir } from './helpers/tmp.js';

const fixtures = (name: string) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name);
const count = async (c: PGlite, table: string) => (await c.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0].n;
const hasColumn = async (c: PGlite, table: string, column: string) =>
  (await c.query(`select 1 from information_schema.columns where table_name = $1 and column_name = $2`, [table, column])).rows.length === 1;

test('the real migrations are numbered 0001… without gaps and build the whole schema from nothing', async () => {
  const list = readMigrations();
  assert.ok(list.length >= 1);
  assert.deepEqual(list.map((m) => m.version), list.map((_m, i) => i + 1));
  const { client, migration } = await openPglite();
  try {
    assert.equal(migration.from, 0);
    assert.equal(migration.to, list.length);
    assert.equal(migration.applied.length, list.length);
    assert.equal(await currentVersion(pgliteExecutor(client)), list.length);
    for (const table of ['users', 'workspaces', 'projects', 'shots', 'audio_tracks', 'scripts']) {
      assert.equal(await count(client, table), 0, table);
    }
    // Running again is a no-op.
    const again = await migrate(pgliteExecutor(client));
    assert.deepEqual({ from: again.from, to: again.to, applied: again.applied }, { from: list.length, to: list.length, applied: [] });
  } finally { await client.close(); }
});

test('upgrading from an older schema version keeps the data (on disk, across a restart)', async () => {
  const dir = tempDir('migrate');
  try {
    // Version 1, with data, then the process "quits".
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: fixtures('migrations-v1') });
    assert.deepEqual(opened.migration.applied, ['0001_first']);
    await opened.client.exec(`insert into notes (title, body) values ('One', 'three little words'), ('Two', null), ('Three', 'x')`);
    await opened.client.close();

    // The next version of the app opens the same folder.
    opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: fixtures('migrations-v2') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to, applied: opened.migration.applied },
        { from: 1, to: 2, applied: ['0002_archive_and_tags'] });
      const rows = (await opened.client.query<{ title: string; body: string | null; archived_at: null; word_count: number }>(
        'select title, body, archived_at, word_count from notes order by id')).rows;
      assert.deepEqual(rows, [
        { title: 'One', body: 'three little words', archived_at: null, word_count: 3 },
        { title: 'Two', body: null, archived_at: null, word_count: 0 },
        { title: 'Three', body: 'x', archived_at: null, word_count: 1 },
      ]);
      await opened.client.exec(`insert into tags (note_id, label) values (1, 'new table works')`);
      const versions = (await opened.client.query<{ version: number; name: string }>('select version, name from schema_migrations order by version')).rows;
      assert.deepEqual(versions, [{ version: 1, name: 'first' }, { version: 2, name: 'archive_and_tags' }]);
    } finally { await opened.client.close(); }

    // A third start applies nothing and still has everything.
    opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: fixtures('migrations-v2') });
    try {
      assert.deepEqual(opened.migration.applied, []);
      assert.equal(await count(opened.client, 'notes'), 3);
      assert.equal(await count(opened.client, 'tags'), 1);
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('a migration that fails is rolled back completely: the database stays at the version before it', async () => {
  const client = await PGlite.create();
  try {
    await migrate(pgliteExecutor(client), { dir: fixtures('migrations-v1') });
    await client.exec(`insert into notes (title) values ('survivor')`);
    await assert.rejects(migrate(pgliteExecutor(client), { dir: fixtures('migrations-bad') }), (err: unknown) => {
      assert.ok(err instanceof MigrationError);
      assert.match(err.message, /0002_fails_halfway failed and was rolled back/);
      return true;
    });
    assert.equal(await currentVersion(pgliteExecutor(client)), 1);
    assert.equal(await hasColumn(client, 'notes', 'half_done'), false, 'the first statement of the failed migration was undone');
    assert.equal(await count(client, 'notes'), 1);
    // The fixed version of the app can then upgrade the same database.
    const fixed = await migrate(pgliteExecutor(client), { dir: fixtures('migrations-v2') });
    assert.deepEqual(fixed.applied, ['0002_archive_and_tags']);
  } finally { await client.close(); }
});

test('a database from a newer Flimmer is refused instead of being opened with an older schema', async () => {
  const client = await PGlite.create();
  try {
    await migrate(pgliteExecutor(client), { dir: fixtures('migrations-v2') });
    await assert.rejects(migrate(pgliteExecutor(client), { dir: fixtures('migrations-v1') }), (err: unknown) => err instanceof Error && /is newer than this server \(1\); restore the dump or update/.test(err.message));
  } finally { await client.close(); }
});

test('a database built with drizzle push is adopted as migration 1 (PostgreSQL servers), data untouched', async () => {
  const client = await PGlite.create();
  try {
    // "push": the schema exists, schema_migrations does not.
    await client.exec(readMigrations()[0].sql);
    await client.exec(`insert into users (email, password_hash, name) values ('owner@adopt.test', 'x', 'Owner')`);
    const refused = migrate(pgliteExecutor(client)); // without adoption, migration 1 would run again and fail
    await assert.rejects(refused, MigrationError);
    const adopted = await migrate(pgliteExecutor(client), { adoptExisting: true });
    assert.equal(adopted.adopted, true);
    assert.equal(adopted.to, readMigrations().length);
    assert.equal(await count(client, 'users'), 1);
    const again = await migrate(pgliteExecutor(client), { adoptExisting: true });
    assert.equal(again.adopted, false);
  } finally { await client.close(); }
});

test('0004_structure_trash applies to a database with data, changes no row, and is safe to run again', async () => {
  const dir = tempDir('migrate-0004');
  const real = readMigrations();
  const m4 = real.find((m) => m.name === 'structure_trash');
  assert.ok(m4, 'migrations/0004_structure_trash.sql exists');
  assert.equal(m4.version, 4);
  // Additive only: it adds nullable columns and does nothing else.
  const statements = m4.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  for (const s of statements) assert.match(s, /^ALTER TABLE "\w+" ADD COLUMN IF NOT EXISTS "\w+" (timestamp|uuid|jsonb);$/, s);
  assert.equal(statements.length, 6);
  try {
    // The schema as it was before this change (migrations 1–3), with a project in it.
    const old = path.join(dir, 'before');
    fs.mkdirSync(old);
    const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
    for (const m of real.filter((x) => x.version <= 3)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: old });
    assert.equal(opened.migration.to, 3);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    await opened.client.exec(`
      insert into users (id, email, password_hash, name) values ('${id(1)}', 'owner@migrate.test', 'x', 'Owner');
      insert into workspaces (id, name, slug, owner_id) values ('${id(2)}', 'W', 'w-migrate', '${id(1)}');
      insert into projects (id, workspace_id, name, created_by_id) values ('${id(3)}', '${id(2)}', 'Filmen', '${id(1)}');
      insert into stories (id, project_id, name, sort_order) values ('${id(4)}', '${id(3)}', 'Avsnitt ett', 0), ('${id(5)}', '${id(3)}', 'Avsnitt två', 1);
      insert into scenes (id, story_id, name, sort_order) values ('${id(6)}', '${id(4)}', 'Hamnen', 0), ('${id(7)}', '${id(4)}', 'Taket', 1);
      insert into shots (id, scene_id, name, sort_order, duration, deleted_at) values
        ('${id(8)}', '${id(6)}', 'Båten', 0, 3, null), ('${id(9)}', '${id(6)}', 'Raderad', 1, 2, '2026-01-02 00:00:00');
      insert into audio_tracks (id, project_id, scene_id, linked_shot_id, filename, original_name, url) values
        ('${id(10)}', '${id(3)}', '${id(6)}', '${id(8)}', 'a.wav', 'a.wav', '/uploads/audio/a.wav');
      insert into script_chat_messages (id, project_id, user_id, role, content) values ('${id(11)}', '${id(3)}', '${id(1)}', 'assistant', 'Hej');
    `);
    const tables = ['stories', 'scenes', 'shots', 'audio_tracks', 'script_chat_messages'];
    const snapshot = async (c: PGlite) => Object.fromEntries(await Promise.all(tables.map(async (t) =>
      [t, (await c.query(`select * from ${t} order by id`)).rows] as const)));
    const before = await snapshot(opened.client);
    assert.equal(await hasColumn(opened.client, 'stories', 'deleted_at'), false);
    await opened.client.close();

    // The new server opens the same data folder.
    opened = await openPglite({ dir: path.join(dir, 'pgdata') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to, applied: opened.migration.applied },
        { from: 3, to: real.length, applied: real.filter((m) => m.version > 3).map(fileOf) });
      const added: [string, string][] = [['stories', 'deleted_at'], ['scenes', 'deleted_at'], ['scenes', 'deleted_with'], ['shots', 'deleted_with'],
        ['audio_tracks', 'moved_from_scene_id'], ['script_chat_messages', 'turn_log']];
      for (const [table, column] of added) assert.equal(await hasColumn(opened.client, table, column), true, `${table}.${column}`);
      // Every row is there with every old value, and the new columns are empty: nothing is in the trash that was not.
      const afterRows = await snapshot(opened.client);
      for (const t of tables) {
        assert.equal(afterRows[t].length, before[t].length, t);
        afterRows[t].forEach((row: any, i: number) => {
          for (const [key, value] of Object.entries(before[t][i] as object)) assert.deepEqual(row[key], value, `${t}.${key}`);
          for (const [table, column] of added) if (table === t) assert.equal(row[column], null, `${t}.${column} starts empty`);
        });
      }
      // Run again by hand (a PostgreSQL built with db:push may get sql/2026-11-add-structure-trash.sql too): nothing changes.
      await opened.client.exec(m4.sql);
      await opened.client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '../sql/2026-11-add-structure-trash.sql'), 'utf8'));
      assert.deepEqual(await snapshot(opened.client), afterRows);
      const again = await migrate(pgliteExecutor(opened.client));
      assert.deepEqual(again.applied, []);
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('0005_project_trash applies to a database with projects, changes no row, and is safe to run again', async () => {
  const dir = tempDir('migrate-0005');
  const real = readMigrations();
  const m5 = real.find((m) => m.name === 'project_trash');
  assert.ok(m5, 'migrations/0005_project_trash.sql exists');
  assert.equal(m5.version, 5);
  // Additive only: two nullable columns on projects and nothing else.
  const statements = m5.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(statements, [
    'ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;',
    'ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "deleted_by_id" uuid;',
  ]);
  try {
    const old = path.join(dir, 'before');
    fs.mkdirSync(old);
    const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
    for (const m of real.filter((x) => x.version <= 4)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: old });
    assert.equal(opened.migration.to, 4);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    await opened.client.exec(`
      insert into users (id, email, password_hash, name) values ('${id(1)}', 'owner@migrate5.test', 'x', 'Owner');
      insert into workspaces (id, name, slug, owner_id) values ('${id(2)}', 'W', 'w-migrate5', '${id(1)}');
      insert into projects (id, workspace_id, name, created_by_id) values ('${id(3)}', '${id(2)}', 'Filmen', '${id(1)}'), ('${id(4)}', '${id(2)}', 'Den andra', '${id(1)}');
    `);
    const before = (await opened.client.query('select * from projects order by id')).rows;
    assert.equal(await hasColumn(opened.client, 'projects', 'deleted_at'), false);
    await opened.client.close();

    // The new server opens the same data folder.
    opened = await openPglite({ dir: path.join(dir, 'pgdata') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to }, { from: 4, to: real.length });
      for (const column of ['deleted_at', 'deleted_by_id']) assert.equal(await hasColumn(opened.client, 'projects', column), true, column);
      const rows = (await opened.client.query('select * from projects order by id')).rows as any[];
      assert.equal(rows.length, 2);
      rows.forEach((row, i) => {
        for (const [key, value] of Object.entries(before[i] as object)) assert.deepEqual(row[key], value, `projects.${key}`);
        // No project is in the trash that was not put there.
        assert.equal(row.deleted_at, null);
        assert.equal(row.deleted_by_id, null);
      });
      // Run again by hand (a PostgreSQL built with db:push may get sql/2026-11-add-project-trash.sql too): nothing changes.
      await opened.client.exec(m5.sql);
      await opened.client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '../sql/2026-11-add-project-trash.sql'), 'utf8'));
      assert.deepEqual((await opened.client.query('select * from projects order by id')).rows, rows);
      assert.deepEqual((await migrate(pgliteExecutor(opened.client))).applied, []);
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('0006_secret_hashes adds two columns, keeps every password, link and key, and empties only the plain reset tokens', async () => {
  const dir = tempDir('migrate-0006');
  const real = readMigrations();
  const m6 = real.find((m) => m.name === 'secret_hashes');
  assert.ok(m6, 'migrations/0006_secret_hashes.sql exists');
  assert.equal(m6.version, 6);
  // Two nullable columns are added, and ONE statement changes rows: the plain reset tokens go.
  const statements = m6.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(statements, [
    'ALTER TABLE "share_links" ADD COLUMN IF NOT EXISTS "password_hash" text;',
    'ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "password_reset_token_hash" text;',
    'UPDATE "users" SET "password_reset_token" = NULL, "password_reset_expires" = NULL WHERE "password_reset_token" IS NOT NULL;',
  ]);
  assert.ok(!/\b(DROP|RENAME|DELETE|TRUNCATE|ALTER COLUMN)\b/i.test(statements.join('\n')), 'nothing is dropped, renamed or deleted');
  try {
    const old = path.join(dir, 'before');
    fs.mkdirSync(old);
    const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
    for (const m of real.filter((x) => x.version <= 5)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: old });
    assert.equal(opened.migration.to, 5);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    // Made-up values: a user who asked for a reset, one who did not, a link with a plain
    // password, one without, a stored key and a custom model.
    await opened.client.exec(`
      insert into users (id, email, password_hash, name, password_reset_token, password_reset_expires) values
        ('${id(1)}', 'asked@migrate6.test', 'made-up-hash-1', 'Asked', 'made-up-plain-reset-token', now() + interval '30 minutes'),
        ('${id(2)}', 'other@migrate6.test', 'made-up-hash-2', 'Other', null, null);
      insert into workspaces (id, name, slug, owner_id) values ('${id(3)}', 'W', 'w-migrate6', '${id(1)}');
      insert into share_links (token, project_id, created_by_id, password) values
        ('made-up-token-a', '${id(4)}', '${id(1)}', 'made-up-link-password'), ('made-up-token-b', '${id(4)}', '${id(1)}', null);
      insert into workspace_settings (workspace_id, key, value) values ('${id(3)}', 'api_key:fal', 'made-up-stored-key');
      insert into custom_models (workspace_id, name, model_id, base_url, api_key) values ('${id(3)}', 'M', 'm', 'https://models.example.test/v1', 'made-up-model-key');
    `);
    const before = {
      links: (await opened.client.query('select * from share_links order by token')).rows as any[],
      settings: (await opened.client.query('select * from workspace_settings')).rows,
      models: (await opened.client.query('select * from custom_models')).rows,
      users: (await opened.client.query('select id, email, password_hash, name from users order by id')).rows,
    };
    await opened.client.close();

    opened = await openPglite({ dir: path.join(dir, 'pgdata') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to }, { from: 5, to: real.length });
      assert.equal(await hasColumn(opened.client, 'share_links', 'password_hash'), true);
      assert.equal(await hasColumn(opened.client, 'users', 'password_reset_token_hash'), true);
      // The old columns are still there and still readable.
      assert.equal(await hasColumn(opened.client, 'share_links', 'password'), true);
      assert.equal(await hasColumn(opened.client, 'users', 'password_reset_token'), true);
      // Links: untouched (the plain password is hashed later, by use or by the script), the new column empty.
      const links = (await opened.client.query('select * from share_links order by token')).rows as any[];
      links.forEach((row, i) => {
        for (const [key, value] of Object.entries(before.links[i])) assert.deepEqual(row[key], value, `share_links.${key}`);
        assert.equal(row.password_hash, null);
      });
      // Keys and passwords: not a byte changed.
      assert.deepEqual((await opened.client.query('select * from workspace_settings')).rows, before.settings);
      assert.deepEqual((await opened.client.query('select * from custom_models')).rows, before.models);
      assert.deepEqual((await opened.client.query('select id, email, password_hash, name from users order by id')).rows, before.users);
      // The one change: no plain reset token is left, and the one who asked asks again.
      const tokens = (await opened.client.query('select password_reset_token, password_reset_token_hash, password_reset_expires from users order by id')).rows;
      assert.deepEqual(tokens, [
        { password_reset_token: null, password_reset_token_hash: null, password_reset_expires: null },
        { password_reset_token: null, password_reset_token_hash: null, password_reset_expires: null },
      ]);
      // Run again by hand (and the sql/ copy): nothing changes, and a hashed token made since is left alone.
      await opened.client.exec(`update users set password_reset_token_hash = 'made-up-sha256', password_reset_expires = now() + interval '1 hour' where id = '${id(2)}'`);
      const state = async () => [(await opened.client.query('select * from users order by id')).rows, (await opened.client.query('select * from share_links order by token')).rows];
      const settled = await state();
      await opened.client.exec(m6.sql);
      await opened.client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '../sql/2026-11-add-secret-hashes.sql'), 'utf8'));
      assert.deepEqual(await state(), settled);
      assert.deepEqual((await migrate(pgliteExecutor(opened.client))).applied, []);
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('0009_take_groups only adds, applies to a database with clips, changes no row, and is safe to run again', async () => {
  const dir = tempDir('migrate-0009');
  const real = readMigrations();
  const m9 = real.find((m) => m.name === 'take_groups');
  assert.ok(m9, 'migrations/0009_take_groups.sql exists');
  assert.equal(m9.version, 9);
  // Additive only: two columns, a CHECK, two indexes. Nothing dropped, renamed, deleted or updated.
  const statements = m9.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.ok(!/\b(DROP|RENAME|DELETE|TRUNCATE|UPDATE|ALTER COLUMN|BEGIN;|COMMIT)\b/i.test(statements.join('\n')), 'nothing but additions');
  assert.deepEqual(statements.filter((l) => /^(ALTER|CREATE)/.test(l)), [
    'ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "take_group_id" uuid;',
    'ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "take_active" boolean DEFAULT false NOT NULL;',
    'CREATE UNIQUE INDEX IF NOT EXISTS "audio_tracks_one_active_take" ON "audio_tracks" ("take_group_id") WHERE "take_active";',
    'CREATE INDEX IF NOT EXISTS "audio_tracks_take_group_idx" ON "audio_tracks" ("take_group_id");',
  ]);
  // The copy for a database kept up to date by hand has the same statements.
  const copy = fs.readFileSync(path.join(MIGRATIONS_DIR, '../sql/2026-11-add-take-groups.sql'), 'utf8');
  const code = (text: string) => text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(code(copy), statements);
  try {
    const old = path.join(dir, 'before');
    fs.mkdirSync(old);
    const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
    for (const m of real.filter((x) => x.version <= 8)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: old });
    assert.equal(opened.migration.to, 8);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    // An original, muted, and two takes of it (one heard, one not): the clips a sibling made before groups.
    await opened.client.exec(`
      insert into users (id, email, password_hash, name) values ('${id(1)}', 'owner@migrate9.test', 'x', 'Owner');
      insert into workspaces (id, name, slug, owner_id) values ('${id(2)}', 'W', 'w-migrate9', '${id(1)}');
      insert into projects (id, workspace_id, name, created_by_id) values ('${id(3)}', '${id(2)}', 'Filmen', '${id(1)}');
      insert into audio_tracks (id, project_id, filename, original_name, url, duration, muted, volume) values
        ('${id(10)}', '${id(3)}', 'a.wav', 'Repliken.wav', '/uploads/audio/a.wav', 2.5, true, 0.8);
      insert into audio_tracks (id, project_id, filename, original_name, url, duration, source_track_id, timeline_offset) values
        ('${id(11)}', '${id(3)}', 'b.wav', 'Repliken (Jämmer).wav', '/uploads/audio/b.wav', 2.4, '${id(10)}', 1.5),
        ('${id(12)}', '${id(3)}', 'c.wav', 'Repliken (Jämmer 2).wav', '/uploads/audio/c.wav', 2.6, '${id(10)}', 4);
    `);
    const before = (await opened.client.query('select * from audio_tracks order by id')).rows as any[];
    assert.equal(await hasColumn(opened.client, 'audio_tracks', 'take_group_id'), false);
    await opened.client.close();

    opened = await openPglite({ dir: path.join(dir, 'pgdata') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to }, { from: 8, to: real.length });
      for (const column of ['take_group_id', 'take_active']) assert.equal(await hasColumn(opened.client, 'audio_tracks', column), true, column);
      const rows = (await opened.client.query('select * from audio_tracks order by id')).rows as any[];
      assert.equal(rows.length, 3);
      rows.forEach((row, i) => {
        for (const [key, value] of Object.entries(before[i] as object)) assert.deepEqual(row[key], value, `audio_tracks.${key}`);
        // In no group: everything sounds as before.
        assert.equal(row.take_group_id, null);
        assert.equal(row.take_active, false);
      });
      // The database keeps the rules: an active take is in a group, one active take per group.
      await assert.rejects(opened.client.exec(`update audio_tracks set take_active = true where id = '${id(11)}'`), /take_active_in_group/);
      await opened.client.exec(`update audio_tracks set take_group_id = '${id(10)}' where project_id = '${id(3)}'`);
      await opened.client.exec(`update audio_tracks set take_active = true where id = '${id(11)}'`);
      await assert.rejects(opened.client.exec(`update audio_tracks set take_active = true where id = '${id(12)}'`), /one_active_take/);
      await opened.client.exec(`update audio_tracks set take_group_id = null, take_active = false`);
      // Run again by hand (and the sql/ copy): nothing changes.
      const settled = (await opened.client.query('select * from audio_tracks order by id')).rows;
      await opened.client.exec(m9.sql);
      await opened.client.exec(copy);
      assert.deepEqual((await opened.client.query('select * from audio_tracks order by id')).rows, settled);
      assert.deepEqual((await migrate(pgliteExecutor(opened.client))).applied, []);
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('0010_cloned_voice only adds, applies to a database with clips and voice-overs, changes no row, and is safe to run again', async () => {
  const dir = tempDir('migrate-0010');
  const real = readMigrations();
  const m10 = real.find((m) => m.name === 'cloned_voice');
  assert.ok(m10, 'migrations/0010_cloned_voice.sql exists');
  assert.equal(m10.version, 10);
  // Additive only: two columns. Nothing dropped, renamed, deleted or updated.
  const statements = m10.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.ok(!/\b(DROP|RENAME|DELETE|TRUNCATE|UPDATE|ALTER COLUMN|BEGIN;|COMMIT)\b/i.test(statements.join('\n')), 'nothing but additions');
  assert.deepEqual(statements, [
    'ALTER TABLE "audio_tracks" ADD COLUMN IF NOT EXISTS "cloned_voice" jsonb;',
    'ALTER TABLE "voiceovers" ADD COLUMN IF NOT EXISTS "voice_cloned" boolean DEFAULT false NOT NULL;',
  ]);
  // The copy for a database kept up to date by hand has the same statements.
  const copy = fs.readFileSync(path.join(MIGRATIONS_DIR, '../sql/2026-11-add-cloned-voice.sql'), 'utf8');
  const code = (text: string) => text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(code(copy), statements);
  try {
    const old = path.join(dir, 'before');
    fs.mkdirSync(old);
    const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
    for (const m of real.filter((x) => x.version <= 9)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: old });
    assert.equal(opened.migration.to, 9);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    // A clip, a take of it in a group, and a voice-over: made-up data from before the mark.
    await opened.client.exec(`
      insert into users (id, email, password_hash, name) values ('${id(1)}', 'owner@migrate10.test', 'x', 'Owner');
      insert into workspaces (id, name, slug, owner_id) values ('${id(2)}', 'W', 'w-migrate10', '${id(1)}');
      insert into projects (id, workspace_id, name, created_by_id) values ('${id(3)}', '${id(2)}', 'Hörspelet', '${id(1)}');
      insert into audio_tracks (id, project_id, filename, original_name, url, duration, muted, take_group_id) values
        ('${id(10)}', '${id(3)}', 'a.wav', 'Repliken.wav', '/uploads/audio/a.wav', 2.5, true, '${id(10)}');
      insert into audio_tracks (id, project_id, filename, original_name, url, duration, source_track_id, take_group_id, take_active) values
        ('${id(11)}', '${id(3)}', 'b.wav', 'Repliken (Jämmer).wav', '/uploads/audio/b.wav', 2.4, '${id(10)}', '${id(10)}', true);
      insert into voiceovers (id, project_id, url, duration, text, voice_id, voice_name) values
        ('${id(20)}', '${id(3)}', '/uploads/voiceover/v.mp3', 1.5, 'Hej.', 'made-up-voice', 'Påhittad röst');
    `);
    const before = {
      clips: (await opened.client.query('select * from audio_tracks order by id')).rows as any[],
      voiceovers: (await opened.client.query('select * from voiceovers order by id')).rows as any[],
    };
    assert.equal(await hasColumn(opened.client, 'audio_tracks', 'cloned_voice'), false);
    await opened.client.close();

    opened = await openPglite({ dir: path.join(dir, 'pgdata') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to }, { from: 9, to: real.length });
      assert.equal(await hasColumn(opened.client, 'audio_tracks', 'cloned_voice'), true);
      assert.equal(await hasColumn(opened.client, 'voiceovers', 'voice_cloned'), true);
      const clips = (await opened.client.query('select * from audio_tracks order by id')).rows as any[];
      const voiceovers = (await opened.client.query('select * from voiceovers order by id')).rows as any[];
      assert.equal(clips.length, 2);
      clips.forEach((row, i) => {
        for (const [key, value] of Object.entries(before.clips[i] as object)) assert.deepEqual(row[key], value, `audio_tracks.${key}`);
        assert.equal(row.cloned_voice, null, 'no clip is marked by the migration');
      });
      assert.equal(voiceovers.length, 1);
      for (const [key, value] of Object.entries(before.voiceovers[0] as object)) assert.deepEqual(voiceovers[0][key], value, `voiceovers.${key}`);
      assert.equal(voiceovers[0].voice_cloned, false);
      // Run again by hand (and the sql/ copy), with a mark set since: nothing changes.
      await opened.client.exec(`update audio_tracks set cloned_voice = '{"voiceName":"Påhittad röst","provider":"elevenlabs","model":null}' where id = '${id(11)}'`);
      const state = async () => [(await opened.client.query('select * from audio_tracks order by id')).rows, (await opened.client.query('select * from voiceovers order by id')).rows];
      const settled = await state();
      await opened.client.exec(m10.sql);
      await opened.client.exec(copy);
      assert.deepEqual(await state(), settled);
      assert.deepEqual((await migrate(pgliteExecutor(opened.client))).applied, []);
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('0011_workspace_invites only adds a table, applies to a database with workspaces, changes no row, and is safe to run again', async () => {
  const dir = tempDir('migrate-0011');
  const real = readMigrations();
  const m11 = real.find((m) => m.name === 'workspace_invites');
  assert.ok(m11, 'migrations/0011_workspace_invites.sql exists');
  assert.equal(m11.version, 11);
  const statements = m11.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  // (`ON DELETE cascade` and `ON UPDATE no action` are a foreign key's words, not statements.)
  assert.ok(!statements.some((l) => /^\s*(DROP|DELETE|UPDATE|TRUNCATE|INSERT|BEGIN|COMMIT)\b/i.test(l)), 'nothing but additions');
  assert.ok(!/\b(RENAME|ALTER COLUMN|DROP)\b/i.test(statements.join('\n')), 'nothing renamed, changed or dropped');
  assert.deepEqual(statements.filter((l) => /^\s*(ALTER|CREATE)/.test(l)).map((l) => l.trim().split('(')[0].trim()), [
    'CREATE TABLE IF NOT EXISTS "workspace_invites"',
    'ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_workspace_id_workspaces_id_fk" FOREIGN KEY',
    'ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_created_by_id_users_id_fk" FOREIGN KEY',
    'ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_used_by_id_users_id_fk" FOREIGN KEY',
    'ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_revoked_by_id_users_id_fk" FOREIGN KEY',
    'CREATE UNIQUE INDEX IF NOT EXISTS "workspace_invites_token_hash_idx" ON "workspace_invites" USING btree',
    'CREATE INDEX IF NOT EXISTS "workspace_invites_workspace_idx" ON "workspace_invites" USING btree',
  ]);
  const copy = fs.readFileSync(path.join(MIGRATIONS_DIR, '../sql/2026-11-add-workspace-invites.sql'), 'utf8');
  const code = (text: string) => text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(code(copy), statements, 'the sql/ copy has the same statements');
  try {
    const old = path.join(dir, 'before');
    fs.mkdirSync(old);
    const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
    for (const m of real.filter((x) => x.version <= 10)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: old });
    assert.equal(opened.migration.to, 10);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    await opened.client.exec(`
      insert into users (id, email, password_hash, name) values ('${id(1)}', 'owner@migrate11.test', 'x', 'Owner'), ('${id(2)}', 'editor@migrate11.test', 'y', 'Editor');
      insert into workspaces (id, name, slug, owner_id) values ('${id(3)}', 'W', 'w-migrate11', '${id(1)}');
      insert into workspace_members (workspace_id, user_id, role) values ('${id(3)}', '${id(1)}', 'owner'), ('${id(3)}', '${id(2)}', 'editor');
    `);
    const tables = ['users', 'workspaces', 'workspace_members'];
    const snapshot = async (c: PGlite) => Promise.all(tables.map(async (t) => (await c.query(`select * from ${t} order by id`)).rows));
    const before = await snapshot(opened.client);
    await opened.client.close();

    opened = await openPglite({ dir: path.join(dir, 'pgdata') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to }, { from: 10, to: real.length });
      assert.deepEqual(await snapshot(opened.client), before, 'no existing row changed');
      assert.equal(await count(opened.client, 'workspace_invites'), 0, 'no backfill');
      await opened.client.exec(`insert into workspace_invites (workspace_id, token_hash, role, created_by_id, expires_at) values ('${id(3)}', 'h1', 'viewer', '${id(1)}', now() + interval '1 day')`);
      await assert.rejects(opened.client.exec(`insert into workspace_invites (workspace_id, token_hash, role, created_by_id, expires_at) values ('${id(3)}', 'h2', 'admin', '${id(1)}', now())`), /workspace_invites_role_not_admin/);
      await assert.rejects(opened.client.exec(`insert into workspace_invites (workspace_id, token_hash, role, created_by_id, expires_at) values ('${id(3)}', 'h1', 'editor', '${id(1)}', now())`), /workspace_invites_token_hash_idx/);
      const settled = (await opened.client.query('select * from workspace_invites')).rows;
      await opened.client.exec(m11.sql);
      await opened.client.exec(copy);
      assert.deepEqual((await opened.client.query('select * from workspace_invites')).rows, settled, 'run again: nothing changes');
      assert.deepEqual((await migrate(pgliteExecutor(opened.client))).applied, []);
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('0012_copilot_client_turn_id only adds, takes a database at schema 11 with rows to 12, keeps every row, and is safe to run again', async () => {
  const dir = tempDir('migrate-0012');
  const real = readMigrations();
  const m12 = real.find((m) => m.version === 12);
  assert.ok(m12, 'migrations/0012_*.sql exists');
  assert.equal(m12.name, 'copilot_client_turn_id');
  assert.ok(real.length >= 12, 'the schema version is at least 12');
  const statements = m12.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.ok(!statements.some((l) => /^\s*(DROP|DELETE|UPDATE|TRUNCATE|INSERT|BEGIN|COMMIT)\b/i.test(l)), 'nothing but additions');
  assert.ok(!/\b(RENAME|ALTER COLUMN|DROP)\b/i.test(statements.join('\n')), 'nothing renamed, changed or dropped');
  const copy = fs.readFileSync(path.join(MIGRATIONS_DIR, '../sql/2026-11-add-copilot-turn-ids-and-tool-runs.sql'), 'utf8');
  const code = (text: string) => text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(code(copy), statements, 'the sql/ copy has the same statements');
  try {
    const old = path.join(dir, 'before');
    fs.mkdirSync(old);
    const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
    for (const m of real.filter((x) => x.version <= 11)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: old });
    assert.equal(opened.migration.to, 11);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    await opened.client.exec(`
      insert into users (id, email, password_hash, name) values ('${id(1)}', 'owner@migrate12.test', 'x', 'Owner');
      insert into workspaces (id, name, slug, owner_id) values ('${id(2)}', 'W', 'w-migrate12', '${id(1)}');
      insert into projects (id, workspace_id, name, created_by_id) values ('${id(3)}', '${id(2)}', 'P', '${id(1)}');
      insert into copilot_messages (id, project_id, user_id, role, content) values
        ('${id(4)}', '${id(3)}', '${id(1)}', 'user', 'Gör tre varianter'), ('${id(5)}', '${id(3)}', '${id(1)}', 'assistant', 'Här är tre');
    `);
    const tables = ['users', 'workspaces', 'projects', 'copilot_messages'];
    const snapshot = async (c: PGlite) => Promise.all(tables.map(async (t) => (await c.query(`select * from ${t} order by id`)).rows));
    const before = await snapshot(opened.client);
    await opened.client.close();

    opened = await openPglite({ dir: path.join(dir, 'pgdata') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to, applied: opened.migration.applied[0] },
        { from: 11, to: real.length, applied: '0012_copilot_client_turn_id' });
      const after = await snapshot(opened.client);
      // Every old row is there, with the new column empty: no backfill.
      assert.deepEqual(after.slice(0, 3), before.slice(0, 3), 'no existing row changed');
      assert.deepEqual((after[3] as any[]).map(({ client_turn_id, ...rest }) => { assert.equal(client_turn_id, null); return rest; }), before[3]);
      assert.equal(await count(opened.client, 'screenplay_tool_runs'), 0, 'no backfill');
      // One user turn and one reply per client turn id in a conversation.
      await opened.client.exec(`insert into copilot_messages (project_id, user_id, role, content, client_turn_id) values ('${id(3)}', '${id(1)}', 'user', 'a', 't1'), ('${id(3)}', '${id(1)}', 'assistant', 'b', 't1')`);
      await assert.rejects(opened.client.exec(`insert into copilot_messages (project_id, user_id, role, content, client_turn_id) values ('${id(3)}', '${id(1)}', 'user', 'a', 't1')`), /copilot_msg_client_turn_idx/);
      await opened.client.exec(`insert into copilot_messages (project_id, user_id, role, content) values ('${id(3)}', '${id(1)}', 'user', 'utan id'), ('${id(3)}', '${id(1)}', 'user', 'utan id')`);
      // A tool run: one per user and client run id, three statuses, gone with its project.
      await opened.client.exec(`insert into screenplay_tool_runs (project_id, user_id, kind, client_run_id) values ('${id(3)}', '${id(1)}', 'analyze', 'r1')`);
      await assert.rejects(opened.client.exec(`insert into screenplay_tool_runs (project_id, user_id, kind, client_run_id) values ('${id(3)}', '${id(1)}', 'analyze', 'r1')`), /screenplay_tool_runs_client_run_idx/);
      await assert.rejects(opened.client.exec(`insert into screenplay_tool_runs (project_id, user_id, kind, client_run_id, status) values ('${id(3)}', '${id(1)}', 'analyze', 'r2', 'lost')`), /screenplay_tool_runs_status/);
      assert.equal((await opened.client.query<{ status: string }>(`select status from screenplay_tool_runs`)).rows[0].status, 'running');
      const settled = await snapshot(opened.client);
      await opened.client.exec(m12.sql);
      await opened.client.exec(copy);
      assert.deepEqual(await snapshot(opened.client), settled, 'run again: nothing changes');
      assert.deepEqual((await migrate(pgliteExecutor(opened.client))).applied, []);
      await opened.client.exec(`delete from projects where id = '${id(3)}'`);
      assert.equal(await count(opened.client, 'screenplay_tool_runs'), 0, 'ON DELETE CASCADE: the runs go with the project');
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('0013_library_script_name only adds three nullable columns, takes a database at schema 12 with a library to 13, keeps every row, and is safe to run again', async () => {
  const dir = tempDir('migrate-0013');
  const real = readMigrations();
  const m13 = real.find((m) => m.version === 13);
  assert.ok(m13, 'migrations/0013_*.sql exists');
  assert.equal(m13.name, 'library_script_name');
  const statements = m13.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.ok(!/\b(DROP|RENAME|DELETE|TRUNCATE|UPDATE|INSERT|ALTER COLUMN|BEGIN;|COMMIT|DEFAULT|NOT NULL)\b/i.test(statements.join('\n')), 'nothing but nullable additions, no default to write into old rows');
  assert.deepEqual(statements, [
    'ALTER TABLE "characters" ADD COLUMN IF NOT EXISTS "script_name" text;',
    'ALTER TABLE "locations" ADD COLUMN IF NOT EXISTS "script_name" text;',
    'ALTER TABLE "props" ADD COLUMN IF NOT EXISTS "script_name" text;',
  ]);
  const copy = fs.readFileSync(path.join(MIGRATIONS_DIR, '../sql/2026-12-add-library-script-name.sql'), 'utf8');
  const code = (text: string) => text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(code(copy), statements, 'the sql/ copy has the same statements');
  try {
    const old = path.join(dir, 'before');
    fs.mkdirSync(old);
    const fileOf = (m: { version: number; name: string }) => `${String(m.version).padStart(4, '0')}_${m.name}`;
    for (const m of real.filter((x) => x.version <= 12)) fs.copyFileSync(path.join(MIGRATIONS_DIR, `${fileOf(m)}.sql`), path.join(old, `${fileOf(m)}.sql`));
    let opened = await openPglite({ dir: path.join(dir, 'pgdata'), migrationsDir: old });
    assert.equal(opened.migration.to, 12);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    // A library from before the field: a character with a look, a location, a prop.
    await opened.client.exec(`
      insert into users (id, email, password_hash, name) values ('${id(1)}', 'owner@migrate13.test', 'x', 'Owner');
      insert into workspaces (id, name, slug, owner_id) values ('${id(2)}', 'W', 'w-migrate13', '${id(1)}');
      insert into projects (id, workspace_id, name, created_by_id) values ('${id(3)}', '${id(2)}', 'Gangsta Bossa', '${id(1)}');
      insert into characters (id, project_id, name, description, reference_asset_ids, default_costume, notes) values
        ('${id(10)}', '${id(3)}', 'Otávio "O Cobra" Valente', 'Bandleader', '["${id(90)}"]', 'White dinner jacket', 'Never smiles');
      insert into locations (id, project_id, name, description) values ('${id(11)}', '${id(3)}', 'The rooftop supper club, Copacabana 1962', 'Lanterns');
      insert into props (id, project_id, name) values ('${id(12)}', '${id(3)}', 'The silver cigarette case');
      insert into entity_states (id, entity_type, entity_id, label) values ('${id(13)}', 'character', '${id(10)}', 'On stage');
    `);
    const tables = ['users', 'workspaces', 'projects', 'entity_states', 'characters', 'locations', 'props'];
    const snapshot = async (c: PGlite) => Promise.all(tables.map(async (t) => (await c.query(`select * from ${t} order by id`)).rows));
    const before = await snapshot(opened.client);
    for (const t of ['characters', 'locations', 'props']) assert.equal(await hasColumn(opened.client, t, 'script_name'), false);
    await opened.client.close();

    opened = await openPglite({ dir: path.join(dir, 'pgdata') });
    try {
      assert.deepEqual({ from: opened.migration.from, to: opened.migration.to, applied: opened.migration.applied[0] },
        { from: 12, to: real.length, applied: '0013_library_script_name' });
      const after = await snapshot(opened.client);
      assert.deepEqual(after.slice(0, 4), before.slice(0, 4), 'no other row changed');
      // Every library row is as it was, with the new column empty: no backfill, no guess from the name.
      for (const i of [4, 5, 6]) {
        assert.deepEqual((after[i] as any[]).map(({ script_name, ...rest }) => { assert.equal(script_name, null, `${tables[i]}.script_name`); return rest; }), before[i]);
      }
      // Nullable, not unique: two entries may say the same, one may say none.
      await opened.client.exec(`update characters set script_name = 'COBRA' where id = '${id(10)}'`);
      await opened.client.exec(`insert into characters (project_id, name, script_name) values ('${id(3)}', 'Cobra''s twin', 'COBRA'), ('${id(3)}', 'Nobody', null)`);
      const settled = await snapshot(opened.client);
      await opened.client.exec(m13.sql);
      await opened.client.exec(copy);
      assert.deepEqual(await snapshot(opened.client), settled, 'run again: nothing changes, a set name stays');
      assert.deepEqual((await migrate(pgliteExecutor(opened.client))).applied, []);
    } finally { await opened.client.close(); }
  } finally { removeDir(dir); }
});

test('badly named or numbered migration files are refused', () => {
  const dir = tempDir('migrate-names');
  try {
    fs.writeFileSync(path.join(dir, '0001_ok.sql'), 'select 1');
    fs.writeFileSync(path.join(dir, '0003_gap.sql'), 'select 1');
    assert.throws(() => readMigrations(dir), /without gaps/);
    fs.rmSync(path.join(dir, '0003_gap.sql'));
    fs.writeFileSync(path.join(dir, 'second.sql'), 'select 1');
    assert.throws(() => readMigrations(dir), /NNNN_name\.sql/);
  } finally { removeDir(dir); }
});

/** Everything that defines a schema, as sorted text lines: columns, indexes, constraints, enum values. */
async function describeSchema(c: PGlite): Promise<string[]> {
  const q = async (sql: string) => (await c.query<{ line: string }>(sql)).rows.map((r) => r.line);
  return [
    ...await q(`select 'column ' || table_name || '.' || column_name || ' ' || udt_name || ' null=' || is_nullable || ' default=' || coalesce(column_default, '')
                as line from information_schema.columns where table_schema = 'public' and table_name <> 'schema_migrations'`),
    ...await q(`select 'index ' || indexdef as line from pg_indexes where schemaname = 'public' and tablename <> 'schema_migrations'`),
    ...await q(`select 'constraint ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) as line
                from pg_constraint where connamespace = 'public'::regnamespace and contype in ('p', 'f', 'u', 'c')
                and conrelid::regclass::text <> 'schema_migrations'`),
    ...await q(`select 'enum ' || t.typname || ' ' || string_agg(e.enumlabel, ',' order by e.enumsortorder) as line
                from pg_type t join pg_enum e on e.enumtypid = t.oid group by t.typname`),
  ].sort();
}

test('the migrations and src/db/schema.ts describe the same schema (add a migration when the schema changes)', async () => {
  // The CommonJS build: drizzle-kit's ESM build of this API cannot load under Node (dynamic require).
  const kit = createRequire(import.meta.url)('drizzle-kit/api') as typeof import('drizzle-kit/api');
  const schema = await import('../src/db/schema.js');
  // What drizzle would create for schema.ts today, on an empty database…
  const statements = await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema as any));
  const fromSchema = await PGlite.create();
  // …against what the migrations build.
  const { client: fromMigrations } = await openPglite({ migrationsDir: MIGRATIONS_DIR });
  try {
    await fromSchema.exec(statements.join('\n'));
    const expected = await describeSchema(fromSchema);
    const actual = await describeSchema(fromMigrations);
    assert.ok(expected.length > 500, `expected a full schema description, got ${expected.length} lines`);
    const missing = expected.filter((l) => !actual.includes(l));
    const extra = actual.filter((l) => !expected.includes(l));
    assert.deepEqual({ missing, extra }, { missing: [], extra: [] },
      'src/db/schema.ts and server/migrations disagree. The embedded database only changes through migrations: ' +
      'add the next NNNN_name.sql (see `npm run db:generate` for the statements).');
  } finally {
    await fromSchema.close();
    await fromMigrations.close();
  }
});
