/**
 * THE ONE PLACE THAT READS AND WRITES A STORED SECRET.
 *
 * Two kinds of secret are stored for a workspace:
 *
 *   - a provider's API key: `workspace_settings`, the rows named `api_key:<provider>`;
 *   - a custom (BYOK) model's key: `custom_models.api_key`.
 *
 * No route and no other service touches those rows or that column: they ask here.
 * `test/secret-store.test.ts` reads the sources and fails when another file names the
 * `custom_models` table or an `api_key:` row. The full list of what the server and the app keep
 * secret, and in what form, is docs/SECRETS.md.
 *
 * HOW A SECRET IS STORED (lib/secret-box.ts):
 *
 *   - with `SETTINGS_ENCRYPTION_KEY`: sealed (`enc:v1:…`, AES-256-GCM), bound to its workspace
 *     and its own row, so a value moved to another row or workspace does not open;
 *   - without it: in plain text, as before, and the server says so when it starts and to the
 *     workspace's administrators (`keyStorage` in `GET /workspaces/:id/settings`).
 *
 * WHAT IS READ: both forms. A plain value from before encryption is read as it is until
 * `npm run secrets:encrypt -- --apply` has sealed it. A sealed value that does not open is an
 * ERROR FOR THAT ROW (`SecretUnreadableError`: no key, or not the key it was sealed with): it
 * is never read as "no key" (the call would then run on the server's own key, on another
 * pocket's money) and nothing here ever writes over it. Only an administrator's own
 * `PUT …/api-keys` or the model's removal replaces or removes such a row.
 *
 * LOCAL MODE (the app's helper): provider keys are never stored (the route refuses), and a
 * custom model's key is NOT in the database either: the app keeps it in its Keychain and
 * hands it to the running helper (lib/local-keys.ts). The column holds '' there. A key that
 * an older version stored is still read until the app has moved it out (`localStoredKeys`,
 * `clearLocalStoredKeys`: the scrub).
 *
 * Nothing here logs, and no error it throws carries a value.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, like, ne, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { customModels, workspaceSettings } from '../db/schema.js';
import { STANDALONE } from '../lib/runtime.js';
import { localCustomModelKey } from '../lib/local-keys.js';
import { SecretUnreadableError, aadFor, encryptionKey, isSealed, seal, unseal } from '../lib/secret-box.js';

const API_KEY_PREFIX = 'api_key:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The name of a provider key's row: what the value is bound to, and what an error names. */
export const apiKeyRow = (provider: string) => `${API_KEY_PREFIX}${provider}`;
/** The name a custom model's key is bound to. */
export const customModelRow = (modelId: string) => `custom_model:${modelId}`;

/** A stored secret as read: its value, or why it cannot be read. Never both, never neither. */
export type ReadSecret = { value: string; sealed: boolean } | { unreadable: SecretUnreadableError };

/** True when the server has an encryption key (and so seals what it stores). Throws `EncryptionKeyError` for a malformed one. */
export function encryptionConfigured(): boolean {
  return encryptionKey() !== null;
}

/** The stored text for `plain` in the row `row` of `workspaceId`: sealed with a key, plain without. */
function toStored(plain: string, workspaceId: string, row: string): string {
  if (isSealed(plain)) throw new Error('A secret may not begin with the marker of a sealed value');
  const key = encryptionKey();
  return key ? seal(plain, aadFor(workspaceId, row), key) : plain;
}

/** What a stored text says. */
function fromStored(stored: string, workspaceId: string, row: string): ReadSecret {
  if (!isSealed(stored)) return { value: stored, sealed: false };
  const key = encryptionKey();
  if (!key) return { unreadable: new SecretUnreadableError(row, 'no_key') };
  const plain = unseal(stored, aadFor(workspaceId, row), key);
  return plain === null ? { unreadable: new SecretUnreadableError(row, 'wrong_key') } : { value: plain, sealed: true };
}

// MARK: - Provider keys of a workspace

/**
 * Every provider key the workspace has stored, by the provider's name as the settings know it
 * (`fal`, `google_ai`). Empty for no or an unknown workspace. A row that cannot be read is in
 * the map as `unreadable`.
 */
export async function readWorkspaceKeys(workspaceId: string | undefined): Promise<Map<string, ReadSecret>> {
  const keys = new Map<string, ReadSecret>();
  if (!workspaceId || !UUID.test(workspaceId)) return keys;
  const rows = await db.select({ key: workspaceSettings.key, value: workspaceSettings.value })
    .from(workspaceSettings)
    .where(and(eq(workspaceSettings.workspaceId, workspaceId), like(workspaceSettings.key, `${API_KEY_PREFIX}%`)));
  for (const row of rows) {
    const stored = row.value?.trim();
    if (!stored) continue;
    keys.set(row.key.slice(API_KEY_PREFIX.length), fromStored(stored, workspaceId, row.key));
  }
  return keys;
}

/** Stores (or replaces) the workspace's key for a provider. The administrator's own act. */
export async function writeWorkspaceKey(workspaceId: string, provider: string, key: string): Promise<void> {
  const row = apiKeyRow(provider);
  const value = toStored(key, workspaceId, row);
  const existing = await db.select({ id: workspaceSettings.id }).from(workspaceSettings)
    .where(and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.key, row)));
  if (existing.length) {
    await db.update(workspaceSettings).set({ value, updatedAt: new Date() }).where(eq(workspaceSettings.id, existing[0].id));
    // Never two rows for one provider.
    if (existing.length > 1) await db.delete(workspaceSettings).where(inArray(workspaceSettings.id, existing.slice(1).map((e) => e.id)));
  } else {
    await db.insert(workspaceSettings).values({ workspaceId, key: row, value });
  }
}

/** Removes the workspace's key for a provider. True when there was one. */
export async function removeWorkspaceKey(workspaceId: string, provider: string): Promise<boolean> {
  const removed = await db.delete(workspaceSettings)
    .where(and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.key, apiKeyRow(provider))))
    .returning({ id: workspaceSettings.id });
  return removed.length > 0;
}

// MARK: - Custom models

/** A custom model without its key: what a list and an answer may carry. */
export interface CustomModelInfo {
  id: string;
  workspaceId: string;
  name: string;
  modelId: string;
  baseUrl: string;
  type: string;
  createdAt: Date;
}

const INFO = {
  id: customModels.id, workspaceId: customModels.workspaceId, name: customModels.name, modelId: customModels.modelId,
  baseUrl: customModels.baseUrl, type: customModels.type, createdAt: customModels.createdAt,
};

/** A custom model's key as stored for it, or '' when it has none. */
function customModelKey(row: { id: string; workspaceId: string; apiKey: string }): ReadSecret {
  if (STANDALONE) {
    // The app's key (Keychain → the running helper); a key an older version left in the
    // database is read until the app has moved it out.
    const handed = localCustomModelKey(row.id);
    if (handed) return { value: handed, sealed: false };
  }
  if (!row.apiKey) return { value: '', sealed: false };
  return fromStored(row.apiKey, row.workspaceId, customModelRow(row.id));
}

/** The workspace's custom models, newest first, each with its key as read (for masking; never sent). */
export async function listCustomModels(workspaceId: string): Promise<(CustomModelInfo & { key: ReadSecret })[]> {
  const rows = await db.select().from(customModels).where(eq(customModels.workspaceId, workspaceId)).orderBy(desc(customModels.createdAt));
  return rows.map(({ apiKey, ...info }) => ({ ...info, key: customModelKey({ id: info.id, workspaceId: info.workspaceId, apiKey }) }));
}

/** The workspace's custom models without anything of their keys (the model picker). */
export async function listCustomModelInfo(workspaceId: string): Promise<CustomModelInfo[]> {
  return db.select(INFO).from(customModels).where(eq(customModels.workspaceId, workspaceId));
}

/**
 * Registers a custom model with its key. On a server the key is stored sealed (or plain
 * without an encryption key); in local mode it is NOT stored: the caller (the app) keeps it,
 * and the helper holds it in memory from this call on.
 */
export async function createCustomModel(input: { workspaceId: string; name: string; modelId: string; baseUrl: string; apiKey: string; type: string }):
Promise<CustomModelInfo & { key: ReadSecret }> {
  const id = randomUUID();
  const stored = STANDALONE ? '' : toStored(input.apiKey, input.workspaceId, customModelRow(id));
  const [row] = await db.insert(customModels).values({
    id, workspaceId: input.workspaceId, name: input.name, modelId: input.modelId, baseUrl: input.baseUrl, apiKey: stored, type: input.type,
  }).returning(INFO);
  if (STANDALONE) {
    const { applyLocalKeys } = await import('../lib/local-keys.js');
    applyLocalKeys({ customModels: { [id]: input.apiKey } });
  }
  return { ...row, key: { value: input.apiKey, sealed: !STANDALONE && isSealed(stored) } };
}

/** Removes a custom model of the workspace, with its key. True when there was one. */
export async function deleteCustomModel(workspaceId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const deleted = await db.delete(customModels)
    .where(and(eq(customModels.id, id), eq(customModels.workspaceId, workspaceId)))
    .returning({ id: customModels.id });
  if (deleted.length && STANDALONE) {
    const { applyLocalKeys } = await import('../lib/local-keys.js');
    applyLocalKeys({ customModels: { [id]: null } });
  }
  return deleted.length > 0;
}

/**
 * What a call to a custom model runs on: its address, its model name and its key. Undefined
 * when the model is not this workspace's. Throws `SecretUnreadableError` for a key that
 * cannot be read; an empty `apiKey` means the model has no key (local mode: the app has not
 * handed one over).
 */
export async function customModelCall(workspaceId: string, id: string): Promise<{ baseUrl: string; modelId: string; apiKey: string } | undefined> {
  if (!UUID.test(id)) return undefined;
  const [row] = await db.select().from(customModels).where(and(eq(customModels.id, id), eq(customModels.workspaceId, workspaceId)));
  if (!row) return undefined;
  const key = customModelKey(row);
  if ('unreadable' in key) throw key.unreadable;
  return { baseUrl: row.baseUrl, modelId: row.modelId, apiKey: key.value };
}

// MARK: - Local mode: the keys an older version left in the database

/**
 * LOCAL MODE ONLY. The custom-model keys that are still in the local database, by model id:
 * what the app moves into its Keychain. Given only over the helper's own channel.
 */
export async function localStoredKeys(): Promise<Record<string, string>> {
  if (!STANDALONE) throw new Error('Only in local mode');
  const rows = await db.select({ id: customModels.id, workspaceId: customModels.workspaceId, apiKey: customModels.apiKey })
    .from(customModels).where(ne(customModels.apiKey, ''));
  const out: Record<string, string> = {};
  for (const row of rows) {
    const read = fromStored(row.apiKey, row.workspaceId, customModelRow(row.id));
    if ('value' in read && read.value) out[row.id] = read.value;
  }
  return out;
}

/** LOCAL MODE ONLY. The ids of every custom model, so the app can hand each its key from the Keychain. */
export async function localCustomModelIds(): Promise<string[]> {
  if (!STANDALONE) throw new Error('Only in local mode');
  return (await db.select({ id: customModels.id }).from(customModels)).map((row) => row.id).sort();
}

/**
 * LOCAL MODE ONLY. The app says these models' keys are safely in its Keychain: the helper
 * keeps each in memory and EMPTIES the column. Only the ids named, and only a row whose key
 * the helper could read; returns the ids that were emptied.
 */
export async function clearLocalStoredKeys(ids: string[]): Promise<string[]> {
  if (!STANDALONE) throw new Error('Only in local mode');
  const stored = await localStoredKeys();
  const { applyLocalKeys } = await import('../lib/local-keys.js');
  const cleared: string[] = [];
  for (const id of ids) {
    if (!UUID.test(id) || !(id in stored)) continue;
    if (!localCustomModelKey(id)) applyLocalKeys({ customModels: { [id]: stored[id] } });
    await db.update(customModels).set({ apiKey: '' }).where(eq(customModels.id, id));
    cleared.push(id);
  }
  if (cleared.length) {
    // An emptied column leaves the old row version in the table's file until it is rewritten:
    // rewrite the (small) table now, and let the log be recycled. Best effort: the keys are
    // already out of every row a query can see.
    try {
      await db.execute(sql`VACUUM FULL custom_models`);
      await db.execute(sql`CHECKPOINT`);
    } catch { /* the rows are emptied; the old versions go with the next vacuum */ }
  }
  return cleared;
}

// MARK: - The state of what is stored (for the administrators, the start log and the script)

export interface KeyStorage {
  /** Whether the server seals what it stores (it has `SETTINGS_ENCRYPTION_KEY`). */
  encrypted: boolean;
  /** Stored keys of this workspace that are still in plain text: their rows' names. */
  plaintext: string[];
  /** Stored keys of this workspace that cannot be read, with why: their rows' names. */
  unreadable: { row: string; reason: 'no_key' | 'wrong_key' }[];
}

/** Names and states for one workspace. Never a value. */
export async function keyStorage(workspaceId: string): Promise<KeyStorage> {
  const out: KeyStorage = { encrypted: encryptionConfigured(), plaintext: [], unreadable: [] };
  const note = (row: string, read: ReadSecret) => {
    if ('unreadable' in read) out.unreadable.push({ row, reason: read.unreadable.reason });
    else if (read.value && !read.sealed) out.plaintext.push(row);
  };
  for (const [provider, read] of await readWorkspaceKeys(workspaceId)) note(apiKeyRow(provider), read);
  if (!STANDALONE) for (const model of await listCustomModels(workspaceId)) note(customModelRow(model.id), model.key);
  out.plaintext.sort();
  out.unreadable.sort((a, b) => a.row.localeCompare(b.row));
  return out;
}

export interface SealReport {
  /** Rows that hold a secret, in all. */
  total: number;
  /** In plain text now (what `--apply` seals, or sealed in this run). */
  plaintext: number;
  /** Already sealed and readable with the server's key. */
  sealed: number;
  /** Sealed and NOT readable with the server's key: left exactly as they are. */
  unreadable: number;
  /** Rows this run sealed (0 in a dry run). */
  changed: number;
}

/**
 * `npm run secrets:encrypt`: seals every stored secret that is still in plain text, IN PLACE.
 * Without `apply` it only counts. Idempotent: a sealed row is never sealed again, and a row
 * that does not open is never touched. Each row is changed only if it still holds exactly the
 * plain text that was read (so a key saved meanwhile is not lost). Needs the encryption key.
 */
export async function sealStoredSecrets(opts: { apply: boolean }): Promise<{ apiKeys: SealReport; customModels: SealReport }> {
  const key = encryptionKey();
  if (!key) throw new Error('SETTINGS_ENCRYPTION_KEY is not set: there is nothing to encrypt with');
  const empty = (): SealReport => ({ total: 0, plaintext: 0, sealed: 0, unreadable: 0, changed: 0 });
  const report = { apiKeys: empty(), customModels: empty() };

  const settings = await db.select({ id: workspaceSettings.id, workspaceId: workspaceSettings.workspaceId, key: workspaceSettings.key, value: workspaceSettings.value })
    .from(workspaceSettings).where(like(workspaceSettings.key, `${API_KEY_PREFIX}%`));
  for (const row of settings) {
    if (!row.value) continue;
    const r = report.apiKeys;
    r.total += 1;
    const read = fromStored(row.value, row.workspaceId, row.key);
    if ('unreadable' in read) { r.unreadable += 1; continue; }
    if (read.sealed) { r.sealed += 1; continue; }
    r.plaintext += 1;
    if (!opts.apply) continue;
    const changed = await db.update(workspaceSettings).set({ value: seal(row.value, aadFor(row.workspaceId, row.key), key), updatedAt: new Date() })
      .where(and(eq(workspaceSettings.id, row.id), eq(workspaceSettings.value, row.value))).returning({ id: workspaceSettings.id });
    r.changed += changed.length;
  }

  const models = await db.select({ id: customModels.id, workspaceId: customModels.workspaceId, apiKey: customModels.apiKey }).from(customModels);
  for (const row of models) {
    if (!row.apiKey) continue;
    const r = report.customModels;
    r.total += 1;
    const read = fromStored(row.apiKey, row.workspaceId, customModelRow(row.id));
    if ('unreadable' in read) { r.unreadable += 1; continue; }
    if (read.sealed) { r.sealed += 1; continue; }
    r.plaintext += 1;
    if (!opts.apply) continue;
    const changed = await db.update(customModels).set({ apiKey: seal(row.apiKey, aadFor(row.workspaceId, customModelRow(row.id)), key) })
      .where(and(eq(customModels.id, row.id), eq(customModels.apiKey, row.apiKey))).returning({ id: customModels.id });
    r.changed += changed.length;
  }
  return report;
}

/** For the start log: how many stored secrets are in plain text on the whole server. Counts only. */
export async function plaintextSecretCount(): Promise<number> {
  const settings = await db.select({ value: workspaceSettings.value }).from(workspaceSettings).where(like(workspaceSettings.key, `${API_KEY_PREFIX}%`));
  const models = await db.select({ apiKey: customModels.apiKey }).from(customModels);
  return settings.filter((r) => r.value && !isSealed(r.value)).length + models.filter((r) => r.apiKey && !isSealed(r.apiKey)).length;
}

// MARK: - Share link passwords from before the hashes

export interface HashReport {
  /** Links with a password, in all. */
  total: number;
  /** Still in plain text (what `--apply` hashes, or hashed in this run). */
  plaintext: number;
  /** Already a hash. */
  hashed: number;
  /** Rows this run changed (0 in a dry run). */
  changed: number;
}

/**
 * `npm run secrets:encrypt`: every share link's password that is still in plain text
 * (`share_links.password`, from before 17 November 2026) is hashed into
 * `share_links.password_hash` and its plain text emptied, IN PLACE. Without `apply` it only
 * counts. Idempotent. The password keeps working: it is the same password, kept as a hash.
 */
export async function hashPlainSharePasswords(opts: { apply: boolean }): Promise<HashReport> {
  const { shareLinks } = await import('../db/schema.js');
  const { hashSharePassword } = await import('../lib/share-password.js');
  const { isNotNull, or } = await import('drizzle-orm');
  const rows = await db.select({ token: shareLinks.token, password: shareLinks.password, passwordHash: shareLinks.passwordHash })
    .from(shareLinks).where(or(isNotNull(shareLinks.password), isNotNull(shareLinks.passwordHash)));
  const report: HashReport = { total: 0, plaintext: 0, hashed: 0, changed: 0 };
  for (const row of rows) {
    report.total += 1;
    if (row.passwordHash) {
      report.hashed += 1;
      // A hash and a leftover plain value: the hash is what counts; the plain text goes.
      if (row.password && opts.apply) {
        await db.update(shareLinks).set({ password: null }).where(eq(shareLinks.token, row.token));
        report.changed += 1;
      }
      continue;
    }
    if (!row.password) continue;
    report.plaintext += 1;
    if (!opts.apply) continue;
    const changed = await db.update(shareLinks).set({ passwordHash: await hashSharePassword(row.password), password: null })
      .where(and(eq(shareLinks.token, row.token), eq(shareLinks.password, row.password))).returning({ token: shareLinks.token });
    report.changed += changed.length;
  }
  return report;
}
