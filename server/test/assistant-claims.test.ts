/**
 * Claims about what was done (services/text/claims.ts), what the question asked for
 * (services/text/asked.ts), and both in a Copilot turn against a FAKE model (no request leaves
 * the process; the model name is not a model). Pure apart from the fake.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

// No database is opened (the fake model answers; nothing is persisted), and no key is a key.
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/none', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '',
  ANTHROPIC_API_KEY: '', XAI_API_KEY: '', BERGET_API_KEY: '', GRUNDEN_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
const { checkClaims, claimsAChange, kindsNamed } = await import('../src/services/text/claims.js');
const { askedFor, withAsked } = await import('../src/services/text/asked.js');
const { checkAnswer, AnswerGate } = await import('../src/services/text/answer.js');
const { chatSchema, copilotTurn, markAsked } = await import('../src/lib/copilot-turn.js');

// MARK: - Claims

test('what counts as a claim that something was done', () => {
  for (const s of ['Klart!', 'Done.', 'I added a scene on the roof.', 'Jag har skrivit om scen 2.', 'Added two shots.', 'Tre shots har lagts till.',
    "I've shortened the dialogue.", 'Lade till en lapp.', 'Scenen är nu ändrad.']) assert.ok(claimsAChange(s), s);
  for (const s of ['Vill du att jag lägger till en scen?', 'Scenen gjordes i en tagning i berättelsen.', 'Här är ett förslag på en ny scen.',
    'The scene was made in one take.', 'Det här kan du göra själv.']) assert.ok(!claimsAChange(s), s);
  assert.deepEqual(kindsNamed('Jag har skrivit om scen 2 och två shots.'), ['scene', 'shot']);
});

test('when nothing planned was done, the model\'s summary is not shown at all', () => {
  const check = checkClaims('Klart! Jag har tagit bort scenen.', { done: [], notDone: ['scene'] });
  assert.equal(check.text, null);
  assert.equal(check.summaryWithheld, true);
});

test('a claim stands only for what was done; one that names nothing only when nothing was left undone', () => {
  const partial = checkClaims('Jag har lagt till två shots. Jag har också skrivit om scenen. Säg till om du vill ha mer.', { done: ['shot'], notDone: ['scene'] });
  assert.equal(partial.text, 'Jag har lagt till två shots. Säg till om du vill ha mer.');
  assert.deepEqual(partial.removed, ['Jag har också skrivit om scenen.']);
  assert.equal(checkClaims('Klart!', { done: ['shot'], notDone: ['scene'] }).text, '', 'cannot tell what it means: it goes');
  assert.equal(checkClaims('Klart!', { done: ['shot'], notDone: [] }).text, 'Klart!');
  assert.equal(checkClaims('Jag har lagt till en scen.', { done: [], notDone: [] }).text, '', 'nothing ran at all');
  assert.equal(checkClaims('Här är scenen:\n```\nINT. KÖK – NATT\nJag har skrivit om allt.\n```', { done: [], notDone: [] }).text,
    'Här är scenen:\n```\nINT. KÖK – NATT\nJag har skrivit om allt.\n```', 'a fenced block is the requested text');
});

test('a streamed answer is checked for claims a sentence at a time', () => {
  const sent: string[] = [];
  const context = { done: ['shot' as const], notDone: ['scene' as const] };
  const gate = new AnswerGate({ question: '', state: [] }, () => context, (t) => sent.push(t));
  for (const piece of ['Jag har lagt till ett shot. ', 'Jag har ', 'skrivit om scenen. ', 'Klart.']) gate.push(piece);
  gate.end();
  assert.equal(sent.join(''), 'Jag har lagt till ett shot. ');
  assert.deepEqual(gate.result().withheld, { numbers: 0, claims: 2 });
  const whole: string[] = [];
  const nothing = new AnswerGate({ question: '', state: [] }, () => ({ done: [], notDone: ['scene'] }), (t) => whole.push(t));
  nothing.push('Klart, scenen är borta. ');
  nothing.end();
  assert.deepEqual(whole, []);
  assert.equal(nothing.result().summaryWithheld, true);
});

test('figures and claims together: what the user reads', () => {
  const checked = checkAnswer('Jag har lagt till 3 shots. Filmen är nu 47 minuter.', { question: 'lägg till 3 shots', state: [] }, { done: ['shot'], notDone: [] });
  assert.equal(checked.text, 'Jag har lagt till 3 shots.');
  assert.deepEqual(checked.withheld, { numbers: 1, claims: 0 });
});

// MARK: - Asked for

test('"asked for": the user\'s own words, from this message, asking for a change', () => {
  assert.deepEqual(askedFor('skriv om scen 3', 'Kan du skriva om scen 3? Skriv om scen 3 tack'), { asked: true });
  assert.deepEqual(askedFor('Gör replikerna kortare', 'Gör replikerna i scen 2 kortare'), { asked: false, reason: 'not_in_message' });
  assert.deepEqual(askedFor('Gör replikerna i scen 2 kortare', 'gör replikerna i scen 2 KORTARE!'), { asked: true });
  assert.deepEqual(askedFor('Vad tycker du om scen 3', 'Vad tycker du om scen 3?'), { asked: false, reason: 'no_change_word' });
  assert.deepEqual(askedFor('add a scene on the roof', 'Please add a scene on the roof.'), { asked: true });
  assert.deepEqual(askedFor('what do you think', 'What do you think of the ending?'), { asked: false, reason: 'no_change_word' });
  assert.deepEqual(askedFor(undefined, 'Skriv en dikt'), { asked: false, reason: 'no_quote' });
  assert.deepEqual(askedFor('', 'Skriv en dikt'), { asked: false, reason: 'no_quote' });
  assert.deepEqual(askedFor('skriv om scenen', 'Skriv en dikt om havet'), { asked: false, reason: 'not_in_message' }, 'invented words');
  const params = withAsked({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false });
  assert.deepEqual(Object.keys(params.properties as object), ['id', 'asked']);
  assert.deepEqual(params.required, ['id'], 'not required: leaving it out makes a proposal');
});

test('markAsked: asked words are taken off; an unasked change is a proposal; a reading call never is', () => {
  assert.deepEqual(markAsked({ type: 'create_scene', name: 'Taket', asked: 'lägg till en scen' }, 'Lägg till en scen på taket', false), { type: 'create_scene', name: 'Taket' });
  assert.deepEqual(markAsked({ type: 'create_scene', name: 'Taket' }, 'Vad tycker du om slutet?', false), { type: 'create_scene', name: 'Taket', proposal: true });
  assert.deepEqual(markAsked({ type: 'sibling_call', id: 'c', tool: 'jammer_get_transcript', args: {} }, 'Vad sägs i klippet?', true),
    { type: 'sibling_call', id: 'c', tool: 'jammer_get_transcript', args: {} });
});

// MARK: - A Copilot turn

function fake(replies: { content?: string; tool_calls?: { id: string; name: string; args: Record<string, unknown> }[] }[]) {
  const requests: any[] = [];
  return {
    requests,
    transport: async (body: Record<string, unknown>) => {
      requests.push(body);
      const r = replies.shift()!;
      return { content: r.content ?? null, tool_calls: r.tool_calls?.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })) };
    },
  };
}
const context = { projectId: 'p1', projectName: 'Testfilmen', sceneCount: 4, shotCount: 12 };

test('Copilot: the app\'s figures reach the prompt, a made-up one is held back, an unasked change is a proposal', async () => {
  const llm = fake([{ content: JSON.stringify({
    message: 'Projektet har 4 scener och 12 shots. Filmen är 3 minuter och 12 sekunder. Den slutar 00:03:12:00. Jag föreslår en scen till. Renderingen tar 5 minuter.',
    actions: [{ type: 'create_scene', name: 'Taket' }],
  }) }]);
  const body = chatSchema.parse({ message: 'Hur lång är filmen?', context: { ...context, facts: { film: { duration: 192 } } } });
  const turn = await copilotTurn(body, { systemPrompt: 'S', tools: [], handlers: {}, transport: llm.transport, rate: { num: 25, den: 1 } });
  const system = llm.requests[0].messages[0].content as string;
  assert.match(system, /Film length: 192 s \(3:12, 3\.2 min, 00:03:12:00, 4800 frames\)/);
  assert.equal(turn.message, 'Projektet har 4 scener och 12 shots. Filmen är 3 minuter och 12 sekunder. Den slutar 00:03:12:00. Jag föreslår en scen till.');
  assert.deepEqual(turn.withheld, { numbers: 1, claims: 0 });
  assert.deepEqual(turn.actions, [{ type: 'create_scene', name: 'Taket', proposal: true }]);
});

test('Copilot: an asked change is an action as before; a claim that it is done goes (nothing runs until the click)', async () => {
  const llm = fake([{ content: JSON.stringify({
    message: 'Jag har lagt till scenen på taket. Klicka för att skapa den.',
    actions: [{ type: 'create_scene', name: 'Taket', asked: 'Lägg till en scen på taket' }],
  }) }]);
  const turn = await copilotTurn(chatSchema.parse({ message: 'Lägg till en scen på taket', context }), { systemPrompt: 'S', tools: [], handlers: {}, transport: llm.transport });
  assert.equal(turn.message, 'Klicka för att skapa den.');
  assert.deepEqual(turn.withheld, { numbers: 0, claims: 1 });
  assert.deepEqual(turn.actions, [{ type: 'create_scene', name: 'Taket' }]);
});

test('Copilot: when every sibling call failed, the model\'s summary is not shown', async () => {
  const llm = fake([{ content: '{"message":"Klart: volymen är uppskruvad.","actions":[]}' }]);
  const gain = { name: 'jammer_gain', description: 'Change the level.', parameters: { type: 'object', properties: { db: { type: 'number' } }, required: ['db'] } };
  const body = chatSchema.parse({
    context, clientTools: [gain],
    toolResults: [{ id: 'c1', tool: 'jammer_gain', args: { db: 6 }, result: { status: 'failed', error: 'Jämmer is not running.' } }],
    history: [{ role: 'user', content: 'Skruva upp volymen' }, { role: 'assistant', content: '' }],
  });
  const turn = await copilotTurn(body, { systemPrompt: 'S', tools: [], handlers: {}, transport: llm.transport });
  assert.equal(turn.message, '');
  assert.equal(turn.summaryWithheld, true);
});

test('Copilot: a figure from a tool\'s result stands in a sentence about that tool, not elsewhere', async () => {
  const llm = fake([
    { tool_calls: [{ id: 't1', name: 'get_production_dailies', args: { sinceHours: 24 } }] },
    { content: '{"message":"I dag gick 7 genereringar. Ni har 7 karaktärer.","actions":[]}' },
  ]);
  const tool = { type: 'function' as const, function: { name: 'get_production_dailies', description: 'd', parameters: { type: 'object', properties: {} } } };
  const turn = await copilotTurn(chatSchema.parse({ message: 'Vad hände i dag?', context }), {
    systemPrompt: 'S', tools: [tool], transport: llm.transport, handlers: { get_production_dailies: async () => '7 generations today' },
  });
  assert.equal(turn.message, 'I dag gick 7 genereringar.');
  assert.deepEqual(turn.withheld, { numbers: 1, claims: 0 });
});
