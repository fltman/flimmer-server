/**
 * INVITE LINKS, through the real routers, auth and policy on a test database:
 *
 *  - making one: the owner and administrators only; the token is 256 bits of base64url, in the
 *    answer once, and only its SHA-256 is stored; 7 days by default, shorter when asked;
 *  - the role: editor or viewer only (admin and owner refused), never above the maker's own;
 *  - the list has no token and no hash; revoking; a revoked link answers as a made-up one;
 *  - expiry: 410 invite_expired;
 *  - one use, also for two at once: one wins, the other gets 409 invite_used and nothing made;
 *  - a locked address, compared in lower case; an address in SERVER_ADMIN_EMAILS is never
 *    registered, also with an invite;
 *  - registration with inviteToken works with REGISTRATION=closed; a made-up token never says
 *    whether an address has an account;
 *  - accept for a signed-in account; limits like register;
 *  - the token is in no log line, no audit row and no request log line;
 *  - the whole way once, as a manual trial did it: an agent never makes, asks for or
 *    opens an invite link, not even on a test server (the server guide), so the suite does.
 *
 * Every address, name and password is MADE UP. Needs a SEPARATE test database (never
 * `videoproducer`); with DB_DRIVER=pglite the embedded one. No network.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT', 'SETTINGS_ENCRYPTION_KEY', 'SMTP_HOST', 'REGISTRATION', 'TRUST_PROXY', 'SERVER_ADMIN_EMAILS']) delete process.env[name];
const scratch = tempDir('invites-test');
process.chdir(scratch);

const { default: express } = await import('express');
const { randomUUID, createHash } = await import('node:crypto');
const { and, eq, inArray, sql } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { requireAuth, generateAccessToken } = await import('../src/middleware/auth.js');
const { policyMiddleware } = await import('../src/policy.js');
const { default: authRoutes } = await import('../src/routes/auth.js');
const { default: inviteLinkRoutes } = await import('../src/routes/invite-links.js');
const { default: inviteRoutes } = await import('../src/routes/invites.js');
const L = await import('../src/lib/attempt-limit.js');
const I = await import('../src/lib/invites.js');
const { redact } = await import('../src/lib/provider-log.js');
const { openRequestLog, pathOnly } = await import('../src/local/request-log.js');

const run = randomUUID().slice(0, 8);
const mail = (who: string) => `${who}-${run}@invites.test`;
const PASSWORD = 'made-up lösenord 1234';
const people = ['owner', 'admin', 'editor', 'viewer', 'outsider', 'other'] as const;
type Who = typeof people[number];
const ids = { ...Object.fromEntries(people.map((who) => [who, randomUUID()])) as Record<Who, string>, workspace: randomUUID() };
const session = (who: Who) => generateAccessToken({ userId: ids[who], email: mail(who) });
let base = '';
let server: http.Server | undefined;
/** Every token this file was given: none may be in a log line or an audit row. */
const tokensSeen: string[] = [];
const logged: string[] = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info };

async function call(method: string, path_: string, who: Who | string | null, body?: unknown) {
  const auth = who === null ? {} : { Authorization: `Bearer ${(people as readonly string[]).includes(who) ? session(who as Who) : who}` };
  const res = await fetch(base + '/api' + path_, {
    method,
    headers: { ...auth, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
async function invite(who: Who, body: Record<string, unknown> = { role: 'editor' }): Promise<{ id: string; token: string; json: any }> {
  const made = await call('POST', `/workspaces/${ids.workspace}/invites`, who, body);
  assert.equal(made.status, 201, made.text);
  tokensSeen.push(made.json.token);
  return { id: made.json.data.id, token: made.json.token, json: made.json };
}
const preview = (token: string) => call('POST', '/invites/preview', null, { token });
const accept = (token: string, who: Who | string) => call('POST', '/invites/accept', who, { token });
const register = (email: string, inviteToken?: string) =>
  call('POST', '/auth/register', null, { email, password: PASSWORD, name: 'Nora Nyberg', ...(inviteToken === undefined ? {} : { inviteToken }) });
const roleIn = async (userId: string) => (await db.query.workspaceMembers.findFirst({ where: and(eq(S.workspaceMembers.workspaceId, ids.workspace), eq(S.workspaceMembers.userId, userId)) }))?.role;
const accountOf = (email: string) => db.query.users.findFirst({ where: eq(S.users.email, email) });
const inviteRow = (id: string) => db.query.workspaceInvites.findFirst({ where: eq(S.workspaceInvites.id, id) });

before(async () => {
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    console[method] = (...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  }
  if (skip) return;
  await db.insert(S.users).values(people.map((who) => ({ id: ids[who], email: mail(who), passwordHash: 'x', name: `Person ${who}` })));
  await db.insert(S.workspaces).values({ id: ids.workspace, name: 'Inbjudningar AB', slug: `invites-${run}`, ownerId: ids.owner });
  await db.insert(S.workspaceMembers).values((['owner', 'admin', 'editor', 'viewer'] as const).map((who) => ({ workspaceId: ids.workspace, userId: ids[who], role: who })));
  const app = express();
  app.use(express.json());
  app.use('/api', strictBodies({ publicOnly: true }));
  app.use('/api/auth', authRoutes);
  app.use('/api/invites', inviteLinkRoutes);
  app.use('/api', requireAuth, policyMiddleware());
  app.use('/api', strictBodies());
  app.use('/api', inviteRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  Object.assign(console, realConsole);
  server?.closeAllConnections();
  server?.close();
  if (skip) return;
  const made = (await db.select({ id: S.users.id }).from(S.users).where(sql`${S.users.email} like ${`%-${run}@invites.test`}`)).map((u) => u.id);
  const all = [...new Set([...people.map((who) => ids[who]), ...made])];
  await db.delete(S.workspaceInvites).where(inArray(S.workspaceInvites.createdById, all));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, all));
  await db.delete(S.workspaces).where(inArray(S.workspaces.ownerId, all));
  await db.delete(S.users).where(inArray(S.users.id, all));
});

beforeEach(() => {
  L.forgetAllAttempts();
  for (const name of ['REGISTRATION', 'SERVER_ADMIN_EMAILS']) delete process.env[name];
  process.env.NODE_ENV = 'test';
});

// MARK: - The rules without a database

test('the token: 256 bits from the CSPRNG as base64url, never the same twice; the stored hash is its SHA-256', () => {
  const a = I.newInviteToken();
  const b = I.newInviteToken();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(a, 'base64url').length * 8, 256);
  assert.notEqual(a, b);
  assert.equal(I.inviteTokenHash(a), createHash('sha256').update(a).digest('hex'));
  assert.equal(I.inviteExpiry(new Date(0)).getTime(), 7 * 24 * 3600 * 1000, 'seven days by default');
});

test('mayGrant: only an owner or administrator, only editor or viewer, never above the maker\'s own role', () => {
  for (const maker of ['owner', 'admin']) for (const role of ['editor', 'viewer']) assert.equal(I.mayGrant(maker, role), true, `${maker} → ${role}`);
  for (const maker of ['owner', 'admin', 'editor', 'viewer']) for (const role of ['admin', 'owner']) assert.equal(I.mayGrant(maker, role), false, `${maker} → ${role}`);
  for (const maker of ['editor', 'viewer', '', null, undefined]) assert.equal(I.mayGrant(maker as any, 'viewer'), false, `${maker} may not invite`);
  assert.equal(I.mayGrant('viewer', 'editor'), false, 'a role above the maker\'s');
});

// MARK: - Making, listing, revoking

test('the owner makes an invite: 201 with the token once, only its hash stored, 7 days by default, shorter when asked', { skip }, async () => {
  const before_ = Date.now();
  const { id, token, json } = await invite('owner', { role: 'editor' });
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(json.data.role, 'editor');
  assert.equal(json.data.state, 'open');
  assert.equal(json.data.createdBy.name, 'Person owner');
  const days = (Date.parse(json.data.expiresAt) - before_) / 86_400_000;
  assert.ok(days > 6.99 && days <= 7.01, String(days));
  const row = await inviteRow(id);
  assert.equal(row!.tokenHash, createHash('sha256').update(token).digest('hex'));
  assert.ok(!Object.values(row!).some((v) => typeof v === 'string' && v.includes(token)), 'no column holds the token');
  assert.ok(!JSON.stringify(json.data).includes(token) && !JSON.stringify(json.data).includes(row!.tokenHash), 'the invite itself carries neither');

  const short = await invite('admin', { role: 'viewer', expiresInHours: 2 });
  const hours = (Date.parse(short.json.data.expiresAt) - Date.now()) / 3_600_000;
  assert.ok(hours > 1.99 && hours <= 2.01, String(hours));
  for (const expiresInHours of [0, 169, 1.5]) {
    const refused = await call('POST', `/workspaces/${ids.workspace}/invites`, 'owner', { role: 'editor', expiresInHours });
    assert.equal(refused.status, 400, `${expiresInHours}: ${refused.text}`);
  }
});

test('only the owner and administrators make invites; an editor, a viewer and an outsider are refused', { skip }, async () => {
  for (const who of ['editor', 'viewer', 'outsider'] as const) {
    for (const role of ['editor', 'viewer']) {
      const refused = await call('POST', `/workspaces/${ids.workspace}/invites`, who, { role });
      // A role that is not enough: 403. No role at all: the 404 of a workspace that does not exist.
      assert.equal(refused.status, who === 'outsider' ? 404 : 403, `${who} → ${role}: ${refused.text}`);
      assert.equal(refused.json?.token, undefined);
    }
  }
  assert.equal((await call('POST', `/workspaces/${ids.workspace}/invites`, null, { role: 'viewer' })).status, 401);
});

test('an invite never gives admin or owner, not even when the owner makes it', { skip }, async () => {
  for (const who of ['owner', 'admin'] as const) {
    for (const role of ['admin', 'owner']) {
      const refused = await call('POST', `/workspaces/${ids.workspace}/invites`, who, { role });
      assert.deepEqual([refused.status, refused.json?.code], [400, 'invite_role_not_allowed'], `${who} → ${role}`);
    }
  }
  // And the table says so too: a row cannot hold it.
  await assert.rejects(db.insert(S.workspaceInvites).values({ workspaceId: ids.workspace, tokenHash: `x-${run}`, role: 'admin', createdById: ids.owner, expiresAt: new Date(Date.now() + 1000) }));
});

test('the list has every invite of the workspace without token or hash; editors cannot read it', { skip }, async () => {
  const { id, token } = await invite('owner', { role: 'viewer', email: `Locked-${run}@Invites.test` });
  const list = await call('GET', `/workspaces/${ids.workspace}/invites`, 'admin');
  assert.equal(list.status, 200, list.text);
  const mine = list.json.data.find((i: any) => i.id === id);
  assert.equal(mine.email, `locked-${run}@invites.test`, 'stored in lower case');
  assert.equal(mine.state, 'open');
  const row = await inviteRow(id);
  for (const secret of [...tokensSeen, token, row!.tokenHash]) assert.ok(!list.text.includes(secret), 'no token, no hash');
  assert.ok(!/token/i.test(list.text), 'not even a field named token');
  assert.equal((await call('GET', `/workspaces/${ids.workspace}/invites`, 'editor')).status, 403);
  assert.equal((await call('GET', `/workspaces/${ids.workspace}/invites`, 'outsider')).status, 404, 'no role: the 404 of a workspace that does not exist');
});

test('revoking: the link then answers exactly as a made-up one; revoked twice is 404; a used one cannot be revoked', { skip }, async () => {
  const { id, token } = await invite('owner');
  assert.equal((await preview(token)).status, 200);
  assert.equal((await call('DELETE', `/workspaces/${ids.workspace}/invites/${id}`, 'editor')).status, 403);
  const revoked = await call('DELETE', `/workspaces/${ids.workspace}/invites/${id}`, 'admin');
  assert.equal(revoked.status, 200, revoked.text);
  assert.equal(revoked.json.data.state, 'revoked');
  assert.equal(revoked.json.data.revokedBy.name, 'Person admin');
  const afterRevoke = await preview(token);
  const madeUp = await preview(I.newInviteToken());
  assert.deepEqual([afterRevoke.status, afterRevoke.json], [madeUp.status, madeUp.json], 'revoked and unknown are the same answer');
  assert.deepEqual([afterRevoke.status, afterRevoke.json.code], [404, 'invite_not_found']);
  assert.equal((await register(mail('after-revoke'), token)).json?.code, 'invite_not_found');
  assert.equal(await accountOf(mail('after-revoke')), undefined);
  assert.equal((await accept(token, 'outsider')).json?.code, 'invite_not_found');
  assert.equal((await call('DELETE', `/workspaces/${ids.workspace}/invites/${id}`, 'owner')).json?.code, 'invite_not_found');
  assert.equal((await call('DELETE', `/workspaces/${ids.workspace}/invites/${randomUUID()}`, 'owner')).json?.code, 'invite_not_found');
  assert.equal((await call('DELETE', `/workspaces/${ids.workspace}/invites/not-an-id`, 'owner')).json?.code, 'invite_not_found');

  const used = await invite('owner', { role: 'viewer' });
  assert.equal((await register(mail('used-then-revoked'), used.token)).status, 201);
  assert.deepEqual((await call('DELETE', `/workspaces/${ids.workspace}/invites/${used.id}`, 'owner')).json?.code, 'invite_used');
});

test('an expired invite: 410 invite_expired for the preview, a registration and an accept; nothing is made', { skip }, async () => {
  const { id, token } = await invite('owner');
  await db.update(S.workspaceInvites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(S.workspaceInvites.id, id));
  assert.deepEqual([(await preview(token)).status, (await preview(token)).json?.code], [410, 'invite_expired']);
  const reg = await register(mail('expired'), token);
  assert.deepEqual([reg.status, reg.json?.code], [410, 'invite_expired']);
  assert.equal(await accountOf(mail('expired')), undefined);
  assert.deepEqual((await accept(token, 'outsider')).json?.code, 'invite_expired');
  assert.equal(await roleIn(ids.outsider), undefined);
  const list = await call('GET', `/workspaces/${ids.workspace}/invites`, 'owner');
  assert.equal(list.json.data.find((i: any) => i.id === id).state, 'expired');
});

// MARK: - Using a link

test('two registrations with one link at the same time: exactly one account is made, the other gets 409 invite_used', { skip }, async () => {
  const { id, token } = await invite('owner');
  const emails = Array.from({ length: 4 }, (_, i) => mail(`race-${i}`));
  const answers = await Promise.all(emails.map((email) => register(email, token)));
  const won = answers.filter((a) => a.status === 201);
  const lost = answers.filter((a) => a.status !== 201);
  assert.equal(won.length, 1, answers.map((a) => a.text).join('\n'));
  assert.ok(lost.every((a) => a.status === 409 && a.json?.code === 'invite_used'), lost.map((a) => a.text).join('\n'));
  const accounts = (await Promise.all(emails.map(accountOf))).filter(Boolean);
  assert.equal(accounts.length, 1, 'the losers\' accounts were rolled back with their claim');
  assert.equal(await roleIn(accounts[0]!.id), 'editor');
  const row = await inviteRow(id);
  assert.equal(row!.usedById, accounts[0]!.id);
  assert.ok(row!.usedAt);
});

test('two accepts with one link at the same time: one membership, the other 409 invite_used', { skip }, async () => {
  const { token } = await invite('owner', { role: 'viewer' });
  const [a, b] = await Promise.all([accept(token, 'outsider'), accept(token, 'other')]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], `${a.text}\n${b.text}`);
  assert.equal([a, b].find((x) => x.status === 409)!.json.code, 'invite_used');
  const roles = [await roleIn(ids.outsider), await roleIn(ids.other)];
  assert.equal(roles.filter((r) => r === 'viewer').length, 1);
  assert.equal(roles.filter((r) => r === undefined).length, 1);
  // Put things back for the tests after this one.
  await db.delete(S.workspaceMembers).where(and(eq(S.workspaceMembers.workspaceId, ids.workspace), inArray(S.workspaceMembers.userId, [ids.outsider, ids.other])));
});

test('closed registration: an invite link still makes the account and its membership; without one 403; a made-up token never tells which addresses exist', { skip }, async () => {
  process.env.NODE_ENV = 'production'; // closed by default
  const { token } = await invite('owner', { role: 'viewer' });
  const look = await preview(token);
  assert.equal(look.status, 200, look.text);
  assert.deepEqual(look.json.data, {
    workspace: { id: ids.workspace, name: 'Inbjudningar AB' }, role: 'viewer', invitedBy: { name: 'Person owner' },
    expiresAt: look.json.data.expiresAt, email: null,
  });
  assert.equal((await register(mail('closed-no-invite'))).json?.code, 'registration_closed');
  const made = await register(mail('closed-invited'), token);
  assert.equal(made.status, 201, made.text);
  assert.deepEqual(made.json.invite.workspace, { id: ids.workspace, name: 'Inbjudningar AB' });
  assert.equal(made.json.invite.role, 'viewer');
  assert.ok(made.json.tokens.accessToken);
  const account = await accountOf(mail('closed-invited'));
  assert.equal(await roleIn(account!.id), 'viewer');
  const own = await db.query.workspaces.findFirst({ where: eq(S.workspaces.ownerId, account!.id) });
  assert.ok(own, 'the account has its own workspace as every account does');
  assert.equal((await register(mail('closed-again'), token)).json?.code, 'invite_used');

  // A made-up token with an address that has an account: 404, never 409 email_taken.
  const probe = await register(mail('owner'), I.newInviteToken());
  assert.deepEqual([probe.status, probe.json?.code], [404, 'invite_not_found']);
  const fresh = await invite('owner');
  const taken = await register(mail('owner'), fresh.token);
  assert.deepEqual([taken.status, taken.json?.code], [409, 'email_taken'], 'with a working link it may say so');
  assert.equal((await preview(fresh.token)).status, 200, 'and the link is still unused');
});

test('the whole way of one invite, as a manual trial did it (agents never do it, so the suite does): closed registration, an editor invite locked to one address, the account made with it signs in, the list says used and by whom, and the link is spent', { skip }, async () => {
  process.env.NODE_ENV = 'production'; // registration closed by default
  const invited = mail('whole-way');
  const { id, token } = await invite('owner', { role: 'editor', email: invited });
  assert.equal((await preview(token)).status, 200);
  const other = await register(mail('whole-way-other'), token);
  assert.deepEqual([other.status, other.json?.code], [403, 'invite_email_mismatch'], 'another address cannot use a locked link');
  const made = await register(invited, token);
  assert.equal(made.status, 201, made.text);
  assert.equal(made.json.invite.role, 'editor');
  const account = await accountOf(invited);
  assert.equal(await roleIn(account!.id), 'editor');
  // It signs in with its own password, with registration still closed.
  const login = await call('POST', '/auth/login', null, { email: invited, password: PASSWORD });
  assert.equal(login.status, 200, login.text);
  assert.ok(login.json.tokens.accessToken && login.json.tokens.refreshToken);
  assert.equal(login.json.user.email, invited);
  const wrong = await call('POST', '/auth/login', null, { email: invited, password: PASSWORD + '!' });
  assert.deepEqual([wrong.status, wrong.json?.code], [401, 'invalid_credentials']);
  // The owner's list: used, by that account, and still no token in it.
  const list = await call('GET', `/workspaces/${ids.workspace}/invites`, 'owner');
  const row = list.json.data.find((i: any) => i.id === id);
  assert.equal(row.state, 'used');
  assert.deepEqual(row.usedBy, { id: account!.id, name: 'Nora Nyberg' });
  assert.ok(!list.text.includes(token));
  // Spent: a second registration with it makes nothing.
  const again = await register(mail('whole-way-again'), token);
  assert.deepEqual([again.status, again.json?.code], [409, 'invite_used']);
  assert.equal(await accountOf(mail('whole-way-again')), undefined);
});

test('a locked address: only that address, in any case of letters, both when registering and when accepting', { skip }, async () => {
  const locked = await invite('owner', { role: 'editor', email: mail('locked-in').toUpperCase() });
  assert.equal((await preview(locked.token)).json.data.email, mail('locked-in'));
  const wrong = await register(mail('someone-else'), locked.token);
  assert.deepEqual([wrong.status, wrong.json?.code], [403, 'invite_email_mismatch']);
  assert.equal(await accountOf(mail('someone-else')), undefined, 'nothing made');
  const right = await register(`  ${mail('Locked-In')}`, locked.token);
  assert.equal(right.status, 201, right.text);
  assert.equal(await roleIn(right.json.user.id), 'editor');

  const forOther = await invite('owner', { role: 'viewer', email: mail('not-outsider') });
  const refused = await accept(forOther.token, 'outsider');
  assert.deepEqual([refused.status, refused.json?.code], [403, 'invite_email_mismatch']);
  assert.equal(await roleIn(ids.outsider), undefined);
  assert.equal((await preview(forOther.token)).status, 200, 'still unused');
  const forOutsider = await invite('owner', { role: 'viewer', email: mail('OUTSIDER') });
  assert.equal((await accept(forOutsider.token, 'outsider')).status, 200);
  assert.equal(await roleIn(ids.outsider), 'viewer');
  await db.delete(S.workspaceMembers).where(and(eq(S.workspaceMembers.workspaceId, ids.workspace), eq(S.workspaceMembers.userId, ids.outsider)));
});

test('an address in SERVER_ADMIN_EMAILS is never registered, also not with a working invite link', { skip }, async () => {
  process.env.SERVER_ADMIN_EMAILS = mail('server-admin');
  const { token } = await invite('owner');
  for (const email of [mail('server-admin'), mail('SERVER-ADMIN')]) {
    const refused = await register(email, token);
    assert.deepEqual([refused.status, refused.json?.code], [403, 'email_reserved'], refused.text);
  }
  assert.equal(await accountOf(mail('server-admin')), undefined);
  assert.equal((await preview(token)).status, 200, 'the link was not used up');
  process.env.REGISTRATION = 'closed';
  assert.equal((await register(mail('server-admin'), token)).json?.code, 'email_reserved');
});

test('accept: a signed-in account joins with the invite\'s role; twice is 409 invite_used; a member already is 409 already_member; no session is 401', { skip }, async () => {
  const { token } = await invite('admin', { role: 'editor' });
  assert.equal((await accept(token, null as any)).status, 401);
  const joined = await accept(token, 'other');
  assert.equal(joined.status, 200, joined.text);
  assert.deepEqual(joined.json.data.workspace, { id: ids.workspace, name: 'Inbjudningar AB' });
  assert.equal(joined.json.data.role, 'editor');
  assert.equal(await roleIn(ids.other), 'editor');
  assert.deepEqual((await accept(token, 'outsider')).json?.code, 'invite_used');
  const second = await invite('owner', { role: 'viewer' });
  const member = await accept(second.token, 'editor');
  assert.deepEqual([member.status, member.json?.code], [409, 'already_member']);
  assert.equal(await roleIn(ids.editor), 'editor', 'the role was not changed');
  assert.equal((await preview(second.token)).status, 200, 'and the link is still unused');
  await db.delete(S.workspaceMembers).where(and(eq(S.workspaceMembers.workspaceId, ids.workspace), eq(S.workspaceMembers.userId, ids.other)));
});

test('a link whose maker is no longer the owner or an administrator does not work', { skip }, async () => {
  const { token } = await invite('admin', { role: 'editor' });
  await db.update(S.workspaceMembers).set({ role: 'editor' }).where(and(eq(S.workspaceMembers.workspaceId, ids.workspace), eq(S.workspaceMembers.userId, ids.admin)));
  try {
    assert.equal((await preview(token)).json?.code, 'invite_not_found');
    assert.equal((await accept(token, 'outsider')).json?.code, 'invite_not_found');
    assert.equal(await roleIn(ids.outsider), undefined);
  } finally {
    await db.update(S.workspaceMembers).set({ role: 'admin' }).where(and(eq(S.workspaceMembers.workspaceId, ids.workspace), eq(S.workspaceMembers.userId, ids.admin)));
  }
  assert.equal((await preview(token)).status, 200);
});

test('looking at and accepting links are limited like registration: 20 an hour from one sender, then 429 with Retry-After', { skip }, async () => {
  for (let i = 0; i < 20; i += 1) assert.equal((await preview(I.newInviteToken())).status, 404);
  const limited = await preview(I.newInviteToken());
  assert.deepEqual([limited.status, limited.json?.code], [429, 'too_many_attempts']);
  assert.ok(limited.json.retryAfterSeconds > 3500);
  assert.equal((await accept(I.newInviteToken(), 'outsider')).status, 429, 'the same sender');
  L.forgetAllAttempts();
  for (let i = 0; i < 10; i += 1) assert.equal((await accept(I.newInviteToken(), 'outsider')).status, 404);
  assert.equal((await accept(I.newInviteToken(), 'outsider')).status, 429, '10 an hour for one account');
});

test('the preview has the same limit as accept: one count per sender for both, used up from either side, the same 429', { skip }, async () => {
  // Accept first: 20 from one sender (two accounts, so the per-account 10 is not what stops it).
  for (let i = 0; i < 10; i += 1) assert.equal((await accept(I.newInviteToken(), 'outsider')).status, 404);
  for (let i = 0; i < 10; i += 1) assert.equal((await accept(I.newInviteToken(), 'other')).status, 404);
  const fromAccept = await accept(I.newInviteToken(), 'viewer');
  const previewAfter = await preview(I.newInviteToken());
  assert.deepEqual([fromAccept.status, previewAfter.status], [429, 429], 'the preview counts with accept');
  // The same answer: code, words and how long to wait.
  assert.equal(previewAfter.json?.code, 'too_many_attempts');
  assert.equal(previewAfter.json?.error, fromAccept.json?.error);
  assert.ok(previewAfter.json.retryAfterSeconds > 3500 && fromAccept.json.retryAfterSeconds > 3500);
  // From the other side: 20 previews alone are the whole limit, as 20 accepts were.
  L.forgetAllAttempts();
  for (let i = 0; i < 20; i += 1) assert.equal((await preview(I.newInviteToken())).status, 404, `preview ${i + 1}`);
  assert.equal((await preview(I.newInviteToken())).status, 429);
  assert.equal(L.BUCKETS.inviteSender.max, 20);
  assert.equal(L.BUCKETS.inviteSender.windowMs, 60 * 60_000);
});

// MARK: - Logs

test('the audit log says who made, used and revoked an invite and when, never the token, its hash or the locked address', { skip }, async () => {
  const { id, token } = await invite('owner', { role: 'viewer', email: mail('audited') });
  const made = await register(mail('audited'), token);
  assert.equal(made.status, 201);
  const second = await invite('admin');
  await call('DELETE', `/workspaces/${ids.workspace}/invites/${second.id}`, 'owner');
  const rows = await db.select().from(S.activityLog).where(and(eq(S.activityLog.workspaceId, ids.workspace), eq(S.activityLog.targetType, 'invite')));
  const of = (inviteId: string, action: string) => rows.filter((r) => r.targetId === inviteId && r.action === action);
  assert.deepEqual(of(id, 'invite.created').map((r) => r.userId), [ids.owner]);
  assert.deepEqual(of(id, 'invite.used').map((r) => r.userId), [made.json.user.id]);
  assert.equal((of(id, 'invite.used')[0].metadata as any).createdById, ids.owner);
  assert.deepEqual(of(second.id, 'invite.created').map((r) => r.userId), [ids.admin]);
  assert.deepEqual(of(second.id, 'invite.revoked').map((r) => r.userId), [ids.owner]);
  assert.ok(rows.every((r) => r.createdAt instanceof Date));
  const hashes = (await db.select({ h: S.workspaceInvites.tokenHash }).from(S.workspaceInvites).where(eq(S.workspaceInvites.workspaceId, ids.workspace))).map((r) => r.h);
  const text = JSON.stringify(rows);
  for (const secret of [...tokensSeen, ...hashes]) assert.ok(!text.includes(secret), 'no token and no hash in the audit log');
  assert.ok(!text.includes(mail('audited')), 'no locked address');
});

test('no token in any line this process logged, in the request log or in a redacted link', { skip }, async () => {
  // Errors on the way too: a made-up token, a malformed body.
  await preview('x'.repeat(500));
  await register(mail('bad-body'), 'y'.repeat(300));
  assert.ok(tokensSeen.length > 10);
  const all = logged.join('\n');
  for (const token of tokensSeen) assert.ok(!all.includes(token), 'a token was logged');

  const link = `flimmer://invite?server=https%3A%2F%2Fflimmer.example.com&token=${tokensSeen[0]}`;
  assert.equal(redact(`opening ${link}`), 'opening flimmer://invite/…');
  assert.ok(!redact(`/invite?server=x&token=${tokensSeen[0]}`).includes(tokensSeen[0]));
  assert.ok(!redact(JSON.stringify({ inviteToken: tokensSeen[0], token: tokensSeen[1] })).includes(tokensSeen[0]));

  const dir = path.join(scratch, 'request-log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'debug-requests'), '');
  const log = openRequestLog(dir)!;
  log(['POST', pathOnly(`/api/invites/preview?token=${tokensSeen[0]}`), 200]);
  const line = fs.readFileSync(path.join(dir, 'requests.log'), 'utf8');
  assert.match(line, /POST \/api\/invites\/preview 200/);
  assert.ok(!line.includes(tokensSeen[0]), 'the query string is not in the request log');
});
