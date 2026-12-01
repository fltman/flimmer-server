/**
 * HDR video in an SDR film: what a clip's colour tags say, and the scale filter that brings
 * every picture of a render (and a video's thumbnail) to SDR, BT.709, with the tags to match.
 *
 * WHY. A newer iPhone films HDR (HLG, under Dolby Vision 8.4), and an HDR10 file is PQ. Both
 * are 10-bit BT.2020. The render used to take such a clip's code values as if they were SDR:
 * the film looked flat and pale, and the output carried no colour tags at all.
 *
 * HOW (the ffmpeg at hand decides nothing else). The ffmpeg the Flimmer app bundles has no
 * `zscale`, `tonemap`, `colorspace` or `lut3d` (the app's own ffmpeg build
 * enables `scale` and a dozen others), and the server's own ffmpeg may have no zimg either
 * (Homebrew's 8.0.1 has `tonemap` and `colorspace` but not `zscale`, which `tonemap` needs to
 * get linear light). Both have ffmpeg 8's `scale` with colour management: `in_`/`out_primaries`,
 * `in_`/`out_transfer` and swscale's `intent`. With `intent=perceptual` swscale tone-maps
 * (and gamut-maps) HDR to the output's range; that is the method here, the same in every
 * build that has it, so the render, the server's thumbnail and the helper process in local
 * mode give the same picture. Measured on the test clip (test/fixtures/hdr/): ffmpeg 8.0.1
 * and 8.1.3 gave the same bytes.
 *   - HLG is taken at its nominal 1000-nit peak; reference white (75 % signal) lands at about
 *     175 of 255, the peak at 255.
 *   - PQ follows the file's mastering display (its maximum luminance; MaxCLL is not read);
 *     without one swscale assumes 10 000 nits, and the picture is darker.
 * The app's preview copies this mapping exactly: its lookup cubes are made from this filter
 * by a script in the app repository.
 *
 * An ffmpeg without colour management (older than 8) renders as before, untouched, but the
 * matrix and the tags are still BT.709 (`toneMap: false` in lib/ffmpeg-caps.ts).
 *
 * SDR PICTURES ARE CONVERTED TOO, to BT.709's matrix: a still (RGB) went to YUV with BT.601's
 * coefficients, in a file without tags that every player reads as BT.709, so reds came out
 * too warm. A video whose matrix is not tagged is read as a player reads it: BT.709 from 720
 * lines up, BT.601 below.
 */

export type HdrKind = 'hlg' | 'pq';

/** A video stream's colour as ffprobe reports it (`unknown`/absent: null). */
export interface VideoColor {
  /** ffmpeg's name: `bt709`, `arib-std-b67`, `smpte2084` … */
  transfer: string | null;
  primaries: string | null;
  /** ffmpeg's name for the matrix: `bt709`, `bt2020nc`, `smpte170m` … */
  matrix: string | null;
  /** `tv` (limited) or `pc` (full). */
  range: 'tv' | 'pc' | null;
  height: number | null;
  /** HLG or PQ; null for SDR. */
  hdr: HdrKind | null;
  /** PQ's mastering display, nits (the file's own metadata); null when it has none. */
  masteringPeak: number | null;
}

/** The transfer function's name → HLG, PQ or null (SDR). */
export function hdrKindOf(transfer: string | null | undefined): HdrKind | null {
  if (transfer === 'arib-std-b67') return 'hlg';
  if (transfer === 'smpte2084') return 'pq';
  return null;
}

const known = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text !== 'unknown' && text !== 'unspecified' && text !== 'reserved' ? text : null;
};

/** A fraction as ffprobe writes it (`10000000/10000`) or a number. */
function ratio(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const [n, d] = value.split('/').map(Number);
  if (!Number.isFinite(n)) return null;
  const v = d === undefined ? n : (d ? n / d : NaN);
  return Number.isFinite(v) ? v : null;
}

/**
 * One stream of `ffprobe -show_entries stream=color_transfer,color_primaries,color_space,
 * color_range,height:stream_side_data` (JSON) → `VideoColor`. The stream's side data (or a
 * first frame's) may hold the mastering display.
 */
export function parseVideoColor(stream: Record<string, unknown> | undefined, frameSideData?: unknown[]): VideoColor {
  const s = stream ?? {};
  const transfer = known(s.color_transfer);
  const range = known(s.color_range);
  const sides = [...(Array.isArray(s.side_data_list) ? s.side_data_list : []), ...(frameSideData ?? [])] as Array<Record<string, unknown>>;
  const mastering = sides.find((d) => /mastering display/i.test(String(d.side_data_type ?? '')));
  const peak = mastering ? ratio(mastering.max_luminance) : null;
  return {
    transfer,
    primaries: known(s.color_primaries),
    matrix: known(s.color_space),
    range: range === 'tv' || range === 'pc' ? range : null,
    height: typeof s.height === 'number' && s.height > 0 ? s.height : null,
    hdr: hdrKindOf(transfer),
    masteringPeak: peak && peak > 0 ? Math.round(peak) : null,
  };
}

/** The matrix names `scale` takes for its `in_color_matrix` (ffprobe's `bt2020nc` is `bt2020` there). */
const SCALE_MATRICES = new Set(['bt601', 'bt470', 'smpte170m', 'bt470bg', 'bt709', 'fcc', 'smpte240m', 'bt2020', 'bt2020nc']);

/** A video's matrix as a player reads it: its own tag, else BT.709 from 720 lines up and BT.601 below. */
export function inputMatrix(color: VideoColor | null): string {
  const tagged = color?.matrix;
  if (tagged && SCALE_MATRICES.has(tagged)) return tagged === 'bt2020nc' ? 'bt2020' : tagged;
  if (color?.hdr) return 'bt2020';
  return (color?.height ?? 1080) >= 720 ? 'bt709' : 'smpte170m';
}

/**
 * The colour part of the `scale` filter's options for one picture. With `managed` (ffmpeg 8's
 * colour-managed `scale`, lib/ffmpeg-caps.ts `toneMap`):
 *   - `kind: 'still'` (an image or black): RGB or a JPEG's YUV, to BT.709's matrix;
 *   - `kind: 'video'`, SDR: read with its own matrix (or a player's guess), to BT.709's;
 *   - `kind: 'video'`, HLG or PQ: from BT.2020 and its transfer, tone-mapped to BT.709
 *     (`intent=perceptual`).
 * An SDR picture's primaries and transfer are TAKEN as BT.709 (`in_` = `out_`: nothing is
 * converted, as before) and written as BT.709 on every frame. ffmpeg 8 tags the file from
 * its frames, not from `-color_primaries` (measured: the option alone left the file's
 * primaries and transfer `unknown`), so the frames must say it.
 * Without `managed` (an older ffmpeg) only the matrix is converted, and the file's tags come
 * from `SDR_TAGS`, which such an ffmpeg honours.
 * `range` is the output's: `tv` for a film, `pc` for a thumbnail (a PNG is full range).
 */
export function sdrColorOptions(kind: 'still' | 'video', color: VideoColor | null, managed: boolean, range: 'tv' | 'pc' = 'tv'): string {
  const out = `out_color_matrix=bt709:out_range=${range}`;
  const sdr = managed ? ['in_primaries=bt709', 'in_transfer=bt709'] : [];
  const tagged = managed ? ['out_primaries=bt709', 'out_transfer=bt709'] : [];
  if (kind === 'still') return [...sdr, ...tagged, out].join(':');
  const input = [`in_color_matrix=${inputMatrix(color)}`, `in_range=${color?.range ?? 'tv'}`];
  if (color?.hdr && managed) {
    return [`in_primaries=${color.primaries ?? 'bt2020'}`, `in_transfer=${color.transfer}`, ...input, ...tagged, out, 'intent=perceptual'].join(':');
  }
  return [...sdr, ...input, ...tagged, out].join(':');
}

/** The output's colour tags: BT.709 primaries, transfer and matrix, limited range. */
export const SDR_TAGS: readonly string[] = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];

/** ffprobe's arguments for a video's colour (the first video stream; one frame's side data for PQ's mastering display). */
export const COLOR_PROBE_ARGS: readonly string[] = [
  '-v', 'error', '-select_streams', 'v:0',
  '-show_entries', 'stream=color_transfer,color_primaries,color_space,color_range,height:stream_side_data:frame_side_data',
  '-read_intervals', '%+#1', '-show_frames', '-of', 'json',
];

/** ffprobe's JSON for `COLOR_PROBE_ARGS` → the video's colour (null when there is no video stream). */
export function colorFromProbe(json: string): VideoColor | null {
  let parsed: { streams?: Array<Record<string, unknown>>; frames?: Array<{ side_data_list?: unknown[] }> };
  try { parsed = JSON.parse(json); } catch { return null; }
  const stream = parsed.streams?.[0];
  if (!stream) return null;
  return parseVideoColor(stream, parsed.frames?.[0]?.side_data_list ?? []);
}

/** What the asset's metadata says about an HDR video (`metadata.hdr`), or nothing for SDR. */
export function hdrMetadata(color: VideoColor | null): { hdr: HdrKind } | Record<string, never> {
  return color?.hdr ? { hdr: color.hdr } : {};
}
