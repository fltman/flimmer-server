import { db } from '../db/index.js';
import { eq, and, desc, like } from 'drizzle-orm';
import { workspaceSettings, projectSnapshots, projects } from '../db/schema.js';
import { collectProjectSnapshot } from './snapshot-service.js';

const SETTING_PREFIX = 'auto_snapshot_interval:';
const MAX_AUTO_SNAPSHOTS = 24;

// Active timers: projectId → intervalId
const activeTimers = new Map<string, ReturnType<typeof setInterval>>();

async function createAutoSnapshot(projectId: string): Promise<void> {
  try {
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      columns: { id: true, createdById: true, deletedAt: true },
    });
    // Gone, or in the trash: no more automatic snapshots of it.
    if (!project || project.deletedAt) {
      stopAutoSnapshot(projectId);
      return;
    }

    console.log(`[Snapshot] Auto-snapshot for project ${projectId}`);
    const { data, dataSize, tableRowCounts } = await collectProjectSnapshot(projectId);

    await db.insert(projectSnapshots).values({
      projectId,
      name: `Auto-snapshot ${new Date().toLocaleString('sv-SE')}`,
      data,
      dataSize,
      tableRowCounts,
      isAutomatic: true,
      createdById: project.createdById,
    });

    // Prune: keep only the latest MAX_AUTO_SNAPSHOTS automatic snapshots
    const autoSnapshots = await db.select({ id: projectSnapshots.id })
      .from(projectSnapshots)
      .where(and(
        eq(projectSnapshots.projectId, projectId),
        eq(projectSnapshots.isAutomatic, true),
      ))
      .orderBy(desc(projectSnapshots.createdAt));

    if (autoSnapshots.length > MAX_AUTO_SNAPSHOTS) {
      const toDelete = autoSnapshots.slice(MAX_AUTO_SNAPSHOTS).map(s => s.id);
      for (const id of toDelete) {
        await db.delete(projectSnapshots).where(eq(projectSnapshots.id, id));
      }
      console.log(`[Snapshot] Pruned ${toDelete.length} old auto-snapshots for project ${projectId}`);
    }
  } catch (err) {
    console.error(`[Snapshot] Auto-snapshot failed for project ${projectId}:`, err);
  }
}

export function startAutoSnapshot(projectId: string, intervalMinutes: number): void {
  stopAutoSnapshot(projectId);
  if (intervalMinutes <= 0) return;

  const ms = intervalMinutes * 60 * 1000;
  const timer = setInterval(() => createAutoSnapshot(projectId), ms);
  activeTimers.set(projectId, timer);
  console.log(`[Snapshot] Auto-snapshot started for project ${projectId} every ${intervalMinutes}m`);
}

export function stopAutoSnapshot(projectId: string): void {
  const timer = activeTimers.get(projectId);
  if (timer) {
    clearInterval(timer);
    activeTimers.delete(projectId);
  }
}

export function getAutoSnapshotStatus(projectId: string): boolean {
  return activeTimers.has(projectId);
}

export async function getAutoSnapshotInterval(projectId: string): Promise<number> {
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, projectId),
    columns: { workspaceId: true },
  });
  if (!project) return 0;

  const setting = await db.query.workspaceSettings.findFirst({
    where: and(
      eq(workspaceSettings.workspaceId, project.workspaceId),
      eq(workspaceSettings.key, `${SETTING_PREFIX}${projectId}`),
    ),
  });
  return setting ? parseInt(setting.value, 10) || 0 : 0;
}

export async function setAutoSnapshotInterval(projectId: string, workspaceId: string, intervalMinutes: number): Promise<void> {
  const key = `${SETTING_PREFIX}${projectId}`;
  const existing = await db.query.workspaceSettings.findFirst({
    where: and(
      eq(workspaceSettings.workspaceId, workspaceId),
      eq(workspaceSettings.key, key),
    ),
  });

  if (existing) {
    await db.update(workspaceSettings)
      .set({ value: String(intervalMinutes), updatedAt: new Date() })
      .where(eq(workspaceSettings.id, existing.id));
  } else {
    await db.insert(workspaceSettings).values({
      workspaceId,
      key,
      value: String(intervalMinutes),
    });
  }

  if (intervalMinutes > 0) {
    startAutoSnapshot(projectId, intervalMinutes);
  } else {
    stopAutoSnapshot(projectId);
  }
}

// Initialize all auto-snapshot timers from DB on server start
export async function initAutoSnapshots(): Promise<void> {
  try {
    // Only the auto-snapshot settings: never the rows that hold a workspace's keys.
    const snapshotConfigs = await db.select({ key: workspaceSettings.key, value: workspaceSettings.value })
      .from(workspaceSettings)
      .where(like(workspaceSettings.key, `${SETTING_PREFIX}%`));

    let count = 0;
    for (const cfg of snapshotConfigs) {
      if (!cfg.key.startsWith(SETTING_PREFIX)) continue;
      const projectId = cfg.key.slice(SETTING_PREFIX.length);
      const minutes = parseInt(cfg.value, 10);
      if (minutes > 0 && projectId) {
        startAutoSnapshot(projectId, minutes);
        count++;
      }
    }
    if (count > 0) {
      console.log(`[Snapshot] Initialized ${count} auto-snapshot timer(s)`);
    }
  } catch (err) {
    console.error('[Snapshot] Failed to initialize auto-snapshots:', err);
  }
}
