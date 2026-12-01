/**
 * NO ROLE IS 404: somebody signed in who has no role where a request points gets
 * exactly what an id that does not exist gets, byte for byte, on every route of the policy.
 *
 *  - THE SWEEP. Alice owns workspace A with a row of every kind the access layer resolves
 *    (services/access.ts `projectQueries`, `workspaceQueries`, a comment, a ComfyUI workflow and a
 *    Photoshop link in memory). Bob owns workspace B and has nothing in A; Carol is an editor of A
 *    outside the project; Dave is an admin of A outside the project. For EVERY entry of the policy
 *    that has targets, and every target in it, the request is sent with (a) ids that do not exist
 *    and (b) Alice's real ids: as Bob, as Carol (when the target is the project's or a row of it)
 *    and as Dave (when it is the project's). Status and every header but `Date` are the same, and
 *    so are the bytes of the body; the handler behind the policy (a spy on the first layer after
 *    it) is never reached. Each target says what it reads (`Target.about`): one without it fails
 *    here, so a new route is swept as soon as it has a policy entry. The multipart routes are sent
 *    as multipart, and the uploaded file is gone afterwards (`afterUpload`).
 *  - The roles that are not enough keep their 403: a project viewer who writes (`read_only`, with
 *    `role`), an editor on the owner's route (`owner_required`), a workspace viewer on the
 *    settings (`admin_required`), a member of two projects who crosses them (`forbidden`).
 *  - The routes that decide themselves: the project trash (delete-preview, DELETE, restore) for
 *    Carol is a project that does not exist, for the project's editor 403; DELETE …/share-links
 *    for Carol is the 404, for the project's editor 403; psd-link for Bob is "Not linked" byte for
 *    byte; a package export's status and file for a member taken out are the 404 of no job.
 *
 * PGlite under `test:bare` (or a SEPARATE `TEST_DATABASE_URL`, never `videoproducer`). Accounts
 * of its own; the network is forbidden; no provider is called (the spy stands in for every route).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { forbidNetwork } from './helpers/no-network.js';
import { listDir, tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const WORK = tempDir('no-leak');
const UPLOADED = path.join(WORK, 'multipart');
const PSD_DIR = path.join(WORK, 'psd-link');
const STAGING = path.join(WORK, 'staging');
for (const dir of [UPLOADED, PSD_DIR, STAGING]) fs.mkdirSync(dir, { recursive: true });
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  PSD_LINK_DIR: PSD_DIR,
  PACKAGE_STAGING_DIR: STAGING,
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
// COMFYUI_WS_URL stays unset: with it the bridge connects by itself when it is loaded (and its
// reconnects keep the process alive).
delete process.env.COMFYUI_WS_URL;
process.chdir(WORK);
const network = forbidNetwork();
after(() => network.restore());

const { default: express } = await import('express');
const { default: multer } = await import('multer');
const { randomUUID } = await import('node:crypto');
const { and, eq } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policy, policyMiddleware, afterUpload } = await import('../src/policy.js');
const { default: projectRoutes } = await import('../src/routes/projects.js');
const { default: shareRoutes } = await import('../src/routes/share.js');
const { default: psdLinkRoutes } = await import('../src/routes/psd-link.js');
const { default: packageRoutes } = await import('../src/routes/project-package.js');
const { createPackageJob, finish: finishPackageJob } = await import('../src/services/project-package/jobs.js');
const { registerNodeWorkspace, unregisterNode } = await import('../src/services/psd-watcher.js');
const { comfyuiBridge } = await import('../src/services/comfyui/bridge.js');
type Target = import('../src/services/access.js').Target;

// MARK: - Fixture

const run = randomUUID().slice(0, 8);
const who = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'vera'] as const;
type Who = typeof who[number];
const user = Object.fromEntries(who.map((w) => [w, randomUUID()])) as Record<Who, string>;
const token = (w: Who) => generateAccessToken({ userId: user[w], email: `${w}-${run}@no-leak.test` });
const A = randomUUID();
const B = randomUUID();
const P = randomUUID();
const P2 = randomUUID();

/** Alice's real id of every kind a target can name. */
const real: Record<string, string> = { workspace: A, project: P };
const id = (kind: string) => (real[kind] = real[kind] ?? randomUUID());
for (const kind of ['story', 'scene', 'shot', 'clip', 'take', 'character', 'location', 'prop', 'entityState', 'script', 'crew',
  'shootDay', 'callSheet', 'callSheetEntry', 'audioTrack', 'timelineTrack', 'sceneCharacter', 'sceneLocation', 'sceneProp',
  'scriptVersion', 'scriptBranch', 'scriptStash', 'scriptComment', 'breakdown', 'voiceover', 'palette', 'moodBoard',
  'styleReference', 'continuityIssue', 'changeEvent', 'scoutReport', 'radioPlay', 'animatic', 'copilotMessage',
  'asset', 'generation', 'world3d', 'promptHistory', 'assetVersion', 'comment', 'comfyWorkflow']) id(kind);
real.anyStory = real.story;
real.anyScene = real.scene;
real.psdLink = `psd${run}`;
const SCENE2 = randomUUID(); // a scene of P2, Alice's other project
const STORY2 = randomUUID();

before(async () => {
  if (skip) return;
  await db.insert(S.users).values(who.map((w) => ({ id: user[w], email: `${w}-${run}@no-leak.test`, passwordHash: 'x', name: w })));
  await db.insert(S.workspaces).values([
    { id: A, name: 'A', slug: `a-${run}`, ownerId: user.alice },
    { id: B, name: 'B', slug: `b-${run}`, ownerId: user.bob },
  ]);
  await db.insert(S.workspaceMembers).values([
    { workspaceId: A, userId: user.alice, role: 'owner' },
    { workspaceId: A, userId: user.carol, role: 'editor' },
    { workspaceId: A, userId: user.dave, role: 'admin' },
    { workspaceId: A, userId: user.erin, role: 'editor' },
    { workspaceId: A, userId: user.frank, role: 'editor' },
    { workspaceId: A, userId: user.vera, role: 'viewer' },
    { workspaceId: B, userId: user.bob, role: 'owner' },
  ]);
  await db.insert(S.projects).values([
    { id: P, workspaceId: A, name: 'Filmen', createdById: user.alice },
    { id: P2, workspaceId: A, name: 'Den andra', createdById: user.alice },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: P, userId: user.alice, role: 'owner' },
    { projectId: P, userId: user.erin, role: 'editor' },
    { projectId: P, userId: user.frank, role: 'editor' },
    { projectId: P, userId: user.vera, role: 'viewer' },
    { projectId: P2, userId: user.alice, role: 'owner' },
  ]);
  const r = real;
  await db.insert(S.stories).values([{ id: r.story, projectId: P, name: 'Story' }, { id: STORY2, projectId: P2, name: 'Story 2' }]);
  await db.insert(S.scenes).values([{ id: r.scene, storyId: r.story, name: 'Scene' }, { id: SCENE2, storyId: STORY2, name: 'Scene 2' }]);
  await db.insert(S.shots).values({ id: r.shot, sceneId: r.scene, name: '1A' });
  await db.insert(S.clips).values({ id: r.clip, shotId: r.shot });
  await db.insert(S.assets).values({ id: r.asset, workspaceId: A, projectId: P, type: 'image', url: `/uploads/user/${run}.png`,
    filename: `${run}.png`, mimeType: 'image/png', fileSize: 1, createdById: user.alice });
  await db.insert(S.takes).values({ id: r.take, shotId: r.shot, assetId: r.asset, version: 1 });
  await db.insert(S.characters).values({ id: r.character, projectId: P, name: 'Anna' });
  await db.insert(S.locations).values({ id: r.location, projectId: P, name: 'Pier' });
  await db.insert(S.props).values({ id: r.prop, projectId: P, name: 'Hat' });
  await db.insert(S.entityStates).values({ id: r.entityState, entityType: 'character', entityId: r.character, label: 'Wet' });
  await db.insert(S.scripts).values({ id: r.script, projectId: P, name: 'Script' });
  await db.insert(S.crewMembers).values({ id: r.crew, projectId: P, name: 'Kim', department: 'camera', role: 'dp' });
  await db.insert(S.shootDays).values({ id: r.shootDay, projectId: P, dayNumber: 1 });
  await db.insert(S.callSheets).values({ id: r.callSheet, shootDayId: r.shootDay, projectId: P });
  await db.insert(S.callSheetEntries).values({ id: r.callSheetEntry, callSheetId: r.callSheet });
  await db.insert(S.audioTracks).values({ id: r.audioTrack, projectId: P, filename: `${run}.wav`, originalName: 'a.wav', url: `/uploads/audio/${run}.wav` });
  await db.insert(S.timelineTracks).values({ id: r.timelineTrack, projectId: P, name: 'Ljud 1' });
  await db.insert(S.sceneCharacters).values({ id: r.sceneCharacter, sceneId: r.scene, characterId: r.character });
  await db.insert(S.sceneLocations).values({ id: r.sceneLocation, sceneId: r.scene, locationId: r.location });
  await db.insert(S.sceneProps).values({ id: r.sceneProp, sceneId: r.scene, propId: r.prop });
  await db.insert(S.scriptVersions).values({ id: r.scriptVersion, scriptId: r.script, content: 'v1' });
  await db.insert(S.scriptBranches).values({ id: r.scriptBranch, scriptId: r.script, name: 'b', content: 'b' });
  await db.insert(S.scriptStash).values({ id: r.scriptStash, scriptId: r.script, text: 'kept' });
  await db.insert(S.scriptComments).values({ id: r.scriptComment, scriptId: r.script });
  await db.insert(S.scriptBreakdowns).values({ id: r.breakdown, scriptId: r.script, projectId: P });
  await db.insert(S.voiceovers).values({ id: r.voiceover, projectId: P, url: `/uploads/audio/${run}-vo.mp3`, text: 'Hej', voiceId: 'v', voiceName: 'V' });
  await db.insert(S.palettes).values({ id: r.palette, projectId: P, name: 'Palett', colors: [] });
  await db.insert(S.moodBoards).values({ id: r.moodBoard, projectId: P, name: 'Mood', createdById: user.alice });
  await db.insert(S.styleReferences).values({ id: r.styleReference, projectId: P, name: 'Stil', promptFragment: 'x', createdById: user.alice });
  await db.insert(S.continuityIssues).values({ id: r.continuityIssue, projectId: P, type: 'prop', description: 'Hatten' });
  await db.insert(S.changeEvents).values({ id: r.changeEvent, projectId: P, sourceType: 'scene', sourceId: r.scene, changeType: 'updated', changeSummary: 'x' });
  await db.insert(S.scoutReports).values({ id: r.scoutReport, locationId: r.location, projectId: P });
  await db.insert(S.radioPlays).values({ id: r.radioPlay, projectId: P, name: 'Radio' });
  await db.insert(S.animatics).values({ id: r.animatic, projectId: P, name: 'Animatic' });
  await db.insert(S.copilotMessages).values({ id: r.copilotMessage, projectId: P, userId: user.alice, role: 'user', content: 'Hej' });
  await db.insert(S.generationLog).values({ id: r.generation, workspaceId: A, projectId: P, userId: user.alice, provider: 'test', model: 'test/not-a-model', prompt: 'x' });
  await db.insert(S.world3dModels).values({ id: r.world3d, workspaceId: A, filename: `${run}.ply`, originalName: 'w.ply', url: `/uploads/world3d/${run}.ply`, format: 'ply', fileSize: 1 });
  await db.insert(S.promptHistory).values({ id: r.promptHistory, workspaceId: A, projectId: P, userId: user.alice, prompt: 'x', model: 'test/not-a-model', provider: 'test' });
  await db.insert(S.assetVersions).values({ id: r.assetVersion, assetId: r.asset, version: 1, url: `/uploads/user/${run}.png`, width: 1, height: 1 });
  await db.insert(S.comments).values({ id: r.comment, targetType: 'shot', targetId: r.shot, userId: user.alice, content: 'Bra' });
  comfyuiBridge.saveWorkflow({ id: r.comfyWorkflow, workspaceId: A, name: 'w', description: '', workflow: {}, createdAt: '', updatedAt: '' });
  fs.writeFileSync(path.join(PSD_DIR, `${real.psdLink}.png`), 'x');
  registerNodeWorkspace(real.psdLink, A);
});

after(() => { unregisterNode(real.psdLink); });

// MARK: - The servers

/** Requests that got past the policy (the spy stands where the routers are). */
const reached: string[] = [];
let sweepBase = '';
let routeBase = '';
const servers: http.Server[] = [];

before(async () => {
  if (skip) return;
  const spy = (req: any, res: any) => { reached.push(`${req.method} ${req.originalUrl}`); res.json({ reached: true }); };
  const sweep = express();
  sweep.use(express.json());
  sweep.use('/api', requireAuth, policyMiddleware());
  const upload = multer({ dest: UPLOADED });
  const multipart = policy.filter((e) => e[4]?.multipart).map((e) => `/api${e[1]}`);
  sweep.post(multipart, upload.any(), afterUpload, spy);
  sweep.use('/api', spy);

  // The real routes that decide on their own, behind the same auth and policy as index.ts.
  const routes = express();
  routes.use(express.json());
  routes.use('/api', shareRoutes); // mounted before the policy; runs it inline
  routes.use('/api', requireAuth, policyMiddleware());
  routes.use('/api', projectRoutes, psdLinkRoutes, packageRoutes);

  for (const [app, set] of [[sweep, (b: string) => { sweepBase = b; }], [routes, (b: string) => { routeBase = b; }]] as const) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    servers.push(server);
    set(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
});

after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

interface Answer { status: number; headers: Record<string, string>; body: string }

async function send(base: string, w: Who, method: string, p: string, body?: unknown, form?: Record<string, string>): Promise<Answer> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token(w)}` };
  let payload: BodyInit | undefined;
  if (form) {
    const data = new FormData();
    for (const [k, v] of Object.entries(form)) data.append(k, v);
    data.append('file', new Blob([Buffer.from('RIFF0000WAVEfmt ')], { type: 'audio/wav' }), 'a.wav');
    payload = data;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + '/api' + p, { method, headers, body: payload });
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (k !== 'date') out[k] = v; });
  return { status: res.status, headers: out, body: await res.text() };
}

// MARK: - Filling in a target

type Level = 'project' | 'row' | 'workspace';
const levelOf = (t: Target): Level => (t.scope === 'project' ? 'project' : t.rows ? 'row' : 'workspace');

/** Sets `name` (a dotted path, `[]` for an array) in `obj` to `value`. */
function setPath(obj: Record<string, any>, name: string, value: string) {
  const parts = name.split('.');
  let at: any = obj;
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    const isArray = part.endsWith('[]');
    const key = isArray ? part.slice(0, -2) : part;
    if (last) { at[key] = isArray ? [value] : value; return; }
    if (isArray) { at[key] = at[key] ?? [{}]; at = at[key][0]; } else { at[key] = at[key] ?? {}; at = at[key]; }
  });
}

interface Built { path: string; body?: Record<string, any>; form?: Record<string, string> }

/**
 * The request for `entry` with `focus` filled in, and every required target too. `realFor(t)`
 * says whether a target gets Alice's real id or one that does not exist (`absent`, the same
 * for both requests, so that only the real ids differ).
 */
function build(entry: typeof policy[number], focus: Target, realFor: (t: Target) => boolean, absent: Map<Target, string>): Built {
  const [, route, targets, , opts] = entry;
  const params: Record<string, string> = {};
  const bodyObj: Record<string, any> = {};
  const queryObj: Record<string, string> = {};
  for (const t of targets) {
    if (t !== focus && t.optional) continue;
    const about = t.about;
    assert.ok(about, `${entry[0]} ${route}: a target says nothing of what it reads (Target.about)`);
    if (!absent.has(t)) absent.set(t, about.kind === 'psdLink' ? `psd${randomUUID().slice(0, 8)}` : randomUUID());
    const value = realFor(t) ? real[about.kind] : absent.get(t)!;
    assert.ok(value, `${route}: the fixture has no ${about.kind}`);
    for (const [k, v] of Object.entries(about.when ?? {})) {
      if (about.from === 'query') queryObj[k] = v; else bodyObj[k] = v;
    }
    if (about.from === 'param') params[about.name] = value;
    else if (about.from === 'query') queryObj[about.name] = value;
    else setPath(bodyObj, about.name, value);
  }
  const filled = route.replace(/:([A-Za-z]+)/g, (_m, name) => params[name] ?? (params[name] = '00000000-0000-4000-8000-000000000000'));
  const q = new URLSearchParams(queryObj).toString();
  const p = q ? `${filled}?${q}` : filled;
  if (opts?.multipart) return { path: p, form: Object.fromEntries(Object.entries(bodyObj).map(([k, v]) => [k, String(v)])) };
  return { path: p, body: entry[0] === 'GET' || entry[0] === 'DELETE' && Object.keys(bodyObj).length === 0 ? undefined : bodyObj };
}

// MARK: - The sweep

/** Optional targets whose route answers an unknown id and another's alike (the policy resolves another's as unknown). */
const decidedInRoute = new Set(['DELETE /psd-link/:nodeId']);

test('every route of the policy: no role is byte for byte the answer of an id that does not exist', { skip }, async () => {
  const personas: { w: Who; tests: (t: Target) => boolean; realInA: (t: Target) => boolean }[] = [
    // Outside the workspace: nothing of A is theirs.
    { w: 'bob', tests: () => true, realInA: () => false },
    // An editor of A outside the project: the workspace is theirs, the project and its rows are not.
    { w: 'carol', tests: (t) => levelOf(t) !== 'workspace', realInA: (t) => levelOf(t) === 'workspace' },
    // An admin of A outside the project: the rows of the workspace are theirs, the project is not.
    { w: 'dave', tests: (t) => levelOf(t) === 'project', realInA: (t) => levelOf(t) !== 'project' },
  ];
  let compared = 0;
  const swept = new Set<string>();
  // Every finding is collected, so that one run names them all.
  const problems: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) problems.push(what); };
  for (const entry of policy) {
    const [method, route, targets, access] = entry;
    if (access === 'auth' || targets.length === 0) continue;
    if (targets.some((t) => !t.about)) { problems.push(`${method} ${route}: a target says nothing of what it reads (Target.about)`); continue; }
    for (const focus of targets) {
      for (const persona of personas) {
        if (!persona.tests(focus)) continue;
        const absent = new Map<Target, string>();
        const a = build(entry, focus, (t) => persona.realInA(t), absent);
        const b = build(entry, focus, () => true, absent);
        const before = reached.length;
        const ra = await send(sweepBase, persona.w, method, a.path, a.body, a.form);
        const rb = await send(sweepBase, persona.w, method, b.path, b.body, b.form);
        const label = `${persona.w} ${method} ${route} (${focus.about!.kind} ${focus.about!.from} ${focus.about!.name})`;
        compared++;
        swept.add(`${method} ${route}`);
        check(JSON.stringify(rb) === JSON.stringify(ra), `${label}: a real id answers otherwise than one that does not exist: ${JSON.stringify(rb)} / ${JSON.stringify(ra)}`);
        if (decidedInRoute.has(`${method} ${route}`)) {
          // The policy lets both through and the route gives them its one answer (tested below).
          check(reached.length === before + 2, `${label}: both reach the route`);
          continue;
        }
        check(reached.length === before, `${label}: the handler was reached (${reached.slice(before).join(', ')})`);
        // Outside the workspace nothing is theirs: always the 404. (Carol and Dave may get a 403
        // for the workspace they are in, when their role there is not enough: the same for both.)
        if (persona.w === 'bob') check(rb.status === 404, `${label}: ${rb.status} ${rb.body}`);
      }
    }
  }
  assert.deepEqual(problems.slice(0, 40), [], `${problems.length} findings`);
  // Every entry with targets was swept, and the multipart ones left nothing behind.
  const withTargets = new Set(policy.filter((e) => e[3] !== 'auth' && e[2].length > 0).map((e) => `${e[0]} ${e[1]}`)).size;
  assert.equal(swept.size, withTargets);
  assert.ok(compared > withTargets, `${compared} comparisons`);
  // The refused uploads are removed after the answer has gone (afterUpload, on 'finish').
  for (let turn = 0; turn < 200 && listDir(UPLOADED).length > 0; turn++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(listDir(UPLOADED), [], 'a refused upload is removed');
  network.assertUntouched();
});

// MARK: - The roles that are not enough keep their 403

test('a role that is not enough keeps its 403, with the role', { skip }, async () => {
  const viewerWrites = await send(sweepBase, 'vera', 'PATCH', `/projects/${P}`, { name: 'x' });
  assert.equal(viewerWrites.status, 403);
  assert.deepEqual([JSON.parse(viewerWrites.body).code, JSON.parse(viewerWrites.body).role], ['read_only', 'viewer']);
  const editorAdmins = await send(sweepBase, 'frank', 'POST', `/projects/${P}/members`, { email: 'x@example.test' });
  assert.equal(editorAdmins.status, 403);
  assert.deepEqual([JSON.parse(editorAdmins.body).code, JSON.parse(editorAdmins.body).role], ['owner_required', 'editor']);
  const viewerSettings = await send(sweepBase, 'vera', 'PATCH', `/workspaces/${A}/settings`, {});
  assert.equal(viewerSettings.status, 403);
  assert.equal(JSON.parse(viewerSettings.body).code, 'admin_required');
  // Alice is in both projects: one request may not cross them.
  const crossed = await send(sweepBase, 'alice', 'PATCH', `/shots/${real.shot}`, { sceneId: SCENE2 });
  assert.equal(crossed.status, 403);
  assert.equal(JSON.parse(crossed.body).code, 'forbidden');
  // And the owner is let through (the spy answers).
  assert.equal((await send(sweepBase, 'alice', 'PATCH', `/projects/${P}`, { name: 'x' })).status, 200);
});

// MARK: - The routes that decide themselves

test('the project trash: a workspace member outside the project gets the 404 of a project that does not exist, its editor 403', { skip }, async () => {
  const missing = randomUUID();
  for (const [method, suffix] of [['GET', '/delete-preview'], ['DELETE', ''], ['POST', '/restore']] as const) {
    const none = await send(routeBase, 'carol', method, `/projects/${missing}${suffix}`);
    const carol = await send(routeBase, 'carol', method, `/projects/${P}${suffix}`);
    assert.equal(none.status, 404);
    assert.deepEqual(carol, none, `${method} …${suffix}: Carol`);
    assert.equal(JSON.parse(carol.body).what, 'project');
    const frank = await send(routeBase, 'frank', method, `/projects/${P}${suffix}`);
    assert.equal(frank.status, 403, `${method} …${suffix}: the project's editor`);
    assert.equal(JSON.parse(frank.body).code, 'owner_required');
  }
  // Nothing was put in the trash.
  const [row] = await db.select({ deletedAt: S.projects.deletedAt }).from(S.projects).where(eq(S.projects.id, P));
  assert.equal(row.deletedAt, null);
});

test('DELETE …/share-links: a workspace editor outside the project gets the 404, the project\'s editor 403', { skip }, async () => {
  const none = await send(routeBase, 'carol', 'DELETE', `/projects/${randomUUID()}/share-links`);
  const carol = await send(routeBase, 'carol', 'DELETE', `/projects/${P}/share-links`);
  assert.equal(none.status, 404);
  assert.deepEqual(carol, none);
  const frank = await send(routeBase, 'frank', 'DELETE', `/projects/${P}/share-links`);
  assert.equal(frank.status, 403);
  assert.equal(JSON.parse(frank.body).code, 'admin_required');
});

test('psd-link: another workspace\'s link is "Not linked", byte for byte the answer for a node never linked', { skip }, async () => {
  const none = await send(routeBase, 'bob', 'DELETE', `/psd-link/psd${randomUUID().slice(0, 8)}`);
  const bob = await send(routeBase, 'bob', 'DELETE', `/psd-link/${real.psdLink}`);
  assert.equal(none.status, 404);
  assert.equal(JSON.parse(none.body).error, 'Not linked');
  assert.deepEqual(bob, none);
  assert.ok(fs.existsSync(path.join(PSD_DIR, `${real.psdLink}.png`)), 'the file is left');
});

test('a package export\'s status and file need the role now: a member taken out gets the 404 of no job', { skip }, async () => {
  const job = createPackageJob({ kind: 'package_export', userId: user.erin, workspaceId: A, projectId: P, phase: 'collecting' });
  const file = path.join(STAGING, `${job.id}.flimmerproject`);
  fs.writeFileSync(file, 'PK');
  job.files.push(file);
  finishPackageJob(job, { status: 'done', result: { fileName: 'Filmen.flimmerproject' }, keep: [file] });
  assert.equal((await send(routeBase, 'erin', 'GET', `/project-packages/${job.id}/file`)).status, 200, 'a member downloads it');
  await db.delete(S.projectMembers).where(and(eq(S.projectMembers.projectId, P), eq(S.projectMembers.userId, user.erin)));
  try {
    const none = await send(routeBase, 'erin', 'GET', `/project-packages/pkg_${randomUUID().replace(/-/g, '')}/file`);
    assert.equal(none.status, 404);
    assert.deepEqual(await send(routeBase, 'erin', 'GET', `/project-packages/${job.id}/file`), none, 'the file');
    const noneStatus = await send(routeBase, 'erin', 'GET', `/project-packages/pkg_${randomUUID().replace(/-/g, '')}`);
    assert.deepEqual(await send(routeBase, 'erin', 'GET', `/project-packages/${job.id}`), noneStatus, 'the status');
    // Stopping one's own work needs no role.
    assert.equal((await send(routeBase, 'erin', 'DELETE', `/project-packages/${job.id}`)).status, 200);
  } finally {
    await db.insert(S.projectMembers).values({ projectId: P, userId: user.erin, role: 'editor' });
  }
});
