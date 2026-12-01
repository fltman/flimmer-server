/**
 * Local mode's configuration: what the app passes in the environment, and the secrets the
 * helper keeps itself. Called once by config.ts before anything else reads `process.env`.
 *
 *   FLIMMER_MODE=local          selects this mode
 *   DATA_DIR                    the data folder (database, uploads, secrets, lock). Required.
 *   BACKUP_DIR                  where backups go. Default: `Backups` next to DATA_DIR.
 *   FLIMMER_LOCAL_SECRET        the one-time secret every request must carry. Required, ≥ 32 chars.
 *   PORT                        loopback port; 0 or unset lets the system choose (reported on stdout).
 *   FLIMMER_LOCAL_NAME          display name for the local owner (first start only).
 *   FLIMMER_LANG                "sv" names the first workspace in Swedish.
 *   FFMPEG_PATH / FFPROBE_PATH  absolute paths to the media tools, when the app bundles them.
 *   OPENROUTER_API_KEY, …       the user's own provider keys, from the app's Keychain, in memory only.
 *
 * `.env` files are NOT read in local mode: nothing but the app decides what the helper gets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export interface LocalEnv {
  dataDir: string;
  backupDir: string;
  pgDir: string;
  secret: string;
}

let prepared: LocalEnv | null = null;

/** The prepared local configuration. Throws outside local mode. */
export function localEnv(): LocalEnv {
  if (!prepared) throw new Error('Not in local mode');
  return prepared;
}

interface StoredSecrets { jwtSecret: string; jwtRefreshSecret: string }

/**
 * The token-signing secrets: generated on first start, kept in `secrets.json` (0600) in the
 * data folder so sessions survive a restart of the helper.
 */
export function loadOrCreateSecrets(dataDir: string): StoredSecrets {
  const file = path.join(dataDir, 'secrets.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof parsed.jwtSecret === 'string' && parsed.jwtSecret.length >= 64
      && typeof parsed.jwtRefreshSecret === 'string' && parsed.jwtRefreshSecret.length >= 64) {
      fs.chmodSync(file, 0o600);
      return { jwtSecret: parsed.jwtSecret, jwtRefreshSecret: parsed.jwtRefreshSecret };
    }
  } catch { /* missing or unreadable: make new ones */ }
  const secrets: StoredSecrets = {
    jwtSecret: randomBytes(48).toString('hex'),
    jwtRefreshSecret: randomBytes(48).toString('hex'),
  };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(secrets), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return secrets;
}

/** Validates the environment, creates the folders and fills in what the rest of the server reads. */
export function prepareLocalEnv(env: NodeJS.ProcessEnv): { errors: string[] } {
  const errors: string[] = [];
  const dataDir = env.DATA_DIR?.trim();
  const secret = env.FLIMMER_LOCAL_SECRET ?? '';
  if (!dataDir || !path.isAbsolute(dataDir)) errors.push('DATA_DIR must be an absolute path');
  if (secret.length < 32) errors.push('FLIMMER_LOCAL_SECRET must be at least 32 characters');
  if (errors.length) return { errors };

  const backupDir = env.BACKUP_DIR?.trim() ? path.resolve(env.BACKUP_DIR.trim()) : path.join(path.dirname(dataDir!), 'Backups');
  const pgDir = path.join(dataDir!, 'pgdata');
  fs.mkdirSync(dataDir!, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const secrets = loadOrCreateSecrets(dataDir!);
  env.JWT_SECRET = secrets.jwtSecret;
  env.JWT_REFRESH_SECRET = secrets.jwtRefreshSecret;
  env.DB_DRIVER = 'pglite';
  env.PGLITE_DIR = pgDir;
  env.NODE_ENV ||= 'production';
  // No mail in local mode, whatever the environment says.
  delete env.SMTP_HOST;
  // The secret stays in this module, out of the environment child processes inherit.
  delete env.FLIMMER_LOCAL_SECRET;

  prepared = { dataDir: dataDir!, backupDir, pgDir, secret };
  return { errors: [] };
}
