import { Router } from 'express';
import { listedToPrice, priceFields } from '../../lib/model-registry.js';
import { discoveredListedPrice, priceListOf } from '../../services/ai/listed-prices.js';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { workspaceEnabledModels } from '../../db/schema.js';
import { listCustomModelInfo } from '../../services/secret-store.js';
import { aiManager } from '../../services/ai/index.js';
import { imageCostBound, plainModels } from '../../services/ai/registry-models.js';
import { enabledModelsStore } from '../../stores/workspace-models.js';
import { getDiscoveryCache, discoverModels } from '../../services/ai/model-discovery.js';
import { keyCheck, workspaceKeys } from '../../services/workspace-keys.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { declareBody } from '../../lib/strict-body.js';

const router = Router();

const DEFAULT_DIMS = [
  { label: '1:1', width: 1024, height: 1024 },
  { label: '16:9', width: 1536, height: 1024 },
  { label: '9:16', width: 1024, height: 1536 },
];

router.get('/ai/models', asyncHandler(async (_req, res) => {
  const workspaceId = _req.query.workspaceId as string | undefined;

  // What is offered is what THIS workspace has a key for (its own or the server's), asked for
  // now: never what some other workspace's last request left behind.
  const hasKey = await keyCheck(workspaceId);
  // The register's models (lib/model-registry.ts) of the providers this workspace has a key for.
  const hardcodedModels = aiManager.modelsWithKey(hasKey);
  const hardcodedVideo = aiManager.videoModelsWithKey(hasKey);
  const providers = aiManager.providersWithKey(hasKey).map((p) => p.name);
  const videoProviders = aiManager.videoProvidersWithKey(hasKey).map((p) => p.name);

  // BYOK custom models always appear in the picker regardless of enabled-model state.
  let customImageModels: any[] = [];
  if (workspaceId) {
    try {
      const cms = await listCustomModelInfo(workspaceId);
      customImageModels = cms.map((c) => ({
        id: `custom/${c.id}`,
        name: c.name,
        provider: 'custom',
        description: `Custom endpoint · ${c.modelId}`,
        maxWidth: 2048,
        maxHeight: 2048,
        supportsSeed: false,
        supportsNegativePrompt: false,
        // The workspace's own endpoint: Flimmer knows no price for it.
        price: null,
        dimensions: DEFAULT_DIMS,
      }));
    } catch (err) {
      console.error('Failed to load custom models:', err);
    }
  }

  if (workspaceId) {
    if (!enabledModelsStore.has(workspaceId)) {
      const rows = await db.select({ modelId: workspaceEnabledModels.modelId })
        .from(workspaceEnabledModels)
        .where(eq(workspaceEnabledModels.workspaceId, workspaceId));
      if (rows.length > 0) {
        enabledModelsStore.set(workspaceId, new Set(rows.map(r => r.modelId)));
      }
    }

    const enabled = enabledModelsStore.get(workspaceId);
    if (enabled && enabled.size > 0) {
      const filteredHardcoded = hardcodedModels.filter((m: any) => enabled.has(m.id));
      const filteredHardcodedVideo = hardcodedVideo.filter((m: any) => enabled.has(m.id));

      let cache = getDiscoveryCache();
      if (!cache || cache.models.length === 0 || (filteredHardcoded.length === 0 && filteredHardcodedVideo.length === 0)) {
        try {
          const apiKeys = await workspaceKeys(workspaceId);
          if (apiKeys.openrouter || apiKeys.openai || apiKeys.fal) {
            await discoverModels(apiKeys);
            cache = getDiscoveryCache();
          }
        } catch (err) {
          console.error('Background discovery failed:', err);
        }
      }
      const discoveredImageModels: any[] = [];
      const discoveredVideoModels: any[] = [];

      if (cache) {
        for (const dm of cache.models) {
          if (!enabled.has(dm.id)) continue;
          if (filteredHardcoded.some((m: any) => m.id === dm.id)) continue;
          if (filteredHardcodedVideo.some((m: any) => m.id === dm.id)) continue;

          // A price is what the provider's own list states for THIS unit, with the list as its
          // source and the day it was read (lib/model-registry.ts), or it is unknown (null). A
          // token price is not a price per image, a price per second is not a price per clip,
          // and a model without a price never gets an invented one: the app shows "unknown"
          // and asks before it is used.
          const list = priceListOf(dm.provider);
          const price = list ? listedToPrice(discoveredListedPrice(dm, cache.fetchedAt), list) : null;
          const priced = priceFields(price, price ? cache.fetchedAt ?? undefined : undefined);

          if (dm.type === 'image' || dm.type === 'multimodal') {
            discoveredImageModels.push({
              id: dm.id,
              name: dm.name,
              provider: dm.provider,
              description: dm.description || '',
              maxWidth: 1536,
              maxHeight: 1536,
              supportsSeed: false,
              supportsNegativePrompt: false,
              ...priced,
              dimensions: DEFAULT_DIMS,
            });
          } else if (dm.type === 'video') {
            // Offer nothing that cannot work: a video model is listed only when a provider here
            // runs it (services/ai/index.ts: the register's models, which are listed above). A
            // discovered fal video model used to be listed here and then refused after the job
            // had started.
            if (!aiManager.findVideoModelProvider(dm.id)) continue;
            discoveredVideoModels.push({
              id: dm.id,
              name: dm.name,
              provider: dm.provider,
              description: dm.description || '',
              ...priced,
              maxDuration: 10,
              defaultDuration: 5,
              supportsImageToVideo: true,
              supportsSeed: false,
              dimensions: [
                { label: '16:9', width: 1280, height: 720 },
                { label: '9:16', width: 720, height: 1280 },
                { label: '1:1', width: 1024, height: 1024 },
              ],
            });
          }
        }
      }

      const allModels = [...filteredHardcoded, ...discoveredImageModels, ...customImageModels];
      const allVideo = [...filteredHardcodedVideo, ...discoveredVideoModels];

      const allProviders = new Set([...providers, ...allModels.map((m: any) => m.provider), ...allVideo.map((m: any) => m.provider)]);
      res.json({ data: { models: allModels, videoModels: allVideo, providers: Array.from(allProviders), videoProviders, voiceModels: plainModels('voice'), portraitModels: plainModels('portrait'), lipsyncModels: plainModels('lipsync') } });
      return;
    }
  }

  const fallbackModels = [...hardcodedModels, ...customImageModels];
  const fallbackProviders = customImageModels.length > 0 ? [...providers, 'custom'] : providers;
  // The voice, talking-portrait and lip-sync models: the register's, with their price and whether tried.
  res.json({ data: { models: fallbackModels, videoModels: hardcodedVideo, providers: fallbackProviders, videoProviders, voiceModels: plainModels('voice'), portraitModels: plainModels('portrait'), lipsyncModels: plainModels('lipsync') } });
}));

declareBody('POST', '/ai/estimate', ['model', 'numImages']);
router.post('/ai/estimate', (req, res) => {
  const { model, numImages } = req.body;
  const cost = aiManager.estimateCost({ model, numImages, prompt: '', width: 1024, height: 1024 });
  // A price per megapixel is the most it can cost: `bound: "atMost"` says so.
  const bound = cost !== null && typeof model === 'string' ? imageCostBound(model) : undefined;
  res.json({ data: { cost, ...(bound ? { bound } : {}) } });
});

export default router;
