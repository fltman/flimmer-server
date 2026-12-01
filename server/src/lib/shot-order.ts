/**
 * The order of a scene's shots. ONE rule, used by everything that puts shots in order: the
 * render and every export (`planPicture`), track planning (`storyTimelines`), shot moves, the
 * shot list the server hands out (`GET /scenes/:id`), the animatic and the radio play. The
 * native app sorts with the same rule (`Shot.timelineOrder` in SparkKit).
 *
 *   1. `sortOrder`
 *   2. the name, composed (NFC), by Unicode code point: "Shot 10" comes before "Shot 2",
 *      "B" before "a", "Z" before "Å"
 *   3. the id
 *
 * Shots normally have distinct sortOrders (a move renumbers its scene 0…n−1), so 2 and 3
 * only decide for shots that were created with the same number. The name is what the apps'
 * timelines have always used for that, so it is what people see; the render used creation
 * order and could show two such shots the other way round. No locale is involved: a
 * collation would sort differently on the server and in the app.
 */

export interface OrderedShot {
  id: string;
  name?: string | null;
  sortOrder: number | null;
}

/** Code point order (JavaScript's `<` compares UTF-16 units, which differs above U+FFFF). */
function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

export function compareShots(a: OrderedShot, b: OrderedShot): number {
  return ((a.sortOrder ?? 0) - (b.sortOrder ?? 0))
    || compareCodePoints((a.name ?? '').normalize('NFC'), (b.name ?? '').normalize('NFC'))
    || compareCodePoints(a.id, b.id);
}

/** A copy of `shots` in order. */
export function sortShots<T extends OrderedShot>(shots: readonly T[]): T[] {
  return [...shots].sort(compareShots);
}
