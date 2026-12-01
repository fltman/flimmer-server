/**
 * A minimal ZIP writer (stored, no compression: the contents are media that is already
 * compressed). Files are streamed, so a package never sits in memory. No ZIP64: `planZip`
 * refuses archives of 4 GiB or more.
 */
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import type { Writable } from 'stream';

export interface ZipEntry {
  /** Path inside the archive, with `/`. */
  name: string;
  /** Either the bytes… */
  data?: Buffer;
  /** …or a file to read. */
  path?: string;
  /** The file's size and CRC-32 when the caller has them already (read once for its SHA-256 as
   * well: lib/zip.ts then does not read the file a second time). Both or neither. */
  size?: number;
  crc?: number;
}

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer, seed = 0): number {
  let c = ~seed >>> 0;
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

async function fileCrc(path: string): Promise<number> {
  let c = 0;
  for await (const chunk of createReadStream(path)) c = crc32(chunk as Buffer, c);
  return c;
}

export class ZipTooLarge extends Error {
  constructor() { super('The package would be 4 GB or larger'); }
}

interface Planned { entry: ZipEntry; name: Buffer; size: number; crc: number; offset: number }

const LIMIT = 0xffffffff;

/** Sizes and checksums of every entry (reads each file once). Throws `ZipTooLarge`. */
export async function planZip(entries: ZipEntry[]): Promise<Planned[]> {
  const planned: Planned[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const known = !entry.data && entry.size !== undefined && entry.crc !== undefined;
    const size = entry.data ? entry.data.length : known ? entry.size! : (await stat(entry.path!)).size;
    if (size >= LIMIT || offset >= LIMIT || entries.length > 0xfffe) throw new ZipTooLarge();
    const crc = entry.data ? crc32(entry.data) : known ? entry.crc! : await fileCrc(entry.path!);
    planned.push({ entry, name, size, crc, offset });
    offset += 30 + name.length + size;
  }
  if (offset >= LIMIT) throw new ZipTooLarge();
  return planned;
}

const DOS_TIME = 0; // 00:00:00
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // fixed, so the same input gives the same bytes

function localHeader(p: Planned): Buffer {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(0x0800, 6); // UTF-8 names
  h.writeUInt16LE(0, 8); // stored
  h.writeUInt16LE(DOS_TIME, 10);
  h.writeUInt16LE(DOS_DATE, 12);
  h.writeUInt32LE(p.crc, 14);
  h.writeUInt32LE(p.size, 18);
  h.writeUInt32LE(p.size, 22);
  h.writeUInt16LE(p.name.length, 26);
  h.writeUInt16LE(0, 28);
  return Buffer.concat([h, p.name]);
}

function centralHeader(p: Planned): Buffer {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE((3 << 8) | 20, 4); // made on Unix: readers then take the names as UTF-8 bytes
  h.writeUInt16LE(20, 6);
  h.writeUInt16LE(0x0800, 8);
  h.writeUInt16LE(0, 10);
  h.writeUInt16LE(DOS_TIME, 12);
  h.writeUInt16LE(DOS_DATE, 14);
  h.writeUInt32LE(p.crc, 16);
  h.writeUInt32LE(p.size, 20);
  h.writeUInt32LE(p.size, 24);
  h.writeUInt16LE(p.name.length, 28);
  h.writeUInt32LE(((0o100644) << 16) >>> 0, 38); // a regular file, rw-r--r--
  h.writeUInt32LE(p.offset, 42);
  return Buffer.concat([h, p.name]);
}

/** Writes a chunk and waits for room; rejects when the stream fails or closes (a client that
 * went away must not leave the export waiting for a drain that never comes). */
function write(out: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (out.destroyed) { reject(new Error('The stream is closed')); return; }
    const done = (err?: Error | null) => {
      out.off('drain', onDrain); out.off('close', onClose); out.off('error', done);
      if (err) reject(err); else resolve();
    };
    const onDrain = () => done();
    const onClose = () => done(new Error('The stream closed before the archive was written'));
    out.once('error', done);
    out.once('close', onClose);
    if (out.write(chunk)) done(); else out.once('drain', onDrain);
  });
}

export interface WriteZipOptions {
  /** Hears the bytes written so far (the whole archive, headers included). */
  onBytes?: (written: number) => void;
  /** Stops between chunks: the promise rejects with the signal's reason. */
  signal?: AbortSignal;
}

/** Writes the archive to `out` (does not end it). */
export async function writeZip(out: Writable, planned: Planned[], options: WriteZipOptions = {}): Promise<void> {
  let written = 0;
  const put = async (chunk: Buffer) => {
    options.signal?.throwIfAborted();
    await write(out, chunk);
    written += chunk.length;
    options.onBytes?.(written);
  };
  for (const p of planned) {
    await put(localHeader(p));
    if (p.entry.data) await put(p.entry.data);
    else for await (const chunk of createReadStream(p.entry.path!)) await put(chunk as Buffer);
  }
  const central = Buffer.concat(planned.map(centralHeader));
  const last = planned[planned.length - 1];
  const centralOffset = last ? last.offset + 30 + last.name.length + last.size : 0;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(planned.length, 8);
  end.writeUInt16LE(planned.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  await put(Buffer.concat([central, end]));
}

/** The archive's total size in bytes (for `Content-Length`). */
export function zipSize(planned: Planned[]): number {
  return planned.reduce((n, p) => n + 30 + 46 + 2 * p.name.length + p.size, 22);
}
