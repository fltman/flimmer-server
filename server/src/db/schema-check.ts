/**
 * THE DATABASE'S SCHEMA VERSION IS CHECKED WHEN THE SERVER STARTS, in server mode and in local
 * mode, before anything is served:
 *
 * - **newer than this server** (a newer Flimmer migrated it): refused in both modes with
 *   "database schema N is newer than this server (M); restore the dump or update". There are
 *   NO down migrations: going back to an older server is restoring the dump taken before the
 *   update (README, "Updating").
 * - **older** (migrations are waiting): PostgreSQL is refused with the command that applies
 *   them (`npm run db:migrate`, which also adopts a database built with `db:push`, one with no
 *   version). The embedded database (local mode, `DB_DRIVER=pglite`) applies them itself at
 *   every start (db/index.ts), so it is never older here.
 *
 * Server mode: db/schema-gate.ts, imported by index.ts before any route, and
 * `npm run user:create`. Local mode: `migrate()` (db/migrate.ts) refuses a newer database with
 * the same words, and the helper serves its recovery endpoints with them (local/main.ts).
 */
import { currentVersion, readMigrations, schemaVersionProblem, SchemaVersionError, type MigrationExecutor } from './migrate.js';

export { SchemaVersionError, schemaVersionProblem };

/** Throws `SchemaVersionError` unless the database is at this server's version. */
export async function checkSchemaVersion(db: Pick<MigrationExecutor, 'query'>, opts: { dir?: string } = {}): Promise<{ version: number }> {
  const server = readMigrations(opts.dir).length;
  const database = await currentVersion(db);
  const problem = schemaVersionProblem(database, server);
  if (problem) throw new SchemaVersionError(problem, database, server);
  return { version: database };
}

/**
 * Opens the database (db/index.ts) and checks its version; on anything wrong, prints why and
 * ends the process with status 1. `who` names what refuses ("Flimmer server", "user:create").
 * The words of a connection error name a host and a user at most, never a password
 * (lib/console-redaction.ts takes care of the rest of what is printed).
 */
export async function refuseUnlessSchemaCurrent(who: string): Promise<void> {
  let reason: string;
  try {
    const { db } = await import('./index.js');
    await checkSchemaVersion((db as unknown as { $client: Pick<MigrationExecutor, 'query'> }).$client);
    return;
  } catch (err) {
    reason = err instanceof SchemaVersionError
      ? err.message
      : `the database could not be opened or read: ${connectionWords(err)}`;
  }
  console.error(['', `${who}: ${reason}`, `${who}: refusing to start.`, ''].join('\n'));
  process.exit(1);
}

/** What went wrong with a connection, without anything of the connection string. */
function connectionWords(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  const message = err instanceof Error ? err.message : String(err);
  // pg's own words ("connect ECONNREFUSED 127.0.0.1:5432", "password authentication failed for
  // user …", "database … does not exist") hold no password; a URL in them is cut out anyway.
  const words = message.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<address>');
  return typeof code === 'string' && !words.includes(code) ? `${words} (${code})` : words;
}
