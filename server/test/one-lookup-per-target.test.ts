/**
 * An id that does not exist and one where the caller has no role cost the same: the bytes
 * were already the same, and now the work is too. A
 * target that `project` or `workspace` made is resolved with the caller's role in ONE lookup
 * (services/access.ts `projectAndRole`, `workspaceAndRole`: one query each), so both answers take
 * one round trip to the database, never "one for an unknown id, three for another's". No time is
 * measured (that would be flaky): the lookups are counted, and the queries read from the source.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/none',
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
});
delete process.env.COMFYUI_WS_URL;

const { default: express } = await import('express');
const access = await import('../src/services/access.js');
const { policyMiddleware } = await import('../src/policy.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');

const P = '22222222-2222-4222-8222-222222222222';
const W = '11111111-1111-4111-8111-111111111111';
const SHOT = '55555555-5555-4555-8555-555555555555';
const MISSING = '99999999-9999-4999-8999-999999999999';
const calls: string[] = [];

access.setAccessLookups({
  async projectIdOf() { calls.push('projectIdOf'); return null; },
  async workspaceIdOf() { calls.push('workspaceIdOf'); return null; },
  async projectRole() { calls.push('projectRole'); return null; },
  async workspaceRole() { calls.push('workspaceRole'); return null; },
  async commentTarget() { calls.push('commentTarget'); return null; },
  async projectAndRole(_kind, id) { calls.push('projectAndRole'); return id === P || id === SHOT ? { scopeId: P, role: null } : undefined; },
  async workspaceAndRole(_kind, id) { calls.push('workspaceAndRole'); return id === W ? { scopeId: W, role: null } : undefined; },
});
after(() => access.setAccessLookups(null));

let base = '';
let server: http.Server;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', (_req, res) => { res.json({ reached: true }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server?.closeAllConnections(); server?.close(); });

const outsider = generateAccessToken({ userId: 'u-outsider', email: 'outsider@example.test' });

async function asked(route: string) {
  calls.length = 0;
  const res = await fetch(base + '/api' + route, { headers: { Authorization: `Bearer ${outsider}` } });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (k !== 'date') headers[k] = v; });
  return { answer: { status: res.status, headers, body: await res.text() }, lookups: [...calls] };
}

test('a project target: the unknown id and another\'s are one lookup each, and the same answer', async () => {
  for (const [real, route] of [[P, (id: string) => `/projects/${id}`], [SHOT, (id: string) => `/shots/${id}/takes`]] as const) {
    const none = await asked(route(MISSING));
    const theirs = await asked(route(real));
    assert.deepEqual(theirs.answer, none.answer);
    assert.equal(none.answer.status, 404);
    assert.deepEqual(none.lookups, ['projectAndRole']);
    assert.deepEqual(theirs.lookups, ['projectAndRole'], 'no second lookup for the role');
  }
});

test('a workspace target: the same', async () => {
  const none = await asked(`/workspaces/${MISSING}/settings`);
  const theirs = await asked(`/workspaces/${W}/settings`);
  assert.deepEqual(theirs.answer, none.answer);
  assert.deepEqual([none.lookups, theirs.lookups], [['workspaceAndRole'], ['workspaceAndRole']]);
});

test('the database\'s lookups are one query each, and every target project() and workspace() make uses them', () => {
  const source = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/services/access.ts'), 'utf8');
  for (const name of ['projectAndRole', 'workspaceAndRole']) {
    const start = source.indexOf(`  async ${name}(kind, id, userId) {`);
    assert.ok(start > 0, name);
    const body = source.slice(start, source.indexOf('\n  },', start));
    assert.equal((body.match(/firstRow\(/g) ?? []).length, 1, `${name}: one query`);
    assert.equal((body.match(/db\.execute|firstValue\(/g) ?? []).length, 0, `${name}: nothing else`);
  }
  const firstRow = source.slice(source.indexOf('async function firstRow('), source.indexOf('\n}\n', source.indexOf('async function firstRow(')));
  assert.equal((firstRow.match(/db\.execute\(/g) ?? []).length, 1);
  for (const builder of ['export function project(', 'export function workspace(']) {
    const start = source.indexOf(builder);
    assert.ok(source.slice(start, source.indexOf('\n}\n', start)).includes('async resolveWithRole(req, userId)'), builder);
  }
  const authorize = source.slice(source.indexOf('export function authorize('), source.indexOf('export function commentTarget('));
  assert.match(authorize, /if \(target\.resolveWithRole\) \{/);
});
