/**
 * Applies server/migrations/*.sql to a PostgreSQL database (the same files and the same
 * runner the embedded database uses at every start).
 *
 *   DATABASE_URL=postgresql://…/mydb npm run db:migrate
 *
 * A database that was built with `drizzle-kit push` (it has tables but no
 * `schema_migrations`) is adopted: its current schema is recorded as migration 1 without
 * running it, and only later migrations are applied. `--no-adopt` refuses that instead.
 * Nothing in the server runs this automatically; `npm run db:push` keeps working as before.
 */
import { config as loadDotenv } from 'dotenv';
import pg from 'pg';
import { migrate, type MigrationExecutor } from '../db/migrate.js';

loadDotenv({ path: ['.env', '../.env'], quiet: true });
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
const executor: MigrationExecutor = {
  exec: (sql) => client.query(sql),
  query: (sql, params) => client.query(sql, params as any[]) as any,
  transaction: async (run) => {
    await client.query('BEGIN');
    try {
      const result = await run({ exec: (sql) => client.query(sql), query: (sql, params) => client.query(sql, params as any[]) as any });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  },
};
try {
  const result = await migrate(executor, { adoptExisting: !process.argv.includes('--no-adopt') });
  if (result.adopted) console.log('Existing schema adopted as migration 1.');
  console.log(result.applied.length
    ? `Schema ${result.from} → ${result.to}: ${result.applied.join(', ')}`
    : `Schema is up to date (version ${result.to}).`);
} finally {
  await client.end();
}
