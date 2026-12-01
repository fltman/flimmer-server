/**
 * Which encoders the configured ffmpeg has, and the arguments for the one that is chosen.
 *
 * The server runs with two kinds of ffmpeg:
 *   - the user's own (server mode): usually a full build with `libx264` and ffmpeg's `aac`;
 *   - the one the Flimmer app bundles (local mode): an LGPL build with no software encoder of
 *     its own for H.264 or AAC. It encodes through the system: `h264_videotoolbox`, `aac_at`.
 * So nothing may ask for an encoder by a fixed name. This module asks ffmpeg once
 * (`-hide_banner -encoders`), remembers the answer, and chooses:
 *   H.264: `libx264` when present (a server keeps what it had), else `h264_videotoolbox`;
 *   AAC:   `aac_at` when present (the system's encoder), else `aac`.
 * When a format has no encoder at all, `MissingEncoderError` says which ones were looked for.
 *
 * `FLIMMER_FFMPEG_ENCODERS` (comma-separated names) replaces ffmpeg's answer: for tests, and
 * to try the VideoToolbox path on a machine whose ffmpeg also has libx264
 * (`FLIMMER_FFMPEG_ENCODERS=h264_videotoolbox,aac_at,prores_ks`).
 * `FLIMMER_VIDEOTOOLBOX_SOFTWARE=1` makes VideoToolbox use Apple's software encoder only.
 *
 * The same answer says whether this ffmpeg can end a film's sound exactly where its picture
 * ends (`exactEnd`, `movieTimescale`; see `lib/render-filters.ts`, `aacEndArgs`). That needs
 * the bitstream filters `setts` and `noise` with its `drop` option (ffmpeg 5.1 and later) and
 * the muxer option `movie_timescale`. An older ffmpeg renders as before: the sound is cut to
 * the sample in the mix, and an AAC track may run up to one AAC frame past the picture.
 * `FLIMMER_FFMPEG_EXACT_END=0` (or `1`) replaces the answer, for tests.
 *
 * And whether it can bring HDR to SDR (`toneMap`; lib/hdr.ts): `scale` takes `out_transfer`
 * and swscale's `intent` (ffmpeg 8 and later). `FLIMMER_FFMPEG_TONEMAP=0` (or `1`) replaces it.
 */
import { execFileSync } from 'child_process';
import { HttpError } from './http-errors.js';
import { mediaBinary } from '../services/ffmpeg-exec.js';
import { aacEndArgs, MOVIE_TIMESCALE } from './render-filters.js';
import { rateArg, type FrameRate } from './frame-rate.js';

export type H264Encoder = 'libx264' | 'h264_videotoolbox';
export type AacEncoder = 'aac_at' | 'aac';

/** In order of preference. */
export const H264_ENCODERS: readonly H264Encoder[] = ['libx264', 'h264_videotoolbox'];
export const AAC_ENCODERS: readonly AacEncoder[] = ['aac_at', 'aac'];

export interface EncoderCaps {
  /** Every encoder name ffmpeg listed. */
  encoders: ReadonlySet<string>;
  h264: H264Encoder | null;
  aac: AacEncoder | null;
  /** `setts` and `noise=drop` are there: an AAC track can be ended on the film's last sample. */
  exactEnd: boolean;
  /** The MP4/QuickTime muxer takes `-movie_timescale`. */
  movieTimescale: boolean;
  /** `scale` has colour management (`out_transfer`, `intent`): HDR is tone-mapped to SDR (lib/hdr.ts). */
  toneMap: boolean;
}

/** The ffmpeg at hand cannot encode a format that was asked for. */
export class MissingEncoderError extends HttpError {
  readonly code = 'missing_encoder';
  constructor(public readonly format: 'H.264' | 'AAC', public readonly lookedFor: readonly string[]) {
    super(501, `This ffmpeg has no ${format} encoder (looked for ${lookedFor.join(', ')}). `
      + (format === 'H.264' ? 'Render as ProRes, or install an ffmpeg that has one.' : 'Choose PCM sound, or install an ffmpeg that has one.'), 'missing_encoder');
    this.name = 'MissingEncoderError';
  }
}

/**
 * The names in the output of `ffmpeg -encoders`: after the line of dashes, each line is
 * ` V....D libx264   description`. Lines before it are the legend.
 */
export function parseEncoderList(text: string): Set<string> {
  const names = new Set<string>();
  let inList = false;
  for (const line of text.split('\n')) {
    if (!inList) { if (/^\s*-{3,}\s*$/.test(line)) inList = true; continue; }
    const match = /^\s*[VAS][A-Z.]{5}\s+(\S+)/.exec(line);
    if (match) names.add(match[1]);
  }
  return names;
}

export function chooseEncoders(encoders: Iterable<string>, mux: { exactEnd: boolean; movieTimescale: boolean; toneMap?: boolean } = { exactEnd: true, movieTimescale: true }): EncoderCaps {
  const set = new Set(encoders);
  return {
    encoders: set,
    h264: H264_ENCODERS.find((name) => set.has(name)) ?? null,
    aac: AAC_ENCODERS.find((name) => set.has(name)) ?? null,
    exactEnd: mux.exactEnd,
    movieTimescale: mux.movieTimescale,
    toneMap: mux.toneMap ?? true,
  };
}

/** From `ffmpeg -h filter=scale`: does `scale` take `out_transfer`, and swscale `intent`? */
export function parseToneMapCaps(scaleHelp: string): boolean {
  return /^\s*out_transfer\s/m.test(scaleHelp) && /^\s*-?intent\s/m.test(scaleHelp) && /^\s*perceptual\s/m.test(scaleHelp);
}

/**
 * From ffmpeg's own help texts (`-h bsf=noise`, `-h bsf=setts`, `-h muxer=mp4`): can a
 * packet be dropped by an expression, can a packet's duration be set, and does the muxer
 * take a movie timescale. A help text that could not be read counts as no.
 */
export function parseMuxCaps(help: { noise: string; setts: string; mp4: string }): { exactEnd: boolean; movieTimescale: boolean } {
  return {
    exactEnd: /^\s*-?drop\s/m.test(help.noise) && /^\s*-?duration\s/m.test(help.setts),
    movieTimescale: /^\s*-?movie_timescale\s/m.test(help.mp4),
  };
}

function askMuxCaps(binary: string): { exactEnd: boolean; movieTimescale: boolean; toneMap: boolean } {
  const help = (topic: string): string => {
    try {
      return execFileSync(binary, ['-hide_banner', '-h', topic], { timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024 }).toString();
    } catch { return ''; }
  };
  return { ...parseMuxCaps({ noise: help('bsf=noise'), setts: help('bsf=setts'), mp4: help('muxer=mp4') }), toneMap: parseToneMapCaps(help('filter=scale')) };
}

let cached: { key: string; caps: EncoderCaps } | null = null;

/** What the configured ffmpeg can encode. Asked once per ffmpeg (and per override). */
export function ffmpegCaps(): EncoderCaps {
  const override = process.env.FLIMMER_FFMPEG_ENCODERS?.trim();
  const binary = override ? '' : mediaBinary('ffmpeg');
  const exactOverride = process.env.FLIMMER_FFMPEG_EXACT_END?.trim();
  const toneOverride = process.env.FLIMMER_FFMPEG_TONEMAP?.trim();
  const key = `${override ? `override:${override}` : `binary:${binary}`}|exact:${exactOverride ?? ''}|tone:${toneOverride ?? ''}`;
  if (cached?.key === key) return cached.caps;
  const names = override
    ? override.split(',').map((name) => name.trim()).filter(Boolean)
    : parseEncoderList(execFileSync(binary, ['-hide_banner', '-encoders'], { timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024 }).toString());
  // With a list of encoders given there may be no ffmpeg to ask: assume a current one.
  const asked = override ? null : askMuxCaps(binary);
  const mux = exactOverride === '0' ? { exactEnd: false, movieTimescale: false }
    : exactOverride === '1' || override ? { exactEnd: true, movieTimescale: true }
    : { exactEnd: asked!.exactEnd, movieTimescale: asked!.movieTimescale };
  const toneMap = toneOverride === '0' ? false : toneOverride === '1' || !asked ? true : asked.toneMap;
  const caps = chooseEncoders(names, { ...mux, toneMap });
  cached = { key, caps };
  return caps;
}

/** Can this server tone-map HDR to SDR (`toneMap`)? False without an ffmpeg to ask. */
export function hdrToSdrAvailable(): boolean {
  try { return ffmpegCaps().toneMap; } catch { return false; }
}

/** Forget the answer (tests; a changed `FFMPEG_PATH` is noticed without this). */
export function resetFfmpegCaps(): void { cached = null; }

export function h264Encoder(caps: Pick<EncoderCaps, 'h264'> = ffmpegCaps()): H264Encoder {
  if (!caps.h264) throw new MissingEncoderError('H.264', H264_ENCODERS);
  return caps.h264;
}

export function aacEncoder(caps: Pick<EncoderCaps, 'aac'> = ffmpegCaps()): AacEncoder {
  if (!caps.aac) throw new MissingEncoderError('AAC', AAC_ENCODERS);
  return caps.aac;
}

// MARK: - Arguments

export interface H264Settings {
  /** libx264's constant rate factor: 18 for a finished film, 23 for an intermediate file. */
  crf: 18 | 23;
  /** libx264's speed preset. VideoToolbox has none. */
  preset: 'ultrafast' | 'fast' | 'medium';
  /** A fixed bitrate (Mbit/s) instead of constant quality, when the user asked for one. */
  bitrateMbps?: number;
  /** Frames per second of the output, for the keyframe interval. Unknown: 30. */
  fps?: number;
  /** Size of the output, for the bitrate VideoToolbox falls back to. Unknown: 1920×1080. */
  width?: number;
  height?: number;
}

/**
 * VideoToolbox's constant quality (`-q:v`, 1–100) for each libx264 CRF the server uses.
 * Measured against lossless renders of the same pictures (docs/STANDALONE.md, "ffmpeg"), on
 * Apple silicon's hardware encoder, lowest SSIM and lowest PSNR of any frame:
 *   CRF 18 → 80. A film of stills and video: 0.9803 / 42.9 dB against libx264 `medium`'s
 *     0.9762 / 42.8 dB, in a file 35 % larger. At the same size (`-q:v 74`) the hardware
 *     encoder matches on SSIM but is 2.7 dB behind on PSNR, mostly in stills, so the film
 *     gets the larger file rather than the lesser picture.
 *   CRF 23 → 65. Moving video only: 0.9829 / 41.9 dB against libx264 `ultrafast`'s
 *     0.9808 / 41.8 dB, in a file 25 % smaller.
 */
export const VIDEOTOOLBOX_QUALITY: Record<H264Settings['crf'], number> = { 18: 80, 23: 65 };

/** A keyframe at least every two seconds: editors and players seek to keyframes. */
export function keyframeInterval(fps: number | undefined): number {
  const rate = fps && Number.isFinite(fps) && fps > 0 ? fps : 30;
  return Math.max(1, Math.round(rate * 2));
}

/**
 * The bitrate (kbit/s) VideoToolbox gets when constant quality is not available: Apple's
 * software encoder (used when the hardware encoder cannot be reached, for example in a
 * virtual machine) refuses `-q:v`. 0.2 bits per pixel for a finished film (10 Mbit/s at
 * 1080p24), 0.1 for an intermediate file.
 */
export function videoToolboxFallbackKbps(settings: H264Settings): number {
  const pixels = (settings.width ?? 1920) * (settings.height ?? 1080);
  const fps = settings.fps && settings.fps > 0 ? settings.fps : 30;
  const bitsPerPixel = settings.crf === 18 ? 0.2 : 0.1;
  return Math.min(80_000, Math.max(1_000, Math.round((pixels * fps * bitsPerPixel) / 1000)));
}

function videoToolboxArgs(settings: H264Settings, rate: string[]): string[] {
  return [
    '-c:v', 'h264_videotoolbox',
    // The hardware encoder when it can be reached, Apple's software encoder otherwise.
    // FLIMMER_VIDEOTOOLBOX_SOFTWARE=1 asks for the software encoder only: for tests of the
    // path a Mac without a reachable hardware encoder takes.
    ...(process.env.FLIMMER_VIDEOTOOLBOX_SOFTWARE === '1' ? ['-require_sw', '1'] : ['-allow_sw', '1']),
    '-profile:v', 'high',
    ...rate,
    '-g', String(keyframeInterval(settings.fps)),
    '-pix_fmt', 'yuv420p',
  ];
}

/**
 * The video arguments for an H.264 encode (codec, quality, pixel format).
 *   libx264: `-preset`, and `-crf` or `-b:v`, as before.
 *   h264_videotoolbox: `-q:v` (constant quality, Apple silicon's hardware encoder) or `-b:v`;
 *     `-allow_sw 1`; High profile; a keyframe every two seconds. No `-tag:v`: ffmpeg writes
 *     `avc1`, which QuickTime wants (the tag is only needed for HEVC).
 */
export function h264Args(encoder: H264Encoder, settings: H264Settings): string[] {
  if (encoder === 'libx264') {
    return ['-c:v', 'libx264', '-preset', settings.preset,
      ...(settings.bitrateMbps ? ['-b:v', `${settings.bitrateMbps}M`] : ['-crf', String(settings.crf)]),
      '-pix_fmt', 'yuv420p'];
  }
  return videoToolboxArgs(settings, settings.bitrateMbps
    ? ['-b:v', `${settings.bitrateMbps}M`]
    : ['-q:v', String(VIDEOTOOLBOX_QUALITY[settings.crf])]);
}

/**
 * What to run instead when `h264Args` failed because the encoder would not open: only for
 * VideoToolbox in constant-quality mode (see `videoToolboxFallbackKbps`). Null otherwise.
 */
export function h264FallbackArgs(encoder: H264Encoder, settings: H264Settings): string[] | null {
  if (encoder !== 'h264_videotoolbox' || settings.bitrateMbps) return null;
  return videoToolboxArgs(settings, ['-b:v', `${videoToolboxFallbackKbps(settings)}k`]);
}

/** AAC at the requested bitrate (kbit/s). `aac_at` is constant bitrate when given one. */
export function aacArgs(encoder: AacEncoder, kbps: number): string[] {
  return ['-c:a', encoder, '-b:a', `${kbps}k`];
}

/**
 * AAC for a file whose sound must end where its picture ends (a rendered film, a lip-sync
 * clip): `aacArgs`, and the arguments that end the track on sample `samples` (`aacEndArgs`)
 * unless this ffmpeg cannot (`exactEnd: false`: older than 5.1).
 */
export function aacFilmArgs(encoder: AacEncoder, kbps: number, samples: number, caps: { exactEnd?: boolean }): string[] {
  return [...aacArgs(encoder, kbps), ...(caps.exactEnd === false ? [] : aacEndArgs(samples))];
}

/**
 * The end of such a file's command line: the frame rate as a rational, the movie timescale
 * that holds a sample and a frame exactly (`MOVIE_TIMESCALE`) where the muxer takes one, and
 * the output path.
 */
export function filmOutputArgs(rate: FrameRate, caps: { movieTimescale?: boolean }, output: string): string[] {
  return ['-r', rateArg(rate), ...(caps.movieTimescale === false ? [] : ['-movie_timescale', String(MOVIE_TIMESCALE)]), output];
}
