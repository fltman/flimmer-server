/**
 * Pure validation of the server's environment. `config.ts` runs this at startup and
 * refuses to start on errors; kept separate (no side effects) so it can be unit tested.
 */

import { KEY_VARIABLE, encryptionKey } from './secret-box.js';
import { registrationSetting } from './registration.js';
import { TRUST_PROXY_UNCHOSEN, trustProxySetting } from './trust-proxy.js';

/** Variables the server cannot run without. There are no built-in fallbacks. */
export const REQUIRED_VARS = ['DATABASE_URL', 'JWT_SECRET', 'JWT_REFRESH_SECRET'] as const;

/** Example/placeholder values that have appeared in this repo's samples and old defaults. */
export const PLACEHOLDER_SECRETS = [
  'dev-secret-change-in-production',
  'change-this-to-a-random-secret',
  'change-this-to-another-random-secret',
  'dev-secret',
  'dev-refresh-secret',
];

/**
 * Words that mark a value as a placeholder, not a secret. With NODE_ENV=production a secret
 * that CONTAINS one (in any case) is refused; otherwise only the exact samples above are.
 * None of them can occur in a hex secret, and in a base64 one only by a chance of about 1 in 10^14.
 */
export const PLACEHOLDER_WORDS = [
  ...PLACEHOLDER_SECRETS,
  'changeme', 'change-me', 'change_me', 'change-this', 'replace-me', 'replaceme', 'your-secret', 'yoursecret', 'placeholder',
];

/** The secrets a placeholder is looked for in. */
export const PLACEHOLDER_CHECKED = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'SETTINGS_ENCRYPTION_KEY'] as const;

/**
 * The shortest JWT secret a server in production accepts, in bytes of the value as given
 * (`openssl rand -hex 32` makes 64). The encryption key is exactly 32 bytes after decoding, in
 * every mode (lib/secret-box.ts).
 */
export const MIN_JWT_SECRET_BYTES = 32;

/** The bundled docker-compose.yml's development passwords: never in a server with NODE_ENV=production. */
export const DEVELOPMENT_DATABASE_PASSWORD = 'videoproducer_dev';
export const DEVELOPMENT_MINIO_CREDENTIAL = 'minioadmin';

const hasPlaceholder = (v: string) => PLACEHOLDER_WORDS.some((word) => v.toLowerCase().includes(word));

export interface EnvCheckResult {
  errors: string[];
  warnings: string[];
}

function value(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? '').trim();
}

export function checkEnv(env: Record<string, string | undefined>): EnvCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // The embedded database (DB_DRIVER=pglite, or local mode) has no connection string.
  const embedded = value(env, 'DB_DRIVER') === 'pglite' || value(env, 'FLIMMER_MODE') === 'local';
  const missing = REQUIRED_VARS.filter((k) => !value(env, k) && !(embedded && k === 'DATABASE_URL'));
  if (missing.length) {
    errors.push(`Missing required environment variable(s): ${missing.join(', ')}`);
  }

  // A server in production (not local mode, whose secrets the helper makes itself) refuses the
  // development passwords and every placeholder. Each error names the variable, never its value.
  const production = value(env, 'NODE_ENV') === 'production' && value(env, 'FLIMMER_MODE') !== 'local';
  const refused = new Set<string>();
  if (production) {
    if (value(env, 'DATABASE_URL').includes(DEVELOPMENT_DATABASE_PASSWORD)) {
      errors.push('DATABASE_URL has the development database password of the bundled docker-compose.yml; with NODE_ENV=production give the database a password of its own (e.g. `openssl rand -hex 24`)');
    }
    for (const key of Object.keys(env).sort()) {
      if ((env[key] ?? '').toLowerCase().includes(DEVELOPMENT_MINIO_CREDENTIAL)) {
        errors.push(`${key} has the MinIO development credentials of the bundled docker-compose.yml; with NODE_ENV=production remove it (the server reads no MinIO setting) or give it a value of its own`);
      }
    }
    for (const key of PLACEHOLDER_CHECKED) {
      if (hasPlaceholder(value(env, key))) {
        refused.add(key);
        errors.push(`${key} contains a known placeholder; with NODE_ENV=production generate a random one (\`openssl rand -${key === 'SETTINGS_ENCRYPTION_KEY' ? 'base64' : 'hex'} 32\`)`);
      }
    }
    // Too short to be a secret (a trial: JWT_SECRET=x started a server in production),
    // and one secret for both kinds of token. Neither the value nor its length is said.
    for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET'] as const) {
      const v = value(env, key);
      if (v && !refused.has(key) && Buffer.byteLength(v, 'utf8') < MIN_JWT_SECRET_BYTES) {
        refused.add(key);
        errors.push(`${key} is shorter than ${MIN_JWT_SECRET_BYTES} bytes; with NODE_ENV=production generate a random one (\`openssl rand -hex 32\`)`);
      }
    }
    const access = value(env, 'JWT_SECRET');
    if (access && access === value(env, 'JWT_REFRESH_SECRET') && !refused.has('JWT_SECRET') && !refused.has('JWT_REFRESH_SECRET')) {
      errors.push('JWT_SECRET and JWT_REFRESH_SECRET are the same; with NODE_ENV=production give each its own (`openssl rand -hex 32`, once for each)');
    }
    // The key of a share link's signed thumbnails (lib/media-signature.ts). Missing: the
    // server starts, signs nothing and accepts no signature (a share page has no pictures).
    const signing = value(env, 'MEDIA_SIGNING_SECRET');
    if (!signing) {
      warnings.push('MEDIA_SIGNING_SECRET is not set: with NODE_ENV=production nothing is signed, so a share link\'s page shows no pictures; set one of its own (`openssl rand -hex 32`)');
    } else if (hasPlaceholder(signing) || Buffer.byteLength(signing, 'utf8') < MIN_JWT_SECRET_BYTES) {
      errors.push(`MEDIA_SIGNING_SECRET is shorter than ${MIN_JWT_SECRET_BYTES} bytes or a placeholder; with NODE_ENV=production generate a random one (\`openssl rand -hex 32\`)`);
    } else if (signing === access || signing === value(env, 'JWT_REFRESH_SECRET')) {
      errors.push('MEDIA_SIGNING_SECRET is the same as a JWT secret; with NODE_ENV=production give it its own (`openssl rand -hex 32`)');
    }
  }

  // Placeholder secrets: fatal unless NODE_ENV is explicitly "development".
  const isDevelopment = value(env, 'NODE_ENV') === 'development';
  for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET']) {
    const v = value(env, key);
    if (v && PLACEHOLDER_SECRETS.includes(v) && !refused.has(key)) {
      const msg = `${key} is set to a known placeholder value; generate a random secret (e.g. \`openssl rand -hex 32\`)`;
      if (isDevelopment) warnings.push(`${msg}. Allowed only because NODE_ENV=development.`);
      else errors.push(`${msg}. Placeholder secrets are only accepted with NODE_ENV=development.`);
    }
  }

  // Outgoing email: the sender address has no default.
  if (value(env, 'SMTP_HOST') && !value(env, 'SMTP_FROM')) {
    errors.push('SMTP_HOST is set but SMTP_FROM is missing; set the sender address, e.g. SMTP_FROM="Flimmer <noreply@example.com>"');
  }

  // Who may register (lib/registration.ts) and which proxy is believed (lib/trust-proxy.ts).
  if (registrationSetting(env) === null) {
    errors.push('REGISTRATION must be "open" or "closed" (unset: closed with NODE_ENV=production, open otherwise)');
  }
  const proxy = trustProxySetting(env);
  if (proxy.error) errors.push(proxy.error);
  // A server in production that listens on the loopback only is behind a proxy, or reached on
  // this machine alone: which one must be said (TRUST_PROXY=loopback or none). Left unsaid, a
  // proxy would make every client one sender for the limits, so the server does not start.
  const host = value(env, 'HOST');
  if (value(env, 'NODE_ENV') === 'production' && value(env, 'FLIMMER_MODE') !== 'local'
    && (host === '127.0.0.1' || host === '::1' || host === 'localhost') && !proxy.chosen) {
    errors.push(`HOST=${host} and TRUST_PROXY is not set: ${TRUST_PROXY_UNCHOSEN}`);
  }

  // Encryption at rest for the keys workspaces store (lib/secret-box.ts). Not in local mode:
  // a helper stores no key at all. One line, and never anything of a value.
  if (value(env, 'FLIMMER_MODE') !== 'local' && !refused.has(KEY_VARIABLE)) {
    try {
      if (!encryptionKey(env)) {
        warnings.push(`${KEY_VARIABLE} is not set: the API keys that workspaces store are kept in PLAIN TEXT in the database. Set it to 32 random bytes (\`openssl rand -base64 32\`), restart, and run \`npm run secrets:encrypt -- --apply\` (see docs/SECRETS.md)`);
      }
    } catch (err) {
      errors.push((err as Error).message);
    }
  }

  return { errors, warnings };
}
