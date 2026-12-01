/**
 * The TEST server (`FLIMMER_TEST_SERVER=1`, started by the app repository's test tooling):
 * the server the E2E scripts and the app's check talk to. Those scripts send addresses like
 * 169.254.169.254 and register throwaway accounts, so the process they reach must be one that
 * cannot reach a provider and cannot touch a real database:
 *
 * - the network guard (test/helpers/refuse-network.mjs) is loaded in this process,
 * - no `.env` file was read (`FLIMMER_NO_DOTENV=1`), and uploads go to a folder of its own (`UPLOADS_DIR`),
 * - the database is the embedded one, or a PostgreSQL database whose name starts with
 *   `flimmer_test` (never `videoproducer`),
 * - the database holds no stored provider key (`workspace_settings` `api_key:%`,
 *   `custom_models.api_key`): a stored key wins over the empty environment.
 *
 * When any of that is not so the process exits before it listens or resumes a job
 * (test-server-guard.ts). `GET /health` then says `testServer`, and the scripts refuse a server
 * whose answer does not have it. The rule is pure and tested (test/test-server.test.ts).
 */
export const TEST_SERVER = process.env.FLIMMER_TEST_SERVER === '1';

/** Set by test/helpers/refuse-network.mjs when it has replaced the lookups and the sockets. */
export const NETWORK_GUARD_MARK = Symbol.for('flimmer.networkGuard');
export const networkGuardLoaded = (): boolean => (globalThis as any)[NETWORK_GUARD_MARK] === true;

export const TEST_DATABASE_PREFIX = 'flimmer_test';

/** The database's name in a connection string; '' when it cannot be read. */
export function databaseNameOf(url: string | undefined): string {
  try {
    const parsed = new URL(url ?? '');
    if (!/^postgres(ql)?:$/.test(parsed.protocol)) return '';
    return decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  } catch {
    return '';
  }
}

export interface TestServerFacts {
  guardLoaded: boolean;
  noDotenv: boolean;
  /** `UPLOADS_DIR` is set: the files land in a folder of the test server's own, never in server/uploads. */
  ownUploads: boolean;
  driver: 'postgres' | 'pglite';
  /** The PostgreSQL connection string (never printed); ignored with the embedded database. */
  databaseUrl?: string;
  /** Rows that hold a provider key: workspace settings `api_key:%` plus custom models with a key. */
  storedKeys: number;
}

/** Why this process may not be the test server; null when it may. */
export function testServerRefusal(facts: TestServerFacts): string | null {
  if (!facts.guardLoaded) return 'the network guard (test/helpers/refuse-network.mjs) is not loaded in this process';
  if (!facts.noDotenv) return 'FLIMMER_NO_DOTENV=1 is not set, so the server\'s own .env could have been read';
  if (!facts.ownUploads) return 'UPLOADS_DIR is not set, so uploads would land in the server\'s own uploads folder';
  if (facts.driver === 'postgres') {
    const name = databaseNameOf(facts.databaseUrl);
    if (!name.startsWith(TEST_DATABASE_PREFIX)) {
      return `the database is ${name ? `"${name}"` : 'not named'}, and a test server only runs against the embedded database or one named ${TEST_DATABASE_PREFIX}…`;
    }
  }
  if (!Number.isFinite(facts.storedKeys) || facts.storedKeys !== 0) {
    return `the database holds ${facts.storedKeys} stored provider key(s) (workspace_settings api_key:*, custom_models.api_key); a stored key wins over the empty environment`;
  }
  return null;
}

/** What `/health` says about a test server: enough for a script to know it is talking to one. */
export function testServerDatabaseLabel(facts: Pick<TestServerFacts, 'driver' | 'databaseUrl'>, pgliteDir?: string): string {
  if (facts.driver === 'pglite') return pgliteDir ? 'pglite:folder' : 'pglite:memory';
  return databaseNameOf(facts.databaseUrl);
}

export interface TestServerInfo { networkGuard: true; database: string; uploadsDir: string }
let confirmed: TestServerInfo | null = null;
export const confirmTestServer = (info: TestServerInfo) => { confirmed = info; };
/** Null until test-server-guard.ts has checked this process (and always null outside a test server). */
export const testServerInfo = (): TestServerInfo | null => confirmed;
