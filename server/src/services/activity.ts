import { db } from '../db/index.js';
import { activityLog } from '../db/schema.js';

/**
 * Log an activity event. Fire-and-forget — never throws.
 */
export function logActivity(
  workspaceId: string,
  userId: string,
  action: string,
  targetType?: string,
  targetId?: string,
  metadata?: Record<string, unknown>,
): void {
  db.insert(activityLog)
    .values({
      workspaceId,
      userId,
      action,
      targetType: targetType || null,
      targetId: targetId || null,
      metadata: metadata || null,
    })
    .catch((err) => {
      console.error('[Activity] Failed to log:', err.message);
    });
}
