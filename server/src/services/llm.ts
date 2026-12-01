/**
 * THE COMMON TEXT INTERFACE: every request to a language model for text goes through here (the
 * Copilot, the script chat, the dramaturg, the screenplay tools, the one-off analyses, the
 * picture descriptions and the Copilot's listening: 26 call sites, 2026-11-17). Nothing else in
 * `server/src` calls a provider's text endpoint (`test/text-interface.test.ts` reads the source).
 *
 * WHAT IT DECIDES, in one place:
 *  - THE SERVICE AND THE MODEL. A workspace setting names a model as `<provider>:<id>`
 *    (services/text/providers.ts, `parseModelRef`), or as a plain id from before, which runs where
 *    it ran before: OpenRouter, or OpenAI when the server says `LLM_PROVIDER=openai` or has only
 *    an OpenAI key. Without a setting: `LLM_MODEL`, else the register's text model of that
 *    service (lib/model-registry.json, role `text`). A service the register has no model for
 *    (Anthropic, xAI, Google, Berget, Grunden) runs the model the workspace chose from that
 *    service's own list; without one the request is refused (`unknown_model`), never guessed.
 *  - THE KEY. Rule 1 of services/workspace-keys.ts, for text too since 2026-11-17: the key the
 *    workspace stored for that service, else the server's own, else `missing_key`. One key per
 *    service, and it goes to that service's own hosts only (lib/provider-hosts.ts,
 *    `providerFetch`): an address in an answer is never followed. The Copilot's listening keeps
 *    the server's own key (`keyFrom: 'server'`): its consent names who pays
 *    (services/audio-consent.ts). A local model server (Ollama) takes no key, runs only in local
 *    mode (`localModelFetch`, 127.0.0.1) and only for a model that has passed the evaluation.
 *  - THE FORM: services/text/adapters.ts (Chat Completions, Responses, Anthropic Messages,
 *    Ollama's chat), tool calls in the chat form whatever the provider, streaming where the
 *    provider documents it (otherwise the whole answer arrives once), a time limit per request
 *    and the caller's own signal.
 *  - THE ERRORS: the provider's own words, kept (`ProviderError`, with the codes
 *    `provider_error`, `provider_out_of_credits`, `provider_key_rejected`); an answer that is
 *    not one Flimmer can use is a `provider_error` that says so.
 *  - THE COST: tokens as the answer counts them, at the price the register knows for the model
 *    (OpenRouter's own list, `openrouter-api`, with the day it was read); unknown is unknown,
 *    never 0 and never a stand-in (`TextCost.amount: null`).
 *
 * A paid job while it runs (services/paid-jobs.ts).
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { modelWithRole, MODELS, SERVICES } from '../lib/model-registry.js';
import { workspaceSettings, projects } from '../db/schema.js';
import { HttpError, MissingApiKeyError } from '../lib/http-errors.js';
import { paidJob } from './paid-jobs.js';
import { localModelFetch, providerFetch, type ProviderTransport } from '../lib/provider-hosts.js';
import { envKey, type KeyProvider } from '../lib/provider-keys.js';
import { STANDALONE } from '../lib/runtime.js';
import { withLocalModelRequirement } from '../lib/requirements.js';
import { providerKey } from './workspace-keys.js';
import { getDiscoveryCache } from './ai/model-discovery.js';
import { TEXT_PROVIDERS, parseModelRef, type TextAdapter, type TextProvider, type TextProviderId } from './text/providers.js';
import { turn, type ChatMessage, type ContentPart, type Send, type ToolCall, type ToolSpec, type Usage } from './text/adapters.js';

export type LLMContentPart = ContentPart;
export type LLMToolCall = ToolCall;
export type LLMTool = ToolSpec;

/** A message as the callers write it. */
export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | LLMContentPart[];
}

/** A turn including tool-call metadata (the script chat persists them). */
export type LLMTurnMessage = ChatMessage;

/** Which of a workspace's text models a request is for (its settings). */
export type TextPurpose = 'chat' | 'script' | 'continuity' | 'vision';

/** Look up a workspace-level model setting. */
export async function getWorkspaceTextModel(
  workspaceIdOrProjectId: string,
  purpose: TextPurpose,
  isProjectId = false,
): Promise<string | undefined> {
  try {
    const workspaceId = isProjectId ? await workspaceOfProject(workspaceIdOrProjectId) : workspaceIdOrProjectId;
    if (!workspaceId) return undefined;
    const keyMap = { chat: 'default_chat_model', script: 'default_script_model', continuity: 'default_continuity_model', vision: 'default_vision_model' } as const;
    const row = await db.query.workspaceSettings.findFirst({
      where: and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.key, keyMap[purpose])),
    });
    return row?.value || undefined;
  } catch {
    return undefined;
  }
}

async function workspaceOfProject(projectId: string): Promise<string | undefined> {
  const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { workspaceId: true } });
  return project?.workspaceId;
}

/** Whose request it is: a workspace's key is used for it (rule 1). Neither: the server's own key only. */
export interface TextScope { workspaceId?: string | null; projectId?: string | null }

export interface LLMOptions {
  /** A model as a setting names it (`provider:id`, or a plain id from before). */
  model?: string;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  /** Time limit per request in ms (default 120 000). */
  timeout?: number;
  /** Whose key and whose settings. */
  scope?: TextScope;
  /** `server`: the server's own key only (the listening). Default: the workspace's, else the server's. */
  keyFrom?: 'workspace' | 'server';
  /** The register role of the default model when none is named (`text`, `vision`, `listening`). */
  role?: string;
  /** Run on this service whatever a plain model id would mean. */
  provider?: TextProviderId;
  /** The caller's own signal (a client that went away, an overall deadline). */
  signal?: AbortSignal;
  /** Tests only: what makes the request in place of `fetch` (the key and host rules still apply). */
  providerTransport?: ProviderTransport;
  /** The evaluation only: a local model that has not passed it yet, and unload it after each answer. */
  evaluation?: { localModel: boolean; keepAliveZero: boolean };
}

// ============================================================================================
// Resolving the service, the model and the key
// ============================================================================================

export interface ResolvedText {
  provider: TextProvider;
  model: string;
  /** The adapter for this model (a register model may name its own). */
  adapter: TextAdapter;
  /** '' for a local server. Passed down with the call; never kept. */
  key: string;
}

function keyedOf(provider: TextProvider): KeyProvider | null {
  return provider.keyed as KeyProvider | null;
}

/** The service a plain model id runs on: as before the providers came. */
async function legacyProvider(keyFor: (p: TextProviderId) => Promise<string>): Promise<TextProviderId> {
  const explicit = process.env.LLM_PROVIDER;
  if (explicit === 'openrouter' || explicit === 'openai') return explicit;
  if (await keyFor('openrouter')) return 'openrouter';
  if (await keyFor('openai')) return 'openai';
  // Neither key: the text features run on OpenRouter by default, so that is the key to ask for.
  throw new MissingApiKeyError('openrouter');
}

function evaluatedLocalModels(): string[] {
  return SERVICES.find((s) => s.id === 'ollama')?.evaluatedModels ?? [];
}

export async function resolveText(options: LLMOptions = {}): Promise<ResolvedText> {
  const workspaceId = options.scope?.workspaceId ?? (options.scope?.projectId ? await workspaceOfProject(options.scope.projectId) : undefined);
  const keyFor = async (id: TextProviderId): Promise<string> => {
    const keyed = keyedOf(TEXT_PROVIDERS[id]);
    if (!keyed) return '';
    if (options.keyFrom === 'server' || !workspaceId) return envKey(keyed);
    return providerKey(workspaceId, keyed);
  };
  const ref = options.model ? parseModelRef(options.model) : null;
  const providerId = ref?.provider ?? options.provider ?? await legacyProvider(keyFor);
  const provider = TEXT_PROVIDERS[providerId];

  let model = ref?.model ?? '';
  if (!model) {
    const fromEnv = process.env.LLM_MODEL?.trim();
    if (fromEnv && (options.role ?? 'text') === 'text') model = fromEnv;
    else {
      try { model = modelWithRole(options.role ?? 'text', providerId).id; } catch {
        throw new HttpError(400, `No ${provider.title} model is chosen for this: choose one in the workspace's settings.`, 'unknown_model');
      }
    }
  }

  if (provider.localOnly) {
    // the provider rules: local mode only, and a model that passed the evaluation.
    // `requirement` names the model's entry in the app's register when it has one (lib/requirements.ts).
    if (!STANDALONE && !options.evaluation?.localModel) throw new HttpError(400, `${provider.title} runs only when Flimmer works on this Mac.`, 'unknown_model', { model, ...withLocalModelRequirement(model) });
    if (!options.evaluation?.localModel && !evaluatedLocalModels().includes(model)) {
      throw new HttpError(400, `The ${provider.title} model ${model} has not passed Flimmer's evaluation.`, 'unknown_model', { model, ...withLocalModelRequirement(model) });
    }
  }

  const key = provider.keyed ? await keyFor(providerId) : '';
  if (provider.keyed && !key) throw new MissingApiKeyError(provider.keyed);
  const registered = MODELS.find((m) => m.provider === providerId && m.id === model) as { adapter?: TextAdapter } | undefined;
  return { provider, model, adapter: registered?.adapter ?? provider.adapter, key };
}

// ============================================================================================
// Cost
// ============================================================================================

/** A text model's price per token, in the shared shape (a known price has a source and a day). */
export interface TextPrice { input: number; output: number; currency: 'USD'; per: 'token'; source: string; asOf: string }

/**
 * What a call cost: the tokens, and the amount with what it is (`basis`, never the two mixed):
 *  - `reported`: what the provider itself said the call cost (OpenRouter's `usage.cost`), for
 *    every turn of it; shown as "reported by OpenRouter";
 *  - `tokenPrice`: worked out from the tokens at the list's price per token, where any turn
 *    has no reported cost; shown as "calculated from the token price";
 *  - null, with the amount null: neither is known.
 */
export interface TextCost {
  inputTokens: number | null;
  outputTokens: number | null;
  price: TextPrice | null;
  amount: number | null;
  basis: TextCostBasis | null;
}
export type TextCostBasis = 'reported' | 'tokenPrice';

/** The price the register knows for a text model: OpenRouter's own list, as last read; else unknown. */
export function textPrice(provider: TextProviderId, model: string): TextPrice | null {
  if (provider !== 'openrouter') return null;
  const cache = getDiscoveryCache();
  const day = /^\d{4}-\d{2}-\d{2}/.exec(cache?.fetchedAt ?? '')?.[0];
  const found = cache?.models.find((m) => m.provider === 'openrouter' && m.id === model);
  const input = found?.pricing?.prompt, output = found?.pricing?.completion;
  if (!day || typeof input !== 'number' || typeof output !== 'number' || !(input >= 0) || !(output >= 0)) return null;
  return { input, output, currency: 'USD', per: 'token', source: 'openrouter-api', asOf: day };
}

export function costOf(usage: Usage[], price: TextPrice | null): TextCost {
  const sum = (key: 'input' | 'output' | 'cost') => (usage.every((u) => typeof u[key] === 'number') && usage.length > 0 ? usage.reduce((a, u) => a + (u[key] as number), 0) : null);
  const inputTokens = sum('input'), outputTokens = sum('output');
  // The provider's own cost only when every turn has one: a reported and a calculated amount are never added up.
  const reported = sum('cost');
  if (reported !== null) return { inputTokens, outputTokens, price, amount: Math.round(reported * 1e12) / 1e12, basis: 'reported' };
  const amount = price && inputTokens !== null && outputTokens !== null ? inputTokens * price.input + outputTokens * price.output : null;
  return { inputTokens, outputTokens, price, amount, basis: amount === null ? null : 'tokenPrice' };
}

// ============================================================================================
// One answer
// ============================================================================================

/** What tests put in place of the provider: one chat-completions-shaped turn. */
export type LLMTransport = (body: Record<string, unknown>) => Promise<{ content: string | null; tool_calls?: LLMToolCall[]; usage?: Usage }>;

function sendFor(resolved: ResolvedText, transport?: ProviderTransport): Send {
  if (!resolved.provider.keyed) return (url, init) => localModelFetch(url, init, transport);
  const keyed = resolved.provider.keyed;
  return (url, init) => providerFetch(keyed, resolved.key, url, init, transport);
}

function signalFor(options: LLMOptions, fallback: number): AbortSignal {
  const timeout = AbortSignal.timeout(options.timeout ?? fallback);
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

/** The whole answer of a text call, with what it ran on and what it cost. */
export interface TextAnswer { content: string; provider: TextProviderId; model: string; cost: TextCost }

/** One answer from the language model, with its cost. */
export function callText(messages: LLMMessage[], options: LLMOptions = {}): Promise<TextAnswer> {
  return paidJob('text', async () => {
    const resolved = await resolveText(options);
    const reply = await turn({ provider: resolved.provider, send: sendFor(resolved, options.providerTransport), signal: signalFor(options, 120_000) }, {
      model: resolved.model, messages: messages as ChatMessage[], temperature: options.temperature ?? 0.7,
      maxTokens: options.maxTokens ?? 4096, json: options.jsonMode, keepAliveZero: options.evaluation?.keepAliveZero,
    }, resolved.adapter);
    return { content: reply.content, provider: resolved.provider.id, model: resolved.model, cost: costOf([reply.usage], textPrice(resolved.provider.id, resolved.model)) };
  });
}

/** One answer from the language model: its text. */
export async function callLLM(messages: LLMMessage[], options: LLMOptions = {}): Promise<string> {
  return (await callText(messages, options)).content;
}

// ============================================================================================
// Tool calls
// ============================================================================================

type ToolHandler = (args: Record<string, unknown>) => Promise<string>;

/** A tool the model called that the client (the Flimmer app) runs, not the server. */
export interface ClientToolCall {
  /** The provider's tool call id; the client echoes it with the result. */
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** What the model produced: its final text, or the client tool calls it stopped at. */
export interface ToolLoopResult {
  content: string;
  /** Non-empty when the loop stopped because the model called a client tool. */
  clientCalls: ClientToolCall[];
  /** What the conversation cost (every round of it). */
  cost?: TextCost;
}

export interface ToolLoopOptions extends LLMOptions {
  /** Tool names the client runs. A turn that calls one ends the loop (see `runToolLoop`). */
  clientTools?: ReadonlySet<string>;
  /** Replaces the provider request (tests use a fake LLM; nothing leaves the process). */
  transport?: LLMTransport;
}

export interface StreamCallbacks {
  /** Called for each piece of text of the final (non-tool-call) answer. */
  onToken: (text: string) => void;
  /** Called after each tool-call round with the names of the tools that were run. */
  onToolProgress?: (toolNames: string[]) => void;
}

const MAX_ITERATIONS = 15;

/**
 * The tool loop: while the model asks for tool calls, run them and give it the results, until
 * it answers with text. Tools named in `options.clientTools` are not run here: they run in the
 * client (sibling apps on the user's Mac). A turn that calls any of them ends
 * the loop and returns those calls in `clientCalls`; server tools asked for in the same turn
 * are not run (the model can ask again once it has the client's results).
 */
export function runToolLoop(
  messages: LLMTurnMessage[],
  tools: LLMTool[],
  toolHandlers: Record<string, ToolHandler>,
  options: ToolLoopOptions = {},
  captureMessages?: LLMTurnMessage[],
  callbacks?: StreamCallbacks,
): Promise<ToolLoopResult> {
  return paidJob('text', () => loop(messages, tools, toolHandlers, options, captureMessages, callbacks));
}

async function loop(
  messages: LLMTurnMessage[],
  tools: LLMTool[],
  toolHandlers: Record<string, ToolHandler>,
  options: ToolLoopOptions,
  captureMessages: LLMTurnMessage[] | undefined,
  callbacks: StreamCallbacks | undefined,
): Promise<ToolLoopResult> {
  const resolved = options.transport ? null : await resolveText(options);
  const clientTools = options.clientTools ?? new Set<string>();
  const usage: Usage[] = [];
  const msgs = [...messages];

  const ask = async (onToken?: (text: string) => void): Promise<{ content: string; tool_calls: LLMToolCall[] }> => {
    if (options.transport) {
      const body: Record<string, unknown> = { messages: msgs, temperature: options.temperature ?? 0.7, max_tokens: options.maxTokens ?? 4096, tools };
      if (options.model) body.model = options.model;
      if (options.jsonMode) body.response_format = { type: 'json_object' };
      const msg = await options.transport(body);
      if (msg.usage) usage.push(msg.usage);
      const content = typeof msg.content === 'string' ? msg.content : '';
      if (content && onToken && !(msg.tool_calls?.length)) onToken(content);
      return { content, tool_calls: msg.tool_calls ?? [] };
    }
    const reply = await turn({ provider: resolved!.provider, send: sendFor(resolved!, options.providerTransport), signal: signalFor(options, callbacks ? 180_000 : 120_000) }, {
      model: resolved!.model, messages: msgs, tools: tools.length ? tools : undefined, temperature: options.temperature ?? 0.7,
      maxTokens: options.maxTokens ?? 4096, json: options.jsonMode, onToken, keepAliveZero: options.evaluation?.keepAliveZero,
    }, resolved!.adapter);
    usage.push(reply.usage);
    return reply;
  };
  const cost = () => costOf(usage, resolved ? textPrice(resolved.provider.id, resolved.model) : null);

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    options.signal?.throwIfAborted();
    const msg = await ask(callbacks?.onToken);

    if (msg.tool_calls.length === 0) {
      captureMessages?.push({ role: 'assistant', content: msg.content });
      return { content: msg.content, clientCalls: [], cost: cost() };
    }

    // The client runs these; stop here and hand them over.
    const forClient = msg.tool_calls.filter((tc) => clientTools.has(tc.function.name));
    if (forClient.length > 0) {
      const clientCalls = forClient.map((tc) => {
        let args: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(tc.function.arguments || '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
        } catch { /* malformed arguments: the client validates against the schema */ }
        return { id: tc.id, name: tc.function.name, args };
      });
      captureMessages?.push({ role: 'assistant', content: msg.content, tool_calls: forClient });
      return { content: msg.content, clientCalls, cost: cost() };
    }

    msgs.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls });
    captureMessages?.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls });

    const names: string[] = [];
    for (const tc of msg.tool_calls) {
      const handler = toolHandlers[tc.function.name];
      let result: string;
      if (handler) {
        try {
          result = await handler(JSON.parse(tc.function.arguments || '{}'));
        } catch (err) {
          result = `Error: ${(err as Error).message}`;
        }
      } else {
        result = `Unknown tool: ${tc.function.name}`;
      }
      msgs.push({ role: 'tool', content: result, tool_call_id: tc.id });
      captureMessages?.push({ role: 'tool', content: result, tool_call_id: tc.id, name: tc.function.name });
      names.push(tc.function.name);
    }
    callbacks?.onToolProgress?.(names);
  }

  throw new Error('Tool calling loop exceeded maximum iterations');
}

/**
 * Call the model with tools until it answers with text (at most 15 rounds). With
 * `captureMessages`, every new message of the loop (tool calls, their results and the final
 * text) is appended to it in order; the given `messages` are not.
 */
export async function callLLMWithTools(
  messages: LLMMessage[],
  tools: LLMTool[],
  toolHandlers: Record<string, ToolHandler>,
  options: ToolLoopOptions = {},
  captureMessages?: LLMTurnMessage[],
): Promise<ToolLoopResult> {
  return runToolLoop(messages as LLMTurnMessage[], tools, toolHandlers, options, captureMessages);
}

/**
 * The same with the final answer's text streamed to `callbacks.onToken` where the provider
 * documents a stream (elsewhere it arrives once, whole). Tool rounds are not streamed.
 */
export function callLLMWithToolsStreaming(
  messages: LLMMessage[],
  tools: LLMTool[],
  toolHandlers: Record<string, ToolHandler>,
  options: ToolLoopOptions = {},
  captureMessages: LLMTurnMessage[] | undefined,
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
): Promise<ToolLoopResult> {
  return runToolLoop(messages as LLMTurnMessage[], tools, toolHandlers, { ...options, signal: signal ?? options.signal }, captureMessages, callbacks);
}

/** Which service and model the server's own text runs on, for the status: names only. */
export function getLLMInfo() {
  try {
    const explicit = process.env.LLM_PROVIDER;
    const provider: TextProviderId = explicit === 'openai' || explicit === 'openrouter' ? explicit
      : envKey('openrouter') ? 'openrouter' : envKey('openai') ? 'openai' : (() => { throw new Error('none'); })();
    const model = process.env.LLM_MODEL || modelWithRole('text', provider).id;
    return { provider, model, configured: true };
  } catch {
    return { provider: null, model: null, configured: false };
  }
}
