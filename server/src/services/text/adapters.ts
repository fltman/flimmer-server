/**
 * The four request forms of the common text interface (services/llm.ts; the table is
 * services/text/providers.ts). Each takes the conversation in the chat form the rest of the
 * server writes (`{role, content}` messages, `tool_calls`, `role: "tool"` results, pictures as
 * `image_url` data URLs, tools as `{type: "function", function: {…}}`), translates it to its
 * provider's own form, leaves out what that provider refuses, and gives back one turn:
 * the text, the tool calls (in the chat form) and the token counts when the answer has them.
 *
 * The request is made by `send`, which the caller binds to the provider and its key
 * (lib/provider-hosts.ts: `providerFetch`, or `localModelFetch` for Ollama): an adapter never
 * sees a key and never builds an address of its own beyond `<base>/<path>`.
 *
 * A status other than 2xx is the provider's own error, its words kept as they are
 * (`ProviderError`). An answer that is 2xx but holds neither text nor a tool call in the
 * documented form is an unusable answer: a `ProviderError` that says so, with the start of
 * what came.
 */
import { HttpError, ModelMissingError, ModelUnavailableError, ProviderError } from '../../lib/http-errors.js';
import { localModelRequirement } from '../../lib/requirements.js';
import { redact } from '../../lib/provider-log.js';
import type { TextProvider } from './providers.js';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } }
  | { type: 'input_audio'; input_audio: { data: string; format: string } };

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolSpec { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }

export interface TurnRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  json?: boolean;
  /** Stream the text to `onToken` where the provider documents a stream. */
  onToken?: (text: string) => void;
  /** Ollama: unload the model after the answer (`keep_alive: 0`), for the evaluation. */
  keepAliveZero?: boolean;
}

/**
 * What a turn used, as the answer says: its tokens, and `cost`, what the provider itself says
 * the call cost in US dollars (OpenRouter's `usage.cost`; read only from OpenRouter, whose
 * pages document it), absent when the answer has none.
 */
export interface Usage { input?: number; output?: number; cost?: number }
export interface TurnReply { content: string; tool_calls: ToolCall[]; usage: Usage }

/** Makes the request: bound to the provider and its key by the caller. */
export type Send = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<Response>;

export interface AdapterContext {
  provider: TextProvider;
  send: Send;
  signal?: AbortSignal;
}

const label = (ctx: AdapterContext, model: string) => `${ctx.provider.id}/${model}`;

/** The provider's error, its own words kept (redacted of anything that looks like a key). */
async function providerFailure(ctx: AdapterContext, model: string, res: Response): Promise<ProviderError> {
  const body = await res.text().catch(() => '');
  return new ProviderError(ctx.provider.id, `LLM API error (${label(ctx, model)}) ${res.status}: ${redact(body)}`);
}

/** A 2xx answer that is not one Flimmer can use. */
export function unusable(ctx: AdapterContext, model: string, what: string): ProviderError {
  return new ProviderError(ctx.provider.id,
    `${ctx.provider.title} answered without a usable reply (${label(ctx, model)}): ${redact(what).slice(0, 500)}`);
}

async function post(ctx: AdapterContext, model: string, path: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  const res = await ctx.send(`${ctx.provider.base}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ctx.provider.extraHeaders ?? {}), ...headers },
    body: JSON.stringify(body),
    signal: ctx.signal,
  });
  if (!res.ok) throw await providerFailure(ctx, model, res);
  return res;
}

async function json(ctx: AdapterContext, model: string, res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* below */ }
  throw unusable(ctx, model, text || '(empty answer)');
}

/** Each `data:` payload of a server-sent event stream, parsed; `[DONE]` and other lines are skipped. */
async function* events(res: Response): AsyncGenerator<Record<string, unknown>> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload);
          if (parsed && typeof parsed === 'object') yield parsed as Record<string, unknown>;
        } catch { /* a line that is not JSON */ }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** OpenRouter's own cost of a call (`usage.cost`, US dollars), when its answer has one; nothing for another provider. */
function reportedCost(p: TextProvider, usage: Record<string, unknown> | undefined): { cost?: number } {
  if (p.id !== 'openrouter') return {};
  const cost = num(usage?.cost);
  return cost !== undefined && cost >= 0 ? { cost } : {};
}

// ============================================================================================
// Chat Completions: OpenRouter, OpenAI, Google (OpenAI-compatible route), Berget, Grunden
// ============================================================================================

async function chatTurn(ctx: AdapterContext, req: TurnRequest): Promise<TurnReply> {
  const p = ctx.provider;
  const stream = !!req.onToken && p.streams;
  const body: Record<string, unknown> = {
    model: req.model,
    messages: req.messages,
    max_tokens: req.maxTokens ?? 4096,
    ...(p.extraBody ?? {}),
  };
  if (p.temperature && req.temperature !== undefined) body.temperature = req.temperature;
  if (req.tools?.length) body.tools = req.tools;
  if (req.json && p.jsonMode) body.response_format = { type: 'json_object' };
  if (stream) body.stream = true;
  const res = await post(ctx, req.model, 'chat/completions', body);

  if (!stream) {
    const data = await json(ctx, req.model, res);
    const choice = obj(arr(data.choices)[0]);
    const message = obj(choice?.message);
    if (!message) throw unusable(ctx, req.model, JSON.stringify(data));
    const content = str(message.content) ?? '';
    const calls = arr(message.tool_calls).map((c, i) => {
      const call = obj(c); const f = obj(call?.function);
      return { id: str(call?.id) ?? `call_${i}`, type: 'function' as const, function: { name: str(f?.name) ?? '', arguments: str(f?.arguments) ?? '{}' } };
    }).filter((c) => c.function.name);
    const usage = obj(data.usage);
    if (!content && calls.length === 0 && choice?.finish_reason === undefined) throw unusable(ctx, req.model, JSON.stringify(data));
    const reply: TurnReply = { content, tool_calls: calls, usage: { input: num(usage?.prompt_tokens), output: num(usage?.completion_tokens), ...reportedCost(p, usage) } };
    if (content && req.onToken) req.onToken(content);
    return reply;
  }

  let content = '';
  let toolTurn = false;
  let sawChoice = false;
  const calls = new Map<number, { id: string; name: string; args: string }>();
  const usage: Usage = {};
  for await (const event of events(res)) {
    const error = obj(event.error);
    if (error) throw new ProviderError(p.id, `LLM API error (${label(ctx, req.model)}) stream: ${redact(JSON.stringify(error))}`);
    const u = obj(event.usage);
    if (u) { usage.input = num(u.prompt_tokens) ?? usage.input; usage.output = num(u.completion_tokens) ?? usage.output; Object.assign(usage, reportedCost(p, u)); }
    const delta = obj(obj(arr(event.choices)[0])?.delta);
    if (!delta) continue;
    sawChoice = true;
    for (const c of arr(delta.tool_calls)) {
      const call = obj(c); if (!call) continue;
      toolTurn = true;
      const index = num(call.index) ?? 0;
      const f = obj(call.function);
      const existing = calls.get(index);
      if (!existing) calls.set(index, { id: str(call.id) ?? '', name: str(f?.name) ?? '', args: str(f?.arguments) ?? '' });
      else {
        if (str(call.id)) existing.id = str(call.id)!;
        if (str(f?.name)) existing.name += str(f?.name);
        if (str(f?.arguments)) existing.args += str(f?.arguments);
      }
    }
    const more = str(delta.content);
    if (more) {
      content += more;
      // Text of a turn that calls tools is not the answer; only a text turn streams.
      if (!toolTurn) req.onToken!(more);
    }
  }
  if (!sawChoice) throw unusable(ctx, req.model, 'a stream without a single answer');
  const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b)
    .map(([i, c]) => ({ id: c.id || `call_${i}`, type: 'function' as const, function: { name: c.name, arguments: c.args || '{}' } }))
    .filter((c) => c.function.name);
  return { content, tool_calls: toolCalls, usage };
}

// ============================================================================================
// Responses: xAI (and an OpenAI model that needs it)
// ============================================================================================

/** The chat-form conversation as Responses input items. */
export function responsesInput(messages: ChatMessage[]): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      items.push({ type: 'function_call_output', call_id: m.tool_call_id ?? '', output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
      continue;
    }
    const text = typeof m.content === 'string' ? m.content : '';
    if (Array.isArray(m.content)) {
      const parts = m.content.flatMap((part): Record<string, unknown>[] => {
        if (part.type === 'text') return [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: part.text }];
        if (part.type === 'image_url') return [{ type: 'input_image', image_url: part.image_url.url }];
        return [];
      });
      items.push({ role: m.role, content: parts });
    } else if (text || !m.tool_calls?.length) {
      items.push({ role: m.role, content: text });
    }
    for (const call of m.tool_calls ?? []) {
      items.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments || '{}' });
    }
  }
  return items;
}

/** Chat-form tools in the flat form of the Responses API. */
export function responsesTools(tools: ToolSpec[]): Record<string, unknown>[] {
  return tools.map((t) => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters }));
}

function responsesOutput(output: unknown[]): { content: string; tool_calls: ToolCall[] } {
  let content = '';
  const calls: ToolCall[] = [];
  for (const item of output.map(obj)) {
    if (!item) continue;
    if (item.type === 'message') {
      for (const part of arr(item.content).map(obj)) if (part?.type === 'output_text' && str(part.text)) content += part.text;
    } else if (item.type === 'function_call' && str(item.name)) {
      calls.push({ id: str(item.call_id) ?? str(item.id) ?? `call_${calls.length}`, type: 'function', function: { name: item.name as string, arguments: str(item.arguments) ?? '{}' } });
    }
  }
  return { content, tool_calls: calls };
}

async function responsesTurn(ctx: AdapterContext, req: TurnRequest): Promise<TurnReply> {
  const p = ctx.provider;
  const stream = !!req.onToken && p.streams;
  const body: Record<string, unknown> = { model: req.model, input: responsesInput(req.messages), max_output_tokens: req.maxTokens ?? 4096, ...(p.extraBody ?? {}) };
  if (req.tools?.length) body.tools = responsesTools(req.tools);
  if (p.temperature && req.temperature !== undefined) body.temperature = req.temperature;
  if (stream) body.stream = true;
  const res = await post(ctx, req.model, 'responses', body);
  if (!stream) {
    const data = await json(ctx, req.model, res);
    if (!Array.isArray(data.output)) throw unusable(ctx, req.model, JSON.stringify(data));
    const out = responsesOutput(data.output);
    const usage = obj(data.usage);
    if (out.content && req.onToken) req.onToken(out.content);
    return { ...out, usage: { input: num(usage?.input_tokens), output: num(usage?.output_tokens) } };
  }
  // OpenAI's stream events (its streaming guide): text deltas, finished items, the completed response.
  let content = '';
  const items: unknown[] = [];
  const usage: Usage = {};
  let completed = false;
  for await (const event of events(res)) {
    switch (event.type) {
      case 'response.output_text.delta': {
        const more = str(event.delta);
        if (more) { content += more; req.onToken!(more); }
        break;
      }
      case 'response.output_item.done': if (event.item) items.push(event.item); break;
      case 'response.completed': {
        completed = true;
        const u = obj(obj(event.response)?.usage);
        usage.input = num(u?.input_tokens); usage.output = num(u?.output_tokens);
        break;
      }
      case 'error': throw new ProviderError(p.id, `LLM API error (${label(ctx, req.model)}) stream: ${redact(str(event.message) ?? JSON.stringify(event))}`);
      case 'response.failed': throw new ProviderError(p.id, `LLM API error (${label(ctx, req.model)}) stream: ${redact(JSON.stringify(obj(obj(event.response)?.error) ?? event))}`);
      default: break;
    }
  }
  const out = responsesOutput(items);
  if (!completed && !content && out.tool_calls.length === 0) throw unusable(ctx, req.model, 'a stream that never completed');
  return { content: content || out.content, tool_calls: out.tool_calls, usage };
}

// ============================================================================================
// Anthropic Messages
// ============================================================================================

/** A data URL as Anthropic's base64 image block, or null for anything else. */
function anthropicImage(url: string): Record<string, unknown> | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  return match ? { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } } : null;
}

/** The chat-form conversation as Anthropic's: the system prompt apart, tool results as user turns. */
export function anthropicConversation(messages: ChatMessage[]): { system?: string; messages: Record<string, unknown>[] } {
  const system: string[] = [];
  const turns: Record<string, unknown>[] = [];
  const push = (role: 'user' | 'assistant', blocks: Record<string, unknown>[]) => {
    if (blocks.length === 0) return;
    const last = turns.at(-1);
    // Consecutive turns of one role are one turn (tool results after each other, a result and a note).
    if (last && last.role === role) (last.content as Record<string, unknown>[]).push(...blocks);
    else turns.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'system') { system.push(typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n')); continue; }
    if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id ?? '', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }]);
      continue;
    }
    const blocks: Record<string, unknown>[] = [];
    if (typeof m.content === 'string') { if (m.content) blocks.push({ type: 'text', text: m.content }); }
    else for (const part of m.content) {
      if (part.type === 'text') blocks.push({ type: 'text', text: part.text });
      else if (part.type === 'image_url') { const image = anthropicImage(part.image_url.url); if (image) blocks.push(image); }
    }
    for (const call of m.tool_calls ?? []) {
      let input: unknown = {};
      try { input = JSON.parse(call.function.arguments || '{}'); } catch { input = {}; }
      blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input: obj(input) ?? {} });
    }
    push(m.role === 'assistant' ? 'assistant' : 'user', blocks);
  }
  return { ...(system.length ? { system: system.join('\n\n') } : {}), messages: turns };
}

export function anthropicTools(tools: ToolSpec[]): Record<string, unknown>[] {
  return tools.map((t) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters }));
}

function anthropicContent(ctx: AdapterContext, model: string, blocks: unknown[], stopReason: unknown): { content: string; tool_calls: ToolCall[] } {
  if (stopReason === 'refusal') throw new ProviderError(ctx.provider.id, `LLM API error (${label(ctx, model)}) refusal: the model declined the request. Nothing was changed.`);
  let content = '';
  const calls: ToolCall[] = [];
  for (const block of blocks.map(obj)) {
    if (!block) continue;
    if (block.type === 'text' && str(block.text)) content += block.text;
    if (block.type === 'tool_use' && str(block.name)) {
      calls.push({ id: str(block.id) ?? `call_${calls.length}`, type: 'function', function: { name: block.name as string, arguments: JSON.stringify(obj(block.input) ?? {}) } });
    }
  }
  return { content, tool_calls: calls };
}

async function anthropicTurn(ctx: AdapterContext, req: TurnRequest): Promise<TurnReply> {
  const conversation = anthropicConversation(req.messages);
  const stream = !!req.onToken && ctx.provider.streams;
  const body: Record<string, unknown> = { model: req.model, max_tokens: req.maxTokens ?? 4096, messages: conversation.messages };
  if (conversation.system) body.system = conversation.system;
  if (req.tools?.length) body.tools = anthropicTools(req.tools);
  if (stream) body.stream = true;
  const res = await post(ctx, req.model, 'messages', body);
  if (!stream) {
    const data = await json(ctx, req.model, res);
    if (!Array.isArray(data.content)) throw unusable(ctx, req.model, JSON.stringify(data));
    const out = anthropicContent(ctx, req.model, data.content, data.stop_reason);
    const usage = obj(data.usage);
    if (out.content && req.onToken) req.onToken(out.content);
    return { ...out, usage: { input: num(usage?.input_tokens), output: num(usage?.output_tokens) } };
  }
  // Anthropic's stream events: content_block_start / _delta (text_delta, input_json_delta), message_delta.
  const blocks = new Map<number, Record<string, unknown>>();
  const partial = new Map<number, string>();
  let stopReason: unknown;
  let toolTurn = false;
  const usage: Usage = {};
  let started = false;
  for await (const event of events(res)) {
    switch (event.type) {
      case 'message_start': {
        started = true;
        const u = obj(obj(event.message)?.usage); usage.input = num(u?.input_tokens); usage.output = num(u?.output_tokens);
        break;
      }
      case 'content_block_start': {
        const index = num(event.index) ?? 0; const block = obj(event.content_block);
        if (block) { blocks.set(index, { ...block }); if (block.type === 'tool_use') toolTurn = true; }
        break;
      }
      case 'content_block_delta': {
        const index = num(event.index) ?? 0; const delta = obj(event.delta);
        if (delta?.type === 'text_delta' && str(delta.text)) {
          const block = blocks.get(index) ?? { type: 'text', text: '' };
          block.text = (str(block.text) ?? '') + delta.text; blocks.set(index, block);
          if (!toolTurn) req.onToken!(delta.text as string);
        } else if (delta?.type === 'input_json_delta' && str(delta.partial_json)) {
          partial.set(index, (partial.get(index) ?? '') + delta.partial_json);
        }
        break;
      }
      case 'message_delta': {
        stopReason = obj(event.delta)?.stop_reason ?? stopReason;
        const u = obj(event.usage); if (u) usage.output = num(u.output_tokens) ?? usage.output;
        break;
      }
      case 'error': throw new ProviderError(ctx.provider.id, `LLM API error (${label(ctx, req.model)}) stream: ${redact(JSON.stringify(obj(event.error) ?? event))}`);
      default: break;
    }
  }
  if (!started && blocks.size === 0) throw unusable(ctx, req.model, 'a stream without a message');
  const ordered = [...blocks.entries()].sort(([a], [b]) => a - b).map(([index, block]) => {
    if (block.type === 'tool_use' && partial.get(index)) {
      try { block.input = JSON.parse(partial.get(index)!); } catch { block.input = {}; }
    }
    return block;
  });
  return { ...anthropicContent(ctx, req.model, ordered, stopReason), usage };
}

// ============================================================================================
// Ollama (this Mac, local mode only)
// ============================================================================================

/** The chat form in Ollama's: text in `content`, pictures as base64 in `images`, tool arguments as objects. */
export function ollamaMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((m) => {
    const out: Record<string, unknown> = { role: m.role };
    if (typeof m.content === 'string') out.content = m.content;
    else {
      out.content = m.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
      const images = m.content.flatMap((p) => (p.type === 'image_url' && /^data:[^,]*;base64,/.test(p.image_url.url) ? [p.image_url.url.slice(p.image_url.url.indexOf(',') + 1)] : []));
      if (images.length) out.images = images;
    }
    if (m.tool_calls?.length) {
      out.tool_calls = m.tool_calls.map((c) => {
        let args: unknown = {};
        try { args = JSON.parse(c.function.arguments || '{}'); } catch { args = {}; }
        return { function: { name: c.function.name, arguments: obj(args) ?? {} } };
      });
    }
    if (m.role === 'tool' && m.name) out.tool_name = m.name;
    return out;
  });
}

/** Room for the tool list, the conversation and the answer: Ollama's default is a few thousand tokens. */
export const OLLAMA_CONTEXT_TOKENS = 16_384;

/**
 * Ollama's chat, with what is missing said as such: no model by that name (Ollama answers 404
 * "model … not found") is 422 `model_missing` with the model's entry in the register, and
 * nothing answering on the port is 503 `model_unavailable` (`requirement: "ollama"`). Until
 * 2026-11-20 both were a `provider_error` or a bare connection error. A cancel stays a cancel.
 */
async function ollamaPost(ctx: AdapterContext, model: string, body: Record<string, unknown>): Promise<Response> {
  let res: Response;
  try {
    res = await ctx.send(`${ctx.provider.base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(ctx.provider.extraHeaders ?? {}) },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
  } catch (err) {
    if (ctx.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') throw err;
    // Only a connection that failed: a refused host (`provider_host_refused`) is an answer of its own.
    if (err instanceof HttpError) throw err;
    const cause = (err as { cause?: { code?: string } } | null)?.cause?.code;
    throw new ModelUnavailableError(ctx.provider.title, cause ?? 'no connection');
  }
  if (res.status === 404) {
    const said = await res.text().catch(() => '');
    if (/not found/i.test(said)) throw new ModelMissingError(model, ctx.provider.title, localModelRequirement(model));
    throw new ProviderError(ctx.provider.id, `LLM API error (${label(ctx, model)}) ${res.status}: ${redact(said)}`);
  }
  if (!res.ok) throw await providerFailure(ctx, model, res);
  return res;
}

async function ollamaTurn(ctx: AdapterContext, req: TurnRequest): Promise<TurnReply> {
  const body: Record<string, unknown> = {
    model: req.model, messages: ollamaMessages(req.messages), stream: false, think: false,
    options: { num_ctx: OLLAMA_CONTEXT_TOKENS, ...(req.temperature !== undefined ? { temperature: req.temperature } : {}), num_predict: req.maxTokens ?? 4096 },
  };
  if (req.tools?.length) body.tools = req.tools;
  if (req.json) body.format = 'json';
  if (req.keepAliveZero) body.keep_alive = 0;
  const res = await ollamaPost(ctx, req.model, body);
  const data = await json(ctx, req.model, res);
  const message = obj(data.message);
  if (!message) throw unusable(ctx, req.model, JSON.stringify(data));
  const content = str(message.content) ?? '';
  const calls = arr(message.tool_calls).map((c, i) => {
    const f = obj(obj(c)?.function);
    const args = f?.arguments;
    return { id: `call_${i}`, type: 'function' as const, function: { name: str(f?.name) ?? '', arguments: typeof args === 'string' ? args : JSON.stringify(obj(args) ?? {}) } };
  }).filter((c) => c.function.name);
  if (content && req.onToken) req.onToken(content);
  return { content, tool_calls: calls, usage: { input: num(data.prompt_eval_count), output: num(data.eval_count) } };
}

export function turn(ctx: AdapterContext, req: TurnRequest, adapter = ctx.provider.adapter): Promise<TurnReply> {
  switch (adapter) {
    case 'chat': return chatTurn(ctx, req);
    case 'responses': return responsesTurn(ctx, req);
    case 'anthropic': return anthropicTurn(ctx, req);
    case 'ollama': return ollamaTurn(ctx, req);
  }
}
