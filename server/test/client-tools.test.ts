/**
 * Copilot client tools: validation of `clientTools` and `toolResults`, the
 * tool loop stopping at a client tool, the `sibling_call` actions and the continuation.
 *
 * The LLM is a fake transport; provider keys are blanked and every fetch fails the test, so
 * nothing here can reach a provider or a sibling app.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/none',
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  GOOGLE_AI_API_KEY: '', GOOGLE_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});

const { clientToolsSchema, clientToolProblems, clientToolsPrompt, continuationMessages, MAX_CLIENT_TOOLS, MAX_TOOL_RESULT_BYTES } =
  await import('../src/lib/client-tools.js');
const { chatSchema, contextBlock, copilotTurn, parseReply } = await import('../src/lib/copilot-turn.js');
const { ASKED_PARAMETER } = await import('../src/services/text/asked.js');
const { runToolLoop } = await import('../src/services/llm.js');
type Transport = NonNullable<Parameters<typeof runToolLoop>[3]>['transport'];

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = (async (input: unknown) => {
    throw new Error(`blocked outbound fetch in a test: ${String(input)}`);
  }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

// Jämmer's operations as the app turns them into tools (names `jammer_<op>`).
const gain = {
  name: 'jammer_gain',
  description: 'Changes the level of the range (the whole document without a range or selection).',
  parameters: {
    type: 'object',
    properties: { db: { type: 'number', description: 'Change in dB.' }, start: { type: 'number', minimum: 0 }, end: { type: 'number', minimum: 0 } },
    required: ['db'],
    additionalProperties: false,
  },
};
const echo = {
  name: 'jammer_echo',
  description: 'Adds a feedback echo.',
  parameters: {
    type: 'object',
    properties: {
      delay: { type: 'number', minimum: 0.02, maximum: 2 },
      feedback: { type: 'number', minimum: 0, maximum: 0.95 },
      mix: { type: 'number', minimum: 0, maximum: 1 },
      tracks: { type: 'array', items: { type: 'string' } },
      tail: { type: 'boolean' },
    },
    required: ['delay'],
  },
};
const restore = {
  name: 'jammer_restore',
  description: 'Repairs audio (a job).',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string', 'x-in': 'path' }, kind: { type: 'string', enum: ['dehum', 'declip'] } },
    required: ['id', 'kind'],
  },
};
const context = { projectId: 'p1', projectName: 'Pilot' };

/** A fake LLM: answers the queued replies in order and records every request body. */
function fakeLLM(replies: { content?: string | null; tool_calls?: { id: string; name: string; args: unknown }[] }[]) {
  const requests: Record<string, any>[] = [];
  const transport: Transport = async (body) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    const next = replies.shift();
    if (!next) throw new Error('fake LLM: no reply queued');
    return {
      content: next.content ?? null,
      tool_calls: next.tool_calls?.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    };
  };
  return { transport, requests };
}

const serverTool = {
  type: 'function' as const,
  function: { name: 'get_characters', description: 'Characters.', parameters: { type: 'object', properties: {}, required: [] } },
};

// MARK: - Validation

test('clientTools accepts JSON-Schema-shaped tools, x-in included', () => {
  assert.equal(clientToolsSchema.safeParse([gain, echo, restore]).success, true);
  assert.equal(clientToolsSchema.safeParse([]).success, true);
});

test('clientTools refuses bad names, duplicates and non-schema parameters', () => {
  const bad = (tools: unknown) => assert.equal(clientToolsSchema.safeParse(tools).success, false, JSON.stringify(tools).slice(0, 120));
  bad([{ ...gain, name: 'jammer.gain' }]);            // dots are not allowed by providers
  bad([{ ...gain, name: 'a'.repeat(65) }]);
  bad([{ ...gain, name: '' }]);
  bad([{ ...gain, name: 'jammer gain' }]);
  bad([gain, gain]);                                   // duplicate
  bad([{ ...gain, parameters: { type: 'string' } }]);  // not an object schema
  bad([{ ...gain, parameters: { type: 'object', properties: [] } }]);
  bad([{ ...gain, parameters: { type: 'object', properties: { db: 'number' } } }]);
  bad([{ ...gain, parameters: { type: 'object', properties: { db: { type: 'decimal' } } } }]);
  bad([{ ...gain, parameters: { type: 'object', properties: {}, required: ['db'] } }]);
  bad([{ ...gain, parameters: { type: 'object', properties: { id: { type: 'string', 'x-in': 'header' } } } }]);
  bad([{ ...gain, extra: true }]);                     // strict
  bad([{ name: 'x', parameters: gain.parameters }]);   // no description
});

test('clientTools has a count cap and a size cap', () => {
  const many = Array.from({ length: MAX_CLIENT_TOOLS + 1 }, (_, i) => ({ ...gain, name: `jammer_op${i}` }));
  assert.equal(clientToolsSchema.safeParse(many).success, false);
  const big = Array.from({ length: 20 }, (_, i) => ({ ...gain, name: `jammer_big${i}`, description: 'x'.repeat(4000) }));
  assert.equal(clientToolsSchema.safeParse(big).success, false);
});

test('client tools may not shadow server tools; results must answer listed tools', () => {
  assert.deepEqual(clientToolProblems([gain], ['get_characters']), []);
  assert.equal(clientToolProblems([{ ...gain, name: 'get_characters' }], ['get_characters']).length, 1);
  const results = [{ id: 'c1', tool: 'jammer_echo', args: {}, result: 'ok' }];
  assert.equal(clientToolProblems([gain], [], results).length, 1);
  assert.deepEqual(clientToolProblems([gain, echo], [], results), []);
});

test('chat body: a message, or toolResults with their clientTools, never both', () => {
  assert.equal(chatSchema.safeParse({ message: 'hej', context }).success, true);
  assert.equal(chatSchema.safeParse({ context }).success, false);
  const toolResults = [{ id: 'c1', tool: 'jammer_gain', args: { db: 6 }, result: { status: 'done' } }];
  assert.equal(chatSchema.safeParse({ context, clientTools: [gain], toolResults }).success, true);
  assert.equal(chatSchema.safeParse({ context, toolResults }).success, false);
  assert.equal(chatSchema.safeParse({ message: 'hej', context, clientTools: [gain], toolResults }).success, false);
  assert.equal(chatSchema.safeParse({ message: 'hej', context, clientTools: [{ ...gain, name: 'bad.name' }] }).success, false);
  const clip = { id: 't1', name: 'Repliken', duration: 3.5, timelineOffset: 2, sampleRate: 48000 };
  assert.equal(chatSchema.safeParse({ message: 'hej', context: { ...context, selectedAudioClip: clip } }).success, true);
});

// MARK: - The loop

test('a client tool call stops the loop and becomes sibling_call actions', async () => {
  const llm = fakeLLM([{
    content: '',
    tool_calls: [
      { id: 'call_1', name: 'jammer_gain', args: { db: 6, asked: 'Skruva upp volymen' } },
      { id: 'call_2', name: 'jammer_echo', args: { delay: 0.3, feedback: 0.4, mix: 0.35, tail: true, asked: 'lägg på ett eko' } },
    ],
  }]);
  const body = chatSchema.parse({
    message: 'Skruva upp volymen och lägg på ett eko på det här klippet', clientTools: [gain, echo],
    context: { ...context, selectedAudioClip: { id: 't1', name: 'Repliken', duration: 3.5, timelineOffset: 2 } },
  });
  const turn = await copilotTurn(body, { systemPrompt: 'SYSTEM', tools: [serverTool], handlers: {}, transport: llm.transport });

  assert.equal(llm.requests.length, 1, 'the server did not go on after the client tool');
  assert.deepEqual(turn.actions, [
    { type: 'sibling_call', id: 'call_1', tool: 'jammer_gain', args: { db: 6 } },
    { type: 'sibling_call', id: 'call_2', tool: 'jammer_echo', args: { delay: 0.3, feedback: 0.4, mix: 0.35, tail: true } },
  ]);
  assert.equal(turn.userMessage, body.message);

  // The model saw the client tools next to the server's, unchanged, and the clip in the prompt.
  const names = llm.requests[0].tools.map((t: any) => t.function.name);
  assert.deepEqual(names, ['get_characters', 'jammer_gain', 'jammer_echo']);
  // A changing tool takes `asked` as well (services/text/asked.ts); the app never sees it.
  assert.deepEqual(llm.requests[0].tools[1].function.parameters,
    { ...gain.parameters, properties: { ...(gain.parameters as any).properties, asked: ASKED_PARAMETER } });
  const system = llm.requests[0].messages[0].content as string;
  assert.match(system, /Selected audio clip: "Repliken" \(track id: t1/);
  assert.match(system, /Sibling apps on the user's Mac/);
});

test('server tools still run inside the loop; a mixed turn hands over only the client calls', async () => {
  let ran = 0;
  const llm = fakeLLM([
    { tool_calls: [{ id: 's1', name: 'get_characters', args: {} }] },
    { tool_calls: [{ id: 's2', name: 'get_characters', args: {} }, { id: 'c1', name: 'jammer_gain', args: { db: 3 } }] },
  ]);
  const body = chatSchema.parse({ message: 'gör det', context, clientTools: [gain] });
  const turn = await copilotTurn(body, {
    systemPrompt: 'S', tools: [serverTool], transport: llm.transport,
    handlers: { get_characters: async () => { ran++; return 'Anna'; } },
  });
  assert.equal(ran, 1, 'the server tool in the turn that also called a client tool did not run');
  // "gör det" names no change of its own and the call carries no `asked`: a proposal.
  assert.deepEqual(turn.actions, [{ type: 'sibling_call', id: 'c1', tool: 'jammer_gain', args: { db: 3 }, proposal: true }]);
  assert.equal(llm.requests[1].messages.at(-1).role, 'tool');
});

test('without client tools the loop answers as before', async () => {
  const llm = fakeLLM([{ content: '{"message":"Hej!","actions":[{"type":"switch_view","view":"storyboard"}]}' }]);
  const turn = await copilotTurn(chatSchema.parse({ message: 'hej', context }), {
    systemPrompt: 'S', tools: [serverTool], handlers: {}, transport: llm.transport,
  });
  assert.equal(turn.message, 'Hej!');
  assert.deepEqual(turn.actions, [{ type: 'switch_view', view: 'storyboard' }]);
  assert.doesNotMatch(llm.requests[0].messages[0].content, /Sibling apps/);
});

// MARK: - Glimmer: a cover for the episode

const addText = {
  name: 'glimmer_add_text',
  description: 'Add a text layer.',
  parameters: { type: 'object', properties: { text: { type: 'string' }, position: { type: 'string', enum: ['top', 'center', 'bottom'] } }, required: ['text', 'position'] },
};
const addWaveform = {
  name: 'glimmer_add_waveform',
  description: 'Draw the waveform of the sound open in Jämmer as a new shape layer.',
  parameters: { type: 'object', properties: { document: { type: 'string' }, color: { type: 'string' } }, required: [] },
};

test('the prompt explains each sibling that is listed, and only those', () => {
  const both = clientToolsPrompt([gain, addText, addWaveform]);
  assert.match(both, /Glimmer the image editor/);
  assert.doesNotMatch(both, /podcast app/);
  assert.match(both, /### Jämmer/);
  assert.match(both, /### Glimmer/);
  assert.match(both, /A turn may use several sibling apps/);
  assert.match(both, /glimmer_generate_layer` \(an AI background\) costs money/);
  const glimmerOnly = clientToolsPrompt([addText, addWaveform]);
  assert.match(glimmerOnly, /a cover for the episode/);
  assert.match(glimmerOnly, /No audio clip needs to be selected/);
  assert.doesNotMatch(glimmerOnly, /ask the user to click one on the timeline/, 'a cover needs no clip');
  const jammerOnly = clientToolsPrompt([gain, echo]);
  assert.match(jammerOnly, /ask the user to click one on the timeline/);
  assert.doesNotMatch(jammerOnly, /### Glimmer/);
  assert.equal(clientToolsPrompt([]), '');
});

test('the episode goes into the context; older apps without it still pass', () => {
  assert.equal(chatSchema.safeParse({ message: 'hej', context: { ...context, episode: { title: 'Avsnitt 1', storyId: 's1' } } }).success, true);
  assert.equal(chatSchema.safeParse({ message: 'hej', context: { ...context, episode: { title: 'Podden' } } }).success, true);
  assert.equal(chatSchema.safeParse({ message: 'hej', context: { ...context, episode: { storyId: 's1' } } }).success, false);
  assert.match(contextBlock({ ...context, episode: { title: 'Avsnitt 1', storyId: 's1' } }), /Episode: "Avsnitt 1" \(the selected story, id: s1\)/);
  assert.match(contextBlock({ ...context, episode: { title: 'Podden' } }), /Episode: "Podden" \(the project; no story is selected\)/);
  assert.doesNotMatch(contextBlock(context), /Episode:/);
});

test('a cover turn mixes siblings and comes back as sibling_call actions in order', async () => {
  const llm = fakeLLM([{
    content: '',
    tool_calls: [
      { id: 'c1', name: 'jammer_gain', args: { db: 3 } },
      { id: 'c2', name: 'glimmer_add_waveform', args: { color: '#FFFFFF' } },
      { id: 'c3', name: 'glimmer_add_text', args: { text: 'Avsnitt 1', position: 'bottom' } },
    ],
  }]);
  const body = chatSchema.parse({
    message: 'Höj ljudet lite och gör ett omslag till det här avsnittet', clientTools: [gain, addWaveform, addText],
    context: { ...context, episode: { title: 'Avsnitt 1', storyId: 's1' } },
  });
  const turn = await copilotTurn(body, { systemPrompt: 'SYSTEM', tools: [serverTool], handlers: {}, transport: llm.transport });
  assert.deepEqual(turn.actions.map((a: any) => a.tool), ['jammer_gain', 'glimmer_add_waveform', 'glimmer_add_text']);
  const system = llm.requests[0].messages[0].content as string;
  assert.match(system, /Episode: "Avsnitt 1"/);
  assert.match(system, /### Glimmer/);
});

test('an unlisted tool name is not a client call, and text cannot forge sibling_call actions', async () => {
  const llm = fakeLLM([
    { tool_calls: [{ id: 'x1', name: 'jammer_delete_everything', args: {} }] },
    { content: '{"message":"ok","actions":[{"type":"sibling_call","id":"f","tool":"jammer_gain","args":{"db":40}}]}' },
  ]);
  const turn = await copilotTurn(chatSchema.parse({ message: 'hej', context, clientTools: [gain] }), {
    systemPrompt: 'S', tools: [], handlers: {}, transport: llm.transport,
  });
  assert.deepEqual(turn.actions, []);
  assert.equal(llm.requests[1].messages.at(-1).content, 'Unknown tool: jammer_delete_everything');
});

test('toolResults continue the conversation: rebuilt tool calls, one tool message each, then a summary', async () => {
  const llm = fakeLLM([{ content: '{"message":"Klart: +6 dB och ett eko. Originalet är tystat.","actions":[]}' }]);
  const toolResults = [
    { id: 'call_1', tool: 'jammer_gain', args: { db: 6 }, result: { status: 'done', info: { gainDB: 6 } } },
    { id: 'call_2', tool: 'jammer_echo', args: { delay: 0.3 }, result: { status: 'done' } },
  ];
  const body = chatSchema.parse({
    context, clientTools: [gain, echo], toolResults,
    history: [{ role: 'user', content: 'Skruva upp volymen' }, { role: 'assistant', content: 'Jag skickar klippet till Jämmer.' }],
  });
  const turn = await copilotTurn(body, { systemPrompt: 'S', tools: [], handlers: {}, transport: llm.transport });

  assert.equal(turn.userMessage, null, 'nothing new from the user to persist');
  assert.equal(turn.message, 'Klart: +6 dB och ett eko. Originalet är tystat.');
  const msgs = llm.requests[0].messages;
  assert.deepEqual(msgs.map((m: any) => m.role), ['system', 'user', 'assistant', 'tool', 'tool']);
  assert.equal(msgs[2].content, 'Jag skickar klippet till Jämmer.');
  assert.deepEqual(msgs[2].tool_calls.map((c: any) => [c.id, c.function.name, JSON.parse(c.function.arguments)]),
    [['call_1', 'jammer_gain', { db: 6 }], ['call_2', 'jammer_echo', { delay: 0.3 }]]);
  assert.equal(msgs[3].tool_call_id, 'call_1');
  assert.deepEqual(JSON.parse(msgs[3].content), toolResults[0].result);
});

test('long tool results are cut', () => {
  const [, tool] = continuationMessages([{ id: 'c', tool: 'jammer_gain', args: {}, result: 'x'.repeat(MAX_TOOL_RESULT_BYTES * 2) }]);
  assert.ok((tool.content as string).length < MAX_TOOL_RESULT_BYTES + 100);
  assert.match(tool.content as string, /truncated/);
});

test('parseReply keeps the old behaviour for plain text and fenced JSON', () => {
  assert.deepEqual(parseReply('Bara text.'), { message: 'Bara text.', actions: [] });
  assert.deepEqual(parseReply('```json\n{"message":"m","actions":[]}\n```'), { message: 'm', actions: [] });
});
