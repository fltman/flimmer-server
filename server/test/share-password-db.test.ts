/**
 * A SHARE LINK'S PASSWORD, A PASSWORD RESET TOKEN, AND TAKING EVERY LINK BACK, through the real
 * routers on a test database:
 *
 *  - the password is kept as a bcrypt hash, never in plain text, and is given in the body or a
 *    header, never in the address: a `?password=` is not read (an old link opens the question);
 *  - five wrong passwords from one sender lock the link for that sender (429
 *    `too_many_attempts` with the wait), also for the right password; the link has a cap of
 *    its own; a right password starts the sender from nothing again;
 *  - a password from before (plain text) is accepted ONCE and hashed then; the script hashes
 *    the rest in place;
 *  - the comments of a link with a password are behind the same password;
 *  - a reset token is kept as its SHA-256, works once, runs out after an hour, and a plain
 *    token from before the migration does not work;
 *  - the workspace's owner or an administrator takes back every link of a project or of the
 *    whole workspace; nobody else does.
 *
 * Every password and token is MADE UP. Needs a SEPARATE test database (never `videoproducer`).
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { createHash } from 'node:crypto';
import { tempDir } from './helpers/tmp.js';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
for (const name of ['DATA_DIR', 'UPLOADS_DIR', 'FLIMMER_MODE', 'API_URL', 'PORT', 'SETTINGS_ENCRYPTION_KEY', 'SMTP_HOST', 'CLIENT_URL']) delete process.env[name];
process.chdir(tempDir('share-password-test'));

const printed: string[] = [];
for (const level of ['log', 'info', 'warn', 'error'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => { printed.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); if (level !== 'log') original(...args); };
}

const { default: express } = await import('express');
const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { generateAccessToken } = await import('../src/middleware/auth.js');
const { strictBodies } = await import('../src/lib/strict-body.js');
const { default: shareRoutes } = await import('../src/routes/share.js');
const { default: authRoutes, resetTokenHash } = await import('../src/routes/auth.js');
const P = await import('../src/lib/share-password.js');
const { runSecretsEncrypt } = await import('../src/services/secrets-cli.js');
const { default: bcrypt } = await import('bcrypt');

const run = randomUUID().slice(0, 8);
const people = ['owner', 'admin', 'editor', 'viewer', 'outsider'] as const;
type Who = typeof people[number];
const ids = { ...Object.fromEntries(people.map((who) => [who, randomUUID()])) as Record<Who, string>, workspace: randomUUID(), project: randomUUID(), second: randomUUID(), elsewhere: randomUUID(), otherWorkspace: randomUUID() };
const mail = (who: Who) => `${who}-${run}@share-password.test`;
const token = (who: Who) => generateAccessToken({ userId: ids[who], email: mail(who) });
const PASSWORD = 'made-up lösenord åäö 12';
let base = '';
let server: http.Server | undefined;

async function call(method: string, path_: string, who: Who | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + '/api' + path_, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${token(who)}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, retryAfter: res.headers.get('retry-after') };
}
async function link(who: Who, extra: Record<string, unknown> = {}, projectId = ids.project): Promise<string> {
  const made = await call('POST', '/share', who, { projectId, ...extra });
  assert.equal(made.status, 201, made.text);
  return made.json.data.token as string;
}
const rowOf = async (shareToken: string) => (await db.select().from(S.shareLinks).where(eq(S.shareLinks.token, shareToken)))[0];
const open = (shareToken: string, password?: string) => call('POST', `/share/${shareToken}/open`, null, password === undefined ? {} : { password });

before(async () => {
  if (skip) return;
  await db.insert(S.users).values(people.map((who) => ({ id: ids[who], email: mail(who), passwordHash: 'x', name: who })));
  await db.insert(S.workspaces).values([
    { id: ids.workspace, name: 'Share', slug: `share-pw-${run}`, ownerId: ids.owner },
    { id: ids.otherWorkspace, name: 'Elsewhere', slug: `share-pw-else-${run}`, ownerId: ids.outsider },
  ]);
  await db.insert(S.workspaceMembers).values([
    ...(['owner', 'admin', 'editor', 'viewer'] as const).map((who) => ({ workspaceId: ids.workspace, userId: ids[who], role: who })),
    { workspaceId: ids.otherWorkspace, userId: ids.outsider, role: 'owner' as const },
  ]);
  await db.insert(S.projects).values([
    { id: ids.project, workspaceId: ids.workspace, name: 'Projekt', createdById: ids.owner },
    { id: ids.second, workspaceId: ids.workspace, name: 'Andra', createdById: ids.owner },
    { id: ids.elsewhere, workspaceId: ids.otherWorkspace, name: 'Annanstans', createdById: ids.outsider },
  ]);
  await db.insert(S.projectMembers).values([
    { projectId: ids.project, userId: ids.owner, role: 'owner' }, { projectId: ids.project, userId: ids.editor, role: 'editor' },
    { projectId: ids.project, userId: ids.viewer, role: 'viewer' }, { projectId: ids.project, userId: ids.admin, role: 'editor' },
    { projectId: ids.second, userId: ids.editor, role: 'owner' },
    { projectId: ids.elsewhere, userId: ids.outsider, role: 'owner' },
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api', strictBodies({ publicOnly: true }));
  app.use('/api/auth', authRoutes);
  app.use('/api', shareRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server?.closeAllConnections(); server?.close();
  if (skip) return;
  await db.delete(S.shareLinks).where(inArray(S.shareLinks.projectId, [ids.project, ids.second, ids.elsewhere]));
  await db.delete(S.clientFeedback).where(inArray(S.clientFeedback.projectId, [ids.project, ids.second, ids.elsewhere]));
  await db.delete(S.workspaces).where(inArray(S.workspaces.id, [ids.workspace, ids.otherWorkspace]));
  await db.delete(S.activityLog).where(inArray(S.activityLog.userId, people.map((who) => ids[who])));
  await db.delete(S.users).where(inArray(S.users.id, people.map((who) => ids[who])));
});
beforeEach(async () => {
  if (skip) return;
  P.forgetAllAttempts();
  await db.delete(S.shareLinks).where(inArray(S.shareLinks.projectId, [ids.project, ids.second, ids.elsewhere]));
});

test('the password is kept as a bcrypt hash and given in the body or a header; one in the address is not read', { skip }, async () => {
  const shareToken = await link('owner', { password: PASSWORD });
  const row = await rowOf(shareToken);
  assert.equal(row.password, null, 'no plain text');
  assert.match(row.passwordHash!, /^\$2[aby]\$10\$/);
  assert.ok(await bcrypt.compare(PASSWORD, row.passwordHash!));
  assert.ok(!JSON.stringify(row).includes(PASSWORD));

  // No password: the question. A password in the ADDRESS: the same question (it is not read).
  assert.deepEqual([(await call('GET', `/share/${shareToken}`, null)).status, (await call('GET', `/share/${shareToken}`, null)).json.code], [401, 'password_required']);
  const inAddress = await call('GET', `/share/${shareToken}?password=${encodeURIComponent(PASSWORD)}`, null);
  assert.deepEqual([inAddress.status, inAddress.json.code, inAddress.json.passwordRequired], [401, 'password_required', true]);
  const inAddressOfOpen = await call('POST', `/share/${shareToken}/open?password=${encodeURIComponent(PASSWORD)}`, null, {});
  assert.equal(inAddressOfOpen.status, 401);

  // In the body, and in the header (percent-encoded, so that å, ä and ö survive a header).
  const viaBody = await open(shareToken, PASSWORD);
  assert.equal(viaBody.status, 200, viaBody.text);
  assert.equal(viaBody.json.data.project.name, 'Projekt');
  const viaHeader = await call('GET', `/share/${shareToken}`, null, undefined, { 'X-Share-Password': encodeURIComponent(PASSWORD) });
  assert.equal(viaHeader.status, 200, viaHeader.text);
  // The list of a project's links says THAT a link has a password, and nothing of it.
  const listed = await call('GET', `/projects/${ids.project}/share-links`, 'owner');
  assert.deepEqual(listed.json.data.map((l: any) => l.hasPassword), [true]);
  assert.ok(!listed.text.includes('$2') && !listed.text.includes(PASSWORD));
  // A link without a password opens as before, and an unknown field is still refused.
  const plain = await link('owner');
  assert.equal((await call('GET', `/share/${plain}`, null)).status, 200);
  assert.equal((await call('POST', `/share/${plain}/open`, null, { passwrd: 'x' })).status, 400);
});

test('five wrong passwords lock the link for that sender, also for the right one; the answer says how long', { skip }, async () => {
  const shareToken = await link('owner', { password: PASSWORD });
  for (let n = 1; n <= P.MAX_ATTEMPTS; n++) {
    const wrong = await open(shareToken, `fel-${n}`);
    assert.deepEqual([wrong.status, wrong.json.code], [403, 'wrong_password'], `attempt ${n}`);
  }
  const locked = await open(shareToken, 'fel-6');
  assert.deepEqual([locked.status, locked.json.code], [429, 'too_many_attempts']);
  assert.ok(locked.json.retryAfterSeconds > 14 * 60 && locked.json.retryAfterSeconds <= 15 * 60, String(locked.json.retryAfterSeconds));
  assert.equal(Number(locked.retryAfter), locked.json.retryAfterSeconds);
  // The RIGHT password is refused too while it is locked: the lock says nothing about a guess.
  assert.equal((await open(shareToken, PASSWORD)).status, 429);
  assert.equal((await call('GET', `/share/${shareToken}`, null, undefined, { 'X-Share-Password': encodeURIComponent(PASSWORD) })).status, 429);
  assert.equal((await call('POST', `/share/${shareToken}/feedback`, null, { authorName: 'K', content: 'hej', password: PASSWORD })).status, 429);
  // No password at all is still the question's own answer only until the lock: now 429 as well.
  assert.equal((await open(shareToken)).status, 429);
  // Another link is not locked by this one.
  const other = await link('owner', { password: PASSWORD });
  assert.equal((await open(other, PASSWORD)).status, 200);
});

test('the counting: per sender and per link, a window of 15 minutes, and a right password clears the sender', () => {
  P.forgetAllAttempts();
  const t0 = 1_800_000_000_000;
  for (let n = 0; n < P.MAX_ATTEMPTS - 1; n++) P.recordWrongAttempt('L', 'sender-a', t0 + n);
  assert.equal(P.attemptsBlockedFor('L', 'sender-a', t0 + 10), 0, 'four wrong: still allowed');
  P.recordWrongAttempt('L', 'sender-a', t0 + 20);
  assert.equal(P.attemptsBlockedFor('L', 'sender-a', t0 + 1000), Math.ceil((P.WINDOW_MS - 1000) / 1000));
  assert.equal(P.attemptsBlockedFor('L', 'sender-b', t0 + 1000), 0, 'another sender is not locked by the first');
  assert.equal(P.attemptsBlockedFor('M', 'sender-a', t0 + 1000), 0, 'another link is not locked');
  assert.equal(P.attemptsBlockedFor('L', 'sender-a', t0 + P.WINDOW_MS), 0, 'after the window');
  // A right password: this sender starts from nothing.
  for (let n = 0; n < 3; n++) P.recordWrongAttempt('N', 'sender-a', t0);
  P.clearAttempts('N', 'sender-a');
  for (let n = 0; n < P.MAX_ATTEMPTS - 1; n++) P.recordWrongAttempt('N', 'sender-a', t0);
  assert.equal(P.attemptsBlockedFor('N', 'sender-a', t0), 0);
  // The link's own cap: many senders, a few guesses each.
  for (let n = 0; n < P.MAX_ATTEMPTS_PER_LINK; n++) P.recordWrongAttempt('O', `sender-${n}`, t0);
  assert.ok(P.attemptsBlockedFor('O', 'a-new-sender', t0 + 1) > 0, 'the link is closed to everybody for the window');
  P.forgetLink('O');
  assert.equal(P.attemptsBlockedFor('O', 'a-new-sender', t0 + 1), 0);
  P.forgetAllAttempts();
});

test('a password from before (plain text) is accepted once and hashed then; the script hashes the rest in place', { skip }, async () => {
  const old = randomUUID(), older = randomUUID(), hashedAlready = await link('owner', { password: PASSWORD });
  await db.insert(S.shareLinks).values([
    { token: old, projectId: ids.project, createdById: ids.owner, password: PASSWORD },
    { token: older, projectId: ids.project, createdById: ids.owner, password: 'made-up annat 34' },
  ]);
  // Wrong first: nothing is changed by a wrong attempt.
  assert.equal((await open(old, 'fel')).status, 403);
  assert.equal((await rowOf(old)).password, PASSWORD);
  assert.equal((await rowOf(old)).passwordHash, null);
  // Right: opened, and from now on a hash.
  assert.equal((await open(old, PASSWORD)).status, 200);
  const upgraded = await rowOf(old);
  assert.equal(upgraded.password, null, 'the plain text is gone');
  assert.ok(await bcrypt.compare(PASSWORD, upgraded.passwordHash!));
  assert.equal((await open(old, PASSWORD)).status, 200, 'and it still opens');
  assert.equal((await open(old, 'fel')).status, 403);

  // The script: dry counts, --apply hashes, twice is once.
  const dry = await runSecretsEncrypt({ apply: false });
  assert.match(dry.lines.join('\n'), /share link passwords: 3 links with a password; 2 already hashed, 1 in plain text$/m);
  assert.equal((await rowOf(older)).password, 'made-up annat 34', 'a dry run changes nothing');
  const applied = await runSecretsEncrypt({ apply: true });
  assert.match(applied.lines.join('\n'), /1 in plain text \(1 hashed now\)/);
  const hashed = await rowOf(older);
  assert.equal(hashed.password, null);
  assert.ok(await bcrypt.compare('made-up annat 34', hashed.passwordHash!));
  assert.equal((await open(older, 'made-up annat 34')).status, 200, 'the same password still opens the link');
  const untouched = (await rowOf(hashedAlready)).passwordHash;
  const again = await runSecretsEncrypt({ apply: true });
  assert.match(again.lines.join('\n'), /3 already hashed, 0 in plain text \(0 hashed now\)/);
  assert.equal((await rowOf(hashedAlready)).passwordHash, untouched, 'a hash is never hashed again');
  for (const line of [...dry.lines, ...applied.lines, ...again.lines]) assert.ok(!line.includes(PASSWORD) && !line.includes('annat') && !line.includes(old));
});

test('the comments of a link with a password are behind the same password', { skip }, async () => {
  const shareToken = await link('owner', { password: PASSWORD });
  assert.equal((await call('POST', `/share/${shareToken}/feedback`, null, { authorName: 'Kund', content: 'Bra!' })).status, 401);
  assert.equal((await call('POST', `/share/${shareToken}/feedback?password=${encodeURIComponent(PASSWORD)}`, null, { authorName: 'Kund', content: 'Bra!' })).status, 401, 'not from the address');
  assert.equal((await call('POST', `/share/${shareToken}/feedback`, null, { authorName: 'Kund', content: 'Bra!', password: 'fel' })).status, 403);
  assert.equal((await call('POST', `/share/${shareToken}/feedback`, null, { authorName: 'Kund', content: 'Bra!', password: PASSWORD })).status, 201);
  assert.equal((await call('GET', `/share/${shareToken}/feedback`, null)).status, 401, 'reading them too');
  const read = await call('GET', `/share/${shareToken}/feedback`, null, undefined, { 'X-Share-Password': encodeURIComponent(PASSWORD) });
  assert.equal(read.status, 200);
  assert.deepEqual(read.json.data.map((f: any) => f.content), ['Bra!']);
  assert.ok(!read.text.includes(PASSWORD));
});

test('a reset token is kept as its SHA-256, works once, runs out, and a plain token from before does not work', { skip }, async () => {
  printed.length = 0;
  const asked = await call('POST', '/auth/forgot-password', null, { email: mail('editor') });
  assert.equal(asked.status, 200);
  // Without SMTP the mail is printed to the server's console: that is where the token is.
  const resetToken = /reset-password\?token=([0-9a-f]{64})/.exec(printed.join('\n'))?.[1];
  assert.ok(resetToken, 'the mail carries the token');
  assert.ok(!asked.text.includes(resetToken!), 'the answer does not');
  const [user] = await db.select().from(S.users).where(eq(S.users.id, ids.editor));
  assert.equal(user.passwordResetToken, null, 'no plain token in the row');
  assert.equal(user.passwordResetTokenHash, createHash('sha256').update(resetToken!).digest('hex'));
  assert.equal(user.passwordResetTokenHash, resetTokenHash(resetToken!));
  assert.ok(!JSON.stringify(user).includes(resetToken!));
  const left = user.passwordResetExpires!.getTime() - Date.now();
  assert.ok(left > 59 * 60_000 && left <= 60 * 60_000, 'valid for an hour');

  // A wrong token, and the HASH itself used as a token, do not work.
  for (const wrong of ['0'.repeat(64), user.passwordResetTokenHash!, '']) {
    const refused = await call('POST', '/auth/reset-password', null, { token: wrong, newPassword: 'made-up-new-password-1' });
    assert.deepEqual([refused.status, refused.json.code], [400, 'invalid_reset_token'], wrong.slice(0, 8));
  }
  const done = await call('POST', '/auth/reset-password', null, { token: resetToken, newPassword: 'made-up-new-password-1' });
  assert.equal(done.status, 200, done.text);
  const [after_] = await db.select().from(S.users).where(eq(S.users.id, ids.editor));
  assert.deepEqual([after_.passwordResetToken, after_.passwordResetTokenHash, after_.passwordResetExpires], [null, null, null], 'used up');
  assert.ok(await bcrypt.compare('made-up-new-password-1', after_.passwordHash));
  // The same token again: refused.
  assert.equal((await call('POST', '/auth/reset-password', null, { token: resetToken, newPassword: 'made-up-new-password-2' })).status, 400);

  // Run out: a token whose hour has passed.
  const expired = 'e'.repeat(64);
  await db.update(S.users).set({ passwordResetTokenHash: resetTokenHash(expired), passwordResetExpires: new Date(Date.now() - 1000) }).where(eq(S.users.id, ids.editor));
  assert.equal((await call('POST', '/auth/reset-password', null, { token: expired, newPassword: 'made-up-new-password-3' })).status, 400);
  // From before the hashes: a plain token in the old column is not looked for.
  const plain = 'f'.repeat(64);
  await db.update(S.users).set({ passwordResetToken: plain, passwordResetTokenHash: null, passwordResetExpires: new Date(Date.now() + 60_000) }).where(eq(S.users.id, ids.editor));
  assert.equal((await call('POST', '/auth/reset-password', null, { token: plain, newPassword: 'made-up-new-password-4' })).status, 400);
  const [still] = await db.select().from(S.users).where(eq(S.users.id, ids.editor));
  assert.ok(await bcrypt.compare('made-up-new-password-1', still.passwordHash), 'the password is the one the real token set');
  // An unknown address answers the same, and prints no mail.
  printed.length = 0;
  assert.deepEqual((await call('POST', '/auth/forgot-password', null, { email: `nobody-${run}@share-password.test` })).json, asked.json);
  assert.ok(!printed.join('\n').includes('reset-password?token='));
});

test('the workspace\'s owner or an administrator takes back every link of a project or of the workspace; nobody else does', { skip }, async () => {
  const mine = [await link('owner'), await link('editor', { password: PASSWORD }), await link('admin')];
  const second = [await link('editor', {}, ids.second), await link('editor', {}, ids.second)];
  const elsewhere = await link('outsider', {}, ids.elsewhere);

  // How many there are: numbers and names for an administrator, never a token; nothing for anybody else.
  // A role that is not enough: 403. No role in the workspace: its 404.
  for (const who of ['editor', 'viewer', 'outsider'] as const) assert.equal((await call('GET', `/workspaces/${ids.workspace}/share-links/summary`, who)).status, who === 'outsider' ? 404 : 403, who);
  const summary = await call('GET', `/workspaces/${ids.workspace}/share-links/summary`, 'admin');
  assert.equal(summary.status, 200, summary.text);
  assert.deepEqual(summary.json.data, { total: 5, projects: [{ projectId: ids.second, name: 'Andra', links: 2 }, { projectId: ids.project, name: 'Projekt', links: 3 }] });
  for (const shareToken of [...mine, ...second]) assert.ok(!summary.text.includes(shareToken));

  // One project. An editor (even the project's owner, as `editor` is of the second) is refused
  // with 403; a reader of the workspace who is not in the project, and somebody outside it, get the
  // 404 of a project that does not exist.
  for (const [who, status] of [['editor', 403], ['viewer', 404], ['outsider', 404]] as const) {
    const refused = await call('DELETE', `/projects/${ids.second}/share-links`, who);
    assert.equal(refused.status, status, `${who}: ${refused.text}`);
  }
  assert.equal((await call('DELETE', `/projects/${ids.second}/share-links`, null)).status, 401);
  for (const shareToken of second) assert.equal((await call('GET', `/share/${shareToken}`, null)).status, 200, 'still there after the refusals');
  // `admin` is no member of the second project: an administrator of the workspace all the same.
  const one = await call('DELETE', `/projects/${ids.second}/share-links`, 'admin');
  assert.deepEqual([one.status, one.json.data], [200, { projectId: ids.second, revoked: 2 }]);
  for (const shareToken of second) assert.equal((await call('GET', `/share/${shareToken}`, null)).status, 404, 'as a link that never existed');
  for (const shareToken of mine) assert.notEqual((await call('GET', `/share/${shareToken}`, null)).status, 404, 'the other project\'s links are untouched');
  assert.deepEqual((await call('DELETE', `/projects/${ids.second}/share-links`, 'owner')).json.data, { projectId: ids.second, revoked: 0 });

  // The whole workspace, and only it.
  for (const who of ['editor', 'viewer', 'outsider'] as const) assert.equal((await call('DELETE', `/workspaces/${ids.workspace}/share-links`, who)).status, who === 'outsider' ? 404 : 403, who);
  const all = await call('DELETE', `/workspaces/${ids.workspace}/share-links`, 'owner');
  assert.deepEqual([all.status, all.json.data], [200, { workspaceId: ids.workspace, revoked: 3 }]);
  for (const shareToken of mine) assert.equal((await call('GET', `/share/${shareToken}`, null)).status, 404);
  assert.equal((await call('GET', `/share/${elsewhere}`, null)).status, 200, 'another workspace\'s link is untouched');
  assert.deepEqual((await call('GET', `/workspaces/${ids.workspace}/share-links/summary`, 'owner')).json.data, { total: 0, projects: [] });
});
