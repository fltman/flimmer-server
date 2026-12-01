/**
 * Imported by index.ts right after the configuration: in a test server (`FLIMMER_TEST_SERVER=1`)
 * this checks the process (lib/test-server.ts) and EXITS when it is not one, before any route
 * is mounted, any job is resumed and anything listens. Outside a test server it does nothing.
 */
import { sql } from 'drizzle-orm';
import { DB_DRIVER } from './runtime.js';
import { UPLOADS_ROOT } from './paths.js';
import { TEST_SERVER, confirmTestServer, networkGuardLoaded, testServerDatabaseLabel, testServerRefusal } from './test-server.js';

if (TEST_SERVER) {
  const refuse = (reason: string): never => {
    console.error(`[test server] NOT starting: ${reason}.`);
    process.exit(78);
  };
  const facts = {
    guardLoaded: networkGuardLoaded(),
    noDotenv: process.env.FLIMMER_NO_DOTENV === '1',
    ownUploads: !!process.env.UPLOADS_DIR?.trim(),
    driver: DB_DRIVER,
    databaseUrl: process.env.DATABASE_URL,
    storedKeys: 0,
  };
  // Everything but the stored keys first: the database is not even opened for a wrong name.
  const early = testServerRefusal(facts);
  if (early) refuse(early);
  try {
    const { db } = await import('../db/index.js');
    const answer: any = await db.execute(sql`
      select (select count(*) from workspace_settings where key like 'api_key:%')
           + (select count(*) from custom_models where coalesce(api_key, '') <> '') as stored`);
    facts.storedKeys = Number((answer?.rows ?? answer)?.[0]?.stored);
  } catch (err: any) {
    refuse(`the stored provider keys could not be counted (${err?.code ?? err?.name ?? 'error'})`);
  }
  const late = testServerRefusal(facts);
  if (late) refuse(late);
  confirmTestServer({ networkGuard: true, database: testServerDatabaseLabel(facts, process.env.PGLITE_DIR?.trim()), uploadsDir: UPLOADS_ROOT });
  console.log('[test server] network guard loaded, no .env read, no stored provider keys');
}
