/**
 * Client tools: tools the Copilot model may call that the Flimmer app runs on the user's Mac
 * (operations of sibling apps such as Jämmer). The server only lists them to
 * the model and hands the calls back as `sibling_call` actions; it never calls a sibling.
 *
 * Request:  clientTools: [{name, description, parameters}]           (parameters: JSON Schema)
 * Response: actions: [{type: "sibling_call", id, tool, args}]         (the loop stopped there)
 * Next:     toolResults: [{id, tool, args, result}]                   (the app ran the calls)
 */
import { z } from 'zod';
import type { ClientToolCall, LLMTool, LLMToolCall, LLMTurnMessage } from '../services/llm.js';

/** What LLM providers accept as a tool name. */
export const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
export const MAX_CLIENT_TOOLS = 64;
/** All client tools together, as JSON. */
export const MAX_CLIENT_TOOLS_BYTES = 64 * 1024;
export const MAX_TOOL_RESULTS = 32;
/** One tool result, as JSON; longer results are cut (the model gets a note that they were). */
export const MAX_TOOL_RESULT_BYTES = 32 * 1024;

const JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A property schema: an object whose `type` (when given) is a JSON type or a list of them. */
function propertyProblem(name: string, schema: unknown): string | null {
  if (!isPlainObject(schema)) return `property "${name}" must be a JSON Schema object`;
  const type = schema.type;
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    if (types.length === 0 || !types.every((t) => typeof t === 'string' && JSON_TYPES.has(t))) {
      return `property "${name}" has an invalid type`;
    }
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) return `property "${name}": enum must be an array`;
  if (schema['x-in'] !== undefined && !['path', 'query', 'body'].includes(schema['x-in'] as string)) {
    return `property "${name}": x-in must be path, query or body`;
  }
  return null;
}

/** `parameters`: a JSON Schema of type object, as the sibling apps' shared conventions publish them. */
export const toolParametersSchema = z.record(z.unknown()).superRefine((schema, ctx) => {
  if (schema.type !== 'object') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'parameters.type must be "object"' });
    return;
  }
  const properties = schema.properties ?? {};
  if (!isPlainObject(properties)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'parameters.properties must be an object' });
    return;
  }
  for (const [name, prop] of Object.entries(properties)) {
    const problem = propertyProblem(name, prop);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  }
  const required = schema.required ?? [];
  if (!Array.isArray(required) || !required.every((r) => typeof r === 'string')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'parameters.required must be a list of property names' });
    return;
  }
  for (const r of required) {
    if (!(r in properties)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `required "${r}" is not a property` });
  }
});

export const clientToolSchema = z.object({
  name: z.string().regex(TOOL_NAME, 'tool names match ^[a-zA-Z0-9_-]{1,64}$'),
  description: z.string().max(4000),
  parameters: toolParametersSchema,
}).strict();

export const clientToolsSchema = z.array(clientToolSchema).max(MAX_CLIENT_TOOLS).superRefine((tools, ctx) => {
  const names = new Set<string>();
  for (const t of tools) {
    if (names.has(t.name)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate tool name "${t.name}"` });
    names.add(t.name);
  }
  if (Buffer.byteLength(JSON.stringify(tools)) > MAX_CLIENT_TOOLS_BYTES) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `clientTools are larger than ${MAX_CLIENT_TOOLS_BYTES} bytes` });
  }
});

export const toolResultSchema = z.object({
  /** The `id` of the `sibling_call` action this answers. */
  id: z.string().min(1).max(200),
  tool: z.string().regex(TOOL_NAME),
  args: z.record(z.unknown()).default({}),
  /** Whatever the client got back (JSON), or an error description. */
  result: z.unknown(),
}).strict();

export const toolResultsSchema = z.array(toolResultSchema).min(1).max(MAX_TOOL_RESULTS);

export type ClientTool = z.infer<typeof clientToolSchema>;
export type ToolResult = z.infer<typeof toolResultSchema>;

/** Problems that need the server's own tool names (collisions) and the pairing of results. */
export function clientToolProblems(clientTools: ClientTool[], serverToolNames: Iterable<string>,
  toolResults: ToolResult[] = [], askedServerTools: Iterable<string> = []): string[] {
  const problems: string[] = [];
  const server = new Set(serverToolNames);
  for (const t of clientTools) {
    if (server.has(t.name)) problems.push(`client tool "${t.name}" has the name of a server tool`);
  }
  // A server tool the user is asked about before every call answers with the app's decision.
  const names = new Set([...clientTools.map((t) => t.name), ...askedServerTools]);
  for (const r of toolResults) {
    if (!names.has(r.tool)) problems.push(`tool result for "${r.tool}", which is not among clientTools`);
  }
  return problems;
}

export function toLLMTools(clientTools: ClientTool[]): LLMTool[] {
  return clientTools.map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export interface SiblingCallAction {
  type: 'sibling_call';
  /** Echo it in `toolResults[].id`. */
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

export function siblingActions(calls: ClientToolCall[]): SiblingCallAction[] {
  return calls.map((c) => ({ type: 'sibling_call', id: c.id, tool: c.name, args: c.args }));
}

function resultText(result: unknown): string {
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? null);
  if (Buffer.byteLength(text) <= MAX_TOOL_RESULT_BYTES) return text;
  return Buffer.from(text).subarray(0, MAX_TOOL_RESULT_BYTES).toString('utf8') + '\n[result truncated]';
}

/**
 * The messages that continue a conversation after the client ran the calls: the assistant's
 * tool calls (rebuilt from the results, since the server keeps no loop state between
 * requests) and one tool message per result.
 */
export function continuationMessages(toolResults: ToolResult[], assistantContent = ''): LLMTurnMessage[] {
  const calls: LLMToolCall[] = toolResults.map((r) => ({
    id: r.id,
    type: 'function',
    function: { name: r.tool, arguments: JSON.stringify(r.args ?? {}) },
  }));
  return [
    { role: 'assistant', content: assistantContent, tool_calls: calls },
    ...toolResults.map((r): LLMTurnMessage => ({ role: 'tool', content: resultText(r.result), tool_call_id: r.id, name: r.tool })),
  ];
}

/** Added to the system prompt when the request has client tools. */
export function clientToolsPrompt(clientTools: ClientTool[]): string {
  if (clientTools.length === 0) return '';
  const prefixes = [...new Set(clientTools.map((t) => t.name.split('_')[0]))];
  const listed = prefixes.map((p) => `\`${p}_\``).join(', ');
  const lines = [
    '',
    '',
    '## Sibling apps on the user\'s Mac',
    '',
    `Tools whose names start with ${listed} belong to sibling apps (Jämmer is the audio editor, Glimmer the image editor). The Flimmer app runs them locally on the user's Mac, never the server, so they only appear while the sibling app is running.`,
    '- Call every tool the request needs in the same turn, in the order they should run. A turn may use several sibling apps; Flimmer checks the whole turn before anything runs.',
    '- After the results arrive as tool results, reply in one or two sentences with what changed, and include no actions.',
  ];
  if (prefixes.includes('jammer')) {
    lines.push(
      '',
      '### Jämmer (`jammer_`): the selected audio clip',
      '- Call them when the user asks for what they do, e.g. `jammer_gain` and `jammer_echo` for "turn up the volume and add an echo on this clip".',
      '- Flimmer opens the selected timeline audio clip in Jämmer, runs them there, and brings the result back as a new audio track labelled "(Jämmer)" at the same place; the original is muted, never changed. The user can undo it with ⌘Z.',
      '- Where a tool asks for a document `id`, pass "selected-clip": Flimmer fills in the real id.',
      '- If no audio clip is selected, ask the user to click one on the timeline first.',
    );
  }
  if (prefixes.includes('glimmer')) {
    lines.push(
      '',
      '### Glimmer (`glimmer_`): a cover for the episode',
      '- Use them when the user asks for a cover, cover art or a podcast image for this episode ("gör ett omslag till det här avsnittet"). The episode is the selected story (its title is in the context as "Episode"), else the project. No audio clip needs to be selected.',
      '- Flimmer makes a new blank 3000 × 3000 black document in Glimmer, runs the calls on it, exports it as a podcast cover (JPEG under 500 kB) and places it on Flimmer\'s canvas next to the story\'s scenes. The user can undo it with ⌘Z and make it the project picture.',
      '- For a cover call `glimmer_add_waveform` (leave `document` out: Flimmer sends the episode\'s audio to Jämmer and fills it in; without Jämmer the cover gets its title only), then `glimmer_add_text` with the episode\'s title and a `position`. White (#FFFFFF) reads well on the black document.',
      '- `glimmer_generate_layer` (an AI background) costs money: call it only when the user asks for a generated or AI background or picture, and call it first so it lies under the waveform and the title. Flimmer asks the user to confirm the cost before it runs.',
    );
  }
  return lines.join('\n');
}

