/**
 * THE SIZE OF WHAT EACH ASSISTANT SENDS WITH EVERY MESSAGE: its tool list and its system
 * prompt, in characters and in estimated tokens (characters / 4). They are paid for with every
 * message and every round of a tool loop, and a small or local model loses its way in a long
 * list. The test fails when one grows past its limit, so that nobody adds a tool or a
 * paragraph without seeing what it costs; raising a limit is a decision, written here with the
 * day and why.
 *
 * Measured from the lists as they are sent (`[{type: "function", function: {name, description,
 * parameters}}]`, JSON). The baseline is the count of 2026-11-16: Copilot 6 tools / 3 441 characters, the script
 * chat 19 tools / 8 115 characters, the Copilot's prompt 6 886 characters. On 2026-11-17 the
 * script chat's changing tools took `asked` (services/text/asked.ts) and both prompts were
 * rewritten shorter; the limits are the sizes measured then with about 10 % margin (the
 * Copilot's tool count has none: a seventh tool is a decision).
 *
 * The sibling apps' tools are not counted here: they come from the siblings at run time, with
 * their own limits (lib/client-tools.ts: 64 tools, 64 kB) and the app's core/advanced tiers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/none', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64),
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', ELEVENLABS_API_KEY: '', AUTO_ANALYZE_UPLOADS: '',
});
const { COPILOT_TOOLS, copilotSystemPrompt } = await import('../src/routes/copilot.js');
const { SCRIPT_CHAT_TOOLS, SYSTEM_PROMPT: SCRIPT_PROMPT } = await import('../src/routes/script-chat.js');

const size = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value)).length;
const tokens = (characters: number) => Math.ceil(characters / 4);

/** The limits: characters (tokens follow), and the number of tools. Raise only with a reason and a day. */
// Measured 2026-11-17: Copilot 6 tools / 3 441 characters, prompt 3 879 (with the action
// lines; 6 886 before); script chat 16 tools / 9 195 characters (8 115 with 19 tools before the
// three delete tools went and `asked` came), prompt 3 559.
const LIMITS = {
  // 2026-11-17: a seventh tool, get_transcript: the stored words of a clip or film,
  // so that "what is said" needs no sound sent to a model (analyze_audio's text was cut to make
  // room, so the characters stay within the old limit).
  copilotTools: { tools: 7, characters: 3_800 },
  copilotPrompt: { characters: 4_300 },
  scriptChatTools: { tools: 16, characters: 10_100 },
  scriptChatPrompt: { characters: 3_900 },
};

const MEASURED = {
  copilotTools: { tools: COPILOT_TOOLS.length, characters: size(COPILOT_TOOLS) },
  copilotPrompt: { characters: size(copilotSystemPrompt()) },
  scriptChatTools: { tools: SCRIPT_CHAT_TOOLS.length, characters: size(SCRIPT_CHAT_TOOLS) },
  scriptChatPrompt: { characters: size(SCRIPT_PROMPT) },
};

test('what each assistant sends with every message stays within its limit', () => {
  const lines = Object.entries(MEASURED).map(([name, m]) => `${name}: ${'tools' in m ? `${m.tools} tools, ` : ''}${m.characters} characters ≈ ${tokens(m.characters)} tokens`);
  console.log(lines.join('\n'));
  for (const [name, limit] of Object.entries(LIMITS) as [keyof typeof LIMITS, { tools?: number; characters: number }][]) {
    const m = MEASURED[name] as { tools?: number; characters: number };
    assert.ok(m.characters <= limit.characters,
      `${name} is ${m.characters} characters (≈ ${tokens(m.characters)} tokens), over its limit of ${limit.characters}. Every message pays for it: make it shorter, or raise the limit in test/tool-budget.test.ts with the day and why.`);
    if (limit.tools !== undefined) {
      assert.ok(m.tools! <= limit.tools, `${name} has ${m.tools} tools, over its limit of ${limit.tools}: record the decision in test/tool-budget.test.ts.`);
    }
  }
});

test('the Copilot\'s prompt carries no fixed figures about models or services', () => {
  const prompt = copilotSystemPrompt() + SCRIPT_PROMPT;
  for (const old of ['up to 4 images', 'Kling, MiniMax', 'Luma', 'DALL-E', 'Replicate', 'Ctrl+', 'Kanban', 'one minute of screen time', 'Page = minute', 'between 2 and 15 seconds']) {
    assert.ok(!prompt.includes(old), `"${old}" is not in a prompt`);
  }
});
