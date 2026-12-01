/**
 * The generation part of the Copilot's production dailies (`get_production_dailies`,
 * routes/copilot.ts): counts, and what the generations cost.
 *
 * A generation whose cost is not known (`generation_log.cost` is null: the model had no
 * stated price) is NOT in any sum and is not counted as $0. The total, and every team
 * member's and model's line, says how many generations it leaves out. Only completed
 * generations are counted as "without a known price": a failed or pending one has no cost yet.
 *
 * Rows logged before 2026-11-16 can hold a stand-in value from the old code (0.04, 0.025 or
 * 0.10 for a model without a price, 0 for lip-sync without one). They cannot be told from
 * real costs and are summed as they are.
 */
import { sumKnownCosts } from './known-price.js';

export interface LoggedGeneration {
  userName: string | null;
  model: string | null;
  status: string | null;
  cost: number | null;
  /** `atMost`: the cost is Flimmer's upper bound (lib/cost-bound.ts); a sum with it says "at most". */
  costBound?: 'atMost';
}

const dollars = (amount: number) => `$${amount.toFixed(2)}`;
const plural = (n: number) => `${n} generation${n === 1 ? '' : 's'}`;
/** Whether a cost can be said about the row at all: it is completed, or it has a cost. */
const costed = (g: LoggedGeneration) => g.status === 'completed' || typeof g.cost === 'number';

/** "$1.20", "$1.20 (+ 2 generations without a known price, not in the sum)", "no known price (2 generations)". */
export function costPhrase(costs: readonly (number | null)[]): string {
  const { total, unpriced } = sumKnownCosts(costs);
  if (unpriced === 0) return dollars(total);
  if (unpriced === costs.length) return `no known price (${plural(unpriced)})`;
  return `${dollars(total)} (+ ${plural(unpriced)} without a known price, not in the sum)`;
}

export function dailiesGenerationLines(gens: readonly LoggedGeneration[]): string[] {
  const completed = gens.filter((g) => g.status === 'completed').length;
  const failed = gens.filter((g) => g.status && g.status !== 'completed' && g.status !== 'pending').length;
  const { total, unpriced } = sumKnownCosts(gens.filter(costed).map((g) => g.cost));
  const bounded = gens.filter((g) => costed(g) && g.costBound === 'atMost' && typeof g.cost === 'number').length;

  const lines: string[] = [];
  lines.push(`GENERATIONS: ${gens.length} total (${completed} completed, ${failed} failed). Total known cost: ${bounded ? 'at most ' : ''}${dollars(total)}.`);
  if (bounded > 0) {
    lines.push(`${plural(bounded)} logged at Flimmer's upper bound (a price per megapixel, which fal does not define): the total is AT MOST that, the real cost may be lower. Say "at most" whenever you say it.`);
  }
  if (unpriced > 0) {
    lines.push(`${plural(unpriced)} without a known price: NOT in the total (their cost is unknown, not $0). Say this number whenever you say the total.`);
  }
  const group = (key: (g: LoggedGeneration) => string) => {
    const groups = new Map<string, { count: number; costs: (number | null)[]; bounded: boolean }>();
    for (const g of gens) {
      const entry = groups.get(key(g)) ?? { count: 0, costs: [], bounded: false };
      entry.count += 1;
      if (costed(g)) entry.costs.push(g.cost);
      if (costed(g) && g.costBound === 'atMost' && typeof g.cost === 'number') entry.bounded = true;
      groups.set(key(g), entry);
    }
    return [...groups.entries()].map(([name, g]) => ({
      name, count: g.count, known: sumKnownCosts(g.costs).total,
      phrase: g.costs.length ? `${g.bounded ? 'at most ' : ''}${costPhrase(g.costs)}` : 'no cost yet',
    }));
  };
  const byUser = group((g) => g.userName || 'Unknown');
  if (byUser.length > 0) {
    lines.push('Cost by team member:');
    for (const u of byUser.sort((a, b) => b.known - a.known)) lines.push(`  - ${u.name}: ${u.count} generation(s), ${u.phrase}`);
  }
  const byModel = group((g) => g.model || 'unknown');
  if (byModel.length > 0) {
    lines.push('By model:');
    for (const m of byModel.sort((a, b) => b.count - a.count).slice(0, 6)) lines.push(`  - ${m.name}: ${m.count} generation(s), ${m.phrase}`);
  }
  return lines;
}
