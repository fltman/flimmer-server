/**
 * What a READER may do: every route of the policy table (src/policy.ts), one test per route,
 * as a user who is a `viewer` of the workspace and of the project.
 *
 * The app hides what a reader cannot do (no "Nytt projekt", no box about API keys), but that is
 * looks: THE SERVER REFUSES IT, whatever the app shows. For each policy entry the request is
 * sent through the real `requireAuth` + `policyMiddleware` (+ `afterUpload` for multipart
 * routes) with a stub in place of the handler, and the outcome must be the one the table says:
 *
 *   write, admin   403, and the handler is never reached
 *   read           the handler is reached
 *   auth / no target   the policy lets every signed-in user through and the ROUTE decides
 *                  (self-scoped, or checked in the handler): listed, with the test that covers it
 *
 * No database and no provider: ids and roles come from an in-memory fixture in which every id
 * resolves to the one project and the one workspace the reader is a viewer of.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';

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
const access = await import('../src/services/access.js');
const { policy, policyMiddleware, afterUpload } = await import('../src/policy.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');

const W = '11111111-1111-4111-8111-111111111111';
const P = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const READER = 'u-reader';

// Every id is in the one project and the one workspace; the reader is a viewer of both.
access.setAccessLookups({
  async projectIdOf() { return P; },
  async workspaceIdOf() { return W; },
  async projectRole(_project, user) { return user === READER ? 'viewer' : null; },
  async workspaceRole(_workspace, user) { return user === READER ? 'viewer' : null; },
  async commentTarget() { return { targetType: 'scene', targetId: ID }; },
});
after(() => access.setAccessLookups(null));

// Two routes look their workspace up in memory. A saved ComfyUI workflow is put there, in the
// reader's workspace, so that the refusal is the role's and not "no such workflow".
const { comfyuiBridge } = await import('../src/services/comfyui/bridge.js');
comfyuiBridge.saveWorkflow({ id: ID, workspaceId: W, name: 'reader test', workflow: {} } as any);
/**
 * `DELETE /psd-link/:nodeId` resolves the node's workspace from the PSD files on disk. With no
 * such file (as here, and for any node that is not linked) the policy lets the request through
 * and the ROUTE answers 404 "Not linked"; for a linked node the policy requires write in its
 * workspace, like every other entry.
 */
const UNLINKED = 'DELETE /psd-link/:nodeId';

// The names the policy reads ids from in a body or a query string, taken from its own source,
// so that a required target is never "missing" (that would be a 400, not the refusal under test).
const source = fs.readFileSync(new URL('../src/policy.ts', import.meta.url), 'utf8');
const names = (pattern: RegExp) => [...new Set([...source.matchAll(pattern)].map((m) => m[1]))];
const single = names(/(?:PB|PQ)\('\w+', '(\w+)'|(?:WB|WBopt|WQ|WBQ)\('(\w+)'|\b(?:body|query)\('(\w+)'/g);
const all = [...new Set([...source.matchAll(/(?:PB|PQ)\('\w+', '(\w+)'|(?:WB|WBopt|WQ|WBQ)\('(\w+)'|\b(?:body|query)\('(\w+)'/g)].flatMap((m) => m.slice(1).filter(Boolean)))];
const lists = names(/(?:PBeach\('\w+'|WBeachAsset\()\s*,?\s*'?(\w+)'/g);
void single;
const fields: Record<string, unknown> = Object.fromEntries([
  ...all.map((name) => [name, name === 'workspaceId' ? W : name === 'projectId' ? P : name === 'targetType' ? 'scene' : ID]),
  ...lists.map((name) => [name, [ID]]),
]);

let base = '';
let server: http.Server;
let reached = 0;
const token = generateAccessToken({ userId: READER, email: 'reader@example.test' });

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  // Multipart routes finish their authorization after the form is parsed, as in the real routers.
  const upload = multer({ storage: multer.memoryStorage() });
  for (const [method, path, , , opts] of policy) {
    if (opts?.multipart) (app as any)[method.toLowerCase()](`/api${path}`, upload.any(), afterUpload, (_req: any, res: any) => { reached += 1; res.json({ reached: true }); });
  }
  app.use('/api', (_req, res) => { reached += 1; res.json({ reached: true }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server?.closeAllConnections(); server?.close(); });

async function asReader(method: string, path: string, multipart: boolean) {
  const url = new URL(base + '/api' + path.replace(/:(\w+)/g, (_m, name) => (name === 'workspaceId' ? W : name === 'projectId' ? P : ID)));
  for (const [name, value] of Object.entries(fields)) if (typeof value === 'string') url.searchParams.set(name, value);
  const count = reached;
  let init: RequestInit = { method, headers: { Authorization: `Bearer ${token}` } };
  if (method !== 'GET') {
    if (multipart) {
      const form = new FormData();
      for (const [name, value] of Object.entries(fields)) if (typeof value === 'string') form.append(name, value);
      form.append('file', new Blob([new Uint8Array([1, 2, 3])], { type: 'application/octet-stream' }), 'x.bin');
      init = { ...init, body: form };
    } else {
      init = { ...init, headers: { ...init.headers, 'Content-Type': 'application/json' }, body: JSON.stringify(fields) };
    }
  }
  const res = await fetch(url, init);
  return { status: res.status, json: await res.json().catch(() => null) as any, reached: reached > count };
}

/** What the table says a reader gets. */
export function readerOutcome(entry: (typeof policy)[number]): 'refused' | 'allowed' | 'route decides' {
  const [method, path, targets, level] = entry;
  if (level === 'auth' || targets.length === 0 || `${method} ${path}` === UNLINKED) return 'route decides';
  return level === 'read' ? 'allowed' : 'refused';
}

// MARK: - One test per route

for (const entry of policy) {
  const [method, path, , level, opts] = entry;
  const outcome = readerOutcome(entry);
  test(`a reader: ${method} ${path} (${level}) is ${outcome}`, async () => {
    const r = await asReader(method, path, !!opts?.multipart);
    if (outcome === 'refused') {
      assert.equal(r.status, 403, `${method} ${path}: expected 403, got ${r.status} ${JSON.stringify(r.json)}`);
      assert.equal(r.reached, false, `${method} ${path} reached the handler`);
      assert.equal(r.json?.role, 'viewer');
      assert.ok(['read_only', 'owner_required', 'admin_required'].includes(r.json?.code), JSON.stringify(r.json));
    } else {
      assert.equal(r.status, 200, `${method} ${path}: expected the handler, got ${r.status} ${JSON.stringify(r.json)}`);
      assert.equal(r.reached, true);
    }
  });
}

// MARK: - The table as a whole

/** `METHOD path` of every entry with the given outcome for a reader. */
const routes = (outcome: ReturnType<typeof readerOutcome>) => policy.filter((e) => readerOutcome(e) === outcome).map(([method, path]) => `${method} ${path}`);

test('what the owner asked about is refused for a reader: projects, keys, settings, members, share links', () => {
  const refused = new Set(routes('refused'));
  for (const route of [
    'POST /workspaces/:workspaceId/projects',          // create a project
    'PATCH /workspaces/:workspaceId/settings',         // change the workspace's settings
    'PUT /workspaces/:workspaceId/api-keys',           // set or remove a provider key
    'PUT /workspaces/:workspaceId/audio-consent',
    'PUT /workspaces/:workspaceId/models/enabled',
    'POST /workspaces/:workspaceId/custom-models', 'DELETE /workspaces/:workspaceId/custom-models/:id',
    'POST /workspaces/:workspaceId/credits/allocate',
    'POST /workspaces/:workspaceId/members', 'PATCH /workspaces/:workspaceId/members/:memberId/role',
    'POST /projects/:projectId/members', 'DELETE /projects/:projectId/members/:memberId',
    // removing a key, and taking every share link back at once.
    'DELETE /workspaces/:workspaceId/api-keys/:provider',
    'GET /workspaces/:workspaceId/share-links/summary', 'DELETE /workspaces/:workspaceId/share-links', 'DELETE /projects/:projectId/share-links',
    'POST /share',                                     // create a client share link
    'PATCH /projects/:projectId', 'POST /assets/upload', 'POST /ai/generate', 'POST /ai/generate-video', 'POST /ai/upscale',
    'POST /templates/:templateId/apply',
    // what each PERSON has spent and generated is not for a reader.
    'GET /workspaces/:workspaceId/costs/per-user', 'GET /workspaces/:workspaceId/analytics/users',
  ]) assert.ok(refused.has(route), `${route} must be refused for a reader`);
});

test('a reader changes nothing but their own comments, chat, presence and notifications', () => {
  // Every route that is not a GET and that a reader gets through to. Each is either the
  // reader's own (comments, chat, presence, their history, their account, their notifications),
  // a read that uses POST (exports, estimates, palettes), or decided in the route (named there).
  const writes = [...routes('allowed'), ...routes('route decides')].filter((route) => !route.startsWith('GET '));
  assert.deepEqual(writes.sort(), [
    'DELETE /comments/:id', 'DELETE /notifications/:id', 'DELETE /projects/:projectId',
    'DELETE /projects/:projectId/copilot/history', 'DELETE /projects/:projectId/script-chat/history', 'DELETE /psd-link/:nodeId', 'DELETE /share/:token',
    'PATCH /comments/:id',
    // Their own package job, which a reader never has: exporting and importing are writes.
    'DELETE /project-packages/:jobId',
    // Cancelling their own running generation, which a reader never started: generating is a write.
    'DELETE /jobs/:jobId',
    'POST /ai/estimate', 'POST /auth/avatar', 'POST /comfyui/connect', 'POST /comfyui/disconnect', 'POST /comments', 'POST /comments/:id/resolve',
    'POST /export/csv', 'POST /export/davinci', 'POST /export/edl', 'POST /export/fcpxml', 'POST /export/fcpxml-package',
    'POST /notifications/:id/read', 'POST /notifications/read-all', 'POST /palette/extract', 'POST /palette/suggest',
    'POST /presence/heartbeat', 'POST /projects/:projectId/chat', 'POST /projects/:projectId/restore', 'POST /projects/:projectId/storyboard/pdf',
    'POST /projects/:projectId/time/heartbeat', 'POST /scripts/:scriptId/comments', 'POST /scripts/:scriptId/versions/:versionId/restore',
    'PUT /auth/password', 'PUT /auth/profile',
  ].sort());
});

test('a reader still reads the totals of the workspace, not the numbers per person', () => {
  const allowed = new Set(routes('allowed'));
  for (const route of [
    'GET /workspaces/:workspaceId/analytics/overview', 'GET /workspaces/:workspaceId/analytics/models',
    'GET /workspaces/:workspaceId/settings', 'GET /workspaces/:workspaceId/custom-models', 'GET /projects/:projectId/members',
  ]) assert.ok(allowed.has(route), `${route} is a read for a reader`);
  // No GET of the table names a person in its path and is open to a reader.
  for (const route of allowed) assert.ok(!/per-user|analytics\/users/.test(route), route);
});

test('a reader is given no address of a custom model and no address of another member', async () => {
  const { seesMemberEmails, emailFor } = await import('../src/lib/member-email.js');
  for (const role of ['viewer', 'editor', null, 'something-new']) assert.equal(seesMemberEmails(role), false, String(role));
  for (const role of ['owner', 'admin']) assert.equal(seesMemberEmails(role), true, role);
  assert.equal(seesMemberEmails('viewer', 'owner'), true, 'the owner of a project sees its members\' addresses');
  assert.equal(emailFor(false, 'me', 'someone', 'a@example.test'), undefined);
  assert.equal(emailFor(false, 'me', 'me', 'a@example.test'), 'a@example.test');
  assert.equal(emailFor(true, 'me', 'someone', 'a@example.test'), 'a@example.test');
  // Every answer that carries a member's address asks the rule.
  for (const file of ['settings', 'analytics', 'projects']) {
    const text = fs.readFileSync(new URL(`../src/routes/${file}.ts`, import.meta.url), 'utf8');
    for (const line of text.split('\n')) {
      if (/^\s*(userEmail|email): (u|r|m|m\.user)\.(userEmail|email),?\s*$/.test(line)) assert.fail(`${file}.ts gives an address without asking lib/member-email.ts: ${line.trim()}`);
    }
    assert.match(text, /emailFor\(seesEmails, req\.user!\.userId/);
  }
  const models = fs.readFileSync(new URL('../src/routes/custom-models.ts', import.meta.url), 'utf8');
  assert.match(models, /baseUrl: role === 'owner' \|\| role === 'admin' \|\| role === 'editor' \? row\.baseUrl : undefined,/);
});

test('the three outcomes cover the whole table', () => {
  assert.equal(routes('refused').length + routes('allowed').length + routes('route decides').length, policy.length);
  assert.ok(routes('refused').length > 100, `${routes('refused').length} routes are refused for a reader`);
});

// MARK: - What a reader may READ of the workspace's keys

test('a reader sees that a key is set and nothing of the key', async () => {
  const { maskKeyFor, maskKey, KEY_IS_SET } = await import('../src/lib/key-mask.js');
  const key = 'sk-or-v1-0123456789abcdef';
  for (const role of ['owner', 'admin']) assert.equal(maskKeyFor(role, key), 'sk-o...cdef', role);
  // An editor too: only those who manage the keys see any character of one.
  assert.equal(maskKeyFor('editor', key), KEY_IS_SET);
  assert.equal(maskKeyFor('viewer', key), KEY_IS_SET);
  assert.equal(maskKeyFor(null, key), KEY_IS_SET);
  assert.equal(maskKeyFor('something-new', key), KEY_IS_SET, 'an unknown role is not shown more than a reader');
  for (const shown of [maskKeyFor('viewer', key), maskKeyFor('editor', key), maskKey('short')]) assert.ok(!shown.includes('0123456789'), shown);
  // Both answers that carry a masked key ask the rule with the caller's role.
  const settings = fs.readFileSync(new URL('../src/routes/settings.ts', import.meta.url), 'utf8');
  assert.match(settings, /maskedKeys\[provider\] = 'unreadable' in read \? KEY_IS_SET : maskKeyFor\(member\.role, read\.value\);/);
  const models = fs.readFileSync(new URL('../src/routes/custom-models.ts', import.meta.url), 'utf8');
  assert.match(models, /const role = await workspaceRole\(workspaceId, req\.user!\.userId\);\s+res\.json\(\{ data: rows\.map\(\(row\) => toPublic\(row, role\)\) \}\);/);
  assert.match(models, /apiKeyMasked: 'unreadable' in row\.key \? KEY_IS_SET : row\.key\.value \? maskKeyFor\(role, row\.key\.value\) : null/);
});
