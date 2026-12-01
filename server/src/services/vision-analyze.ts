/**
 * Vision analysis service: sends an image to a vision-capable LLM
 * and returns a description + keywords for search indexing.
 */

import { paidJob } from './paid-jobs.js';
import { modelWithRole } from '../lib/model-registry.js';
import { db } from '../db/index.js';
import { workspaceSettings, assets } from '../db/schema.js';
import { activeAsset } from '../db/active.js';
import { eq, and } from 'drizzle-orm';
import { resolveImageUrl } from './ai/resolve-url.js';
import { broadcastToWorkspace } from './ws-broadcast.js';
import { autoAnalyzeEnabled } from '../lib/auto-analyze.js';
import { plog } from '../lib/provider-log.js';
import { callText, resolveText, type LLMMessage } from './llm.js';
import { parseModelRef, TEXT_PROVIDERS } from './text/providers.js';
import { hasStoredKey } from './workspace-keys.js';
import { MissingApiKeyError } from '../lib/http-errors.js';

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

interface AnalysisResult {
  description: string;
  keywords: string[];
}

/**
 * Analyze an image using a vision-capable LLM.
 * Returns a description and keyword list suitable for search.
 */
export function analyzeImage(
  imageUrl: string,
  workspaceId: string,
  keyFrom: 'workspace' | 'server' = 'workspace',
): Promise<AnalysisResult> {
  // A paid job while the vision model is asked (services/paid-jobs.ts).
  return paidJob('vision', () => analyzeImageNow(imageUrl, workspaceId, keyFrom));
}

async function analyzeImageNow(
  imageUrl: string,
  workspaceId: string,
  keyFrom: 'workspace' | 'server',
): Promise<AnalysisResult> {
  const model = await getVisionModel(workspaceId);

  // Resolve local/relative URLs to data URIs for the API
  const resolvedUrl = await resolveImageUrl(imageUrl);

  // Through the common text interface (services/llm.ts): the workspace's picture model (an
  // OpenRouter id unless the setting names another service), on the workspace's key, else the
  // server's. Anthropic models get no JSON mode (the prompt asks for JSON).
  const messages: LLMMessage[] = [
    {
      role: 'system',
      content:
        'You analyze images for a film/video production tool. Return a JSON object with two fields: "description" (a concise 1-2 sentence description of what the image shows) and "keywords" (an array of 5-15 relevant keywords for search, including subjects, style, mood, colors, setting). Respond ONLY with valid JSON, no markdown.',
    },
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: resolvedUrl } },
        { type: 'text', text: 'Analyze this image. Return JSON with "description" and "keywords".' },
      ],
    },
  ];
  const answer = await callText(messages, {
    model, provider: 'openrouter', scope: { workspaceId }, keyFrom, temperature: 0.3, maxTokens: 500, jsonMode: !model.includes('anthropic'),
  });
  const content = answer.content || '{}';

  try {
    const parsed = JSON.parse(content);
    return {
      description: parsed.description || '',
      keywords: Array.isArray(parsed.keywords) ? parsed.keywords : [],
    };
  } catch {
    // If JSON parsing fails, use the raw text as description
    return { description: content.slice(0, 500), keywords: [] };
  }
}

/**
 * Analyze an image and update the asset record in the database.
 * Runs in the background — errors are logged, not thrown.
 */
export async function analyzeAndUpdateAsset(
  assetId: string,
  imageUrl: string,
  workspaceId: string,
  options: { automatic?: boolean } = {},
): Promise<void> {
  try {
    // The automatic analysis runs on the server's key unless the workspace chose its own
    // (workspace-keys.ts rule 4); with no key for it, nothing is asked and nothing is charged.
    let keyFrom: 'workspace' | 'server' = 'workspace';
    if (options.automatic) {
      const key = await autoAnalysisKey(workspaceId);
      if (key === 'none') {
        plog.log(`[Vision] Asset ${assetId} not analysed automatically: the server has no key for the vision model, and the workspace has not chosen its own`);
        return;
      }
      keyFrom = key;
    }
    plog.log(`[Vision] Analyzing asset ${assetId}...`);
    const result = await analyzeImage(imageUrl, workspaceId, keyFrom);

    // Update asset metadata with description and keywords
    const asset = await db.query.assets.findFirst({
      where: and(eq(assets.id, assetId), activeAsset),
    });

    if (!asset) return;

    const existingMeta = (asset.metadata as Record<string, unknown>) || {};
    await db
      .update(assets)
      .set({
        metadata: {
          ...existingMeta,
          aiDescription: result.description,
          aiKeywords: result.keywords,
        },
        updatedAt: new Date(),
      })
      .where(eq(assets.id, assetId));

    plog.log(`[Vision] Asset ${assetId} analyzed: "${result.description.slice(0, 60)}..." (${result.keywords.length} keywords)`);

    // Broadcast to workspace so canvas nodes can update in real-time
    broadcastToWorkspace(workspaceId, {
      type: 'asset:analyzed',
      payload: {
        assetId,
        imageUrl,
        aiDescription: result.description,
        aiKeywords: result.keywords,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    plog.error(`[Vision] Failed to analyze asset ${assetId}:`, err);
  }
}

export { autoAnalyzeEnabled };

/** The workspace setting "Använd vår nyckel för automatisk bildanalys": `true`, else off. */
export const AUTO_ANALYZE_OWN_KEY = 'auto_analyze_workspace_pays';

/** Whether the workspace's owner or an administrator chose the workspace's own key for it. */
export async function autoAnalyzeOwnKeyChosen(workspaceId: string): Promise<boolean> {
  try {
    const row = await db.query.workspaceSettings.findFirst({
      where: and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.key, AUTO_ANALYZE_OWN_KEY)),
    });
    return row?.value === 'true';
  } catch {
    return false;
  }
}

/**
 * Whose key an automatic analysis of a picture in this workspace runs on (workspace-keys.ts
 * rule 4): `workspace` when its owner or an administrator chose its own key and it has one
 * stored for the vision model's service; else `server` when the server has a key for it; else
 * `none`: nothing is analysed and nothing is charged. Never asks a provider.
 */
export type AutoAnalysisKey = 'workspace' | 'server' | 'none';
export async function autoAnalysisKey(workspaceId: string): Promise<AutoAnalysisKey> {
  const model = await getVisionModel(workspaceId);
  const service = TEXT_PROVIDERS[parseModelRef(model).provider ?? 'openrouter'];
  if (service?.keyed && await autoAnalyzeOwnKeyChosen(workspaceId) && await hasStoredKey(workspaceId, service.keyed)) return 'workspace';
  try {
    await resolveText({ model, provider: 'openrouter', scope: { workspaceId }, keyFrom: 'server', role: 'vision' });
    return 'server';
  } catch (err) {
    if (err instanceof MissingApiKeyError) return 'none';
    throw err;
  }
}

/**
 * What `autoAnalyzeAsset` runs when the caller gives nothing else. A test of a route replaces
 * `analyze`, so that the route is the real one and no provider is called.
 */
export const autoAnalyzeDefaults: { analyze: typeof analyzeAndUpdateAsset } = { analyze: analyzeAndUpdateAsset };

/**
 * Starts background analysis of a new image when AUTO_ANALYZE_UPLOADS is on (see
 * `lib/auto-analyze.ts`); returns whether it did. The callers are the places where a new
 * picture enters a project: `POST /api/assets/upload` (unless the upload said `autoAnalyze=0`)
 * and image generation.
 */
export function autoAnalyzeAsset(
  assetId: string, imageUrl: string, workspaceId: string,
  deps: { env?: NodeJS.ProcessEnv; analyze?: typeof analyzeAndUpdateAsset } = {},
): boolean {
  if (!autoAnalyzeEnabled(deps.env)) return false;
  (deps.analyze ?? autoAnalyzeDefaults.analyze)(assetId, imageUrl, workspaceId, { automatic: true }).catch(() => {});
  return true;
}
