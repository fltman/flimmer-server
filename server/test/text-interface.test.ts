/**
 * The common text interface (services/llm.ts and services/text/*):
 *
 *  - A SOURCE TEST: nothing outside the module calls a provider's text endpoint, and the call
 *    sites that go through it are counted (26 on 2026-11-17; a new one is added here on purpose).
 *  - Each text service against an INJECTED provider that answers in the documented form (the
 *    request is caught before it leaves the process: `replaceProviderTransportForTests`; the
 *    keys are not keys and the model names are not models): the address, the key header and
 *    nothing else of the key, the body each service takes, the answer, a tool round trip, the
 *    stream where one is documented, an UNUSABLE answer and an ERROR from the provider (shown
 *    word for word, with its code).
 *  - Ollama: local mode only, a model that passed the evaluation only, 127.0.0.1 only, no key.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS = {
  OPENROUTER_API_KEY: 'test-key-openrouter', OPENAI_API_KEY: 'test-key-openai', ANTHROPIC_API_KEY: 'test-key-anthropic', XAI_API_KEY: 'test-key-xai',
  GOOGLE_AI_API_KEY: 'test-key-google', GOOGLE_API_KEY: '', BERGET_API_KEY: 'test-key-berget', GRUNDEN_API_KEY: 'test-key-grunden',
};
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/none', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
  FAL_KEY: '', FAL_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '', LLM_PROVIDER: '', LLM_MODEL: '', ...KEYS,
});

const { callText, runToolLoop, resolveText } = await import('../src/services/llm.js');
const { replaceProviderTransportForTests } = await import('../src/lib/provider-hosts.js');
const { ProviderError } = await import('../src/lib/http-errors.js');
const { parseModelRef } = await import('../src/services/text/providers.js');

const SRC = fileURLToPath(new URL('../src', import.meta.url));
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sources(full) : full.endsWith('.ts') ? [full] : [];
  });
}
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

// MARK: - The source

const THE_MODULE = (name: string) => name === 'services/llm.ts' || name.startsWith('services/text/');
/** Text endpoints and hosts of the text services. */
const TEXT_ENDPOINT = /chat\/completions|\/v1\/messages|['"`/]responses['"`]|generativelanguage\.googleapis\.com|api\.x\.ai|api\.anthropic\.com|api\.berget\.ai|api\.grunden\.ai|\/api\/chat|:11434/;
/**
 * Not text: OpenRouter's IMAGE generation (`google/gemini-2.5-flash-image` answers with a
 * picture through chat completions; services/ai/openrouter-provider.ts), Google's pictures and
 * films on the Gemini API's own host (`generateContent` and the Interactions API with picture or
 * film output, 2026-11-17: services/ai/google-provider.ts, google-video-provider.ts) and the
 * host list itself.
 */
const NOT_TEXT = new Set(['services/ai/openrouter-provider.ts', 'services/ai/google-provider.ts', 'services/ai/google-video-provider.ts', 'lib/provider-hosts.ts']);

test('nothing outside the text interface calls a provider\'s text endpoint', () => {
  const found: string[] = [];
  for (const file of sources(SRC)) {
    const name = relative(SRC, file);
    if (THE_MODULE(name) || NOT_TEXT.has(name)) continue;
    const text = code(readFileSync(file, 'utf8'));
    const match = TEXT_ENDPOINT.exec(text);
    if (match) found.push(`${name}: ${match[0]}`);
    if (/services\/text\/adapters/.test(text)) found.push(`${name}: talks to the adapters itself`);
  }
  assert.deepEqual(found, []);
});

test('the guard would see a direct call (shown on the forms it must catch)', () => {
  for (const line of [
    "await fetch('https://openrouter.ai/api/v1/chat/completions', {})",
    "providerFetch('anthropic', key, 'https://api.anthropic.com/v1/messages')",
    "const url = 'http://127.0.0.1:11434/api/chat'",
    "`${base}/responses`",
  ]) assert.match(code(line), TEXT_ENDPOINT, line);
});

test('the call sites that go through the interface: 26, all of them counted here', () => {
  const CALLS = /\b(callLLM|callText|runToolLoop|callLLMWithTools|callLLMWithToolsStreaming)\(/g;
  const counted: Record<string, number> = {};
  for (const file of sources(SRC)) {
    const name = relative(SRC, file);
    if (THE_MODULE(name)) continue;
    const n = [...code(readFileSync(file, 'utf8')).matchAll(CALLS)].filter((m) => !/function\s*$/.test(code(readFileSync(file, 'utf8')).slice(Math.max(0, m.index! - 12), m.index))).length;
    if (n) counted[name] = n;
  }
  assert.deepEqual(counted, {
    'lib/copilot-turn.ts': 1,                    // the Copilot
    'routes/script-chat.ts': 3,                  // the AI writer (whole and streamed) and a picture it is given
    'routes/screenplay/analysis.ts': 11,         // the screenplay tools and the dramaturg
    'routes/continuity.ts': 1, 'routes/schedule.ts': 1, 'routes/mood-board.ts': 1, 'routes/suggestions.ts': 1,
    'routes/script-breakdown.ts': 1, 'routes/changes.ts': 1,
    'services/mood-analyze.ts': 3,               // the mood board's pictures, a style reference, the IP scan
    'services/vision-analyze.ts': 1,             // a picture's description and keywords
    'services/audio-analysis.ts': 1,             // the Copilot's listening
  });
  assert.equal(Object.values(counted).reduce((a, b) => a + b, 0), 26);
});

// MARK: - The services, against injected providers

interface Seen { url: string; headers: Record<string, string>; body: any }
let seen: Seen[] = [];
let answer: (s: Seen) => Response = () => new Response('{}');
const restore = replaceProviderTransportForTests(async (url, init) => {
  const s: Seen = { url, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null };
  seen.push(s);
  return answer(s);
});
after(() => restore());

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const ask = (model: string, extra: Record<string, unknown> = {}) => callText([{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hej' }], { model, temperature: 0.2, jsonMode: true, ...extra });

/** The documented answer of each form, holding `text`. */
const ANSWERS = {
  chat: (text: string) => json({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
  responses: (text: string) => json({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 5 } }),
  anthropic: (text: string) => json({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }),
};

const CASES = [
  { provider: 'openrouter', model: 'openrouter:test/not-a-model', url: 'https://openrouter.ai/api/v1/chat/completions', key: ['authorization', 'Bearer test-key-openrouter'], form: 'chat' },
  { provider: 'openai', model: 'openai:not-a-model', url: 'https://api.openai.com/v1/chat/completions', key: ['authorization', 'Bearer test-key-openai'], form: 'chat' },
  { provider: 'google', model: 'google:not-a-model', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: ['authorization', 'Bearer test-key-google'], form: 'chat' },
  { provider: 'berget', model: 'berget:test/not-a-model', url: 'https://api.berget.ai/v1/chat/completions', key: ['authorization', 'Bearer test-key-berget'], form: 'chat' },
  { provider: 'grunden', model: 'grunden:not-a-model', url: 'https://api.grunden.ai/v1/chat/completions', key: ['authorization', 'Bearer test-key-grunden'], form: 'chat' },
  { provider: 'xai', model: 'xai:not-a-model', url: 'https://api.x.ai/v1/responses', key: ['authorization', 'Bearer test-key-xai'], form: 'responses' },
  { provider: 'anthropic', model: 'anthropic:not-a-model', url: 'https://api.anthropic.com/v1/messages', key: ['x-api-key', 'test-key-anthropic'], form: 'anthropic' },
] as const;

const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

for (const c of CASES) {
  test(`${c.provider}: the request in its own form, its own key to its own host, and the answer`, async () => {
    seen = [];
    answer = () => ANSWERS[c.form]('Hej själv.');
    const result = await ask(c.model);
    assert.equal(result.content, 'Hej själv.');
    assert.equal(result.provider, c.provider);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, c.url);
    const headers = lower(seen[0].headers);
    assert.equal(headers[c.key[0]], c.key[1]);
    // The key is in that one header and nowhere else of the request.
    const elsewhere = JSON.stringify({ ...headers, [c.key[0]]: undefined }) + JSON.stringify(seen[0].body);
    assert.ok(!elsewhere.includes(`test-key-${c.provider}`));
    for (const other of CASES) if (other.provider !== c.provider) assert.ok(!JSON.stringify(seen[0]).includes(`test-key-${other.provider}`), `no ${other.provider} key`);
    const body = seen[0].body;
    assert.equal(body.model, parseModelRef(c.model).model);
    if (c.form === 'chat') {
      assert.deepEqual(body.messages.map((m: any) => m.role), ['system', 'user']);
      assert.equal(body.temperature, 0.2);
      // Google's compatible route and Grunden: no JSON mode (not shown on their pages).
      assert.equal('response_format' in body, !['google', 'grunden'].includes(c.provider), 'JSON mode');
      if (c.provider === 'grunden') assert.equal(body.reasoning_effort, 'low');
      if (c.provider === 'openrouter') assert.equal(headers['x-title'], 'Flimmer');
    }
    if (c.form === 'responses') {
      assert.deepEqual(body.input, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hej' }]);
      assert.ok(!('temperature' in body) && !('response_format' in body), 'what xAI\'s pages do not show is not sent');
    }
    if (c.form === 'anthropic') {
      assert.equal(body.system, 'Be brief.');
      assert.deepEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'Hej' }] }]);
      assert.ok(!('temperature' in body), 'no temperature: refused on the newest models');
      assert.equal(typeof body.max_tokens, 'number');
      assert.equal(headers['anthropic-version'], '2026-10-21');
    }
    // Tokens as the answer counts them; a price only where the register knows one (OpenRouter's list, not read here).
    assert.deepEqual(result.cost, { inputTokens: 10, outputTokens: 5, price: null, amount: null, basis: null });
  });

  test(`${c.provider}: an unusable answer and an error from the provider, word for word`, async () => {
    answer = () => json({ nothing: 'here' });
    await assert.rejects(ask(c.model), (err: unknown) => {
      assert.ok(err instanceof ProviderError, String(err));
      assert.equal(err.code, 'provider_error');
      assert.equal(err.provider, c.provider);
      assert.match(err.message, /answered without a usable reply/);
      return true;
    });
    answer = () => new Response('not json at all', { status: 200 });
    await assert.rejects(ask(c.model), (err: unknown) => err instanceof ProviderError && /not json at all/.test(err.message));
    const words = `{"error":{"message":"Insufficient credits for ${c.provider} (fake)."}}`;
    answer = () => new Response(words, { status: 402 });
    await assert.rejects(ask(c.model), (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, 'provider_out_of_credits');
      assert.ok(err.message.includes(words), 'the provider\'s own words');
      return true;
    });
    answer = () => new Response('{"error":"The key is not valid (fake)."}', { status: 401 });
    await assert.rejects(ask(c.model), (err: unknown) => err instanceof ProviderError && err.code === 'provider_key_rejected' && err.message.includes('The key is not valid (fake).'));
    answer = () => new Response('Upstream overloaded (fake).', { status: 503 });
    await assert.rejects(ask(c.model), (err: unknown) => err instanceof ProviderError && err.code === 'provider_error' && err.message.includes('Upstream overloaded (fake).'));
  });
}

test('a redirect from a text service is not followed: the key goes nowhere else', async () => {
  seen = [];
  answer = () => new Response(null, { status: 307, headers: { location: 'https://evil.example/v1/messages' } });
  await assert.rejects(ask('anthropic:not-a-model'), (err: unknown) => (err as { code?: string }).code === 'provider_host_refused');
  assert.equal(seen.length, 1);
});

// MARK: - Tool calls in each form

const tool = { type: 'function' as const, function: { name: 'get_count', description: 'Count things.', parameters: { type: 'object', properties: { what: { type: 'string' } } } } };

test('tool calls: chat form', async () => {
  seen = [];
  const replies = [
    json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_count', arguments: '{"what":"shots"}' } }] } }] }),
    ANSWERS.chat('Det finns 4.'),
  ];
  answer = () => replies.shift()!;
  const result = await runToolLoop([{ role: 'user', content: 'Hur många?' }], [tool], { get_count: async (a) => `4 ${a.what}` }, { model: 'berget:test/not-a-model' });
  assert.equal(result.content, 'Det finns 4.');
  assert.deepEqual(seen[1].body.messages.slice(-2).map((m: any) => [m.role, m.tool_call_id ?? null, m.content]), [['assistant', null, ''], ['tool', 'c1', '4 shots']]);
});

test('tool calls: Responses form (xAI)', async () => {
  seen = [];
  const replies = [
    json({ output: [{ type: 'function_call', call_id: 'c1', name: 'get_count', arguments: '{"what":"scenes"}' }] }),
    ANSWERS.responses('Det finns 3.'),
  ];
  answer = () => replies.shift()!;
  const result = await runToolLoop([{ role: 'user', content: 'Hur många?' }], [tool], { get_count: async () => '3' }, { model: 'xai:not-a-model' });
  assert.equal(result.content, 'Det finns 3.');
  assert.deepEqual(seen[0].body.tools, [{ type: 'function', name: 'get_count', description: 'Count things.', parameters: tool.function.parameters }]);
  assert.deepEqual(seen[1].body.input.slice(-2), [
    { type: 'function_call', call_id: 'c1', name: 'get_count', arguments: '{"what":"scenes"}' },
    { type: 'function_call_output', call_id: 'c1', output: '3' },
  ]);
});

test('tool calls: Anthropic form, the results as one user turn', async () => {
  seen = [];
  const replies = [
    json({ content: [{ type: 'text', text: 'Jag räknar.' }, { type: 'tool_use', id: 'tu1', name: 'get_count', input: { what: 'a' } }, { type: 'tool_use', id: 'tu2', name: 'get_count', input: { what: 'b' } }], stop_reason: 'tool_use' }),
    ANSWERS.anthropic('Klart.'),
  ];
  answer = () => replies.shift()!;
  const result = await runToolLoop([{ role: 'system', content: 'S' }, { role: 'user', content: 'Räkna' }], [tool], { get_count: async (a) => String(a.what) }, { model: 'anthropic:not-a-model' });
  assert.equal(result.content, 'Klart.');
  assert.deepEqual(seen[0].body.tools, [{ name: 'get_count', description: 'Count things.', input_schema: tool.function.parameters }]);
  const turns = seen[1].body.messages;
  assert.deepEqual(turns.map((t: any) => t.role), ['user', 'assistant', 'user']);
  assert.deepEqual(turns[1].content, [{ type: 'text', text: 'Jag räknar.' }, { type: 'tool_use', id: 'tu1', name: 'get_count', input: { what: 'a' } }, { type: 'tool_use', id: 'tu2', name: 'get_count', input: { what: 'b' } }]);
  assert.deepEqual(turns[2].content, [{ type: 'tool_result', tool_use_id: 'tu1', content: 'a' }, { type: 'tool_result', tool_use_id: 'tu2', content: 'b' }]);
});

test('a refusal from Claude is an error with that word, not an empty answer', async () => {
  answer = () => json({ content: [], stop_reason: 'refusal' });
  await assert.rejects(ask('anthropic:not-a-model'), (err: unknown) => err instanceof ProviderError && /refusal/.test(err.message));
});

// MARK: - What a call cost: OpenRouter's own word, or the token price, never the two added up

test('OpenRouter\'s reported cost (usage.cost) is the cost of the call, marked reported; without it, the token price', async () => {
  const { costOf } = await import('../src/services/llm.js');
  seen = [];
  answer = () => json({ choices: [{ message: { role: 'assistant', content: 'Ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.000123 } });
  const reported = await ask('openrouter:test/not-a-model');
  assert.deepEqual(reported.cost, { inputTokens: 10, outputTokens: 5, price: null, amount: 0.000123, basis: 'reported' });
  // Another provider's field of that name is not read: no page of theirs says what it is.
  const other = await ask('openai:not-a-model');
  assert.deepEqual(other.cost, { inputTokens: 10, outputTokens: 5, price: null, amount: null, basis: null });
  // A stream: the cost in the last event's usage.
  answer = () => sse([{ choices: [{ delta: { content: 'Hej' } }] }, { choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, cost: 0.00002 } }, '[DONE]']);
  const streamed = await runToolLoop([{ role: 'user', content: 'x' }], [], {}, { model: 'openrouter:test/not-a-model' }, undefined, { onToken: () => {} });
  assert.deepEqual([streamed.cost?.amount, streamed.cost?.basis], [0.00002, 'reported']);
  // A tool loop's turns: the sum of what OpenRouter said, when every turn says it.
  const price = { input: 0.000001, output: 0.000002, currency: 'USD' as const, per: 'token' as const, source: 'openrouter-api', asOf: '2026-11-19' };
  assert.deepEqual(costOf([{ input: 10, output: 5, cost: 0.0001 }, { input: 20, output: 5, cost: 0.0002 }], price),
    { inputTokens: 30, outputTokens: 10, price, amount: 0.0003, basis: 'reported' });
  // One turn without it: the whole call from the token price, never part reported and part calculated.
  assert.deepEqual(costOf([{ input: 10, output: 5, cost: 0.0001 }, { input: 20, output: 5 }], price),
    { inputTokens: 30, outputTokens: 10, price, amount: 30 * 0.000001 + 10 * 0.000002, basis: 'tokenPrice' });
  assert.deepEqual(costOf([{ input: 10, output: 5 }], null), { inputTokens: 10, outputTokens: 5, price: null, amount: null, basis: null });
});

// MARK: - Streams where they are documented

test('streams: chat completions, Anthropic and OpenAI\'s Responses give the text as it comes', async () => {
  const pieces: string[] = [];
  answer = () => sse([{ choices: [{ delta: { content: 'Hej ' } }] }, { choices: [{ delta: { content: 'där.' } }] }, '[DONE]']);
  let r = await runToolLoop([{ role: 'user', content: 'x' }], [], {}, { model: 'grunden:not-a-model' }, undefined, { onToken: (t) => pieces.push(t) });
  assert.equal(r.content, 'Hej där.');
  assert.deepEqual(pieces.splice(0), ['Hej ', 'där.']);

  answer = () => sse([{ type: 'message_start', message: { usage: { input_tokens: 3 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hej' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }]);
  r = await runToolLoop([{ role: 'user', content: 'x' }], [], {}, { model: 'anthropic:not-a-model' }, undefined, { onToken: (t) => pieces.push(t) });
  assert.equal(r.content, 'Hej');
  assert.deepEqual(pieces.splice(0), ['Hej']);
  assert.deepEqual([r.cost?.inputTokens, r.cost?.outputTokens], [3, 1]);

  // OpenAI documents Responses events; its text models go through chat completions unless the register says otherwise.
  answer = () => sse([{ type: 'response.output_text.delta', delta: 'Ok' }, { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } }]);
  const { turn } = await import('../src/services/text/adapters.js');
  const { TEXT_PROVIDERS } = await import('../src/services/text/providers.js');
  const { providerFetch } = await import('../src/lib/provider-hosts.js');
  const reply = await turn({ provider: TEXT_PROVIDERS.openai, send: (u, i) => providerFetch('openai', 'test-key-openai', u, i) },
    { model: 'not-a-model', messages: [{ role: 'user', content: 'x' }], onToken: (t) => pieces.push(t) }, 'responses');
  assert.equal(reply.content, 'Ok');
  assert.equal(seen.at(-1)!.url, 'https://api.openai.com/v1/responses');

  // xAI names no stream events: its answer arrives whole, once.
  answer = () => ANSWERS.responses('Helt svar.');
  pieces.length = 0;
  r = await runToolLoop([{ role: 'user', content: 'x' }], [], {}, { model: 'xai:not-a-model' }, undefined, { onToken: (t) => pieces.push(t) });
  assert.deepEqual(pieces, ['Helt svar.']);
  assert.ok(!('stream' in seen.at(-1)!.body));

  answer = () => sse([{ error: { message: 'Rate limited (fake).' } }]);
  await assert.rejects(runToolLoop([{ role: 'user', content: 'x' }], [], {}, { model: 'openrouter:test/not-a-model' }, undefined, { onToken: () => {} }),
    (err: unknown) => err instanceof ProviderError && err.message.includes('Rate limited (fake).'));
});

// MARK: - Choosing the service

test('a plain model id runs where it ran before; a service without a register model needs one chosen', async () => {
  assert.equal((await resolveText({ model: 'google/gemini-2.5-flash' })).provider.id, 'openrouter');
  assert.equal((await resolveText({ model: 'google/gemini-2.0-flash-exp:free' })).model, 'google/gemini-2.0-flash-exp:free', 'an OpenRouter id with a colon is not a provider');
  assert.equal((await resolveText({})).model, 'google/gemini-2.5-flash', 'the register\'s text model');
  await assert.rejects(resolveText({ provider: 'anthropic' }), (err: unknown) => (err as { code?: string }).code === 'unknown_model');
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = '';
  try {
    await assert.rejects(resolveText({ model: 'anthropic:x' }), (err: unknown) => (err as { code?: string; provider?: string }).code === 'missing_key' && (err as { provider?: string }).provider === 'anthropic');
  } finally { process.env.ANTHROPIC_API_KEY = saved; }
});

// MARK: - Ollama

test('Ollama: refused outside local mode and for a model that has not passed the evaluation; in the evaluation, 127.0.0.1 only and no key', async () => {
  await assert.rejects(resolveText({ model: 'ollama:not-a-model' }), (err: unknown) => (err as { code?: string }).code === 'unknown_model');
  seen = [];
  answer = () => json({ message: { role: 'assistant', content: 'Lokalt svar.' }, prompt_eval_count: 7, eval_count: 2 });
  const result = await ask('ollama:not-a-model', { evaluation: { localModel: true, keepAliveZero: true } });
  assert.equal(result.content, 'Lokalt svar.');
  assert.equal(seen[0].url, 'http://127.0.0.1:11434/api/chat');
  assert.ok(!Object.keys(lower(seen[0].headers)).some((h) => ['authorization', 'x-api-key'].includes(h)), 'no key');
  assert.equal(seen[0].body.keep_alive, 0);
  assert.equal(seen[0].body.stream, false);
  assert.equal(seen[0].body.format, 'json');
  assert.equal(seen[0].body.options.num_ctx, 16384);
  answer = () => json({ nothing: true });
  await assert.rejects(ask('ollama:not-a-model', { evaluation: { localModel: true, keepAliveZero: true } }), (err: unknown) => err instanceof ProviderError && err.provider === 'ollama');
  // A model Ollama does not have is model_missing (it was provider_error until 2026-11-20), with
  // the register's entry when the model has one; nothing answering is model_unavailable.
  answer = () => new Response('{"error":"model \\"not-a-model\\" not found, try pulling it first"}', { status: 404 });
  await assert.rejects(ask('ollama:not-a-model', { evaluation: { localModel: true, keepAliveZero: true } }),
    (err: unknown) => (err as { code?: string }).code === 'model_missing' && (err as { status?: number }).status === 422
      && (err as { extra?: Record<string, unknown> }).extra?.model === 'not-a-model' && (err as { extra?: Record<string, unknown> }).extra?.requirement === undefined);
  await assert.rejects(ask('ollama:qwen3:8b', { evaluation: { localModel: true, keepAliveZero: true } }),
    (err: unknown) => (err as { code?: string }).code === 'model_missing' && (err as { extra?: Record<string, unknown> }).extra?.requirement === 'ollama-qwen3-8b');
  answer = () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' }) }); };
  await assert.rejects(ask('ollama:qwen3:8b', { evaluation: { localModel: true, keepAliveZero: true } }),
    (err: unknown) => (err as { code?: string }).code === 'model_unavailable' && (err as { status?: number }).status === 503 && /ECONNREFUSED/.test((err as Error).message));
  // Any other refusal from Ollama is still the provider's own words.
  answer = () => new Response('busy (fake)', { status: 500 });
  await assert.rejects(ask('ollama:not-a-model', { evaluation: { localModel: true, keepAliveZero: true } }), (err: unknown) => err instanceof ProviderError && err.message.includes('busy (fake)'));
  // Outside local mode (and not passed): unknown_model, with the entry for a model that has one.
  await assert.rejects(resolveText({ model: 'ollama:qwen3:8b' }), (err: unknown) => (err as { code?: string }).code === 'unknown_model'
    && (err as { extra?: Record<string, unknown> }).extra?.requirement === 'ollama-qwen3-8b');
});

test('localModelFetch refuses any other host or port', async () => {
  const { localModelFetch } = await import('../src/lib/provider-hosts.js');
  for (const address of ['http://localhost:11434/api/chat', 'http://127.0.0.1:8080/api/chat', 'https://127.0.0.1:11434/api/chat', 'http://evil.example:11434/api/chat']) {
    seen = [];
    await assert.rejects(localModelFetch(address), (err: unknown) => (err as { code?: string }).code === 'provider_host_refused', address);
    assert.equal(seen.length, 0, address);
  }
});

// MARK: - The services' own model lists

test('the text services\' model lists: their own endpoint and key, ids named with the service', async () => {
  const { listTextModels } = await import('../src/services/text/model-lists.js');
  const lists: Record<string, unknown> = {
    'api.anthropic.com': { data: [{ id: 'not-a-model-a', display_name: 'Not A Model', type: 'model' }] },
    'api.x.ai': { data: [{ id: 'not-a-model-x' }] },
    'generativelanguage.googleapis.com': { data: [{ id: 'models/not-a-model-g' }, { id: 'models/text-embedding-not-a-model' }] },
    'api.berget.ai': { data: [{ id: 'test/not-a-model-b', model_type: 'text' }, { id: 'test/whisper', model_type: 'speech' }] },
    'api.grunden.ai': { data: [{ id: 'not-a-model-gr', type: 'chat' }, { id: 'bge-m3', type: 'embedding' }] },
  };
  seen = [];
  answer = (s) => json(lists[new URL(s.url).hostname]);
  assert.deepEqual((await listTextModels('anthropic', 'test-key-anthropic')).map((m) => [m.id, m.name]), [['anthropic:not-a-model-a', 'Anthropic: Not A Model']]);
  assert.equal(lower(seen.at(-1)!.headers)['x-api-key'], 'test-key-anthropic');
  assert.equal(lower(seen.at(-1)!.headers)['anthropic-version'], '2026-10-21');
  assert.deepEqual((await listTextModels('xai', 'test-key-xai')).map((m) => m.id), ['xai:not-a-model-x']);
  assert.deepEqual((await listTextModels('google', 'test-key-google')).map((m) => m.id), ['google:not-a-model-g']);
  assert.deepEqual((await listTextModels('berget', 'test-key-berget')).map((m) => m.id), ['berget:test/not-a-model-b']);
  assert.deepEqual((await listTextModels('grunden', 'test-key-grunden')).map((m) => m.id), ['grunden:not-a-model-gr']);
  assert.deepEqual(seen.map((s) => s.url), ['https://api.anthropic.com/v1/models', 'https://api.x.ai/v1/models',
    'https://generativelanguage.googleapis.com/v1beta/openai/models', 'https://api.berget.ai/v1/models', 'https://api.grunden.ai/v1/models']);
  // A listed model runs where its id says.
  assert.equal((await resolveText({ model: 'berget:test/not-a-model-b' })).provider.id, 'berget');
  answer = () => new Response('{"error":"nope (fake)"}', { status: 401 });
  await assert.rejects(listTextModels('xai', 'test-key-xai'), /xAI models API error: 401/);
});
