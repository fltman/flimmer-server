import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATES, localizeTemplate, matchesShape, resolveTemplateLang, templateText, translation } from '../src/lib/templates.js';

test('template language comes from ?lang=, English otherwise', () => {
  assert.equal(resolveTemplateLang(undefined), 'en');
  assert.equal(resolveTemplateLang('sv'), 'sv');
  assert.equal(resolveTemplateLang('sv-SE'), 'sv');
  assert.equal(resolveTemplateLang('SV'), 'sv');
  assert.equal(resolveTemplateLang('en'), 'en');
  assert.equal(resolveTemplateLang('de'), 'en');
  assert.equal(resolveTemplateLang(['sv']), 'en');
});

test('every built-in template has a Swedish translation with the same structure', () => {
  for (const t of TEMPLATES) {
    const sv = translation('sv', t.id);
    assert.ok(sv, `no Swedish text for ${t.id}`);
    assert.ok(matchesShape(t, sv), `Swedish text for ${t.id} does not match its structure`);
  }
});

test('localizing keeps ids, shot types, camera movements and durations; only text changes', () => {
  for (const t of TEMPLATES) {
    const sv = localizeTemplate(t, 'sv');
    assert.equal(sv.id, t.id);
    assert.equal(sv.category, t.category);
    assert.equal(sv.estimatedDuration, t.estimatedDuration);
    const strip = (x: typeof t) => x.stories.map((st) => st.scenes.map((sc) => sc.shots.map(({ shotType, cameraMovement, duration }) => ({ shotType, cameraMovement, duration }))));
    assert.deepEqual(strip(sv), strip(t));
    assert.deepEqual(templateText(sv), translation('sv', t.id));
    assert.equal(localizeTemplate(t, 'en'), t);
  }
  const short = localizeTemplate(TEMPLATES.find((t) => t.id === 'short-film')!, 'sv');
  assert.equal(short.stories[0].name, 'Akt 1: Uppbyggnad');
  assert.equal(short.stories[0].scenes[0].name, 'Scen 1: Öppning');
  // English stays as it was (projects made from templates before are unaffected).
  assert.equal(TEMPLATES.find((t) => t.id === 'short-film')!.stories[0].name, 'Act 1: Setup');
});

test('Swedish template text has no English left in it', () => {
  const english = /\b(Scene|Act|Shot|Main Story|Opening|Closing|Interview|Character|Product)\b/;
  for (const t of TEMPLATES) {
    const text = templateText(localizeTemplate(t, 'sv'));
    const all = [text.name, text.description, ...text.stories.flatMap((st) => [st.name, ...st.scenes.flatMap((sc) => [sc.name, sc.description, ...sc.shots])])];
    for (const s of all) assert.doesNotMatch(s, english, `${t.id}: "${s}"`);
  }
});
