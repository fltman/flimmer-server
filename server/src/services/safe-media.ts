import { readFile, stat } from 'fs/promises';
import { extname } from 'path';
import type { StoredMediaGate } from '../lib/own-media.js';

const MAX_BYTES = 25 * 1024 * 1024;
const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
};

export { isPrivateAddress } from '../lib/outbound-address.js';

/**
 * The bytes of a picture named by a stored media URL (a shot's thumbnail, an asset's address):
 * `/uploads/...`, relative or under any host, read from disk inside the uploads folder. Null
 * for anything else. NOTHING IS FETCHED: an address in the database was put there by a client
 * (a take made from a URL, a shot's thumbnail), and the server does not go where a client
 * points (lib/own-media.ts). A reference straight from a request is checked more strictly, by
 * `readOwnMedia`, and refused with a typed 400.
 */
export async function loadMediaBytes(url: string, gate: StoredMediaGate): Promise<{ data: Buffer; contentType: string } | null> {
  // Only a file of the user's own (lib/own-media.ts `StoredMediaGate`): a stored path is not trusted.
  const local = gate.file(url);
  if (!local) return null;
  try {
    if ((await stat(local)).size > MAX_BYTES) return null;
    const data = await readFile(local);
    return { data, contentType: contentTypeOf(local) };
  } catch {
    return null;
  }
}

/** The picture type a file's extension stands for. */
export function contentTypeOf(file: string): string {
  return MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
}
