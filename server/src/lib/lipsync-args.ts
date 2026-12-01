/**
 * The ffmpeg command lines of lip sync's two H.264 encodes (no I/O, so they can be tested).
 * Which encoder they name comes from the ffmpeg at hand (lib/ffmpeg-caps.ts).
 */
import { aacArgs, aacFilmArgs, filmOutputArgs, h264Args, h264FallbackArgs, type AacEncoder, type H264Encoder, type H264Settings } from './ffmpeg-caps.js';
import { audioOutputFilter, clipSoundFilters, filmSamples, frameCutFilters } from './render-filters.js';
import { rateArg, reduceRate, type FrameRate } from './frame-rate.js';

/** A command line, and what to run instead if VideoToolbox refuses constant quality (or null). */
export interface EncodeCommand { args: Array<string | number>; fallbackArgs: Array<string | number> | null }

function command(before: Array<string | number>, encoder: H264Encoder, settings: H264Settings, after: Array<string | number>): EncodeCommand {
  const fallback = h264FallbackArgs(encoder, settings);
  return {
    args: [...before, ...h264Args(encoder, settings), ...after],
    fallbackArgs: fallback ? [...before, ...fallback, ...after] : null,
  };
}

/**
 * Trim (or pad) a video to exactly the visible region: `duration` seconds from `sourceStart`.
 * This is the file sent to the lip sync provider, an intermediate: libx264 `ultrafast`,
 * CRF 23 as before, or VideoToolbox at the matching quality. No sound. At most 1920 on a side.
 * Output seek (`-ss` after `-i`) for frame accuracy; `tpad` holds the last frame when the
 * source is shorter than needed.
 */
export function trimVideoArgs(input: string, sourceStart: number, duration: number, output: string, encoder: H264Encoder): EncodeCommand {
  return command(
    ['-y', '-i', input, ...(sourceStart > 0 ? ['-ss', sourceStart] : []),
      '-vf', "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease,tpad=stop_duration=30:stop_mode=clone",
      '-t', duration],
    encoder, { crf: 23, preset: 'ultrafast' },
    ['-an', output]);
}

/** What the final trim needs to know about the provider's result (`parseClipProbe`). */
export interface ClipProbe {
  /** The picture's frame rate, exact; null when ffprobe gave none that can be used. */
  rate: FrameRate | null;
  hasAudio: boolean;
}

/**
 * From `ffprobe -show_entries stream=codec_type,r_frame_rate,avg_frame_rate -of json`: the
 * first video stream's rate and whether there is sound. The rate is `r_frame_rate` (the
 * rate the file's timestamps are on); when that is absent or not a film rate (above 120:
 * a variable-rate file reports its time base there) the average rate is used instead.
 */
export function parseClipProbe(json: string): ClipProbe {
  let streams: Array<{ codec_type?: string; r_frame_rate?: string; avg_frame_rate?: string }> = [];
  try { streams = JSON.parse(json).streams ?? []; } catch { /* no streams */ }
  const video = streams.find((s) => s.codec_type === 'video');
  const parse = (text: string | undefined): FrameRate | null => {
    const match = /^(\d+)\/(\d+)$/.exec(text ?? '');
    const rate = match ? reduceRate(Number(match[1]), Number(match[2])) : null;
    return rate && rate.num / rate.den >= 1 && rate.num / rate.den <= 120 ? rate : null;
  };
  return { rate: parse(video?.r_frame_rate) ?? parse(video?.avg_frame_rate), hasAudio: streams.some((s) => s.codec_type === 'audio') };
}

/**
 * The frames of a lip-sync clip: the fewest whole frames, at the clip's own rate, that cover
 * the shot. A shot's length is whole frames at the project's rate, so when the clip has the
 * project's rate (the usual case) this is the shot's length exactly; when it has another
 * rate the clip is less than one of its own frames longer than the shot, never shorter (the
 * render cuts it to the shot's frames either way).
 */
export function lipsyncFrames(shotDuration: number, rate: FrameRate): number {
  return Math.max(1, Math.ceil(shotDuration * rate.num / rate.den - 1e-6));
}

/**
 * Cut the provider's result to the shot's length: the finished clip, so libx264 `fast`,
 * CRF 18 as before, or VideoToolbox at the matching quality, with AAC at 192 kbit/s.
 *
 * The right length (`clip` known): the picture is `lipsyncFrames` frames at the clip's own
 * rate, and the sound is exactly those frames in 48 kHz samples (`filmSamples`), so the sound
 * ends on the sample where the picture ends, the same as in a rendered film and with the
 * render's own parts: the picture is cut by frame number and holds its last frame when the
 * provider returned too few; the sound is resampled to 48 kHz stereo, laid over silence of
 * exactly that length and cut by sample number; the AAC track is ended on that sample
 * (`aacFilmArgs`), with the movie timescale that holds it (`filmOutputArgs`). An ffmpeg older
 * than 5.1 (`caps.exactEnd`/`movieTimescale` false) gets the same graph without those
 * arguments, and its AAC track may run up to one AAC frame past the picture.
 *
 * Before, this was `-t <seconds>`: every frame that starts before that time (one frame too
 * many when the time was not on a frame), the sound cut at that time, and with `aac_at` the
 * track 288 to 926 samples (up to 21 ms) longer still (measured; see docs/STANDALONE.md).
 * That command line is still what a clip gets whose frame rate could not be read.
 */
export function finalTrimArgs(input: string, shotDuration: number, output: string, h264: H264Encoder, aac: AacEncoder,
  clip: ClipProbe = { rate: null, hasAudio: true }, caps: { exactEnd?: boolean; movieTimescale?: boolean } = {}): EncodeCommand {
  const rate = clip.rate;
  if (!rate) return command(['-y', '-i', input, '-t', shotDuration], h264, { crf: 18, preset: 'fast' }, [...aacArgs(aac, 192), output]);
  const frames = lipsyncFrames(shotDuration, rate);
  const samples = filmSamples(frames, rate);
  const graph = [`[0:v]setpts=PTS-STARTPTS,fps=${rateArg(rate)},${frameCutFilters(frames, true).join(',')}[vout]`];
  if (clip.hasAudio) {
    graph.push(`[0:a]${clipSoundFilters(0, samples, 0, 1).join(',')}[sound]`, audioOutputFilter(['[sound]'], samples));
  }
  return command(
    ['-y', '-i', input, '-filter_complex', graph.join(';\n'), '-map', '[vout]', ...(clip.hasAudio ? ['-map', '[aout]'] : [])],
    h264, { crf: 18, preset: 'fast', fps: rate.num / rate.den },
    [...(clip.hasAudio ? aacFilmArgs(aac, 192, samples, caps) : []), ...filmOutputArgs(rate, caps, output)]);
}
