/**
 * An animated picture (a GIF, an animated PNG) as a shot's STILL: the film shows its first
 * frame.
 *
 * A render gave a still to ffmpeg with `-loop 1 -framerate …`, which are options of the
 * picture-file demuxer; the GIF and APNG demuxers do not have them, so a render with such a
 * still failed (and an animated PNG is not on the input list at all). Instead of teaching the
 * render two more kinds of input, the first frame is written ONCE as an ordinary PNG next to
 * the thumbnails, with sharp (no ffmpeg, so it is the same picture whichever ffmpeg renders),
 * and that file is the still everywhere a film is made from the timeline: the render, the
 * FCPXML and the EDL (which describe a still), and the package, whose `media/` folder then
 * holds a PNG that every editor opens as a still and that is the picture the render shows.
 * The original animation is not in the package: it is not in the film.
 *
 * The app tells the user (the asset's `metadata.animated`, set at upload; `image/gif` for
 * pictures uploaded before that).
 */
import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import sharp from 'sharp';
import { uploadsDir } from '../lib/paths.js';
import { FIRST_FRAME_DIR, firstFrameName } from '../lib/first-frame.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The first `length` bytes of a file (fewer when it is shorter); empty when it cannot be read. */
function head(filePath: string, length: number): Buffer {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readSync(fd, buffer, 0, length, 0));
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
  }
}

/** A PNG with an animation control chunk (`acTL`) before its picture data: an animated PNG. */
function isApng(bytes: Buffer): boolean {
  if (bytes.length < 16 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) return false;
  for (let at = 8; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    at += 12 + length;
  }
  return false;
}

/** A GIF with more than one picture in it. Counted from the file's blocks, not decoded. */
function isAnimatedGif(filePath: string, bytes: Buffer): boolean {
  if (bytes.length < 13 || !/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return false;
  // The whole block structure is walked only up to the second picture; a GIF's blocks are
  // small, but the file can be large, so it is read in full only when it is a GIF.
  let all: Buffer;
  try { all = statSync(filePath).size <= bytes.length ? bytes : head(filePath, Math.min(statSync(filePath).size, 64 * 1024 * 1024)); } catch { return false; }
  let at = 13 + ((all[10] & 0x80) ? 3 * (1 << ((all[10] & 0x07) + 1)) : 0);
  let pictures = 0;
  const skipSubBlocks = () => { while (at < all.length && all[at] !== 0) at += all[at] + 1; at += 1; };
  while (at < all.length) {
    const block = all[at];
    if (block === 0x2c) {                       // an image
      if (++pictures > 1) return true;
      if (at + 10 > all.length) return false;
      const packed = all[at + 9];
      at += 10 + ((packed & 0x80) ? 3 * (1 << ((packed & 0x07) + 1)) : 0) + 1;   // descriptor, local colours, code size
      skipSubBlocks();
    } else if (block === 0x21) { at += 2; skipSubBlocks(); }   // an extension
    else return false;                           // the trailer, or not a GIF's block
  }
  return false;
}

/** Is the file at `filePath` a GIF or PNG with more than one frame? By content, never by name. */
export function isAnimatedPicture(filePath: string): boolean {
  const bytes = head(filePath, 256 * 1024);
  return isApng(bytes) || isAnimatedGif(filePath, bytes);
}

/**
 * The still a film uses for the picture at `sourcePath`: the file itself, or, for an animated
 * GIF or PNG, its first frame as a PNG (made once, `uploads/thumbs/<name>.first-frame.png`,
 * and made again when the source is newer, or when the file has gone missing). When the first
 * frame cannot be made the source is returned as it is, and the render says what it cannot open.
 *
 * No row names this file; it is its source file's, by name (lib/first-frame.ts). It is deleted
 * when the purge of the asset trash deletes the source file (services/asset-purge.ts), and the
 * local helper's media check reports one whose source is gone (local/media-check.ts).
 */
export async function stillForFilm(sourcePath: string): Promise<{ path: string; animated: boolean }> {
  if (!isAnimatedPicture(sourcePath)) return { path: sourcePath, animated: false };
  const dir = uploadsDir(FIRST_FRAME_DIR);
  const target = join(dir, firstFrameName(sourcePath));
  try {
    if (existsSync(target) && statSync(target).mtimeMs >= statSync(sourcePath).mtimeMs && statSync(target).size > 0) return { path: target, animated: true };
    mkdirSync(dir, { recursive: true });
    // Written under another name and moved into place: two renders at once never read half a file.
    const partial = join(dir, `_tmp_${randomUUID()}.png`);
    await sharp(sourcePath, { pages: 1, page: 0, animated: false }).png().toFile(partial);
    renameSync(partial, target);
    return { path: target, animated: true };
  } catch (err) {
    console.error('[still-frame] the first frame of an animated picture could not be written:', (err as Error).message);
    return { path: sourcePath, animated: true };
  }
}
