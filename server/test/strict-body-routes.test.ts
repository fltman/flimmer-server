/**
 * Every route that takes a body declares it (lib/strict-body.ts), and one middleware refuses a
 * key that is not declared: 400 `unknown_field` with the key's name, before the route runs.
 *
 *  - no POST/PUT/PATCH route of the server is without a declaration, and no declaration is
 *    without a route (the routers are the ones index.ts mounts, read from index.ts itself);
 *  - the walk: one request with an unknown field to EVERY declared route; each is refused by
 *    name and the route is never reached (so nothing can have been stored). A form route's
 *    text fields are checked after multer (strict-form-db.test.ts);
 *  - the app is not refused: every body the macOS app sends (SparkKit, compared key by key,
 *    listed below with the file it comes from) passes;
 *  - before login only the public routes are checked;
 *  - the schema walk itself: nested objects, lists, unions, and the deliberately open places.
 *
 * No database is read or written: the routers are imported only to list their routes.
 * `FLIMMER_DUMP_BODIES=<file>` writes the table of declarations to that file (for a report).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { z } from 'zod';
import { tempDir } from './helpers/tmp.js';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : 'postgresql://test:test@127.0.0.1:1/none',
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT']) delete process.env[name];
process.chdir(tempDir('strict-body-routes'));

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexSource = fs.readFileSync(path.join(SERVER, 'src/index.ts'), 'utf8');
const { default: express } = await import('express');
const {
  bodyDeclarations, declarationFor, knownFieldsOf, openPathsOf, strictBodies, unknownFieldsBySchema, isForm,
} = await import('../src/lib/strict-body.js');

// The routers index.ts mounts, with their prefix under /api, read from index.ts itself.
const imports = new Map([...indexSource.matchAll(/^import (\w+) from '\.\/routes\/([^']+)\.js';/gm)].map((m) => [m[1], m[2]]));
const mounts = [...indexSource.matchAll(/^app\.use\('\/api([^']*)',(?: [\w()]+,)* (\w+Routes)\);/gm)].map((m) => ({ prefix: m[1], name: m[2] }));

interface Route { method: string; path: string }
function routesOf(router: any, prefix: string): Route[] {
  return (router.stack as any[]).flatMap((layer) => {
    if (layer.route) {
      const paths: string[] = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      return paths.flatMap((p) => Object.keys(layer.route.methods).map((method) => ({ method: method.toUpperCase(), path: prefix + p })));
    }
    return layer.handle?.stack ? routesOf(layer.handle, prefix) : [];
  });
}

const routes: Route[] = [];
for (const mount of mounts) {
  const file = imports.get(mount.name);
  assert.ok(file, `index.ts mounts ${mount.name} but does not import it from ./routes/`);
  const module_ = await import(`../src/routes/${file}.js`);
  routes.push(...routesOf(module_.default, mount.prefix));
}
const bodyRoutes = routes.filter((r) => ['POST', 'PUT', 'PATCH'].includes(r.method));
const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

let server: http.Server | undefined;
after(async () => {
  server?.closeAllConnections();
  server?.close();
  // The routers brought the database module with them; nothing was asked of it.
  const { db } = await import('../src/db/index.js');
  await (db as any).$client?.end?.().catch(() => {});
});

/** The middleware, then a marker that says the route would have run. */
async function start(options?: { publicOnly?: boolean }): Promise<string> {
  server?.closeAllConnections();
  server?.close();
  const app = express();
  app.use(express.json());
  app.use('/api', strictBodies(options));
  app.use('/api', (_req, res) => { res.status(299).json({ reached: true }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
}

async function send(base: string, method: string, routePath: string, body: unknown) {
  const res = await fetch(base + routePath.replace(/:\w+/g, 'x1'), { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

test('index.ts mounts the check before the public routes and again after login and the policy', () => {
  const at = (text: string) => { const i = indexSource.indexOf(text); assert.ok(i >= 0, `index.ts has no: ${text}`); return i; };
  const publicCheck = at("app.use('/api', strictBodies({ publicOnly: true }));");
  const check = at("app.use('/api', strictBodies());");
  const policy = at("app.use('/api', requireAuth, policyMiddleware());");
  assert.ok(publicCheck < at("app.use('/api/auth', authRoutes);"));
  assert.ok(policy < check, 'who may not touch a project is told that before being told about its fields');
  // Before the policy, like auth and share: an invite link is looked at without a session.
  assert.ok(publicCheck < at("app.use('/api/invites', inviteLinkRoutes);"));
  for (const mount of mounts.filter((m) => !['authRoutes', 'shareRoutes', 'inviteLinkRoutes'].includes(m.name))) {
    assert.ok(check < at(`app.use('/api${mount.prefix}', ${mount.name});`), `${mount.name} is mounted before the check`);
  }
  assert.ok(mounts.length >= 50, `only ${mounts.length} routers were found in index.ts`);
});

test('every route that takes a body has a declaration, and every declaration a route', () => {
  assert.ok(bodyRoutes.length >= 180, `only ${bodyRoutes.length} routes found`);
  const declared = new Set(bodyDeclarations().map(key));
  const mounted = new Set(bodyRoutes.map(key));
  assert.deepEqual(bodyRoutes.map(key).filter((k) => !declared.has(k)), [], 'routes without declareBody(...)');
  assert.deepEqual([...declared].filter((k) => !mounted.has(k)), [], 'declarations without a route');
  // The routes outside the login (auth, the client's feedback on a share link, opening a link
  // with its password in the body, and looking at or accepting an invite link) are the public ones.
  assert.deepEqual(bodyDeclarations().filter((d) => d.public).map(key).filter((k) => !/ \/auth\/| \/share\/:token\/(feedback|open)$| \/invites\/(preview|accept)$/.test(k)), []);
  assert.ok(bodyDeclarations().filter((d) => d.path.startsWith('/auth/')).every((d) => d.public));
});

test('the walk: an unknown field is refused by name on every declared route, and the route is not reached', async () => {
  const base = await start();
  const forms: string[] = [];
  for (const declaration of bodyDeclarations()) {
    const answer = await send(base, declaration.method, declaration.path, { zzNotAField: 1 });
    // A form's text fields are checked again after multer (strict-form-db.test.ts); a JSON body
    // sent to a form route is refused here like any other.
    if (isForm(declaration.spec)) forms.push(key(declaration));
    assert.equal(answer.status, 400, `${key(declaration)} did not refuse an unknown field`);
    assert.equal(answer.json.code, 'unknown_field', key(declaration));
    assert.deepEqual(answer.json.fields, ['zzNotAField'], key(declaration));
    assert.match(answer.json.error, /^Unknown field: zzNotAField\./, key(declaration));
    // A body with nothing in it is never refused for its fields.
    assert.equal((await send(base, declaration.method, declaration.path, {})).status, 299, `${key(declaration)} refused an empty body`);
  }
  assert.deepEqual(forms.sort(), [
    'POST /assets/upload', 'POST /auth/avatar', 'POST /projects/:projectId/audio/upload',
    'POST /projects/:projectId/script-chat/attachments', 'POST /scripts/:scriptId/import', 'POST /scripts/:scriptId/import/preview', 'POST /world3d/upload',
  ]);
  // GET and DELETE, and a path nothing is declared for, are not this check's business.
  assert.equal((await send(base, 'DELETE', '/shots/:id', { zzNotAField: 1 })).status, 299);
  assert.equal((await send(base, 'POST', '/no/such/route', { zzNotAField: 1 })).status, 299);
});

test('before login only the public routes are checked', async () => {
  const base = await start({ publicOnly: true });
  assert.equal((await send(base, 'POST', '/auth/login', { email: 'a@b.test', password: 'x', pasword: 'y' })).status, 400);
  assert.equal((await send(base, 'POST', '/share/:token/feedback', { authorName: 'A', content: 'B', zz: 1 })).status, 400);
  assert.equal((await send(base, 'POST', '/projects/:projectId/stories', { name: 'x', zz: 1 })).status, 299);
});

/**
 * THE APP'S OWN BODIES, key by key (Packages/SparkKit, and App/ where noted). `a.b` is the key
 * `b` of an object (or of each object in a list) under `a`. Every one must pass the check.
 */
const APP_BODIES: [string, string, string[], string][] = [
  ['PATCH', '/animatics/:x', ['name', 'timeline', 'fps', 'radioPlayId', 'timeline.shotId', 'timeline.thumbnailUrl', 'timeline.duration', 'timeline.transition'], 'AudioTools/Animatic.swift'],
  ['PATCH', '/assets/:x/project', ['projectId'], 'Workspace/WorkspaceAssets.swift'],
  ['PATCH', '/breakdowns/:x', ['breakdown'], 'ScreenplayTools/ScriptBreakdown.swift'],
  ['PATCH', '/call-sheet-entries/:x', ['callTime', 'onSetTime', 'wrapTime', 'notes', 'status'], 'Production/Production.swift'],
  ['PATCH', '/call-sheets/:x', ['generalNotes', 'crewCall'], 'Production/Production.swift'],
  ['PATCH', '/characters/:x', ['name', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['PATCH', '/clips/:x', ['name', 'duration', 'clipStartOffset', 'sortOrder'], 'Models/Shots.swift'],
  ['PATCH', '/comments/:x', ['content'], 'ProductionTools/CommentPins.swift'],
  ['PATCH', '/continuity-issues/:x', ['status'], 'ScreenplayTools/Continuity.swift'],
  ['PATCH', '/crew/:x', ['name', 'department', 'role', 'email', 'phone', 'customRoleTitle', 'dailyRate', 'notes'], 'Production/Production.swift'],
  ['PATCH', '/entity-states/:x', ['label', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['PATCH', '/locations/:x', ['name', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['PATCH', '/mood-boards/:x', ['name', 'imageAssetIds', 'editedDescription'], 'Creative/LookDev.swift'],
  ['PATCH', '/projects/:x', ['fpsNum', 'fpsDen', 'frameWidth', 'frameHeight'], 'Timeline/FrameRate.swift'],
  ['PATCH', '/projects/:x', ['name'], 'App/Sources/Projects/ProjectBrowserView.swift'],
  ['PATCH', '/projects/:x', ['thumbnailUrl'], 'Siblings/CoverImport.swift'],
  ['PATCH', '/projects/:x', ['thumbnailUrl'], 'Sync/CanvasMedia.swift'],
  ['PATCH', '/projects/:x/audio/:x', ['linkedShotId', 'clipRelativeOffset'], 'AudioTools/AudioPlacement.swift'],
  ['PATCH', '/projects/:x/audio/:x', ['timelineOffset', 'clipRelativeOffset'], 'Timeline/Timeline.swift'],
  ['PATCH', '/projects/:x/audio/:x', ['timelineOffset', 'clipRelativeOffset', 'linkedShotId', 'startTime', 'endTime', 'volume', 'fadeIn', 'fadeOut', 'trackId'], 'Timeline/AudioClipState.swift'],
  ['PATCH', '/projects/:x/audio/:x', ['timelineOffset', 'linkedShotId', 'clipRelativeOffset', 'volume', 'fadeIn', 'fadeOut', 'startTime', 'endTime'], 'Siblings/SiblingRoundTrip.swift'],
  ['PATCH', '/projects/:x/audio/:x', ['trackId'], 'Timeline/Tracks.swift'],
  ['PATCH', '/projects/:x/audio/:x', ['volume', 'fadeIn', 'fadeOut'], 'Timeline/Timeline.swift'],
  ['PATCH', '/projects/:x/canvas', ['upsert', 'remove', 'upsert.id', 'upsert.type', 'upsert.x', 'upsert.y', 'upsert.width', 'upsert.height', 'upsert.rotation', 'upsert.zIndex', 'upsert.locked', 'upsert.groupId', 'upsert.data', 'upsert.data.anything'], 'Models/Entities.swift'],
  ['PATCH', '/projects/:x/copilot/messages/:x', ['executedActions'], 'Creative/Copilot.swift'],
  ['PATCH', '/projects/:x/screenplay/clock-assignments', ['storyId', 'assignments', 'storyClockData', 'assignments.sceneId', 'assignments.actNumber', 'assignments.clockPosition', 'storyClockData.anything'], 'ScreenplayTools/StoryClock.swift'],
  ['PATCH', '/props/:x', ['name', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['PATCH', '/radio-plays/:x', ['name', 'voiceAssignments'], 'AudioTools/RadioPlay.swift'],
  ['PATCH', '/scene-characters/:x', ['entityStateId', 'costume', 'makeup', 'notes', 'sortOrder'], 'ScreenplayTools/Continuity.swift'],
  ['PATCH', '/scene-locations/:x', ['entityStateId', 'setDressing', 'notes'], 'ScreenplayTools/Continuity.swift'],
  ['PATCH', '/scene-props/:x', ['entityStateId', 'quantity', 'notes'], 'ScreenplayTools/Continuity.swift'],
  ['PATCH', '/scout-reports/:x', ['status', 'gpsCoordinates.lat', 'gpsCoordinates.lng'], 'ProductionTools/Scouts.swift'],
  ['PATCH', '/scout-reports/:x', ['visitDate', 'address', 'gpsCoordinates', 'photoAssetIds', 'parkingNotes', 'powerNotes', 'soundNotes', 'lightNotes', 'permitRequired', 'permitNotes', 'estimatedCost', 'pros', 'cons', 'overallRating', 'notes', 'gpsCoordinates.lat', 'gpsCoordinates.lng'], 'ProductionTools/Scouts.swift'],
  ['PATCH', '/scripts/:x', ['name'], 'ScreenplayTools/ScriptBreakdown.swift'],
  ['PATCH', '/scripts/:x', ['storyId'], 'Screenplay/ScreenplayCollaboration.swift'],
  ['PATCH', '/scripts/:x/branches/:x', ['content', 'screenplayJson'], 'ScreenplayTools/ScriptBranches.swift'],
  ['PATCH', '/shoot-days/:x', ['dayNumber', 'date', 'callTime', 'wrapTime', 'locationAddress', 'weather', 'notes', 'status'], 'Production/Production.swift'],
  ['PATCH', '/shots/:x', ['duration', 'restoreTracks', 'restoreTracks.clipTracks', 'restoreTracks.removeTracks'], 'Timeline/LinkedAudio.swift'],
  ['PATCH', '/shots/:x', ['name', 'description', 'dialogue', 'status', 'shotType', 'cameraMovement', 'duration', 'sortOrder', 'thumbnailUrl', 'priority', 'assigneeId', 'dueDate', 'restoreTracks.clipTracks', 'restoreTracks.removeTracks'], 'Models/Shots.swift'],
  ['PATCH', '/shots/:x', ['sceneId', 'position', 'restoreTracks', 'restoreTracks.clipTracks', 'restoreTracks.removeTracks'], 'Timeline/LinkedAudio.swift'],
  ['PATCH', '/style-references/:x', ['name', 'promptFragment', 'isActive'], 'Creative/LookDev.swift'],
  ['PATCH', '/takes/:x/select', [], 'Models/Shots.swift'],
  ['PATCH', '/timeline-tracks/:x', ['name', 'position', 'muted', 'locked', 'volume'], 'Timeline/Tracks.swift'],
  ['PATCH', '/workspaces/:x/members/:x/role', ['role'], 'Creative/Settings.swift'],
  ['PATCH', '/workspaces/:x/settings', ['name', 'defaultModel', 'defaultVideoModel', 'defaultChatModel', 'defaultScriptModel', 'defaultVisionModel', 'defaultLipsyncModel', 'defaultContinuityModel', 'falUploadAccess'], 'Creative/Settings.swift'],
  ['POST', '/ai/generate', ['prompt', 'negativePrompt', 'model', 'width', 'height', 'seed', 'numImages', 'stylePreset', 'referenceImageUrls', 'workspaceId', 'projectId', 'sceneId', 'styleReferenceId', 'styleReferenceName'], 'Models/Generation.swift'],
  ['POST', '/ai/generate-lipsync', ['videoUrl', 'audioTrackId', 'audioSource', 'shotStartTime', 'shotDuration', 'audioTimelineOffset', 'audioTrimStart', 'model', 'workspaceId', 'projectId', 'shotId'], 'Models/Generation.swift'],
  ['POST', '/ai/generate-talking-portrait', ['imageUrl', 'audioTrackId', 'shotStartTime', 'shotDuration', 'audioTimelineOffset', 'audioTrimStart', 'model', 'prompt', 'workspaceId', 'projectId', 'shotId'], 'Models/Generation.swift'],
  ['POST', '/ai/generate-video', ['prompt', 'model', 'sourceImageUrl', 'width', 'height', 'duration', 'motionAmount', 'generateAudio', 'workspaceId', 'projectId', 'sceneId'], 'Models/Generation.swift'],
  ['POST', '/ai/upscale', ['imageUrl', 'scale', 'workspaceId', 'projectId', 'nodeId'], 'Models/Workflows.swift'],
  ['POST', '/animatics/:x/generate', [], 'AudioTools/Animatic.swift'],
  ['POST', '/assets/:x/restore', [], 'Agent/AgentAssetOperations.swift'],
  ['POST', '/assets/:x/restore', [], 'Workspace/AssetTrash.swift'],
  ['POST', '/assets/:x/tags', ['tags'], 'Creative/Discovery.swift'],
  ['POST', '/assets/:x/versions', ['url', 'thumbnailUrl', 'width', 'height', 'metadata', 'metadata.anything'], 'ProductionTools/AssetVersions.swift'],
  ['POST', '/assets/:x/versions/:x/archive', [], 'ProductionTools/AssetVersions.swift'],
  ['POST', '/assets/:x/versions/:x/promote', [], 'ProductionTools/AssetVersions.swift'],
  ['POST', '/auth/forgot-password', ['email'], 'Workspace/Account.swift'],
  ['POST', '/auth/login', ['password'], 'Networking/APIClient.swift'],
  ['POST', '/auth/refresh', ['refreshToken'], 'Networking/APIClient.swift'],
  ['POST', '/auth/register', ['name'], 'Workspace/Account.swift'],
  ['POST', '/auth/register', ['email', 'password', 'name', 'inviteToken'], 'Workspace/Invites.swift'],
  ['POST', '/invites/preview', ['token'], 'Workspace/Invites.swift'],
  ['POST', '/invites/accept', ['token'], 'Workspace/Invites.swift'],
  ['POST', '/auth/reset-password', ['newPassword'], 'Workspace/Account.swift'],
  ['POST', '/breakdowns/:x/apply', ['selectedCharacters', 'selectedLocations', 'selectedProps', 'selectedSceneIndices', 'storyId'], 'ScreenplayTools/ScriptBreakdown.swift'],
  ['POST', '/call-sheets/:x/publish', [], 'Production/Production.swift'],
  ['POST', '/changes/:x/apply', [], 'ProductionTools/Changes.swift'],
  ['POST', '/changes/:x/dismiss', [], 'ProductionTools/Changes.swift'],
  ['POST', '/characters/:x/states', ['label', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['POST', '/clips/:x/split', ['splitTime'], 'Models/Shots.swift'],
  ['POST', '/comfyui/connect', ['url'], 'ProductionTools/ComfyUI.swift'],
  ['POST', '/comfyui/disconnect', [], 'ProductionTools/ComfyUI.swift'],
  ['POST', '/comfyui/import/:x', ['workspaceId', 'projectId'], 'ProductionTools/ComfyUI.swift'],
  ['POST', '/comfyui/queue', ['workflow', 'workspaceId'], 'ProductionTools/ComfyUI.swift'],
  ['POST', '/comfyui/send', ['imageUrl', 'nodeId', 'workspaceId', 'workflowId', 'workflowJson'], 'ProductionTools/ComfyUI.swift'],
  ['POST', '/comfyui/workflows', ['id', 'workspaceId', 'name', 'description', 'workflow'], 'ProductionTools/ComfyUI.swift'],
  ['POST', '/comments', ['targetType', 'targetId', 'content', 'parentId', 'pinX', 'pinY', 'workspaceId'], 'ProductionTools/CommentPins.swift'],
  ['POST', '/comments', ['targetType', 'targetId', 'content', 'parentId', 'workspaceId'], 'Models/Collaboration.swift'],
  ['POST', '/comments/:x/resolve', [], 'Models/Collaboration.swift'],
  ['POST', '/export/davinci', ['projectId', 'sceneIds'], 'Timeline/Timeline.swift'],
  ['POST', '/export/edl', ['projectId', 'sceneIds'], 'Timeline/Timeline.swift'],
  ['POST', '/export/fcpxml', ['projectId', 'sceneIds'], 'Timeline/Timeline.swift'],
  ['POST', '/export/fcpxml-package', ['projectId', 'sceneIds'], 'Timeline/PackageExport.swift'],
  ['POST', '/locations/:x/scouts', ['projectId', 'visitDate', 'address', 'gpsCoordinates', 'gpsCoordinates.lat', 'gpsCoordinates.lng', 'photoAssetIds', 'parkingNotes', 'powerNotes', 'soundNotes', 'lightNotes', 'permitRequired', 'permitNotes', 'estimatedCost', 'pros', 'cons', 'overallRating', 'notes'], 'ProductionTools/Scouts.swift'],
  ['POST', '/locations/:x/states', ['label', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['POST', '/mood-boards/:x/analyze', [], 'Creative/LookDev.swift'],
  ['POST', '/mood-boards/:x/create-style-ref', [], 'Creative/LookDev.swift'],
  ['POST', '/notifications/:x/read', [], 'Creative/Discovery.swift'],
  ['POST', '/notifications/read-all', ['workspaceId'], 'Creative/Discovery.swift'],
  ['POST', '/palette/extract', ['imageUrl', 'numColors'], 'Creative/LookDev.swift'],
  ['POST', '/palette/suggest', ['mood'], 'Creative/LookDev.swift'],
  ['POST', '/presence/heartbeat', ['workspaceId', 'currentPage', 'currentPageLabel', 'userName'], 'Models/Collaboration.swift'],
  ['POST', '/projects/:x/animatic', ['name', 'sceneIds', 'radioPlayId'], 'AudioTools/Animatic.swift'],
  ['POST', '/projects/:x/audio/:x/trim', ['startTime', 'endTime'], 'Timeline/Timeline.swift'],
  ['POST', '/projects/:x/batch-export', ['presetId', 'sceneIds'], 'ProductionTools/ExportPresets.swift'],
  ['POST', '/projects/:x/chain-of-title/scan', [], 'ProductionTools/ChainOfTitle.swift'],
  ['POST', '/projects/:x/changes/propagate', ['sourceType', 'sourceId', 'description'], 'ProductionTools/Changes.swift'],
  ['POST', '/projects/:x/characters', ['name', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['POST', '/projects/:x/chat', ['content', 'isAlert'], 'Creative/Discovery.swift'],
  ['POST', '/projects/:x/continuity/check', [], 'ScreenplayTools/Continuity.swift'],
  ['POST', '/projects/:x/copilot/chat', ['message', 'context', 'history', 'clientTools', 'toolResults', 'context.projectId', 'context.projectName', 'context.activeSceneId', 'context.activeSceneName', 'context.selectedNodeIds', 'context.viewMode', 'context.shotCount', 'context.sceneCount', 'context.selectedAudioClip.id', 'context.selectedAudioClip.name', 'context.selectedAudioClip.duration', 'context.selectedAudioClip.timelineOffset', 'context.selectedAudioClip.linkedShotId', 'context.episode.title', 'context.episode.storyId', 'history.role', 'history.content', 'clientTools.name', 'clientTools.description', 'clientTools.parameters.anything', 'toolResults.id', 'toolResults.tool', 'toolResults.args.anything', 'toolResults.result.anything'], 'Creative/Copilot.swift'],
  ['POST', '/projects/:x/crew', ['name', 'department', 'role', 'email', 'phone', 'customRoleTitle', 'dailyRate', 'notes'], 'Production/Production.swift'],
  ['POST', '/projects/:x/locations', ['name', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['POST', '/projects/:x/members', ['email', 'role'], 'Creative/Settings.swift'],
  ['POST', '/projects/:x/mood-boards', ['name', 'imageAssetIds'], 'Creative/LookDev.swift'],
  ['POST', '/projects/:x/mood-boards/generate-from-script', ['content', 'boardName'], 'Creative/LookDev.swift'],
  ['POST', '/projects/:x/palette', ['name', 'colors', 'type', 'sceneId'], 'Creative/LookDev.swift'],
  ['POST', '/projects/:x/props', ['name', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['POST', '/projects/:x/radio-play', ['name', 'sceneIds', 'voiceAssignments'], 'AudioTools/RadioPlay.swift'],
  ['POST', '/projects/:x/render', ['width', 'height', 'fps', 'fpsNum', 'fpsDen', 'codec', 'videoBitrate', 'includeAudio', 'videoAudioMuted', 'audioCodec', 'audioBitrate', 'sceneIds', 'audioTracks', 'audioTracks.id', 'audioTracks.timelineOffset', 'audioTracks.volume', 'audioTracks.muted'], 'Timeline/Render.swift'],
  ['POST', '/projects/:x/screenplay/analyze', ['content'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/analyze-arcs', ['content'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/analyze-clock', ['content', 'storyId', 'scriptId'], 'ScreenplayTools/StoryClock.swift'],
  ['POST', '/projects/:x/screenplay/analyze-dialogue-voice', ['content'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/analyze-relationships', ['content'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/analyze-space-lens', ['content'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/analyze-themes', ['content'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/compare-genre', ['content', 'genre'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/rewrite', ['text', 'instruction'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/rewrite-chat', ['scriptContent', 'userMessage', 'conversationHistory', 'conversationHistory.role', 'conversationHistory.content'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/screenplay/sync-scenes', ['sceneHeadings', 'storyId', 'dryRun', 'sceneHeadings.index', 'sceneHeadings.text', 'sceneHeadings.intExt', 'sceneHeadings.location', 'sceneHeadings.timeOfDay'], 'Screenplay/ScreenplayCollaboration.swift'],
  ['POST', '/projects/:x/screenplay/what-if', ['content', 'scenario'], 'ScreenplayTools/ScreenplayAnalysis.swift'],
  ['POST', '/projects/:x/script-chat/message', ['message', 'imageIds'], 'ScreenplayTools/ScriptChat.swift'],
  ['POST', '/projects/:x/scripts', ['name'], 'Screenplay/Screenplay.swift'],
  ['POST', '/projects/:x/scripts', ['name', 'content', 'format'], 'ScreenplayTools/ScriptBreakdown.swift'],
  ['POST', '/projects/:x/shoot-days', ['dayNumber', 'date', 'callTime', 'wrapTime', 'locationAddress', 'weather', 'notes', 'status'], 'Production/Production.swift'],
  ['POST', '/projects/:x/snapshots', ['name', 'description'], 'Creative/Versions.swift'],
  ['POST', '/projects/:x/snapshots/:x/restore', [], 'Creative/Versions.swift'],
  ['POST', '/projects/:x/stories', ['name'], 'Models/Shots.swift'],
  ['POST', '/projects/:x/storyboard/pdf', ['title', 'includeDialogue', 'includeShotDetails', 'columns', 'sceneIds'], 'Creative/Discovery.swift'],
  ['POST', '/projects/:x/suggestions/analyze', ['sceneIds'], 'ProductionTools/Suggestions.swift'],
  ['POST', '/projects/:x/suggestions/apply', ['suggestion', 'suggestion.id', 'suggestion.type', 'suggestion.severity', 'suggestion.title', 'suggestion.description', 'suggestion.sceneId', 'suggestion.afterShotId', 'suggestion.suggestedShotType', 'suggestion.suggestedCameraMovement', 'suggestion.suggestedDescription'], 'ProductionTools/Suggestions.swift'],
  ['POST', '/projects/:x/time/heartbeat', ['seconds'], 'ProductionTools/TimeTracking.swift'],
  ['POST', '/projects/:x/timeline-tracks', ['name'], 'Timeline/Tracks.swift'],
  ['POST', '/projects/:x/voiceover/generate', ['text', 'voiceId', 'workspaceId', 'sceneId', 'stability', 'similarityBoost', 'model'], 'AudioTools/Voiceover.swift'],
  ['POST', '/prompt-history', ['workspaceId', 'projectId', 'prompt', 'negativePrompt', 'model', 'provider', 'dimensions', 'resultUrl', 'resultThumbnail', 'tags', 'dimensions.width', 'dimensions.height'], 'ProductionTools/PromptHistory.swift'],
  ['POST', '/prompt-history/:x/favorite', [], 'ProductionTools/PromptHistory.swift'],
  ['POST', '/prompt-history/:x/rate', ['rating'], 'ProductionTools/PromptHistory.swift'],
  ['POST', '/prompt-history/:x/reuse', [], 'ProductionTools/PromptHistory.swift'],
  ['POST', '/props/:x/states', ['label', 'description', 'referenceAssetIds'], 'Models/Library.swift'],
  ['POST', '/radio-plays/:x/cancel', [], 'AudioTools/RadioPlay.swift'],
  ['POST', '/radio-plays/:x/generate', ['model'], 'AudioTools/RadioPlay.swift'],
  ['POST', '/scenes/:x/characters', ['characterId', 'entityStateId', 'costume', 'makeup', 'notes', 'sortOrder'], 'ScreenplayTools/Continuity.swift'],
  ['POST', '/scenes/:x/locations', ['locationId', 'entityStateId', 'setDressing', 'notes'], 'ScreenplayTools/Continuity.swift'],
  ['POST', '/scenes/:x/props', ['propId', 'entityStateId', 'quantity', 'notes'], 'ScreenplayTools/Continuity.swift'],
  ['POST', '/scenes/:x/restore', [], 'Projects/ProjectTrash.swift'],
  ['POST', '/scenes/:x/shots', ['name', 'description', 'dialogue', 'sortOrder'], 'Pipeline/ScriptAnimaticRun.swift'],
  ['POST', '/scenes/:x/shots', ['name', 'description', 'dialogue', 'thumbnailUrl', 'shotType', 'sortOrder'], 'Models/Shots.swift'],
  ['POST', '/scenes/:x/versions', ['name', 'nodes', 'nodes.id', 'nodes.type', 'nodes.x', 'nodes.y', 'nodes.width', 'nodes.height', 'nodes.rotation', 'nodes.zIndex', 'nodes.locked', 'nodes.groupId', 'nodes.data', 'nodes.data.anything'], 'Creative/Versions.swift'],
  ['POST', '/scout-reports/:x/approve', [], 'ProductionTools/Scouts.swift'],
  ['POST', '/scout-reports/:x/reject', [], 'ProductionTools/Scouts.swift'],
  ['POST', '/scripts/:x/branches', ['name'], 'ScreenplayTools/ScriptBranches.swift'],
  ['POST', '/scripts/:x/branches/:x/merge', [], 'ScreenplayTools/ScriptBranches.swift'],
  ['POST', '/scripts/:x/breakdown', [], 'ScreenplayTools/ScriptBreakdown.swift'],
  ['POST', '/scripts/:x/comments', ['id', 'text', 'quotedText', 'author', 'parentId'], 'Screenplay/ScreenplayCollaboration.swift'],
  ['POST', '/scripts/:x/revisions', ['label'], 'ScreenplayTools/ScriptBranches.swift'],
  ['POST', '/scripts/:x/stash', ['id', 'text', 'type', 'sceneContext'], 'ScreenplayTools/ScriptBranches.swift'],
  ['POST', '/scripts/:x/versions', ['label'], 'Creative/Versions.swift'],
  ['POST', '/scripts/:x/versions/:x/restore', [], 'Creative/Versions.swift'],
  ['POST', '/share', ['projectId', 'expiresInDays', 'password'], 'Production/ShareAndAnalytics.swift'],
  ['POST', '/shoot-days/:x/auto-schedule', [], 'Production/Production.swift'],
  ['POST', '/shoot-days/:x/call-sheet', [], 'Production/Production.swift'],
  ['POST', '/shoot-days/:x/scenes', ['sceneIds'], 'Production/Production.swift'],
  ['POST', '/shots/:x/clips', ['name', 'duration'], 'Models/Shots.swift'],
  ['POST', '/shots/:x/references', ['type', 'title', 'url', 'description'], 'Creative/LookDev.swift'],
  ['POST', '/shots/:x/references/reorder', ['pinIds'], 'Creative/LookDev.swift'],
  ['POST', '/shots/:x/restore', [], 'Timeline/Tracks.swift'],
  ['POST', '/shots/:x/takes', ['url', 'thumbnailUrl', 'filename', 'mimeType', 'width', 'height', 'clipId'], 'Models/Shots.swift'],
  ['POST', '/stories/:x/restore', [], 'Projects/ProjectTrash.swift'],
  ['POST', '/stories/:x/scenes', ['name'], 'Models/Shots.swift'],
  ['POST', '/templates/:x/apply', ['workspaceId', 'projectName'], 'ProductionTools/Templates.swift'],
  ['POST', '/workflows/execute', ['type', 'sourcePrompt', 'sourceImageUrl', 'sourceNodeId', 'model', 'workspaceId', 'projectId'], 'Models/Workflows.swift'],
  ['POST', '/workspaces/:x/custom-models', ['name', 'modelId', 'baseUrl', 'apiKey', 'type'], 'Creative/Settings.swift'],
  ['POST', '/workspaces/:x/export-presets', ['name', 'format', 'resolution', 'watermark', 'settings', 'resolution.width', 'resolution.height', 'resolution.label', 'watermark.enabled', 'watermark.text', 'watermark.imageUrl', 'watermark.position', 'watermark.opacity', 'watermark.scale', 'settings.includeDialogue', 'settings.includeShotDetails', 'settings.columns', 'settings.fileNameTemplate', 'settings.quality'], 'ProductionTools/ExportPresets.swift'],
  ['POST', '/workspaces/:x/members', ['email', 'role'], 'Creative/Settings.swift'],
  ['POST', '/workspaces/:x/invites', ['role', 'email', 'expiresInHours'], 'Workspace/Invites.swift'],
  ['POST', '/workspaces/:x/projects', ['name', 'description'], 'Models/Entities.swift'],
  ['POST', '/world3d/generate', ['imageUrls', 'workspaceId', 'projectId'], 'Production/World3D.swift'],
  ['PUT', '/auth/password', ['newPassword'], 'Workspace/Account.swift'],
  ['PUT', '/auth/profile', ['name'], 'Workspace/Account.swift'],
  ['PUT', '/projects/:x/snapshots/config', ['intervalMinutes'], 'Creative/Versions.swift'],
  ['PUT', '/shots/:x/references/:x', ['title', 'description', 'tags', 'color', 'url'], 'Creative/LookDev.swift'],
  ['PUT', '/stories/:x/scene-order', ['sceneIds', 'restoreTracks', 'restoreTracks.clipTracks', 'restoreTracks.removeTracks'], 'Timeline/LinkedAudio.swift'],
  ['PUT', '/workspaces/:x/api-keys', ['provider', 'apiKey'], 'Creative/Settings.swift'],
  ['PUT', '/workspaces/:x/audio-consent', ['allowed'], 'Creative/AudioCloudConsent.swift'],
  ['PUT', '/workspaces/:x/export-presets/:x', ['name', 'format', 'resolution', 'watermark', 'settings', 'resolution.width', 'resolution.height', 'resolution.label', 'watermark.enabled', 'watermark.text', 'watermark.imageUrl', 'watermark.position', 'watermark.opacity', 'watermark.scale', 'settings.includeDialogue', 'settings.includeShotDetails', 'settings.columns', 'settings.fileNameTemplate', 'settings.quality'], 'ProductionTools/ExportPresets.swift'],
  ['PUT', '/workspaces/:x/models/enabled', ['modelIds'], 'Creative/Settings.swift'],
];

function bodyOf(keys: string[]): Record<string, unknown> {
  const body: Record<string, any> = {};
  for (const name of keys) {
    const parts = name.split('.');
    let at = body;
    parts.forEach((part, index) => {
      if (index === parts.length - 1) { at[part] ??= 'v'; return; }
      if (typeof at[part] !== 'object' || at[part] === null) at[part] = {};
      at = at[part];
    });
  }
  return body;
}

/** As objects, and with every nested object also as a list of one such object. */
function variants(body: Record<string, unknown>): Record<string, unknown>[] {
  const listed = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, v && typeof v === 'object' ? [v] : v]));
  return [body, listed];
}

test('the app is not refused: every body the macOS app sends passes the check', async () => {
  const base = await start();
  assert.ok(APP_BODIES.length >= 150, `only ${APP_BODIES.length} app bodies are listed`);
  for (const [method, routePath, keys, where] of APP_BODIES) {
    const declaration = declarationFor(method, routePath.replace(/:\w+/g, 'x1'));
    assert.ok(declaration, `${method} ${routePath} (${where}): the app calls a route that has no declaration`);
    if (isForm(declaration.spec)) {
      const fields = declaration.spec.form;
      assert.deepEqual(keys.filter((k) => !fields.includes(k)), [], `${method} ${routePath} (${where}): the app sends a form field the server refuses`);
      continue;
    }
    const refused = Array.isArray(declaration.spec)
      ? keys.filter((k) => !(declaration.spec as readonly string[]).includes(k.split('.')[0]))
      : variants(bodyOf(keys)).map((body) => unknownFieldsBySchema(declaration.spec as z.ZodTypeAny, body)).reduce((a, b) => a.length <= b.length ? a : b);
    assert.deepEqual(refused, [], `${method} ${routePath} (${where}): the app sends a field the server refuses`);
    const top = bodyOf(keys.filter((k) => !k.includes('.')));
    assert.equal((await send(base, method, routePath, top)).status, 299, `${method} ${routePath} (${where})`);
  }
});

test('the schema walk: nested objects, lists, unions, and what is deliberately open', () => {
  const schema = z.object({
    name: z.string(),
    inner: z.object({ a: z.number().optional() }).optional(),
    list: z.array(z.object({ id: z.string(), data: z.record(z.any()).optional() })).default([]),
    either: z.union([z.object({ kind: z.literal('a'), x: z.number() }), z.object({ kind: z.literal('b'), y: z.number() })]).nullable().optional(),
    free: z.object({ known: z.string().optional() }).passthrough().optional(),
    anything: z.any().optional(),
  });
  assert.deepEqual(unknownFieldsBySchema(schema, { name: 'n', nmae: 'x' }), ['nmae']);
  assert.deepEqual(unknownFieldsBySchema(schema, { inner: { a: 1, b: 2 } }), ['inner.b']);
  assert.deepEqual(unknownFieldsBySchema(schema, { list: [{ id: '1' }, { id: '2', colour: 'red', data: { whatever: { deep: 1 } } }] }), ['list.1.colour']);
  assert.deepEqual(unknownFieldsBySchema(schema, { either: { kind: 'b', y: 1 } }), []);
  assert.deepEqual(unknownFieldsBySchema(schema, { either: { kind: 'b', y: 1, z: 2 } }), ['either.z']);
  assert.deepEqual(unknownFieldsBySchema(schema, { free: { known: 'k', other: 1 }, anything: { a: { b: 1 } } }), []);
  assert.deepEqual(unknownFieldsBySchema(schema.partial(), { nmae: 1 }), ['nmae']);
  assert.deepEqual(unknownFieldsBySchema(schema.refine(() => true), { nmae: 1 }), ['nmae']);
  // What is no object has no fields: the route's own validation says what is wrong with it.
  assert.deepEqual(unknownFieldsBySchema(schema, 'text'), []);
  assert.deepEqual(unknownFieldsBySchema(schema, [{ nmae: 1 }]), []);
  assert.deepEqual(unknownFieldsBySchema(schema, { inner: 'text', list: 'text' }), []);
  assert.deepEqual(openPathsOf(schema), ['list.*.data', 'free', 'anything']);
  assert.deepEqual(knownFieldsOf(schema.partial()), ['name', 'inner', 'list', 'either', 'free', 'anything']);
});

/** Every key a schema names below the top level (`context.sceneId`, `nodes.*.type`). */
function nestedPathsOf(schema: any, prefix = '', depth = 0): string[] {
  const def = schema?._def;
  if (!def || depth > 8) return [];
  switch (def.typeName) {
    case 'ZodObject': return Object.keys(schema.shape).flatMap((k) => [...(prefix ? [prefix + k] : []), ...nestedPathsOf(schema.shape[k], `${prefix}${k}.`, depth + 1)]);
    case 'ZodArray': return nestedPathsOf(def.type, `${prefix}*.`, depth + 1);
    case 'ZodRecord': return nestedPathsOf(def.valueType, `${prefix}*.`, depth + 1);
    case 'ZodUnion': case 'ZodDiscriminatedUnion':
      return [...new Set((Array.isArray(def.options) ? def.options : [...def.options.values()]).flatMap((o: any) => nestedPathsOf(o, prefix, depth + 1)))] as string[];
    case 'ZodIntersection': return [...nestedPathsOf(def.left, prefix, depth + 1), ...nestedPathsOf(def.right, prefix, depth + 1)];
    default: {
      const inner = def.innerType ?? def.schema ?? def.in ?? (def.typeName === 'ZodBranded' ? def.type : undefined) ?? (def.typeName === 'ZodLazy' ? def.getter() : undefined);
      return inner ? nestedPathsOf(inner, prefix, depth + 1) : [];
    }
  }
}

test('the deliberately open fields are exactly the ones the README lists', () => {
  const open = bodyDeclarations()
    .filter((d) => !isForm(d.spec) && !Array.isArray(d.spec))
    .map((d) => [key(d), openPathsOf(d.spec as z.ZodTypeAny)] as const)
    .filter(([, paths]) => paths.length)
    .map(([route, paths]) => `${route}: ${paths.join(', ')}`)
    .sort();
  // A new open field is a place where a misspelt key is kept silently: add it here AND to the
  // README's table ("the fields that are open on purpose"), or close it.
  assert.deepEqual(open, [
    'PATCH /breakdowns/:breakdownId: breakdown',
    'PATCH /projects/:projectId/canvas: upsert.*.data',
    'PATCH /projects/:projectId/screenplay/clock-assignments: storyClockData',
    'PATCH /radio-plays/:id: voiceAssignments (any key)',
    'PATCH /scripts/:scriptId: screenplayJson',
    'PATCH /scripts/:scriptId/branches/:branchId: screenplayJson',
    'PATCH /shots/:shotId: restoreTracks.clipTracks (any key)',
    'POST /assets/:assetId/versions: metadata',
    'POST /comfyui/queue: workflow',
    'POST /comfyui/send: workflowJson',
    'POST /comfyui/workflows: workflow',
    'POST /projects/:projectId/copilot/chat: clientTools.*.parameters, toolResults.*.args, toolResults.*.result',
    'POST /projects/:projectId/radio-play: voiceAssignments (any key)',
    'POST /scenes/:sceneId/versions: nodes.*.data',
    'PUT /projects/:projectId/canvas: nodes.*.data',
    'PUT /stories/:storyId/scene-order: restoreTracks.clipTracks (any key)',
  ].sort());
  const readme = fs.readFileSync(path.join(SERVER, '../README.md'), 'utf8');
  for (const field of ['nodes.*.data', 'upsert.*.data', 'metadata', 'screenplayJson', 'breakdown', 'storyClockData', 'workflow', 'workflowJson',
    'clientTools.*.parameters', 'toolResults.*.args', 'toolResults.*.result', 'voiceAssignments', 'restoreTracks.clipTracks']) {
    assert.ok(readme.includes('`' + field + '`'), `the README does not list the open field ${field}`);
  }
});

test('the table of declarations (written out when asked for)', () => {
  const rows = bodyDeclarations().map((d) => ({
    route: key(d),
    kind: isForm(d.spec) ? 'form' : Array.isArray(d.spec) ? (d.spec.length ? 'list' : 'no body') : 'schema',
    fields: knownFieldsOf(d.spec),
    open: isForm(d.spec) || Array.isArray(d.spec) ? [] : openPathsOf(d.spec as z.ZodTypeAny),
    nested: isForm(d.spec) || Array.isArray(d.spec) ? [] : nestedPathsOf(d.spec),
    public: d.public,
    why: d.why ?? '',
  })).sort((a, b) => a.route.localeCompare(b.route));
  // A schema that is no object at the top would let every key through: there is none.
  assert.deepEqual(rows.filter((r) => r.kind === 'schema' && !r.fields.length && !r.open.includes('(the whole body)')).map((r) => r.route), []);
  if (process.env.FLIMMER_DUMP_BODIES) fs.writeFileSync(process.env.FLIMMER_DUMP_BODIES, JSON.stringify(rows, null, 1));
});
