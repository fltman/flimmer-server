/**
 * A price is what somebody states for the model, or it is UNKNOWN (null). There is no
 * stand-in: an estimate, a logged cost and a report never carry a number that nobody stated.
 * Every model's price comes from the register (lib/model-registry.ts): the provider's own price
 * list, the operator's own entry, or unknown.
 */

/** `count` units at the model's listed unit price; null when the model lists none. */
export function listedPrice(unitPrice: number | null | undefined, count = 1): number | null {
  if (typeof unitPrice !== 'number' || !Number.isFinite(unitPrice) || unitPrice < 0) return null;
  return unitPrice * count;
}

/** The sum of the known costs, and how many had none: what a report says beside its total. */
export function sumKnownCosts(costs: readonly (number | null | undefined)[]): { total: number; unpriced: number } {
  let total = 0, unpriced = 0;
  for (const cost of costs) {
    if (typeof cost === 'number' && Number.isFinite(cost)) total += cost; else unpriced += 1;
  }
  return { total, unpriced };
}
