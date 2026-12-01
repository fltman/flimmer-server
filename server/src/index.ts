// Before anything can print: no address, body or key reaches the log (lib/provider-log.ts).
import './lib/console-redaction.js';
// Must stay first after that: loads .env files and refuses to start on missing/invalid configuration.
import './config.js';
// A test server (FLIMMER_TEST_SERVER=1) checks itself here and exits unless it is one: before any
// route module is loaded, any job is resumed and anything listens (lib/test-server.ts).
import './lib/test-server-guard.js';
// The database must be at this server's schema version (newer: restore the dump or update;
// older: npm run db:migrate, or its compose command in compose), or nothing starts (db/schema-check.ts).
import './db/schema-gate.js';
import express from 'express';
import cors from 'cors';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { strictBodies } from './lib/strict-body.js';
import authRoutes from './routes/auth.js';
import projectRoutes from './routes/projects.js';
import assetRoutes from './routes/assets.js';
import missingMediaRoutes from './routes/missing-media.js';
import generationRoutes from './routes/generation/index.js';
import libraryRoutes from './routes/library.js';
import workflowRoutes from './routes/workflows.js';
import analyticsRoutes from './routes/analytics.js';
import commentRoutes from './routes/comments.js';
import settingsRoutes from './routes/settings.js';
import exportRoutes from './routes/export.js';
import exportPresetRoutes from './routes/export-presets.js';
import shareRoutes from './routes/share.js';
import inviteLinkRoutes from './routes/invite-links.js';
import inviteRoutes from './routes/invites.js';
import { requireAuth } from './middleware/auth.js';
import { policyMiddleware, checkPolicyCoverage } from './policy.js';
import comfyuiRoutes from './routes/comfyui.js';
import world3dRoutes from './routes/world3d.js';
import voiceoverRoutes from './routes/voiceover.js';
import versionRoutes from './routes/versions.js';
import scriptChatRoutes from './routes/script-chat.js';
import upscaleRoutes from './routes/upscale.js';
import storyboardPdfRoutes from './routes/storyboard-pdf.js';
import notificationRoutes from './routes/notifications.js';
import paletteRoutes from './routes/palette.js';
import searchRoutes from './routes/search.js';
import presenceRoutes from './routes/presence.js';
import assetVersionRoutes from './routes/asset-versions.js';
import suggestionRoutes from './routes/suggestions.js';
import templateRoutes from './routes/templates.js';
import audioRoutes from './routes/audio.js';
import timelineTrackRoutes from './routes/timeline-tracks.js';
import referenceRoutes from './routes/references.js';
import promptHistoryRoutes from './routes/prompt-history.js';
import copilotRoutes from './routes/copilot.js';
import canvasRoutes from './routes/canvas.js';
import psdLinkRoutes from './routes/psd-link.js';
import moodBoardRoutes from './routes/mood-board.js';
import styleReferenceRoutes from './routes/style-reference.js';
import chainOfTitleRoutes from './routes/chain-of-title.js';
import scriptBreakdownRoutes from './routes/script-breakdown.js';
import continuityRoutes from './routes/continuity.js';
import crewRoutes from './routes/crew.js';
import scheduleRoutes from './routes/schedule.js';
import callSheetRoutes from './routes/call-sheets.js';
import changeRoutes from './routes/changes.js';
import scoutRoutes from './routes/scouts.js';
import radioPlayRoutes from './routes/radio-play.js';
import animaticRoutes from './routes/animatic.js';
import screenplayRoutes from './routes/screenplay/index.js';
import snapshotRoutes from './routes/snapshots.js';
import chatRoutes from './routes/chat.js';
import timeRoutes from './routes/time.js';
import customModelRoutes from './routes/custom-models.js';
import jobRoutes from './routes/jobs.js';
import projectPackageRoutes from './routes/project-package.js';
import { setupYjsWebSocket } from './yjs/setup.js';
import { setupEventWebSocket } from './services/ws-broadcast.js';
import { setupNativeCanvasBridge } from './yjs/native-bridge.js';
import { setupNativeScreenplayBridge } from './yjs/native-screenplay.js';
import { startPsdWatcher } from './services/psd-watcher.js';
import { initAutoSnapshots } from './services/snapshot-scheduler.js';
import { errorHandler } from './middleware/errorHandler.js';
import { healthBody, SERVER_VERSION } from './lib/server-info.js';
import { healthClient, healthReady } from './lib/readiness.js';
import { uploadsStatic } from './lib/uploads-static.js';
import { uploadsAccess, assetFileAccess } from './middleware/uploads-access.js';
import { STANDALONE } from './lib/runtime.js';
import { UPLOADS_ROOT } from './lib/paths.js';
import { trackNaming } from './lib/track-names.js';
import { applyTrustProxy } from './lib/trust-proxy.js';
import { registrationOpen } from './lib/registration.js';

import { fail } from './lib/http-errors.js';
const app = express();
const server = http.createServer(app);
const PORT = parseInt(process.env.PORT || '3001', 10);

// The client's address behind a reverse proxy (TRUST_PROXY, lib/trust-proxy.ts): what the limits
// on sign-in, registration and share link passwords count per sender. Unset: the connection's.
applyTrustProxy(app);

// Local mode (the app's helper): the request guard and the /local endpoints come before
// everything else, and there is no CORS at all (no browser is meant to reach this server).
const local = STANDALONE ? await import('./local/app.js') : null;
local?.installLocal(app, server, (globalThis as any).__flimmerLocalLock ?? null);

if (!STANDALONE) app.use(cors({
  origin: process.env.NODE_ENV === 'production'
    ? process.env.CORS_ORIGIN
    : ['http://localhost:5173', 'http://localhost:3000'],
  credentials: true,
}));
app.use(express.json({ limit: '50mb' }));

// Uploaded files (pictures, films, sound, thumbnails, 3D models): private media. In server mode
// a session (Bearer, or the media cookie) and a row the user reaches come first, or a signed
// share thumbnail; everything else is 401, or the 404 of a file that is not there
// (middleware/uploads-access.ts). Local mode: the helper's guard (local/security.ts).
// A symbolic link that leads out of the uploads folder is not followed (lib/uploads-static.ts).
app.use('/uploads', ...(STANDALONE ? [] : [uploadsAccess()]), ...uploadsStatic(UPLOADS_ROOT));

// Serve the user manual (HTML + PDF + screenshots) so the app can link to it
// at <server>/manual/. Built by docs/manual/build.mjs. Resolved relative to this
// file (the dev server runs from server/, not the repo root).
const MANUAL_DIR = path.resolve(fileURLToPath(import.meta.url), '../../../docs/manual');
app.use('/manual', express.static(MANUAL_DIR));

// Health check: also names the server and its version (server/package.json, read at startup).
// The process only: it never asks the database.
app.get('/health', (_req, res) => {
  res.json(healthBody());
});
// Readiness: the database answers `select 1`: {"db":"ok"}, or 503 db_unavailable (lib/readiness.ts).
app.get('/health/ready', healthReady());
// The caller's address as the limits see it (TRUST_PROXY): {"address":"…"} (lib/readiness.ts).
app.get('/health/client', healthClient());

// An asset's file by its id: a redirect to its `/uploads/…` path. Kept because the app and its
// tests still name it (local mode's cookie paths, the redirect tests). In
// server mode the same credentials as `/uploads` (Bearer or the media cookie) and the asset's
// own row first; without a session 401, an asset the user does not reach is the same 404
// as one that is not there (`assetFileAccess`). Local mode: the helper's guard, as before.
app.get('/api/assets/:assetId/file', ...(STANDALONE ? [] : [assetFileAccess()]), async (req, res) => {
  try {
    const { eq } = await import('drizzle-orm');
    const { db } = await import('./db/index.js');
    const { and } = await import('drizzle-orm');
    const { assets } = await import('./db/schema.js');
    const { activeAsset } = await import('./db/active.js');
    const asset = await db.query.assets.findFirst({
      where: and(eq(assets.id, String(req.params.assetId)), activeAsset),
      columns: { url: true },
    });
    if (!asset) { fail(res, 404, 'not_found', 'Asset not found', { what: 'asset' }); return; }
    try {
      const parsed = new URL(asset.url);
      res.redirect(parsed.pathname);
    } catch {
      res.redirect(asset.url);
    }
  } catch (err) {
    console.error('Asset file error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// Routes
// An unknown field in a body is refused by name before the route runs (lib/strict-body.ts).
// Here for the routes that need no login; again below, after login and the policy, for the rest.
app.use('/api', strictBodies({ publicOnly: true }));
// The tracks a request creates are named in the app's language (X-Flimmer-Track-Name, lib/track-names.ts).
app.use('/api', trackNaming);
app.use('/api/auth', authRoutes);
// Share routes must come before routers that apply `router.use(requireAuth)` to everything
// they see (projects, assets, …); otherwise the public client links (/share/:token) get 401.
// share.ts protects its own non-public routes per route.
app.use('/api', shareRoutes);
// An invite link is looked at without a session and used with one (routes/invite-links.ts).
app.use('/api/invites', inviteLinkRoutes);

// Every remaining /api route requires login and passes the central authorization policy
// (project/workspace membership, edit rights for writes). Unknown routes are refused.
app.use('/api', requireAuth, policyMiddleware());
app.use('/api', strictBodies());
app.use('/api', projectRoutes);
app.use('/api', assetRoutes);
app.use('/api', missingMediaRoutes);
app.use('/api', generationRoutes);
app.use('/api', libraryRoutes);
app.use('/api', workflowRoutes);
app.use('/api', analyticsRoutes);
app.use('/api', commentRoutes);
app.use('/api', settingsRoutes);
app.use('/api', inviteRoutes);
app.use('/api', exportRoutes);
app.use('/api', exportPresetRoutes);
app.use('/api', comfyuiRoutes);
app.use('/api', world3dRoutes);
app.use('/api', voiceoverRoutes);
app.use('/api', versionRoutes);
app.use('/api', scriptChatRoutes);
app.use('/api', upscaleRoutes);
app.use('/api', storyboardPdfRoutes);
app.use('/api', notificationRoutes);
app.use('/api', paletteRoutes);
app.use('/api', searchRoutes);
app.use('/api', presenceRoutes);
app.use('/api', assetVersionRoutes);
app.use('/api', suggestionRoutes);
app.use('/api', templateRoutes);
app.use('/api', audioRoutes);
app.use('/api', timelineTrackRoutes);
app.use('/api', referenceRoutes);
app.use('/api', promptHistoryRoutes);
app.use('/api', copilotRoutes);
app.use('/api', canvasRoutes);
app.use('/api', psdLinkRoutes);
app.use('/api', moodBoardRoutes);
app.use('/api', styleReferenceRoutes);
app.use('/api', chainOfTitleRoutes);
app.use('/api', scriptBreakdownRoutes);
app.use('/api', continuityRoutes);
app.use('/api', crewRoutes);
app.use('/api', scheduleRoutes);
app.use('/api', callSheetRoutes);
app.use('/api', changeRoutes);
app.use('/api', scoutRoutes);
app.use('/api', radioPlayRoutes);
app.use('/api', animaticRoutes);
app.use('/api', screenplayRoutes);
app.use('/api', snapshotRoutes);
app.use('/api', chatRoutes);
app.use('/api', timeRoutes);
app.use('/api', customModelRoutes);
app.use('/api', jobRoutes);
app.use('/api', projectPackageRoutes);

// Global error handler (must be after all routes)
app.use(errorHandler);

// WebSocket servers
setupYjsWebSocket(server);
setupEventWebSocket(server);
setupNativeCanvasBridge(server);
setupNativeScreenplayBridge(server);

// Start the PSD file watcher for Photoshop Live Link
startPsdWatcher();

// Initialize auto-snapshot timers from DB
initAutoSnapshots();

// Jobs that were running when the server stopped: resume the ones the provider can still
// answer for (fal upscales) and mark the rest failed so clients stop waiting.
void (async () => {
  const { recoverJobs } = await import('./services/jobs.js');
  const { announceUpscale } = await import('./routes/upscale.js');
  await recoverJobs((job) => { if (job.kind === 'upscale') announceUpscale(job); });
})().catch((err) => console.error('[jobs] recovery failed:', err));

// Radio plays a stopped process left `generating`: back to `draft`, with the lines already made
// (lib/radio-play-runs.ts: all of them with the embedded database, which one process alone opens;
// on a shared PostgreSQL only those untouched for ten minutes).
void import('./lib/radio-play-runs.js')
  .then(({ recoverRadioPlays }) => recoverRadioPlays())
  .catch((err) => console.error('[radio play] recovery failed:', err));

// What a project package job left in the staging folder when the server stopped: removed.
void import('./services/project-package/jobs.js')
  .then(({ cleanStaging }) => { const n = cleanStaging(); if (n) console.log(`[project package] removed ${n} leftover file(s) from the staging folder`); })
  .catch((err) => console.error('[project package] the staging folder could not be cleaned:', err));

// Sound kept for an app's redo whose undo step is gone (services/redo-kept-audio.ts): older than
// seven days now and every six hours; in local mode every one at start (the app's history is gone).
void Promise.all([import('./services/redo-kept-audio.js'), import('./lib/paths.js')])
  .then(([{ startKeptAudioSweeps }, { uploadsDir }]) => startKeptAudioSweeps(uploadsDir('audio'), { local: Boolean(local) }))
  .catch((err) => console.error('[audio] the sweep of files kept for a redo could not start:', err));

// Files a lip-sync job uploaded to fal and that are still there (the server stopped while the
// job ran, or a deletion failed): deleted now, and tried again every half hour
// (services/fal-storage.ts). Reads the database only when nothing is listed.
void import('./services/fal-upload-ledger.js')
  .then(({ startFalUploadSweeps }) => startFalUploadSweeps())
  .catch((err) => console.error('[fal storage] the sweep could not start:', err));


// Fail loudly in the log if a route was added without an authorization policy.
{
  const missing = checkPolicyCoverage(app, [projectRoutes as any, assetRoutes as any, generationRoutes as any, libraryRoutes as any, workflowRoutes as any, analyticsRoutes as any, commentRoutes as any, settingsRoutes as any, inviteRoutes as any, exportRoutes as any, exportPresetRoutes as any, comfyuiRoutes as any, world3dRoutes as any, voiceoverRoutes as any, versionRoutes as any, scriptChatRoutes as any, upscaleRoutes as any, storyboardPdfRoutes as any, notificationRoutes as any, paletteRoutes as any, searchRoutes as any, presenceRoutes as any, assetVersionRoutes as any, suggestionRoutes as any, templateRoutes as any, audioRoutes as any, timelineTrackRoutes as any, referenceRoutes as any, promptHistoryRoutes as any, copilotRoutes as any, canvasRoutes as any, psdLinkRoutes as any, moodBoardRoutes as any, styleReferenceRoutes as any, chainOfTitleRoutes as any, scriptBreakdownRoutes as any, continuityRoutes as any, crewRoutes as any, scheduleRoutes as any, callSheetRoutes as any, changeRoutes as any, scoutRoutes as any, radioPlayRoutes as any, animaticRoutes as any, screenplayRoutes as any, snapshotRoutes as any, chatRoutes as any, timeRoutes as any, customModelRoutes as any, jobRoutes as any, projectPackageRoutes as any]);
  if (missing.length) console.warn(`[policy] ${missing.length} route(s) without a policy (refused until added):\n  ` + missing.join('\n  '));
  else console.log('[policy] all routes covered');
}

if (!local) {
  console.log(registrationOpen()
    ? '[auth] registration is open (REGISTRATION=open, or unset without NODE_ENV=production)'
    : '[auth] registration is closed: accounts are made with `npm run user:create` (REGISTRATION=open opens it)');
}

if (local) {
  // 127.0.0.1 only, on the port the app chose (or a free one), reported on stdout.
  await local.listenLocal(server);
} else if (process.env.HOST?.trim()) {
  // Optional: one interface only (for example HOST=127.0.0.1 behind a reverse proxy).
  server.listen(PORT, process.env.HOST.trim(), () => {
    console.log(`Flimmer server ${SERVER_VERSION} running on http://${process.env.HOST!.trim()}:${PORT}`);
  });
} else {
  // Server mode's default, unchanged: no host given, so Node listens on every interface
  // (`::`, which also takes IPv4). Put a firewall or a reverse proxy in front as needed.
  server.listen(PORT, () => {
    console.log(`Flimmer server ${SERVER_VERSION} running on http://localhost:${PORT}`);
  });
}
