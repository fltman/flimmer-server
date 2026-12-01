/**
 * THE INVENTORY OF SECRETS IS COMPLETE (docs/SECRETS.md).
 *
 * A new database column, a new environment variable or a new workspace setting whose name
 * suggests a secret (`key`, `secret`, `token`, `password`) fails here until docs/SECRETS.md
 * names it: where it is, in what form, who can read it and how it is changed. A name that is
 * NOT a secret is listed below with the reason, so the list of exceptions is read too.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const SERVER = path.resolve(import.meta.dirname, '..');
const SECRETS = fs.readFileSync(path.join(SERVER, '..', 'docs', 'SECRETS.md'), 'utf8');
const SUSPECT = /key|secret|token|password|passwd|credential/i;
/** In backticks in the inventory, alone or as part of a longer name (`users.password_hash`). */
const named = (name: string) => new RegExp('`[^`\\n]*\\b' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b[^`\\n]*`').test(SECRETS);

function sources(dir: string): { file: string; text: string }[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(full);
    return /\.(ts|mjs)$/.test(entry.name) ? [{ file: path.relative(SERVER, full), text: fs.readFileSync(full, 'utf8') }] : [];
  });
}
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((line) => line.replace(/(^|\s)\/\/.*$/, '')).join('\n');

test('every database column whose name suggests a secret is in the inventory', () => {
  const schema = fs.readFileSync(path.join(SERVER, 'src/db/schema.ts'), 'utf8');
  /** Names that are not secrets, with why. */
  const NOT_A_SECRET: Record<string, string> = {
    'workspace_settings.key': 'the NAME of a setting (the inventory says so)',
  };
  const columns: string[] = [];
  let table = '';
  for (const line of schema.split('\n')) {
    const start = /pgTable\('([a-z0-9_]+)'/.exec(line);
    if (start) table = start[1];
    const column = /^\s+\w+:\s*\w+\('([a-z0-9_]+)'/.exec(line);
    if (column && table && SUSPECT.test(column[1])) columns.push(`${table}.${column[1]}`);
  }
  assert.ok(columns.length >= 8, `only ${columns.length} such columns were found: the test no longer reads the schema right`);
  for (const expected of ['users.password_hash', 'users.password_reset_token_hash', 'share_links.token', 'share_links.password_hash', 'custom_models.api_key']) {
    assert.ok(columns.includes(expected), `${expected} was not found in the schema`);
  }
  const missing = columns.filter((column) => !named(column) && !(column in NOT_A_SECRET));
  assert.deepEqual(missing, [], 'columns that look like secrets and are not in docs/SECRETS.md');
  for (const column of Object.keys(NOT_A_SECRET)) assert.ok(columns.includes(column) && named(column), `${column} is excepted but not in the schema or the inventory`);
});

test('every environment variable whose name suggests a secret is in the inventory', () => {
  const NOT_A_SECRET: Record<string, string> = {};
  const variables = new Set<string>();
  for (const { text } of [...sources(path.join(SERVER, 'src')), ...sources(path.join(SERVER, 'scripts'))]) {
    const body = code(text);
    for (const m of body.matchAll(/\benv(?:\.|\[['"])([A-Z][A-Z0-9_]{2,})/g)) variables.add(m[1]);
    // Names in a list of variables (`PROVIDER_ENV`, `REQUIRED_VARS`).
    for (const m of body.matchAll(/'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)'/g)) variables.add(m[1]);
  }
  const suspects = [...variables].filter((name) => SUSPECT.test(name) || /_PASS$/.test(name)).sort();
  for (const expected of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'SETTINGS_ENCRYPTION_KEY', 'FLIMMER_LOCAL_SECRET', 'OPENROUTER_API_KEY', 'FAL_KEY', 'ELEVENLABS_API_KEY', 'SMTP_PASS']) {
    assert.ok(suspects.includes(expected), `${expected} was not found in the sources`);
  }
  const missing = suspects.filter((name) => !named(name) && !(name in NOT_A_SECRET));
  assert.deepEqual(missing, [], 'environment variables that look like secrets and are not in docs/SECRETS.md');
  // And .env.example names the encryption key without a value.
  const example = fs.readFileSync(path.join(SERVER, '..', '.env.example'), 'utf8');
  assert.match(example, /^# SETTINGS_ENCRYPTION_KEY=$/m);
  assert.match(example, /openssl rand -base64 32/);
});

test('every workspace setting whose name suggests a secret is in the inventory', () => {
  // The names settings are stored under: the literals given to the settings helpers, and the
  // constants (`…_KEY = '…'`, `…_PREFIX = '…'`) of the files that use the settings table.
  const names = new Set<string>();
  for (const { text } of sources(path.join(SERVER, 'src'))) {
    const body = code(text);
    if (!/workspaceSettings|WsSetting/.test(body)) continue;
    for (const m of body.matchAll(/(?:get|set|delete)WsSetting\(\s*\w+,\s*[`'"]([^`'"$]+)/g)) names.add(m[1]);
    for (const m of body.matchAll(/\b[A-Z_]*(?:KEY|PREFIX)\s*=\s*'([a-z0-9_:]+)'/g)) names.add(m[1]);
    for (const m of body.matchAll(/\[[^\]]*,\s*'([a-z_]+)'\]/g)) names.add(m[1]);
    for (const m of body.matchAll(/workspaceSettings\.key,\s*[`'"]([^`'"$]+)/g)) names.add(m[1]);
  }
  assert.ok(names.has('api_key:') && names.has('default_model'), `the settings' names were not found: ${[...names].join(', ')}`);
  const suspects = [...names].filter((name) => SUSPECT.test(name)).sort();
  const missing = suspects.filter((name) => !named(name.replace(/:$/, '')));
  assert.deepEqual(missing, [], 'workspace settings that look like secrets and are not in docs/SECRETS.md');
});

test('the inventory says the form of each stored secret, and why a share token is plain', () => {
  for (const phrase of [
    /`workspace_settings`, the rows named `api_key:<provider>`.*\*\*sealed\*\*/,
    /`custom_models\.api_key`.*\*\*sealed\*\*/,
    /`users\.password_hash`.*\*\*hash\*\*/,
    /`users\.password_reset_token_hash`.*\*\*hash\*\* \(SHA-256\)/,
    /`share_links\.password_hash`.*\*\*hash\*\* \(bcrypt/,
    /`share_links\.token`.*\*\*plain\*\*, deliberately/,
    /## Share link tokens[\s\S]*a hash cannot be shown/,
    /## Backups[\s\S]*pg_dump[\s\S]*Local mode's automatic backups/,
  ]) assert.match(SECRETS, phrase);
  // The README points here.
  const readme = fs.readFileSync(path.join(SERVER, '..', 'README.md'), 'utf8');
  assert.match(readme, /docs\/SECRETS\.md/);
});
