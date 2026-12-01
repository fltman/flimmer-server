import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';
import { config } from '../config.js';
import { DB_DRIVER, STANDALONE } from '../lib/runtime.js';
import { guardTransactions } from './tx-guard.js';

async function openPg() {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  return drizzle(pool, { schema });
}
type Db = Awaited<ReturnType<typeof openPg>>;

/** `DB_DRIVER=pglite`: the embedded database, migrated to the latest schema before first use. */
async function openEmbedded(): Promise<Db> {
  // Local mode must hold the folder lock first: src/local/main.ts is the entry point.
  if (STANDALONE && !(globalThis as any).__flimmerLocalLock) {
    throw new Error('Local mode starts through src/local/main.ts (it takes the data folder lock before the database opens)');
  }
  const { openPglite } = await import('./pglite.js');
  // Work on This Mac reads every table before it is used: a damaged page puts the helper in
  // recovery mode (src/local/main.ts) instead of failing at some later click (db/integrity.ts).
  // Work on This Mac backs the database up before a pending migration, and migrates only when
  // that backup was written and reads back as written (local/backup.ts).
  const beforeMigrate = STANDALONE ? async (client: import('@electric-sql/pglite').PGlite, pending: { from: number; to: number }) => {
    const [{ localEnv }, { backupBeforeMigration }, { UPLOADS_ROOT }] = await Promise.all([
      import('../local/env.js'), import('../local/backup.js'), import('../lib/paths.js')]);
    const name = await backupBeforeMigration(client, localEnv().backupDir, pending, { uploadsDir: UPLOADS_ROOT });
    console.log(`[db] backed up before the update from schema ${pending.from} to ${pending.to}: ${name}`);
    return name;
  } : undefined;
  const opened = await openPglite({ dir: process.env.PGLITE_DIR?.trim() || undefined, check: STANDALONE && !!process.env.PGLITE_DIR?.trim(), beforeMigrate });
  if (opened.integrity) console.log(`[db] read every table: ${opened.integrity.relations} in ${Math.round(opened.integrity.ms)} ms, none damaged`);
  if (opened.migration.applied.length) {
    console.log(`[db] schema ${opened.migration.from} → ${opened.migration.to} (${opened.migration.applied.join(', ')})`);
  }
  (opened.client as any).__migrated = opened.migration.applied.length > 0;
  // What this start migrated, for local mode's GET /local/status (the app's line, once).
  (opened.client as any).__migration = opened.migration.applied.length > 0 && opened.migration.from > 0
    ? { from: opened.migration.from, to: opened.migration.to, backup: opened.beforeMigration } : null;
  return opened.db as unknown as Db;
}

const opened = DB_DRIVER === 'pglite' ? await openEmbedded() : await openPg();

// The deadlock guard (see tx-guard.ts) always protects the embedded database. PostgreSQL gets
// it in tests only, so the suite finds a stray `db.` in either mode; a running server keeps
// the plain drizzle object, exactly as before.
const guarded = DB_DRIVER === 'pglite' || process.env.NODE_ENV === 'test' || process.env.DB_TX_GUARD === '1';

export const db: Db = guarded ? guardTransactions(opened) : opened;
export type Database = typeof db;
