/**
 * The Copilot's `get_transcript`: what is said in a clip, read
 * from the project's own stored transcripts. It READS ONLY and sends nothing anywhere, so a
 * question such as "vad sägs i klippet?" needs no sound sent to a model (`analyze_audio`).
 * Without an id: the clips and films of the project that have a transcript. With `clipId` (an
 * audio clip) or `assetId` (a film's own sound): its text, where the words came from (and
 * whether the sound left the Mac), and the words with their seconds IN THE FILE.
 *
 * A NAME where the id belongs is taken as `get_screenplay` takes a screenplay's name (models
 * pass names; the evaluation's C21 saw qwen3:8b call it with clipId "Hamnen"): the one clip or
 * film with a transcript by that name, case and the file's extension not counted; otherwise an
 * answer that lists them all with their ids and names, so that the model can call it again.
 */
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import { db } from '../db/index.js';
import { activeAsset } from '../db/active.js';
import { assets, audioTracks, transcripts } from '../db/schema.js';
import { transcriptByName, transcriptListLines, type TranscriptListRow } from './transcript-names.js';

export { transcriptByName, type TranscriptListRow };

/** The most of one transcript's words that go into a tool result. */
export const TOOL_MAX_WORDS = 1500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The clips and films of the project that have a transcript (at most 100). */
async function transcriptRows(projectId: string): Promise<TranscriptListRow[]> {
  // A film in the trash is not listed (src/db/active.ts); an audio clip has no trash.
  return db.select({ clipId: transcripts.audioTrackId, assetId: transcripts.assetId, clipName: audioTracks.originalName, filmName: assets.filename, text: transcripts.text })
    .from(transcripts)
    .leftJoin(audioTracks, eq(audioTracks.id, transcripts.audioTrackId))
    .leftJoin(assets, and(eq(assets.id, transcripts.assetId), activeAsset))
    .where(and(eq(transcripts.projectId, projectId), or(isNull(transcripts.assetId), isNotNull(assets.id))))
    .limit(100);
}

export async function getTranscriptForTool(projectId: string, args: Record<string, unknown>): Promise<string> {
  const clipId = typeof args.clipId === 'string' ? args.clipId.trim() : '';
  const assetId = typeof args.assetId === 'string' ? args.assetId.trim() : '';
  if (!clipId && !assetId) return transcriptListText(await transcriptRows(projectId));
  let which: { clipId: string } | { assetId: string } = clipId ? { clipId } : { assetId };
  // Not an id (every clip and film id is a uuid): a name, looked up among those with a transcript.
  if (!UUID.test(clipId || assetId)) {
    const found = transcriptByName(await transcriptRows(projectId), clipId || assetId);
    if (typeof found === 'string') return found;
    which = found;
  }
  const [row] = await db.select().from(transcripts).where(and(eq(transcripts.projectId, projectId),
    'clipId' in which ? eq(transcripts.audioTrackId, which.clipId) : eq(transcripts.assetId, which.assetId)));
  return transcriptText(row, which);
}

/** The tool's answer without an id (also the evaluation's, scripts/assistant-eval.ts, from its made-up project). */
export function transcriptListText(rows: TranscriptListRow[]): string {
  if (rows.length === 0) return 'No clip or film in this project has a transcript.';
  return 'Clips and films with a transcript (call get_transcript with the id):\n' + transcriptListLines(rows);
}

/** One stored transcript as the tool gives it. */
export interface TranscriptToolRow { text: string; language?: string | null; source: unknown; edited?: boolean | null; words: unknown }

/** The tool's answer for one clip or film (`row` undefined: it has none). */
export function transcriptText(row: TranscriptToolRow | undefined, which: { clipId: string } | { assetId: string }): string {
  const clipId = 'clipId' in which ? which.clipId : '';
  const assetId = 'assetId' in which ? which.assetId : '';
  if (!row) return `That ${clipId ? 'clip' : 'film'} has no transcript in this project. Call get_transcript without an id for the list.`;
  const source = (row.source ?? {}) as { app?: string; engine?: string; model?: string; local?: boolean; provider?: string };
  const madeBy = [source.engine, source.model, source.app ? `from ${source.app}` : ''].filter(Boolean).join(' ');
  const where = source.local ? 'made on the Mac; the sound did not leave it' : `the sound was sent to ${source.provider ?? 'a service'}`;
  const words = Array.isArray(row.words) ? row.words as Array<{ text: string; start: number; end: number; speaker?: string }> : [];
  const shown = words.slice(0, TOOL_MAX_WORDS).map((w) => `${w.start.toFixed(2)} ${w.text}`).join('\n');
  return [
    `Transcript of the ${clipId ? `audio clip ${clipId}` : `film ${assetId}`}${row.language ? ` (${row.language})` : ''}: ${madeBy || 'source not given'}; ${where}${row.edited ? '; corrected by a person' : ''}.`,
    `Text: ${row.text}`,
    `Words with their start in the file's own seconds${words.length > TOOL_MAX_WORDS ? ` (the first ${TOOL_MAX_WORDS} of ${words.length})` : ''}:`,
    shown,
  ].join('\n');
}
