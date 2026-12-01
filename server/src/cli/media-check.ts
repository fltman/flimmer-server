/**
 * Which own files are missing on the server's disk (services/missing-media.ts): assets, and
 * canvas nodes whose own file is no asset of the project. Per project `total` is the number
 * the project list and the project's own list of missing files show.
 *
 *   npm run media:check            # counts per workspace and project
 *   npm run media:check -- --json  # the same as JSON (ids and counts only)
 *
 * READS ONLY: the database the server is configured with (`DATABASE_URL`) and the uploads
 * folder (`UPLOADS_DIR`). It changes no row and no file, makes no network request, and prints
 * ids and counts, never a file name, a project's or a person's name, or an address.
 * Exit status: 0 when nothing is missing, 3 when something is, 1 when the check failed.
 */
import { missingMediaReport, reportLines } from '../services/missing-media.js';

async function main() {
  const json = process.argv.slice(2).includes('--json');
  const report = await missingMediaReport({ force: true });
  if (json) {
    console.log(JSON.stringify({
      checkedAt: report.checkedAt, checked: report.checked, missing: report.missing, canvasMissing: report.canvasMissing, total: report.total,
      workspaces: report.workspaces.map((w) => ({
        workspaceId: w.workspaceId, missing: w.missing, canvasMissing: w.canvasMissing, total: w.total,
        projects: w.projects.map((p) => ({ projectId: p.projectId, missing: p.missing, withThumbnail: p.withThumbnail, canvasMissing: p.canvasMissing, total: p.total })),
      })),
    }, null, 2));
  } else {
    for (const line of reportLines(report)) console.log(line);
  }
  process.exit(report.total > 0 ? 3 : 0);
}

main().catch((err) => {
  console.error('media:check failed; nothing was changed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
