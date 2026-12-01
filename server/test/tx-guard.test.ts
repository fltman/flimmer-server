/**
 * The deadlock guard (src/db/tx-guard.ts) on a real embedded database.
 *
 * PGlite has one connection, so a top-level `db.` call inside a `db.transaction()` callback
 * waits for the transaction that is waiting for it. The first test shows that hang without
 * the guard; the rest show that the guarded `db` fails at once with a clear error instead.
 * Own in-memory database: runs the same whatever DB_DRIVER the suite uses.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import { openPglite } from '../src/db/pglite.js';
import { guardTransactions, inTransaction, TransactionScopeError } from '../src/db/tx-guard.js';
import * as S from '../src/db/schema.js';

let raw: Awaited<ReturnType<typeof openPglite>>;
let db: Awaited<ReturnType<typeof openPglite>>['db'];

before(async () => {
  raw = await openPglite();
  db = guardTransactions(raw.db);
});
after(async () => { await raw.client.close(); });

const HANG = Symbol('hang');
const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, new Promise<typeof HANG>((r) => setTimeout(() => r(HANG), ms))]);
const user = (n: string) => ({ email: `${n}@guard.test`, passwordHash: 'x', name: n });

test('without the guard, a top-level query inside a transaction never finishes', async () => {
  // A second database, so the hung transaction cannot block the other tests.
  const other = await openPglite();
  const hung = other.db.transaction(async () => {
    await other.db.execute(sql`select 1`); // waits for this very transaction
  });
  hung.catch(() => {});
  assert.equal(await within(700, hung), HANG, 'expected the unguarded call to hang');
  // Not closed: close() would wait for the same transaction. The process exit frees it.
});

test('with the guard, a stray db call inside a transaction fails fast, and the transaction rolls back', async () => {
  const started = performance.now();
  const outcome = await within(2000, db.transaction(async (tx) => {
    await tx.insert(S.users).values(user('rolled-back'));
    await db.select().from(S.users); // the mistake
  }).then(() => 'committed', (err) => err));
  assert.notEqual(outcome, HANG, 'the guarded call hung');
  assert.ok(outcome instanceof TransactionScopeError, String(outcome));
  assert.match((outcome as Error).message, /db\.select was used inside a db\.transaction\(\) callback/);
  assert.match((outcome as Error).message, /Use the transaction handle \(tx\)/);
  assert.ok(performance.now() - started < 1000, 'fails at once');
  const rows = await db.select().from(S.users);
  assert.equal(rows.filter((r) => r.email === 'rolled-back@guard.test').length, 0, 'the insert was rolled back');
});

test('every way to reach the connection is guarded: query, insert, update, delete, execute, nested transaction', async () => {
  const attempts: Record<string, () => unknown> = {
    query: () => db.query.users.findFirst(),
    insert: () => db.insert(S.users).values(user('never')),
    update: () => db.update(S.users).set({ name: 'x' }),
    delete: () => db.delete(S.users),
    execute: () => db.execute(sql`select 1`),
    transaction: () => db.transaction(async () => {}),
  };
  for (const [member, attempt] of Object.entries(attempts)) {
    const outcome = await within(2000, db.transaction(async () => { await attempt(); }).then(() => 'committed', (err) => err));
    assert.ok(outcome instanceof TransactionScopeError, `${member}: ${String(outcome)}`);
    assert.match((outcome as Error).message, new RegExp(`db\\.${member} `));
  }
});

test('a helper called from inside a transaction is caught too (the scope follows async calls)', async () => {
  async function helperThatForgotTx() {
    await new Promise((r) => setTimeout(r, 5));
    return db.select().from(S.users);
  }
  await assert.rejects(db.transaction(async () => { await helperThatForgotTx(); }), TransactionScopeError);
});

test('the transaction handle works, and db works again after the transaction', async () => {
  assert.equal(inTransaction(), false);
  let leftBehind: Promise<unknown> | undefined;
  const id = await db.transaction(async (tx) => {
    assert.equal(inTransaction(), true);
    const [row] = await tx.insert(S.users).values(user('kept')).returning();
    const again = await tx.select().from(S.users);
    assert.ok(again.some((r) => r.id === row.id));
    // Work the callback starts but does not wait for runs after the commit: allowed.
    leftBehind = new Promise((r) => setTimeout(r, 30)).then(() => db.select().from(S.users));
    return row.id;
  });
  assert.equal(inTransaction(), false);
  const rows = await db.select().from(S.users);
  assert.ok(rows.some((r) => r.id === id));
  assert.ok(Array.isArray(await leftBehind));
  // Two transactions in a row, and concurrent ones (they queue), still work.
  await Promise.all([1, 2, 3].map((n) => db.transaction(async (tx) => { await tx.insert(S.users).values(user(`c${n}`)); })));
  assert.equal((await db.select().from(S.users)).filter((r) => /^c\d@/.test(r.email)).length, 3);
});

test('the suite itself runs with the guard on, in both database modes', async () => {
  const before = { ...process.env };
  Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64) });
  if (process.env.DB_DRIVER !== 'pglite') process.env.DATABASE_URL ||= process.env.TEST_DATABASE_URL || 'postgresql://test:test@127.0.0.1:1/none';
  const { db: real } = await import('../src/db/index.js');
  const scope = await import('../src/db/tx-guard.js');
  // Entering a transaction scope by hand (no connection needed) must make the real db refuse.
  const guarded = scope.guardTransactions({ transaction: (cb: (tx: unknown) => unknown) => cb({}), probe: () => (real as any).select });
  await assert.rejects(guarded.transaction(async () => { guarded.probe(); }) as Promise<unknown>, TransactionScopeError);
  await (real as any).$client.end?.();
  for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
});
