/**
 * The figures Flimmer itself has about the project, and the CLOSED SET it works out from them
 * before an assistant's answer is read. The app sends what it measures (the film's, the scenes' and the shots' lengths and
 * starts from its timeline, the counts of shots, scenes, takes and missing files, the
 * screenplay's pages and words); the server adds the project's frame rate. The set is
 * enumerated here and in the manual, and nothing else is worked out:
 *
 *  - every length and start as it is (seconds), as minutes (seconds / 60), as frames at the
 *    project's rate and as timecode (`hh:mm:ss:ff`, non-drop, as the exports write it) and as a
 *    clock time (`m:ss`, `h:mm:ss`);
 *  - minutes of screen time from the screenplay's pages: one page is one minute, the app's
 *    working-out and not the model's (the script chat used to be told to do this sum itself);
 *  - the counts as they are.
 *
 * The model is given the facts and the set in the prompt (`factsBlock`), and the answer is then
 * checked against the same set (services/text/numbers.ts). Pure.
 */
import { z } from 'zod';
import { framesAt, framesToTC, rateLabel, type FrameRate } from '../../lib/frame-rate.js';
import type { NumberEvidence } from './numbers.js';

const seconds = z.number().finite().nonnegative().max(1e7);
const count = z.number().int().nonnegative().max(1e7);
const name = z.string().max(300);

/** What the app sends: everything is optional, nothing is required to answer. */
export const appFactsSchema = z.object({
  /** The frame rate the app shows (frames per second); the project's own row wins on the server. */
  fps: z.number().positive().max(240).optional(),
  film: z.object({ duration: seconds }).strict().optional(),
  scenes: z.array(z.object({ name, start: seconds.optional(), duration: seconds.optional(), shots: count.optional() }).strict()).max(200).optional(),
  shots: z.array(z.object({ name, scene: name.optional(), start: seconds.optional(), duration: seconds.optional(), takes: count.optional() }).strict()).max(400).optional(),
  counts: z.object({ stories: count.optional(), scenes: count.optional(), shots: count.optional(), takes: count.optional(), missingFiles: count.optional() }).strict().optional(),
  screenplay: z.object({ name: name.optional(), pages: z.number().finite().nonnegative().max(10000).optional(), words: count.optional() }).strict().optional(),
}).strict();

export type AppFacts = z.infer<typeof appFactsSchema>;

/** What the prompt says and what the check accepts. */
export interface WorkedFacts {
  /** The lines of the prompt's block (facts and worked-out figures, in English). */
  lines: string[];
  /** The facts as given (their figures count in every sentence). */
  state: string[];
  /** The worked-out set. */
  worked: { numbers: number[]; timecodes: string[] };
  positions: NumberEvidence['positions'];
}

const two = (n: number) => String(n).padStart(2, '0');
/** `1:02`, `1:02:03` (whole seconds). */
export function clock(totalSeconds: number): string {
  const s = Math.round(totalSeconds);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** The facts, the worked-out set and the prompt lines for them. */
export function workFacts(facts: AppFacts | undefined, rate: FrameRate | null): WorkedFacts {
  const lines: string[] = [];
  const state: string[] = [];
  const numbers: number[] = [];
  const timecodes: string[] = [];
  const f = facts ?? {};

  const time = (what: string, value: number | undefined) => {
    if (value === undefined) return '';
    state.push(`${what}: ${round(value, 3)} s`);
    const minutes = value / 60;
    numbers.push(value, minutes);
    let worked = `${round(value)} s (${clock(value)}`;
    timecodes.push(clock(value));
    if (value >= 60) worked += `, ${round(minutes, 1)} min`;
    if (rate) {
      const frames = framesAt(value, rate);
      const tc = framesToTC(frames, rate);
      numbers.push(frames);
      timecodes.push(tc);
      worked += `, ${tc}, ${frames} frames`;
    }
    return `${worked})`;
  };

  if (rate) { lines.push(`Frame rate: ${rateLabel(rate)} fps`); state.push(`Frame rate: ${rateLabel(rate)} fps`); }
  if (f.film?.duration !== undefined) lines.push(`Film length: ${time('Film length', f.film.duration)}`);
  const c = f.counts ?? {};
  const counted: [string, number | undefined][] = [['Stories', c.stories], ['Scenes', c.scenes], ['Shots', c.shots], ['Takes', c.takes], ['Missing media files', c.missingFiles]];
  for (const [what, n] of counted) if (n !== undefined) { lines.push(`${what}: ${n}`); state.push(`${what}: ${n}`); }
  // The state holds values only, never the list's own numbering ("Scene 2" is no figure of 2).
  for (const [i, scene] of (f.scenes ?? []).entries()) {
    const parts = [`Scene ${i + 1} "${scene.name}"`];
    if (scene.start !== undefined) parts.push(`starts at ${time('Scene start', scene.start)}`);
    if (scene.duration !== undefined) parts.push(`lasts ${time('Scene length', scene.duration)}`);
    if (scene.shots !== undefined) { parts.push(`${scene.shots} shots`); state.push(`Scene shots: ${scene.shots}`); }
    lines.push(parts.join(', '));
  }
  for (const [i, shot] of (f.shots ?? []).entries()) {
    const parts = [`Shot ${i + 1} "${shot.name}"${shot.scene ? ` (scene "${shot.scene}")` : ''}`];
    if (shot.start !== undefined) parts.push(`starts at ${time('Shot start', shot.start)}`);
    if (shot.duration !== undefined) parts.push(`lasts ${time('Shot length', shot.duration)}`);
    if (shot.takes !== undefined) { parts.push(`${shot.takes} takes`); state.push(`Shot takes: ${shot.takes}`); }
    lines.push(parts.join(', '));
  }
  const sp = f.screenplay;
  if (sp?.pages !== undefined) {
    state.push(`Screenplay pages: ${sp.pages}`);
    // One page is one minute: the app's own working-out.
    numbers.push(sp.pages, sp.pages * 60);
    lines.push(`Screenplay${sp.name ? ` "${sp.name}"` : ''}: ${round(sp.pages, 1)} pages, about ${round(sp.pages, 1)} minutes of screen time (Flimmer counts one page as one minute)`);
  }
  if (sp?.words !== undefined) { state.push(`Screenplay words: ${sp.words}`); lines.push(`Screenplay words: ${sp.words}`); }

  return {
    lines, state, worked: { numbers, timecodes },
    positions: {
      scene: c.scenes ?? (f.scenes?.length || undefined),
      shot: c.shots ?? (f.shots?.length || undefined),
      episode: c.stories,
      page: sp?.pages !== undefined ? Math.ceil(sp.pages) : undefined,
    },
  };
}

/** The prompt's block: the figures the model may use, and that it uses no others. */
export function factsBlock(worked: WorkedFacts): string {
  if (worked.lines.length === 0) return '';
  return `\n\n## Figures Flimmer has measured and worked out\nUse these figures as they are; do not work out others.\n${worked.lines.map((l) => `- ${l}`).join('\n')}`;
}
