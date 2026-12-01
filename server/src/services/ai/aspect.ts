/** A request's width and height as the aspect ratio a provider takes (the nearest of its list). */

/** The aspect ratios OpenRouter's image guide names; a request gets the nearest one. */
export const ASPECT_RATIOS: readonly [string, number][] = [
  ['1:1', 1], ['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3], ['3:4', 3 / 4],
  ['3:2', 3 / 2], ['2:3', 2 / 3], ['5:4', 5 / 4], ['4:5', 4 / 5], ['21:9', 21 / 9],
];

/** The documented aspect ratio nearest to `width`×`height`. */
export function nearestAspectRatio(width: number, height: number, ratios: readonly [string, number][] = ASPECT_RATIOS): string {
  if (!(width > 0) || !(height > 0)) return ratios[0][0];
  const wanted = Math.log(width / height);
  return [...ratios].sort((a, b) => Math.abs(Math.log(a[1]) - wanted) - Math.abs(Math.log(b[1]) - wanted))[0][0];
}

