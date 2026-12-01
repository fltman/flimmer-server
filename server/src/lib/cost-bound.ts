/**
 * A logged cost that is Flimmer's upper bound, not what was charged: an
 * image priced per megapixel whose cost fal did not state (`x-fal-billing-cost`) and whose list
 * price was not read is logged at the register's bound (lib/model-registry.ts, `bound:
 * "atMost"`), and the row says so in its metadata, `costBound: "atMost"` (no migration: the
 * `metadata` column is there). Every statistic that shows such a row's cost, or a sum with one
 * in it, says `costBound: "atMost"` beside the amount, and how many rows it holds
 * (`atMostGenerations`); the app shows "högst" / "at most" there.
 */
import { sql } from 'drizzle-orm';
import { generationLog } from '../db/schema.js';
import type { PriceBound } from './model-registry.js';

/** The metadata a row gets when its cost is the upper bound. */
export const COST_BOUND_METADATA = { costBound: 'atMost' as const };

/**
 * In an update of a row's cost: `costBound: "atMost"` merged into its metadata when the cost is
 * the upper bound (whatever else the metadata holds stays), nothing otherwise.
 */
export function costBoundSet(costBound: PriceBound | undefined, cost: number | null | undefined): { metadata?: ReturnType<typeof sql> } {
  if (costBound !== 'atMost' || typeof cost !== 'number') return {};
  return { metadata: sql`coalesce(${generationLog.metadata}, '{}'::jsonb) || ${JSON.stringify(COST_BOUND_METADATA)}::jsonb` };
}

/** In a select: how many of the rows have a cost that is the upper bound. */
export function atMostRows() {
  return sql<number>`(count(*) filter (where ${generationLog.cost} is not null and ${generationLog.metadata}->>'costBound' = 'atMost'))::int`;
}

/** Beside a sum: `{costBound: "atMost", atMostGenerations}` when any of its rows has the upper bound, else nothing. */
export function costBoundOf(atMost: number | string | null | undefined): { costBound?: PriceBound; atMostGenerations?: number } {
  const n = Number(atMost ?? 0);
  return n > 0 ? { costBound: 'atMost', atMostGenerations: n } : {};
}

/** Beside one row's cost: `{costBound: "atMost"}` when its metadata says so. */
export function rowCostBound(metadata: unknown, cost: number | null | undefined): { costBound?: PriceBound } {
  return typeof cost === 'number' && (metadata as { costBound?: unknown } | null)?.costBound === 'atMost' ? { costBound: 'atMost' } : {};
}
