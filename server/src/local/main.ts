/**
 * Entry point of the local helper (`FLIMMER_MODE=local`). The Flimmer app starts it:
 *
 *   node dist/local/main.js        (dev: tsx src/local/main.ts)
 *
 * Order matters:
 *   1. config: validates what the app passed, loads the token secrets (never a .env file);
 *   2. the folder lock: one helper per data folder;
 *   3. the database: opened and migrated. If it is missing although backups exist, or does
 *      not open, the helper serves the recovery endpoints instead of the app;
 *   4. the server itself (index.ts), on 127.0.0.1.
 */
// Before anything can print: no address, body or key reaches the log (lib/provider-log.ts).
import '../lib/console-redaction.js';
import '../config.js';
import fs from 'node:fs';
import { STANDALONE } from '../lib/runtime.js';
import { localEnv } from './env.js';
import { acquireLock, LockedError } from './lock.js';
import { emit, EXIT } from './protocol.js';
import { listBackups } from './backup.js';
import { DamagedDatabaseError } from '../db/integrity.js';

if (!STANDALONE) {
  console.error('src/local/main.ts is the local helper: set FLIMMER_MODE=local (the Flimmer app does). For a server, start src/index.ts.');
  process.exit(EXIT.config);
}

const env = localEnv();

let lock;
try {
  lock = await acquireLock(env.dataDir);
} catch (err) {
  if (err instanceof LockedError) {
    emit({ event: 'fatal', code: 'locked', message: err.message, pid: err.pid });
    process.exit(EXIT.locked);
  }
  throw err;
}
(globalThis as any).__flimmerLocalLock = lock;

const OPEN_TIMEOUT_MS = 60_000;

/** Why the database cannot be used as it is, or null when it opened. */
async function openDatabase(): Promise<{ reason: 'missing' | 'open_failed' | 'migration_failed' | 'requested' | 'damaged' | 'backup_failed'; message: string; relation?: string; sqlstate?: string | null } | null> {
  if (process.env.FLIMMER_RECOVERY === '1') {
    return { reason: 'requested', message: 'The app asked for recovery mode.' };
  }
  const { hasDatabaseFiles } = await import('../db/pglite.js');
  // `<pgdata>.fresh`: the user chose to start over with an empty database (POST /local/reset).
  const fresh = `${env.pgDir}.fresh`;
  const startOver = fs.existsSync(fresh);
  if (startOver) fs.rmSync(fresh, { force: true });
  if (!startOver && !hasDatabaseFiles(env.pgDir) && listBackups(env.backupDir, { check: false }).length > 0) {
    return { reason: 'missing', message: 'The database folder is missing or empty, but there are backups.' };
  }
  try {
    await Promise.race([
      import('../db/index.js'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('The database did not open within a minute')), OPEN_TIMEOUT_MS).unref()),
    ]);
    return null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof DamagedDatabaseError) {
      // It opened, but a table cannot be read (db/integrity.ts): restore from a backup.
      console.error(`[local] database damaged: ${err.damage.relation} cannot be read (${err.damage.sqlstate ?? '-'}: ${err.damage.message})`);
      return { reason: 'damaged', message, relation: err.damage.relation, sqlstate: err.damage.sqlstate };
    }
    // The backup before a pending migration failed: nothing was migrated (db/pglite.ts).
    if ((err as Error)?.name === 'PreMigrationBackupError') {
      console.error('[local] not migrated:', message);
      return { reason: 'backup_failed', message };
    }
    const reason = (err as Error)?.name === 'MigrationError' ? 'migration_failed' : 'open_failed';
    console.error('[local] database did not open:', err);
    return { reason, message };
  }
}

const problem = await openDatabase();
if (problem) {
  const { serveRecovery } = await import('./recovery.js');
  await serveRecovery(env, lock, problem);
} else {
  await import('../index.js');
}
