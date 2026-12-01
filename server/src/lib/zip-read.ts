/**
 * A careful ZIP reader for archives that come from outside (an uploaded project package).
 *
 * It reads the central directory only (never trusts the local headers alone), and refuses,
 * with a reason, what a package never has: ZIP64, encryption, more than one disk, methods other
 * than stored (0) and deflate (8), names that are not UTF-8, entries that overlap or reach
 * outside the archive, symbolic links, and more entries than the caller allows. An entry is
 * read by streaming its bytes; a deflated entry that inflates past its stated size is stopped
 * there (a zip bomb ends at the size it claims), and the CRC-32 and the size are checked at
 * the end. Nothing here writes anywhere: the caller says where the bytes go.
 */
import { createReadStream } from 'fs';
import { open } from 'fs/promises';
import { createHash } from 'crypto';
import { createInflateRaw } from 'zlib';
import type { Readable, Writable } from 'stream';
import { crc32 } from './zip.js';

export type ZipRefusal =
  | 'not_zip' | 'zip64' | 'multi_disk' | 'encrypted' | 'method' | 'name_encoding'
  | 'overlap' | 'outside' | 'symlink' | 'too_many_entries' | 'crc' | 'size';

export class ZipReadError extends Error {
  constructor(readonly reason: ZipRefusal, message: string, readonly entry?: string) {
    super(message);
    this.name = 'ZipReadError';
  }
}

export interface ZipEntryInfo {
  name: string;
  method: 0 | 8;
  compressedSize: number;
  size: number;
  crc: number;
  /** Where the entry's bytes begin in the file. */
  dataStart: number;
  isDirectory: boolean;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Every entry of the archive at `file`, in the order of the central directory. */
export async function readZipDirectory(file: string, options: { maxEntries: number }): Promise<ZipEntryInfo[]> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size < 22) throw new ZipReadError('not_zip', 'The file is too short to be a zip archive');
    const tailLength = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, size - tailLength);
    let at = -1;
    for (let i = tailLength - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD && i + 22 + tail.readUInt16LE(i + 20) === tailLength) { at = i; break; }
    }
    if (at < 0) throw new ZipReadError('not_zip', 'No end of central directory: not a zip archive');
    const disk = tail.readUInt16LE(at + 4), cdDisk = tail.readUInt16LE(at + 6);
    const onDisk = tail.readUInt16LE(at + 8), total = tail.readUInt16LE(at + 10);
    const cdSize = tail.readUInt32LE(at + 12), cdOffset = tail.readUInt32LE(at + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipReadError('zip64', 'ZIP64 archives are not read');
    if (disk !== 0 || cdDisk !== 0 || onDisk !== total) throw new ZipReadError('multi_disk', 'A zip archive split over several disks is not read');
    if (total > options.maxEntries) throw new ZipReadError('too_many_entries', `The archive has ${total} entries; at most ${options.maxEntries} are taken`);
    const eocdOffset = size - tailLength + at;
    if (cdOffset + cdSize > eocdOffset) throw new ZipReadError('outside', 'The central directory reaches past its end');

    const cd = Buffer.alloc(cdSize);
    await handle.read(cd, 0, cdSize, cdOffset);
    const entries: ZipEntryInfo[] = [];
    let p = 0;
    for (let n = 0; n < total; n++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== CENTRAL) throw new ZipReadError('not_zip', 'The central directory is damaged');
      const madeBy = cd.readUInt16LE(p + 4);
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      const compressedSize = cd.readUInt32LE(p + 20);
      const uncompressed = cd.readUInt32LE(p + 24);
      const nameLength = cd.readUInt16LE(p + 28), extraLength = cd.readUInt16LE(p + 30), commentLength = cd.readUInt16LE(p + 32);
      const external = cd.readUInt32LE(p + 38);
      const localOffset = cd.readUInt32LE(p + 42);
      if (p + 46 + nameLength + extraLength + commentLength > cd.length) throw new ZipReadError('not_zip', 'The central directory is damaged');
      let name: string;
      try { name = utf8.decode(cd.subarray(p + 46, p + 46 + nameLength)); } catch {
        throw new ZipReadError('name_encoding', 'An entry name is not UTF-8');
      }
      p += 46 + nameLength + extraLength + commentLength;
      if (compressedSize === 0xffffffff || uncompressed === 0xffffffff || localOffset === 0xffffffff) throw new ZipReadError('zip64', 'ZIP64 entries are not read', name);
      if (flags & 0x1) throw new ZipReadError('encrypted', 'Encrypted entries are not read', name);
      if (method !== 0 && method !== 8) throw new ZipReadError('method', `Compression method ${method} is not read`, name);
      // Made on Unix (or macOS): the upper half of the external attributes is the file's mode.
      if ((madeBy >> 8) === 3 && (((external >>> 16) & S_IFMT) === S_IFLNK)) throw new ZipReadError('symlink', 'A symbolic link is not taken', name);
      if (method === 0 && compressedSize !== uncompressed) throw new ZipReadError('size', 'A stored entry has two sizes', name);

      const local = Buffer.alloc(30);
      await handle.read(local, 0, 30, localOffset);
      if (local.readUInt32LE(0) !== LOCAL) throw new ZipReadError('not_zip', 'An entry has no local header', name);
      const localName = local.readUInt16LE(26), localExtra = local.readUInt16LE(28);
      const nameBytes = Buffer.alloc(localName);
      await handle.read(nameBytes, 0, localName, localOffset + 30);
      if (!nameBytes.equals(Buffer.from(name, 'utf8'))) throw new ZipReadError('not_zip', 'An entry has another name in its local header', name);
      const dataStart = localOffset + 30 + localName + localExtra;
      if (dataStart + compressedSize > cdOffset) throw new ZipReadError('outside', 'An entry reaches into the central directory', name);
      entries.push({ name, method: method as 0 | 8, compressedSize, size: uncompressed, crc, dataStart, isDirectory: name.endsWith('/') });
    }
    // No two entries share bytes (an overlapping archive is a known zip bomb).
    const byStart = [...entries].sort((a, b) => a.dataStart - b.dataStart);
    for (let i = 1; i < byStart.length; i++) {
      const prev = byStart[i - 1];
      if (byStart[i].dataStart < prev.dataStart + prev.compressedSize) throw new ZipReadError('overlap', 'Two entries overlap', byStart[i].name);
    }
    return entries;
  } finally {
    await handle.close();
  }
}

export interface ReadEntryResult { size: number; sha256: string; head: Buffer }

/**
 * Streams one entry's bytes to `sink` (or nowhere), checking its size and CRC-32. Gives the
 * SHA-256 of the bytes and their first `headBytes`. Stops with the signal.
 */
export async function readZipEntry(file: string, entry: ZipEntryInfo, options: {
  sink?: Writable; headBytes?: number; signal?: AbortSignal; onBytes?: (n: number) => void;
} = {}): Promise<ReadEntryResult> {
  if (entry.compressedSize === 0) {
    if (entry.size !== 0) throw new ZipReadError('size', 'An entry is shorter than it says', entry.name);
    if (entry.crc !== 0) throw new ZipReadError('crc', 'An entry is damaged (its CRC-32 does not match)', entry.name);
    return { size: 0, sha256: createHash('sha256').digest('hex'), head: Buffer.alloc(0) };
  }
  const raw = createReadStream(file, { start: entry.dataStart, end: entry.dataStart + entry.compressedSize - 1 });
  const source: Readable = entry.method === 8 ? raw.pipe(createInflateRaw()) : raw;
  const hash = createHash('sha256');
  const headBytes = options.headBytes ?? 64;
  const head: Buffer[] = [];
  let headLength = 0;
  let size = 0;
  let crc = 0;
  try {
    for await (const piece of source) {
      options.signal?.throwIfAborted();
      const chunk = piece as Buffer;
      size += chunk.length;
      if (size > entry.size) throw new ZipReadError('size', 'An entry is longer than it says', entry.name);
      crc = crc32(chunk, crc);
      hash.update(chunk);
      if (headLength < headBytes) { head.push(chunk.subarray(0, headBytes - headLength)); headLength += Math.min(chunk.length, headBytes - headLength); }
      if (options.sink) await writeTo(options.sink, chunk);
      options.onBytes?.(chunk.length);
    }
  } finally {
    raw.destroy();
    if (source !== raw) source.destroy();
  }
  if (size !== entry.size) throw new ZipReadError('size', 'An entry is shorter than it says', entry.name);
  if ((crc >>> 0) !== (entry.crc >>> 0)) throw new ZipReadError('crc', 'An entry is damaged (its CRC-32 does not match)', entry.name);
  return { size, sha256: hash.digest('hex'), head: Buffer.concat(head) };
}

/** An entry's bytes in memory (for the JSON entries), at most `maxBytes`. */
export async function readZipEntryBuffer(file: string, entry: ZipEntryInfo, maxBytes: number): Promise<Buffer> {
  if (entry.size > maxBytes) throw new ZipReadError('size', `${entry.name} is over ${maxBytes} bytes`, entry.name);
  const parts: Buffer[] = [];
  const sink = { write(chunk: Buffer) { parts.push(Buffer.from(chunk)); return true; } } as unknown as Writable;
  await readZipEntry(file, entry, { sink });
  return Buffer.concat(parts);
}

function writeTo(out: Writable, chunk: Buffer): Promise<void> {
  if (typeof (out as any).once !== 'function') { out.write(chunk); return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => { out.off('drain', onDrain); reject(err); };
    const onDrain = () => { out.off('error', onError); resolve(); };
    out.once('error', onError);
    if (out.write(chunk)) { out.off('error', onError); resolve(); } else out.once('drain', onDrain);
  });
}
