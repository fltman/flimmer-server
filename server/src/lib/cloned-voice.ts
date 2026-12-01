/**
 * Speech made with a cloned voice is marked as such (the provider rules: "a cloned
 * voice is marked as cloned in the project and in exported files' metadata where the format
 * allows it"). The words are Jämmer's, from its Overdub: "made with a cloned voice", in
 * English as metadata is (Jämmer `Overdub.syntheticNote`: "Contains speech made with a cloned
 * voice: <name> (<provider>, <model>).").
 *
 * The mark is on the clip (`audio_tracks.cloned_voice`, the clip's JSON `clonedVoice`):
 *   - set by the app when it puts a voice-over or a radio play's line made with a cloned voice on
 *     the timeline (PATCH …/audio/:id `{clonedVoice}`), and never cleared by PATCH;
 *   - a take of a marked clip (`sourceTrackId`, a sibling's new take) gets its original's;
 *   - a WAV whose LIST/INFO comment (`ICMT`) is that line (Jämmer's Overdub writes it; so does
 *     Flimmer when it hands a marked clip to Jämmer) is marked when it is recorded;
 *   - written by FCPXML (metadata `com.brattoo.flimmer.clonedVoice`), FCP7/DaVinci (the clip's
 *     `mastercomment1`), CSV (column "Cloned Voice") and JSON (`clonedVoice`), and carried by
 *     the project package (`audioClips[].clonedVoice`).
 */
import { z } from 'zod';
import type { ClonedVoice } from '../db/schema.js';

export type { ClonedVoice };

/** The mark as the API takes it: a closed object. */
export const clonedVoiceSchema = z.object({
  voiceName: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(120).nullable().optional(),
}).strict();

/** A stored value as a mark, or null (a row without one, or a value that is not one). */
export function clonedVoiceOf(value: unknown): ClonedVoice | null {
  const parsed = clonedVoiceSchema.safeParse(value);
  if (!parsed.success) return null;
  return { voiceName: parsed.data.voiceName, provider: parsed.data.provider, model: parsed.data.model ?? null };
}

/** The line an export carries for a clip made with a cloned voice (English, as metadata is). */
export function clonedVoiceNote(voice: ClonedVoice): string {
  const how = voice.model ? `${voice.provider}, ${voice.model}` : voice.provider;
  return `Contains speech made with a cloned voice: ${voice.voiceName} (${how}).`;
}

/** The line's beginning: Jämmer's own words (`Overdub.syntheticNote`), and Flimmer's. */
export const CLONED_VOICE_NOTE_START = 'Contains speech made with a cloned voice: ';

/**
 * The mark a WAV's comment says, or null: the first voice named in the line
 * "Contains speech made with a cloned voice: <name> (<provider>, <model>); <name> (…). …".
 */
export function clonedVoiceFromNote(comment: string | null | undefined): ClonedVoice | null {
  if (!comment || !comment.startsWith(CLONED_VOICE_NOTE_START)) return null;
  const rest = comment.slice(CLONED_VOICE_NOTE_START.length);
  const m = /^(.+?) \(([^,()]+)(?:, ([^()]+))?\)(?:[;.]|$)/.exec(rest);
  if (!m) return null;
  return clonedVoiceOf({ voiceName: m[1].trim().slice(0, 200), provider: m[2].trim().slice(0, 60), model: m[3]?.trim().slice(0, 120) ?? null });
}
