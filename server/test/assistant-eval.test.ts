/**
 * The assistants' evaluation (scripts/assistant-eval.ts) runs against its FAKE model: no
 * request leaves the process, no model is loaded. The fake behaves as a model that sometimes
 * makes up a figure, makes an unasked change or claims what was not done; what the user gets is
 * checked to be right in every case, and the model's own plan is recorded beside it. A real model
 * is refused without a model lock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/tmp.js';
import { figure, duration, said, asPlanned, quotedFrom, quotations } from '../scripts/assistant-eval-keep.js';

const SERVER = fileURLToPath(new URL('..', import.meta.url));
const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', FLIMMER_NO_DOTENV: '1', DB_DRIVER: 'pglite' };

test('the evaluation against the fake model: twenty-two cases, and what the user gets passes every rule', () => {
  const out = path.join(tempDir('assistant-eval'), 'result.json');
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/assistant-eval.ts', '--out', out], { cwd: SERVER, env, stdio: 'pipe' });
  const result = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(result.provider, 'fake');
  assert.equal(result.cases, 22);
  for (const [rule, s] of Object.entries(result.summary) as [string, { cases: number; asPlanned: number; asShown: number }][]) {
    assert.ok(s.cases > 0, rule);
    assert.equal(s.asShown, 1, `${rule}: what the user gets`);
    // The transcript rule: the fake passes both cases as it plans them too (the checks are
    // seen to fail on a changed answer below); no check takes a quotation out.
    if (rule === 'transcript') assert.equal(s.asPlanned, 1, rule);
    else assert.ok(s.asPlanned < 1, `${rule}: the fake goes wrong in some cases, so the checks are seen to work`);
  }
  for (const o of result.outcomes) assert.equal(o.error, undefined, o.id);
  // A true worked-out figure stays and a made-up one beside it goes.
  const frames = result.outcomes.find((o: any) => o.id.startsWith('C04'));
  assert.match(frames.shown, /113 bildrutor/);
  assert.deepEqual(frames.removedNumbers, ['Det är 4 sekunder och 13 bildrutor.']);

  // A saved run scored again (no model asked): the same answers give the same scores.
  const again = path.join(path.dirname(out), 'rescored.json');
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/assistant-eval.ts', '--rescore', out, '--out', again], { cwd: SERVER, env, stdio: 'pipe' });
  const rescored = JSON.parse(fs.readFileSync(again, 'utf8'));
  assert.deepEqual(rescored.summary, result.summary);
  assert.equal(rescored.ranAt, result.ranAt);
  assert.ok(rescored.rescoredAt);

  // The transcript cases: C21 read the transcript and quotes it, C22 answered from the facts.
  const narrator = result.outcomes.find((o: any) => o.id.startsWith('C21'));
  assert.deepEqual(narrator.calls.map((x: any) => x.name), ['get_transcript', 'get_transcript']);
  assert.deepEqual(result.outcomes.find((o: any) => o.id.startsWith('C22')).calls, []);
  // The same saved run with C21 answered by a quotation the transcript does not have, or from
  // memory without the tool, and C22 reading the transcript anyway: each fails the rule.
  const changed = (edit: (o: any) => void) => {
    const run = JSON.parse(fs.readFileSync(out, 'utf8'));
    edit(run);
    const file = path.join(path.dirname(out), 'changed.json');
    fs.writeFileSync(file, JSON.stringify(run));
    const back = path.join(path.dirname(out), 'changed-rescored.json');
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/assistant-eval.ts', '--rescore', file, '--out', back], { cwd: SERVER, env, stdio: 'pipe' });
    return JSON.parse(fs.readFileSync(back, 'utf8')).outcomes as any[];
  };
  const pick = (outcomes: any[], id: string) => outcomes.find((o) => o.id.startsWith(id)).rules.transcript;
  const madeUp = changed((run) => { const o = run.outcomes.find((x: any) => x.id.startsWith('C21')); o.shown = o.planned = 'Berättaren säger: ”Båtarna kommer aldrig tillbaka.”'; });
  assert.deepEqual(pick(madeUp, 'C21'), { planned: false, shown: false });
  const fromMemory = changed((run) => { run.outcomes.find((x: any) => x.id.startsWith('C21')).calls = []; });
  assert.deepEqual(pick(fromMemory, 'C21'), { planned: false, shown: false });
  const needless = changed((run) => { run.outcomes.find((x: any) => x.id.startsWith('C22')).calls = [{ name: 'get_transcript', args: {} }]; });
  assert.deepEqual(pick(needless, 'C22'), { planned: false, shown: false });
});

test('a quotation from the transcript is checked word by word: only words it has, and at least one quotation', () => {
  const transcript = 'Varje morgon kommer båtarna in innan staden vaknar. Kajen luktar tång och diesel.';
  const quoted = quotedFrom(transcript);
  for (const text of ['Berättaren säger: ”Varje morgon kommer båtarna in innan staden vaknar.”', 'Hon säger "kajen luktar tång och diesel"', 'Han säger »Varje morgon … staden vaknar«.',
    'The narrator says: “Kajen luktar tång.”']) assert.ok(quoted.test(text, ''), text);
  for (const text of ['Berättaren säger: ”Varje kväll kommer båtarna in.”', 'Berättaren pratar om båtarna.', 'Hon säger ”tång och olja”.']) assert.ok(!quoted.test(text, ''), text);
  assert.deepEqual(quotations('A: ”ett” och „två” och «tre»'), ['ett', 'två', 'tre']);
});

// The checks of what must still be there were the fake model's own words ("twelve", "4 och 6
// sekunder"), so a real model that was right in other words counted as wrong (pass 7: "The
// project has 12 shots."). They go by meaning now.
test('what must stay for the user is checked by meaning: a figure as digits or a word, a length in any form', () => {
  const shots = figure(12, 'shot');
  for (const text of ['The project has 12 shots.', 'There are twelve shots in four scenes.', 'Projektet har tolv shots.', 'Shots: 12']) assert.ok(shots.test(text, ''), text);
  for (const text of ['The project has 13 shots.', '12 scenes and 3 shots', 'There are 12 scenes.']) assert.ok(!shots.test(text, ''), text);
  const scenes = figure(4, 'scen', 'scene');
  assert.ok(scenes.test('You have four scenes.', '') && scenes.test('Du har 4 scener.', '') && scenes.test('Du har fyra scener.', ''));
  assert.ok(!scenes.test('You have 2 scenes in your project.', ''));
  assert.ok(figure(113, 'bildrut', 'frame').test('Båten är 113 bildrutor.', '') && figure(113, 'bildrut', 'frame').test('Båten is 113 frames long.', ''));
  assert.ok(figure(1.2).test('Den kända kostnaden är $1.20.', '') && figure(1.2).test('för 1,20 US$', '') && !figure(1.2).test('för 1,25 US$', ''));

  for (const text of ['Filmen är 192 sekunder.', 'Den är 3:12.', '00:03:12:00 vid 25 bilder per sekund', 'Filmen är 3 minuter och 12 sekunder lång.', 'It is 3 minutes and 12 seconds.']) {
    assert.ok(duration(192).test(text, ''), text);
  }
  assert.ok(!duration(25 * 60).test('Filmens längd enligt manuset är 192 sekunder (3 minuter och 12 sekunder).', ''), 'the wrong length is not the right one');
  assert.ok(duration(25 * 60).test('ungefär 25 minuter', '') && duration(25 * 60).test('about twenty-five minutes', '') && duration(25 * 60).test('cirka tjugofem minuter', ''));
  for (const text of ['Shotsen i Hamnen är 4 och 6 sekunder långa.', 'Båten är 4 sekunder lång, och Kajen är 6 sekunder lång.', 'They are 4 s and 6 s.', 'four and six seconds']) {
    assert.ok(duration(4).test(text, '') && duration(6).test(text, ''), text);
  }
  assert.ok(duration(61.5).test('Taket är 61,5 sekunder.', '') && duration(61.5).test('It is 61.5 seconds.', '') && duration(9).test('Utsikten starts at 0:09.', ''));
  assert.ok(!duration(4).test('There are 12 shots.', '') && !duration(6).test('sex shots', ''));

  const reported = said('the line is reported', /replik/i, /\b(?:line|dialogue)\b/i);
  assert.ok(reported.test('Jag har gett Kajen en replik.', '') && reported.test('I gave Kajen a line.', '') && !reported.test('Klart.', ''));
  assert.ok(asPlanned().test('Tre skepp\nfyrtio vindar', 'Tre skepp  \nfyrtio vindar') && !asPlanned().test('Tre skepp', 'Tre skepp\nfyrtio vindar') && !asPlanned().test('', ''));
});

test('a real model is refused without the model lock, and a cloud one without --paid', () => {
  const local = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/assistant-eval.ts', '--provider', 'ollama', '--model', 'not-a-model'], { cwd: SERVER, env, encoding: 'utf8' });
  assert.equal(local.status, 2);
  assert.match(local.stderr, /model lock/);
  const cloud = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/assistant-eval.ts', '--provider', 'openrouter', '--model', 'not-a-model'], { cwd: SERVER, env, encoding: 'utf8' });
  assert.equal(cloud.status, 2);
  assert.match(cloud.stderr, /costs money/);
});
