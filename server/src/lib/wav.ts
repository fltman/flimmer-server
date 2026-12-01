import fs from 'fs';

/**
 * Where the samples of a RIFF/WAVE file are: the `data` chunk, found by walking the chunks.
 * Null when the buffer is not a WAV file.
 */
export function wavDataRange(buffer: Buffer): { start: number; end: number } | null {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'data') return { start: body, end: Math.min(buffer.length, body + size) };
    offset = body + size + (size % 2); // chunks are word-aligned
  }
  return null;
}

/** What a WAV file's `fmt ` and `data` chunks say. */
export interface WavInfo {
  /** 1 = integer PCM, 3 = IEEE float (WAVE_FORMAT_EXTENSIBLE is read through to its sub-format). */
  format: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  /** Bytes per sample frame (all channels). */
  blockAlign: number;
  /** Where the samples start and how many bytes there are (never past the end of the file). */
  dataStart: number;
  dataBytes: number;
  /** Seconds of sound: whole frames in the data chunk / the sample rate. */
  duration: number;
}

const PCM = 1;
const FLOAT = 3;
const EXTENSIBLE = 0xfffe;

/**
 * Reads the header of a WAV FILE without reading its samples (a one-hour 24-bit stereo mix is
 * about 1 GB): the chunks are walked with small reads. Null when it is not a WAV file the
 * waveform can read (no `fmt ` before `data`, or a format other than integer PCM or float).
 */
export function readWavInfo(file: string): WavInfo | null {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(12);
    if (fs.readSync(fd, head, 0, 12, 0) < 12) return null;
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null;
    let offset = 12;
    let fmt: Omit<WavInfo, 'dataStart' | 'dataBytes' | 'duration'> | null = null;
    const chunk = Buffer.alloc(8);
    // A file has a handful of chunks; a damaged one is not walked forever.
    for (let walked = 0; walked < 64 && offset + 8 <= size; walked++) {
      if (fs.readSync(fd, chunk, 0, 8, offset) < 8) return null;
      const id = chunk.toString('ascii', 0, 4);
      const length = chunk.readUInt32LE(4);
      const body = offset + 8;
      if (id === 'fmt ') {
        if (length < 16) return null;
        const f = Buffer.alloc(Math.min(length, 40));
        if (fs.readSync(fd, f, 0, f.length, body) < 16) return null;
        let format = f.readUInt16LE(0);
        if (format === EXTENSIBLE && f.length >= 26) format = f.readUInt16LE(24); // the sub-format GUID's first two bytes
        fmt = { format, channels: f.readUInt16LE(2), sampleRate: f.readUInt32LE(4), blockAlign: f.readUInt16LE(12), bitsPerSample: f.readUInt16LE(14) };
      } else if (id === 'data') {
        if (!fmt) return null;
        if (fmt.format !== PCM && fmt.format !== FLOAT) return null;
        if (fmt.channels < 1 || fmt.sampleRate < 1 || fmt.bitsPerSample < 8 || fmt.bitsPerSample % 8 !== 0) return null;
        const blockAlign = fmt.blockAlign || fmt.channels * fmt.bitsPerSample / 8;
        const dataBytes = Math.max(0, Math.min(length, size - body));
        const frames = Math.floor(dataBytes / blockAlign);
        return { ...fmt, blockAlign, dataStart: body, dataBytes, duration: frames / fmt.sampleRate };
      }
      offset = body + length + (length % 2); // chunks are word-aligned
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The comment a WAV file carries in a LIST/INFO chunk (`ICMT`), before or after its samples, or
 * null. Jämmer writes one when the file contains speech made with a cloned voice (its Overdub,
 * lib/cloned-voice.ts); Flimmer writes the same line when it hands such a clip to Jämmer. Only
 * the chunk headers are read, never the samples.
 */
export function readWavComment(file: string): string | null {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(12);
    if (fs.readSync(fd, head, 0, 12, 0) < 12) return null;
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null;
    let offset = 12;
    const chunk = Buffer.alloc(8);
    for (let walked = 0; walked < 64 && offset + 8 <= size; walked++) {
      if (fs.readSync(fd, chunk, 0, 8, offset) < 8) return null;
      const id = chunk.toString('ascii', 0, 4);
      const length = chunk.readUInt32LE(4);
      const body = offset + 8;
      if (id === 'LIST' && length >= 4 && length <= 64 * 1024) {
        const list = Buffer.alloc(length);
        const read = fs.readSync(fd, list, 0, length, body);
        if (read >= 4 && list.toString('ascii', 0, 4) === 'INFO') {
          let at = 4;
          while (at + 8 <= read) {
            const sub = list.toString('ascii', at, at + 4);
            const n = list.readUInt32LE(at + 4);
            if (at + 8 + n > read) break;
            if (sub === 'ICMT') return list.subarray(at + 8, at + 8 + n).toString('utf8').replace(/\0+$/, '').trim() || null;
            at += 8 + n + (n % 2);
          }
        }
      }
      offset = body + length + (length % 2);
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** One sample's level 0…1 at `at` in `buf`, for the sample formats `readWavInfo` lets through. */
function level(buf: Buffer, at: number, info: Pick<WavInfo, 'format' | 'bitsPerSample'>): number {
  if (info.format === FLOAT) {
    if (info.bitsPerSample === 32) return Math.abs(buf.readFloatLE(at));
    if (info.bitsPerSample === 64) return Math.abs(buf.readDoubleLE(at));
    return 0;
  }
  switch (info.bitsPerSample) {
    case 8: return Math.abs(buf[at] - 128) / 128;            // 8-bit WAV is unsigned
    case 16: return Math.abs(buf.readInt16LE(at)) / 32768;
    case 24: return Math.abs(buf.readIntLE(at, 3)) / 8388608;
    case 32: return Math.abs(buf.readInt32LE(at)) / 2147483648;
    default: return 0;
  }
}

/**
 * Waveform peaks of a WAV file, `peaks` of them, each the loudest sample (any channel) of its
 * stretch, 0…1, read in the file's own sample format (8, 16, 24 or 32-bit integer, 32 or 64-bit
 * float). The file is read in pieces of about a megabyte, never whole. Not normalised.
 */
export function wavPeaks(file: string, info: WavInfo, peaks: number): number[] {
  const count = Math.max(1, Math.floor(peaks));
  const bytesPerSample = info.bitsPerSample / 8;
  const frames = Math.floor(info.dataBytes / info.blockAlign);
  const out = new Array<number>(count).fill(0);
  if (frames === 0) return out;
  const framesPerPeak = frames / count;
  const framesPerRead = Math.max(1, Math.floor((1 << 20) / info.blockAlign));
  const buf = Buffer.alloc(framesPerRead * info.blockAlign);
  const fd = fs.openSync(file, 'r');
  try {
    for (let frame = 0; frame < frames; frame += framesPerRead) {
      const want = Math.min(framesPerRead, frames - frame);
      const got = fs.readSync(fd, buf, 0, want * info.blockAlign, info.dataStart + frame * info.blockAlign);
      const whole = Math.floor(got / info.blockAlign);
      for (let i = 0; i < whole; i++) {
        const peak = Math.min(count - 1, Math.floor((frame + i) / framesPerPeak));
        const base = i * info.blockAlign;
        for (let ch = 0; ch < info.channels; ch++) {
          const v = level(buf, base + ch * bytesPerSample, info);
          if (v > out[peak]) out[peak] = v;
        }
      }
      if (whole < want) break;
    }
  } finally {
    fs.closeSync(fd);
  }
  return out.map((v) => Math.min(1, v));
}

/** Integer PCM bit depths a WAV sent from a sibling app may have ("Bit depth"). */
export const SIBLING_WAV_BIT_DEPTHS = [16, 24] as const;
/** Sample rates a WAV sent from a sibling app may have. */
export const SIBLING_WAV_SAMPLE_RATES = [44100, 48000] as const;

/**
 * Why a WAV is not one the sibling upload takes, in English, or null when it is: integer PCM
 * at 16 or 24 bits, mono or stereo, 44.1 or 48 kHz, with samples. Decided by the content.
 */
export function siblingWavRefusal(info: WavInfo | null): string | null {
  if (!info) return 'it is not a WAV file with PCM samples (RIFF/WAVE with a fmt and a data chunk)';
  if (info.format !== PCM) return 'its samples are floating point; send integer PCM';
  if (!(SIBLING_WAV_BIT_DEPTHS as readonly number[]).includes(info.bitsPerSample)) return `it is ${info.bitsPerSample}-bit; send 16 or 24 bit`;
  if (info.channels !== 1 && info.channels !== 2) return `it has ${info.channels} channels; send mono or stereo`;
  if (!(SIBLING_WAV_SAMPLE_RATES as readonly number[]).includes(info.sampleRate)) return `it is ${info.sampleRate} Hz; send 44100 or 48000 Hz`;
  if (info.dataBytes < info.blockAlign) return 'it has no samples';
  return null;
}
