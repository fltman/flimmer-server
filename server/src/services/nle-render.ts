import { isVideoToolboxOpenFailure, mediaBinary, guardedArgs, refusedFormat, MediaFormatRefusedError } from './ffmpeg-exec.js';
import { spawn } from 'child_process';
import { mkdirSync } from 'fs';
import { basename, join } from 'path';
import { audioOutputFilter, audioTrackFilters, clipSoundFilters, filmSamples, frameCutFilters, MIX_SAMPLE_RATE, sec, segmentFrames } from '../lib/render-filters.js';
import { frameSeconds, rateArg, type FrameRate } from '../lib/frame-rate.js';
import { uploadsDir } from '../lib/paths.js';
import { sdrColorOptions, SDR_TAGS, type VideoColor } from '../lib/hdr.js';
import { aacEncoder, aacFilmArgs, ffmpegCaps, filmOutputArgs, h264Args, h264Encoder, h264FallbackArgs,
  type AacEncoder, type H264Encoder, type H264Settings } from '../lib/ffmpeg-caps.js';

export { aacEndArgs, audioOutputFilter, audioTrackFilters, filmSamples, fitFades, mixClips, segmentFrames } from '../lib/render-filters.js';

const OUTPUT_DIR = uploadsDir('generated');
mkdirSync(OUTPUT_DIR, { recursive: true });

/**
 * Probe a media file for the presence of audio streams. Used before building
 * the ffmpeg filter graph: we can only reference `[i:a]` if the input actually
 * has an audio stream, otherwise the filter parse fails.
 */
export function hasAudioStream(filePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn(mediaBinary('ffprobe'), guardedArgs('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a',
      '-show_entries', 'stream=codec_type',
      '-of', 'default=nw=1:nk=1',
      filePath,
    ]));
    let output = '';
    proc.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    proc.on('close', () => resolve(output.trim().length > 0));
    proc.on('error', () => resolve(false));
  });
}

export interface RenderSegment {
  /** Unused for `black` (a shot without a picture keeps its place as black). */
  sourcePath: string;
  type: 'image' | 'video' | 'black';
  duration: number; // seconds (length of segment on the output timeline)
  /** For video: slip-edit start offset within the source file. Default 0. */
  sourceStart?: number;
  /** For video: whether this video file has an embedded audio stream that
   * should be mixed into the output. When true, the video's audio is
   * extracted, trimmed to match this segment, delayed to its timeline
   * position, and included in the audio mix. */
  includeVideoAudio?: boolean;
  /** Volume multiplier for embedded video audio. Default 1.0. */
  videoAudioVolume?: number;
  /** For video: its colour tags (`probeVideoColor`). HLG and PQ are tone-mapped to SDR (lib/hdr.ts). */
  color?: VideoColor | null;
}

export interface RenderAudioTrack {
  sourcePath: string;
  startTime: number;   // trim start within the audio file
  endTime: number;     // trim end within the audio file
  timelineOffset: number; // when on the timeline it starts (seconds)
  volume: number;      // 0-1
  fadeIn?: number;     // seconds, fade from 0 to volume at clip start
  fadeOut?: number;    // seconds, fade from volume to 0 at clip end
}

export interface RenderManifest {
  width: number;
  height: number;
  /** The film's frame rate, exact (24000/1001 for 23.976): ffmpeg gets it as a rational. */
  rate: FrameRate;
  codec: 'h264' | 'prores422' | 'prores4444';
  videoBitrate?: number; // Mbps, null = CRF mode
  audioCodec?: 'aac' | 'pcm';
  audioBitrate?: number; // kbps
  segments: RenderSegment[];
  audioTracks: RenderAudioTrack[];
}

export type ProgressCallback = (progress: number) => void;



/** The encoders a render uses; null where the ffmpeg at hand has none (see lib/ffmpeg-caps.ts). */
export interface RenderEncoders {
  h264: H264Encoder | null;
  aac: AacEncoder | null;
  /** This ffmpeg can end an AAC track on the film's last sample (default: yes). */
  exactEnd?: boolean;
  /** This ffmpeg's muxer takes `-movie_timescale` (default: yes). */
  movieTimescale?: boolean;
  /** This ffmpeg's `scale` can tone-map HDR to SDR (default: yes; lib/hdr.ts). */
  toneMap?: boolean;
}

export interface RenderPlan {
  /** Everything up to and including the stream maps: inputs and the filter graph. */
  graphArgs: string[];
  /** The codec arguments (video, then audio). */
  codecArgs: string[];
  /** What to use instead of `codecArgs` when VideoToolbox refuses constant quality; else null. */
  fallbackCodecArgs: string[] | null;
  /** `-r <rate> -movie_timescale <n> <output>`. */
  outputArgs: string[];
  /** `graphArgs + codecArgs + outputArgs`: the ffmpeg command line. */
  args: string[];
  /** The same with `fallbackCodecArgs`, or null. */
  fallbackArgs: string[] | null;
  filterComplex: string;
  totalDuration: number;
  /** The film's length in 48 kHz sample frames: the sound is exactly this long. */
  totalSamples: number;
  hasAudio: boolean;
}

/** libx264's settings for a finished film, and their VideoToolbox counterparts (`h264Args`). */
function filmSettings(manifest: RenderManifest): H264Settings {
  return {
    crf: 18, preset: 'medium', bitrateMbps: manifest.videoBitrate || undefined,
    fps: manifest.rate.num / manifest.rate.den, width: manifest.width, height: manifest.height,
  };
}

/**
 * The ffmpeg command line for a render (no I/O).
 *
 * Builds a complex filter graph:
 * 1. Each segment scaled/padded to target resolution
 * 2. All video segments concatenated
 * 3. Audio tracks trimmed, delayed, volume-adjusted, and mixed
 *
 * Throws `MissingEncoderError` when the manifest asks for H.264 or AAC and `encoders` has none.
 */
export function buildRenderPlan(manifest: RenderManifest, outputPath: string, encoders: RenderEncoders): RenderPlan {
  const { width, height, rate, segments, audioTracks } = manifest;
  const fps = rateArg(rate);

  if (segments.length === 0) {
    throw new Error('No segments to render');
  }

  // Whole frames per segment, placed by cumulative rounding (no drift on long timelines).
  const frames = segmentFrames(segments.map((s) => s.duration), rate);
  const totalFrames = frames.length > 0 ? frames[frames.length - 1].startFrame + frames[frames.length - 1].frames : 0;
  const totalDuration = frameSeconds(totalFrames, rate);
  // The film's length in 48 kHz samples: where the sound is cut, to the sample.
  const totalSamples = filmSamples(totalFrames, rate);

  // Build ffmpeg args
  const args: string[] = ['-y']; // overwrite output
  const filterParts: string[] = [];
  const inputIdx: number[] = [];

  // Add inputs for each segment (stills and black run one frame longer than needed; the
  // filter cuts them to the exact frame count).
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const seconds = String(frameSeconds(frames[i].frames + 1, rate));
    if (seg.type === 'image') {
      args.push('-loop', '1', '-framerate', fps, '-t', seconds, '-i', seg.sourcePath);
    } else if (seg.type === 'black') {
      args.push('-f', 'lavfi', '-t', seconds, '-i', `color=c=black:s=${width}x${height}:r=${fps}`);
    } else {
      args.push('-i', seg.sourcePath);
    }
    inputIdx.push(i);
  }

  // Add inputs for each audio track
  const audioInputStart = segments.length;
  for (let i = 0; i < audioTracks.length; i++) {
    args.push('-i', audioTracks[i].sourcePath);
  }

  // Build video filter for each segment
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const filters: string[] = [];

    if (seg.type === 'video') {
      // Start where the slip edit says (or at 0); the frame cut below ends it.
      const srcStart = seg.sourceStart ?? 0;
      if (srcStart > 0) filters.push(`trim=start=${sec(srcStart)}`);
      filters.push('setpts=PTS-STARTPTS');
    }

    // Scale and pad to target resolution, preserving aspect ratio; to SDR BT.709 on the way
    // (an HLG or PQ video tone-mapped, every other picture to BT.709's matrix: lib/hdr.ts).
    const color = sdrColorOptions(seg.type === 'video' ? 'video' : 'still', seg.color ?? null, encoders.toneMap !== false);
    filters.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease:${color}`);
    filters.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`);
    filters.push(`setsar=1`);
    filters.push(`fps=${fps}`);
    // A video shorter than its place holds its last frame instead of shortening the film.
    filters.push(...frameCutFilters(frames[i].frames, seg.type === 'video'));
    filters.push(`format=yuv420p`);

    filterParts.push(`[${i}:v]${filters.join(',')}[v${i}]`);
  }

  // Concat video segments
  const concatInputs = segments.map((_, i) => `[v${i}]`).join('');
  filterParts.push(`${concatInputs}concat=n=${segments.length}:v=1:a=0[vout]`);

  // Build audio filter chain. We collect labels from TWO sources:
  //   1. Explicit audio tracks (uploaded WAV/MP3, may have trim/fade)
  //   2. Video-segment embedded audio (clip audio from video files)
  // All labels are then mixed together.
  const audioLabels: string[] = [];

  // 1. Explicit audio tracks
  for (let i = 0; i < audioTracks.length; i++) {
    const inputI = audioInputStart + i;
    const label = `a${i}`;
    // Fades are applied in clip-local time (post-trim, pre-delay)
    filterParts.push(`[${inputI}:a]${audioTrackFilters(audioTracks[i]).join(',')}[${label}]`);
    audioLabels.push(`[${label}]`);
  }

  // 2. Embedded audio from video segments
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.type !== 'video' || !seg.includeVideoAudio) continue;

    // In samples at the mix's rate (`clipSoundFilters` says why). Two rendered films joined
    // in a new render met with a gap or an overlap of up to 24 samples when it was milliseconds.
    const startSample = Math.round((seg.sourceStart ?? 0) * MIX_SAMPLE_RATE);
    const lengthSamples = filmSamples(frames[i].startFrame + frames[i].frames, rate) - filmSamples(frames[i].startFrame, rate);
    const delaySamples = filmSamples(frames[i].startFrame, rate);
    const label = `va${i}`;
    const aFilters = clipSoundFilters(startSample, lengthSamples, delaySamples, seg.videoAudioVolume ?? 1);

    // Use the same input index as the video segment. The ? makes the audio
    // stream optional so ffmpeg doesn't crash on videos without audio.
    filterParts.push(`[${i}:a]${aFilters.join(',')}[${label}]`);
    audioLabels.push(`[${label}]`);
  }

  const hasAudioOut = audioLabels.length > 0;

  if (hasAudioOut) {
    // Mixed, then padded with silence (or cut) to the film's exact length, in samples.
    filterParts.push(audioOutputFilter(audioLabels, totalSamples));
  }

  // Add filter_complex
  args.push('-filter_complex', filterParts.join(';\n'));

  // Map outputs
  args.push('-map', '[vout]');
  if (hasAudioOut) {
    args.push('-map', '[aout]');
  }

  // Video codec settings. H.264 goes to the encoder this ffmpeg has (libx264, or the
  // system's through VideoToolbox); ProRes is ffmpeg's own prores_ks either way.
  const videoArgs: string[] = [];
  let fallbackVideoArgs: string[] | null = null;
  if (manifest.codec === 'h264') {
    const encoder = h264Encoder(encoders);
    videoArgs.push(...h264Args(encoder, filmSettings(manifest)));
    fallbackVideoArgs = h264FallbackArgs(encoder, filmSettings(manifest));
  } else if (manifest.codec === 'prores422') {
    videoArgs.push('-c:v', 'prores_ks', '-profile:v', '2', '-pix_fmt', 'yuv422p10le');
  } else if (manifest.codec === 'prores4444') {
    videoArgs.push('-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le');
  }
  // The picture is SDR, BT.709 (the filters above made it so), and the file says so.
  videoArgs.push(...SDR_TAGS);
  if (fallbackVideoArgs) fallbackVideoArgs.push(...SDR_TAGS);

  // Audio codec (needed whenever the output has an audio track — explicit
  // or embedded video audio)
  const audioArgs: string[] = [];
  if (hasAudioOut) {
    const audioCodec = manifest.audioCodec || 'aac';
    if (audioCodec === 'pcm') {
      audioArgs.push('-c:a', 'pcm_s16le');
    } else {
      const encoder = aacEncoder(encoders);
      // The track ends at the film's last sample, whatever the encoder says about its padding.
      audioArgs.push(...aacFilmArgs(encoder, manifest.audioBitrate || 192, totalSamples, encoders));
    }
  }

  // FPS and output
  // The movie timescale holds a sample and a frame exactly (see MOVIE_TIMESCALE).
  const outputArgs = filmOutputArgs(rate, encoders, outputPath);
  const codecArgs = [...videoArgs, ...audioArgs];
  const fallbackCodecArgs = fallbackVideoArgs ? [...fallbackVideoArgs, ...audioArgs] : null;
  return {
    graphArgs: args,
    codecArgs,
    fallbackCodecArgs,
    outputArgs,
    args: [...args, ...codecArgs, ...outputArgs],
    fallbackArgs: fallbackCodecArgs ? [...args, ...fallbackCodecArgs, ...outputArgs] : null,
    filterComplex: filterParts.join(';\n'),
    totalDuration,
    totalSamples,
    hasAudio: hasAudioOut,
  };
}

/** Throws `MissingEncoderError` if this ffmpeg cannot encode what the render asks for. */
export function requireRenderEncoders(codec: RenderManifest['codec'], audioCodec: RenderManifest['audioCodec'], hasAudio = true): void {
  const caps = ffmpegCaps();
  if (codec === 'h264') h264Encoder(caps);
  if (hasAudio && (audioCodec || 'aac') === 'aac') aacEncoder(caps);
}

/**
 * Render an NLE timeline to a video file using ffmpeg (`buildRenderPlan` is the command line).
 * When VideoToolbox refuses constant quality (its software encoder does), the render runs
 * once more with a bitrate instead.
 */
export async function renderTimeline(
  manifest: RenderManifest,
  outputPath: string,
  onProgress?: ProgressCallback,
): Promise<void> {
  const { segments, audioTracks } = manifest;
  const caps = ffmpegCaps();
  const plan = buildRenderPlan(manifest, outputPath, caps);
  const { totalDuration } = plan;

  const videoAudioCount = segments.filter((s) => s.type === 'video' && s.includeVideoAudio).length;
  const hdrCount = segments.filter((s) => s.type === 'video' && s.color?.hdr).length;
  console.log(
    '[NLE Render] Starting ffmpeg with', segments.length, 'segments,',
    audioTracks.length, 'audio tracks,',
    videoAudioCount, 'video-audio streams,',
    hdrCount, hdrCount > 0 && caps.toneMap === false ? 'HDR segments NOT tone-mapped (this ffmpeg has no colour management);' : 'HDR segments;',
    'encoders:', plan.codecArgs.filter((_, i, all) => all[i - 1] === '-c:v' || all[i - 1] === '-c:a').join(' + '),
  );
  console.log('[NLE Render] filter_complex:\n' + plan.filterComplex);

  try {
    await runRender(plan.args, totalDuration, onProgress);
  } catch (err) {
    if (!plan.fallbackArgs || !isVideoToolboxOpenFailure((err as { stderr?: string }).stderr ?? '')) throw err;
    console.warn('[NLE Render] VideoToolbox refused constant quality; rendering with a bitrate instead');
    await runRender(plan.fallbackArgs, totalDuration, onProgress);
  }
}

function runRender(args: string[], totalDuration: number, onProgress?: ProgressCallback): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const proc = spawn(mediaBinary('ffmpeg', 'Rendering'), guardedArgs('ffmpeg', args), { stdio: ['ignore', 'pipe', 'pipe'] });

    let stderr = '';

    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;

      // Parse progress from ffmpeg stderr: "time=00:01:23.45"
      const timeMatch = text.match(/time=(\d+):(\d+):(\d+)\.(\d+)/);
      if (timeMatch && onProgress && totalDuration > 0) {
        const hours = parseInt(timeMatch[1]);
        const mins = parseInt(timeMatch[2]);
        const secs = parseInt(timeMatch[3]);
        const frac = parseInt(timeMatch[4]) / 100;
        const currentSec = hours * 3600 + mins * 60 + secs + frac;
        const pct = Math.min(99, Math.round((currentSec / totalDuration) * 100));
        onProgress(pct);
      }
    });

    proc.on('close', (code) => {
      if (code === 0) {
        onProgress?.(100);
        resolve();
      } else {
        // An input in a format that is not on the list (services/ffmpeg-exec.ts): say which
        // file and which format, instead of ffmpeg's own words, which print the list.
        const unopened = /Error opening input file (.+)\.\r?\n/.exec(stderr)?.[1];
        if (unopened && /Format not on whitelist/.test(stderr)) {
          const format = refusedFormat(unopened);
          if (format && format !== 'unknown') { reject(new MediaFormatRefusedError(format, basename(unopened))); return; }
        }
        // Extract last few lines for error context
        const lastLines = stderr.split('\n').slice(-10).join('\n');
        reject(Object.assign(new Error(`ffmpeg exited with code ${code}:\n${lastLines}`), { stderr }));
      }
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn ffmpeg: ${err.message}`));
    });
  });
}
