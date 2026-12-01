import { writeFile } from 'fs/promises';
import { join } from 'path';
import sharp from 'sharp';
import { pinnedFetch } from './pinned-fetch.js';

export interface SavedImage {
  /** Stored file name inside `dir`, e.g. `comfyui-<id>.png`. */
  fileName: string;
  filePath: string;
  mimeType: string;
  width: number | null;
  height: number | null;
}

/**
 * Writes an image buffer to `dir` as `<prefix>-<id>.<ext>`. The format comes from the image
 * data itself (PNG, JPEG or WebP), never from a caller-supplied file name. Returns null for
 * anything else.
 */
export async function saveImageBuffer(buffer: Buffer, dir: string, prefix: string, id: string): Promise<SavedImage | null> {
  let meta: sharp.Metadata;
  try {
    meta = await sharp(buffer).metadata();
  } catch {
    return null;
  }
  const ext = ({ png: 'png', jpeg: 'jpg', webp: 'webp' } as Record<string, string>)[meta.format ?? ''];
  if (!ext) return null;
  const fileName = `${prefix}-${id}.${ext}`;
  const filePath = join(dir, fileName);
  await writeFile(filePath, buffer);
  return {
    fileName,
    filePath,
    mimeType: ext === 'jpg' ? 'image/jpeg' : `image/${ext}`,
    width: meta.width ?? null,
    height: meta.height ?? null,
  };
}

/** Largest result image we download from a provider. */
export const MAX_RESULT_IMAGE_BYTES = 200 * 1024 * 1024;

type ResultFetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;
const fetchResult: ResultFetch = (url, init) => pinnedFetch(url, { ...init, allowPrivate: false, redirects: 3, subject: 'result' });

/**
 * Downloads a provider result image (e.g. an expiring fal.media URL) and stores it in `dir`.
 * Returns null when the download fails, is too large or is not a PNG/JPEG/WebP image, so the
 * caller can fail the job. The address is the provider's word: it is fetched like every result
 * (services/file-download.ts), public addresses only, pinned, at most three checked redirects.
 */
export async function downloadImageTo(
  remoteUrl: string, dir: string, prefix: string, id: string,
  fetchImpl: ResultFetch = fetchResult, maxBytes = MAX_RESULT_IMAGE_BYTES,
): Promise<(SavedImage & { fileSize: number }) | null> {
  try {
    if (!/^https?:\/\//i.test(remoteUrl)) return null;
    const res = await fetchImpl(remoteUrl, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) return null;
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > maxBytes) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0 || buffer.length > maxBytes) return null;
    const saved = await saveImageBuffer(buffer, dir, prefix, id);
    return saved ? { ...saved, fileSize: buffer.length } : null;
  } catch {
    return null;
  }
}
