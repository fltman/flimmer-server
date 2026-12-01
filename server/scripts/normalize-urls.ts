/**
 * Rewrites stored own absolute media addresses (`http://localhost:3001/uploads/…`) to the path
 * (`/uploads/…`). Optional after an upgrade: the server and the app read both forms.
 *
 *   npm run normalize:urls                                   # dry run: counts per table and column
 *   npm run normalize:urls -- --apply                        # write, in one transaction
 *   npm run normalize:urls -- --also-host old.example.com    # a former address of this server too
 *   npm run normalize:urls -- --also-host 192.168.1.20:3001 --apply
 *
 * Reads the database the server is configured with (`DATABASE_URL`). Take a backup first.
 * It makes no network request and prints counts only. See services/normalize-urls.ts.
 */
import { config } from '../src/config.js';
import { DB_DRIVER } from '../src/lib/runtime.js';
import { normalizeUrls, reportLines } from '../src/services/normalize-urls.js';

function usage(message?: string): never {
  if (message) console.error(message);
  console.error('Usage: npm run normalize:urls -- [--apply] [--also-host <host[:port]>]…');
  process.exit(2);
}

async function main() {
  const args = process.argv.slice(2);
  let apply = false;
  const alsoHosts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--apply') apply = true;
    else if (a === '--dry-run') apply = false;
    else if (a === '--also-host') alsoHosts.push(args[++i] ?? usage('--also-host needs a value'));
    else if (a.startsWith('--also-host=')) alsoHosts.push(a.slice('--also-host='.length));
    else usage(`Unknown argument: ${a}`);
  }
  if (DB_DRIVER !== 'postgres') usage('normalize:urls is for a server\'s PostgreSQL database. A library on this Mac never stored absolute addresses.');

  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    const report = await normalizeUrls(client as any, { apply, alsoHosts });
    for (const line of reportLines(report)) console.log(line);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('normalize:urls failed; nothing was changed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
