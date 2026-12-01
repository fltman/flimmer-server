/**
 * THE FILE OF AN AUDIO CLIP THAT AN UNDO TOOK AWAY, KEPT FOR THE REDO (`server.redoKeepsFiles`).
 *
 * The app's undo of a sibling's plan (Jämmer's Send to Flimmer) takes the plan's new clips
 * away; its redo puts them back with the ids they had. The redo used to upload the sibling's
 * files again, and once the sibling had deleted its uploads (as Jämmer does right after a
 * plan) the redo could not be done (pass 9, error B). So the undo asks
 * `DELETE …/audio/:audioId?keepFile=true`: the clip's row goes as always (and its transcript
 * with it), but its file is moved into `uploads/audio/.redo-kept/` instead of being deleted,
 * with a small record beside it (which project, which file, since when). The redo asks
 * `POST …/audio/:audioId/restore-kept`: the file goes back where it was and the clip is
 * recorded again with the same id. When the app's undo step goes away (the history is
 * cleared, the project is closed, the step falls out of the history, the window closes) the
 * app asks `DELETE …/audio/:audioId/kept`, and the file is deleted then.
 *
 * Where: in the uploads folder, beside the project's other sound, so it is counted and backed
 * up with them (local mode's backups walk the whole uploads folder), and in a dot folder, which
 * `/uploads` never serves (lib/uploads-static.ts): a clip that was taken away is not reachable
 * by its old address.
 *
 * What the app cannot tell (it quit or crashed with the step still in its history) is swept:
 * a file kept longer than `REDO_KEPT_MAX_AGE_MS` (7 days) is deleted, at start and every six
 * hours. A local helper belongs to one app whose history does not outlive it, so there every
 * kept file is deleted at start.
 */
import fs from 'fs';
import path from 'path';

export const REDO_KEPT_FOLDER = '.redo-kept';
export const REDO_KEPT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const SWEEP_EVERY_MS = 6 * 3600 * 1000;

export interface KeptAudio {
  /** The clip's id (the record's name). */
  id: string;
  projectId: string;
  /** The clip's file name in the audio folder, as its row had it. */
  filename: string;
  /** ISO time the file was kept. */
  keptAt: string;
}

const isId = (id: string) => /^[0-9a-f-]{36}$/i.test(id);
const isPlainName = (name: string) => !!name && name === path.basename(name) && !name.startsWith('.');

function folder(audioDir: string): string { return path.join(audioDir, REDO_KEPT_FOLDER); }
function recordPath(audioDir: string, id: string): string { return path.join(folder(audioDir), `${id}.json`); }

/** Moves a clip's file into the kept folder and writes its record. False (nothing kept) when
 * the file is not there or its name is not a plain one in the audio folder. */
export function keepAudioFile(audioDir: string, clip: { id: string; projectId: string; filename: string }, now = new Date()): boolean {
  if (!isId(clip.id) || !isPlainName(clip.filename)) return false;
  const from = path.join(audioDir, clip.filename);
  if (!fs.existsSync(from)) return false;
  fs.mkdirSync(folder(audioDir), { recursive: true, mode: 0o700 });
  const record: KeptAudio = { id: clip.id, projectId: clip.projectId, filename: clip.filename, keptAt: now.toISOString() };
  // The record first: a file in the folder without one would never be swept by its age.
  fs.writeFileSync(recordPath(audioDir, clip.id), JSON.stringify(record));
  fs.renameSync(from, path.join(folder(audioDir), clip.filename));
  return true;
}

/** The kept file of clip `id` in `projectId`, or null (none, another project's, or its file is gone). */
export function keptAudio(audioDir: string, id: string, projectId: string): KeptAudio | null {
  if (!isId(id)) return null;
  let record: KeptAudio;
  try { record = JSON.parse(fs.readFileSync(recordPath(audioDir, id), 'utf8')) as KeptAudio; } catch { return null; }
  if (record.id !== id || record.projectId !== projectId || !isPlainName(record.filename)) return null;
  return fs.existsSync(path.join(folder(audioDir), record.filename)) ? record : null;
}

/** Puts the kept file back in the audio folder (the record is removed). The file's path. */
export function takeBackKeptAudio(audioDir: string, record: KeptAudio): string {
  const to = path.join(audioDir, record.filename);
  fs.renameSync(path.join(folder(audioDir), record.filename), to);
  fs.rmSync(recordPath(audioDir, record.id), { force: true });
  return to;
}

/** Deletes a kept file and its record. True when there was one (of that project). */
export function dropKeptAudio(audioDir: string, id: string, projectId: string): boolean {
  if (!isId(id)) return false;
  let record: KeptAudio;
  try { record = JSON.parse(fs.readFileSync(recordPath(audioDir, id), 'utf8')) as KeptAudio; } catch { return false; }
  if (record.projectId !== projectId) return false;
  if (isPlainName(record.filename)) fs.rmSync(path.join(folder(audioDir), record.filename), { force: true });
  fs.rmSync(recordPath(audioDir, id), { force: true });
  return true;
}

/** Deletes every kept file older than `maxAgeMs` (0: all), and a file in the folder without a
 * record once it is that old. The number of files deleted. */
export function sweepKeptAudio(audioDir: string, now = Date.now(), maxAgeMs = REDO_KEPT_MAX_AGE_MS): number {
  let names: string[];
  try { names = fs.readdirSync(folder(audioDir)); } catch { return 0; }
  const recorded = new Set<string>();
  let removed = 0;
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const full = path.join(folder(audioDir), name);
    let record: KeptAudio | null = null;
    try { record = JSON.parse(fs.readFileSync(full, 'utf8')) as KeptAudio; } catch { record = null; }
    const at = record ? Date.parse(record.keptAt) : NaN;
    const age = Number.isFinite(at) ? now - at : now - fs.statSync(full).mtimeMs;
    if (record && isPlainName(record.filename)) recorded.add(record.filename);
    if (age < maxAgeMs) continue;
    if (record && isPlainName(record.filename)) {
      if (fs.existsSync(path.join(folder(audioDir), record.filename))) removed++;
      fs.rmSync(path.join(folder(audioDir), record.filename), { force: true });
      recorded.delete(record.filename);
    }
    fs.rmSync(full, { force: true });
  }
  for (const name of names.filter((n) => !n.endsWith('.json') && !recorded.has(n))) {
    const full = path.join(folder(audioDir), name);
    try {
      if (now - fs.statSync(full).mtimeMs >= maxAgeMs) { fs.rmSync(full, { force: true }); removed++; }
    } catch { /* gone */ }
  }
  return removed;
}

let timer: NodeJS.Timeout | null = null;

/** At start (in local mode: every kept file, the app's history is gone), then every six hours
 * the files older than seven days. The timer does not keep the process alive. */
export function startKeptAudioSweeps(audioDir: string, options: { local: boolean }): void {
  if (timer) return;
  const sweep = (maxAge: number) => {
    try {
      const n = sweepKeptAudio(audioDir, Date.now(), maxAge);
      if (n > 0) console.log(`[audio] ${n} file(s) kept for a redo deleted (their undo step is gone)`);
    } catch (err) { console.warn('[audio] the sweep of files kept for a redo failed:', err); }
  };
  sweep(options.local ? 0 : REDO_KEPT_MAX_AGE_MS);
  timer = setInterval(() => sweep(REDO_KEPT_MAX_AGE_MS), SWEEP_EVERY_MS);
  timer.unref();
}
