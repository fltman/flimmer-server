/**
 * The asset trash. `DELETE /api/assets/:id` puts an asset in the trash (`assets.deleted_at`):
 * it disappears from every list, search, lookup and version history (every assets query is
 * scoped, see db/active.ts) and can be restored with `POST /api/assets/:id/restore`. It is
 * refused while anything uses the asset (services/asset-usage.ts); there is no force option.
 * Nothing is ever removed for good automatically: `npm run purge:assets` does that, on
 * request (services/asset-purge.ts).
 *
 * Both broadcast `assets:changed` to the workspace, so open asset browsers update.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { assets } from '../db/schema.js';
import { activeAsset } from '../db/active.js';
import { assetUsage, type Usage } from './asset-usage.js';
import { broadcastToWorkspace } from './ws-broadcast.js';

type AssetRow = typeof assets.$inferSelect;

export type TrashResult = { asset: AssetRow } | { inUse: Usage[] } | null;

/** `assets:changed` to the asset's workspace (`change`: trashed | restored). */
export function broadcastAssetsChanged(workspaceId: string, assetIds: string[], change: 'trashed' | 'restored') {
  broadcastToWorkspace(workspaceId, {
    type: 'assets:changed',
    payload: { workspaceId, assetIds, change },
    timestamp: new Date().toISOString(),
  });
}

/**
 * Puts an asset that is not in the trash into it. `{inUse}` (nothing changed) while anything
 * uses it; null when there is no such asset outside the trash. The asset row is locked while
 * its uses are checked, so the check and the delete are one step.
 */
export async function trashAsset(assetId: string): Promise<TrashResult> {
  const result = await db.transaction(async (tx): Promise<TrashResult> => {
    const [asset] = await tx.select().from(assets).where(and(eq(assets.id, assetId), activeAsset)).for('update');
    if (!asset) return null;
    const usedBy = await assetUsage(asset, tx);
    if (usedBy.length > 0) return { inUse: usedBy };
    const [trashed] = await tx.update(assets).set({ deletedAt: new Date() }).where(eq(assets.id, assetId)).returning();
    return { asset: trashed };
  });
  if (result && 'asset' in result) broadcastAssetsChanged(result.asset.workspaceId, [assetId], 'trashed');
  return result;
}

/** Takes an asset out of the trash; null when it is not in the trash (or does not exist). */
export async function restoreAsset(assetId: string): Promise<AssetRow | null> {
  const [restored] = await db.update(assets)
    .set({ deletedAt: null, updatedAt: new Date() })
    .where(and(eq(assets.id, assetId), isNotNull(assets.deletedAt)))
    .returning();
  if (restored) broadcastAssetsChanged(restored.workspaceId, [assetId], 'restored');
  return restored ?? null;
}
