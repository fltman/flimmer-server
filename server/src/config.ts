/**
 * Startup configuration. Imported first by `index.ts` (and by modules that need a
 * required value), so it runs before anything else reads `process.env`.
 *
 * All configuration comes from environment variables, optionally loaded from `.env`
 * files. Precedence (dotenv never overrides a variable that is already set):
 *   1. the real process environment
 *   2. server/.env
 *   3. .env in the repository root
 *
 * Local mode (`FLIMMER_MODE=local`, the app's helper) reads no `.env` file: see local/env.ts.
 * `FLIMMER_NO_DOTENV=1` skips the `.env` files too: `npm run test:bare` uses it to prove that no
 * test depends on a developer's own `.env` (and its real secrets).
 *
 * See `.env.example` in the repository root for every variable the server reads.
 */
import { config as loadDotenv } from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { checkEnv } from './lib/env-check.js';
import { STANDALONE } from './lib/runtime.js';
import { prepareLocalEnv } from './local/env.js';
import { emit, EXIT } from './local/protocol.js';
import { mirrorProviderEnv } from './lib/provider-keys.js';

// This file lives in server/src (dev) or server/dist (build); either way `..` is server/.
const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(SERVER_DIR, '..');

if (STANDALONE) {
  // Local mode (the app's helper): the app decides everything through the environment, the
  // helper keeps its own token secrets in the data folder, and `.env` files are never read.
  const { errors } = prepareLocalEnv(process.env);
  if (errors.length) {
    emit({ event: 'fatal', code: 'config', message: errors.join('; ') });
    process.exit(EXIT.config);
  }
} else if (process.env.FLIMMER_NO_DOTENV !== '1') {
  for (const file of [path.join(SERVER_DIR, '.env'), path.join(REPO_ROOT, '.env')]) {
    loadDotenv({ path: file, quiet: true });
  }
}

// One variable per provider is enough (FAL_KEY or FAL_API_KEY, GOOGLE_AI_API_KEY or GOOGLE_API_KEY).
mirrorProviderEnv(process.env);

const { errors, warnings } = checkEnv(process.env);

for (const w of warnings) console.warn(`[config] Warning: ${w}`);

if (errors.length) {
  console.error([
    '',
    'Flimmer server: configuration error, refusing to start.',
    ...errors.map((e) => `  - ${e}`),
    '',
    'Set these as environment variables or in a .env file (repository root or server/).',
    'See .env.example in the repository root for what each variable does.',
    '',
  ].join('\n'));
  process.exit(1);
}

export const config = {
  /** Unset with the embedded database (DB_DRIVER=pglite, local mode). */
  databaseUrl: process.env.DATABASE_URL ?? '',
  jwtSecret: process.env.JWT_SECRET!,
  jwtRefreshSecret: process.env.JWT_REFRESH_SECRET!,
  smtpHost: process.env.SMTP_HOST?.trim() || undefined,
  smtpFrom: process.env.SMTP_FROM?.trim() || undefined,
} as const;
