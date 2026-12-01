/**
 * A light check, when Work on This Mac's database opens, that every page of every table can be
 * read (a durability test). A damaged data page does not stop PostgreSQL from
 * opening: it is found only when a query reads that page (`XX001 invalid page in block …`), so
 * without this check the helper answered `ready` and the damage came later, at some click. With
 * it, the helper starts in recovery mode instead (reason `damaged`), and the app offers the
 * newest intact backup.
 *
 * What it reads: `select count(ctid)` of every permanent table, the catalog's and the TOAST
 * tables included. `ctid` is in no index, so the planner cannot answer from an index: each one is
 * a sequential scan that reads every heap page from disk and checks its header. What it does not
 * read: indexes, and the content of a tuple whose page header is whole (amcheck does that, at a
 * cost a start cannot pay; it is not in Flimmer's PGlite either). Measured on the durability test's large
 * project (pgdata about 80 MB): see `docs/STANDALONE.md`, "Durability and backups".
 */

/** A query on the database's own connection. */
export type IntegrityQuery = (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>;

/** The first table that could not be read, and how. */
export interface RelationDamage {
  /** `schema.table`, as PostgreSQL names it (`public.shots`, `pg_toast.pg_toast_16412`). */
  relation: string;
  /** The SQLSTATE: `XX001` (data_corrupted) for a damaged page; null when the error had none. */
  sqlstate: string | null;
  message: string;
}

export interface IntegrityResult {
  /** How many tables were read. */
  relations: number;
  ms: number;
  damage: RelationDamage | null;
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Reads every page of every permanent table. Stops at the first that cannot be read. */
export async function readEveryRelation(query: IntegrityQuery): Promise<IntegrityResult> {
  const started = performance.now();
  const { rows } = await query(`
    select n.nspname as schema, c.relname as name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 't', 'm') and c.relpersistence = 'p'
     order by c.oid`);
  let relations = 0;
  for (const row of rows) {
    const relation = `${row.schema}.${row.name}`;
    try {
      await query(`select count(ctid) from ${quote(String(row.schema))}.${quote(String(row.name))}`);
      relations++;
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown };
      return {
        relations, ms: performance.now() - started,
        damage: { relation, sqlstate: typeof e?.code === 'string' ? e.code : null, message: String(e?.message ?? err) },
      };
    }
  }
  return { relations, ms: performance.now() - started, damage: null };
}

/** Thrown by `openPglite({ check: true })`: the database opened, but a table cannot be read. */
export class DamagedDatabaseError extends Error {
  override name = 'DamagedDatabaseError';
  constructor(readonly damage: RelationDamage) {
    super(`The database is damaged: the table ${damage.relation} cannot be read (${damage.sqlstate ?? 'no SQLSTATE'}: ${damage.message}). Restore it from a backup.`);
  }
}
