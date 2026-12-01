/**
 * Purges the structure trash: removes the stories, scenes and shots that have been in the trash
 * longer than the given age, with what a hard delete always removed with them (a story's
 * scenes and shots, a shot's clips and takes, …) and the rows that belonged only to them
 * without a foreign key (comments, reference pins, saved canvas versions; the scene lists of
 * continuity issues, radio plays and animatics lose the purged ids). Never runs by itself.
 * Assets and files are not touched: a purged take's asset stays in the library (the asset
 * trash and `npm run purge:assets` are how assets and files go). Every purged item is logged
 * as a JSON line.
 *
 * DRY UNLESS `--apply` IS GIVEN (services/purge-args.ts):
 *
 *   npm run purge:structure                                 # lists everything in the trash, with counts; changes nothing
 *   npm run purge:structure -- --older-than 30d             # lists what would go; changes nothing
 *   npm run purge:structure -- --older-than 30d --apply     # purges, log to uploads/.purge-log/
 *   npm run purge:structure -- --older-than 7d --apply --log /var/log/flimmer-purge-structure.jsonl
 *   npm run purge:structure -- --older-than 30d --apply --uploads /srv/flimmer/uploads
 *
 * `--apply` needs `--older-than` (30d, 12h, 45m, 90s). `--dry-run` is accepted and is the
 * default. `--uploads` is only where the log goes by default (./uploads). See
 * services/structure-purge.ts.
 */
import '../config.js';
import { db } from '../db/index.js';
import { parsePurgeArgs, purgeUsage } from '../services/purge-args.js';
import { purgeStructure, structureSummary } from '../services/structure-purge.js';

async function main() {
  const args = parsePurgeArgs(process.argv.slice(2));
  if ('error' in args) {
    console.error(args.error);
    console.error(purgeUsage('purge:structure'));
    process.exit(2);
  }
  const report = await purgeStructure({ olderThanMs: args.olderThanMs, dryRun: !args.apply, uploadsDir: args.uploadsDir, logFile: args.logFile, say: (l) => console.log(l) });
  for (const line of structureSummary(report)) console.log(line);
  if (report.logFile) console.log(`Log: ${report.logFile}`);
  await (db as any).$client.end();
}

main().catch((err) => {
  console.error('Purge failed:', err);
  process.exit(1);
});
