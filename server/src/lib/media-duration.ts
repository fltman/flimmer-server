/**
 * The length of an uploaded audio file as it is stored: milliseconds, rounded DOWN, and never
 * more than the file's real length once the database has stored it as a 4-byte float
 * (`audio_tracks.duration`, `end_time` are `real`). A clip's `endTime` starts as this value,
 * so it can never point past the end of the file. (It used to be rounded to 0.1 s: a 3.659 s
 * file got 3.7.)
 */
export function storedDuration(realSeconds: number): number {
  if (!(realSeconds > 0) || !Number.isFinite(realSeconds)) return 0;
  let ms = Math.floor(realSeconds * 1000 + 1e-9);
  while (ms > 0 && Math.fround(ms / 1000) > realSeconds) ms -= 1;
  return ms / 1000;
}
