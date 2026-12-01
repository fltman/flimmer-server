/** Pure helpers for radio plays and animatics (no DB, no network), unit-tested in test/. */
import { compareShots } from './shot-order.js';

export interface RadioSegment {
  characterName: string;
  line: string;
  audioUrl?: string;
  duration?: number;
  /** The voice the audio was generated with (absent on segments generated before this field). */
  voiceId?: string;
  /** That voice is one of the user's own cloned voices (rule 9, lib/cloned-voice.ts), its name and
   * the voice model, as they were when the line was made. Absent on lines made before. */
  voiceCloned?: boolean;
  voiceName?: string;
  voiceModel?: string;
  /** What the sound was made from, besides the voice and the model: the line's text
   * and the voice settings as they were. A line whose text, voice, model or settings are not
   * these any more is made again (`lineIsCurrent`). Absent on lines made before. */
  audioLine?: string;
  voiceSettings?: VoiceSettingsUsed;
}

export interface VoiceSettingsUsed { stability: number; similarity: number }

/** The voice settings every radio play's line is made with. */
export const RADIO_VOICE_SETTINGS: Readonly<VoiceSettingsUsed> = Object.freeze({ stability: 0.5, similarity: 0.75 });

/** What a line would be made with now: its voice, the voice model and the settings. */
export interface LineWanted { model?: string; settings?: VoiceSettingsUsed }

interface SceneLike { id: string; sortOrder: number | null }
interface ShotLike { id: string; sceneId: string; sortOrder: number | null; name?: string | null }

/**
 * Orders shots by their scene's position, then in the one shot order (`lib/shot-order.ts`:
 * sortOrder, then name, then id). Scenes are ordered by sortOrder; ties (e.g. scenes from
 * different stories) keep the order of `requestedSceneIds`. Shots of scenes not in `scenes`
 * are dropped.
 */
export function orderShotsByScene<T extends ShotLike>(scenes: SceneLike[], shots: T[], requestedSceneIds: string[] = []): T[] {
  const requested = new Map(requestedSceneIds.map((id, i) => [id, i]));
  const orderedScenes = [...scenes].sort((a, b) =>
    (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
    || (requested.get(a.id) ?? Infinity) - (requested.get(b.id) ?? Infinity));
  const sceneRank = new Map(orderedScenes.map((s, i) => [s.id, i]));
  return shots
    .filter((sh) => sceneRank.has(sh.sceneId))
    .sort((a, b) => sceneRank.get(a.sceneId)! - sceneRank.get(b.sceneId)! || compareShots(a, b));
}

export const NARRATOR = 'Narrator';

/** `NAME (V.O.)` → `NAME`; whitespace collapsed. Matches the app's cue parsing. */
function speakerName(raw: string): string {
  const paren = raw.indexOf('(');
  const name = (paren >= 0 ? raw.slice(0, paren) : raw).replace(/^[@^]/, '').replace(/\s+/g, ' ').trim();
  return name || NARRATOR;
}

/** The speaker of `NAME: line` (colon within the first 50 characters), else null. */
function speakerPrefix(line: string): { name: string; rest: string } | null {
  const colonIdx = line.indexOf(':');
  if (colonIdx <= 0 || colonIdx >= 50) return null;
  return { name: speakerName(line.substring(0, colonIdx)), rest: line.substring(colonIdx + 1).trim() };
}

/** A screenplay character cue on its own line: upper case, ≤ 49 characters, e.g. `ANNA (V.O.)`. */
function isCharacterCue(line: string): boolean {
  if (line.length > 49 || line.includes(':')) return false;
  const name = line.replace(/\(.*\)\s*$/, '').replace(/^@/, '').trim();
  return /\p{L}/u.test(name) && name === name.toLocaleUpperCase('sv') && !/[.!?,;]$/.test(name);
}

/**
 * Splits one shot's dialogue into speaker turns. Each line `NAME: line` starts a new turn (also
 * after ` / ` on one line); lines without a speaker continue the current turn. A screenplay cue
 * (`ANNA` alone on a line, then the speech) works too, and parenthetical directions such as
 * `(tyst)` are dropped since they are not spoken. Text before any speaker is the Narrator's.
 */
export function dialogueTurns(text: string | null | undefined): { characterName: string; line: string }[] {
  const turns: { characterName: string; line: string }[] = [];
  let current: { characterName: string; line: string } | null = null;
  const lines = (text ?? '')
    .split(/\r?\n/)
    .flatMap((l) => l.split(/\s+\/\s+(?=[^\s:/][^:/\n]{0,48}:\s)/))
    .map((l) => l.trim())
    .filter(Boolean);
  for (const [i, line] of lines.entries()) {
    if (/^\(.*\)$/.test(line)) continue;
    const prefixed = speakerPrefix(line);
    if (prefixed) {
      current = { characterName: prefixed.name, line: prefixed.rest };
      turns.push(current);
    } else if (lines.length > i + 1 && isCharacterCue(line)) {
      current = { characterName: speakerName(line), line: '' };
      turns.push(current);
    } else if (current) {
      current.line = current.line ? `${current.line} ${line}` : line;
    } else {
      current = { characterName: NARRATOR, line };
      turns.push(current);
    }
  }
  return turns.filter((t) => t.line);
}

/** One segment per speaker turn of each shot's dialogue (see `dialogueTurns`), in shot order. */
export function segmentsFromShots(shots: { dialogue: string | null }[]): RadioSegment[] {
  return shots.flatMap((shot) => dialogueTurns(shot.dialogue));
}

/** The voice used for a segment: its character's assignment, else the first assigned voice. */
export function voiceFor(seg: RadioSegment, assignments: Record<string, string>): string | undefined {
  return assignments[seg.characterName] || Object.values(assignments)[0];
}

/**
 * Whether a line's sound is still the line as it would be made now: the key is the text, the voice, the voice model and the settings.
 *  - a line saved with its key (`audioLine`): every part must be the same;
 *    the model and the settings are compared when `wanted` names them;
 *  - a line from before (no `audioLine`): as before, kept unless it was made with another voice
 *    than the one now assigned (it has no record of its text or settings, and a model chosen
 *    later does not re-bill it).
 */
export function lineIsCurrent(seg: RadioSegment, assignments: Record<string, string>, wanted: LineWanted = {}): boolean {
  if (!seg.audioUrl) return false;
  const voice = voiceFor(seg, assignments);
  if (seg.audioLine === undefined) return !seg.voiceId || seg.voiceId === voice;
  if (seg.audioLine !== seg.line || seg.voiceId !== voice) return false;
  if (wanted.model !== undefined && seg.voiceModel !== wanted.model) return false;
  if (wanted.settings && (seg.voiceSettings?.stability !== wanted.settings.stability || seg.voiceSettings?.similarity !== wanted.settings.similarity)) return false;
  return true;
}

/**
 * Indices of segments that need (re)synthesis. A segment whose sound is still current
 * (`lineIsCurrent`) is skipped, so regenerating doesn't bill it again, unless `force` is set.
 * A line that has changed is made again; its old sound stays on it until the new one is stored.
 */
export function segmentsToSynthesize(segments: RadioSegment[], assignments: Record<string, string>, force = false, wanted: LineWanted = {}): number[] {
  const out: number[] = [];
  segments.forEach((seg, i) => {
    if (!seg.line?.trim()) return;
    if (!force && lineIsCurrent(seg, assignments, wanted)) return;
    out.push(i);
  });
  return out;
}
