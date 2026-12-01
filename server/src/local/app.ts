/**
 * Local mode's part of the HTTP server (see docs/STANDALONE.md): the request guard, the
 * `/local/*` endpoints the app uses, the loopback listener and the graceful shutdown.
 * index.ts calls `installLocal` before any route and `listenLocal` at the end.
 */
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express, Request, Response, NextFunction } from 'express';
import express from 'express';
import type { PGlite } from '@electric-sql/pglite';
import { db } from '../db/index.js';
import { generateAccessToken, generateRefreshToken } from '../middleware/auth.js';
import { BackupManager, backupUsage, listBackups, PENDING_BACKUP_FILE, trackWrites } from './backup.js';
import { MediaChecker } from './media-check.js';
import { openRequestLog, pathOnly, rangeField } from './request-log.js';
import { UPLOADS_ROOT } from '../lib/paths.js';
import { localEnv } from './env.js';
import { ensureLocalOwner } from './owner.js';
import { emit, EXIT } from './protocol.js';
import { makeLocalGuard } from './security.js';
import { watchParent } from './parent.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { ffmpegStatus } from '../services/ffmpeg-exec.js';
import { onPaidJobsChange, paidJobsStatus } from '../services/paid-jobs.js';
import { applyLocalKeys, localKeysStatus } from '../lib/local-keys.js';
import { clearLocalStoredKeys, localCustomModelIds, localStoredKeys } from '../services/secret-store.js';
import type { LockHandle } from './lock.js';

import { fail } from '../lib/http-errors.js';
const SHUTDOWN_GRACE_MS = 8_000;

interface LocalState {
  port: number;
  inFlight: number;
  shuttingDown: boolean;
  backups: BackupManager;
  media: MediaChecker;
  lock: LockHandle | null;
}

let state: LocalState | null = null;

function safeUser(user: { id: string; email: string; name: string; avatarUrl: string | null; createdAt: Date; updatedAt: Date }) {
  return { id: user.id, email: user.email, name: user.name, avatarUrl: user.avatarUrl, createdAt: user.createdAt, updatedAt: user.updatedAt };
}

export function installLocal(app: Express, server: http.Server, lock: LockHandle | null): void {
  const env = localEnv();
  const client = (db as any).$client as PGlite;
  let backupsRef: BackupManager | null = null;
  const writes = trackWrites(client, () => backupsRef?.noteWrite());
  // Files the database refers to that are not on disk: looked for after start, before every
  // backup (which then keeps naming the store's copy) and when the app asks.
  const media = new MediaChecker(client, UPLOADS_ROOT, env.backupDir);
  const backups = new BackupManager(client, env.backupDir, writes, (name, reason) => emit({ event: 'backup', name, reason }),
    { uploadsDir: UPLOADS_ROOT, missingMedia: () => media.missingPaths(), pendingFile: path.join(env.dataDir, PENDING_BACKUP_FILE) });
  backupsRef = backups;
  state = { port: 0, inFlight: 0, shuttingDown: false, backups, media, lock };
  const local = state;
  const check = makeLocalGuard(env.secret, () => local.port);
  // Development only: one line per request when the data folder holds `debug-requests`.
  const requestLog = openRequestLog(env.dataDir, env.secret);

  // 1. Nothing gets past the guard: wrong Host or no secret is refused before any route.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const verdict = check(req);
    if (requestLog) {
      const started = Date.now();
      const range = req.headers.range;
      res.once('finish', () => requestLog([req.method, pathOnly(req.originalUrl), res.statusCode, verdict.ok ? null : verdict.code,
        rangeField(range), `${Date.now() - started}ms`]));
    }
    if (!verdict.ok) { fail(res, verdict.status, verdict.code, verdict.error); return; }
    if (local.shuttingDown) { res.setHeader('Connection', 'close'); fail(res, 503, 'shutting_down', 'Shutting down'); return; }
    local.inFlight++;
    let done = false;
    const finish = () => { if (!done) { done = true; local.inFlight--; } };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  });

  // The same guard for WebSocket upgrades, in front of every upgrade listener added later.
  const upgradesLogged = new WeakSet<http.IncomingMessage>();
  const on = server.on.bind(server);
  (server as any).on = (event: string, listener: (...args: any[]) => void) => {
    if (event !== 'upgrade') return on(event, listener);
    return on(event, (request: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
      const verdict = check(request);
      if (requestLog && !upgradesLogged.has(request)) { // once per upgrade, however many listeners there are
        upgradesLogged.add(request);
        requestLog(['UPGRADE', pathOnly(request.url), verdict.ok ? (local.shuttingDown ? 503 : 'passed') : verdict.status, verdict.ok ? null : verdict.code]);
      }
      if (!verdict.ok || local.shuttingDown) {
        const status = verdict.ok ? '503 Service Unavailable' : verdict.status === 403 ? '403 Forbidden' : '401 Unauthorized';
        if (!socket.destroyed) { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy(); }
        return;
      }
      listener(request, socket, head);
    });
  };

  // 2. The endpoints only the app uses.
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));

  /** A session for the local owner. The guard above has already checked the one-time secret. */
  router.post('/session', asyncHandler(async (_req, res) => {
    const { user } = await ensureLocalOwner({ name: process.env.FLIMMER_LOCAL_NAME, lang: process.env.FLIMMER_LANG });
    const payload = { userId: user.id, email: user.email };
    res.json({ user: safeUser(user), tokens: { accessToken: generateAccessToken(payload), refreshToken: generateRefreshToken(payload) } });
  }));

  router.get('/status', (_req, res) => {
    res.json({
      mode: 'local',
      dataDir: env.dataDir,
      backupDir: env.backupDir,
      lastBackupAt: backups.lastBackupAt,
      backupError: backups.lastError,
      unsavedChanges: backups.dirty,
      backups: listBackups(env.backupDir),
      // What this start migrated: from and to which schema, and the backup taken
      // before (db/index.ts). Null when nothing was. The app says it once in the project browser.
      migration: (client as any).__migration ?? null,
      ffmpeg: ffmpegStatus(),
      // Which providers the helper holds a key for now (handed over at launch or since), and
      // which custom models: names, booleans and ids, never a key.
      providerKeys: localKeysStatus().providerKeys,
      customModelKeys: localKeysStatus().customModels,
      // The paid work in flight: numbers and kinds, never content.
      paidJobs: paidJobsStatus(),
      // The requests being answered besides this one (what a graceful shutdown waits for).
      requestsInFlight: Math.max(0, local.inFlight - 1),
    });
  });

  // The app is told every time the number of paid jobs changes (it shows what is going on).
  onPaidJobsChange((running) => emit({ event: 'paid-jobs', running }));

  /**
   * THE KEYS, HANDED TO THE RUNNING HELPER. The app keeps every key in its Keychain; when the
   * user adds, changes or removes one it sends the change here, and the next call uses it. The
   * helper is never restarted for a key, and a job that already runs keeps the key it started
   * with. Body (every part optional; a name not given is left as it is):
   *
   *   { "providers":    { "fal": "<key>", "openai": null },      null or "" takes the key away
   *     "customModels": { "<model id>": "<key>", "<id>": null } }
   *
   * Answers which keys the helper now holds: names and ids, never a key. The key is in this
   * request's body and in the helper's memory, and nowhere else: not in a file, not in the
   * database, not in a log (the request log has paths only), not on a command line.
   */
  router.put('/keys', (req, res) => {
    const body = req.body;
    const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
    const known = ['providers', 'customModels'];
    const unknown = plain(body) ? Object.keys(body).filter((k) => !known.includes(k)) : [];
    const values = (part: unknown) => part === undefined || (plain(part) && Object.values(part).every((v) => v === null || typeof v === 'string'));
    if (!plain(body) || unknown.length || !values(body.providers) || !values(body.customModels)) {
      // Names only: nothing of the body is echoed.
      fail(res, 400, 'invalid_request', 'Send { "providers": { name: key | null }, "customModels": { id: key | null } }', unknown.length ? { unknown } : undefined);
      return;
    }
    const { unknownProviders } = applyLocalKeys({
      providers: body.providers as Record<string, string | null> | undefined,
      customModels: body.customModels as Record<string, string | null> | undefined,
    });
    res.json({ ...localKeysStatus(), ...(unknownProviders.length ? { unknownProviders } : {}) });
  });

  /**
   * THE SCRUB. A custom model's key is never in the local database: the app keeps it in its
   * Keychain. A key an older version left there is moved out in two steps, so that it is never
   * in neither place:
   *
   *   GET  /local/keys/stored            the keys still in the database, by model id (`customModels`),
   *                                      and the ids of all custom models (`modelIds`)
   *   POST /local/keys/stored/clear      { "ids": […] }: the app has them in its Keychain; the
   *                                      helper keeps each in memory and empties the column
   */
  router.get('/keys/stored', asyncHandler(async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // `modelIds`: every custom model there is, so the app knows whose key to hand over.
    res.json({ customModels: await localStoredKeys(), modelIds: await localCustomModelIds() });
  }));

  router.post('/keys/stored/clear', asyncHandler(async (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
      fail(res, 400, 'invalid_request', 'Send { "ids": ["<model id>", …] }');
      return;
    }
    res.json({ cleared: await clearLocalStoredKeys(ids) });
  }));

  /** What the backups hold and how much room they take (the app's settings pane). */
  router.get('/backups', (_req, res) => {
    res.json({
      backupDir: env.backupDir,
      lastBackupAt: backups.lastBackupAt,
      backupError: backups.lastError,
      unsavedChanges: backups.dirty,
      ...backupUsage(env.backupDir, UPLOADS_ROOT),
      // The latest check for missing media (never run here: see GET /local/media/missing).
      missingMedia: media.last,
      missingMediaError: media.lastError,
    });
  });

  /** Checks now which files the database refers to are not on disk (the app's settings pane). */
  router.get('/media/missing', asyncHandler(async (_req, res) => {
    res.json(await media.check());
  }));

  /** Puts the missing files back from the backups' media store ("Återställ saknade filer").
   * Never deletes or overwrites; answers what it restored and what it could not. */
  router.post('/media/restore-missing', asyncHandler(async (_req, res) => {
    res.json(await media.restoreMissing());
  }));

  /** A backup right now (the app's "Säkerhetskopiera nu"). */
  router.post('/backup', asyncHandler(async (_req, res) => {
    const name = await backups.backupNow('request');
    if (!name) { fail(res, 500, 'internal_error', backups.lastError ?? 'Backup failed'); return; }
    res.json({ name, backups: listBackups(env.backupDir) });
  }));

  router.post('/shutdown', (_req, res) => {
    res.status(202).json({ status: 'shutting down' });
    setImmediate(() => { void shutdown(server, 'request'); });
  });

  app.use('/local', router);

  // Provider keys are never stored by a local helper: the app keeps them in its Keychain,
  // passes them in the environment at launch and hands every change to the running helper
  // (`PUT /local/keys` above; services/workspace-keys.ts reads the environment).
  for (const route of ['/api/workspaces/:workspaceId/api-keys', '/api/workspaces/:workspaceId/api-keys/:provider']) {
    app.all(route, (_req, res) => {
      fail(res, 403, 'local_mode', 'In local mode the API keys are kept in the Flimmer app (its Keychain), not in the database');
    });
  }

  // "Skicka till ComfyUI" hands ComfyUI the ADDRESS of the picture, for ComfyUI to fetch from
  // this server. A helper answers nobody without its secret, so that cannot work here.
  app.post('/api/comfyui/send', (_req, res) => {
    fail(res, 403, 'local_mode', 'Sending a picture to ComfyUI needs a Flimmer server: ComfyUI fetches the picture from the server, and the local helper answers only the Flimmer app');
  });

  // Invite links need other people's accounts on a server: none here.
  for (const route of ['/api/invites/*', '/api/workspaces/:workspaceId/invites', '/api/workspaces/:workspaceId/invites/:inviteId']) {
    app.all(route, (_req, res) => {
      fail(res, 403, 'local_mode', 'Invite links need a Flimmer server: nobody else signs in when Flimmer works on this Mac');
    });
  }

  // 3. Accounts do not exist here.
  app.use('/api/auth', (req, res, next) => {
    if (/^\/(register|login|forgot-password|reset-password|password)\b/.test(req.path)) {
      fail(res, 403, 'local_mode', 'Accounts are not used when Flimmer works on this Mac');
      return;
    }
    next();
  });
}

/** Listens on 127.0.0.1 only, tells the app the port, creates the owner and starts the backups. */
export async function listenLocal(server: http.Server): Promise<void> {
  const local = state!;
  const wanted = Number.parseInt(process.env.PORT || '0', 10) || 0;
  await new Promise<void>((resolve) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      emit({ event: 'fatal', code: 'listen', message: `Could not listen on 127.0.0.1:${wanted}: ${err.message}` });
      local.lock?.release();
      process.exit(1);
    });
    server.listen(wanted, '127.0.0.1', () => resolve());
  });
  local.port = (server.address() as AddressInfo).port;

  const { created } = await ensureLocalOwner({ name: process.env.FLIMMER_LOCAL_NAME, lang: process.env.FLIMMER_LANG });
  // A first backup soon after the very first start (and after a schema upgrade), then the timer.
  if (created || !local.backups.lastBackupAt || ((db as any).$client as any).__migrated) local.backups.markDirty();
  local.backups.start();
  setTimeout(() => { void local.backups.backupIfChanged('startup'); }, 10_000).unref();
  // Missing media are looked for once the app has its answer, off every request's path.
  setTimeout(() => { void local.media.check().catch((err) => console.error('[media] the check for missing files failed:', err)); }, 1_000).unref();

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => { void shutdown(server, signal); });
  }
  watchParent(() => { void shutdown(server, 'parent gone'); });
  emit({ event: 'listening', port: local.port, pid: process.pid, mode: 'local', state: 'ready' });
}

let stopping: Promise<void> | null = null;

/**
 * Graceful shutdown: stop accepting, let requests in flight finish (up to eight seconds),
 * store open screenplay documents, take the final backup, close the database cleanly and
 * release the folder lock.
 */
export function shutdown(server: http.Server, reason: string): Promise<void> {
  stopping ??= (async () => {
    const local = state!;
    local.shuttingDown = true;
    emit({ event: 'shutdown', reason });
    local.backups.stop();
    server.close();
    const deadline = Date.now() + SHUTDOWN_GRACE_MS;
    while (local.inFlight > 0 && Date.now() < deadline) {
      server.closeIdleConnections();
      await new Promise((r) => setTimeout(r, 25));
    }
    try {
      // Open screenplay documents are stored on a delay; close them so they are written now.
      const { getHocuspocus } = await import('../yjs/setup.js');
      const hocuspocus = getHocuspocus();
      hocuspocus?.closeConnections?.();
      await Promise.race([
        (async () => {
          for (const doc of [...(hocuspocus?.documents?.values?.() ?? [])]) {
            await hocuspocus.unloadDocument?.(doc).catch(() => {});
          }
        })(),
        new Promise((r) => setTimeout(r, 3_000)),
      ]);
    } catch (err) { console.warn('[shutdown] screenplay documents:', err); }
    server.closeAllConnections();
    try { await local.backups.backupIfChanged('shutdown'); } catch (err) { console.error('[shutdown] backup:', err); }
    try { await ((db as any).$client as PGlite).close(); } catch (err) { console.error('[shutdown] database:', err); }
    local.lock?.release();
    process.exit(EXIT.ok);
  })();
  return stopping;
}
