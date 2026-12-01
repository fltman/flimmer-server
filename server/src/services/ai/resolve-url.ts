import { readFileSync } from 'fs';
import sharp from 'sharp';
import { inlineImage, MediaReferenceError } from '../../lib/own-media.js';
import { resolveLocalPath } from '../thumbnails.js';

const MIME_MAP: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
};

const MAX_VISION_DIM = 1024;

/** Read a local file, resize for vision API, and return as base64 data URI */
async function fileToDataUri(filePath: string): Promise<string> {
  const buffer = readFileSync(filePath);
  const ext = filePath.split('.').pop()?.toLowerCase() || 'png';

  // Skip resize for non-image files
  if (ext === 'mp4' || ext === 'gif') {
    const mime = MIME_MAP[ext] || 'application/octet-stream';
    return `data:${mime};base64,${buffer.toString('base64')}`;
  }

  // Resize to max 1024px on longest side, output as JPEG for smaller base64
  const resized = await sharp(buffer)
    .resize(MAX_VISION_DIM, MAX_VISION_DIM, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();

  return `data:image/jpeg;base64,${resized.toString('base64')}`;
}

/**
 * A picture reference in the form a provider is sent: always a `data:` URI, never an address.
 *
 * THE RULE (lib/own-media.ts): a provider is never asked to fetch anything. A reference is
 *  - a `data:` picture (a route that takes inline pictures has already checked it; it is
 *    checked again here): sent as it is;
 *  - one of this server's own uploads (`/uploads/…`, or that path under any host: a stored
 *    media URL may carry an address the server had before): read from disk, sent as bytes.
 * Anything else throws `MediaReferenceError` and nothing is sent. The routes refuse a client's
 * reference before this is reached; this is the second lock, and the one for references that
 * come from the database.
 */
export async function resolveImageUrl(url: string, field = 'image'): Promise<string> {
  if (/^data:/i.test(url)) {
    inlineImage(url, field);
    return url;
  }
  const filePath = resolveLocalPath(url);
  if (!filePath) throw new MediaReferenceError(field, 'outside_uploads');
  try {
    return await fileToDataUri(filePath);
  } catch {
    throw new MediaReferenceError(field, 'not_a_file');
  }
}
