/**
 * Role enforcement: route policy (REST) and the WebSocket/Yjs bridges, per role.
 *
 * No database and no AI provider is involved: ids and roles come from an in-memory fixture
 * (`setAccessLookups`), DATABASE_URL points at a closed port, provider keys are blanked, and
 * every outgoing fetch other than to the test's own server fails the test. Allowed requests end
 * in a stub handler instead of the real route, so "editor allowed" never runs a paid call.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';

// Before any server module loads config.ts (dotenv never overrides variables already set).
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/none',
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});

const { default: express } = await import('express');
const { default: multer } = await import('multer');
const Y = await import('yjs');
const { encoding } = await import('lib0');
const syncProtocol = await import('y-protocols/sync');
const access = await import('../src/services/access.js');
const { policyMiddleware, afterUpload, findPolicy } = await import('../src/policy.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');

// MARK: - Fixture

const W = '11111111-1111-4111-8111-111111111111';
const P = '22222222-2222-4222-8222-222222222222';
const P_OTHER = '22222222-2222-4222-8222-999999999999'; // same workspace; "mixed" edits it
const STORY = '33333333-3333-4333-8333-333333333333';
const SCENE = '44444444-4444-4444-8444-444444444444';
const SHOT = '55555555-5555-4555-8555-555555555555';
const SCRIPT = '66666666-6666-4666-8666-666666666666';
const ASSET = '77777777-7777-4777-8777-777777777777';
const COMMENT = '88888888-8888-4888-8888-888888888888';
const TRACK = '99999999-9999-4999-8999-999999999999';
const TRACK_OTHER = '99999999-9999-4999-8999-000000000000'; // in P_OTHER (the owner has both)
const LANE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // a timeline track of P
const LANE_OTHER = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000000'; // a timeline track of P_OTHER
const SCENE_OTHER = '44444444-4444-4444-8444-000000000000'; // a scene of P_OTHER

const users = {
  owner: 'u-owner', editor: 'u-editor', viewer: 'u-viewer', admin: 'u-admin', outsider: 'u-outsider',
  /** Viewer of P, but editor of another project in the workspace (so a workspace editor). */
  mixed: 'u-mixed',
} as const;
type Who = keyof typeof users;

const projectRoles: Record<string, Record<string, access.ProjectRole>> = {
  [P]: { [users.owner]: 'owner', [users.editor]: 'editor', [users.viewer]: 'viewer', [users.mixed]: 'viewer' },
  [P_OTHER]: { [users.owner]: 'owner', [users.mixed]: 'editor' },
};
const workspaceRoles: Record<string, Record<string, access.WorkspaceRole>> = {
  [W]: { [users.owner]: 'owner', [users.admin]: 'admin', [users.editor]: 'editor', [users.viewer]: 'viewer', [users.mixed]: 'editor' },
};
const inProject: Record<string, string> = { [P]: P, [P_OTHER]: P_OTHER, [STORY]: P, [SCENE]: P, [SHOT]: P, [SCRIPT]: P,
  [TRACK]: P, [TRACK_OTHER]: P_OTHER, [LANE]: P, [LANE_OTHER]: P_OTHER, [SCENE_OTHER]: P_OTHER };

access.setAccessLookups({
  async projectIdOf(_kind, id) { return inProject[id] ?? null; },
  async workspaceIdOf(kind, id) {
    if (kind === 'workspace') return id === W ? W : null;
    if (kind === 'project') return inProject[id] === id ? W : null;
    if (kind === 'asset') return id === ASSET ? W : null;
    return null;
  },
  async projectRole(projectId, userId) { return projectRoles[projectId]?.[userId] ?? null; },
  async workspaceRole(workspaceId, userId) { return workspaceRoles[workspaceId]?.[userId] ?? null; },
  async commentTarget(id) { return id === COMMENT ? { targetType: 'scene', targetId: SCENE } : null; },
});

const token = (who: Who) => generateAccessToken({ userId: users[who], email: `${who}@example.test` });

// MARK: - Test server: real auth + policy, stub handlers

let base = '';
let server: http.Server;
/** Requests that got past authorization (the stub stands in for the route handler). */
const reached: string[] = [];
const realFetch = globalThis.fetch;

before(async () => {
  const app = express();
  app.use(express.json());
  // Same wiring as index.ts and share.ts / assets.ts / world3d.ts.
  app.use('/api', requireAuth, policyMiddleware());
  const upload = multer({ storage: multer.memoryStorage() });
  app.post('/api/assets/upload', upload.array('files', 2), afterUpload, (req, res) => {
    reached.push('POST /assets/upload'); res.json({ reached: true });
  });
  app.post('/api/projects/:projectId/audio/upload', upload.single('file'), afterUpload, (req, res) => {
    reached.push('POST /audio/upload'); res.json({ reached: true });
  });
  app.use('/api', (req, res) => { reached.push(`${req.method} ${req.path}`); res.json({ reached: true }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Anything that tries to reach the network (an AI provider) fails the test.
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(base)) throw new Error(`Unexpected network call in a test: ${url}`);
    return realFetch(input, init);
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
  server?.closeAllConnections();
  server?.close();
});

async function call(who: Who | null, method: string, path: string, body?: unknown) {
  const before = reached.length;
  const res = await fetch(base + '/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token(who)}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, reached: reached.length > before };
}

/**
 * Asserts who is refused (handler not reached) and who gets through. A member whose role is not
 * enough gets 403; the outsider, with no role at all, the 404 of an id that does not exist
 * (services/access.ts `noAccess`).
 */
async function expectRoles(method: string, path: string, body: unknown, refused: Who[], allowed: Who[]) {
  for (const who of refused) {
    const r = await call(who, method, path, body);
    const expected = who === 'outsider' ? 404 : 403;
    assert.equal(r.status, expected, `${who} ${method} ${path}: expected ${expected}, got ${r.status} ${JSON.stringify(r.json)}`);
    if (who === 'outsider') assert.deepEqual(r.json, { error: 'Not found', code: 'not_found' });
    assert.equal(r.reached, false, `${who} ${method} ${path} reached the handler`);
    assert.equal(typeof r.json?.error, 'string');
  }
  for (const who of allowed) {
    const r = await call(who, method, path, body);
    assert.equal(r.status, 200, `${who} ${method} ${path}: expected 200, got ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(r.reached, true);
  }
}

const node = { id: 'n1', type: 'sticky_note', x: 0, y: 0, width: 10, height: 10, data: {} };

// MARK: - Role matrix

test('allows(): read for every member, write for owner/editor (+admin in a workspace), admin for owner/admin', () => {
  assert.deepEqual((['owner', 'editor', 'viewer'] as const).map((r) => access.allows('project', r, 'write')), [true, true, false]);
  assert.deepEqual((['owner', 'editor', 'viewer'] as const).map((r) => access.allows('project', r, 'admin')), [true, false, false]);
  assert.deepEqual((['owner', 'admin', 'editor', 'viewer'] as const).map((r) => access.allows('workspace', r, 'write')), [true, true, true, false]);
  assert.deepEqual((['owner', 'admin', 'editor', 'viewer'] as const).map((r) => access.allows('workspace', r, 'admin')), [true, true, false, false]);
  assert.equal(access.allows('project', 'viewer', 'read'), true);
  assert.equal(access.allows('project', null, 'read'), false);
});

test('a viewer gets a clear 403 message', async () => {
  const r = await call('viewer', 'PUT', `/projects/${P}/canvas`, { nodes: [node] });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /Read-only access/);
  assert.match(r.json.error, /viewer/);
  assert.equal((await call(null, 'PUT', `/projects/${P}/canvas`, { nodes: [node] })).status, 401);
});

// MARK: - Canvas

test('canvas: viewers read but cannot save, move or delete items', async () => {
  await expectRoles('GET', `/projects/${P}/canvas`, undefined, ['outsider'], ['viewer', 'editor', 'owner']);
  await expectRoles('PUT', `/projects/${P}/canvas`, { nodes: [node] }, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  await expectRoles('PATCH', `/projects/${P}/canvas`, { upsert: [{ ...node, x: 50 }], remove: [] }, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  await expectRoles('PATCH', `/projects/${P}/canvas`, { upsert: [], remove: ['n1'] }, ['viewer', 'mixed'], ['editor']);
});

// MARK: - 3D worlds and generation (paid)

test('3D world generation: refused for viewers before the handler runs', async () => {
  const body = { imageUrls: ['https://example.test/a.png'], workspaceId: W, projectId: P };
  await expectRoles('POST', '/world3d/generate', body, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  // Without a project it is a workspace action: workspace viewers are refused, workspace
  // editors (here the project viewer who edits another project) may.
  await expectRoles('POST', '/world3d/generate', { ...body, projectId: undefined }, ['viewer', 'outsider'], ['mixed', 'editor']);
});

test('image/video generation and upscaling are refused for viewers', async () => {
  for (const path of ['/ai/generate', '/ai/generate-video', '/ai/upscale', '/workflows/execute']) {
    await expectRoles('POST', path, { workspaceId: W, projectId: P, prompt: 'x', model: 'fake/never-called' }, ['viewer', 'mixed'], ['editor']);
  }
});

test('uploads (multipart) are refused for viewers after the form is parsed', async () => {
  for (const [who, expected] of [['viewer', 403], ['mixed', 403], ['editor', 200]] as const) {
    const form = new FormData();
    form.append('workspaceId', W);
    form.append('projectId', P);
    form.append('files', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'a.png');
    const before = reached.length;
    const res = await fetch(`${base}/api/assets/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token(who)}` }, body: form });
    assert.equal(res.status, expected, who);
    assert.equal(reached.length > before, expected === 200, who);
  }
});

test('audio upload: a new take may only name a source track of the same project', async () => {
  for (const [source, who, expected] of [[TRACK, 'editor', 200], [TRACK, 'viewer', 403], [TRACK_OTHER, 'owner', 403]] as const) {
    const form = new FormData();
    form.append('sourceTrackId', source);
    form.append('file', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), 'Klipp (Jämmer).wav');
    const res = await fetch(`${base}/api/projects/${P}/audio/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token(who)}` }, body: form });
    assert.equal(res.status, expected, `${who} with ${source}`);
  }
});

// MARK: - Shots, project, screenplay REST

test('shots and project structure: viewer refused, editor allowed', async () => {
  await expectRoles('PATCH', `/shots/${SHOT}`, { title: 'x' }, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  await expectRoles('POST', `/scenes/${SCENE}/shots`, { title: 'x' }, ['viewer'], ['editor']);
  await expectRoles('DELETE', `/scenes/${SCENE}`, undefined, ['viewer'], ['editor']);
  await expectRoles('PATCH', `/projects/${P}`, { name: 'x' }, ['viewer', 'mixed'], ['editor']);
  await expectRoles('PATCH', `/scripts/${SCRIPT}`, { content: 'x' }, ['viewer'], ['editor']);
  await expectRoles('POST', `/scripts/${SCRIPT}/versions`, {}, ['viewer'], ['editor']);
  await expectRoles('POST', `/projects/${P}/screenplay/analyze`, {}, ['viewer'], ['editor']);
});

// MARK: - Timeline tracks, shot moves, scene order, soft delete

test('timeline tracks: viewers list them, only owner/editor add, change or remove them', async () => {
  await expectRoles('GET', `/projects/${P}/timeline-tracks`, undefined, ['outsider'], ['viewer', 'editor', 'owner']);
  await expectRoles('POST', `/projects/${P}/timeline-tracks`, { name: 'Musik' }, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  await expectRoles('PATCH', `/timeline-tracks/${LANE}`, { muted: true }, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  await expectRoles('DELETE', `/timeline-tracks/${LANE}`, undefined, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  // Clips can only move to a track of their own project, and a track's clips only to another of its tracks.
  await expectRoles('PATCH', `/projects/${P}/audio/${TRACK}`, { trackId: LANE }, ['viewer'], ['editor']);
  assert.equal((await call('owner', 'PATCH', `/projects/${P}/audio/${TRACK}`, { trackId: LANE_OTHER })).status, 403);
  assert.equal((await call('owner', 'DELETE', `/timeline-tracks/${LANE}?moveClipsTo=${LANE_OTHER}`)).status, 403);
  assert.equal((await call('owner', 'DELETE', `/timeline-tracks/${LANE}?moveClipsTo=${LANE}`)).reached, true);
});

test('shots and scenes: moving, ordering, deleting and restoring need write access in one project', async () => {
  await expectRoles('PATCH', `/shots/${SHOT}`, { sceneId: SCENE, position: 0 }, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  assert.equal((await call('owner', 'PATCH', `/shots/${SHOT}`, { sceneId: SCENE_OTHER })).status, 403, 'into another project');
  await expectRoles('PUT', `/stories/${STORY}/scene-order`, { sceneIds: [SCENE] }, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  assert.notEqual((await call('owner', 'PUT', `/stories/${STORY}/scene-order`, { sceneIds: [SCENE, SCENE_OTHER] })).status, 200);
  await expectRoles('DELETE', `/shots/${SHOT}`, undefined, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  await expectRoles('POST', `/shots/${SHOT}/restore`, {}, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
});

test('asset trash: putting an asset in the trash and restoring it need write access in its workspace', async () => {
  // `mixed` is a viewer of P but an editor elsewhere in the workspace: a workspace editor.
  await expectRoles('DELETE', `/assets/${ASSET}`, undefined, ['viewer', 'outsider'], ['editor', 'mixed', 'admin', 'owner']);
  await expectRoles('POST', `/assets/${ASSET}/restore`, {}, ['viewer', 'outsider'], ['editor', 'mixed', 'admin', 'owner']);
  await expectRoles('GET', `/workspaces/${W}/assets/trash`, undefined, ['outsider'], ['viewer', 'editor']);
  assert.equal(findPolicy('DELETE', `/assets/${ASSET}`)?.entry[3], 'write');
  assert.equal(findPolicy('POST', `/assets/${ASSET}/restore`)?.entry[3], 'write');
  // An unknown asset id is refused before any handler (no workspace to check).
  assert.equal((await call('owner', 'DELETE', '/assets/77777777-7777-4777-8777-000000000000')).reached, false);
});

// MARK: - Comments and chat (allowed for viewers)

test('comments and team chat: viewers may take part, outsiders may not', async () => {
  const comment = { targetType: 'scene', targetId: SCENE, content: 'hej', workspaceId: W };
  await expectRoles('POST', '/comments', comment, ['outsider'], ['viewer', 'editor']);
  await expectRoles('PATCH', `/comments/${COMMENT}`, { content: 'x' }, ['outsider'], ['viewer']); // author-only in the route
  await expectRoles('POST', `/comments/${COMMENT}/resolve`, {}, ['outsider'], ['viewer']);
  await expectRoles('POST', `/scripts/${SCRIPT}/comments`, { content: 'x' }, ['outsider'], ['viewer']);
  await expectRoles('POST', `/projects/${P}/chat`, { content: 'hej' }, ['outsider'], ['viewer', 'editor']);
});

// MARK: - Sharing and members

test('client share links and project members: owner/editor share, only the owner manages members', async () => {
  await expectRoles('POST', '/share', { projectId: P }, ['viewer', 'mixed', 'outsider'], ['editor', 'owner']);
  assert.equal(findPolicy('POST', '/share')?.entry[3], 'write');
  await expectRoles('POST', `/projects/${P}/members`, { email: 'x@example.test' }, ['viewer', 'editor'], ['owner']);
  await expectRoles('DELETE', `/projects/${P}/members/m1`, undefined, ['viewer', 'editor'], ['owner']);
  const r = await call('editor', 'POST', `/projects/${P}/members`, { email: 'x@example.test' });
  assert.match(r.json.error, /project owner/);
});

// MARK: - Workspace administration

test('workspace settings, API keys, members and credits need workspace admin or owner', async () => {
  await expectRoles('GET', `/workspaces/${W}/settings`, undefined, ['outsider'], ['viewer', 'editor', 'admin']);
  for (const [method, path] of [
    ['PATCH', `/workspaces/${W}/settings`],
    ['PUT', `/workspaces/${W}/api-keys`],
    ['POST', `/workspaces/${W}/members`],
    ['PATCH', `/workspaces/${W}/members/m1/role`],
    ['POST', `/workspaces/${W}/credits/allocate`],
    ['PUT', `/workspaces/${W}/models/enabled`],
    ['POST', `/workspaces/${W}/custom-models`],
    ['DELETE', `/workspaces/${W}/custom-models/c1`],
  ] as const) {
    await expectRoles(method, path, {}, ['viewer', 'editor', 'mixed', 'outsider'], ['admin', 'owner']);
  }
  const r = await call('editor', 'PATCH', `/workspaces/${W}/settings`, {});
  assert.match(r.json.error, /admin or owner/);
});

test('every mutating policy entry needs write or admin unless it is a documented exception', async () => {
  const { policy } = await import('../src/policy.js');
  // Writes viewers may make (commenting, chat, presence, their own history), reads that use
  // POST, and self-scoped/in-route-checked routes. Anything else must require write/admin.
  const exceptions = new Set([
    'POST /comments', 'PATCH /comments/:id', 'DELETE /comments/:id', 'POST /comments/:id/resolve',
    'POST /scripts/:scriptId/comments', 'POST /projects/:projectId/chat', 'POST /projects/:projectId/time/heartbeat',
    'POST /presence/heartbeat', 'DELETE /projects/:projectId/script-chat/history', 'DELETE /projects/:projectId/copilot/history',
    'POST /export/fcpxml', 'POST /export/edl', 'POST /export/csv', 'POST /export/davinci', 'POST /export/fcpxml-package',
    'POST /projects/:projectId/storyboard/pdf', 'POST /scripts/:scriptId/versions/:versionId/restore',
    'POST /ai/estimate', 'POST /palette/extract', 'POST /palette/suggest',
    'PUT /auth/password', 'PUT /auth/profile', 'POST /auth/avatar',
    'POST /notifications/:id/read', 'POST /notifications/read-all', 'DELETE /notifications/:id',
    'POST /comfyui/connect', 'POST /comfyui/disconnect', // in-route: server administrators only (SERVER_ADMIN_EMAILS)
    'DELETE /projects/:projectId', 'POST /projects/:projectId/restore', // in-route: the project's owner or a workspace admin (test/project-trash-db.test.ts)
    'DELETE /share/:token', // in-route: the link's maker or the project's owner (test/share-revoke-db.test.ts)
    'DELETE /project-packages/:jobId', // in-route: the job's own starter only, others get a 404 (test/project-package-db.test.ts)
    'DELETE /jobs/:jobId', // in-route: the job's own starter only, others get a 404 (test/generation-cancel-db.test.ts)
  ]);
  const loose = policy
    .filter(([method, , , accessLevel]) => method !== 'GET' && accessLevel !== 'write' && accessLevel !== 'admin')
    .map(([method, path]) => `${method} ${path}`)
    .filter((key) => !exceptions.has(key));
  assert.deepEqual(loose, []);
});

// MARK: - WebSocket / Yjs bridges

test('canvas y-websocket: a read-only connection can ask for the doc but not change it', async () => {
  const { getDoc, handleMessage, allowedForReadOnly } = await import('../src/yjs/setup.js');
  const docName = `project-${P}`;
  const entry = getDoc(docName);
  const sent: Uint8Array[] = [];
  const conn = (readOnly: boolean) => ({ readOnly, readyState: 1, send: (m: Uint8Array) => sent.push(m) }) as any;
  const viewer = conn(true);
  entry.conns.set(viewer, new Set());

  const remote = new Y.Doc();
  remote.getMap<string>('nodes').set('n1', JSON.stringify(node));
  const updateMsg = (() => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(remote)); return encoding.toUint8Array(e); })();
  const step2Msg = (() => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeSyncStep2(e, remote); return encoding.toUint8Array(e); })();
  const step1Msg = (() => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeSyncStep1(e, new Y.Doc()); return encoding.toUint8Array(e); })();

  assert.equal(allowedForReadOnly(step1Msg), true);
  assert.equal(allowedForReadOnly(step2Msg), false);
  assert.equal(allowedForReadOnly(updateMsg), false);
  assert.equal(allowedForReadOnly(new Uint8Array([0xff])), false);

  handleMessage(viewer, docName, updateMsg);
  handleMessage(viewer, docName, step2Msg);
  assert.equal(entry.doc.getMap('nodes').size, 0, 'viewer update was applied');
  handleMessage(viewer, docName, step1Msg);
  assert.equal(sent.length, 1, 'viewer did not get the document');

  const editor = conn(false);
  entry.conns.set(editor, new Set());
  handleMessage(editor, docName, updateMsg);
  assert.equal(entry.doc.getMap('nodes').size, 1);
  entry.awareness.destroy(); // its outdated-state timer would keep the test process alive
});

test('native canvas bridge: viewers get an error and the canvas is unchanged', async () => {
  const { handleMessage } = await import('../src/yjs/native-bridge.js');
  const { getDoc } = await import('../src/yjs/setup.js');
  const docName = `project-${P_OTHER}`;
  const nodes = getDoc(docName).doc.getMap<string>('nodes');
  const make = (role: access.ProjectRole) => {
    const sent: any[] = [];
    return { sent, conn: { ws: { readyState: 1, send: (m: string) => sent.push(JSON.parse(m)) }, userId: 'u', role, docName, clientId: 7, awarenessClock: 0, isAlive: true } as any };
  };
  const viewer = make('viewer');
  handleMessage(viewer.conn, JSON.stringify({ type: 'upsert', nodes: [node] }));
  assert.equal(nodes.size, 0);
  assert.match(viewer.sent[0].error, /Read-only/);

  const editor = make('editor');
  handleMessage(editor.conn, JSON.stringify({ type: 'upsert', nodes: [node] }));
  assert.equal(nodes.size, 1);
  handleMessage(viewer.conn, JSON.stringify({ type: 'remove', ids: ['n1'] }));
  assert.equal(nodes.size, 1, 'viewer removed a node');
  handleMessage(viewer.conn, JSON.stringify({ type: 'presence', state: { cursor: { x: 1, y: 2 } } }));
  assert.equal(viewer.sent.length, 2, 'presence must be allowed for viewers'); // two Read-only errors only
  handleMessage(editor.conn, JSON.stringify({ type: 'remove', ids: ['n1'] }));
  assert.equal(nodes.size, 0);
  getDoc(docName).awareness.destroy();
});

test('native screenplay bridge: viewer ops are refused, editor ops applied', async () => {
  const { handleMessage } = await import('../src/yjs/native-screenplay.js');
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  const action = new Y.XmlElement('action');
  action.insert(0, [new Y.XmlText('Hon springer.')]);
  fragment.insert(0, [action]);
  // The collaboration server's store writes its outcome into the DirectConnection's context
  //; this fake stores at once, as the real one does for the bridge.
  const context = { native: true, stores: 0, last: undefined as string | undefined };
  const room = { direct: { transact: async (fn: (d: Y.Doc) => void) => { fn(doc); context.stores += 1; context.last = 'stored'; } }, doc, fragment, conns: new Set(), context } as any;
  const make = (role: access.ProjectRole) => {
    const sent: any[] = [];
    const conn = { ws: { readyState: 1, send: (m: string) => sent.push(JSON.parse(m)) }, role, lastSeq: 0, stale: false, isAlive: true, id: role, userId: role, name: role, avatarUrl: null, selection: null } as any;
    room.conns.add(conn);
    return { sent, conn };
  };
  const ops = { type: 'ops', seq: 1, ops: [{ op: 'insert', index: 1, type: 'dialogue', text: 'Hej!' }] };

  const viewer = make('viewer');
  await handleMessage(room, viewer.conn, JSON.stringify(ops));
  assert.equal(fragment.length, 1, 'viewer op was applied');
  assert.equal(viewer.sent[0].type, 'conflict');
  assert.match(viewer.sent[0].error, /Read-only/);
  assert.equal(viewer.sent[1].type, 'snapshot');

  const editor = make('editor');
  await handleMessage(room, editor.conn, JSON.stringify(ops));
  assert.equal(fragment.length, 2);
  assert.deepEqual(editor.sent.at(-1), { type: 'ack', seq: 1, stored: true });
});

test('Hocuspocus screenplay: viewers connect read-only, outsiders are refused', async () => {
  const { authenticateScreenplay } = await import('../src/yjs/hocuspocus.js');
  const documentName = `screenplay-${SCRIPT}`;
  const auth = async (who: Who) => {
    const connectionConfig = { readOnly: false };
    const context = await authenticateScreenplay({ token: token(who), documentName, connectionConfig });
    return { context, readOnly: connectionConfig.readOnly };
  };
  assert.equal((await auth('viewer')).readOnly, true);
  assert.equal((await auth('mixed')).readOnly, true);
  assert.equal((await auth('editor')).readOnly, false);
  assert.deepEqual((await auth('owner')).context, { userId: users.owner, projectId: P, role: 'owner' });
  // No role: the same error as a screenplay that does not exist.
  await assert.rejects(auth('outsider'), /^Error: Not found$/);
  await assert.rejects(authenticateScreenplay({ token: token('owner'), documentName: 'screenplay-00000000-0000-4000-8000-000000000000', connectionConfig: { readOnly: false } }), /^Error: Not found$/);
  await assert.rejects(authenticateScreenplay({ token: 'nope', documentName, connectionConfig: { readOnly: false } }), /Unauthorized/);
});

test('open connections follow role changes: downgrade, upgrade and removal', async () => {
  const project = P;
  const changes: Array<access.ProjectRole | null> = [];
  projectRoles[project]['u-temp'] = 'editor';
  const stop = access.watchProjectRole(project, 'u-temp', 'editor', (r) => changes.push(r), 5);
  const waitFor = async (n: number) => { for (let i = 0; i < 100 && changes.length < n; i++) await new Promise((r) => setTimeout(r, 5)); };
  projectRoles[project]['u-temp'] = 'viewer';
  await waitFor(1);
  projectRoles[project]['u-temp'] = 'editor';
  await waitFor(2);
  delete projectRoles[project]['u-temp'];
  await waitFor(3);
  stop();
  assert.deepEqual(changes, ['viewer', 'editor', null]);
});
