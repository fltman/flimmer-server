/** Pure helpers for the NLE render's ffmpeg filter graph (no I/O, so they can be tested). */
import { asRate, framesAt, type FrameRate } from './frame-rate.js';

/** What the audio filter chain needs to know about a track (see `RenderAudioTrack`). */
export interface AudioTrackTiming {
  startTime: number;
  endTime: number;
  timelineOffset: number;
  volume: number;
  fadeIn?: number;
  fadeOut?: number;
}

/**
 * Fades as they are heard: when fade-in and fade-out together are longer than the clip
 * (a short or trimmed clip) both shrink in proportion, so the fade-in ends where the
 * fade-out begins. Same rule as the native app's preview (`AudioTrack.effectiveFades`).
 */
export function fitFades(fadeIn: number, fadeOut: number, length: number): { fadeIn: number; fadeOut: number } {
  if (!(length > 0)) return { fadeIn: 0, fadeOut: 0 };
  let fi = Math.max(0, fadeIn || 0);
  let fo = Math.max(0, fadeOut || 0);
  const sum = fi + fo;
  if (sum > length) {
    fi = (fi * length) / sum;
    fo = length - fi;
  }
  return { fadeIn: fi, fadeOut: fo };
}

/** Seconds with at most millisecond precision, as ffmpeg filter arguments. */
export function sec(v: number): string {
  return String(Math.round(v * 1000) / 1000);
}

/**
 * The filter chain for one audio track: trim to the audible part, fades in clip time,
 * delay to its place on the timeline, then volume.
 */
export function audioTrackFilters(at: AudioTrackTiming): string[] {
  const trimDuration = Math.max(0, at.endTime - at.startTime);
  const delayMs = Math.round(at.timelineOffset * 1000);
  const { fadeIn, fadeOut } = fitFades(at.fadeIn ?? 0, at.fadeOut ?? 0, trimDuration);
  const f: string[] = [];
  f.push(`atrim=start=${sec(at.startTime)}:end=${sec(at.endTime)}`);
  f.push('asetpts=PTS-STARTPTS');
  if (fadeIn > 0) f.push(`afade=t=in:st=0:d=${sec(fadeIn)}`);
  if (fadeOut > 0) f.push(`afade=t=out:st=${sec(Math.max(0, trimDuration - fadeOut))}:d=${sec(fadeOut)}`);
  if (delayMs > 0) f.push(`adelay=${delayMs}|${delayMs}`);
  f.push(`volume=${at.volume}`);
  return f;
}

/**
 * Whole frames for each segment. Each cut lands on the frame nearest its exact time on the
 * timeline (cumulative rounding), so durations that are not whole frames never add up to
 * drift: the picture stays within half a frame of the audio, however long the film.
 * `rate` is exact (`24000/1001` for 23.976; a whole number means that many per second).
 */
export function segmentFrames(durations: number[], rate: FrameRate | number): { startFrame: number; frames: number }[] {
  const r = asRate(rate);
  const out: { startFrame: number; frames: number }[] = [];
  let t = 0;
  for (const d of durations) {
    const startFrame = framesAt(t, r);
    t += Math.max(0, d);
    const endFrame = framesAt(t, r);
    out.push({ startFrame, frames: Math.max(1, endFrame - startFrame) });
  }
  return out;
}

/** An audio clip as stored (the parts of `getAudioTracks` the mix needs). */
export interface MixClip {
  id: string;
  url: string;
  startTime: number;
  endTime: number;
  timelineOffset: number;
  linkedShotId?: string | null;
  clipRelativeOffset?: number | null;
  volume?: number | null;
  fadeIn?: number | null;
  fadeOut?: number | null;
  trackId?: string | null;
  /** Silenced with the clip's own flag (a sibling take's original): left out of the mix. */
  muted?: boolean | null;
}

/** A timeline track's shared settings. Solo is per user and preview-only: there is none here. */
export interface MixTrack {
  id: string;
  muted: boolean;
  volume: number;
}

/** What the client sends per clip (`muted` keeps clips of other stories out of this film). */
export interface ClientMixClip {
  id: string;
  timelineOffset?: number;
  volume?: number;
  muted?: boolean;
}

export interface MixedClip extends AudioTrackTiming {
  id: string;
  sourcePath: string;
}

/**
 * The clips the render mixes and how loud: clips of a muted track and muted clips (the clip's
 * own flag) are left out, a track's
 * volume multiplies its clips' volume, clips the client mutes are left out, and clips linked
 * to a shot follow the shot (and are left out when the shot is not in this render).
 */
export function mixClips(opts: {
  clips: MixClip[];
  tracks: MixTrack[];
  client?: ClientMixClip[];
  shotStarts: Map<string, number>;
  resolvePath: (url: string) => string | null;
}): MixedClip[] {
  const tracks = new Map(opts.tracks.map((t) => [t.id, t]));
  const client = new Map((opts.client ?? []).map((c) => [c.id, c]));
  const out: MixedClip[] = [];
  for (const clip of opts.clips) {
    const sent = client.get(clip.id);
    if (sent?.muted) continue;
    if (clip.muted) continue;
    const track = clip.trackId ? tracks.get(clip.trackId) : undefined;
    if (track?.muted) continue;
    const sourcePath = opts.resolvePath(clip.url);
    if (!sourcePath) continue;
    let offset = sent?.timelineOffset ?? clip.timelineOffset ?? 0;
    if (clip.linkedShotId) {
      const shotStart = opts.shotStarts.get(clip.linkedShotId);
      if (shotStart === undefined) continue; // its shot is not in this render
      offset = shotStart + (clip.clipRelativeOffset ?? 0);
    }
    const clipVolume = Math.min(Math.max(sent?.volume ?? clip.volume ?? 1, 0), 1);
    const trackVolume = Math.min(Math.max(track?.volume ?? 1, 0), 1);
    out.push({
      id: clip.id,
      sourcePath,
      startTime: clip.startTime,
      endTime: clip.endTime,
      timelineOffset: offset,
      volume: Math.round(clipVolume * trackVolume * 10000) / 10000,
      fadeIn: clip.fadeIn ?? 0,
      fadeOut: clip.fadeOut ?? 0,
    });
  }
  return out;
}

/** The film's sound: 48 kHz stereo, whatever the clips are. */
export const MIX_SAMPLE_RATE = 48000;

/**
 * The end of a picture's filter chain: exactly `frames` frames, starting at 0. With `hold`
 * a source that is shorter holds its last frame instead of shortening the output (a video
 * shorter than its place in the film; a lip-sync result shorter than its shot).
 */
export function frameCutFilters(frames: number, hold: boolean): string[] {
  return [...(hold ? ['tpad=stop_mode=clone:stop=-1'] : []), `trim=end_frame=${Math.max(1, Math.round(frames))}`, 'setpts=PTS-STARTPTS'];
}

/**
 * A clip's own sound as the mix takes it: resampled to the mix's rate, cut to
 * `lengthSamples` from `startSample`, placed `delaySamples` into the film, at `volume`.
 * All in samples at the mix's rate, not in milliseconds: a cut between two shots is on a
 * frame, and a frame at 23.976 or 29.97 is not a whole number of milliseconds. With
 * millisecond trims and delays a clip's sound sat up to 24 samples from its picture.
 */
export function clipSoundFilters(startSample: number, lengthSamples: number, delaySamples: number, volume: number): string[] {
  return [
    `aresample=${MIX_SAMPLE_RATE}`,
    `atrim=start_sample=${startSample}:end_sample=${startSample + lengthSamples}`,
    'asetpts=PTS-STARTPTS',
    ...(delaySamples > 0 ? [`adelay=delays=${delaySamples}S:all=1`] : []),
    `volume=${volume}`,
  ];
}

/**
 * The film's length in audio sample frames: `frames` pictures at `rate`, at 48 kHz, to the
 * nearest sample. Exact for 24, 25, 30 and 23.976 (2002 samples a frame); at 29.97 a frame is
 * 1601.6 samples, so the count is within half a sample of the picture's end.
 */
export function filmSamples(frames: number, rate: FrameRate | number): number {
  const r = asRate(rate);
  return Math.round((frames * r.den * MIX_SAMPLE_RATE) / r.num);
}

/**
 * The last step of the audio graph: mix the labels over a bed of silence that is exactly as
 * long as the film, then cut at the film's length, so the file's audio and video streams
 * start and end together.
 *
 * The bed does two things. It starts at 0, so the sound starts at 0 with silence before the
 * first clip (`adelay` only moves a stream's first timestamp; without something at 0 the mix
 * started late and, in a file, everything played early). And it lasts to the end, so there is
 * silence after the last clip without `apad`: padding that is only produced once the inputs
 * have ended was sometimes missing from the file. Measured: with a fast video encoder
 * (h264_videotoolbox, ffmpeg 8.1.3) the sound ended with the last clip in 8 renders of 20;
 * with ffmpeg 8.0.1 every time clips of different sample rates were mixed in a certain
 * order. With the bed: 0 of 60.
 *
 * The length is given in samples (`filmSamples`), not seconds: seconds rounded to the
 * millisecond were up to 24 samples off the picture's end. `aformat` pins the mix to 48 kHz
 * stereo, so that a sample here is a sample in the file.
 */
export function audioOutputFilter(labels: string[], samples: number, out = 'aout'): string {
  const n = Math.max(1, Math.round(samples));
  const bed = `anullsrc=r=${MIX_SAMPLE_RATE}:cl=stereo,atrim=end_sample=${n}[silence]`;
  return `${bed};\n[silence]${labels.join('')}amix=inputs=${labels.length + 1}:duration=longest:normalize=0,`
    + `aformat=sample_rates=${MIX_SAMPLE_RATE}:channel_layouts=stereo,atrim=end_sample=${n}[${out}]`;
}

/**
 * Arguments that make an AAC track end where the film ends.
 *
 * AAC is coded in frames of 1024 samples, so the encoder pads the last one with silence. An
 * encoder that says how much (ffmpeg's `aac`) gives the last packet a shorter duration and the
 * file's sound is exactly as long as what went in. `aac_at` (AudioToolbox) does not: every
 * packet says 1024, the track ran up to 1023 samples (21 ms) past the picture, and one more
 * packet of nothing but padding could follow. So the same is done here, by sample number:
 * a packet that starts at or after the film's last sample is dropped, and the last packet's
 * duration is cut at the film's end. Nothing that is heard is touched (a packet is only
 * dropped when all of it lies after the end). For an encoder that already reports its
 * padding the two filters change nothing.
 *
 * The muxer then writes the track's length, and the edit list that players follow, from
 * those durations. Timestamps here are in samples: the mix is 48 kHz and the encoder's time
 * base is one sample.
 */
export function aacEndArgs(samples: number): string[] {
  const n = Math.max(1, Math.round(samples));
  return ['-bsf:a', `noise=drop=gte(pts\\,${n}),setts=duration=min(DURATION\\,${n}-PTS)`];
}

/**
 * The MP4/QuickTime movie timescale for a render. A track's presented length (its edit list,
 * which is what QuickTime and AVFoundation report) is written in this unit, rounded up. With
 * ffmpeg's default of 1000 the sound and the picture were each rounded up to a millisecond
 * (48 samples) on their own. 240000 holds a 48 kHz sample (5 units) and a frame at 24, 25,
 * 30, 50, 60, 23.976, 29.97 and 59.94 fps as whole numbers, so nothing is rounded.
 */
export const MOVIE_TIMESCALE = 240000;
