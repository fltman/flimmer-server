/**
 * How this process runs. Reads the environment only; no side effects, so anything may import it.
 *
 * - **server** (default): PostgreSQL, accounts, every interface the deployment chooses. Unchanged.
 * - **local** (`FLIMMER_MODE=local`): a helper process of the Flimmer app on one Mac. The embedded
 *   database (PGlite), 127.0.0.1 only, one local owner and no accounts. See docs/STANDALONE.md.
 *
 * `DB_DRIVER=pglite` alone only swaps the database (the test suite runs that way).
 */
export type RunMode = 'local' | 'server';

export const STANDALONE = process.env.FLIMMER_MODE === 'local';
export const MODE: RunMode = STANDALONE ? 'local' : 'server';
export const DB_DRIVER: 'postgres' | 'pglite' = STANDALONE || process.env.DB_DRIVER === 'pglite' ? 'pglite' : 'postgres';

// There is no "origin stored in media URLs" any more: the server stores the path only
// (`/uploads/…`) in every mode, and clients resolve it against the address they reached the
// server on. See lib/own-address.ts.
