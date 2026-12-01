/**
 * One Copilot turn without Express or the database: request validation, the prompt, the tool
 * loop (with client tools, see client-tools.ts) and the reply's `{message, actions}`. The
 * route in routes/copilot.ts adds the project's server tools and persists the messages.
 */
import { z } from 'zod';
import { runToolLoop, type LLMTool, type LLMTransport, type LLMTurnMessage, type TextScope } from '../services/llm.js';
import {
  clientToolsPrompt, clientToolsSchema, continuationMessages, siblingActions, toLLMTools, toolResultsSchema,
} from './client-tools.js';
import { appFactsSchema, factsBlock, workFacts } from '../services/text/facts.js';
import { checkAnswer, type Withheld } from '../services/text/answer.js';
import { withoutIdentifiers } from '../services/text/numbers.js';
import { askedFor, withAsked } from '../services/text/asked.js';
import type { ChangeKind } from '../services/text/claims.js';
import type { FrameRate } from './frame-rate.js';
import type { ToolResult } from './client-tools.js';

/**
 * The server tool the user is asked about before every call (the listening, `analyze_audio`;
 * services/audio-analysis.ts). Its call stops the loop like a client tool's; the reply carries
 * an `audio_analysis_request` action, and the app answers in `toolResults` with
 * `{"decision": "run"}` or `{"decision": "declined"}`. The server runs it, or tells the model
 * that the user declined: the result the model gets is never the app's own text.
 */
export const ASK_FIRST_TOOL = 'analyze_audio';

/**
 * What the model gets for a call of the listening when the request turned it off
 * (`disableAudioAnalysis`): nothing was read or sent.
 */
export const LISTENING_OFF = JSON.stringify({
  status: 'not_offered',
  sent: false,
  message: 'Listening (analyze_audio) is off in this conversation: Flimmer cannot ask the user before it here. '
    + 'Nothing was sent and nothing was listened to. Say so in one sentence if the user asked you to listen, '
    + 'answer what you can without it, and never guess what the audio contains.',
});

/** The line the system prompt gets when the listening is off in the request. */
export const LISTENING_OFF_PROMPT = '\n\n## Listening is off\nanalyze_audio is not offered in this conversation: do not call it. If the user asks you to listen, say that listening is off here and answer without it.';

export const audioDecisionSchema = z.object({ decision: z.enum(['run', 'declined']) }).strict();

export const chatSchema = z.object({
  /** What the user typed. Omitted in the request that only carries `toolResults`. */
  message: z.string().min(1).max(10000).optional(),
  context: z.object({
    projectId: z.string(),
    projectName: z.string().optional(),
    activeSceneId: z.string().nullable().optional(),
    activeSceneName: z.string().nullable().optional(),
    selectedNodeIds: z.array(z.string()).optional(),
    viewMode: z.string().optional(),
    shotCount: z.number().optional(),
    sceneCount: z.number().optional(),
    /** The audio clip selected on the timeline, which sibling tools act on. */
    selectedAudioClip: z.object({
      id: z.string().max(100),
      name: z.string().max(300),
      duration: z.number().nonnegative(),
      timelineOffset: z.number().nonnegative(),
      linkedShotId: z.string().max(100).nullable().optional(),
      sampleRate: z.number().positive().optional(),
    }).optional(),
    /** "This episode": the selected story (else the project), which a cover is made for. */
    episode: z.object({
      title: z.string().max(300),
      storyId: z.string().max(100).nullable().optional(),
    }).optional(),
    /** What the app measured (lengths, starts, counts, pages): the facts the answer is checked against. */
    facts: appFactsSchema.optional(),
  }),
  history: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string(),
  })).optional(),
  /** Tools the app runs on the Mac (sibling apps). Validated: names, size, JSON Schema params. */
  clientTools: clientToolsSchema.optional(),
  /** Results of the `sibling_call` actions of the previous reply, run by the app. */
  toolResults: toolResultsSchema.optional(),
  /**
   * The listening (`analyze_audio`) is not offered in this turn: sent by an app that did not see
   * `server.audioAnalysisAsks` in `GET /api/auth/me`, and so cannot rely on the server to ask the
   * user before each call. The model gets no such tool, and a call it makes anyway reads and
   * sends nothing (`LISTENING_OFF`). An older server ignores the field.
   */
  disableAudioAnalysis: z.boolean().optional(),
  /**
   * The app's id for this turn (a UUID), sent with a message by an app that saw
   * `server.copilotClientTurnId` in `GET /api/auth/me`. The question is kept with it BEFORE the
   * model is called and the reply with it after; the same id again runs nothing (routes/copilot.ts).
   * An older server refuses the field (unknown_field).
   */
  clientTurnId: z.string().uuid().optional(),
}).superRefine((body, ctx) => {
  if (body.clientTurnId && !body.message) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'clientTurnId goes with a message.' });
  }
  if (!body.message && !body.toolResults) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Send a message, or toolResults to continue.' });
  }
  if (body.message && body.toolResults) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Send either a message or toolResults, not both.' });
  }
  if (body.toolResults?.some((r) => r.tool !== ASK_FIRST_TOOL) && !(body.clientTools?.length)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'toolResults need the clientTools they answer.' });
  }
  if (body.disableAudioAnalysis && body.toolResults?.some((r) => r.tool === ASK_FIRST_TOOL)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${ASK_FIRST_TOOL} is off in this request (disableAudioAnalysis): there is no decision to send.` });
  }
  for (const r of body.toolResults ?? []) {
    if (r.tool === ASK_FIRST_TOOL && !audioDecisionSchema.safeParse(r.result).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `A result for ${ASK_FIRST_TOOL} is {"decision": "run"} or {"decision": "declined"}.` });
    }
  }
});

export type ChatRequest = z.infer<typeof chatSchema>;

export function contextBlock(context: ChatRequest['context']): string {
  const lines: string[] = [];
  if (context.projectName) lines.push(`Project: "${context.projectName}"`);
  if (context.activeSceneName) lines.push(`Active scene: "${context.activeSceneName}" (id: ${context.activeSceneId})`);
  if (context.viewMode) lines.push(`Current view: ${context.viewMode}`);
  if (context.sceneCount !== undefined) lines.push(`Total scenes: ${context.sceneCount}`);
  if (context.shotCount !== undefined) lines.push(`Total shots: ${context.shotCount}`);
  if (context.selectedNodeIds && context.selectedNodeIds.length > 0) {
    lines.push(`Selected nodes: ${context.selectedNodeIds.length} node(s) selected on canvas`);
  }
  const clip = context.selectedAudioClip;
  if (clip) {
    const at = `${clip.timelineOffset.toFixed(2)} s on the timeline`;
    const rate = clip.sampleRate ? `, ${clip.sampleRate} Hz` : '';
    const linked = clip.linkedShotId ? `, follows shot ${clip.linkedShotId}` : '';
    lines.push(`Selected audio clip: "${clip.name}" (track id: ${clip.id}, ${clip.duration.toFixed(2)} s at ${at}${rate}${linked})`);
  }
  if (context.episode) {
    lines.push(`Episode: "${context.episode.title}" (${context.episode.storyId ? `the selected story, id: ${context.episode.storyId}` : 'the project; no story is selected'})`);
  }
  return lines.length > 0 ? `\n\n## Current Project Context\n${lines.join('\n')}` : '';
}

/** The model's text as `{message, actions}`: JSON when it wrote JSON, else the plain text. */
export function parseReply(raw: string): { message: string; actions: Record<string, unknown>[] } {
  let parsed: { message: string; actions: Record<string, unknown>[] };
  try {
    let cleaned = raw.trim();
    const jsonMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (jsonMatch) cleaned = jsonMatch[1].trim();
    if (!cleaned.startsWith('{')) {
      const braceMatch = cleaned.match(/\{[\s\S]*\}/);
      if (braceMatch) cleaned = braceMatch[0];
    }
    const obj = JSON.parse(cleaned);
    if (obj.type && typeof obj.type === 'string') {
      // Model returned a single action object directly instead of {message, actions}
      parsed = { message: obj.message || `I'll ${obj.type.replace(/_/g, ' ')} for you.`, actions: [obj] };
    } else {
      parsed = { message: obj.message || cleaned, actions: Array.isArray(obj.actions) ? obj.actions : [] };
    }
  } catch {
    parsed = { message: raw, actions: [] };
  }
  // Sibling calls only come from real tool calls of listed client tools, never from text.
  parsed.actions = parsed.actions.filter((a) => a && typeof a === 'object' && a.type !== 'sibling_call');
  return parsed;
}

export interface TurnDeps {
  systemPrompt: string;
  /** The server's own tools (project data). */
  tools: LLMTool[];
  handlers: Record<string, (args: Record<string, unknown>) => Promise<string>>;
  model?: string;
  /** Whose key the turn runs on (services/llm.ts: the workspace's, else the server's). */
  scope?: TextScope;
  /** The project's frame rate, for the frames and timecodes of the worked-out figures. */
  rate?: FrameRate | null;
  /** Tests pass a fake LLM. */
  transport?: LLMTransport;
  /** The evaluation only (scripts/assistant-eval.ts): a local model, unloaded after each answer. */
  evaluation?: { localModel: boolean; keepAliveZero: boolean };
  /**
   * The listening, when it can run in this workspace (key and consent): its calls stop the loop
   * and are asked about (`ASK_FIRST_TOOL`). Without it the tool's handler answers at once, as
   * it does when nothing may be sent (`missing_key`, `needs_consent`).
   */
  askFirst?: {
    /** Steps 1–3 for one call: the question's details, or the answer the model gets at once. */
    prepare: (args: Record<string, unknown>) => Promise<{ ready: true; request: Record<string, unknown> } | { ready: false; answer: string }>;
    /** Runs one call the user said yes to (all steps again, then the request). */
    run: (args: Record<string, unknown>) => Promise<string>;
    /** What the model gets for a call the user declined. */
    declined: string;
  };
}

export interface TurnResult {
  message: string;
  actions: Record<string, unknown>[];
  /** The user's message to persist (null in a tool-results continuation). */
  userMessage: string | null;
  /** Sentences of the model's answer that were held back (services/text/answer.ts). */
  withheld: Withheld;
  /** Nothing the model planned was done: its summary is not shown, only the app's own line. */
  summaryWithheld: boolean;
  /** The model's own text before the checks, and what they took out (the evaluation shows both). */
  planned?: string;
  removed?: { numbers: string[]; claims: string[] };
}

/** The Copilot's actions that change the project (the rest open, show or fill in something). */
export const CHANGING_ACTIONS: Record<string, ChangeKind> = { create_scene: 'scene', create_shot: 'shot', add_sticky_note: 'note' };

/** A sibling's tool that only reads (a transcript, a measurement): no change, no `asked`. */
export const isReadingTool = (name: string) => /_(get|list|read|measure|detect|analy[sz]e|find|show)(_|$)/.test(name);

/** What a sibling tool changes, for the claims check: Jämmer's sound, Glimmer's picture. */
const siblingKind = (name: string): ChangeKind => (name.startsWith('jammer_') ? 'sound' : name.startsWith('glimmer_') ? 'picture' : 'other');

/** Did a sibling call that the app ran do anything? (`SiblingToolResult.failure`: `status: "failed"`.) */
function succeeded(result: unknown): boolean {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const r = result as Record<string, unknown>;
    if (r.error !== undefined || ['failed', 'refused', 'canceled', 'cancelled', 'error'].includes(String(r.status))) return false;
  }
  return true;
}

/** The words that name a server tool or its subject, for the figures check (numbers.ts, point 4). */
const SERVER_TOOL_NAMES: Record<string, string[]> = {
  get_screenplay: ['get_screenplay', 'screenplay', 'script', 'manus', 'manuset', 'words', 'ord'],
  get_characters: ['get_characters', 'character', 'characters', 'karaktär', 'karaktärer', 'roll', 'roller'],
  get_locations: ['get_locations', 'location', 'locations', 'plats', 'platser', 'miljö', 'miljöer'],
  get_props: ['get_props', 'prop', 'props', 'rekvisita'],
  analyze_audio: ['analyze_audio', 'audio', 'ljud', 'ljudet', 'clip', 'klipp', 'klippet', 'segment'],
  get_production_dailies: ['get_production_dailies', 'dailies', 'generation', 'generations', 'genereringar', 'cost', 'costs', 'kostnad', 'kostade',
    'spent', 'lagt', 'approved', 'godkänd', 'godkända', 'done', 'klara', 'worked', 'arbetat', 'arbetade', 'hours', 'timmar', 'minuter', 'minutes', 'status', 'shots'],
};

/** A sibling tool's own words: its name, its operation's words, and what its arguments are called. */
function siblingNames(tool: string, args: Record<string, unknown>): string[] {
  const op = tool.split('_').slice(1);
  return [tool, op.join(' '), ...op, ...Object.keys(args), 'db', 'jämmer', 'jammer', 'glimmer'];
}

export async function copilotTurn(body: ChatRequest, deps: TurnDeps): Promise<TurnResult> {
  const clientTools = body.clientTools ?? [];
  const facts = body.context.facts;
  const worked = workFacts({
    ...facts,
    counts: { scenes: body.context.sceneCount, shots: body.context.shotCount, ...facts?.counts },
  }, deps.rate ?? null);
  const messages: LLMTurnMessage[] = [
    { role: 'system', content: deps.systemPrompt + contextBlock(body.context) + factsBlock(worked) + clientToolsPrompt(clientTools) },
  ];
  const history = (body.history || []).slice(-20).map((m) => ({ role: m.role, content: m.content }));
  // In a continuation, the last assistant message is the reply that carried the calls: its
  // text becomes the content of the rebuilt tool-call message.
  let assistantContent = '';
  if (body.toolResults && history.at(-1)?.role === 'assistant') assistantContent = history.pop()!.content;
  messages.push(...history);
  if (body.message) messages.push({ role: 'user', content: body.message });
  // The app's answer to an asked-about call is a decision, never the result: the server runs the
  // call on "run" and says it was declined on "declined" (without `askFirst`: not run either).
  const resolved: ToolResult[] = [];
  for (const r of body.toolResults ?? []) {
    if (r.tool !== ASK_FIRST_TOOL) { resolved.push(r); continue; }
    const yes = audioDecisionSchema.safeParse(r.result).data?.decision === 'run';
    const content = yes ? (deps.askFirst ? await deps.askFirst.run(r.args ?? {}) : await (deps.handlers[ASK_FIRST_TOOL]?.(r.args ?? {}) ?? 'Unknown tool'))
      : (deps.askFirst?.declined ?? 'The user declined the audio analysis: nothing was sent.');
    resolved.push({ ...r, result: content });
  }
  if (body.toolResults) messages.push(...continuationMessages(resolved, assistantContent));
  /** The question of this turn: the message, or in a continuation the user's last one. */
  const question = body.message ?? [...history].reverse().find((m) => m.role === 'user')?.content ?? '';

  const capture: LLMTurnMessage[] = [];
  // A changing sibling tool takes `asked` as well (services/text/asked.ts); it is taken off again below.
  const offered = toLLMTools(clientTools).map((t) => (isReadingTool(t.function.name) ? t
    : { ...t, function: { ...t.function, parameters: withAskedParameter(t.function.parameters) } }));
  const result = await runToolLoop(messages, [...deps.tools, ...offered], deps.handlers, {
    model: deps.model,
    scope: deps.scope,
    clientTools: new Set([...clientTools.map((t) => t.name), ...(deps.askFirst ? [ASK_FIRST_TOOL] : [])]),
    transport: deps.transport,
    evaluation: deps.evaluation,
  }, capture);

  // The figures may come from the app's facts, the server tools' results (in a sentence that
  // names the tool) and, in a continuation, what the sibling calls gave back.
  const toolNames = new Map(capture.flatMap((m) => (m.tool_calls ?? []).map((c) => [c.id, c.function.name] as const)));
  const operations = [
    ...capture.filter((m) => m.role === 'tool').map((m) => ({
      names: SERVER_TOOL_NAMES[m.name ?? toolNames.get(m.tool_call_id ?? '') ?? ''] ?? [m.name ?? ''],
      text: typeof m.content === 'string' ? m.content : '',
    })),
    ...resolved.map((r) => (r.tool === ASK_FIRST_TOOL
      ? { names: SERVER_TOOL_NAMES[ASK_FIRST_TOOL], text: typeof r.result === 'string' ? r.result : '' }
      : { names: siblingNames(r.tool, r.args ?? {}), text: JSON.stringify({ args: r.args, result: r.result }) })),
  ];
  const evidence = {
    question, state: [withoutIdentifiers(contextBlock(body.context)), ...worked.state], worked: worked.worked, operations,
    steps: (body.toolResults?.length ?? 0) + result.clientCalls.length, positions: worked.positions,
  };

  const userMessage = body.message ?? null;
  const asked = result.clientCalls.filter((c) => c.name === ASK_FIRST_TOOL);
  if (asked.length > 0 && deps.askFirst) {
    // The user is asked before each listening call. Sibling calls of the same turn are not
    // handed over: the model asks for them again once it has the answers.
    const actions: Record<string, unknown>[] = [];
    for (const call of asked) {
      const prepared = await deps.askFirst.prepare(call.args);
      // A call that cannot run (no such clip, a wrong range) is not asked about: the app sends
      // "run", and the call answers why without reading or sending anything.
      actions.push(prepared.ready
        ? { type: 'audio_analysis_request', id: call.id, args: call.args, ...prepared.request }
        : { type: 'audio_analysis_request', id: call.id, args: call.args, ready: false });
    }
    const text = result.content.trim() ? parseReply(result.content).message : '';
    const checked = checkAnswer(text, evidence, { done: [], notDone: [] });
    return { message: checked.text, actions, userMessage, withheld: checked.withheld, summaryWithheld: false, planned: text, removed: { numbers: checked.removedNumbers.map((r) => r.sentence), claims: checked.removedClaims } };
  }
  if (result.clientCalls.length > 0) {
    // Nothing has run yet: a sentence that says it has does not stand.
    const actions = siblingActions(result.clientCalls).map((a) => markAsked(a as unknown as Record<string, unknown>, question, isReadingTool(a.tool)));
    const text = result.content.trim() ? parseReply(result.content).message : '';
    const checked = checkAnswer(text, evidence, { done: [], notDone: [] });
    return { message: checked.text, actions, userMessage, withheld: checked.withheld, summaryWithheld: false, planned: text, removed: { numbers: checked.removedNumbers.map((r) => r.sentence), claims: checked.removedClaims } };
  }
  const parsed = parseReply(result.content);
  const actions = parsed.actions.map((a) => (typeof a.type === 'string' && a.type in CHANGING_ACTIONS ? markAsked(a, question, false) : a));
  // After the app ran sibling calls: what they did and did not do.
  const results = (body.toolResults ?? []).filter((r) => r.tool !== ASK_FIRST_TOOL);
  const claims = {
    done: results.filter((r) => succeeded(r.result) && !isReadingTool(r.tool)).map((r) => siblingKind(r.tool)),
    notDone: results.filter((r) => !succeeded(r.result) && !isReadingTool(r.tool)).map((r) => siblingKind(r.tool)),
  };
  const checked = checkAnswer(parsed.message || '', evidence, claims);
  const message = checked.summaryWithheld ? '' : (checked.text || (checked.withheld.numbers + checked.withheld.claims > 0 ? '' : 'I could not generate a response.'));
  return { message, actions, userMessage, withheld: checked.withheld, summaryWithheld: checked.summaryWithheld, planned: parsed.message, removed: { numbers: checked.removedNumbers.map((r) => r.sentence), claims: checked.removedClaims } };
}

/** `parameters` with `asked` added for the model (services/text/asked.ts). */
function withAskedParameter(parameters: Record<string, unknown>): Record<string, unknown> {
  return withAsked(parameters);
}

/**
 * An action as the app gets it: `asked` taken off, and `proposal: true` when the user's own
 * words did not ask for this change (services/text/asked.ts). A reading call is never a proposal.
 */
export function markAsked(action: Record<string, unknown>, question: string, reading: boolean): Record<string, unknown> {
  const args = action.type === 'sibling_call' && action.args && typeof action.args === 'object' ? { ...(action.args as Record<string, unknown>) } : null;
  const quote = args ? args.asked : action.asked;
  const out: Record<string, unknown> = { ...action };
  delete out.asked;
  if (args) { delete args.asked; out.args = args; }
  if (!reading && !askedFor(quote, question).asked) out.proposal = true;
  return out;
}
