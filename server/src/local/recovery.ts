/**
 * Recovery mode: the database is missing or does not open. The helper then serves only
 *
 *   GET  /health          { status: "recovery", mode: "local", recovery: { reason, message, backups } }
 *   POST /local/restore   { name? }  restores that backup (database and media), or the newest that opens
 *   POST /local/reset     moves the database aside and starts with an empty one
 *   POST /local/shutdown
 *
 * behind the same request guard as the real server. After a restore the helper exits with
 * the "restart" code and the app starts it again. The broken data folder is moved aside
 * (`pgdata.broken-<time>`), never deleted.
 */
import fs from 'node:fs';
import nodePath from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { healthBody } from '../lib/server-info.js';
import { listBackups, PENDING_BACKUP_FILE, restoreBackup } from './backup.js';
import { UPLOADS_ROOT } from '../lib/paths.js';
import type { LocalEnv } from './env.js';
import type { LockHandle } from './lock.js';
import { emit, EXIT } from './protocol.js';
import { makeLocalGuard } from './security.js';
import { watchParent } from './parent.js';

/** `reason`: missing, open_failed, migration_failed, requested, damaged (it opened, but the
 * table `relation` cannot be read, with its SQLSTATE: db/integrity.ts), or backup_failed (the
 * backup before a pending migration failed, so nothing was migrated). */
export interface RecoveryProblem { reason: string; message: string; relation?: string; sqlstate?: string | null }

export async function serveRecovery(env: LocalEnv, lock: LockHandle, problem: RecoveryProblem): Promise<void> {
  let port = 0;
  let restoring = false;
  const check = makeLocalGuard(env.secret, () => port);
  const exit = (code: number) => { lock.release(); process.exit(code); };

  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(body));
    };
    const verdict = check(req);
    if (!verdict.ok) { send(verdict.status, { error: verdict.error, code: verdict.code }); return; }
    const path = (req.url ?? '/').split('?')[0];

    if (req.method === 'GET' && path === '/health') {
      send(200, { ...healthBody(), status: 'recovery', recovery: { ...problem, dataDir: env.dataDir, backupDir: env.backupDir, backups: listBackups(env.backupDir) } });
      return;
    }
    if (req.method === 'POST' && path === '/local/shutdown') {
      send(202, { status: 'shutting down' });
      setImmediate(() => exit(EXIT.ok));
      return;
    }
    if (req.method === 'POST' && path === '/local/restore') {
      if (restoring) { send(409, { error: 'A restore is already running' }); return; }
      restoring = true;
      try {
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 10_000) break; }
        const name = raw ? (JSON.parse(raw) as { name?: unknown }).name : undefined;
        const result = await restoreBackup(env.backupDir, env.pgDir, typeof name === 'string' && name ? name : undefined, UPLOADS_ROOT);
        // The database is now a backup's: nothing in it waits for one (backup.ts, the marker).
        fs.rmSync(nodePath.join(env.dataDir, PENDING_BACKUP_FILE), { force: true });
        send(200, { restored: result.name, movedAside: result.movedAside, media: result.media, restart: true });
        setImmediate(() => exit(EXIT.restart));
      } catch (err) {
        restoring = false;
        send(500, { error: err instanceof Error ? err.message : String(err), code: 'restore_failed' });
      }
      return;
    }
    if (req.method === 'POST' && path === '/local/reset') {
      // Start over with an empty database (when there is no backup to restore). The current
      // data folder is moved aside, never deleted; the media under uploads/ stay where they are.
      try {
        let movedAside: string | null = null;
        if (fs.existsSync(env.pgDir)) {
          movedAside = `${env.pgDir}.broken-${new Date().toISOString().replace(/[-:.]/g, '')}`;
          fs.renameSync(env.pgDir, movedAside);
        }
        // Old backups stay, but the next start must not ask for recovery again because of them.
        fs.mkdirSync(env.pgDir, { recursive: true });
        fs.writeFileSync(`${env.pgDir}.fresh`, new Date().toISOString());
        fs.rmSync(nodePath.join(env.dataDir, PENDING_BACKUP_FILE), { force: true });
        send(200, { reset: true, movedAside, restart: true });
        setImmediate(() => exit(EXIT.restart));
      } catch (err) {
        send(500, { error: err instanceof Error ? err.message : String(err), code: 'reset_failed' });
      }
      return;
    }
    send(503, { error: 'The local database needs recovery', code: 'recovery_needed' });
  });

  const wanted = Number.parseInt(process.env.PORT || '0', 10) || 0;
  await new Promise<void>((resolve) => {
    server.once('error', (err) => {
      emit({ event: 'fatal', code: 'listen', message: `Could not listen on 127.0.0.1:${wanted}: ${err.message}` });
      exit(1);
    });
    server.listen(wanted, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => exit(EXIT.ok));
  watchParent(() => exit(EXIT.ok));
  emit({ event: 'listening', port, pid: process.pid, mode: 'local', state: 'recovery' });
}
