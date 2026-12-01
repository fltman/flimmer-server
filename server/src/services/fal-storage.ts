/**
 * The user's own media at fal: uploading it, and taking it away again.
 *
 * Lip sync is the one feature that puts a user's media at an address at fal (the shot's video
 * trimmed to what is seen, and the dialogue sound); everything else sends pictures inline.
 * Until 2026-11-16 those two files were uploaded through two endpoints that are not in fal's
 * documentation, with no expiry and no access rule (fal: "Public by default -- anyone with the
 * URL can download"), their addresses were printed in the log, and they were never deleted.
 *
 * WHAT THIS DOES INSTEAD
 *  1. Upload, the documented way (https://fal.ai/docs/documentation/model-apis/file-access-
 *     controls, "Setting an ACL Per Request", the cURL form): `POST https://rest.fal.ai/storage/
 *     upload/initiate?storage_type=fal-cdn-v3` with the key, the lifecycle header and
 *     `{file_name, content_type}`; the answer has `upload_url` and `file_url`; the bytes are
 *     `PUT` to `upload_url`. The header carries the expiry and the access mode
 *     (lib/fal-lifecycle.ts). The two old endpoints (`rest.alpha.fal.ai/storage/upload/
 *     initiate`, `fal.run/fal-ai/any/upload`) are gone, and so is the check that fetched the
 *     file without a credential: it only worked because the file was public.
 *  2. NEVER PUBLIC BY ACCIDENT. A refused upload is an error (`FalUploadRefusedError`), in
 *     either mode; nothing is tried again another way. In `restricted` mode the file's address
 *     must be on the host fal's access rules apply to ("ACLs apply only to fal CDN v3 objects
 *     (URLs starting with https://v3b.fal.media/...)"); otherwise nothing is uploaded.
 *  3. A RECORD of every upload, written before the bytes are sent (`FalUploadLedger`): the
 *     file's address, the workspace, the job, when, and what went wrong with deleting it. NO
 *     KEY: a later deletion looks the workspace's key up again. The server keeps the record in
 *     the database (services/fal-upload-ledger.ts says where).
 *  4. DELETE when the job is over, however it ended, the documented way
 *     (https://fal.ai/docs/documentation/model-apis/fal-cdn, "Deleting Files"):
 *     `POST https://rest.fal.ai/storage/files/delete` with `{file_url}`. fal: the key "must
 *     have the `assets:write` permission". A deletion that fails is kept in the record with
 *     the reason, told to the job (`FalCleanup`), and tried again by `sweepFalUploads`: when
 *     the server starts (which is also how the files of a job that was running when the server
 *     stopped are deleted), after every lip-sync job, and every half hour while the server
 *     runs. After seven days a record is given up and dropped with a line in the log; by then
 *     the one-hour expiry that was asked for has long passed.
 *
 * Nothing here prints or throws a file's address: a host at most (lib/provider-log.ts).
 * Every request goes through the `fetch` that the caller passes, so a test can stand in for fal.
 */
import { randomUUID } from 'node:crypto';
import { falUploadHeaders, FAL_UPLOAD_EXPIRY_SECONDS, type FalUploadAccess } from '../lib/fal-lifecycle.js';
import { plog, redact, hostOf } from '../lib/provider-log.js';
import { providerFetch, ProviderHostRefusedError } from '../lib/provider-hosts.js';

export const FAL_UPLOAD_INITIATE_URL = 'https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3';
export const FAL_FILE_DELETE_URL = 'https://rest.fal.ai/storage/files/delete';
/** The host fal's access rules apply to. */
export const FAL_CDN_HOST = 'v3b.fal.media';
/** A record whose file could not be deleted for this long is dropped. */
export const FAL_UPLOAD_GIVE_UP_MS = 7 * 24 * 60 * 60 * 1000;

export type FalFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** One file of a user's at fal. No key, and nothing about what the file is beyond its kind. */
export interface FalUploadRecord {
  id: string;
  workspaceId: string;
  /** The lip-sync job (a `generation_log` id) the file was uploaded for. */
  generationId: string;
  fileUrl: string;
  access: FalUploadAccess;
  /** ISO times. `expiresAt` is what was asked for; fal is not asked whether it was honoured. */
  uploadedAt: string;
  expiresAt: string;
  /** How many times deleting it has failed, and why the last time. */
  deleteAttempts: number;
  lastError: string | null;
}

/** Where the records are kept. The server's is in the database; a test's is in memory. */
export interface FalUploadLedger {
  add(record: FalUploadRecord): Promise<void>;
  remove(id: string): Promise<void>;
  noteFailure(id: string, error: string): Promise<void>;
  list(): Promise<FalUploadRecord[]>;
}

export class MemoryFalUploadLedger implements FalUploadLedger {
  readonly records = new Map<string, FalUploadRecord>();
  async add(record: FalUploadRecord) { this.records.set(record.id, { ...record }); }
  async remove(id: string) { this.records.delete(id); }
  async noteFailure(id: string, error: string) {
    const record = this.records.get(id);
    if (record) this.records.set(id, { ...record, deleteAttempts: record.deleteAttempts + 1, lastError: error });
  }
  async list() { return [...this.records.values()].map((r) => ({ ...r })); }
}

/**
 * fal did not take the upload (or answered with something that cannot be used). Nothing was
 * uploaded another way, and in particular not publicly. `code`: `fal_upload_refused`.
 */
export class FalUploadRefusedError extends Error {
  readonly code = 'fal_upload_refused';
  constructor(readonly access: FalUploadAccess, detail: string) {
    super(access === 'restricted'
      ? `fal did not accept the private upload (${detail}). Nothing was uploaded publicly instead.`
      : `fal did not accept the upload (${detail}).`);
    this.name = 'FalUploadRefusedError';
  }
}

export interface FalUploadInput {
  bytes: Uint8Array;
  /** The name fal is given for the file. Say what kind it is, nothing about the project. */
  fileName: string;
  contentType: string;
  key: string;
  access: FalUploadAccess;
  workspaceId: string;
  generationId: string;
}

export interface FalStorageDeps {
  fetch: FalFetch;
  ledger: FalUploadLedger;
  now?: () => Date;
}

function httpsUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Uploads one file with the expiry and the access mode, and returns its record. The record is
 * in the ledger from the moment fal has named the file's address, before a byte is sent, and
 * stays there until the file is deleted, also when this throws.
 */
export async function uploadToFal(input: FalUploadInput, deps: FalStorageDeps): Promise<FalUploadRecord> {
  const { access } = input;
  let initiated: Response;
  try {
    initiated = await providerFetch('fal', input.key, FAL_UPLOAD_INITIATE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...falUploadHeaders(access),
      },
      body: JSON.stringify({ file_name: input.fileName, content_type: input.contentType }),
    }, deps.fetch);
  } catch (err) {
    if (err instanceof ProviderHostRefusedError) throw err;   // the key was held back: said as what it is
    throw new FalUploadRefusedError(access, `the request did not get through: ${redact((err as Error).message).slice(0, 200)}`);
  }
  if (!initiated.ok) {
    const body = await initiated.text().catch(() => '');
    throw new FalUploadRefusedError(access, `${initiated.status}${body ? `: ${redact(body).slice(0, 300)}` : ''}`);
  }
  const answer = await initiated.json().catch(() => null) as { upload_url?: unknown; file_url?: unknown } | null;
  const uploadUrl = httpsUrl(answer?.upload_url);
  const fileUrl = httpsUrl(answer?.file_url);
  if (!uploadUrl || !fileUrl) throw new FalUploadRefusedError(access, 'the answer had no upload address or no file address');
  // fal's access rules apply to this host only. A private file anywhere else would not be private.
  if (access === 'restricted' && fileUrl.host !== FAL_CDN_HOST) {
    throw new FalUploadRefusedError(access, `fal placed the file on ${fileUrl.host}, where its access rules do not apply`);
  }

  const now = (deps.now ?? (() => new Date()))();
  const record: FalUploadRecord = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    generationId: input.generationId,
    fileUrl: fileUrl.href,
    access,
    uploadedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + FAL_UPLOAD_EXPIRY_SECONDS * 1000).toISOString(),
    deleteAttempts: 0,
    lastError: null,
  };
  await deps.ledger.add(record);

  let put: Response;
  try {
    // The upload address is fal's answer. It is signed for this one file and takes NO key,
    // so the key cannot follow it wherever it points (lib/provider-hosts.ts).
    put = await deps.fetch(uploadUrl.href, {
      method: 'PUT',
      headers: { 'Content-Type': input.contentType, 'Content-Length': String(input.bytes.length) },
      body: new Uint8Array(input.bytes),
    });
  } catch (err) {
    throw new FalUploadRefusedError(access, `the bytes did not get through: ${redact((err as Error).message).slice(0, 200)}`);
  }
  if (!put.ok) {
    const body = await put.text().catch(() => '');
    throw new FalUploadRefusedError(access, `the bytes were refused, ${put.status}${body ? `: ${redact(body).slice(0, 300)}` : ''}`);
  }
  plog.log(`[fal storage] uploaded ${input.fileName} (${input.bytes.length} bytes, ${access}, host ${fileUrl.host})`);
  return record;
}

/**
 * Deletes one uploaded file. True when fal says it is gone (or that there is no such file);
 * otherwise the reason is noted in the record, which stays for the next sweep. Never throws.
 */
export async function deleteFalUpload(record: FalUploadRecord, key: string, deps: FalStorageDeps): Promise<{ deleted: boolean; error?: string }> {
  let error: string;
  try {
    const res = await providerFetch('fal', key, FAL_FILE_DELETE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_url: record.fileUrl }),
    }, deps.fetch);
    if (res.ok || res.status === 404) {
      await deps.ledger.remove(record.id);
      return { deleted: true };
    }
    const body = await res.text().catch(() => '');
    error = `fal answered ${res.status}${body ? `: ${redact(body).slice(0, 200)}` : ''}`
      + (res.status === 401 || res.status === 403 ? ' (the key needs the permission assets:write to delete files)' : '');
  } catch (err) {
    error = `the request did not get through: ${redact((err as Error).message).slice(0, 200)}`;
  }
  try { await deps.ledger.noteFailure(record.id, error); } catch { /* the record stays as it was */ }
  return { deleted: false, error };
}

/** What became of a job's uploads: told to the job's result. No addresses. */
export interface FalCleanup {
  uploaded: number;
  deleted: number;
  /** Files that are still at fal, each with why. They are tried again later. */
  pending: { host: string; error: string }[];
}

/** Deletes every upload of one job and says how it went. Never throws. */
export async function deleteFalUploads(records: FalUploadRecord[], key: string, deps: FalStorageDeps): Promise<FalCleanup> {
  const cleanup: FalCleanup = { uploaded: records.length, deleted: 0, pending: [] };
  for (const record of records) {
    const result = await deleteFalUpload(record, key, deps);
    if (result.deleted) cleanup.deleted += 1;
    else cleanup.pending.push({ host: hostOf(record.fileUrl), error: result.error ?? 'unknown' });
  }
  if (cleanup.pending.length) {
    plog.warn(`[fal storage] ${cleanup.pending.length} of ${cleanup.uploaded} uploaded file(s) could not be deleted and will be tried again: ${cleanup.pending[0].error}`);
  }
  return cleanup;
}

export interface FalSweepResult { deleted: number; failed: number; noKey: number; givenUp: number; skipped: number }

/**
 * Deletes the files that are still in the ledger: left by a job that was running when the
 * server stopped, or whose deletion failed. `keyFor` looks a workspace's key up again (the
 * ledger has none); `isRunning` says which jobs are in flight in this process right now, whose
 * files are left alone. Never throws.
 */
export async function sweepFalUploads(deps: FalStorageDeps & {
  keyFor(workspaceId: string): Promise<string>;
  isRunning?(generationId: string): boolean;
}): Promise<FalSweepResult> {
  const result: FalSweepResult = { deleted: 0, failed: 0, noKey: 0, givenUp: 0, skipped: 0 };
  let records: FalUploadRecord[];
  try { records = await deps.ledger.list(); } catch (err) {
    plog.warn('[fal storage] the record of uploads could not be read:', err);
    return result;
  }
  const now = (deps.now ?? (() => new Date()))().getTime();
  for (const record of records) {
    if (deps.isRunning?.(record.generationId)) { result.skipped += 1; continue; }
    const key = await deps.keyFor(record.workspaceId).catch(() => '');
    const outcome = key
      ? await deleteFalUpload(record, key, deps)
      : { deleted: false, error: 'the workspace has no fal key any more' };
    if (outcome.deleted) { result.deleted += 1; continue; }
    if (!key) {
      result.noKey += 1;
      try { await deps.ledger.noteFailure(record.id, outcome.error!); } catch { /* stays as it was */ }
    } else {
      result.failed += 1;
    }
    const age = now - Date.parse(record.uploadedAt);
    if (!(age < FAL_UPLOAD_GIVE_UP_MS)) {
      try { await deps.ledger.remove(record.id); } catch { continue; }
      result.givenUp += 1;
      plog.warn(`[fal storage] gave up deleting a file uploaded ${record.uploadedAt} (host ${hostOf(record.fileUrl)}, asked to expire ${record.expiresAt}): ${outcome.error}`);
    }
  }
  if (result.deleted || result.failed || result.noKey) {
    plog.log(`[fal storage] sweep: deleted ${result.deleted}, still there ${result.failed + result.noKey - result.givenUp}, given up ${result.givenUp}`);
  }
  return result;
}
