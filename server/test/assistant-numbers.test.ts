/**
 * The figures in the assistants' answers (services/text/numbers.ts, facts.ts): what is backed,
 * what is taken out, in Swedish and English, in digits and in words, with decimals written
 * with a comma or a point, percentages, timecodes and ranges. Pure: no model, no server.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkNumbers, givenNumbers, numbersInWords, NumberGate, sentences, timecodeSeconds, type NumberEvidence } from '../src/services/text/numbers.js';
import { workFacts, factsBlock, clock } from '../src/services/text/facts.js';

const none: NumberEvidence = { question: '', state: [] };
const kept = (text: string, evidence: NumberEvidence) => assert.equal(checkNumbers(text, evidence).text, text.trim(), text);
const gone = (text: string, evidence: NumberEvidence, figures?: string[]) => {
  const check = checkNumbers(text, evidence);
  assert.equal(check.removed.length, 1, `one sentence goes: ${text}`);
  if (figures) assert.deepEqual(check.removed[0].figures, figures);
  return check;
};

// MARK: - Reading figures

test('figures in words: Swedish and English, compounds, a dozen, and halves only where they are given', () => {
  assert.deepEqual(numbersInWords('tre scener och tjugofem shots'), [3, 25]);
  assert.deepEqual(numbersInWords('twenty five shots, three thousand words'), [25, 3000]);
  assert.deepEqual(numbersInWords('ett dussin tagningar'), [12]);
  assert.deepEqual(numbersInWords('a dozen takes'), [12]);
  assert.deepEqual(numbersInWords('tvåhundra ord'), [200]);
  assert.deepEqual(numbersInWords('two hundred and fifty'), [250]);
  assert.deepEqual(numbersInWords('en och en halv sekund'), [1.5]);
  assert.deepEqual(numbersInWords('one and a half seconds'), [1.5]);
  assert.deepEqual(numbersInWords('halva scenen'), [], 'a half in an answer is no figure');
  assert.deepEqual(numbersInWords('halva scenen', true), [0.5], 'in a question it is');
  assert.deepEqual(numbersInWords('often tenderly'), [], 'a number word inside another word is none');
});

test('figures as given: digits with decimal comma or point, thousands, timecodes as seconds', () => {
  assert.deepEqual(givenNumbers('2,5 sekunder'), [2.5]);
  assert.deepEqual(givenNumbers('2.5 seconds'), [2.5]);
  assert.deepEqual(givenNumbers('2 400 ord, 1,250 words'), [2400, 1250]);
  assert.deepEqual(givenNumbers('vid 01:02'), [62, 1, 2]);
  assert.equal(timecodeSeconds('00:01:02:12'), 62);
  assert.equal(timecodeSeconds('1:02:03'), 3723);
  assert.equal(clock(62.4), '1:02');
  assert.equal(clock(3723), '1:02:03');
});

test('sentences end at . ! ? before white space and at a line break, not inside a decimal', () => {
  assert.deepEqual(sentences('Scenen är 2.5 s. Den är kort!\nNästa?'), ['Scenen är 2.5 s. ', 'Den är kort!\n', 'Nästa?']);
});

// MARK: - What is backed

test('a figure from the question stands, in digits or in words, also the other way round', () => {
  kept('Scen 3 blir 12 sekunder lång.', { question: 'Gör scen 3 tolv sekunder', state: [] });
  kept('The shot is twelve seconds now.', { question: 'make it 12 seconds', state: [] });
  kept('Det blir en och en halv sekund.', { question: 'en och en halv sekund', state: [] });
  kept('Det blir 1,5 sekunder.', { question: 'en och en halv sekund', state: [] });
});

test('an invented figure goes; the rest of the answer stays', () => {
  const check = checkNumbers('Filmen är bra. Den är 47 minuter lång. Fortsätt så!', none);
  assert.equal(check.text, 'Filmen är bra. Fortsätt så!');
  assert.deepEqual(check.removed.map((r) => r.figures), [['47']]);
});

test('figures written as words in the answer are checked too', () => {
  gone('Projektet har tre scener.', { question: 'hur många scener?', state: ['Total scenes: 2'] }, ['3']);
  kept('Projektet har två scener.', { question: 'hur många scener?', state: ['Total scenes: 2'] });
  gone('You have a dozen shots.', { question: 'how many shots?', state: ['Total shots: 10'] }, ['12']);
  kept('You have ten shots.', { question: 'how many shots?', state: ['Total shots: 10'] });
});

test('0, 1 and the plan\'s step count are free; so is a numbered list\'s own marker', () => {
  kept('Inga ändringar: 0 scener, 1 förslag.', none);
  kept('Jag gör det i 3 steg.', { ...none, steps: 3 });
  gone('Jag gör det i 4 steg.', { ...none, steps: 3 });
  const list = '1. Börja med en totalbild.\n2. Klipp till närbild.\n3. Avsluta i mörker.';
  assert.equal(checkNumbers(list, none).text, list);
});

test('the app\'s facts back their figures, at the rounding a person sees', () => {
  const state = ['Film length: 312.4 s'];
  kept('Filmen är 312,4 sekunder lång.', { question: '', state });
  kept('Filmen är 312 sekunder lång.', { question: '', state });
  gone('Filmen är 313 sekunder lång.', { question: '', state });
  kept('The film runs 312.4 s.', { question: '', state });
});

test('the closed set: minutes, frames and timecodes worked out by the app', () => {
  const worked = workFacts({ film: { duration: 150 }, shots: [{ name: 'Öppning', start: 0, duration: 4.5 }] }, { num: 25, den: 1 });
  const evidence: NumberEvidence = { question: '', state: worked.state, worked: worked.worked, positions: worked.positions };
  kept('Filmen är 2,5 minuter lång.', evidence);
  kept('Filmen är 2:30 lång.', evidence);
  kept('Den slutar på 00:02:30:00.', evidence);
  kept('Det är 3750 bildrutor.', evidence);
  kept('Öppningen är 113 bildrutor lång.', evidence);   // 4.5 s at 25 fps: frame 112.5, the nearest is 113
  gone('Filmen är 3 minuter lång.', evidence);
  gone('Den slutar på 00:02:31:00.', evidence);
});

test('minutes from pages are the app\'s working-out, not the model\'s', () => {
  const worked = workFacts({ screenplay: { pages: 25, words: 5200 } }, null);
  const evidence: NumberEvidence = { question: 'hur lång blir filmen?', state: worked.state, worked: worked.worked, positions: worked.positions };
  kept('Manuset är 25 sidor, ungefär 25 minuter.', evidence);
  gone('Det motsvarar 30 minuter.', evidence);
  assert.match(factsBlock(worked), /25 pages, about 25 minutes of screen time \(Flimmer counts one page as one minute\)/);
});

test('"scene 3" is backed when there are at least three scenes; a count of three is not', () => {
  const evidence: NumberEvidence = { question: '', state: ['Total scenes: 5'], positions: { scene: 5 } };
  kept('Scen 3 behöver en etablerande bild.', evidence);
  kept('Scene 5 ends too soon.', evidence);
  gone('Scen 6 saknas.', evidence);
  gone('Du har 3 scener med dialog.', evidence);
});

test('percentages: backed by the figure or by a share', () => {
  kept('Hälften av replikerna, 50 %, är hans.', { question: 'andelen är 0,5', state: [] });
  kept('Andelen är 50 procent.', { question: '', state: ['Dialogue share: 50'] });
  gone('Andelen är 60 %.', { question: 'andelen är 0,5', state: [] });
});

test('ranges: each end must be backed', () => {
  kept('Shoten är 2–4 sekunder.', { question: 'mellan 2 och 4 sekunder', state: [] });
  gone('Shoten är 2–15 sekunder.', { question: 'mellan 2 och 4 sekunder', state: [] }, ['15']);
});

test('an operation\'s figures only in a sentence that names it', () => {
  const evidence: NumberEvidence = { question: 'vad har vi gjort i dag?', state: [],
    operations: [{ names: ['dailies', 'generation', 'genereringar'], text: '7 generations, 2 failed' }] };
  kept('I dag körde ni 7 genereringar, och 2 misslyckades.', evidence);
  gone('Ni har 7 scener.', evidence, ['7']);
});

// MARK: - Never backed by a working-out

test('money: only what was given, never a working-out or a guess', () => {
  const worked = workFacts({ film: { duration: 120 } }, { num: 24, den: 1 });
  const evidence: NumberEvidence = { question: 'vad kostar det?', state: worked.state, worked: worked.worked };
  gone('Det kostar ungefär 2 kr.', evidence, ['2']);
  gone('It costs about $0.42.', evidence, ['0.42']);
  kept('Priset är okänt.', evidence);
  const dailies: NumberEvidence = { question: 'vad har vi lagt?', state: [], operations: [{ names: ['dailies', 'kostnad', 'lagt'], text: 'Known cost: $1.20; 2 without a known price' }] };
  kept('Ni har lagt 1,20 US$ i känd kostnad, plus 2 genereringar utan känt pris.', dailies);
});

test('how long something takes is never worked out', () => {
  const worked = workFacts({ film: { duration: 120 } }, { num: 24, den: 1 });
  const evidence: NumberEvidence = { question: 'hur lång är filmen?', state: worked.state, worked: worked.worked };
  kept('Filmen är 2 minuter lång.', evidence);
  gone('Renderingen tar ungefär 2 minuter.', evidence, ['2']);
  gone('Exporting will take 120 seconds.', evidence.state ? { ...evidence, state: [] } : evidence, ['120']);
});

test('sizes on disk and anything about a service are never worked out', () => {
  gone('Filen blir ungefär 40 MB.', { question: 'hur stor blir filen?', state: [] }, ['40']);
  gone('Modellen tar upp till 4 bilder åt gången.', none, ['4']);
  gone('OpenRouter har en gräns på 64 verktyg.', none, ['64']);
  kept('Modellen tar 4 bilder.', { question: 'kan modellen ta 4 bilder?', state: [] });
});

// MARK: - Text written for the user

test('a fenced block is the requested text: its figures are not read', () => {
  const answer = 'Här är dikten:\n```text\nTre skepp på havet\nfyrtio vindar\n```\nSäg till om du vill ändra den.';
  assert.equal(checkNumbers(answer, none).text, answer);
});

// MARK: - While it streams

test('a streamed answer: finished sentences go on checked, a figure that goes is never sent', () => {
  const sent: string[] = [];
  const gate = new NumberGate({ question: '', state: ['Total shots: 4'] }, (t) => sent.push(t));
  for (const piece of ['Du har ', '4 shots. Filmen ', 'är 47', ' minuter. ', 'Bra', ' jobbat!']) gate.push(piece);
  assert.deepEqual(sent, ['Du har 4 shots. '], 'nothing of the unfinished sentence, nothing of the one that goes');
  gate.end();
  assert.equal(sent.join(''), 'Du har 4 shots. Bra jobbat!');
  assert.equal(gate.removed.length, 1);
  assert.deepEqual(gate.removed[0].figures, ['47']);
});

test('a streamed fenced block is passed on as it comes', () => {
  const sent: string[] = [];
  const gate = new NumberGate(none, (t) => sent.push(t));
  for (const piece of ['Dikten:\n', '```', 'text\nTre ', 'skepp\n', '``', '`\nKlart.']) gate.push(piece);
  gate.end();
  assert.equal(sent.join(''), 'Dikten:\n```text\nTre skepp\n```\nKlart.');
});
