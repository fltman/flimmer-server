/**
 * Sets a screenplay's `content` to the text of its document where the two differ (test round
 * D, R2.1: the import wrote a file's text into `content` before the user had answered). The
 * text is worked out as the collaboration server stores it: from the Yjs state, else from
 * `screenplayJson`. See services/repair-content.ts.
 *
 *   npm run scripts:repair-content                         # dry run: counts and ids, writes nothing
 *   npm run scripts:repair-content -- --ids <id>,<id>      # only these screenplays
 *   npm run scripts:repair-content -- --only text          # only those whose words differ (not
 *                                                          # whitespace, not empty-content)
 *   npm run scripts:repair-content -- --apply [--ids …] [--only …]   # write `content` (updatedAt,
 *                                                          # the Yjs state and screenplayJson are not touched)
 *
 * Each screenplay that differs is listed with its class (whitespace, text, empty-content), its id
 * and the number of characters in `content` and in the document.
 *
 * Reads the database the server is configured with (`DATABASE_URL`). Take a backup before
 * --apply. Prints counts and ids only, never a screenplay's text, and makes no network request.
 */
import { parseRepairContentArgs, repairContent, repairContentLines } from '../src/services/repair-content.js';

async function main() {
  let options: ReturnType<typeof parseRepairContentArgs>;
  try {
    options = parseRepairContentArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    console.error('Usage: npm run scripts:repair-content -- [--apply] [--ids <id>,<id>…] [--only text,whitespace,empty-content]');
    process.exit(2);
  }
  const { db } = await import('../src/db/index.js');
  try {
    for (const line of repairContentLines(await repairContent(options))) console.log(line);
  } finally {
    await (db as any).$client?.end?.();
  }
}

main().catch((err) => {
  console.error('scripts:repair-content failed; nothing was changed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
