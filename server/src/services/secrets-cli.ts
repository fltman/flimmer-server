/**
 * What `npm run secrets:encrypt` does (src/cli/secrets-encrypt.ts is its command line), as a
 * function, so that a test can run it against a test database and read what it would print.
 *
 * It answers LINES OF NUMBERS: never a key, a password, a name or an id.
 */
import { KEY_VARIABLE } from '../lib/secret-box.js';
import { encryptionConfigured, hashPlainSharePasswords, sealStoredSecrets } from './secret-store.js';

export interface SecretsRun {
  /** What to print. */
  lines: string[];
  /** 0: done (in a dry run: it ran); 2: rows that cannot be read with the key were left as they are. */
  exitCode: 0 | 2;
  /** Rows changed (always 0 in a dry run). */
  changed: number;
  /** Rows still in plain text after the run. */
  plaintextLeft: number;
}

export async function runSecretsEncrypt(opts: { apply: boolean }): Promise<SecretsRun> {
  const { apply } = opts;
  const lines: string[] = [];
  let unreadable = 0;
  let changed = 0;
  let plaintextLeft = 0;
  if (encryptionConfigured()) {
    const sealed = await sealStoredSecrets({ apply });
    for (const [what, r] of [['workspace API keys', sealed.apiKeys], ['custom model keys', sealed.customModels]] as const) {
      lines.push(`${what}: ${r.total} stored; ${r.sealed} already encrypted, ${r.plaintext} in plain text${apply ? ` (${r.changed} encrypted now)` : ''}, ${r.unreadable} that cannot be read with this key`);
      unreadable += r.unreadable;
      changed += r.changed;
      plaintextLeft += r.plaintext - r.changed;
    }
  } else {
    lines.push(`workspace API keys and custom model keys: NOT looked at: ${KEY_VARIABLE} is not set (openssl rand -base64 32), so there is nothing to encrypt them with`);
  }
  const hashed = await hashPlainSharePasswords({ apply });
  changed += hashed.changed;
  plaintextLeft += apply ? Math.max(hashed.plaintext - hashed.changed, 0) : hashed.plaintext;
  lines.push(`share link passwords: ${hashed.total} links with a password; ${hashed.hashed} already hashed, ${hashed.plaintext} in plain text${apply ? ` (${hashed.changed} hashed now)` : ''}`);
  lines.unshift(apply ? 'secrets:encrypt, written:' : 'secrets:encrypt, DRY RUN (nothing changed; add -- --apply to write):');
  if (unreadable) {
    lines.push(`${unreadable} row(s) cannot be read with the ${KEY_VARIABLE} that is set: they were stored with another key. They were left as they are.`);
  }
  return { lines, exitCode: unreadable ? 2 : 0, changed, plaintextLeft };
}
