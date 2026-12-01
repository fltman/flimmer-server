import { Router } from 'express';
import { z } from 'zod';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { activeScene, activeStory } from '../../db/active.js';
import { projects, scenes, scripts, stories } from '../../db/schema.js';
import { appFactsSchema, factsBlock, workFacts } from '../../services/text/facts.js';
import { checkAnswer } from '../../services/text/answer.js';
import { projectFormat } from '../../lib/frame-rate.js';
import { callLLM, getWorkspaceTextModel } from '../../services/llm.js';
import { asyncHandler, param } from '../../middleware/asyncHandler.js';
import { HttpError, fail } from '../../lib/http-errors.js';
import { declareBody } from '../../lib/strict-body.js';
import { fetchRuns, toolRunIdSchema, withRunId, withToolRun } from '../../lib/tool-runs.js';

const router = Router();

const analyzeSchema = z.object({
  content: z.string().min(1).max(100000),
});

/** Strip markdown code blocks from LLM JSON output */
function cleanJsonResponse(raw: string): unknown {
  let cleaned = raw.trim();
  const jsonMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (jsonMatch) cleaned = jsonMatch[1].trim();
  return JSON.parse(cleaned);
}

// AI Structure Analysis
declareBody('POST', '/projects/:projectId/screenplay/analyze', withRunId(analyzeSchema));
router.post('/projects/:projectId/screenplay/analyze', asyncHandler(withToolRun('analyze', async (req, res) => {
  const { content } = analyzeSchema.parse(req.body);

  const systemPrompt = `You are an expert dramaturg and screenplay analyst. Analyze the given screenplay and provide structural feedback.

Return valid JSON with this exact structure:
{
  "structure": {
    "acts": [
      { "label": "Act 1 - Setup", "startScene": 1, "endScene": 3, "description": "string" }
    ],
    "incitingIncident": "string or null",
    "midpoint": "string or null",
    "climax": "string or null",
    "resolution": "string or null"
  },
  "characters": [
    {
      "name": "string",
      "lineCount": number,
      "wordCount": number,
      "sceneAppearances": [1, 2, 5],
      "dialoguePercentage": number (0-100)
    }
  ],
  "pacing": [
    {
      "sceneIndex": 0,
      "sceneName": "string",
      "lineCount": number,
      "dialogueRatio": number (0-1),
      "actionRatio": number (0-1)
    }
  ]
}

Analyze the screenplay for dramatic structure, character balance, and pacing.
Be insightful and specific in your analysis.`;

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(
    [{ role: 'system', content: systemPrompt }, { role: 'user', content }],
    { temperature: 0.3, jsonMode: true, model, scope: { projectId: param(req.params.projectId) } },
  );

  let analysis: unknown;
  try {
    analysis = cleanJsonResponse(result);
  } catch (parseErr) {
    console.error('Screenplay analyze parse error:', parseErr, 'Raw result:', result.slice(0, 500));
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI analysis');
    return;
  }

  res.json({ data: analysis });
})));

// Story Clock Analysis
const analyzeClockSchema = analyzeSchema.extend({
  /** The story whose scenes the clock is written to. */
  storyId: z.string().uuid().optional(),
  /** The analysed script; its story is used when storyId is absent. */
  scriptId: z.string().uuid().optional(),
});

/**
 * The story to write Story Clock results to: `storyId`, else the script's story, else the
 * project's only story. Null when it's ambiguous (several stories, none named), in which case
 * the analysis is returned but not saved. Throws 404 for ids outside the project.
 */
async function clockTargetStory(projectId: string, storyId?: string, scriptId?: string): Promise<string | null> {
  if (storyId) {
    const story = await db.query.stories.findFirst({ where: and(eq(stories.id, storyId), eq(stories.projectId, projectId), activeStory), columns: { id: true } });
    if (!story) throw new HttpError(404, 'Story not found', 'not_found', { what: 'story' });
    return story.id;
  }
  if (scriptId) {
    const script = await db.query.scripts.findFirst({ where: and(eq(scripts.id, scriptId), eq(scripts.projectId, projectId)), columns: { storyId: true } });
    if (!script) throw new HttpError(404, 'Script not found', 'not_found', { what: 'script' });
    // A script whose story is in the trash has no story to analyse until it is restored.
    if (script.storyId && await db.query.stories.findFirst({ where: and(eq(stories.id, script.storyId), activeStory), columns: { id: true } })) return script.storyId;
  }
  const projectStories = await db.select({ id: stories.id }).from(stories).where(and(eq(stories.projectId, projectId), activeStory)).limit(2);
  return projectStories.length === 1 ? projectStories[0].id : null;
}

declareBody('POST', '/projects/:projectId/screenplay/analyze-clock', withRunId(analyzeClockSchema));
router.post('/projects/:projectId/screenplay/analyze-clock', asyncHandler(withToolRun('analyze-clock', async (req, res) => {
  const { content, storyId: requestedStoryId, scriptId } = analyzeClockSchema.parse(req.body);
  // Resolve the target before the (paid) LLM call so a bad id costs nothing.
  const storyId = await clockTargetStory(param(req.params.projectId), requestedStoryId, scriptId);

  const messages = [
    {
      role: 'system' as const,
      content: `You are an expert screenplay analyst using the Story Clock method (Seth Worley). You map screenplays onto a circular clock with 8 beats and 4 acts. You always respond with valid JSON.`,
    },
    {
      role: 'user' as const,
      content: `The 8 clock positions:
0 (12:00) Opening Image/Thesis — Act 1
1 (1:30) Inciting Incident — Act 1
2 (3:00) Lock-In (point of no return) — Act 1→2
3 (4:30) First Culmination — Act 2
4 (6:00) Midpoint (story flips) — Act 2→3
5 (7:30) Main Culmination — Act 3
6 (9:00) Low Point (darkest hour) — Act 3→4
7 (10:30) Climax — Act 4

Symmetry: 0↔4, 1↔5, 2↔6, 3↔7 mirror each other.`,
    },
    {
      role: 'assistant' as const,
      content: `I understand the Story Clock structure. Send the screenplay and the JSON format, and I'll map it.`,
    },
    {
      role: 'user' as const,
      content: `JSON format:
{"beats":[{"position":0,"label":"Opening Image","description":"string","sceneIndex":0,"sceneName":"string","act":1}],"balance":{"act1":25,"act2":25,"act3":25,"act4":25},"symmetryPairs":[{"posA":0,"posB":4,"relationship":"string"}],"suggestions":["string"]}

Rules: All 8 positions must be present (sceneIndex null if missing). Include 4 symmetry pairs. 2-5 suggestions. Balance = percentage per act.`,
    },
    {
      role: 'assistant' as const,
      content: `Ready. Send the screenplay text.`,
    },
    {
      role: 'user' as const,
      content,
    },
  ];

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(messages, { temperature: 0.3, jsonMode: true, model, scope: { projectId: param(req.params.projectId) } });

  let analysis: any;
  try {
    analysis = cleanJsonResponse(result);
  } catch (parseErr) {
    console.error('Story Clock parse error:', parseErr, 'Raw:', result.slice(0, 500));
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse Story Clock analysis');
    return;
  }

  if (storyId) {
    await db.update(stories).set({ storyClockData: analysis, updatedAt: new Date() }).where(eq(stories.id, storyId));

    // sceneIndex refers to the screenplay's scene order, i.e. the story's scenes by sortOrder.
    const storyScenes = await db.select({ id: scenes.id }).from(scenes)
      .where(and(eq(scenes.storyId, storyId), activeScene)).orderBy(asc(scenes.sortOrder), asc(scenes.createdAt));
    const beats = Array.isArray(analysis?.beats) ? analysis.beats : [];
    for (const beat of beats) {
      const scene = Number.isInteger(beat?.sceneIndex) && beat.sceneIndex >= 0 ? storyScenes[beat.sceneIndex] : undefined;
      if (!scene) continue;
      const act = Number.isInteger(beat.act) && beat.act >= 1 && beat.act <= 4 ? beat.act : null;
      const position = Number.isInteger(beat.position) && beat.position >= 0 && beat.position <= 7 ? beat.position : null;
      await db.update(scenes).set({ actNumber: act, clockPosition: position, updatedAt: new Date() }).where(eq(scenes.id, scene.id));
    }
  }

  res.json({ data: analysis, storyId });
})));

// Story Clock Manual Assignments
const clockAssignmentSchema = z.object({
  storyId: z.string().uuid(),
  assignments: z.array(z.object({
    sceneId: z.string().uuid(),
    actNumber: z.number().int().min(1).max(4).nullable(),
    clockPosition: z.number().int().min(0).max(7).nullable(),
  })),
  storyClockData: z.any().optional(),
});

declareBody('PATCH', '/projects/:projectId/screenplay/clock-assignments', clockAssignmentSchema);
router.patch('/projects/:projectId/screenplay/clock-assignments', asyncHandler(async (req, res) => {
  const { storyId, assignments, storyClockData } = clockAssignmentSchema.parse(req.body);

  for (const a of assignments) {
    await db.update(scenes).set({
      actNumber: a.actNumber,
      clockPosition: a.clockPosition,
      updatedAt: new Date(),
    }).where(eq(scenes.id, a.sceneId));
  }

  if (storyClockData) {
    await db.update(stories).set({
      storyClockData,
      updatedAt: new Date(),
    }).where(eq(stories.id, storyId));
  }

  res.json({ data: { updated: assignments.length } });
}));

// Space Lens — Visual Narrative Analysis
declareBody('POST', '/projects/:projectId/screenplay/analyze-space-lens', withRunId(analyzeSchema));
router.post('/projects/:projectId/screenplay/analyze-space-lens', asyncHandler(withToolRun('analyze-space-lens', async (req, res) => {
  console.log('[Space Lens] Request received, content length:', req.body?.content?.length || 0);
  const { content } = analyzeSchema.parse(req.body);
  console.log('[Space Lens] Parsed OK, calling LLM...');

  const messages = [
    {
      role: 'system' as const,
      content: `You are an expert visual storytelling analyst and cinematography consultant. You use the "Space Lens" method to analyze how physical space creates narrative meaning beyond dialogue. You always respond with valid JSON.`,
    },
    {
      role: 'user' as const,
      content: `Analyze this screenplay for spatial storytelling. For each scene examine:
- Proximity (claustrophobic/intimate/neutral/distant/isolated)
- Verticality (who has high ground, height differences)
- Barriers (objects between characters and their symbolism)
- Thresholds (doorways crossed = commitment)
- Light geography (light/shadow/contrast/neutral)
- Movement axis (toward/away/static/parallel/circling)
- Spatial energy (1-10)
- Subtext (how space contradicts or amplifies dialogue)`,
    },
    {
      role: 'assistant' as const,
      content: `I'll analyze each scene using the Space Lens method. I need the screenplay text and the exact JSON format you want.`,
    },
    {
      role: 'user' as const,
      content: `Here is the JSON format:
{"scenes":[{"sceneIndex":0,"sceneName":"string","proximity":"intimate","verticality":{"hasLevels":true,"highGround":"NAME","description":"string"},"barriers":[{"object":"string","symbolism":"string"}],"thresholds":[{"description":"string","crossed":true,"crossedBy":"NAME"}],"lightGeography":"contrast","movement":"away","spatialEnergy":6,"subtextNote":"string"}],"visualCallbacks":[{"motif":"string","scenes":[{"sceneIndex":0,"sceneName":"string","variation":"string"}]}],"actSpatialProfile":[{"act":1,"profile":"string","dominantProximity":"claustrophobic"}],"diagnostics":[{"severity":"warning","message":"string","affectedScenes":[0]}]}

severity is "warning", "suggestion", or "praise". Include all 4 acts in actSpatialProfile. Be specific — use real scene headings and character names.`,
    },
    {
      role: 'assistant' as const,
      content: `Understood. Send the screenplay and I'll return the Space Lens analysis as JSON in that exact format.`,
    },
    {
      role: 'user' as const,
      content,
    },
  ];

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(messages, { temperature: 0.3, jsonMode: true, model, maxTokens: 8192, timeout: 300_000, scope: { projectId: param(req.params.projectId) } });
  console.log('[Space Lens] LLM response length:', result.length);

  let analysis: unknown;
  try {
    analysis = cleanJsonResponse(result);
  } catch (parseErr) {
    console.error('Space Lens parse error:', parseErr, 'Raw:', result.slice(0, 1000));
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse Space Lens analysis');
    return;
  }

  res.json({ data: analysis });
})));

// Character Arc Analysis
declareBody('POST', '/projects/:projectId/screenplay/analyze-arcs', withRunId(analyzeSchema));
router.post('/projects/:projectId/screenplay/analyze-arcs', asyncHandler(withToolRun('analyze-arcs', async (req, res) => {
  const { content } = analyzeSchema.parse(req.body);

  const systemPrompt = `You are an expert screenplay analyst specializing in character development.
Analyze the given screenplay and track each main character's emotional arc through each scene.

Return valid JSON with this exact structure:
{
  "arcs": [
    {
      "name": "Character Name",
      "points": [
        {
          "scene": "Scene heading text",
          "emotion": "Primary emotion (e.g. determined, anxious, heartbroken, triumphant)",
          "intensity": 7
        }
      ]
    }
  ]
}

Rules:
- Track only characters who appear in 2+ scenes
- intensity is 1-10 (1=lowest emotional energy, 10=highest)
- Each point represents the character's emotional state in that scene
- Be specific with emotions, not generic`;

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(
    [{ role: 'system', content: systemPrompt }, { role: 'user', content }],
    { temperature: 0.3, jsonMode: true, model, scope: { projectId: param(req.params.projectId) } },
  );

  let parsed: unknown;
  try {
    parsed = cleanJsonResponse(result);
  } catch {
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response');
    return;
  }

  res.json({ data: parsed });
})));

// Character Relationship Analysis
declareBody('POST', '/projects/:projectId/screenplay/analyze-relationships', withRunId(analyzeSchema));
router.post('/projects/:projectId/screenplay/analyze-relationships', asyncHandler(withToolRun('analyze-relationships', async (req, res) => {
  const { content } = analyzeSchema.parse(req.body);

  const systemPrompt = `Analyze the given screenplay and identify all character relationships.

Return valid JSON:
{
  "characters": ["Name1", "Name2", ...],
  "relationships": [
    {
      "from": "Character A",
      "to": "Character B",
      "type": "romantic|antagonistic|ally|mentor|family|rival|friend|colleague",
      "description": "Brief description of their relationship"
    }
  ]
}

Only include characters with meaningful interactions. Type must be one of the listed values.`;

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(
    [{ role: 'system', content: systemPrompt }, { role: 'user', content }],
    // The app waits 200 s for the relationship graph: longer than the model may take.
    { temperature: 0.3, jsonMode: true, model, scope: { projectId: param(req.params.projectId) }, timeout: 180_000 },
  );

  let parsed: unknown;
  try {
    parsed = cleanJsonResponse(result);
  } catch {
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response');
    return;
  }

  res.json({ data: parsed });
})));

// Dialogue Voice Analysis
declareBody('POST', '/projects/:projectId/screenplay/analyze-dialogue-voice', withRunId(analyzeSchema));
router.post('/projects/:projectId/screenplay/analyze-dialogue-voice', asyncHandler(withToolRun('analyze-dialogue-voice', async (req, res) => {
  const { content } = analyzeSchema.parse(req.body);

  const systemPrompt = `Analyze the dialogue in this screenplay. For each character, assess their voice distinctiveness.

Return valid JSON:
{
  "characters": [
    {
      "name": "Character Name",
      "avgWordCount": 8,
      "vocabulary": 45,
      "tone": "gruff, terse, sardonic",
      "distinctiveness": 7,
      "sample": "A representative line of dialogue"
    }
  ],
  "similarities": [
    {
      "charA": "Character A",
      "charB": "Character B",
      "similarity": 75,
      "reason": "Both use similar short, clipped sentences"
    }
  ],
  "overallScore": 6,
  "suggestions": ["Give Character B longer, more poetic sentences to contrast with A"]
}

distinctiveness: 1-10, similarity: 0-100. Only include similarities > 50%.`;

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(
    [{ role: 'system', content: systemPrompt }, { role: 'user', content }],
    { temperature: 0.3, jsonMode: true, model, scope: { projectId: param(req.params.projectId) } },
  );

  let parsed: unknown;
  try {
    parsed = cleanJsonResponse(result);
  } catch {
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response');
    return;
  }

  res.json({ data: parsed });
})));

// What If Analysis
const whatIfSchema = z.object({
  content: z.string().min(1).max(100000),
  scenario: z.string().min(1).max(2000),
});

declareBody('POST', '/projects/:projectId/screenplay/what-if', withRunId(whatIfSchema));
router.post('/projects/:projectId/screenplay/what-if', asyncHandler(withToolRun('what-if', async (req, res) => {
  const { content, scenario } = whatIfSchema.parse(req.body);

  const systemPrompt = `You are a screenplay analyst. Given a screenplay and a hypothetical change, analyze the cascade effects.

Return valid JSON:
{
  "summary": "Brief overall assessment of how this change would affect the story",
  "impacts": [
    {
      "area": "Area affected (e.g. 'Plot Structure', 'Jack's Arc', 'Theme of Redemption', 'Scene 3')",
      "description": "How this area would be affected",
      "severity": "high|medium|low"
    }
  ]
}

Be specific and thorough. Consider effects on: plot, character arcs, themes, pacing, relationships, and specific scenes.`;

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `SCREENPLAY:\n${content}\n\nWHAT IF: ${scenario}` },
    ],
    { temperature: 0.5, jsonMode: true, model, scope: { projectId: param(req.params.projectId) } },
  );

  let parsed: unknown;
  try {
    parsed = cleanJsonResponse(result);
  } catch {
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response');
    return;
  }

  res.json({ data: parsed });
})));

// Genre Comparison Analysis
const postProjectsScreenplayCompareGenreBody = z.object({
  content: z.string().min(1).max(100000),
  genre: z.string().optional(),
});
declareBody('POST', '/projects/:projectId/screenplay/compare-genre', withRunId(postProjectsScreenplayCompareGenreBody));
router.post('/projects/:projectId/screenplay/compare-genre', asyncHandler(withToolRun('compare-genre', async (req, res) => {
  const { content, genre } = postProjectsScreenplayCompareGenreBody.parse(req.body);

  const genreHint = genre ? `The screenplay is in the "${genre}" genre.` : 'Auto-detect the genre.';

  const systemPrompt = `Compare this screenplay's structure with successful films. ${genreHint}

Return valid JSON:
{
  "films": [
    { "title": "Film Title (Year)", "similarity": 75, "notes": "Similar in how it..." }
  ],
  "strengths": ["What this screenplay does well compared to genre conventions"],
  "gaps": ["Genre conventions or elements that are missing or underdeveloped"]
}

List 3-5 films. Be specific about structural similarities. Focus on story structure, not surface details.`;

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(
    [{ role: 'system', content: systemPrompt }, { role: 'user', content }],
    { temperature: 0.5, jsonMode: true, model, scope: { projectId: param(req.params.projectId) } },
  );

  let parsed: unknown;
  try {
    parsed = cleanJsonResponse(result);
  } catch {
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response');
    return;
  }

  res.json({ data: parsed });
})));

// Theme Analysis
declareBody('POST', '/projects/:projectId/screenplay/analyze-themes', withRunId(analyzeSchema));
router.post('/projects/:projectId/screenplay/analyze-themes', asyncHandler(withToolRun('analyze-themes', async (req, res) => {
  const { content } = analyzeSchema.parse(req.body);

  const systemPrompt = `Analyze the themes in this screenplay. For each theme, track its presence in each scene.

Return valid JSON:
{
  "themes": [
    {
      "name": "Theme Name (e.g. Redemption, Betrayal, Freedom)",
      "scenes": [
        { "scene": "Scene heading text", "presence": 7, "note": "Brief note on how the theme appears" }
      ]
    }
  ]
}

Rules:
- Identify 3-6 major themes
- Every theme must have an entry for every scene (presence 0 if absent)
- presence: 0-10 (0=not present, 10=dominant)
- Keep notes brief (under 15 words)`;

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(
    [{ role: 'system', content: systemPrompt }, { role: 'user', content }],
    { temperature: 0.3, jsonMode: true, model, scope: { projectId: param(req.params.projectId) } },
  );

  let parsed: unknown;
  try {
    parsed = cleanJsonResponse(result);
  } catch {
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response');
    return;
  }

  res.json({ data: parsed });
})));

// AI Rewrite Selection
const rewriteSchema = z.object({
  text: z.string().min(1).max(10000),
  instruction: z.string().min(1).max(2000),
});

declareBody('POST', '/projects/:projectId/screenplay/rewrite', withRunId(rewriteSchema));
router.post('/projects/:projectId/screenplay/rewrite', asyncHandler(withToolRun('rewrite', async (req, res) => {
  const { text, instruction } = rewriteSchema.parse(req.body);

  const systemPrompt = `You are an expert screenplay writer. Rewrite the given text according to the user's instruction.
Maintain proper screenplay formatting conventions.
Return valid JSON with this structure:
{
  "rewritten": "string (the rewritten text)"
}`;

  const model = await getWorkspaceTextModel(param(req.params.projectId), 'script', true);
  const result = await callLLM(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `Text to rewrite:\n${text}\n\nInstruction: ${instruction}` },
    ],
    { temperature: 0.7, jsonMode: true, model, scope: { projectId: param(req.params.projectId) } },
  );

  let parsed: { rewritten?: string };
  try {
    parsed = cleanJsonResponse(result) as { rewritten?: string };
  } catch {
    fail(res, 500, 'ai_response_unreadable', 'Failed to parse AI response');
    return;
  }

  res.json({ data: { rewritten: parsed.rewritten ?? text } });
})));

// ============================================
// Screenplay Rewrite Chat
// ============================================

const rewriteChatSchema = z.object({
  scriptContent: z.string().max(200000),
  userMessage: z.string().min(1).max(5000),
  conversationHistory: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string(),
  })).max(20).default([]),
  /** What the app measured (pages, words, lengths, counts): the figures the answer may use. */
  facts: appFactsSchema.optional(),
});

/** The dramaturg's system prompt: its rules, the figures Flimmer worked out, and the screenplay. */
export function rewriteChatPrompt(scriptContent: string, figures: string): string {
  return `You are an expert screenplay writer and script doctor. You are helping rewrite and improve a screenplay.

The user has provided their current screenplay below. They will give you instructions on how to modify it.

RULES:
- When the user asks you to rewrite something, return the FULL rewritten section with proper screenplay formatting
- When asked about the script (analysis, feedback), respond conversationally
- If the rewrite would be very long, focus on the specific section the user mentions
- Maintain consistent character voices, tone, and style unless asked to change them
- Use proper screenplay formatting (INT./EXT., character names in CAPS, parentheticals, etc.)
- When returning rewritten content, wrap it in a markdown code block with \`\`\`screenplay markers
- You change nothing in the project yourself: the user decides whether to use a rewrite. Never say that you changed, replaced or saved anything
- State a figure (pages, minutes, counts, lengths) only when it is in the user's message, in the figures below or in the screenplay text; never work one out yourself, and never state a price or how long something takes. Flimmer checks every figure outside the code blocks and takes out a sentence with one it cannot find${figures}

CURRENT SCREENPLAY:
---
${scriptContent.slice(0, 100000)}
${scriptContent.length > 100000 ? '\n[...truncated for length...]' : ''}
---`;
}

declareBody('POST', '/projects/:projectId/screenplay/rewrite-chat', withRunId(rewriteChatSchema));
router.post('/projects/:projectId/screenplay/rewrite-chat', asyncHandler(withToolRun('rewrite-chat', async (req, res) => {
  const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId;
  const { scriptContent, userMessage, conversationHistory, facts } = rewriteChatSchema.parse(req.body);
  const projectRow = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { fpsNum: true, fpsDen: true } });
  const worked = workFacts(facts, projectRow ? projectFormat(projectRow).rate : null);

  const model = await getWorkspaceTextModel(projectId, 'script', true);

  const systemPrompt = rewriteChatPrompt(scriptContent, factsBlock(worked));

  const messages = [
    { role: 'system' as const, content: systemPrompt },
    ...conversationHistory.slice(-16).map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
    { role: 'user' as const, content: userMessage },
  ];

  const response = await callLLM(messages, {
    temperature: 0.7,
    model,
    scope: { projectId },
    maxTokens: 16000,
    timeout: 300_000, // 5 minutes — script rewriting can be slow with long scripts
  });

  // Checked before the user reads it (services/text/answer.ts): the screenplay's own text is a
  // fact, the rewrites in code blocks are the requested text, and nothing is changed by this chat.
  const checked = checkAnswer(response, { question: userMessage, state: [...worked.state, scriptContent], worked: worked.worked, positions: worked.positions },
    { done: [], notDone: [] });
  res.json({ data: { message: checked.text, withheld: checked.withheld } });
})));

// ============================================
// The runs the app marked as on its way (lib/tool-runs.ts)
//
// GET …/tool-runs?ids=<clientRunId>,… (1–100): `{ data: { runs: [{ clientRunId, kind, status,
// startedBy, createdAt, finishedAt, result, error, errorStatus }], unknown: [ids not found] } }`;
// 404 when none of them is a run of this project. Any member of the project reads them (a
// non-member gets 404: policy.ts); a finished run goes once the user who started it fetched it.
// ============================================

router.get('/projects/:projectId/screenplay/tool-runs', asyncHandler(async (req, res) => {
  const ids = String(req.query.ids ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (ids.length === 0 || ids.length > 100 || ids.some((id) => !toolRunIdSchema.safeParse(id).success)) {
    fail(res, 400, 'validation_failed', 'ids is a comma-separated list of 1–100 clientRunIds (UUIDs)');
    return;
  }
  const found = await fetchRuns(param(req.params.projectId), req.user!.userId, ids);
  if (found.runs.length === 0) { fail(res, 404, 'not_found', 'Not found', { what: 'run' }); return; }
  res.json({ data: found });
}));

export default router;
