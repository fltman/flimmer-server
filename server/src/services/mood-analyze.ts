/**
 * Mood Board analysis service: sends multiple inspiration images to a vision LLM
 * and returns visual-only descriptions (no IP references).
 */

import { paidJob } from './paid-jobs.js';
import { modelWithRole } from '../lib/model-registry.js';
import { db } from '../db/index.js';
import { workspaceSettings, projects } from '../db/schema.js';
import { eq, and } from 'drizzle-orm';
import { resolveImageUrl } from './ai/resolve-url.js';
import { callLLM, callText, type LLMMessage, type TextScope } from './llm.js';
import { plog } from '../lib/provider-log.js';

// The register's picture model (lib/model-registry.ts, role `vision`).
const DEFAULT_VISION_MODEL = modelWithRole('vision', 'openrouter').id;

async function getVisionModel(workspaceId: string): Promise<string> {
  try {
    const row = await db.query.workspaceSettings.findFirst({
      where: and(
        eq(workspaceSettings.workspaceId, workspaceId),
        eq(workspaceSettings.key, 'default_vision_model'),
      ),
    });
    return row?.value || DEFAULT_VISION_MODEL;
  } catch {
    return DEFAULT_VISION_MODEL;
  }
}

async function getWorkspaceIdFromProject(projectId: string): Promise<string | null> {
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, projectId),
    columns: { workspaceId: true },
  });
  return project?.workspaceId ?? null;
}

export interface MoodAnalysisResult {
  colorPalette: string;
  lighting: string;
  textures: string;
  composition: string;
  mood: string;
  visualMotifs: string;
  combinedDescription: string;
}

/**
 * Analyze 1-4 mood board images together. Returns visual qualities only — never names
 * characters, franchises, studios, or copyrighted properties.
 */
export function analyzeMoodBoardImages(
  imageUrls: string[],
  projectId: string,
): Promise<MoodAnalysisResult> {
  // A paid job while the vision model is asked (services/paid-jobs.ts).
  return paidJob('vision', () => analyzeMoodBoardImagesNow(imageUrls, projectId));
}

async function analyzeMoodBoardImagesNow(
  imageUrls: string[],
  projectId: string,
): Promise<MoodAnalysisResult> {
  const workspaceId = await getWorkspaceIdFromProject(projectId);
  if (!workspaceId) throw new Error('Project not found');

  const model = await getVisionModel(workspaceId);

  // Resolve all image URLs to data URIs if needed
  const resolvedUrls = await Promise.all(imageUrls.map((url) => resolveImageUrl(url)));


  const imageContent = resolvedUrls.map((url) => ({
    type: 'image_url' as const,
    image_url: { url },
  }));

  const systemText = `You extract reusable visual style descriptions from reference images. Your output must be a pure style recipe that can be applied to ANY image — it must NEVER reference "the image", "the subject", "the scene", or anything specific to what is depicted. Write as if describing a style preset, not analyzing a photo. Return ONLY a flat JSON object with exactly these 7 keys. No nested objects. No extra keys.`;

  const userText = `Extract a reusable visual style recipe from ${imageUrls.length === 1 ? 'this reference image' : 'these reference images'}. Describe the style as a transferable recipe — as if writing instructions for a colorist or cinematographer. Do NOT mention what is in the image (no people, objects, locations, narratives). Only describe HOW it looks, not WHAT it shows.

Return ONLY this JSON:
{"colorPalette":"color grading and palette description","lighting":"lighting style and quality","textures":"surface treatment, grain, and detail level","composition":"camera perspective, depth of field, framing approach","mood":"emotional tone and atmosphere","visualMotifs":"recurring stylistic patterns","combinedDescription":"2-3 sentence style recipe that could be applied to any scene"}`;

  const isAnthropic = model.includes('anthropic') || model.includes('claude');

  const messages = [
    { role: 'system' as const, content: systemText },
    { role: 'user' as const, content: [...imageContent, { type: 'text' as const, text: userText }] },
  ];

  // Through the common text interface (services/llm.ts): the workspace's model (an
  // OpenRouter id unless the setting names another service), on the workspace's key, else the
  // server's. Anthropic models get no JSON mode (the prompt asks for JSON).
  const answer = await callText(messages as LLMMessage[], {
    model, provider: 'openrouter', scope: { workspaceId }, temperature: 0.3, maxTokens: 4000, jsonMode: !isAnthropic,
  });
  let content = answer.content || '{}';
  plog.log('[MoodBoard] Raw LLM response:', content.slice(0, 300));
  // Extract JSON from markdown code fences if present
  const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (jsonMatch) content = jsonMatch[1].trim();
  // Also try to find a raw JSON object if no fences
  if (!content.startsWith('{')) {
    const braceMatch = content.match(/\{[\s\S]*\}/);
    if (braceMatch) content = braceMatch[0];
  }
  const parsed = JSON.parse(content);

  // If model returned a nested structure, flatten it by extracting string values
  function extractField(obj: any, ...keys: string[]): string {
    for (const key of keys) {
      if (typeof obj[key] === 'string' && obj[key]) return obj[key];
    }
    // Search nested objects for matching keys
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        for (const key of keys) {
          if (typeof (val as any)[key] === 'string' && (val as any)[key]) return (val as any)[key];
        }
      }
    }
    return '';
  }

  return {
    colorPalette: extractField(parsed, 'colorPalette', 'color_palette', 'palette', 'colors'),
    lighting: extractField(parsed, 'lighting', 'light', 'light_quality'),
    textures: extractField(parsed, 'textures', 'texture', 'surface_qualities'),
    composition: extractField(parsed, 'composition', 'framing', 'spatial_arrangement'),
    mood: extractField(parsed, 'mood', 'atmosphere', 'tone', 'emotional_atmosphere'),
    visualMotifs: extractField(parsed, 'visualMotifs', 'visual_motifs', 'motifs', 'patterns'),
    combinedDescription: extractField(parsed, 'combinedDescription', 'combined_description', 'description', 'overall', 'summary'),
  };
}

export interface StyleReferenceResult {
  promptFragment: string;
  structured: {
    colorPalette?: string;
    lighting?: string;
    textures?: string;
    composition?: string;
    mood?: string;
    additionalNotes?: string;
  };
}

/**
 * Convert a visual description into a clean style reference prompt fragment.
 */
export async function createStyleReferenceFromDescription(
  description: string,
  scope?: TextScope,
): Promise<StyleReferenceResult> {
  const result = await callLLM(
    [
      {
        role: 'system',
        content: `You convert visual descriptions into concise style reference prompt fragments for AI image generation.

RULES:
- Output 2-4 sentences of comma-separated visual descriptors
- Use ONLY generic vocabulary — no character names, franchise names, studio names, or artist names
- Focus on: color palette, lighting style, texture quality, composition approach, mood/atmosphere
- The prompt fragment should be suitable for prepending to any generation prompt

Return JSON:
{
  "promptFragment": "the 2-4 sentence comma-separated visual descriptor string",
  "structured": {
    "colorPalette": "color description",
    "lighting": "lighting description",
    "textures": "texture description",
    "composition": "composition description",
    "mood": "mood description",
    "additionalNotes": "any other visual notes"
  }
}`,
      },
      {
        role: 'user',
        content: `Convert this visual description into a style reference prompt fragment:\n\n${description}`,
      },
    ],
    { temperature: 0.3, maxTokens: 1000, jsonMode: true, scope },
  );

  const cleaned = result.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  const parsed = JSON.parse(cleaned);
  return {
    promptFragment: parsed.promptFragment || '',
    structured: parsed.structured || {},
  };
}

export interface IPScanResult {
  clean: boolean;
  flags: { text: string; reason: string; suggestion: string }[];
}

/**
 * Scan a prompt text for potential IP/copyright references.
 */
export async function scanPromptForIP(prompt: string, scope?: TextScope): Promise<IPScanResult> {
  const result = await callLLM(
    [
      {
        role: 'system',
        content: `You scan text prompts for potential intellectual property references that could create legal issues in AI-generated content.

Look for:
- Character names from movies, TV, games, comics, books
- Franchise or brand names
- Studio or production company names
- Artist names (photographers, painters, directors)
- Copyrighted work titles
- Distinctive character descriptions that clearly reference a specific IP

Return JSON:
{
  "clean": true/false,
  "flags": [
    { "text": "the flagged text", "reason": "why it's flagged", "suggestion": "a generic alternative" }
  ]
}

If the prompt is clean, return { "clean": true, "flags": [] }.`,
      },
      {
        role: 'user',
        content: `Scan this prompt for IP references:\n\n${prompt}`,
      },
    ],
    { temperature: 0.1, maxTokens: 1000, jsonMode: true, scope },
  );

  const cleaned = result.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  const parsed = JSON.parse(cleaned);
  return {
    clean: parsed.clean ?? true,
    flags: Array.isArray(parsed.flags) ? parsed.flags : [],
  };
}
