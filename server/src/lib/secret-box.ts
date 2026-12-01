/**
 * ENCRYPTION AT REST for the secrets the server stores for a workspace (a provider's API key, a
 * custom model's key). Pure: no database, no environment but the one variable, no logging.
 *
 *   SETTINGS_ENCRYPTION_KEY   32 random bytes, as base64 (`openssl rand -base64 32`) or as 64
 *                             hex characters. The server's own; never in the database, never
 *                             in an answer, never in a log.
 *
 * AES-256-GCM. Every value gets its own random 96-bit nonce, and the row it belongs to is
 * bound in as ADDITIONAL DATA (`aadFor`: the workspace's id and the row's own name, such as
 * `api_key:fal`), so a ciphertext copied to another row or another workspace does not open.
 *
 * THE STORED FORM is one versioned string:
 *
 *     enc:v1:<nonce>:<ciphertext>:<tag>          (each part base64url, no padding)
 *
 * so a value from before encryption (plain text) is told apart at a glance and still read. No
 * provider key begins with `enc:v1:`; one that did is refused when it is stored.
 *
 * WHAT IT DOES NOT DO: it never falls back. A sealed value that does not open (another key,
 * another row, a damaged value) is an error that names the row (`SecretUnreadableError`),
 * never an empty key and never the stored text.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { HttpError } from './http-errors.js';

export const KEY_VARIABLE = 'SETTINGS_ENCRYPTION_KEY';
export const SEALED_PREFIX = 'enc:v1:';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** The variable is set but is not 32 bytes of base64 or hex. Says the form, never the value. */
export class EncryptionKeyError extends Error {
  constructor() {
    super(`${KEY_VARIABLE} must be 32 random bytes, as base64 (openssl rand -base64 32) or as 64 hex characters`);
    this.name = 'EncryptionKeyError';
  }
}

/**
 * A stored secret that cannot be read: it is sealed and the server has no key, or the key is
 * not the one it was sealed with, or the value was moved from another row or damaged.
 * `row` names the row (`api_key:fal`, `custom_model:<id>`); nothing of the value is in it.
 */
export class SecretUnreadableError extends HttpError {
  readonly code = 'secret_unreadable';
  constructor(readonly row: string, readonly reason: 'no_key' | 'wrong_key') {
    super(500, reason === 'no_key'
      ? `The stored secret ${row} is encrypted, and the server has no ${KEY_VARIABLE} to read it with`
      : `The stored secret ${row} cannot be read with the server's ${KEY_VARIABLE}: it was stored with another key, or the row was changed`,
    'secret_unreadable', { row, reason });
    this.name = 'SecretUnreadableError';
  }
}

/**
 * The key from the environment: null when the variable is not set, `EncryptionKeyError` when
 * it is set to something that is not 32 bytes. Hex is tried first (64 hex characters are also
 * valid base64, of 48 bytes).
 */
export function encryptionKey(env: Record<string, string | undefined> = process.env): Buffer | null {
  const text = (env[KEY_VARIABLE] ?? '').trim();
  if (!text) return null;
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) {
    const key = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (key.length === 32) return key;
  }
  throw new EncryptionKeyError();
}

/** What a row's value is bound to: the workspace and the row's own name. */
export function aadFor(workspaceId: string, row: string): string {
  return `flimmer|ws:${workspaceId.toLowerCase()}|${row}`;
}

export function isSealed(stored: string): boolean {
  return stored.startsWith(SEALED_PREFIX);
}

const b64 = (bytes: Buffer) => bytes.toString('base64url');

/** `plain` sealed for the row `aad` names. */
export function seal(plain: string, aad: string, key: Buffer): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const sealed = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${SEALED_PREFIX}${b64(nonce)}:${b64(sealed)}:${b64(cipher.getAuthTag())}`;
}

/**
 * The plain text of a sealed value, or null when it does not open with this key for this row
 * (another key, another row, a changed value, a form that is not `enc:v1:`). Never throws
 * with anything of the value in the message.
 */
export function unseal(stored: string, aad: string, key: Buffer): string | null {
  if (!isSealed(stored)) return null;
  const parts = stored.slice(SEALED_PREFIX.length).split(':');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]*$/.test(part))) return null;
  const [nonce, sealed, tag] = parts.map((part) => Buffer.from(part, 'base64url'));
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(sealed), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * What may be logged of an error from a statement that carried a secret: its kind, never its
 * message (a database error can quote the values of the statement it failed on).
 */
export function errorName(err: unknown): string {
  if (err instanceof Error) return `${err.name}${typeof (err as { code?: unknown }).code === 'string' ? ` (${(err as { code?: string }).code})` : ''}`;
  return typeof err;
}
