/**
 * A transcript's form and its checks (2026-11-17). The words spoken in ONE media file, with times in that file:
 *
 *   { language?, text?, words: [{text, start, end, confidence?, speaker?}], speakers?: [{id?, name}],
 *     source: {app?, appVersion?, engine?, model?, local: boolean, provider?}, media: {duration, bytes?},
 *     edited?, replaceEdited?, timeBase: "file" }
 *
 * `source` ALWAYS says whether the sound left the Mac (`local`) and, when it did, to which
 * provider (`provider`, required then): it is shown beside the transcript.
 */
import { z } from 'zod';

/** At most this many words (GET /api/v1/operations `transcripts.maxWords` in the app). */
export const TRANSCRIPT_MAX_WORDS = 50_000;
/** How far the file's length may be from the one the transcript was made for. */
export const DURATION_TOLERANCE = 0.05;

const word = z.object({
  text: z.string().max(500),
  start: z.number().finite().min(0),
  end: z.number().finite().min(0),
  confidence: z.number().finite().min(0).max(1).optional(),
  speaker: z.string().max(200).optional(),
}).strict();

export const transcriptBody = z.object({
  projectId: z.string().uuid().optional(),
  language: z.string().max(35).optional(),
  timeBase: z.string().optional(),
  text: z.string().max(5_000_000).optional(),
  words: z.array(word),
  speakers: z.array(z.object({ id: z.string().max(200).optional(), name: z.string().max(200) }).strict()).max(200).optional(),
  source: z.object({
    app: z.string().max(100).optional(),
    appVersion: z.string().max(100).optional(),
    engine: z.string().max(100).optional(),
    model: z.string().max(200).optional(),
    local: z.boolean(),
    provider: z.string().max(100).optional(),
  }).strict(),
  media: z.object({ duration: z.number().finite().positive(), bytes: z.number().finite().min(0).optional() }).strict(),
  edited: z.boolean().optional(),
  replaceEdited: z.boolean().optional(),
}).strict();
export type TranscriptBody = z.infer<typeof transcriptBody>;

export type TranscriptRefusal =
  | { status: 422; code: 'transcript_time_base'; error: string }
  | { status: 422; code: 'transcript_duration_mismatch'; error: string; expected: number }
  | { status: 422; code: 'transcript_words_out_of_range' | 'transcript_words_not_ordered' | 'transcript_source_provider'; error: string; word?: number }
  | { status: 413; code: 'transcript_too_large'; error: string; maxWords: number };

/** Why the body cannot be stored for a file of `fileDuration` seconds, or null. */
export function checkTranscript(body: TranscriptBody, fileDuration: number): TranscriptRefusal | null {
  if (body.timeBase !== 'file') {
    return { status: 422, code: 'transcript_time_base', error: 'timeBase must be "file": seconds in the file Flimmer holds for the clip' };
  }
  if (body.words.length > TRANSCRIPT_MAX_WORDS) {
    return { status: 413, code: 'transcript_too_large', error: `A transcript has at most ${TRANSCRIPT_MAX_WORDS} words`, maxWords: TRANSCRIPT_MAX_WORDS };
  }
  if (!body.source.local && !body.source.provider?.trim()) {
    return { status: 422, code: 'transcript_source_provider', error: 'source.provider is required when the sound left the Mac (source.local false)' };
  }
  if (Math.abs(body.media.duration - fileDuration) > DURATION_TOLERANCE) {
    return { status: 422, code: 'transcript_duration_mismatch', error: `media.duration is ${body.media.duration} s; the clip's file is ${fileDuration} s`, expected: fileDuration };
  }
  let last = 0;
  for (const [i, w] of body.words.entries()) {
    // The file's length as stored is rounded down to the millisecond: a word may end there.
    if (w.end > fileDuration + DURATION_TOLERANCE || w.start > w.end) {
      return { status: 422, code: 'transcript_words_out_of_range', error: `Word ${i} (${w.start}–${w.end} s) is outside 0…${fileDuration} s or ends before it starts`, word: i };
    }
    if (w.start < last - 1e-6) return { status: 422, code: 'transcript_words_not_ordered', error: `Word ${i} starts before the word before it`, word: i };
    last = w.start;
  }
  return null;
}

/** The stored row as the API answers it. */
export function transcriptJSON(row: {
  id: string; audioTrackId: string | null; assetId?: string | null; language: string | null; text: string; words: unknown; speakers: unknown; source: unknown;
  edited: boolean; mediaDuration: number | null; mediaBytes: number | null; schema: number; createdAt: Date; updatedAt: Date;
}) {
  return {
    id: row.id, clipId: row.audioTrackId, ...(row.assetId ? { assetId: row.assetId } : {}), schema: row.schema, language: row.language, text: row.text, words: row.words,
    speakers: row.speakers, source: row.source, edited: row.edited,
    media: { duration: row.mediaDuration, ...(row.mediaBytes !== null ? { bytes: row.mediaBytes } : {}) },
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

/** The text of the words when none is given: the words joined by spaces. */
export function textOf(body: TranscriptBody): string {
  return body.text?.trim() ? body.text : body.words.map((w) => w.text).join(' ').replace(/\s+([,.!?;:])/g, '$1');
}

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '');

/**
 * Where `query` is said in `words`: the index and start of each place where the query's words
 * begin, in order (case and diacritics folded, a word matching on its beginning), as the app's
 * own local search does. Used by the server's project search; nothing is sent anywhere.
 */
export function transcriptHits(words: unknown, query: string, max = 20): { word: number; start: number; end: number }[] {
  const list = Array.isArray(words) ? words as Array<{ text?: unknown; start?: unknown; end?: unknown }> : [];
  const parts = query.trim().split(/\s+/).map(fold).filter(Boolean);
  if (parts.length === 0) return [];
  const hits: { word: number; start: number; end: number }[] = [];
  for (let i = 0; i + parts.length <= list.length && hits.length < max; i++) {
    if (parts.every((part, k) => fold(String(list[i + k]?.text ?? '')).startsWith(part))) {
      hits.push({ word: i, start: Number(list[i].start) || 0, end: Number(list[i + parts.length - 1].end) || 0 });
    }
  }
  return hits;
}
