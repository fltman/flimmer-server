/**
 * The versioned migration runner.
 *
 * `server/migrations/NNNN_name.sql` are applied in number order, each in ONE transaction
 * together with its row in `schema_migrations`: a migration is applied completely or not at
 * all, and a failed one leaves the database at the version before it.
 *
 * - The embedded database (local mode, `DB_DRIVER=pglite`) runs this at every start.
 * - PostgreSQL: `npm run db:migrate` (src/cli/migrate.ts, built to dist/cli) runs the same files. A database that
 *   was built with `drizzle-kit push` is adopted first: its schema is recorded as migration 1
 *   without running it. Nothing runs this automatically in server mode, but the server refuses
 *   to start on a database that is not at its version (db/schema-gate.ts), and says the command:
 *   the compose one in compose.production.yml's container (FLIMMER_DEPLOYMENT=compose).
 * - There are NO down migrations. A database newer than the code is refused ("database schema
 *   N is newer than this server (M); restore the dump or update"), never changed: going back
 *   to an older server is restoring the dump taken before the update.
 *
 * Rules for a new migration: the next number, plain SQL, no `BEGIN`/`COMMIT` of its own, and
 * never edit a migration that has shipped. `test/migrations.test.ts` fails when
 * `src/db/schema.ts` and the migrations disagree.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** This file is server/src/db (dev) or server/dist/db (build); `../..` is server/. */
export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

export interface Migration { version: number; name: string; sql: string }

/** One connection. `transaction` runs its callback between BEGIN and COMMIT, ROLLBACK on a throw. */
export interface MigrationExecutor {
  exec(sql: string): Promise<unknown>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(run: (tx: Pick<MigrationExecutor, 'exec' | 'query'>) => Promise<T>): Promise<T>;
}

export interface MigrationResult {
  /** Version before this run (0 = empty database). */
  from: number;
  to: number;
  applied: string[];
  /** True when an existing drizzle-push database was recorded as migration 1. */
  adopted: boolean;
}

const FILE = /^(\d{4})_([a-z0-9_-]+)\.sql$/;

export function readMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const list = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((file) => {
    const m = FILE.exec(file);
    if (!m) throw new Error(`Migration file name must be NNNN_name.sql: ${file}`);
    return { version: Number(m[1]), name: m[2], sql: fs.readFileSync(path.join(dir, file), 'utf8') };
  });
  list.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`Migrations must be numbered 0001, 0002, … without gaps: got ${m.version} at position ${i + 1}`);
  });
  return list;
}

const TABLE = `create table if not exists schema_migrations (
  version integer primary key,
  name text not null,
  applied_at timestamptz not null default now()
)`;

export async function currentVersion(db: Pick<MigrationExecutor, 'query'>): Promise<number> {
  const exists = await db.query<{ n: number }>(
    `select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = 'schema_migrations'`);
  if (!exists.rows[0].n) return 0;
  const row = await db.query<{ v: number | null }>('select max(version)::int as v from schema_migrations');
  return row.rows[0].v ?? 0;
}

export async function migrate(db: MigrationExecutor, opts: { dir?: string; adoptExisting?: boolean } = {}): Promise<MigrationResult> {
  const migrations = readMigrations(opts.dir);
  await db.exec(TABLE);
  const from = await currentVersion(db);
  const latest = migrations.length;
  if (from > latest) throw new SchemaVersionError(schemaVersionProblem(from, latest)!, from, latest);

  let version = from;
  let adopted = false;
  if (version === 0 && opts.adoptExisting) {
    const users = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = 'users'`);
    if (users.rows[0].n) {
      const first = migrations[0];
      await db.query('insert into schema_migrations (version, name) values ($1, $2)', [first.version, `${first.name} (adopted)`]);
      version = first.version;
      adopted = true;
    }
  }

  const applied: string[] = [];
  for (const m of migrations) {
    if (m.version <= version) continue;
    try {
      await db.transaction(async (tx) => {
        await tx.exec(m.sql);
        await tx.query('insert into schema_migrations (version, name) values ($1, $2)', [m.version, m.name]);
      });
    } catch (err) {
      throw new MigrationError(m, err);
    }
    version = m.version;
    applied.push(`${String(m.version).padStart(4, '0')}_${m.name}`);
  }
  return { from, to: version, applied, adopted };
}

/** The database is not at this server's schema version (db/schema-check.ts). */
export class SchemaVersionError extends Error {
  constructor(message: string, public readonly database: number, public readonly server: number) {
    super(message);
    this.name = 'SchemaVersionError';
  }
}

/**
 * Where the server runs, as far as the words of its errors go: compose.production.yml sets
 * FLIMMER_DEPLOYMENT=compose for the server's container. Anything else (unset): the repository
 * checked out on this machine.
 */
export const DEPLOYMENT_VARIABLE = 'FLIMMER_DEPLOYMENT';

/** The command that applies the migrations where this server runs. */
export function migrateCommand(env: Record<string, string | undefined> = process.env): string {
  return (env[DEPLOYMENT_VARIABLE] ?? '').trim() === 'compose'
    ? 'docker compose -f compose.production.yml run --rm server npm run db:migrate'
    : 'cd server && npm run db:migrate';
}

/** Where that command is run: compose's in the repository's root folder, beside the file. */
const migrateWhere = (env: Record<string, string | undefined>) =>
  (env[DEPLOYMENT_VARIABLE] ?? '').trim() === 'compose' ? ' in the repository\'s root folder' : '';

/** The words for a database at `database` and a server that knows `server` migrations; null when they agree. */
export function schemaVersionProblem(database: number, server: number, env: Record<string, string | undefined> = process.env): string | null {
  if (database > server) return `database schema ${database} is newer than this server (${server}); restore the dump or update`;
  if (database < server) {
    const what = database === 0
      ? 'the database has no schema version (it is empty, or was built with `npm run db:push`)'
      : `database schema ${database} is older than this server (${server})`;
    return `${what}; take a pg_dump, then apply the migrations${migrateWhere(env)}: ${migrateCommand(env)}`;
  }
  return null;
}

export class MigrationError extends Error {
  constructor(public readonly migration: Migration, public readonly cause: unknown) {
    super(`Migration ${String(migration.version).padStart(4, '0')}_${migration.name} failed and was rolled back: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'MigrationError';
  }
}
