/**
 * Frame rates as exact rationals, and the frame math of the render, the exports and the
 * timecode. Pure.
 *
 * A rate is `num/den` frames per second: 24/1, 25/1, 24000/1001 (23.976), 30000/1001 (29.97).
 * It is never held as a decimal: 23.976 is not the rate, and a film counted with it drifts a
 * frame every eleven and a half hours, a film counted with 23.98 a frame every four minutes.
 * Times on the timeline are stored in seconds (shot lengths, offsets); a frame number is
 * `seconds × num / den`, and a frame's time is written back as `frames × den / num`.
 */

export interface FrameRate { num: number; den: number }

export interface FrameRateChoice extends FrameRate {
  /** `23.976`, `24`: how the rate is named. */
  label: string;
}

/** The rates a project can have, slowest first. */
export const FRAME_RATES: readonly FrameRateChoice[] = Object.freeze([
  { num: 24000, den: 1001, label: '23.976' },
  { num: 24, den: 1, label: '24' },
  { num: 25, den: 1, label: '25' },
  { num: 30000, den: 1001, label: '29.97' },
  { num: 30, den: 1, label: '30' },
  { num: 50, den: 1, label: '50' },
  { num: 60, den: 1, label: '60' },
]);

export interface FrameSize { width: number; height: number }

/** The frame sizes a project can have (the render sheet's four, and vertical 1080×1920). */
export const FRAME_SIZES: readonly (FrameSize & { label: string })[] = Object.freeze([
  { width: 1280, height: 720, label: '720p' },
  { width: 1920, height: 1080, label: '1080p' },
  { width: 2560, height: 1440, label: '2K' },
  { width: 3840, height: 2160, label: '4K' },
  { width: 1080, height: 1920, label: '1080×1920' },
]);

export const DEFAULT_FRAME_RATE: Readonly<FrameRate> = Object.freeze({ num: 24, den: 1 });
export const DEFAULT_FRAME_SIZE: Readonly<FrameSize> = Object.freeze({ width: 1920, height: 1080 });

export const isSupportedRate = (r: FrameRate) => FRAME_RATES.some((c) => c.num === r.num && c.den === r.den);
export const isSupportedSize = (s: FrameSize) => FRAME_SIZES.some((c) => c.width === s.width && c.height === s.height);

function gcd(a: number, b: number): number { return b === 0 ? a : gcd(b, a % b); }

/** `num/den` in lowest terms, or null unless both are positive whole numbers. */
export function reduceRate(num: number, den: number): FrameRate | null {
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) return null;
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

/**
 * The rate an older client means by `fps`: a whole number is that many frames per second,
 * exactly; `23.976`, `23.98`, `29.97` and `59.94` are the NTSC rates (n×1000/1001), which is
 * what anyone who writes them means. Anything else is not a frame rate here (null).
 */
export function rateFromFps(fps: number): FrameRate | null {
  if (Number.isInteger(fps)) return fps > 0 ? { num: fps, den: 1 } : null;
  const nominal = Math.round(fps);
  if (nominal > 0 && Math.abs(fps - nominal * 1000 / 1001) < 0.006) return { num: nominal * 1000, den: 1001 };
  return null;
}

/** A rate, or the whole number of frames per second an older caller passes. */
export function asRate(rate: FrameRate | number): FrameRate {
  if (typeof rate !== 'number') return rate;
  if (!Number.isInteger(rate) || rate <= 0) throw new RangeError(`A frame rate is a rational or a whole number, not ${rate}`);
  return { num: rate, den: 1 };
}

/** The frame nearest `seconds`. */
export function framesAt(seconds: number, rate: FrameRate): number {
  return Math.round(seconds * rate.num / rate.den);
}

/** The whole frames that fit in `seconds` (a hair of tolerance: 0.5 s at 24 is 12, not 11). */
export function wholeFrames(seconds: number, rate: FrameRate): number {
  return Math.floor(seconds * rate.num / rate.den + 1e-6);
}

/** The time of frame `frames`, in seconds. */
export function frameSeconds(frames: number, rate: FrameRate): number {
  return frames * rate.den / rate.num;
}

/** The frames counted per second of timecode: 24 at 23.976, 30 at 29.97. */
export function timebase(rate: FrameRate): number {
  return Math.round(rate.num / rate.den);
}

/** An NTSC rate (…/1001): xmeml's `<ntsc>TRUE</ntsc>`. */
export function isNtsc(rate: FrameRate): boolean {
  return rate.den === 1001;
}

/** `24`, `23.976`, `29.97`: for people. Known rates by their name, others to three decimals. */
export function rateLabel(rate: FrameRate): string {
  const known = FRAME_RATES.find((c) => c.num === rate.num && c.den === rate.den);
  return known ? known.label : String(Math.round(rate.num / rate.den * 1000) / 1000);
}

/** `24`, `24000/1001`: as ffmpeg takes a rate (`-r`, `fps=`, `-framerate`). */
export function rateArg(rate: FrameRate): string {
  return rate.den === 1 ? String(rate.num) : `${rate.num}/${rate.den}`;
}

/** One frame as FCPXML writes it: `1/24s`, `1001/24000s`. */
export function frameDuration(rate: FrameRate): string {
  return `${rate.den}/${rate.num}s`;
}

/** A time as a rational of seconds on the frame grid: `84/24s`, `84084/24000s` (`0s` for zero). */
export function frameTime(frames: number, rate: FrameRate | number): string {
  const r = asRate(rate);
  return frames === 0 ? '0s' : `${frames * r.den}/${r.num}s`;
}

/**
 * Non-drop timecode `hh:mm:ss:ff`: frames are counted `timebase` to the second. At an NTSC
 * rate that second is 1.001 s long, so the timecode runs 3.6 s an hour behind the clock.
 * Drop-frame timecode (which skips numbers to keep up) is not written anywhere here.
 */
export function framesToTC(frames: number, rate: FrameRate | number): string {
  const tb = timebase(asRate(rate));
  const pad = (n: number) => String(n).padStart(2, '0');
  const totalSec = Math.floor(frames / tb);
  return `${pad(Math.floor(totalSec / 3600))}:${pad(Math.floor(totalSec / 60) % 60)}:${pad(totalSec % 60)}:${pad(frames % tb)}`;
}

/** The format a project's row holds (rows from before the columns existed have the defaults). */
export function projectFormat(row: { fpsNum?: number | null; fpsDen?: number | null; frameWidth?: number | null; frameHeight?: number | null }): { rate: FrameRate; width: number; height: number } {
  const rate = reduceRate(row.fpsNum ?? 0, row.fpsDen ?? 0) ?? { ...DEFAULT_FRAME_RATE };
  const width = row.frameWidth && row.frameWidth > 0 ? row.frameWidth : DEFAULT_FRAME_SIZE.width;
  const height = row.frameHeight && row.frameHeight > 0 ? row.frameHeight : DEFAULT_FRAME_SIZE.height;
  return { rate, width, height };
}
