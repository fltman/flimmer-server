/**
 * The voice list: every voice of the user's ElevenLabs account is listed, the user's own cloned
 * voices included and marked. The answers are made up in the
 * documented form of `GET /v1/voices` (`voices[].voice_id / name / category / preview_url`);
 * no voice here is a real person's. No network, no database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { listedVoices, CLONED_VOICE_CATEGORIES } = await import('../src/services/elevenlabs.js');

test('the user\'s own cloned voices are listed with the others, and marked as cloned', () => {
  const answer = {
    voices: [
      { voice_id: 'premade-1', name: 'Berättaren', category: 'premade', preview_url: 'https://storage.example.test/p1.mp3' },
      { voice_id: 'clone-1', name: 'Min egen röst', category: 'cloned', preview_url: '' },
      { voice_id: 'clone-2', name: 'Studioklonen', category: 'professional' },
      { voice_id: 'made-1', name: 'Påhittad', category: 'generated' },
      { voice_id: 'no-category', name: 'Utan kategori' },
      { name: 'Utan id', category: 'cloned' },
      { voice_id: 'no-name', category: 'premade' },
    ],
  };
  assert.deepEqual(listedVoices(answer), [
    { voiceId: 'premade-1', name: 'Berättaren', category: 'premade', cloned: false, previewUrl: 'https://storage.example.test/p1.mp3' },
    { voiceId: 'clone-1', name: 'Min egen röst', category: 'cloned', cloned: true, previewUrl: '' },
    { voiceId: 'clone-2', name: 'Studioklonen', category: 'professional', cloned: true, previewUrl: '' },
    { voiceId: 'made-1', name: 'Påhittad', category: 'generated', cloned: false, previewUrl: '' },
    { voiceId: 'no-category', name: 'Utan kategori', category: 'custom', cloned: false, previewUrl: '' },
    { voiceId: 'no-name', name: 'no-name', category: 'premade', cloned: false, previewUrl: '' },
  ]);
  assert.deepEqual([...CLONED_VOICE_CATEGORIES], ['cloned', 'professional']);
});

test('an answer that is not a voice list gives no voices, never a half list', () => {
  for (const answer of [null, undefined, {}, { voices: null }, { voices: 'x' }, 'x', 3]) assert.deepEqual(listedVoices(answer), []);
});
