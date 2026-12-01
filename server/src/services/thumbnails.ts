import sharp from 'sharp';
import { guardedArgs, mediaBinary } from './ffmpeg-exec.js';
import { execFile } from 'child_process';
import { mkdirSync, existsSync, unlinkSync } from 'fs';
import { join, sep } from 'path';
import { randomUUID } from 'crypto';
import { uploadsDir, uploadsFileForPath } from '../lib/paths.js';
import { sdrColorOptions } from '../lib/hdr.js';
import { ffmpegCaps } from '../lib/ffmpeg-caps.js';
import { probeVideoColor } from './video-color.js';

const THUMBS_DIR = uploadsDir('thumbs');
mkdirSync(THUMBS_DIR, { recursive: true });

const THUMB_WIDTH = 400;
const THUMB_QUALITY = 80;

/**
 * Convert a URL like `/uploads/generated/xxx.png` or
 * `http://localhost:3001/uploads/generated/xxx.png` to an absolute filesystem path.
 */
export function resolveLocalPath(url: string): string | null {
  try {
    let pathname = url;
    if (url.startsWith('http://') || url.startsWith('https://')) {
      pathname = new URL(url).pathname;
    }
    // Must start with /uploads/ and stay inside it after normalisation (no `..` escapes).
    if (!pathname.startsWith('/uploads/')) return null;
    return uploadsFileForPath(decodeURIComponent(pathname));
  } catch {
    return null;
  }
}

/**
 * Generate a 400px-wide WebP thumbnail for an image.
 * Returns the URL path (e.g. `/uploads/thumbs/<id>.webp`) or null on failure.
 */
export async function generateImageThumbnail(
  sourcePath: string,
  assetId: string,
): Promise<string | null> {
  try {
    const outFilename = `${assetId}.webp`;
    const outPath = join(THUMBS_DIR, outFilename);

    await sharp(sourcePath)
      .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
      .webp({ quality: THUMB_QUALITY })
      .toFile(outPath);

    return `/uploads/thumbs/${outFilename}`;
  } catch (err) {
    console.error(`[Thumbnails] Failed to generate image thumbnail for ${assetId}:`, err);
    return null;
  }
}

/**
 * Generate a 400px-wide WebP thumbnail for a video by extracting a frame at 0.5s.
 * Returns the URL path or null on failure.
 */
export async function generateVideoThumbnail(
  sourcePath: string,
  assetId: string,
): Promise<string | null> {
  const tempPng = join(THUMBS_DIR, `_tmp_${randomUUID()}.png`);
  try {
    const color = await probeVideoColor(sourcePath);
    let toneMap = true;
    try { toneMap = ffmpegCaps().toneMap; } catch { /* no ffmpeg to ask: the run below says so */ }
    // Extract a single frame at 0.5s (or first frame if video is shorter)
    await new Promise<void>((resolve, reject) => {
      execFile(mediaBinary('ffmpeg', 'Video thumbnails'), guardedArgs('ffmpeg', [
        '-y',
        '-ss', '0.5',
        '-i', sourcePath,
        '-frames:v', '1',
        // SDR whatever the film is: an HLG or PQ video is tone-mapped as the render does it,
        // to full range for the PNG (lib/hdr.ts).
        '-vf', `scale=${THUMB_WIDTH}:-2:${sdrColorOptions('video', color, toneMap, 'pc')}`,
        tempPng,
      ]), { timeout: 15000 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    const outFilename = `${assetId}.webp`;
    const outPath = join(THUMBS_DIR, outFilename);

    await sharp(tempPng)
      .webp({ quality: THUMB_QUALITY })
      .toFile(outPath);

    return `/uploads/thumbs/${outFilename}`;
  } catch (err) {
    console.error(`[Thumbnails] Failed to generate video thumbnail for ${assetId}:`, err);
    return null;
  } finally {
    try { if (existsSync(tempPng)) unlinkSync(tempPng); } catch { /* ignore */ }
  }
}
