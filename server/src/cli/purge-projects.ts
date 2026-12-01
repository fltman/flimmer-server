/**
 * The projects in the trash on this server, with what each holds. THIS ONLY LISTS: nothing is
 * removed, whatever is given. Removing a project for good (its stories, scenes, shots, canvas,
 * scripts, share links, and what happens to its assets and their files) is not built yet; a
 * project stays in the trash, restorable, until that exists and somebody asks for it.
 *
 *   npm run purge:projects                       # lists every project in the trash; changes nothing
 *   npm run purge:projects -- --older-than 30d   # only those that have been there that long
 *   npm run purge:projects -- --apply            # refused: says that final removal is not built
 *
 * See services/project-trash.ts.
 */
import '../config.js';
import { db } from '../db/index.js';
import { parsePurgeArgs, purgeUsage } from '../services/purge-args.js';
import { allTrashedProjects, purgeProjectsLines } from '../services/project-trash.js';

async function main() {
  const args = parsePurgeArgs(process.argv.slice(2).filter((a) => a !== '--apply'));
  if ('error' in args) {
    console.error(args.error);
    console.error(purgeUsage('purge:projects'));
    process.exit(2);
  }
  const apply = process.argv.includes('--apply');
  const projects = await allTrashedProjects();
  for (const line of purgeProjectsLines(projects, { olderThanMs: args.olderThanMs, now: new Date(), apply })) console.log(line);
  await (db as any).$client.end();
  if (apply) process.exit(2);
}

main().catch((err) => { console.error(err); process.exit(1); });
