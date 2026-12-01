/** A video file's colour (lib/hdr.ts), read with one guarded ffprobe run. */
import { execFile } from 'child_process';
import { guardedArgs, mediaBinary } from './ffmpeg-exec.js';
import { COLOR_PROBE_ARGS, colorFromProbe, type VideoColor } from '../lib/hdr.js';

/** The first video stream's colour; null when there is none or ffprobe cannot read the file. */
export function probeVideoColor(filePath: string): Promise<VideoColor | null> {
  return new Promise((resolve) => {
    let binary: string;
    try { binary = mediaBinary('ffprobe'); } catch { resolve(null); return; }
    execFile(binary, guardedArgs('ffprobe', [...COLOR_PROBE_ARGS, filePath]), { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : colorFromProbe(String(stdout)));
    });
  });
}
