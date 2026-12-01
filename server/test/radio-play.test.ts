import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dialogueTurns, lineIsCurrent, orderShotsByScene, segmentsFromShots, segmentsToSynthesize, RADIO_VOICE_SETTINGS } from '../src/lib/radio-play.js';

test('shots are ordered by scene, then by shot sortOrder (no interleaving)', () => {
  const scenes = [{ id: 's2', sortOrder: 1 }, { id: 's1', sortOrder: 0 }];
  const shots = [
    { id: 'b1', sceneId: 's2', sortOrder: 0 },
    { id: 'a2', sceneId: 's1', sortOrder: 1 },
    { id: 'a1', sceneId: 's1', sortOrder: 0 },
    { id: 'b2', sceneId: 's2', sortOrder: 1 },
    { id: 'x', sceneId: 'other', sortOrder: 0 },
  ];
  assert.deepEqual(orderShotsByScene(scenes, shots).map((s) => s.id), ['a1', 'a2', 'b1', 'b2']);
});

test('scenes with equal sortOrder keep the requested order', () => {
  const scenes = [{ id: 'B', sortOrder: 0 }, { id: 'A', sortOrder: 0 }];
  const shots = [{ id: 'b', sceneId: 'B', sortOrder: 0 }, { id: 'a', sceneId: 'A', sortOrder: 0 }];
  assert.deepEqual(orderShotsByScene(scenes, shots, ['A', 'B']).map((s) => s.id), ['a', 'b']);
});

test('segments: NAME: line or Narrator', () => {
  assert.deepEqual(segmentsFromShots([{ dialogue: 'ANNA: Hej' }, { dialogue: '  ' }, { dialogue: null }, { dialogue: 'Regn.' }]), [
    { characterName: 'ANNA', line: 'Hej' },
    { characterName: 'Narrator', line: 'Regn.' },
  ]);
});

test('regeneration skips segments that already have audio unless forced or the voice changed', () => {
  const voices = { ANNA: 'v-anna', BO: 'v-bo' };
  const segs = [
    { characterName: 'ANNA', line: 'a', audioUrl: '/uploads/voiceover/1.mp3', voiceId: 'v-anna' }, // done
    { characterName: 'BO', line: 'b' },                                                            // missing
    { characterName: 'BO', line: 'c', audioUrl: '/uploads/voiceover/2.mp3', voiceId: 'v-old' },    // voice changed
    { characterName: 'Narrator', line: 'd', audioUrl: '/uploads/voiceover/3.mp3' },                // legacy, no voiceId
    { characterName: 'ANNA', line: '' },                                                           // nothing to say
  ];
  assert.deepEqual(segmentsToSynthesize(segs, voices), [1, 2]);
  assert.deepEqual(segmentsToSynthesize(segs, voices, true), [0, 1, 2, 3]);
});

test('a line saved with its key is kept only while its text, voice, model and settings are the same', () => {
  const voices = { ANNA: 'v-anna', BO: 'v-bo' };
  const wanted = { model: 'eleven_multilingual_v2', settings: { ...RADIO_VOICE_SETTINGS } };
  const keyed = (line: string, extra: Record<string, unknown> = {}) => ({
    characterName: 'ANNA', line, audioUrl: '/uploads/voiceover/k.mp3', voiceId: 'v-anna', voiceModel: 'eleven_multilingual_v2',
    audioLine: line, voiceSettings: { stability: 0.5, similarity: 0.75 }, ...extra,
  });
  assert.equal(lineIsCurrent(keyed('Hej.'), voices, wanted), true);
  assert.equal(lineIsCurrent({ ...keyed('Hej.'), line: 'Hej då.' }, voices, wanted), false, 'the text changed');
  assert.equal(lineIsCurrent(keyed('Hej.', { voiceId: 'v-bo' }), voices, wanted), false, 'another voice');
  assert.equal(lineIsCurrent(keyed('Hej.', { voiceModel: 'eleven_v4' }), voices, wanted), false, 'another model');
  assert.equal(lineIsCurrent(keyed('Hej.', { voiceSettings: { stability: 0.3, similarity: 0.75 } }), voices, wanted), false, 'other settings');
  assert.equal(lineIsCurrent(keyed('Hej.'), voices), true, 'without a wanted model the model is not compared');
  // A line from before the key: as before (only the voice decides).
  const legacy = { characterName: 'ANNA', line: 'Hej.', audioUrl: '/uploads/voiceover/l.mp3', voiceId: 'v-anna', voiceModel: 'eleven_v4' };
  assert.equal(lineIsCurrent(legacy, voices, wanted), true, 'a line from before is not re-billed for a model chosen later');
  assert.equal(lineIsCurrent({ ...legacy, voiceId: 'v-old' }, voices, wanted), false);
  assert.equal(lineIsCurrent({ characterName: 'ANNA', line: 'Hej.' }, voices, wanted), false, 'no sound');
  assert.deepEqual(segmentsToSynthesize([keyed('Hej.'), { ...keyed('A.'), line: 'B.' }, { characterName: 'BO', line: 'C.' }], voices, false, wanted), [1, 2]);
});

test('a shot with several speakers becomes one segment per speaker turn', () => {
  const dialogue = 'ANNA: Inte nu, Erik.\nERIK: Du måste komma till hamnen i kväll.\nANNA: Idag händer det.';
  assert.deepEqual(segmentsFromShots([{ dialogue }, { dialogue: 'HANDLAREN: Tidigt ute idag, Anna!' }]), [
    { characterName: 'ANNA', line: 'Inte nu, Erik.' },
    { characterName: 'ERIK', line: 'Du måste komma till hamnen i kväll.' },
    { characterName: 'ANNA', line: 'Idag händer det.' },
    { characterName: 'HANDLAREN', line: 'Tidigt ute idag, Anna!' },
  ]);
});

test('dialogue turns: continuation lines, slash-separated turns, screenplay cues, parentheticals', () => {
  assert.deepEqual(dialogueTurns('ANNA: Inte nu.\nJag har bråttom.\n\nERIK (V.O.): Vänta!'), [
    { characterName: 'ANNA', line: 'Inte nu. Jag har bråttom.' },
    { characterName: 'ERIK', line: 'Vänta!' },
  ]);
  assert.deepEqual(dialogueTurns('ANNA: Inte nu, Erik. / ERIK: Du måste komma.'), [
    { characterName: 'ANNA', line: 'Inte nu, Erik.' },
    { characterName: 'ERIK', line: 'Du måste komma.' },
  ]);
  assert.deepEqual(dialogueTurns('ANNA\n(tyst)\nInte nu.\nERIK\nDu måste.'), [
    { characterName: 'ANNA', line: 'Inte nu.' },
    { characterName: 'ERIK', line: 'Du måste.' },
  ]);
  assert.deepEqual(dialogueTurns('Regnet öser ner.\nANNA: Hej.'), [
    { characterName: 'Narrator', line: 'Regnet öser ner.' },
    { characterName: 'ANNA', line: 'Hej.' },
  ]);
  assert.deepEqual(dialogueTurns('Det är kallt, och/eller blåsigt.'), [
    { characterName: 'Narrator', line: 'Det är kallt, och/eller blåsigt.' },
  ]);
  assert.deepEqual(dialogueTurns('ANNA:'), []);
  assert.deepEqual(dialogueTurns(null), []);
});
