/**
 * The Copilot's get_transcript takes a clip's or film's NAME where its id belongs, as
 * get_screenplay takes a screenplay's name (src/services/transcript-names.ts). The evaluation's
 * C21 (scripts/assistant-eval.ts) saw qwen3:8b call it with clipId "Hamnen". Pure: no database,
 * no model; every word is made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcriptByName, type TranscriptListRow } from '../src/services/transcript-names.js';

const rows: TranscriptListRow[] = [
  { clipId: '0b9c6f0e-1d2a-4c3b-9e8f-111111111111', assetId: null, clipName: 'Hamnen.wav', filmName: null, text: 'Varje morgon kommer båtarna in.' },
  { clipId: null, assetId: '7a1e2b3c-4d5e-4f60-8a9b-222222222222', clipName: null, filmName: 'Kajen.mov', text: 'Ingen säger något.' },
  { clipId: '3c2d1e0f-5a6b-4c7d-8e9f-333333333333', assetId: null, clipName: 'Replik', filmName: null, text: 'Vi ses.' },
  { clipId: '4d3e2f10-6b7c-4d8e-9fa0-444444444444', assetId: null, clipName: 'replik.wav', filmName: null, text: 'Vi ses igen.' },
];

test('an id is taken as it is, a name is looked up without case and without the file extension', () => {
  assert.deepEqual(transcriptByName(rows, rows[0].clipId!), { clipId: rows[0].clipId });
  assert.deepEqual(transcriptByName(rows, 'Hamnen'), { clipId: rows[0].clipId }, 'the clip "Hamnen.wav" by its name, as C21 gave it');
  assert.deepEqual(transcriptByName(rows, 'hamnen.WAV'), { clipId: rows[0].clipId });
  // A film's name, also when the model passed it as clipId: the film's own sound.
  assert.deepEqual(transcriptByName(rows, 'Kajen'), { assetId: rows[1].assetId });
});

test('a name nothing has, or that several have, is answered with the ids and names to call again with', () => {
  const unknown = transcriptByName(rows, 'Fyren');
  assert.equal(typeof unknown, 'string');
  assert.match(unknown as string, /^"Fyren" is not the id or the name of a clip or film with a transcript in this project\. Call get_transcript again with one of these ids:/);
  for (const r of rows) assert.ok((unknown as string).includes(r.clipId ? `(clipId: ${r.clipId})` : `(assetId: ${r.assetId})`), 'every id is listed');
  assert.match(unknown as string, /- audio clip "Hamnen\.wav" \(clipId: 0b9c6f0e-/);
  assert.match(unknown as string, /- film "Kajen\.mov" \(assetId: 7a1e2b3c-/);
  // Two clips are "Replik": neither is guessed; both are listed, and only they.
  const two = transcriptByName(rows, 'Replik') as string;
  assert.match(two, /^"Replik" is the name of 2 clips or films with a transcript\. Call get_transcript again with the id of the one you mean:/);
  assert.ok(two.includes(rows[2].clipId!) && two.includes(rows[3].clipId!) && !two.includes(rows[0].clipId!));
  assert.equal(transcriptByName([], 'Hamnen'), '"Hamnen" is not an id, and no clip or film in this project has a transcript.');
});
