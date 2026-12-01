/**
 * The names and ids of the clips and films that have a transcript, as the Copilot's
 * `get_transcript` (services/transcript-tool.ts) says them. Pure: no database, so the
 * evaluation (scripts/assistant-eval.ts) and the unit tests use the same words.
 */

/** One row of the list without an id. */
export interface TranscriptListRow { clipId: string | null; assetId: string | null; clipName: string | null; filmName: string | null; text: string }

/** A name without case and without its file's extension ("Hamnen.WAV" → "hamnen"). */
function bareName(name: string): string {
  return name.trim().toLowerCase().replace(/\.[a-z0-9]{2,4}$/, '');
}

/**
 * What `given` (passed as `clipId` or `assetId`) stands for among `rows`: the clip or film with
 * that id, else the one whose name it is (case and the file's extension not counted). When none
 * or several are, the answer to give instead: it names what was given and lists the ids and
 * names to call again with. (Also the evaluation's, scripts/assistant-eval.ts.)
 */
export function transcriptByName(rows: TranscriptListRow[], given: string): { clipId: string } | { assetId: string } | string {
  const pick = (r: TranscriptListRow) => (r.clipId ? { clipId: r.clipId } : { assetId: r.assetId ?? '' });
  const byId = rows.find((r) => r.clipId === given || r.assetId === given);
  if (byId) return pick(byId);
  const wanted = bareName(given);
  const named = wanted ? rows.filter((r) => bareName(r.clipName ?? r.filmName ?? '') === wanted) : [];
  if (named.length === 1) return pick(named[0]);
  if (rows.length === 0) return `"${given}" is not an id, and no clip or film in this project has a transcript.`;
  return (named.length > 1
    ? `"${given}" is the name of ${named.length} clips or films with a transcript. Call get_transcript again with the id of the one you mean:\n`
    : `"${given}" is not the id or the name of a clip or film with a transcript in this project. Call get_transcript again with one of these ids:\n`)
    + transcriptListLines(named.length > 1 ? named : rows);
}

/** One line per clip or film: its kind, name, id and the start of its text. */
export function transcriptListLines(rows: TranscriptListRow[]): string {
  return rows.map((r) => (r.clipId
    ? `- audio clip "${r.clipName ?? ''}" (clipId: ${r.clipId}): ${r.text.slice(0, 80)}${r.text.length > 80 ? '…' : ''}`
    : `- film "${r.filmName ?? ''}" (assetId: ${r.assetId}): ${r.text.slice(0, 80)}${r.text.length > 80 ? '…' : ''}`)).join('\n');
}

