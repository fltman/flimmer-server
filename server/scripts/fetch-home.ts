/**
 * Fetches back, from a provider's result host, originals that are not on the server's disk
 * and whose asset still names where the provider keeps them (services/fetch-home.ts says
 * exactly what is read, fetched, checked and changed).
 *
 *   npm run fetch-home                         # DRY: lists what could be fetched (per provider, total); changes nothing
 *   npm run fetch-home -- --json               # the same as JSON (ids, counts, hosts)
 *   npm run fetch-home -- --apply              # fetches, checks, writes the files, points the assets at them
 *   npm run fetch-home -- --apply --limit 20   # at most 20 fetches
 *   npm run fetch-home -- --workspace <id> | --project <id>
 *
 * TAKE A pg_dump OF THE DATABASE BEFORE --apply (docs/STANDALONE.md, "Fetching originals back").
 * It reads the server's usual configuration only (`DATABASE_URL`, `UPLOADS_DIR`: src/config.ts),
 * reads no key and sends none, never deletes a row or a file, never writes over a file that is
 * there, and prints ids, counts and hosts, never an address, a file name or a key.
 * Exit status: 0 when nothing is left to fetch (or everything was), 3 when something is, 1 on failure.
 */
import '../src/config.js';
import { db } from '../src/db/index.js';
import { fetchHome, fetchHomeLines, parseFetchHomeArgs, FETCH_HOME_USAGE } from '../src/services/fetch-home.js';

async function main() {
  const args = parseFetchHomeArgs(process.argv.slice(2));
  if ('error' in args) {
    console.error(args.error);
    console.error(FETCH_HOME_USAGE);
    process.exit(2);
  }
  const report = await fetchHome({ ...args, say: args.json ? undefined : (line) => console.log(line) });
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else for (const line of fetchHomeLines(report)) console.log(line);
  await (db as any).$client?.end?.();
  const left = report.applied ? report.total.failed : report.total.assets;
  process.exit(left > 0 ? 3 : 0);
}

main().catch((err) => {
  console.error('fetch-home failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
