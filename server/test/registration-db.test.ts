/**
 * WHO MAY MAKE AN ACCOUNT, AND HOW OFTEN THE ACCOUNT ROUTES MAY BE TRIED, through
 * the real routers on a test database:
 *
 *  - REGISTRATION: closed by default with NODE_ENV=production (403 `registration_closed`),
 *    open by default otherwise, `open`/`closed` say so, anything else is refused at start;
 *  - an address in SERVER_ADMIN_EMAILS is never registered through the API (403
 *    `email_reserved`), in any case of letters, open registration or not;
 *  - an address is stored in lower case and found in any case, also an older row stored with
 *    capitals;
 *  - register, login and refresh are limited per sender and per address from that sender: 429
 *    `too_many_attempts` with `retryAfterSeconds` and the `Retry-After` header; a window that
 *    has passed lets the next attempt through (nobody locks someone else out: over
 *    every sender an address only gets a growing delay, a right password clears its own
 *    address and sender, and an address without an account is answered as one with);
 *  - the sender is the connection's address unless TRUST_PROXY names the proxy: then the
 *    address in X-Forwarded-For; `TRUST_PROXY=true` is refused;
 *  - `npm run user:create` makes an account on the server (built to dist/), reads the password
 *    without echo and never from the command line, and makes the administrator only with
 *    --server-admin for an address in SERVER_ADMIN_EMAILS.
 *
 * Every address, name and password is MADE UP. Needs a SEPARATE test database (never `videoproducer`).
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

const SECRETS = { JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64) };
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  ...SECRETS,
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT', 'SETTINGS_ENCRYPTION_KEY', 'SMTP_HOST', 'REGISTRATION', 'TRUST_PROXY', 'SERVER_ADMIN_EMAILS']) delete process.env[name];
const SERVER = path.resolve(import.meta.dirname, '..');
process.chdir(tempDir('registration-test'));

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { inArray, sql } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: authRoutes } = await import('../src/routes/auth.js');
const { generateRefreshToken } = await import('../src/middleware/auth.js');
const L = await import('../src/lib/attempt-limit.js');
const { registrationSetting, registrationOpen, normalizeEmail } = await import('../src/lib/registration.js');
const { trustProxySetting, applyTrustProxy } = await import('../src/lib/trust-proxy.js');
const { checkEnv } = await import('../src/lib/env-check.js');
const { parseUserCreateArgs, readSecret, InputCancelled } = await import('../src/cli/user-create-input.js');

const run = randomUUID().slice(0, 8);
const mail = (who: string) => `${who}-${run}@registration.test`;
const PASSWORD = 'made-up lösenord 1234';
let direct = '';
let proxied = '';
const servers: http.Server[] = [];

async function listen(trustProxy: string | undefined): Promise<string> {
  const app = express();
  applyTrustProxy(app, trustProxy === undefined ? {} : { TRUST_PROXY: trustProxy });
  app.use(express.json());
  app.use('/api', strictBodies({ publicOnly: true }));
  app.use('/api/auth', authRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function call(base: string, path_: string, body: unknown, from?: string) {
  const res = await fetch(`${base}/api/auth${path_}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(from ? { 'X-Forwarded-For': from } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, retryAfter: res.headers.get('retry-after') };
}
const register = (base: string, email: string, from?: string, extra: Record<string, unknown> = {}) =>
  call(base, '/register', { email, password: PASSWORD, name: 'Nora Nyberg', ...extra }, from);
const login = (base: string, email: string, password: string, from?: string) => call(base, '/login', { email, password }, from);
const userRows = () => db.select().from(S.users).where(sql`lower(${S.users.email}) like ${`%-${run}@registration.test`}`);

before(async () => {
  if (skip) return;
  direct = await listen(undefined);
  proxied = await listen('loopback');
});
after(async () => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  if (skip) return;
  const ids = (await userRows()).map((u) => u.id);
  if (ids.length) {
    await db.delete(S.workspaces).where(inArray(S.workspaces.ownerId, ids));
    await db.delete(S.users).where(inArray(S.users.id, ids));
  }
});
beforeEach(() => {
  L.forgetAllAttempts();
  for (const name of ['REGISTRATION', 'SERVER_ADMIN_EMAILS']) delete process.env[name];
  process.env.NODE_ENV = 'test';
});

// MARK: - The setting

test('REGISTRATION: closed by default with NODE_ENV=production, open otherwise; open and closed say so; anything else is refused at start', () => {
  assert.equal(registrationSetting({ NODE_ENV: 'production' }), 'closed');
  assert.equal(registrationSetting({ NODE_ENV: 'production', REGISTRATION: '' }), 'closed');
  assert.equal(registrationSetting({ NODE_ENV: 'production', REGISTRATION: 'open' }), 'open');
  assert.equal(registrationSetting({ NODE_ENV: 'production', REGISTRATION: ' Open ' }), 'open');
  for (const NODE_ENV of ['development', 'test', undefined]) {
    assert.equal(registrationSetting({ NODE_ENV }), 'open', String(NODE_ENV));
    assert.equal(registrationSetting({ NODE_ENV, REGISTRATION: 'closed' }), 'closed');
  }
  assert.equal(registrationSetting({ REGISTRATION: 'yes' }), null);
  assert.equal(registrationOpen({ REGISTRATION: 'yes' }), false, 'a value that is not understood never opens it');
  const valid = { DATABASE_URL: 'postgresql://u:p@localhost/db', ...SECRETS, SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64) };
  assert.deepEqual(checkEnv({ ...valid, REGISTRATION: 'open' }).errors, []);
  assert.deepEqual(checkEnv({ ...valid, REGISTRATION: 'closed' }).errors, []);
  assert.match(checkEnv({ ...valid, REGISTRATION: 'sometimes' }).errors.join('\n'), /^REGISTRATION must be "open" or "closed"/m);
});

test('the address is stored in lower case, without spaces', () => {
  assert.equal(normalizeEmail('  Nora.Nyberg@Example.COM '), 'nora.nyberg@example.com');
});

// MARK: - Registration

test('closed registration answers 403 registration_closed and makes nothing; open makes the account', { skip }, async () => {
  process.env.NODE_ENV = 'production';
  const closed = await register(direct, mail('closed'));
  assert.deepEqual([closed.status, closed.json?.code], [403, 'registration_closed'], closed.text);
  process.env.REGISTRATION = 'closed';
  process.env.NODE_ENV = 'test';
  assert.equal((await register(direct, mail('closed'))).json?.code, 'registration_closed');
  assert.equal((await userRows()).filter((u) => u.email === mail('closed')).length, 0);

  process.env.REGISTRATION = 'open';
  process.env.NODE_ENV = 'production';
  const made = await register(direct, mail('open'));
  assert.equal(made.status, 201, made.text);
  assert.equal(made.json.user.email, mail('open'));
});

test('an address in SERVER_ADMIN_EMAILS is never registered through the API, in any case of letters', { skip }, async () => {
  process.env.SERVER_ADMIN_EMAILS = `someone-else@registration.test, ${mail('admin').toUpperCase()}`;
  for (const email of [mail('admin'), mail('admin').toUpperCase(), `  ${mail('Admin')}`]) {
    const refused = await register(direct, email);
    assert.deepEqual([refused.status, refused.json?.code], [403, 'email_reserved'], `${email}: ${refused.text}`);
  }
  assert.equal((await userRows()).filter((u) => u.email === mail('admin')).length, 0);
  // Closed registration says closed first: nothing about the address.
  process.env.REGISTRATION = 'closed';
  assert.equal((await register(direct, mail('admin'))).json?.code, 'registration_closed');
});

test('an address is stored in lower case and found in any case; an older row with capitals is found too', { skip }, async () => {
  const made = await register(direct, `  ${mail('Mixed').replace('registration', 'Registration')}`);
  assert.equal(made.status, 201, made.text);
  assert.equal(made.json.user.email, mail('mixed'));
  const again = await register(direct, mail('MIXED'));
  assert.deepEqual([again.status, again.json?.code], [409, 'email_taken']);
  assert.equal((await login(direct, mail('MiXeD'), PASSWORD)).status, 200);

  // A row from before (stored as it was typed).
  const { default: bcrypt } = await import('bcrypt');
  await db.insert(S.users).values({ email: `Old-${run}@Registration.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), name: 'Old' });
  assert.equal((await login(direct, mail('old'), PASSWORD)).status, 200, 'found in lower case');
  assert.deepEqual((await register(direct, mail('old'))).json?.code, 'email_taken', 'not made twice');
});

// MARK: - Limits

test('register: twenty attempts an hour from one sender, ten for one address from one sender, then 429 with Retry-After; over every sender a delay', { skip }, async () => {
  process.env.REGISTRATION = 'closed'; // counted before anything else: nothing is made meanwhile
  for (let i = 0; i < 20; i += 1) assert.equal((await register(direct, mail(`r${i}`))).status, 403);
  const limited = await register(direct, mail('r20'));
  assert.deepEqual([limited.status, limited.json?.code], [429, 'too_many_attempts'], limited.text);
  assert.ok(limited.json.retryAfterSeconds > 3500 && limited.json.retryAfterSeconds <= 3600, String(limited.json.retryAfterSeconds));
  assert.equal(limited.retryAfter, String(limited.json.retryAfterSeconds));

  // Per address from one sender, behind a trusted proxy.
  L.forgetAllAttempts();
  for (let i = 0; i < 10; i += 1) assert.equal((await register(proxied, mail('one'), '198.51.100.1')).status, 403);
  const perAddress = await register(proxied, mail('ONE'), '198.51.100.1');
  assert.equal(perAddress.status, 429, 'the same address in other letters is the same address');
  assert.ok(Number(perAddress.retryAfter) > 0);
  assert.equal((await register(proxied, mail('two'), '198.51.100.1')).status, 403, 'another address from that sender is not limited');
  assert.equal((await register(proxied, mail('one'), '198.51.100.2')).status, 403, 'nor that address from another sender: nobody blocks it for someone else');

  // Over every sender: past a hundred an hour for one address a growing delay, never a refusal.
  L.forgetAllAttempts();
  for (let i = 0; i < 104; i += 1) L.countAttempt([[L.BUCKETS.registerAddress, mail('wanted')]]);
  const started = Date.now();
  const late = await register(proxied, mail('wanted'), '198.51.100.3');
  assert.equal(late.status, 403, 'answered, not refused');
  assert.ok(Date.now() - started >= 450, `held back ${Date.now() - started} ms`);
});

test('login: twenty wrong for one address from one sender, fifty from a sender; then even the right password waits', { skip }, async () => {
  assert.equal((await register(direct, mail('login'))).status, 201);
  L.forgetAllAttempts();
  // Nineteen counted directly (each HTTP round trip is a bcrypt comparison), the twentieth sent.
  for (let i = 0; i < 19; i += 1) L.countAttempt([[L.BUCKETS.loginPair, `127.0.0.1|${mail('login')}`]]);
  assert.equal((await login(direct, mail('login'), 'wrong password')).status, 401);
  const locked = await login(direct, mail('login'), PASSWORD);
  assert.deepEqual([locked.status, locked.json?.code], [429, 'too_many_attempts'], 'the right password too, from that sender');
  assert.ok(Number(locked.retryAfter) > 800 && Number(locked.retryAfter) <= 900, String(locked.retryAfter));
  assert.equal(locked.json.retryAfterSeconds, Number(locked.retryAfter));

  // Per sender for many addresses: fifty wrong ones (addresses that have no account).
  L.forgetAllAttempts();
  for (let i = 0; i < 49; i += 1) L.countAttempt([[L.BUCKETS.loginSender, '127.0.0.1']]);
  assert.equal((await login(direct, mail('nobody'), 'x')).status, 401);
  const sender = await login(direct, mail('login'), PASSWORD);
  assert.equal(sender.status, 429, 'the sender is limited for every address');
});

test('one sender\'s wrong attempts never lock an address for another sender', { skip }, async () => {
  assert.equal((await register(direct, mail('victim'))).status, 201);
  L.forgetAllAttempts();
  for (let i = 0; i < 19; i += 1) L.countAttempt([[L.BUCKETS.loginPair, `203.0.113.66|${mail('victim')}`]]);
  assert.equal((await login(proxied, mail('victim'), 'guess', '203.0.113.66')).status, 401);
  assert.equal((await login(proxied, mail('victim'), 'guess', '203.0.113.66')).status, 429, 'the guessing sender is stopped');
  const owner = await login(proxied, mail('victim'), PASSWORD, '198.51.100.7');
  assert.equal(owner.status, 200, 'the owner, from their own sender, signs in');
  assert.equal((await login(proxied, mail('VICTIM'), 'typo', '198.51.100.7')).status, 401, 'and has a count of their own');
});

test('over every sender an address gets a growing delay, never a refusal, also for the right password', { skip }, async () => {
  assert.equal((await register(direct, mail('popular'))).status, 201);
  L.forgetAllAttempts();
  const address = [L.BUCKETS.loginAddress, mail('popular')] as const;
  // 200 wrong ones from as many senders (counted directly: the HTTP round trips add nothing here).
  for (let i = 0; i < 200; i += 1) L.countAttempt([address]);
  assert.equal(L.waitFor([address]), 0, 'a soft count never refuses');
  assert.equal(L.delayFor([address]), 100, 'one over: one step');
  for (let i = 0; i < 9; i += 1) L.countAttempt([address]);
  assert.equal(L.delayFor([address]), 1000, 'ten over: ten steps');
  for (let i = 0; i < 1000; i += 1) L.countAttempt([address]);
  assert.equal(L.delayFor([address]), 10_000, 'at most ten seconds');
  L.forgetAllAttempts();
  for (let i = 0; i < 205; i += 1) L.countAttempt([address]);
  const started = Date.now();
  const right = await login(proxied, mail('popular'), PASSWORD, '198.51.100.8');
  const took = Date.now() - started;
  assert.equal(right.status, 200, 'the right password gets in, later');
  assert.ok(took >= 550, `held back ${took} ms`);
  const wrong = await login(proxied, mail('popular'), 'guess', '198.51.100.9');
  assert.equal(wrong.status, 401, 'a wrong one is a wrong one, not a refusal');
  // A test server allows a hundred times as many before the delay starts.
  assert.equal(L.delayFor([address], Date.now(), true), 0);
});

test('a right password from a sender starts that address and sender from nothing, and only that', { skip }, async () => {
  assert.equal((await register(direct, mail('reset'))).status, 201);
  L.forgetAllAttempts();
  const pair = (from: string) => [L.BUCKETS.loginPair, `${from}|${mail('reset')}`] as const;
  for (let i = 0; i < 19; i += 1) L.countAttempt([pair('198.51.100.20'), pair('198.51.100.21')]);
  assert.equal((await login(proxied, mail('reset'), PASSWORD, '198.51.100.20')).status, 200);
  assert.equal(L.waitFor([pair('198.51.100.20')]), 0);
  for (let i = 0; i < 19; i += 1) L.countAttempt([pair('198.51.100.20')]);
  assert.equal((await login(proxied, mail('reset'), 'wrong password', '198.51.100.20')).status, 401, 'counted from nothing again: the twentieth is still let through');
  assert.equal((await login(proxied, mail('reset'), 'wrong password', '198.51.100.21')).status, 401);
  assert.equal((await login(proxied, mail('reset'), PASSWORD, '198.51.100.21')).status, 429, 'the other sender\'s count was not cleared');
});

test('an address with an account and one without get the same answer: status, text, and about the time', { skip }, async () => {
  assert.equal((await register(direct, mail('exists'))).status, 201);
  L.forgetAllAttempts();
  const timed = async (email: string, from: string) => {
    const started = process.hrtime.bigint();
    const answer = await login(proxied, email, 'wrong password', from);
    return { answer, ms: Number(process.hrtime.bigint() - started) / 1e6 };
  };
  await timed(mail('warm-up'), '198.51.100.30'); // the stand-in hash is made once
  const known: number[] = [];
  const unknown: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const k = await timed(mail('exists'), `198.51.100.${40 + i}`);
    const u = await timed(mail(`does-not-exist-${i}`), `198.51.100.${50 + i}`);
    assert.deepEqual([u.answer.status, u.answer.text], [k.answer.status, k.answer.text], 'the same status and words');
    known.push(k.ms); unknown.push(u.ms);
  }
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const [mk, mu] = [median(known), median(unknown)];
  assert.ok(mk > 50, `a real bcrypt comparison takes time (${mk} ms)`);
  assert.ok(mu > mk * 0.5 && mu < mk * 2, `about the same time: known ${mk} ms, unknown ${mu} ms`);
  // And the limits answer alike: twenty wrong from one sender for each.
  L.forgetAllAttempts();
  for (let i = 0; i < 20; i += 1) L.countAttempt([[L.BUCKETS.loginPair, `198.51.100.60|${mail('exists')}`], [L.BUCKETS.loginPair, `198.51.100.61|${mail('ghost')}`]]);
  const a = await login(proxied, mail('exists'), 'x', '198.51.100.60');
  const b = await login(proxied, mail('ghost'), 'x', '198.51.100.61');
  assert.deepEqual([a.status, a.json?.code, a.json?.error], [b.status, b.json?.code, b.json?.error]);
  assert.equal(a.status, 429);
});

test('refresh: invalid tokens twenty from a sender, a valid token thirty per account, then 429 with Retry-After', { skip }, async () => {
  const made = await register(direct, mail('refresh'));
  assert.equal(made.status, 201);
  L.forgetAllAttempts();
  for (let i = 0; i < 20; i += 1) assert.equal((await call(direct, '/refresh', { refreshToken: `forged.${i}.token` })).status, 401);
  const forged = await call(direct, '/refresh', { refreshToken: made.json.tokens.refreshToken });
  assert.deepEqual([forged.status, forged.json?.code], [429, 'too_many_attempts']);
  assert.ok(Number(forged.retryAfter) > 0);

  L.forgetAllAttempts();
  const token = generateRefreshToken({ userId: made.json.user.id, email: made.json.user.email });
  for (let i = 0; i < 30; i += 1) assert.equal((await call(proxied, '/refresh', { refreshToken: token }, `192.0.2.${i + 1}`)).status, 200);
  const account = await call(proxied, '/refresh', { refreshToken: token }, '192.0.2.250');
  assert.equal(account.status, 429, 'per account, from every sender');
  assert.ok(Number(account.retryAfter) > 0);
});

test('a window that has passed lets the next attempt through; the counts are per bucket', () => {
  L.forgetAllAttempts();
  const entry = [L.BUCKETS.loginPair, 'x'] as const;
  const start = 1_000_000;
  for (let i = 0; i < 20; i += 1) L.countAttempt([entry], start);
  assert.equal(L.waitFor([entry], start + 1000), 899);
  assert.equal(L.waitFor([[L.BUCKETS.loginAddress, 'x']], start + 1000), 0);
  assert.equal(L.waitFor([entry], start + 15 * 60 * 1000), 0);
  // A test server (FLIMMER_TEST_SERVER=1, the app's E2E scripts) allows a hundred times as many.
  for (let i = 0; i < 20; i += 1) L.countAttempt([entry], start);
  assert.equal(L.waitFor([entry], start + 1000, true), 0);
  for (let i = 0; i < 20 * 99; i += 1) L.countAttempt([entry], start);
  assert.equal(L.waitFor([entry], start + 1000, true), 899);
  // A soft count's delay also ends with its window.
  const soft = [L.BUCKETS.loginAddress, 'y'] as const;
  for (let i = 0; i < 201; i += 1) L.countAttempt([soft], start);
  assert.equal(L.delayFor([soft], start + 1000), 200);
  assert.equal(L.delayFor([soft], start + 15 * 60 * 1000), 0);
});

// MARK: - The sender behind a proxy

test('without TRUST_PROXY every X-Forwarded-For is ignored: behind a proxy all clients are one sender', { skip }, async () => {
  // Twenty wrong ones for one address from one sender fill that pair (lib/attempt-limit.ts):
  // nineteen counted directly, the twentieth sent with a header that names another sender.
  for (let i = 0; i < 19; i += 1) L.countAttempt([[L.BUCKETS.loginPair, `127.0.0.1|${mail('nobody')}`]]);
  assert.equal((await login(direct, mail('nobody'), 'x', '198.51.100.1')).status, 401);
  assert.equal((await login(direct, mail('nobody'), 'x', '198.51.100.77')).status, 429, 'the header chose no new sender');
  L.forgetAllAttempts();
  for (let i = 0; i < 19; i += 1) L.countAttempt([[L.BUCKETS.loginPair, `198.51.100.1|${mail('nobody')}`]]);
  assert.equal((await login(proxied, mail('nobody'), 'x', '198.51.100.1')).status, 401);
  assert.equal((await login(proxied, mail('nobody'), 'x', '198.51.100.1')).status, 429, 'the sender the proxy names is counted');
  assert.equal((await login(proxied, mail('nobody'), 'x', '198.51.100.77')).status, 401, 'with TRUST_PROXY=loopback each is its own sender');
});

test('TRUST_PROXY takes none, loopback, addresses, ranges and a number of hops; true and nonsense are refused', () => {
  assert.deepEqual(trustProxySetting({}), { value: false, chosen: false });
  assert.deepEqual(trustProxySetting({ TRUST_PROXY: '' }), { value: false, chosen: false });
  assert.deepEqual(trustProxySetting({ TRUST_PROXY: 'none' }), { value: false, chosen: true });
  assert.deepEqual(trustProxySetting({ TRUST_PROXY: ' NONE ' }), { value: false, chosen: true });
  assert.deepEqual(trustProxySetting({ TRUST_PROXY: 'false' }), { value: false, chosen: true });
  assert.deepEqual(trustProxySetting({ TRUST_PROXY: 'loopback' }), { value: ['loopback'], chosen: true });
  assert.deepEqual(trustProxySetting({ TRUST_PROXY: ' loopback, 172.18.0.0/16 ,fd00::/8, 10.0.0.5' }), { value: ['loopback', '172.18.0.0/16', 'fd00::/8', '10.0.0.5'], chosen: true });
  assert.deepEqual(trustProxySetting({ TRUST_PROXY: '1' }), { value: 1, chosen: true });
  for (const bad of ['true', 'TRUE', 'proxy.example.com', '10.0.0.0/33', '10.0.0.1/8/1', ',', 'none, loopback']) {
    const { value, error } = trustProxySetting({ TRUST_PROXY: bad });
    assert.equal(value, false, bad);
    assert.match(error ?? '', /^TRUST_PROXY/, bad);
    assert.ok(!error!.includes('proxy.example.com'), 'the value is not repeated');
  }
  const valid = { DATABASE_URL: 'postgresql://u:p@localhost/db', ...SECRETS, SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64) };
  assert.equal(checkEnv({ ...valid, TRUST_PROXY: 'true' }).errors.length, 1);
});

test('production on the loopback must choose TRUST_PROXY: unset refuses to start, loopback and none start', () => {
  const valid = { DATABASE_URL: 'postgresql://u:p@localhost/db', ...SECRETS, SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64), MEDIA_SIGNING_SECRET: 'd'.repeat(64), NODE_ENV: 'production' };
  for (const HOST of ['127.0.0.1', '::1', 'localhost']) {
    for (const unset of [{}, { TRUST_PROXY: '' }, { TRUST_PROXY: '  ' }]) {
      const refused = checkEnv({ ...valid, HOST, ...unset });
      assert.deepEqual(refused.errors, [`HOST=${HOST} and TRUST_PROXY is not set: behind a proxy? set TRUST_PROXY=loopback; no proxy? set TRUST_PROXY=none`], HOST);
    }
    for (const TRUST_PROXY of ['loopback', 'none', '10.0.0.5', '1']) {
      const started = checkEnv({ ...valid, HOST, TRUST_PROXY });
      assert.deepEqual([started.errors, started.warnings], [[], []], `${HOST} ${TRUST_PROXY}`);
    }
  }
  // Not production, not on the loopback (HOST unset or 0.0.0.0: reached directly), or local mode: nothing to choose.
  assert.deepEqual(checkEnv({ ...valid, NODE_ENV: 'development', HOST: '127.0.0.1' }).errors, []);
  assert.deepEqual(checkEnv({ ...valid }).errors, []);
  assert.deepEqual(checkEnv({ ...valid, HOST: '0.0.0.0' }).errors, []);
  assert.deepEqual(checkEnv({ ...valid, HOST: '127.0.0.1', FLIMMER_MODE: 'local' }).errors, []);
});

test('the server refuses to start in production on the loopback without TRUST_PROXY, before it listens, and starts with none', { skip, timeout: 180_000 }, async () => {
  const start = (env: Record<string, string>) => new Promise<{ status: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: SERVER,
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', FLIMMER_NO_DOTENV: '1',
        NODE_ENV: 'production', DB_DRIVER: 'pglite', ...SECRETS, SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64),
        PORT: '0', HOST: '127.0.0.1', UPLOADS_DIR: tempDir('trust-proxy-start-uploads'), PGLITE_DIR: tempDir('trust-proxy-start-db'), ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const onData = (d: Buffer) => { out += d; if (/running on http/.test(out)) child.kill('SIGTERM'); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('exit', (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
  const refused = await start({});
  assert.equal(refused.status, 1, refused.out);
  assert.ok(refused.out.includes('behind a proxy? set TRUST_PROXY=loopback; no proxy? set TRUST_PROXY=none'), refused.out);
  assert.doesNotMatch(refused.out, /running on http/);
  const started = await start({ TRUST_PROXY: 'none' });
  assert.match(started.out, /running on http/, started.out);
});

// MARK: - npm run user:create

test('user:create is built to dist/ and run from there; its arguments never take a password', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['user:create'], 'node dist/cli/user-create.js');
  const tsconfig = JSON.parse(fs.readFileSync(path.join(SERVER, 'tsconfig.json'), 'utf8'));
  assert.equal(tsconfig.compilerOptions.rootDir, 'src');
  assert.ok(fs.existsSync(path.join(SERVER, 'src/cli/user-create.ts')), 'under src/, so `npm run build` (tsc) builds it to dist/cli/');
  assert.deepEqual(parseUserCreateArgs(['--email', 'a@b.test', '--name', 'A B', '--server-admin', '--lang=sv']).args,
    { email: 'a@b.test', name: 'A B', serverAdmin: true, lang: 'sv' });
  assert.match(parseUserCreateArgs(['--email', 'a@b.test', '--name', 'A', '--password', 'x']).error!, /never given as an argument/);
  assert.match(parseUserCreateArgs(['--name', 'A']).error!, /--email is required/);
  assert.match(parseUserCreateArgs(['--email', 'a@b.test', '--what']).error!, /Unknown argument/);
});

class FakeTerminal extends EventEmitter {
  isTTY = true;
  modes: boolean[] = [];
  setRawMode(mode: boolean) { this.modes.push(mode); }
  resume() {}
  pause() {}
  setEncoding() {}
}

test('the password is read in raw mode and nothing of it is written; the mode is put back, also on Control-C', async () => {
  const input = new FakeTerminal();
  let written = '';
  const output = { write: (text: string) => { written += text; } };
  const read = readSecret('Password: ', input, output);
  input.emit('data', 'hemlig');
  input.emit('data', 'tx\u007f');
  input.emit('data', 'å1\r');
  assert.equal(await read, 'hemligtå1');
  assert.equal(written, 'Password: \n', 'no character, no asterisk');
  assert.deepEqual(input.modes, [true, false]);

  const cancelled = readSecret('Password: ', input, output);
  input.emit('data', 'abc\u0003');
  await assert.rejects(cancelled, InputCancelled);
  assert.deepEqual(input.modes, [true, false, true, false]);
  await assert.rejects(readSecret('x', Object.assign(new FakeTerminal(), { isTTY: false }), output), /needs a terminal/);
});

/** Runs the CLI (its TypeScript, as the built one runs its JavaScript) on its own embedded database. */
function userCreate(args: string[], stdin: string, env: Record<string, string>): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/user-create.ts', ...args], {
      cwd: SERVER,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', FLIMMER_NO_DOTENV: '1', NODE_ENV: 'production', DB_DRIVER: 'pglite', ...SECRETS, SETTINGS_ENCRYPTION_KEY: 'c'.repeat(64), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.stdin.end(stdin);
    child.on('exit', (status) => resolve({ status, out }));
  });
}

test('user:create makes the account and its workspace on the server; the administrator only with --server-admin', { skip, timeout: 180_000 }, async () => {
  const dir = tempDir('user-create-db');
  const env = { PGLITE_DIR: dir, SERVER_ADMIN_EMAILS: 'boss@registration.test' };
  const plain = await userCreate(['--email', ' Anna@Registration.TEST ', '--name', 'Anna Andersson', '--lang', 'sv'], `${PASSWORD}\n`, env);
  assert.equal(plain.status, 0, plain.out);
  assert.ok(!plain.out.includes(PASSWORD), 'the password is never printed');

  const again = await userCreate(['--email', 'anna@registration.test', '--name', 'Anna'], `${PASSWORD}\n`, env);
  assert.deepEqual([again.status, /has an account already/.test(again.out)], [1, true], again.out);
  const short = await userCreate(['--email', 'kort@registration.test', '--name', 'Kort'], 'kort\n', env);
  assert.deepEqual([short.status, /at least 8/.test(short.out)], [1, true], short.out);
  const adminWithout = await userCreate(['--email', 'BOSS@registration.test', '--name', 'Boss'], `${PASSWORD}\n`, env);
  assert.deepEqual([adminWithout.status, /--server-admin/.test(adminWithout.out)], [1, true], adminWithout.out);
  const notAdmin = await userCreate(['--email', 'other@registration.test', '--name', 'Other', '--server-admin'], `${PASSWORD}\n`, env);
  assert.deepEqual([notAdmin.status, /not in SERVER_ADMIN_EMAILS/.test(notAdmin.out)], [1, true], notAdmin.out);
  const argv = await userCreate(['--email', 'argv@registration.test', '--name', 'Argv', '--password', PASSWORD], '', env);
  assert.equal(argv.status, 2);
  const admin = await userCreate(['--email', 'boss@registration.test', '--name', 'Boss', '--server-admin'], `${PASSWORD}\n`, env);
  assert.equal(admin.status, 0, admin.out);
  assert.match(admin.out, /server administrator/);

  const { openPglite } = await import('../src/db/pglite.js');
  const opened = await openPglite({ dir });
  try {
    const users = (await opened.client.query<{ email: string; password_hash: string; name: string }>('select email, password_hash, name from users order by email')).rows;
    assert.deepEqual(users.map((u) => u.email), ['anna@registration.test', 'boss@registration.test']);
    const { default: bcrypt } = await import('bcrypt');
    assert.ok(await bcrypt.compare(PASSWORD, users[0].password_hash), 'the password from standard input');
    const owned = (await opened.client.query<{ name: string; role: string }>(
      `select w.name, m.role from workspaces w join workspace_members m on m.workspace_id = w.id join users u on u.id = m.user_id where u.email = 'anna@registration.test'`)).rows;
    assert.deepEqual(owned, [{ name: 'Anna Anderssons arbetsyta', role: 'owner' }]);
  } finally {
    await opened.client.close();
  }
});

