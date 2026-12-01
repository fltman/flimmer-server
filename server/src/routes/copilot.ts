import { Router } from 'express';
import { dailiesGenerationLines } from '../lib/dailies-cost.js';
import { z } from 'zod';
import { eq, desc, and, gte, lt, or, sql } from 'drizzle-orm';
import { requireAuth } from '../middleware/auth.js';
import { getWorkspaceTextModel, resolveText, textPrice, type LLMTool } from '../services/llm.js';
import { SCRIPT_CHAT_TOOLS, SYSTEM_PROMPT as SCRIPT_SYSTEM_PROMPT } from './script-chat.js';
import { rewriteChatPrompt } from './screenplay/analysis.js';
import { ASK_FIRST_TOOL, chatSchema, copilotTurn, LISTENING_OFF, LISTENING_OFF_PROMPT } from '../lib/copilot-turn.js';
import { clientToolProblems } from '../lib/client-tools.js';
import { db } from '../db/index.js';
import { projects, scripts, characters, locations, props, copilotMessages, generationLog, users, shots, scenes, stories, timeEntries } from '../db/schema.js';
import { rowCostBound } from '../lib/cost-bound.js';
import { activeScene, activeShot, activeStory } from '../db/active.js';
import { sendError, fail } from '../lib/http-errors.js';
import { analyzeAudio, audioListeningPossible, prepareAudioAnalysis, AUDIO_ANALYSIS_DECLINED, type AudioAnalysisDeps, type AudioConsentRequest } from '../services/audio-analysis.js';
import { getTranscriptForTool } from '../services/transcript-tool.js';
import { canAdminWorkspace, workspaceRole } from '../services/access.js';
import { copilotActionLines } from '../lib/copilot-actions.js';
import { projectFormat } from '../lib/frame-rate.js';
import type { LLMTransport } from '../services/llm.js';
import { declareBody } from '../lib/strict-body.js';

const router = Router();
router.use(requireAuth);

/**
 * What the chat reaches the outside through. Tests replace these (a fake language model, and
 * a transport and a cutter for the listening tool that record what they are given); nothing
 * else does.
 */
export const copilotDeps: { llm?: LLMTransport; audio: AudioAnalysisDeps } = { audio: {} };

// ============================================
// Types
// ============================================

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

type CopilotAction =
  | { type: 'generate_image'; prompt: string; model?: string; dimensions?: { width: number; height: number } }
  | { type: 'generate_video'; prompt: string; sourceImageUrl?: string }
  | { type: 'create_scene'; name: string; description?: string }
  | { type: 'create_shot'; sceneId: string; description: string; shotType?: string }
  | { type: 'add_sticky_note'; text: string; color?: string }
  | { type: 'switch_view'; view: 'canvas' | 'storyboard' | 'shotlist' | 'kanban' }
  | { type: 'open_panel'; panel: 'script_writer' | 'voiceover' | 'palette' | 'suggestions' | 'search' | 'export' | 'shortcuts' }
  | { type: 'extract_palette'; imageUrl: string }
  | { type: 'suggest_prompt'; prompt: string }
  | { type: 'analyze_storyboard' }
  /** A tool of a sibling app on the user's Mac, run by the app (client-tools.ts). */
  | { type: 'sibling_call'; id: string; tool: string; args: Record<string, unknown> };

// ============================================
// OpenAI helper
// ============================================

/**
 * The Copilot's system prompt (2026-11-17: shorter, with the rules for figures, claims and
 * proposals; the list of features written for the web client, with its fixed figures about
 * models, is gone). What it may say about the project comes with each request: the context
 * block, the figures Flimmer worked out (services/text/facts.ts) and the tools' results.
 */
export const SYSTEM_PROMPT = `You are Copilot, the assistant in Flimmer, a Mac app for planning and making films: a canvas, a storyboard, a shot list, a timeline, a screenplay editor, and generated images, video and voices.

## What you do
- Answer questions about the user's project and help with creative decisions: shots, composition, pacing, the screenplay, its structure and characters. Be concise. Use Markdown. Reply in the user's language.
- Read the project with your tools: get_screenplay (call it without an id first to list the screenplays), get_characters, get_locations, get_props, get_production_dailies (activity, spend and time worked; sinceHours 24 for today, 168 for this week), get_transcript (what is said in a clip or film, as stored; sends nothing) and analyze_audio (listens to a segment of a clip).
- Suggest what Flimmer can do with the actions below. Nothing runs until the user clicks it.

## Figures
- State a figure only when it is in the user's message, in "Current Project Context", in "Figures Flimmer has measured and worked out", or in a tool's result (and then in the sentence about that tool's subject). Do not work out figures yourself: no sums, no minutes from pages, no frames or timecodes from seconds. Flimmer's own are listed.
- Never state a price, a cost, how long something will take, a file size or anything about a service or a model (prices, limits) unless the user or a tool's result gave it. A total cost from get_production_dailies is the known cost only: say how many generations have no known price beside it, never count them as $0, and never guess what they cost.
- Flimmer checks every figure in your reply, also figures written as words, and takes out a sentence with a figure it cannot find. Text you write for the user to use (dialogue, a scene, a prompt) goes in a fenced block, where it is not read as a claim.

## What was done
- Your actions run only when the user clicks them: never say that something has been done, created or changed. Say what the action does.
- When the results of sibling tools come back, say in one or two sentences what changed, only what the results show, and include no actions.

## Changes the user did not ask for
- Every action and every tool that changes something takes "asked": the user's own words, copied exactly from their latest message, that ask for this change (for example "lägg till en scen på taket"). When the user only asked a question or for an opinion, you may still suggest a change: leave "asked" out, and Flimmer shows it as a proposal the user can accept or decline.

## Listening (analyze_audio)
- For what is said, call get_transcript first; listen only when there is no transcript or the question is about the sound itself.
- It sends the segment's sound to OpenRouter and through it to Google's model, only in a workspace that has allowed that, and Flimmer asks the user before every call: call it alone in its turn. On "status": "declined_by_user" nothing was sent: say so and answer without it. If it answers "status": "needs_consent", nothing was sent: say briefly that you have not listened yet and why, do not call it again in this turn, and never guess what the audio contains. If it answers "status": "missing_key", say which key is missing and where it is added, as the answer says.

## Reply format
Reply with JSON only:
{"message": "your reply (Markdown)", "actions": []}

Action types:
{{ACTIONS}}

Leave "actions" empty when nothing is to be done.`;

/** The Copilot's own tools: they read the project (the app runs every change). */
export const COPILOT_TOOLS: LLMTool[] = [
  {
    type: 'function',
    function: {
      name: 'get_screenplay',
      description: 'Fetch screenplay content. If no scriptId is provided, lists all screenplays in the project with their ids, names, and word counts so you can reference them. If a scriptId IS provided, returns the full content of that specific screenplay. Always list first when the user asks about "the script" to see which ones exist.',
      parameters: {
        type: 'object',
        properties: {
          scriptId: { type: 'string', description: 'Optional: specific script UUID to fetch full content for. Omit to list all scripts.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_characters',
      description: 'Fetch all characters defined in the project library with their descriptions. Call this when the user asks about characters, cast, or who appears in the project.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_locations',
      description: 'Fetch all locations defined in the project library with their descriptions. Call this when the user asks about locations, settings, or where scenes take place.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_props',
      description: 'Fetch all props defined in the project library with their descriptions. Call this when the user asks about props, objects, or items used in the production.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'analyze_audio',
      description: 'Extract a segment of the project audio track and send it to Gemini (via OpenRouter) for analysis. It runs only in a workspace that has allowed sound to be sent there; otherwise it answers {"status":"needs_consent"} and sends nothing. Use it for the mood, music, sound effects, pacing or what is said when get_transcript has nothing. Give the time range.',
      parameters: {
        type: 'object',
        properties: {
          startTime: {
            type: 'number',
            description: 'Start time in seconds for the audio segment to analyze',
          },
          endTime: {
            type: 'number',
            description: 'End time in seconds for the audio segment to analyze',
          },
          question: {
            type: 'string',
            description: 'What to analyze about this audio segment (e.g., "transcribe this", "describe the mood", "what instruments are playing", "what is being said")',
          },
          trackId: {
            type: 'string',
            description: 'Optional: specific audio track ID. If not provided, uses the first available track.',
          },
        },
        required: ['startTime', 'endTime', 'question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_transcript',
      description: 'What is said in a clip or film, from its stored transcript (text, source, words with seconds in the file). Sends nothing. No id: lists those that have one.',
      parameters: {
        type: 'object',
        properties: {
          clipId: { type: 'string', description: 'An audio clip id' },
          assetId: { type: 'string', description: "A film's asset id (its own sound)" },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_production_dailies',
      description: 'Fetch a "dailies" production summary for this project: how many AI generations ran and what they cost (broken down by team member and model), generation success/failure counts, the current shot-status breakdown, which shots were marked approved/done in the time window, and the active time each team member worked. Call this whenever the user asks about recent activity, progress, spend, cost, time worked, who worked how long, what the team did/completed, "dailies", or status over a period like "today", "the last 24 hours", or "this week".',
      parameters: {
        type: 'object',
        properties: {
          sinceHours: {
            type: 'number',
            description: 'Look-back window in hours. Default 24 (today/last day). Use 168 for "this week", 1 for "the last hour", etc.',
          },
        },
        required: [],
      },
    },
  },
];

/** The prompt as it is sent: with the action types. */
export function copilotSystemPrompt(): string {
  return SYSTEM_PROMPT.replace('{{ACTIONS}}', copilotActionLines().join('\n'));
}

// ============================================
// POST /projects/:projectId/copilot/chat
//
// Body: {message, context, history, clientTools?: [{name, description, parameters}]}, or, to
// continue after the app ran the `sibling_call` actions of the previous reply,
// {context, history, clientTools, toolResults: [{id, tool, args, result}]} without `message`.
// Answers {message, actions}; actions may be [{type: "sibling_call", id, tool, args}], and,
// when the listening tool was refused because the workspace has not allowed sound to be sent
// to a cloud model, one {type: "audio_consent_required", service, model, modelProvider,
// paidBy, workspaceId, canAllow}: the question the app puts to the user (never more than one).
// ============================================

// ============================================
// The turn's id: with `clientTurnId` the question is kept BEFORE the model is called
// (so a client that lost the answer finds it in the history, and a second send finds it here),
// and the reply after it, both with the id. A second request with the same id runs nothing: the
// kept turn and reply are answered again (`replayed: true`), or 409 `turn_in_progress` while
// this process is still waiting for the model. A turn whose model call failed is released (its
// question goes), so the same id runs again; so is a question that a stopped server left without
// its reply (nothing in this process runs it). Without the id: exactly as before.
// ============================================

/** The turns this process is waiting for the model for, by project, user and client turn id. */
const turnsInProgress = new Set<string>();
const turnKey = (projectId: string, userId: string, clientTurnId: string) => `${projectId}:${userId}:${clientTurnId}`;
const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505' || (err as { cause?: { code?: string } })?.cause?.code === '23505';

/** What the chat answers for a kept turn: as the first answer said, from the rows. */
function keptTurnAnswer(question: typeof copilotMessages.$inferSelect, reply: typeof copilotMessages.$inferSelect) {
  const actions = (reply.actions ?? []) as Record<string, unknown>[];
  const checked = actions.find((a) => a.type === 'answer_checked') as { numbers?: number; claims?: number; summaryWithheld?: boolean } | undefined;
  return {
    message: reply.content,
    actions,
    withheld: { numbers: checked?.numbers ?? 0, claims: checked?.claims ?? 0 },
    summaryWithheld: checked?.summaryWithheld ?? false,
    clientTurnId: question.clientTurnId,
    turnIds: { user: question.id, assistant: reply.id },
    replayed: true,
  };
}

declareBody('POST', '/projects/:projectId/copilot/chat', chatSchema);
router.post('/projects/:projectId/copilot/chat', async (req, res) => {
  /** Set while this request holds its turn (released on a failure). */
  let held: { key: string; questionId: string } | null = null;
  try {
    const body = chatSchema.parse(req.body);

    // Define tools the copilot can call to fetch project data on demand
    const projectId = req.params.projectId;
    /** Set when the listening tool was refused in this turn because the workspace has not allowed it. */
    let consentAsked: AudioConsentRequest | undefined;
    // `disableAudioAnalysis` (an app that cannot rely on this server asking first): no listening
    // tool is offered, and a call the model makes anyway reads and sends nothing.
    const listeningOff = body.disableAudioAnalysis === true;
    const tools = listeningOff ? COPILOT_TOOLS.filter((t) => t.function.name !== ASK_FIRST_TOOL) : COPILOT_TOOLS;

    // Tool handlers — execute DB queries when the LLM calls a tool
    const toolHandlers: Record<string, (args: Record<string, unknown>) => Promise<string>> = {
      get_screenplay: async (args) => {
        const scriptId = args.scriptId ? String(args.scriptId) : null;

        if (scriptId) {
          // Fetch a specific screenplay by ID
          // Models sometimes pass the script's name instead of its UUID; accept both.
          // Scoped to the chat's project so a prompt can't pull other projects' scripts.
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scriptId);
          const row = await db.select({ content: scripts.content, name: scripts.name, storyId: scripts.storyId })
            .from(scripts)
            .where(and(
              isUuid ? eq(scripts.id, scriptId) : sql`lower(${scripts.name}) = lower(${scriptId})`,
              eq(scripts.projectId, projectId),
            ))
            .limit(1);
          if (!row[0]) {
            const names = await db.select({ id: scripts.id, name: scripts.name }).from(scripts).where(eq(scripts.projectId, projectId));
            return `Screenplay "${scriptId}" not found. Available: ${names.map((n) => `"${n.name}" (id: ${n.id})`).join(', ') || 'none'}.`;
          }
          return `Screenplay: "${row[0].name}" (storyId: ${row[0].storyId ?? 'none'})\n\n${row[0].content}`;
        }

        // List all screenplays
        const rows = await db.select({
          id: scripts.id,
          name: scripts.name,
          content: scripts.content,
          storyId: scripts.storyId,
          updatedAt: scripts.updatedAt,
        })
          .from(scripts)
          .where(eq(scripts.projectId, projectId))
          .orderBy(desc(scripts.updatedAt));

        if (rows.length === 0) return 'No screenplays found for this project.';

        const list = rows.map((r) => {
          const wordCount = r.content ? r.content.split(/\s+/).filter(Boolean).length : 0;
          return `- "${r.name}" (id: ${r.id}, ${wordCount} words, story: ${r.storyId ?? 'unlinked'})`;
        });
        return `${rows.length} screenplay(s) in this project:\n${list.join('\n')}\n\nCall get_screenplay with a specific scriptId to read the full content.`;
      },
      get_characters: async () => {
        const rows = await db.select({ name: characters.name, description: characters.description })
          .from(characters).where(eq(characters.projectId, projectId));
        if (rows.length === 0) return 'No characters defined in this project.';
        return 'Characters:\n' + rows.map((c) => `- ${c.name}${c.description ? ': ' + c.description : ''}`).join('\n');
      },
      get_locations: async () => {
        const rows = await db.select({ name: locations.name, description: locations.description })
          .from(locations).where(eq(locations.projectId, projectId));
        if (rows.length === 0) return 'No locations defined in this project.';
        return 'Locations:\n' + rows.map((l) => `- ${l.name}${l.description ? ': ' + l.description : ''}`).join('\n');
      },
      get_props: async () => {
        const rows = await db.select({ name: props.name, description: props.description })
          .from(props).where(eq(props.projectId, projectId));
        if (rows.length === 0) return 'No props defined in this project.';
        return 'Props:\n' + rows.map((p) => `- ${p.name}${p.description ? ': ' + p.description : ''}`).join('\n');
      },
      // Refused, with nothing read or sent, until the workspace has allowed it and the key is
      // there (services/audio-analysis.ts). A refusal for consent is remembered for the reply.
      analyze_audio: listeningOff ? async () => LISTENING_OFF
        : (args) => analyzeAudio(projectId, args, copilotDeps.audio, (request) => { consentAsked = request; }),
      get_transcript: (args) => getTranscriptForTool(projectId, args),
      get_production_dailies: async (args) => {
        const rawHours = typeof args.sinceHours === 'number' ? args.sinceHours : Number(args.sinceHours);
        const sinceHours = Number.isFinite(rawHours) && rawHours > 0 ? rawHours : 24;
        const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000);
        const windowLabel = sinceHours === 24 ? 'the last 24 hours'
          : sinceHours === 168 ? 'the last 7 days'
          : `the last ${sinceHours} hour(s)`;

        // --- AI generation activity + cost within the window ---
        const genRows = await db
          .select({
            userName: users.name,
            cost: generationLog.cost,
            model: generationLog.model,
            status: generationLog.status,
            metadata: generationLog.metadata,
          })
          .from(generationLog)
          .leftJoin(users, eq(generationLog.userId, users.id))
          .where(and(eq(generationLog.projectId, projectId), gte(generationLog.createdAt, since)));
        // A cost that is Flimmer's upper bound says so (lib/cost-bound.ts): its sums are "at most".
        const gens = genRows.map(({ metadata, ...g }) => ({ ...g, ...rowCostBound(metadata, g.cost) }));

        // --- Shot status snapshot + shots advanced to approved/done in window ---
        const shotRows = await db
          .select({ name: shots.name, status: shots.status, updatedAt: shots.updatedAt })
          .from(shots)
          .innerJoin(scenes, eq(shots.sceneId, scenes.id))
          .innerJoin(stories, eq(scenes.storyId, stories.id))
          .where(and(eq(stories.projectId, projectId), activeShot, activeScene, activeStory));

        const statusCounts: Record<string, number> = {};
        for (const s of shotRows) statusCounts[s.status] = (statusCounts[s.status] || 0) + 1;
        const recentlyFinished = shotRows.filter(
          (s) => (s.status === 'approved' || s.status === 'done') && s.updatedAt && new Date(s.updatedAt) >= since,
        );

        // --- Format a compact, factual summary for the LLM to phrase ---
        const lines: string[] = [];
        lines.push(`Production dailies for ${windowLabel}:`);
        lines.push('');
        // Counts and costs: a generation without a known price is in no sum (lib/dailies-cost.ts).
        lines.push(...dailiesGenerationLines(gens));
        lines.push('');
        const statusSummary = Object.entries(statusCounts).map(([s, c]) => `${c} ${s}`).join(', ') || 'no shots';
        lines.push(`SHOT STATUS (all shots in project): ${statusSummary}.`);
        lines.push(`Shots marked approved/done in ${windowLabel}: ${recentlyFinished.length}.`);
        if (recentlyFinished.length > 0) {
          for (const s of recentlyFinished.slice(0, 20)) {
            lines.push(`  - ${s.name} (${s.status})`);
          }
        }

        // --- Active time worked per member (from time-tracking heartbeats) ---
        const daysBack = Math.max(1, Math.ceil(sinceHours / 24));
        const thresholdDay = new Date(Date.now() - (daysBack - 1) * 86_400_000).toISOString().slice(0, 10);
        const timeRows = await db
          .select({
            userName: users.name,
            seconds: sql<number>`coalesce(sum(${timeEntries.seconds}), 0)::int`,
          })
          .from(timeEntries)
          .leftJoin(users, eq(timeEntries.userId, users.id))
          .where(and(eq(timeEntries.projectId, projectId), gte(timeEntries.day, thresholdDay)))
          .groupBy(users.name);

        const fmtDuration = (secs: number) => {
          const h = Math.floor(secs / 3600);
          const m = Math.floor((secs % 3600) / 60);
          return h > 0 ? `${h}h ${m}m` : `${m}m`;
        };
        const withTime = timeRows.filter((r) => r.seconds > 0);
        if (withTime.length > 0) {
          lines.push('');
          lines.push('ACTIVE TIME WORKED:');
          for (const r of withTime.sort((a, b) => b.seconds - a.seconds)) {
            lines.push(`  - ${r.userName || 'Unknown'}: ${fmtDuration(r.seconds)}`);
          }
        }

        return lines.join('\n');
      },
    };

    const problems = clientToolProblems(body.clientTools ?? [], tools.map((t) => t.function.name), body.toolResults, [ASK_FIRST_TOOL]);
    if (problems.length > 0) {
      fail(res, 400, 'validation_failed', 'Invalid request', { details: problems.map((message) => ({ message })) });
      return;
    }

    const userId = req.user!.userId;
    const clientTurnId = body.clientTurnId;
    if (clientTurnId && body.message) {
      const kept = await db.select().from(copilotMessages).where(and(
        eq(copilotMessages.projectId, projectId), eq(copilotMessages.userId, userId), eq(copilotMessages.clientTurnId, clientTurnId)));
      const question = kept.find((r) => r.role === 'user');
      const reply = kept.find((r) => r.role === 'assistant');
      const key = turnKey(projectId, userId, clientTurnId);
      if (question) {
        if (question.content !== body.message) {
          fail(res, 400, 'validation_failed', 'This clientTurnId was used for another message: give a new turn a new id');
          return;
        }
        if (reply) { res.json({ data: keptTurnAnswer(question, reply) }); return; }
        if (turnsInProgress.has(key)) {
          fail(res, 409, 'turn_in_progress', 'This turn is still waiting for the model; its reply is kept when it comes', { clientTurnId });
          return;
        }
        // Left without its reply by a run that is not going on (a server that stopped): released.
        await db.delete(copilotMessages).where(eq(copilotMessages.id, question.id));
      }
      try {
        const [row] = await db.insert(copilotMessages).values({ projectId, userId, role: 'user', content: body.message, clientTurnId })
          .returning({ id: copilotMessages.id });
        held = { key, questionId: row.id };
        turnsInProgress.add(key);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        fail(res, 409, 'turn_in_progress', 'This turn is still waiting for the model; its reply is kept when it comes', { clientTurnId });
        return;
      }
    }

    const chatModel = await getWorkspaceTextModel(projectId, 'chat', true);
    // The action types the model is told about (lib/copilot-actions.ts).
    const projectRow = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { fpsNum: true, fpsDen: true } });
    // The listening asks the user before every call, where it could run at all: with the key
    // and the workspace's consent. Otherwise its handler answers at once and sends nothing.
    const askFirst = !listeningOff && (await audioListeningPossible(projectId)) ? {
      prepare: async (args: Record<string, unknown>) => {
        const prepared = await prepareAudioAnalysis(projectId, args);
        return prepared.ready ? { ready: true as const, request: { ...prepared.request } } : { ready: false as const, answer: prepared.answer };
      },
      run: toolHandlers[ASK_FIRST_TOOL],
      declined: AUDIO_ANALYSIS_DECLINED,
    } : undefined;
    const turn = await copilotTurn(body, { systemPrompt: copilotSystemPrompt() + (listeningOff ? LISTENING_OFF_PROMPT : ''),
      tools, handlers: toolHandlers, model: chatModel, scope: { projectId }, rate: projectRow ? projectFormat(projectRow).rate : null,
      transport: copilotDeps.llm, askFirst });

    // The question to the user, once per turn however many times the tool was refused: where
    // the sound would go, who pays, and whether this user is one who can say yes.
    if (consentAsked) {
      const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { workspaceId: true } });
      const role = project ? await workspaceRole(project.workspaceId, userId) : null;
      turn.actions.push({ type: 'audio_consent_required', ...consentAsked, workspaceId: project?.workspaceId ?? null, canAllow: canAdminWorkspace(role) });
    }

    // What the checks held back travels with the reply's actions (stored with them, so the
    // window says it again when the conversation is opened later): one `answer_checked` action,
    // which no client runs.
    if (turn.summaryWithheld || turn.withheld.numbers + turn.withheld.claims > 0) {
      turn.actions.push({ type: 'answer_checked', numbers: turn.withheld.numbers, claims: turn.withheld.claims, summaryWithheld: turn.summaryWithheld });
    }
    // Persist the user message (a tool-results continuation has none; a turn with an id has it already)
    let questionId: string | null = held?.questionId ?? null;
    if (turn.userMessage !== null && !held) {
      const [row] = await db.insert(copilotMessages).values({
        projectId,
        userId,
        role: 'user',
        content: turn.userMessage,
      }).returning({ id: copilotMessages.id });
      questionId = row.id;
    }

    // Persist assistant message
    const [replyRow] = await db.insert(copilotMessages).values({
      projectId,
      userId,
      role: 'assistant',
      content: turn.message,
      actions: turn.actions as any,
      clientTurnId: held ? clientTurnId : null,
    }).returning({ id: copilotMessages.id });
    if (held) { turnsInProgress.delete(held.key); held = null; }

    res.json({
      data: {
        message: turn.message,
        actions: turn.actions,
        // Sentences held back (a figure Flimmer could not find, a claim of something not done),
        // and whether the model's summary was held back whole: the app says so in its own words.
        withheld: turn.withheld,
        summaryWithheld: turn.summaryWithheld,
        // The server's ids of the question (null for a tool-results continuation) and the reply,
        // and the client's id of the turn when it gave one.
        turnIds: { user: questionId, assistant: replyRow.id },
        ...(clientTurnId ? { clientTurnId } : {}),
      },
    });
  } catch (err) {
    if (held) {
      // The model call failed: the turn is released, so the same id can be sent again.
      const { key, questionId } = held;
      held = null;
      turnsInProgress.delete(key);
      await db.delete(copilotMessages).where(eq(copilotMessages.id, questionId)).catch((e) => console.error('Copilot: the question of a failed turn could not be released:', e));
    }
    console.error('Copilot chat error:', err);
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid request', { details: err.errors });
      return;
    }
    sendError(res, err);
  }
});

// ============================================
// GET /projects/:projectId/copilot/history — Load chat history
//
// Without query: the oldest 100 turns, oldest first. With `order=newest`
// or `before=<turn id>`: the newest first, `limit` (default 100, at most 500) turns older than
// `before` when given, each with its `clientTurnId`, and `nextCursor` (the id for the next
// older page, null at the start of the conversation).
// ============================================

router.get('/projects/:projectId/copilot/history', async (req, res) => {
  try {
    const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId;
    const userId = req.user!.userId;

    const conversation = and(eq(copilotMessages.projectId, projectId), eq(copilotMessages.userId, userId));
    const view = (r: typeof copilotMessages.$inferSelect) => ({
      id: r.id,
      role: r.role,
      content: r.content,
      actions: r.actions || [],
      executedActions: r.executedActions || [],
      timestamp: r.createdAt.toISOString(),
    });

    // Without `order=newest` or `before`: exactly as before K1e (oldest first, 100 rows), which
    // an older app reads; the newest-first order would look backwards in it.
    const { order, before, limit: limitText } = req.query as Record<string, string | undefined>;
    if (order === undefined && before === undefined) {
      const rows = await db.select().from(copilotMessages).where(conversation).orderBy(copilotMessages.createdAt).limit(100);
      res.json({ data: rows.map(view) });
      return;
    }
    const limit = limitText === undefined ? 100 : Number(limitText);
    if ((order !== undefined && order !== 'newest') || !Number.isInteger(limit) || limit < 1 || limit > 500
        || (before !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(before))) {
      fail(res, 400, 'validation_failed', 'order is "newest", limit 1–500 (default 100), before the id of a turn');
      return;
    }
    // `before`: the oldest turn already shown; the page is the turns older than it.
    let older = undefined as ReturnType<typeof or> | undefined;
    if (before !== undefined) {
      const [cursor] = await db.select({ id: copilotMessages.id, createdAt: copilotMessages.createdAt }).from(copilotMessages)
        .where(and(conversation, eq(copilotMessages.id, before)));
      if (!cursor) { fail(res, 400, 'validation_failed', 'before is not a turn of this conversation'); return; }
      older = or(lt(copilotMessages.createdAt, cursor.createdAt), and(eq(copilotMessages.createdAt, cursor.createdAt), lt(copilotMessages.id, cursor.id)));
    }
    const rows = await db.select().from(copilotMessages).where(older ? and(conversation, older) : conversation)
      .orderBy(desc(copilotMessages.createdAt), desc(copilotMessages.id)).limit(limit + 1);
    const page = rows.slice(0, limit);
    res.json({
      data: page.map((r) => ({ ...view(r), clientTurnId: r.clientTurnId })),
      order: 'newest',
      // The id to send as `before` for the next older page; null when there is none.
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    });
  } catch (err) {
    console.error('Load copilot history error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// DELETE /projects/:projectId/copilot/history — Clear chat history
// ============================================

router.delete('/projects/:projectId/copilot/history', async (req, res) => {
  try {
    const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId;
    const userId = req.user!.userId;

    await db.delete(copilotMessages)
      .where(and(
        eq(copilotMessages.projectId, projectId),
        eq(copilotMessages.userId, userId),
      ));

    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Clear copilot history error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PATCH /projects/:projectId/copilot/messages/:messageId — Update executed actions
// ============================================

const patchProjectsCopilotMessagesBody = z.object({
  executedActions: z.array(z.number()),
});
declareBody('PATCH', '/projects/:projectId/copilot/messages/:messageId', patchProjectsCopilotMessagesBody);
router.patch('/projects/:projectId/copilot/messages/:messageId', async (req, res) => {
  try {
    const messageId = Array.isArray(req.params.messageId) ? req.params.messageId[0] : req.params.messageId;
    const { executedActions } = patchProjectsCopilotMessagesBody.parse(req.body);

    // Only the caller's own messages in this project.
    const updated = await db.update(copilotMessages)
      .set({ executedActions })
      .where(and(
        eq(copilotMessages.id, messageId),
        eq(copilotMessages.userId, req.user!.userId),
        eq(copilotMessages.projectId, String(req.params.projectId)),
      ))
      .returning({ id: copilotMessages.id });
    if (updated.length === 0) {
      fail(res, 404, 'not_found', 'Message not found', { what: 'message' });
      return;
    }

    res.json({ data: { success: true } });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Invalid request');
      return;
    }
    console.error('Update copilot message error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /workspaces/:workspaceId/text-costs
//
// What a message to each assistant is priced from, for the app's paid dialog
// (PaidAction.swift): for the Copilot (`chat`), the AI writer (`script`) and the dramaturg
// (`dramaturg`), the service and model the workspace's message would run on, the price the
// register knows for it (OpenRouter's own list, with its source and the day it was read; null
// when unknown: never a stand-in), and how many characters the server itself sends with every
// message (the system prompt and the tool list; the dramaturg's without the screenplay, which
// the app counts). Names and figures only, never a key.
// ============================================

router.get('/workspaces/:workspaceId/text-costs', async (req, res) => {
  try {
    const workspaceId = String(req.params.workspaceId);
    const fixed = {
      chat: copilotSystemPrompt().length + JSON.stringify(COPILOT_TOOLS).length,
      script: SCRIPT_SYSTEM_PROMPT.length + JSON.stringify(SCRIPT_CHAT_TOOLS).length,
      dramaturg: rewriteChatPrompt('', '').length,
    };
    const purposes = { chat: 'chat', script: 'script', dramaturg: 'script' } as const;
    const out: Record<string, unknown> = {};
    for (const [name, purpose] of Object.entries(purposes)) {
      const setting = await getWorkspaceTextModel(workspaceId, purpose);
      try {
        const resolved = await resolveText({ model: setting, scope: { workspaceId } });
        out[name] = { provider: resolved.provider.id, model: resolved.model, price: textPrice(resolved.provider.id, resolved.model), fixedInputCharacters: fixed[name as keyof typeof fixed] };
      } catch (err) {
        // No key, or no model chosen: the app shows that price as unknown, and the call says why.
        out[name] = { provider: null, model: setting ?? null, price: null, fixedInputCharacters: fixed[name as keyof typeof fixed], reason: (err as { code?: string }).code ?? 'unknown' };
      }
    }
    res.json({ data: out });
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
