/**
 * The embedded database: PGlite (PostgreSQL compiled to WebAssembly) in this process, one
 * connection, the same drizzle schema as PostgreSQL. `PGLITE_DIR` is its data folder; unset
 * means in memory (tests).
 *
 * PGlite never fsyncs: a committed write survives a crash of this process, but not
 * necessarily a power loss. Local mode therefore takes automatic backups (src/local/backup.ts).
 */
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as schema from './schema.js';
import { currentVersion, migrate, readMigrations, type MigrationExecutor, type MigrationResult } from './migrate.js';
import { DamagedDatabaseError, readEveryRelation, type IntegrityResult } from './integrity.js';

export function pgliteExecutor(client: PGlite): MigrationExecutor {
  return {
    exec: (sql) => client.exec(sql),
    query: (sql, params) => client.query(sql, params as any[]) as any,
    transaction: (run) => client.transaction((tx) => run({
      exec: (sql) => tx.exec(sql),
      query: (sql, params) => tx.query(sql, params as any[]) as any,
    })) as any,
  };
}

/** A data folder that PostgreSQL has initialised (so "missing" can be told from "new"). */
export function hasDatabaseFiles(dir: string): boolean {
  return fs.existsSync(`${dir}/PG_VERSION`);
}

export interface OpenedPglite {
  client: PGlite;
  db: ReturnType<typeof wrap>;
  migration: MigrationResult;
  /** With `check`: what reading every table found (nothing, or it threw). */
  integrity: IntegrityResult | null;
  /** What `beforeMigrate` returned (the backup's name), or null when it was not called. */
  beforeMigration: string | null;
}

/**
 * The backup before a pending migration failed: nothing was migrated, and the
 * database is as it was. Local mode then serves its recovery endpoints (reason `backup_failed`).
 */
export class PreMigrationBackupError extends Error {
  constructor(public readonly from: number, public readonly to: number, public readonly cause: unknown) {
    super(`The database could not be backed up before the update to schema ${to}, so it was not migrated (it is at ${from}): ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'PreMigrationBackupError';
  }
}

function wrap(client: PGlite) {
  const d = drizzle(client, { schema });
  // node-postgres sends a parameterless query with the simple protocol, which takes several
  // statements at once (jobs.ts and notifications.ts create their tables that way). PGlite's
  // query() is always the extended protocol: such a statement goes through exec() instead.
  const dialect = new PgDialect();
  const execute = d.execute.bind(d);
  (d as any).execute = async (q: any) => {
    try { return await execute(q); } catch (err: any) {
      const cause = err?.cause ?? err;
      if (cause?.code !== '42601' || !/multiple commands/.test(String(cause?.message))) throw err;
      const built = dialect.sqlToQuery(q);
      if (built.params.length) throw err;
      const results = await client.exec(built.sql);
      return results[results.length - 1];
    }
  };
  // pg.Pool-compatible shutdown (`db.$client.end()`), used by the tests in both modes.
  (client as any).end = () => client.close();
  return d;
}

/**
 * Opens (and migrates) the embedded database. `check`: before migrating, every page of every
 * table is read (`db/integrity.ts`); a table that cannot be read closes the client and throws a
 * `DamagedDatabaseError`, so nothing is written onto a damaged database.
 */
export async function openPglite(opts: {
  dir?: string; migrationsDir?: string; loadDataDir?: Blob | File; check?: boolean;
  /** Called before a pending migration of a database that has a schema (not an empty one):
   * local mode's backup (local/backup.ts `backupBeforeMigration`). A throw stops the opening
   * with a `PreMigrationBackupError` and nothing is migrated. */
  beforeMigrate?: (client: PGlite, pending: { from: number; to: number }) => Promise<string>;
} = {}): Promise<OpenedPglite> {
  if (opts.dir) fs.mkdirSync(opts.dir, { recursive: true });
  const client = await PGlite.create({ dataDir: opts.dir || undefined, loadDataDir: opts.loadDataDir });
  try {
    let integrity: IntegrityResult | null = null;
    if (opts.check) {
      integrity = await readEveryRelation((sql) => client.query(sql) as Promise<{ rows: Array<Record<string, unknown>> }>);
      if (integrity.damage) throw new DamagedDatabaseError(integrity.damage);
    }
    let beforeMigration: string | null = null;
    if (opts.beforeMigrate) {
      const from = await currentVersion(pgliteExecutor(client));
      const to = readMigrations(opts.migrationsDir).length;
      if (from > 0 && from < to) {
        try { beforeMigration = await opts.beforeMigrate(client, { from, to }); } catch (err) { throw new PreMigrationBackupError(from, to, err); }
      }
    }
    const migration = await migrate(pgliteExecutor(client), { dir: opts.migrationsDir });
    return { client, db: wrap(client), migration, integrity, beforeMigration };
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}
