/**
 * THE ENCRYPTION KEY IS IN NO COPY (2026-11-17):
 * `SETTINGS_ENCRYPTION_KEY` (in local mode the app's Keychain item `settings-encryption-key`,
 * handed to the helper in its environment) is never in a backup, an export or a project package.
 * What it seals may be; the key never is: a copy that carried both would open every stored key.
 *
 *  - A REAL local backup (`writeBackup`, PGlite's own dump of the database, with media) of a
 *    database that holds a sealed key, taken while the key is in the environment: neither the
 *    key (as base64, as hex or as its raw bytes) nor the plain key it sealed is in the archive.
 *  - The source: the variable is read in one place (lib/secret-box.ts, `encryptionKey`), and
 *    nothing that writes a backup, an export or a package reads the environment wholesale.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { writeBackup } from '../src/local/backup.js';
import { seal, encryptionKey, KEY_VARIABLE } from '../src/lib/secret-box.js';
import { listDir, tempDir } from './helpers/tmp.js';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
function sources(dir: string): string[] {
  return listDir(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return fs.statSync(full).isDirectory() ? sources(full) : full.endsWith('.ts') ? [full] : [];
  });
}
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

test('a local backup taken with the key in the environment holds neither the key nor what it sealed in plain text', async () => {
  const dir = tempDir('key-backup');
  const raw = randomBytes(32);
  const key = raw.toString('base64');
  const env = { [KEY_VARIABLE]: key };
  const sealedKey = encryptionKey(env)!;
  const plainProviderKey = `not-a-key-${randomBytes(8).toString('hex')}`;
  const before = process.env[KEY_VARIABLE];
  process.env[KEY_VARIABLE] = key;
  const client = new PGlite(path.join(dir, 'pgdata'));
  try {
    await client.exec('create table workspace_settings (key text primary key, value text)');
    await client.query('insert into workspace_settings values ($1, $2)', ['api_key:openrouter', seal(plainProviderKey, 'flimmer|ws:test|api_key:openrouter', sealedKey)]);
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(uploads, 'a.txt'), 'media of the project');
    const name = await writeBackup(client, path.join(dir, 'Backups'), new Date(), { uploadsDir: uploads });
    const archive = zlib.gunzipSync(fs.readFileSync(path.join(dir, 'Backups', name)));
    const everything = [archive, ...fs.readdirSync(path.join(dir, 'Backups'), { recursive: true }).map(String)
      .map((f) => path.join(dir, 'Backups', f)).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f))];
    for (const blob of everything) {
      for (const [what, needle] of [['the key as base64', Buffer.from(key)], ['the key as hex', Buffer.from(raw.toString('hex'))], ['the key\'s raw bytes', raw],
        ['the plain provider key', Buffer.from(plainProviderKey)]] as const) {
        assert.equal(blob.indexOf(needle), -1, `${what} is not in the backup`);
      }
    }
    assert.ok(archive.indexOf(Buffer.from('enc:v1:')) >= 0, 'the sealed form is (the test looked at the right archive)');
  } finally {
    await client.close();
    if (before === undefined) delete process.env[KEY_VARIABLE]; else process.env[KEY_VARIABLE] = before;
  }
});

test('the variable is read in one place, and nothing that writes a copy reads the environment wholesale', () => {
  const readers: string[] = [];
  const wholesale: string[] = [];
  for (const file of sources(SRC)) {
    const name = path.relative(SRC, file);
    const text = code(fs.readFileSync(file, 'utf8'));
    if (/env\.SETTINGS_ENCRYPTION_KEY|env\[\s*['"`]SETTINGS_ENCRYPTION_KEY|env\[\s*KEY_VARIABLE\s*\]/.test(text)) readers.push(name);
    // The environment as a whole, written or sent somewhere: `JSON.stringify(process.env)`,
    // `{ ...process.env }` into a file, `Object.entries(process.env)`.
    if (/JSON\.stringify\(\s*process\.env|Object\.(entries|keys|values)\(\s*process\.env|\.\.\.process\.env/.test(text)) wholesale.push(name);
  }
  assert.deepEqual(readers, ['lib/secret-box.ts']);
  // Only places that start a child process with the server's environment (ffmpeg, the tests'
  // own helper), never a backup, an export, a zip or a package.
  for (const name of wholesale) assert.ok(!/backup|export|zip|package|snapshot|share/i.test(name), `${name} reads the whole environment`);
});
