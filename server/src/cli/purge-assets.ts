/**
 * Purges the asset trash: removes assets that have been in the trash longer than the given age,
 * and their files in the uploads folder that no other row refers to. Never runs by itself.
 * Each trashed asset is checked again first: one that is in use again stays in the trash.
 * Every deleted file is logged (path, size, asset id, timestamp) as JSON lines.
 *
 * DRY UNLESS `--apply` IS GIVEN (services/purge-args.ts). Until 2026-11-16 the command purged
 * unless `--dry-run` was given: a scheduled job must now say `--apply`.
 *
 *   npm run purge:assets                                 # lists everything in the trash and the space it would free; changes nothing
 *   npm run purge:assets -- --older-than 30d             # lists what would go; changes nothing
 *   npm run purge:assets -- --older-than 30d --apply     # purges, log to uploads/.purge-log/
 *   npm run purge:assets -- --older-than 7d --apply --log /var/log/flimmer-purge.jsonl
 *   npm run purge:assets -- --older-than 30d --apply --uploads /srv/flimmer/uploads
 *
 * `--apply` needs `--older-than` (30d, 12h, 45m, 90s). `--dry-run` is accepted and is the
 * default. `--uploads` defaults to ./uploads (the server's folder when run from server/). See
 * services/asset-purge.ts.
 */
import '../config.js';
import { db } from '../db/index.js';
import { purgeAssets, assetSummary } from '../services/asset-purge.js';
import { parsePurgeArgs, purgeUsage } from '../services/purge-args.js';

async function main() {
  const args = parsePurgeArgs(process.argv.slice(2));
  if ('error' in args) {
    console.error(args.error);
    console.error(purgeUsage('purge:assets'));
    process.exit(2);
  }
  const report = await purgeAssets({ olderThanMs: args.olderThanMs, dryRun: !args.apply, uploadsDir: args.uploadsDir, logFile: args.logFile, say: (l) => console.log(l) });
  for (const line of assetSummary(report)) console.log(line);
  if (report.logFile) console.log(`Log: ${report.logFile}`);
  await (db as any).$client.end();
}

main().catch((err) => {
  console.error('Purge failed:', err);
  process.exit(1);
});
