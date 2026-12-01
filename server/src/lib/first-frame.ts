/**
 * The name of the first-frame picture of an animated still (services/still-frame.ts writes
 * it): `uploads/thumbs/<the source file's name without its extension>.first-frame.png`.
 *
 * No row in the database names this file: it belongs to its SOURCE FILE, by name. So the two
 * places that reason about which files belong to what must know the name: the purge of the
 * asset trash (services/asset-purge.ts: it goes when its source file goes) and the local
 * helper's media check (local/media-check.ts: one whose source no row refers to any more is
 * reported). Nothing here touches the disk, so both can import it cheaply.
 */
import { basename } from 'node:path';

/** The folder under uploads the first frames are in. */
export const FIRST_FRAME_DIR = 'thumbs';
const SUFFIX = '.first-frame.png';

/** `x.gif` (or a path to it) → `x.first-frame.png`. */
export function firstFrameName(source: string): string {
  return `${basename(source).replace(/\.[^.]*$/, '')}${SUFFIX}`;
}

/** `x.first-frame.png` → `x` (the source file's name without its extension); null for any other name. */
export function firstFrameSource(name: string): string | null {
  return name.endsWith(SUFFIX) && name.length > SUFFIX.length ? name.slice(0, -SUFFIX.length) : null;
}
