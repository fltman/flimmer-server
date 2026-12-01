/**
 * Seals the secrets that are stored in plain text, IN PLACE (docs/SECRETS.md):
 *
 *   npm run secrets:encrypt               counts only: nothing is changed
 *   npm run secrets:encrypt -- --apply    writes
 *
 *   - the API keys workspaces have stored and the keys of custom models: encrypted with
 *     SETTINGS_ENCRYPTION_KEY (AES-256-GCM, each bound to its workspace and its own row);
 *   - the passwords of share links: hashed with bcrypt (this part needs no encryption key).
 *
 * It prints NUMBERS ONLY: never a key, a password, a name or an id. It can be run again and
 * again: a sealed row is never sealed twice, and a row that cannot be read with the server's
 * key is counted and left exactly as it is. The server reads both forms the whole time, so it
 * can keep running while this runs.
 *
 * Reads the same configuration as the server (`.env`), and the same database: take a
 * `pg_dump` first. Exit code 0 when nothing is left in plain text (or, in a dry run, when it
 * ran); 2 when rows cannot be read with the key; 1 on an error.
 */
import '../config.js';
import { runSecretsEncrypt } from '../services/secrets-cli.js';

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--apply');
if (unknown.length) {
  console.error(`Unknown argument(s): ${unknown.join(' ')}. Usage: npm run secrets:encrypt [-- --apply]`);
  process.exit(1);
}

try {
  const run = await runSecretsEncrypt({ apply: args.includes('--apply') });
  console.log(run.lines[0]);
  for (const line of run.lines.slice(1)) console.log(`  ${line}`);
  process.exit(run.exitCode);
} catch (err) {
  // The kind of error only: a database error can quote the values of the statement it failed on.
  console.error(`secrets:encrypt failed: ${err instanceof Error ? err.name : 'error'}${err instanceof Error && /SETTINGS_ENCRYPTION_KEY/.test(err.message) ? `: ${err.message}` : ''}`);
  process.exit(1);
}
