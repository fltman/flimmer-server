/**
 * Deadlock guard for transactions.
 *
 * The embedded database (PGlite) has ONE connection. While `db.transaction(cb)` runs, every
 * other statement waits for it to finish, so a top-level `db.select()` inside `cb` waits for
 * the transaction that is waiting for it: the request hangs forever, with no error.
 * (PostgreSQL would run that statement on another pooled connection, outside the transaction,
 * which is a quieter bug.)
 *
 * `guardTransactions(db)` returns `db` behind a proxy that throws `TransactionScopeError` at
 * once when the top-level `db` is touched inside a transaction callback. Use the handle the
 * callback gets (`tx`) instead. `test/tx-guard.test.ts` proves the fast failure, and
 * `test/tx-scope.test.ts` reads the source for the same mistake.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export class TransactionScopeError extends Error {
  constructor(member: string) {
    super(
      `db.${member} was used inside a db.transaction() callback. Use the transaction handle (tx) ` +
      'the callback receives: on the embedded database a top-level db call here would wait forever ' +
      'for the transaction it is part of.',
    );
    this.name = 'TransactionScopeError';
  }
}

/** `open` turns false when the callback has returned: work it left behind may use `db` again. */
const scope = new AsyncLocalStorage<{ open: boolean }>();

/** True while the caller is inside a `db.transaction()` callback. */
export function inTransaction(): boolean {
  return scope.getStore()?.open === true;
}

/** Members that never touch the connection. */
const UNGUARDED = new Set<PropertyKey>(['$client', '_', 'then', 'constructor', 'toJSON']);

export function guardTransactions<T extends object>(db: T): T {
  return new Proxy(db, {
    get(target, prop) {
      if (typeof prop === 'symbol' || UNGUARDED.has(prop)) return Reflect.get(target, prop, target);
      if (inTransaction()) throw new TransactionScopeError(String(prop));
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop !== 'transaction') return value.bind(target);
      return (callback: (tx: unknown) => unknown, ...rest: unknown[]) => {
        const state = { open: true };
        return (value as Function).call(target, (tx: unknown) => scope.run(state, async () => {
          try { return await callback(tx); } finally { state.open = false; }
        }), ...rest);
      };
    },
  });
}
