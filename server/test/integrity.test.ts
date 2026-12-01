/**
 * Reading every table when the embedded database opens (src/db/integrity.ts): a damaged heap page is found at the start, also in a table whose rows an index
 * could count without reading the heap, and nothing is migrated onto it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { DamagedDatabaseError, readEveryRelation } from '../src/db/integrity.js';
import { openPglite } from '../src/db/pglite.js';
import { removeDir, tempDir } from './helpers/tmp.js';

const query = (client: PGlite) => (sql: string) => client.query(sql) as Promise<{ rows: Array<Record<string, unknown>> }>;

test('an intact database: every table is read, the catalog and TOAST tables too', async () => {
  const client = await PGlite.create();
  try {
    await client.exec(`create table "odd ""name""" (i int); insert into "odd ""name""" values (1)`);
    const result = await readEveryRelation(query(client));
    assert.equal(result.damage, null);
    const tables = Number((await client.query<{ n: number }>(`select count(*)::int as n from pg_class where relkind in ('r','t','m') and relpersistence = 'p'`)).rows[0].n);
    assert.equal(result.relations, tables);
    assert.ok(result.relations > 50, `${result.relations}: the catalog's own tables are read too`);
  } finally { await client.close(); }
});

test('a damaged heap page is found at the start, even where an index could answer count(*), and the database is left as it was', async () => {
  const dir = tempDir('integrity');
  try {
    const pgDir = path.join(dir, 'pgdata');
    const first = await openPglite({ dir: pgDir });
    await first.client.exec(`
      create table bench (id int primary key, note text);
      insert into bench select i, repeat('x', 200) from generate_series(1, 2000) i;`);
    await first.client.exec('vacuum bench'); // all-visible: an index-only scan would not read the heap
    await first.client.exec('checkpoint');
    const file = path.join(pgDir, (await first.client.query<{ p: string }>(`select pg_relation_filepath('bench') as p`)).rows[0].p);
    const migrations = Number((await first.client.query<{ n: number }>(`select count(*)::int as n from schema_migrations`)).rows[0].n);
    await first.client.close();
    assert.equal((await openPglite({ dir: pgDir, check: true }).then(async (o) => { await o.client.close(); return o.integrity?.damage; })), null, 'intact: opens');

    const pages = Math.floor(fs.statSync(file).size / 8192);
    assert.ok(pages >= 4, `${pages} pages`);
    const fd = fs.openSync(file, 'r+');
    try { fs.writeSync(fd, Buffer.alloc(8192, 0x5a), 0, 8192, Math.floor(pages / 2) * 8192); } finally { fs.closeSync(fd); }

    // Without the check it opens, as before (the damage waits for a read of that page).
    const blind = await openPglite({ dir: pgDir });
    await assert.rejects(blind.client.query('select sum(length(note)) from bench'), /invalid page in block/);
    await blind.client.close();

    await assert.rejects(openPglite({ dir: pgDir, check: true }), (err: unknown) => {
      assert.ok(err instanceof DamagedDatabaseError);
      assert.equal(err.damage.relation, 'public.bench');
      assert.equal(err.damage.sqlstate, 'XX001');
      assert.match(err.message, /the table public\.bench cannot be read \(XX001: invalid page in block \d+/);
      assert.match(err.message, /Restore it from a backup\.$/);
      return true;
    });
    const after = await PGlite.create({ dataDir: pgDir });
    try {
      assert.equal(Number((await after.query<{ n: number }>(`select count(*)::int as n from schema_migrations`)).rows[0].n), migrations, 'left as it was');
    } finally { await after.close(); }
  } finally { removeDir(dir); }
});
