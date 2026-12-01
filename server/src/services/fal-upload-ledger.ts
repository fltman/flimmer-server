/**
 * Where the server keeps its record of the files it has uploaded to fal, and the workspace's
 * choice of access mode for them (services/fal-storage.ts and lib/fal-lifecycle.ts say what
 * both are for).
 *
 * THE RECORD. One row per uploaded file in `workspace_settings` (the table the workspace's
 * other settings are in; no schema change), from the moment fal has named the file's address
 * until the file is deleted:
 *
 *   key    `fal_upload:<record id>`
 *   value  {"generationId","fileUrl","access","uploadedAt","expiresAt","deleteAttempts","lastError"}
 *
 * It holds NO KEY. Whoever deletes the file later looks the workspace's fal key up again
 * (`providerKey`). The same in server mode (PostgreSQL) and in local mode (the embedded
 * database), so it survives a restart, which is the point: a job that was running when the
 * server stopped leaves its rows, and the sweep at the next start deletes the files. The rows
 * are not sent to any client (the settings route reads its own keys only), and they go when
 * the workspace does.
 *
 * THE ACCESS MODE. One row, key `fal_upload_access`, value `restricted` or `public_expiring`.
 * No row, or anything else, means `restricted`. Changing it is workspace administration
 * (`PATCH /workspaces/:workspaceId/settings`, field `falUploadAccess`); any member can read it.
 */
import { and, eq, like } from 'drizzle-orm';
import { db } from '../db/index.js';
import { workspaceSettings } from '../db/schema.js';
import { falUploadAccess, type FalUploadAccess } from '../lib/fal-lifecycle.js';
import { sweepFalUploads, type FalFetch, type FalSweepResult, type FalUploadLedger, type FalUploadRecord } from './fal-storage.js';
import { providerKey } from './workspace-keys.js';
import { plog } from '../lib/provider-log.js';
import { plainTransport } from '../lib/provider-hosts.js';

export const FAL_UPLOAD_KEY_PREFIX = 'fal_upload:';
export const FAL_UPLOAD_ACCESS_KEY = 'fal_upload_access';

type Stored = Omit<FalUploadRecord, 'id' | 'workspaceId'>;

function toRecord(row: { workspaceId: string; key: string; value: string }): FalUploadRecord | null {
  try {
    const v = JSON.parse(row.value) as Partial<Stored>;
    if (typeof v.fileUrl !== 'string' || typeof v.generationId !== 'string' || typeof v.uploadedAt !== 'string') return null;
    return {
      id: row.key.slice(FAL_UPLOAD_KEY_PREFIX.length),
      workspaceId: row.workspaceId,
      generationId: v.generationId,
      fileUrl: v.fileUrl,
      access: falUploadAccess(v.access),
      uploadedAt: v.uploadedAt,
      expiresAt: typeof v.expiresAt === 'string' ? v.expiresAt : v.uploadedAt,
      deleteAttempts: Number(v.deleteAttempts) || 0,
      lastError: typeof v.lastError === 'string' ? v.lastError : null,
    };
  } catch {
    return null;
  }
}

const stored = ({ id: _id, workspaceId: _workspaceId, ...rest }: FalUploadRecord): string => JSON.stringify(rest satisfies Stored);

/** The server's ledger: rows in `workspace_settings`. */
export const dbFalUploadLedger: FalUploadLedger = {
  async add(record) {
    await db.insert(workspaceSettings).values({ workspaceId: record.workspaceId, key: `${FAL_UPLOAD_KEY_PREFIX}${record.id}`, value: stored(record) });
  },
  async remove(id) {
    await db.delete(workspaceSettings).where(eq(workspaceSettings.key, `${FAL_UPLOAD_KEY_PREFIX}${id}`));
  },
  async noteFailure(id, error) {
    const key = `${FAL_UPLOAD_KEY_PREFIX}${id}`;
    const row = await db.query.workspaceSettings.findFirst({ where: eq(workspaceSettings.key, key) });
    const record = row && toRecord(row);
    if (!row || !record) return;
    await db.update(workspaceSettings)
      .set({ value: stored({ ...record, deleteAttempts: record.deleteAttempts + 1, lastError: error.slice(0, 500) }), updatedAt: new Date() })
      .where(eq(workspaceSettings.id, row.id));
  },
  async list() {
    const rows = await db.select().from(workspaceSettings).where(like(workspaceSettings.key, `${FAL_UPLOAD_KEY_PREFIX}%`));
    return rows.map(toRecord).filter((r): r is FalUploadRecord => r !== null);
  },
};

/** The workspace's access mode for lip-sync uploads; `restricted` unless it says otherwise. */
export async function workspaceFalUploadAccess(workspaceId: string): Promise<FalUploadAccess> {
  const row = await db.query.workspaceSettings.findFirst({
    where: and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.key, FAL_UPLOAD_ACCESS_KEY)),
  });
  return falUploadAccess(row?.value);
}

/** Stores the mode; `restricted` is stored as no row at all. */
export async function setWorkspaceFalUploadAccess(workspaceId: string, access: FalUploadAccess): Promise<void> {
  const where = and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.key, FAL_UPLOAD_ACCESS_KEY));
  await db.delete(workspaceSettings).where(where);
  if (access !== 'restricted') await db.insert(workspaceSettings).values({ workspaceId, key: FAL_UPLOAD_ACCESS_KEY, value: access });
}

/** The lip-sync jobs running in this process right now: their files are not the sweep's to delete. */
const running = new Set<string>();
export function markFalJobRunning(generationId: string): () => void {
  running.add(generationId);
  return () => { running.delete(generationId); };
}

let sweeping: Promise<FalSweepResult> | null = null;

/**
 * Deletes what the ledger still lists, with each workspace's own key. One sweep at a time.
 * `fetchImpl`: the real `fetch` unless a test passes its own.
 */
export function sweepLeftoverFalUploads(fetchImpl: FalFetch = plainTransport): Promise<FalSweepResult> {
  sweeping ??= sweepFalUploads({
    fetch: fetchImpl,
    ledger: dbFalUploadLedger,
    keyFor: (workspaceId) => providerKey(workspaceId, 'fal'),
    isRunning: (generationId) => running.has(generationId),
  }).finally(() => { sweeping = null; });
  return sweeping;
}

const SWEEP_EVERY_MS = 30 * 60 * 1000;
let timer: NodeJS.Timeout | null = null;

/**
 * Called once when the server has started: sweeps now (the files of jobs that were running
 * when the server last stopped), and every half hour from then on. The timer does not keep
 * the process alive.
 */
export function startFalUploadSweeps(): void {
  if (timer) return;
  const sweep = () => { void sweepLeftoverFalUploads().catch((err) => plog.warn('[fal storage] sweep failed:', err)); };
  sweep();
  timer = setInterval(sweep, SWEEP_EVERY_MS);
  timer.unref();
}
