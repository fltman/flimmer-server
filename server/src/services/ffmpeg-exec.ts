import { execFileSync } from 'child_process';
import { closeSync, openSync, readSync } from 'fs';
import { HttpError } from '../lib/http-errors.js';
import { STANDALONE } from '../lib/runtime.js';
import { hdrKindOf, type HdrKind } from '../lib/hdr.js';

/**
 * What ffmpeg and ffprobe may open as INPUT, whatever the file says it is.
 *
 * - `-protocol_whitelist file`: only local files. No `http:`, `tcp:`, `concat:`, `subfile:`,
 *   `data:`, `pipe:` … also when a media file asks for one from the inside.
 * - `-format_whitelist`: only real containers and pictures, each under the name of its own
 *   demuxer (`INPUT_FORMATS`). A file is opened as what its CONTENT is probed to be, so a
 *   playlist under a media name is refused instead of making ffmpeg open what it names.
 *
 * Every input the server gives ffmpeg is a path it resolved itself (lib/own-media.ts,
 * lib/paths.ts); this is the second lock, for the CONTENT of an uploaded file.
 *
 * WHAT IS ON THE LIST: one self-contained file in, its own streams out. The first two groups
 * are what the ffmpeg in the Flimmer app is built with (the app's own
 * ffmpeg build), so they open in local mode too; the last group opens only where the
 * server's own ffmpeg has the demuxer (a full build does). Measured 2026-11-16 on real files:
 * every format the upload routes and the app take
 * opens as before; what no longer opens on a server is what is not named here.
 *
 * WHAT STAYS OFF, AND WHY. A demuxer is dangerous here when the file's CONTENT can make ffmpeg
 * open other files or addresses, or when it turns any file at all into "media":
 *   - lists of other files: `concat` (a script of file names), `hls` (`applehttp`) and `dash`
 *     (playlists), `imf` (a composition that names files), `webm_dash_manifest`;
 *   - descriptions of a connection to make: `sdp`, `rtsp`, `rtp`, `sap`;
 *   - `lavfi` (the content would be a filter graph, and `movie=` in one opens any file) and
 *     every other device. The server's own `-f lavfi` inputs are built by the server and are
 *     not file inputs (`guardedArgs`);
 *   - text that is not media: `ffmetadata`, and the subtitle formats (`srt`, `ass`, `webvtt`,
 *     `tedcaptions` …): nothing here takes a subtitle file;
 *   - what opens ANY file: `tty`, `bin`, `xbin`, `adf`, `idf` (a text or byte file becomes a
 *     picture of its characters, which is a way to read a file as an image), `data`,
 *     `rawvideo` and the raw sample formats (`s16le` …).
 * `image2` IS on the list although it can read a numbered sequence of other files: it does so
 * only from a `%d` or glob pattern in the file NAME, never from the content, and every name
 * ffmpeg is given is one the server made (a random id and an extension; the extension of a
 * client's name cannot carry a pattern's stem, and a name with a pattern but no image
 * extension is not `image2` at all).
 * Everything else that is off is off because nobody has needed it, not because it is known to
 * be dangerous (Sun AU, NUT, WavPack, Monkey's Audio, raw DV, RealMedia, a raw H.264 stream,
 * an animated PNG …). Adding one is adding its demuxer's name here, once it is known to be a single-file
 * container. `test/media-formats.test.ts` holds what opens and what does not, on real files.
 */
export const INPUT_FORMATS = [
  // Film and sound containers the app's ffmpeg reads too.
  'mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'matroska', 'webm', 'avi', 'ogg',
  'wav', 'w64', 'mp3', 'flac', 'aiff', 'aac', 'caf',
  // Pictures.
  'gif', 'image2', 'image2pipe', 'png_pipe', 'jpeg_pipe', 'webp_pipe', 'bmp_pipe', 'tiff_pipe', 'gif_pipe', 'yuv4mpegpipe',
  // Only with a full ffmpeg (a server's own): WMV/WMA, AMR, AC-3, MPEG-TS, MPEG-PS, FLV, MXF.
  'asf', 'amr', 'ac3', 'eac3', 'mpegts', 'mpeg', 'flv', 'mxf',
].join(',');
const INPUT_GUARD = ['-protocol_whitelist', 'file', '-format_whitelist', INPUT_FORMATS];

/**
 * `args` with the input guard on every file input. ffmpeg: before each `-i` (an input the
 * server builds itself with `-f lavfi` is a filter graph, not a file, and is left alone).
 * ffprobe has one input, so the guard goes first. Every ffmpeg/ffprobe run goes through this.
 */
export function guardedArgs(bin: 'ffmpeg' | 'ffprobe', args: Array<string | number>): string[] {
  const list = args.map(String);
  if (bin === 'ffprobe') return [...INPUT_GUARD, ...list];
  const out: string[] = [];
  let inputStart = 0;   // where the options of the input being read begin
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '-i' && i + 1 < list.length) {
      const own = list.slice(inputStart, i);
      const lavfi = own.some((arg, k) => arg === '-f' && own[k + 1] === 'lavfi');
      if (!lavfi) out.push(...INPUT_GUARD);
      out.push(list[i], list[i + 1]);
      i += 1;
      inputStart = i + 1;
    } else {
      out.push(list[i]);
    }
  }
  return out;
}

/**
 * Runs ffmpeg/ffprobe without a shell: arguments are passed as an array, so paths, URLs
 * and numbers from requests or models can't inject shell syntax. Inputs are guarded
 * (`guardedArgs`).
 */
export function runMedia(bin: 'ffmpeg' | 'ffprobe', args: Array<string | number>, timeout: number): Buffer {
  return execFileSync(mediaBinary(bin), guardedArgs(bin, args), { timeout, stdio: 'pipe', maxBuffer: 16 * 1024 * 1024 });
}

/**
 * A media file this server does not open, said so that the person can do something about it:
 * which format the file is, and what to convert it to. 415 `media_format_refused`, with
 * `format` (ffmpeg's name for it, or `unknown` when ffmpeg cannot tell what the file is).
 */
export class MediaFormatRefusedError extends HttpError {
  readonly code = 'media_format_refused';
  constructor(readonly format: string, readonly filename?: string) {
    super(415, `${filename ? `"${filename}"` : 'The file'} ${describeFormat(format)}. Convert it to MP4 or MOV (film), or to WAV, MP3, M4A or FLAC (sound), and add it again.`, 'media_format_refused');
    this.name = 'MediaFormatRefusedError';
  }
}

const FORMAT_NAMES: Record<string, string> = {
  concat: 'an ffmpeg concat script (a list of other files)', hls: 'an HLS playlist (a list of other files)',
  dash: 'a DASH manifest (a list of other files)', sdp: 'an SDP session description', ffmetadata: 'an ffmpeg metadata file',
  au: 'Sun AU sound', nut: 'a NUT file', wv: 'WavPack sound', ape: 'Monkey\'s Audio', tta: 'True Audio', dv: 'raw DV video',
  rm: 'RealMedia', apng: 'an animated PNG', h264: 'a raw H.264 stream', hevc: 'a raw HEVC stream', mpegvideo: 'a raw MPEG video stream',
  srt: 'a subtitle file', ass: 'a subtitle file', webvtt: 'a subtitle file', svg_pipe: 'an SVG drawing', swf: 'a Flash file',
};
function describeFormat(format: string): string {
  // In local mode the reader is the ffmpeg in the Flimmer app, which reads fewer formats.
  const reader = STANDALONE ? 'Flimmer on this Mac' : 'this server';
  if (format === 'unknown') return `is not a film, sound or picture file that ${reader} can read`;
  return `is ${FORMAT_NAMES[format] ?? `in the format "${format}"`}, which ${reader} does not open`;
}

/**
 * Why the guarded ffmpeg will not open `filePath`, or null when it opens (or when there is no
 * ffprobe to ask). ffmpeg's own refusal prints the whitelist, not the file's format; at debug
 * level it first says what the content was probed to be, which is what the person needs to
 * hear. The file is opened no further than that probe, under the same guard as every input.
 */
export function refusedFormat(filePath: string): string | null {
  let stderr: string;
  try {
    runMedia('ffprobe', ['-v', 'debug', '-show_entries', 'format=format_name', '-of', 'csv=p=0', filePath], 15000);
    return null;
  } catch (err) {
    const e = err as { stderr?: Buffer | string; code?: string };
    if (err instanceof NeedsFfmpegError || e.code === 'ENOENT') return null;   // nothing to ask
    stderr = String(e.stderr ?? '');
  }
  const probed = /Format (\S+) probed with size=/.exec(stderr)?.[1];
  if (/Format not on whitelist/.test(stderr) && probed) return probed.split(',')[0];
  return 'unknown';
}

/**
 * The container an uploaded film of a type must really be. All three film types are held to
 * it (`video/quicktime` since 2026-11-16; `video/mp4` and `video/webm` since the change after
 * it: until then those two took any container on the input list, a Matroska file sent as
 * `video/mp4` included). The file is stored under the type's extension and served and played
 * by it, so the bytes must be that kind of file.
 *
 * WHAT IS READ. ffprobe's demuxer name cannot tell the kinds apart: MP4, M4V, 3GP and MOV are
 * all `mov,mp4,m4a,3gp,3g2,mj2`, and Matroska and WebM are both `matroska,webm`. So:
 *  - in the `mov` family, the `major_brand` of the file's `ftyp` box (ffprobe's format tag):
 *    `qt  `, or no `ftyp` at all (QuickTime before 2004 has none), is QuickTime; every other
 *    brand is MP4 (`isom`, `mp42`, `iso5` and `iso6` of a fragmented file, `M4V ` of an
 *    `.m4v`, `3gp4`… of a phone's 3GP: all ISO base media, all played as MP4).
 *  - in the `matroska` family, the DocType of the EBML header, read from the file's first
 *    bytes: `webm` is WebM, anything else (`matroska`) is Matroska. The DocType is what makes
 *    a file WebM, and every WebM writer sets it; the codecs are not asked about, so a WebM
 *    with VP8, VP9 or AV1 and Vorbis or Opus is taken whatever wrote it.
 *
 * THE RULE, by declared type:
 *  - `video/mp4`: the `mov` family. A QuickTime file under this type (a `.mov` renamed to
 *    `.mp4`, which some cameras and screen recorders also write) is TAKEN, AND STORED AS WHAT
 *    IT IS: `.mov`, `video/quicktime` (`storeAs`). Refusing it would refuse a film that every
 *    player opens, over a name; storing it as `.mp4` would serve QuickTime bytes as MP4.
 *  - `video/quicktime`: the `mov` family, as before (an MP4 under this type is stored `.mov`,
 *    as before: AVFoundation reads both, and nothing else plays a `.mov` here).
 *  - `video/webm`: the `matroska` family with the DocType `webm`.
 * Anything else is `film_not_readable` with `reason: 'wrong_container'`, and the message says
 * what the file is.
 */
const FILM_CONTAINERS: Record<string, { family: 'mov' | 'matroska'; says: string }> = {
  'video/mp4': { family: 'mov', says: 'MP4' },
  'video/quicktime': { family: 'mov', says: 'QuickTime (MOV)' },
  'video/webm': { family: 'matroska', says: 'WebM' },
};

const CONTAINER_NAMES: Record<string, string> = {
  avi: 'AVI', asf: 'Windows Media (ASF/WMV)', mpegts: 'an MPEG transport stream', mpeg: 'an MPEG program stream', flv: 'Flash video (FLV)',
  ogg: 'Ogg', wav: 'WAV sound', mp3: 'MP3 sound', flac: 'FLAC sound', aac: 'AAC sound', gif: 'a GIF picture',
};

/** The DocType of a Matroska/WebM file (`webm`, `matroska`), from its EBML header; '' when there is none. */
export function ebmlDocType(filePath: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buffer = Buffer.alloc(128);
    const bytes = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
    if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x1a45dfa3) return '';
    // The header's elements are a few bytes each; DocType is `42 82`, a one-byte length, the name.
    for (let at = 4; at + 3 < bytes.length; at++) {
      if (bytes[at] !== 0x42 || bytes[at + 1] !== 0x82 || (bytes[at + 2] & 0x80) === 0) continue;
      const length = bytes[at + 2] & 0x7f;
      if (length === 0 || length > 16 || at + 3 + length > bytes.length) continue;
      const name = bytes.toString('latin1', at + 3, at + 3 + length).replace(/\0+$/, '');
      if (/^[a-z0-9]+$/.test(name)) return name;
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
  }
}

/** What kind of film file this is, for the rule above and for the message. */
function containerOf(filePath: string, formats: string[], majorBrand: string | undefined): { kind: 'mp4' | 'quicktime' | 'webm' | 'matroska' | 'other'; says: string } {
  if (formats.includes('mov')) {
    const brand = (majorBrand ?? '').trim();
    return brand === '' || brand === 'qt' ? { kind: 'quicktime', says: 'QuickTime (MOV)' } : { kind: 'mp4', says: 'MP4' };
  }
  if (formats.includes('matroska')) {
    return ebmlDocType(filePath) === 'webm' ? { kind: 'webm', says: 'WebM' } : { kind: 'matroska', says: 'Matroska (MKV)' };
  }
  return { kind: 'other', says: CONTAINER_NAMES[formats[0]] ?? `"${formats[0]}"` };
}

export type FilmUnreadable = 'unreadable' | 'no_picture' | 'wrong_container';

/**
 * A file that was uploaded as a film but cannot be used as one: ffmpeg cannot read it at all
 * (cut short, empty, not media), it has no picture (sound only), or it is not the container
 * its type says. 415 `film_not_readable`, with `reason`. This is NOT `media_format_refused`
 * (a real film in a format the server does not open): the answer to that is "convert it",
 * the answer to this is "the file itself is the problem".
 */
export class FilmNotReadableError extends HttpError {
  readonly code = 'film_not_readable';
  constructor(readonly reason: FilmUnreadable, readonly filename?: string, detail = '') {
    const file = filename ? `"${filename}"` : 'The file';
    super(415, {
      unreadable: `${file} could not be read as a film: it is empty, cut short or not a film file. Export or copy it again from where it came, and add it again.`,
      no_picture: `${file} has sound but no picture, so it is not a film. Add it as sound instead, or export it again with its picture.`,
      wrong_container: `${file} is not the kind of film file its name says${detail ? ` (it is ${detail})` : ''}. Export it again as MP4 or MOV, and add it again.`,
    }[reason], 'film_not_readable');
    this.name = 'FilmNotReadableError';
  }
}

/**
 * Checks an uploaded film with ONE guarded ffprobe run, and throws what is wrong with it:
 * `MediaFormatRefusedError` (a format that is not on the list, by name) or
 * `FilmNotReadableError`. Returns what the probe saw; null when there is no ffprobe to ask
 * (local mode without ffmpeg), where the file is taken as before.
 *
 * The probe reads the container's header and stream table, not the film: for an MP4 or MOV
 * that is the `moov` box, wherever in the file it is, so the time does not grow with the
 * file's size (measured 2026-11-16).
 */
export function checkUploadedFilm(filePath: string, mimeType: string, filename?: string): { formats: string[]; videoCodec: string; storeAs: { mimeType: string; extension: string } | null; hdr: HdrKind | null } | null {
  let stdout: string;
  try {
    stdout = runMedia('ffprobe', [
      '-v', 'debug', '-show_entries', 'format=format_name:format_tags=major_brand:stream=codec_type,codec_name,color_transfer:stream_disposition=attached_pic', '-of', 'json', filePath,
    ], 15000).toString();
  } catch (err) {
    const e = err as { stderr?: Buffer | string; code?: string };
    if (err instanceof NeedsFfmpegError || e.code === 'ENOENT') return null;   // nothing to ask
    const stderr = String(e.stderr ?? '');
    const probed = /Format (\S+) probed with size=/.exec(stderr)?.[1];
    if (/Format not on whitelist/.test(stderr) && probed) throw new MediaFormatRefusedError(probed.split(',')[0], filename);
    throw new FilmNotReadableError('unreadable', filename);
  }
  let json: { format?: { format_name?: string; tags?: { major_brand?: string } }; streams?: Array<{ codec_type?: string; codec_name?: string; color_transfer?: string; disposition?: { attached_pic?: number } }> };
  try { json = JSON.parse(stdout); } catch { throw new FilmNotReadableError('unreadable', filename); }
  const formats = (json.format?.format_name ?? '').split(',').filter(Boolean);
  // A cover picture in a sound file is a "video" stream to ffprobe; it is not a film's picture.
  const picture = (json.streams ?? []).find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (formats.length === 0) throw new FilmNotReadableError('unreadable', filename);
  const expected = FILM_CONTAINERS[mimeType];
  let storeAs: { mimeType: string; extension: string } | null = null;
  if (expected) {
    const real = containerOf(filePath, formats, json.format?.tags?.major_brand);
    const fits = expected.family === 'mov' ? real.kind === 'mp4' || real.kind === 'quicktime' : real.kind === 'webm';
    if (!fits) throw new FilmNotReadableError('wrong_container', filename, `${real.says}, sent as ${expected.says}`);
    // QuickTime under the MP4 type: taken, and stored as what it is (the rule above).
    if (mimeType === 'video/mp4' && real.kind === 'quicktime') storeAs = { mimeType: 'video/quicktime', extension: 'mov' };
  }
  if (!picture) throw new FilmNotReadableError('no_picture', filename);
  // HLG or PQ: the asset says so (`metadata.hdr`), and the app tells the user that it is shown
  // and rendered in SDR (lib/hdr.ts).
  return { formats, videoCodec: picture.codec_name ?? '', storeAs, hdr: hdrKindOf(picture.color_transfer) };
}

/**
 * Runs an H.264 encode, and once more with `fallbackArgs` when VideoToolbox refused to open
 * the encoder with constant quality (its software encoder does; see lib/ffmpeg-caps.ts).
 */
export function runEncode(command: { args: Array<string | number>; fallbackArgs: Array<string | number> | null }, timeout: number): Buffer {
  try {
    return runMedia('ffmpeg', command.args, timeout);
  } catch (err) {
    const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '');
    if (!command.fallbackArgs || !isVideoToolboxOpenFailure(stderr)) throw err;
    console.warn('[ffmpeg] VideoToolbox refused constant quality; encoding with a bitrate instead');
    return runMedia('ffmpeg', command.fallbackArgs, timeout);
  }
}

/** Did this ffmpeg run fail because VideoToolbox refused the encoder's settings? */
export function isVideoToolboxOpenFailure(stderr: string): boolean {
  return /videotoolbox/i.test(stderr) && /Error while opening encoder|Error setting bitrate property|Could not open encoder/i.test(stderr);
}

/**
 * In local mode ffmpeg comes with the app (`FFMPEG_PATH`, `FFPROBE_PATH`). When the app did
 * not pass them (a development build without the tools staged), every feature that needs it
 * (render, audio conversion, lip sync, video thumbnails) fails with this typed error instead
 * of trying to run a program that is not there. Clients recognise `code: "needs_ffmpeg"`.
 */
export class NeedsFfmpegError extends HttpError {
  readonly code = 'needs_ffmpeg';
  constructor(feature = 'This feature') {
    super(501, `${feature} needs ffmpeg, and this copy of Flimmer was started without it (FFMPEG_PATH and FFPROBE_PATH are not set). It works when Flimmer is connected to a server.`, 'needs_ffmpeg');
    this.name = 'NeedsFfmpegError';
  }
}

/**
 * The program to run for `ffmpeg`/`ffprobe`: `FFMPEG_PATH`/`FFPROBE_PATH` when set, otherwise
 * the name (found on PATH) in server mode. In local mode without a configured path it throws
 * `NeedsFfmpegError`.
 */
export function mediaBinary(bin: 'ffmpeg' | 'ffprobe', feature?: string): string {
  const configured = process.env[bin === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH']?.trim();
  if (configured) return configured;
  if (STANDALONE) throw new NeedsFfmpegError(feature);
  return bin;
}

/** For routes that want to refuse up front, before any work. */
export function requireFfmpeg(feature: string): void {
  mediaBinary('ffmpeg', feature);
  mediaBinary('ffprobe', feature);
}

export function ffmpegStatus(): { available: boolean; reason?: string } {
  try { requireFfmpeg('ffmpeg'); return { available: true }; } catch { return { available: false, reason: 'needs_ffmpeg' }; }
}

/** A finite number, or throws (used for time/duration arguments). */
export function finite(value: unknown, name: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) throw new Error(`Invalid ${name}`);
  return n;
}
