/**
 * For tests of other things than the connection itself: the calls that go through
 * `pinnedFetch` (a custom model's endpoint, the download of a provider's result) are answered
 * by the test's own `globalThis.fetch` fake, as every other provider call in those tests is.
 * The lookup, the check and the redirect handling stay the real ones (`redirect: 'manual'`
 * hands every redirect back to `pinnedFetch`). The connection itself is tested in
 * `test/pinned-fetch.test.ts`.
 *
 * `everyNameIsPublic`: for a test that has no lookup of its own, every name is answered with
 * a public number here, so that no name server is asked. Nothing connects to that number: the
 * transport is the fake.
 */
import { replacePinnedFetchForTests } from '../../src/lib/pinned-fetch.js';
import { replaceLookupForTests } from '../../src/lib/outbound-address.js';

/** Returns the undo. */
export function answerPinnedFetchWithFetch(opts: { everyNameIsPublic?: boolean } = {}): () => void {
  const undoTransport = replacePinnedFetchForTests({
    transport: (url, init) => globalThis.fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal, redirect: 'manual' }),
  });
  const undoLookup = opts.everyNameIsPublic ? replaceLookupForTests(async () => [{ address: '93.184.216.34' }]) : () => {};
  return () => { undoTransport(); undoLookup(); };
}
