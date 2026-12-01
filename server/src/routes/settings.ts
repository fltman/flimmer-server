import { keyProvider } from '../lib/provider-keys.js';
import { sendError } from '../lib/http-errors.js';
import { ProviderNotOfferedError, providerOffered } from '../lib/provider-offer.js';
import { Router } from 'express';
import { maskKey, maskKeyFor } from '../lib/key-mask.js';
import { emailFor, seesMemberEmails } from '../lib/member-email.js';
import { noAccess, refusal } from '../services/access.js';
import { z } from 'zod';
import { unknownFieldAnswer, unknownFieldsOf, validationAnswer } from '../lib/strict-body.js';
import { eq, and, sql, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { workspaces, workspaceMembers, users, generationLog, workspaceSettings, workspaceEnabledModels } from '../db/schema.js';
import { atMostRows, costBoundOf } from '../lib/cost-bound.js';
import { requireAuth } from '../middleware/auth.js';
import { discoverModels, type DiscoveredModel } from '../services/ai/model-discovery.js';
import { enabledModelsStore } from '../stores/workspace-models.js';
import { settingChange } from '../lib/patch-fields.js';
import { createHash } from 'node:crypto';
import { workspaceKeys } from '../services/workspace-keys.js';
import { keyStorage, readWorkspaceKeys, removeWorkspaceKey, writeWorkspaceKey } from '../services/secret-store.js';
import { errorName, isSealed } from '../lib/secret-box.js';
import { KEY_IS_SET } from '../lib/key-mask.js';
import { audioConsentView, setAudioConsent } from '../services/audio-consent.js';
import { FAL_UPLOAD_ACCESS, type FalUploadAccess } from '../lib/fal-lifecycle.js';
import { LIPSYNC_MODELS } from '../lib/lipsync-models.js';
import { setWorkspaceFalUploadAccess, workspaceFalUploadAccess } from '../services/fal-upload-ledger.js';
import { AUTO_ANALYZE_OWN_KEY, autoAnalysisKey, autoAnalyzeOwnKeyChosen, autoAnalyzeEnabled } from '../services/vision-analyze.js';

import { clientMessage } from '../lib/client-errors.js';
import { declareBody } from '../lib/strict-body.js';
import { fail, failWith, failUnexpected } from '../lib/http-errors.js';
const router = Router();
router.use(requireAuth);

// ============================================
// In-memory stores (credits only — will move to DB later)
// ============================================

const creditStore = new Map<string, { balance: number; history: CreditEntry[] }>();

interface CreditEntry {
  id: string;
  date: string;
  amount: number;
  description: string;
  userId?: string;
  userName?: string;
}

// Cache for discovered models (TTL 5 min)
let discoveryCache: { models: DiscoveredModel[]; timestamp: number; keys: string } | null = null;
const DISCOVERY_CACHE_TTL = 5 * 60 * 1000;

// ============================================
// DB-backed helpers for workspace settings
// ============================================

async function getWsSetting(workspaceId: string, key: string): Promise<string | null> {
  const row = await db.query.workspaceSettings.findFirst({
    where: and(
      eq(workspaceSettings.workspaceId, workspaceId),
      eq(workspaceSettings.key, key),
    ),
  });
  return row?.value ?? null;
}

async function setWsSetting(workspaceId: string, key: string, value: string): Promise<void> {
  const existing = await db.query.workspaceSettings.findFirst({
    where: and(
      eq(workspaceSettings.workspaceId, workspaceId),
      eq(workspaceSettings.key, key),
    ),
  });
  if (existing) {
    await db.update(workspaceSettings)
      .set({ value, updatedAt: new Date() })
      .where(eq(workspaceSettings.id, existing.id));
  } else {
    await db.insert(workspaceSettings).values({ workspaceId, key, value });
  }
}

async function deleteWsSetting(workspaceId: string, key: string): Promise<void> {
  await db.delete(workspaceSettings).where(and(
    eq(workspaceSettings.workspaceId, workspaceId),
    eq(workspaceSettings.key, key),
  ));
}

async function getWsEnabledModels(workspaceId: string): Promise<string[]> {
  const rows = await db.select({ modelId: workspaceEnabledModels.modelId })
    .from(workspaceEnabledModels)
    .where(eq(workspaceEnabledModels.workspaceId, workspaceId));
  return rows.map((r) => r.modelId);
}

async function setWsEnabledModels(workspaceId: string, modelIds: string[]): Promise<void> {
  // Delete existing, then insert new
  await db.delete(workspaceEnabledModels)
    .where(eq(workspaceEnabledModels.workspaceId, workspaceId));
  if (modelIds.length > 0) {
    await db.insert(workspaceEnabledModels).values(
      modelIds.map((modelId) => ({ workspaceId, modelId })),
    );
  }
  // Also update the in-memory store used by generation routes
  enabledModelsStore.set(workspaceId, new Set(modelIds));
}

// ============================================
// Helpers
// ============================================

async function verifyMembership(workspaceId: string, userId: string) {
  return db.query.workspaceMembers.findFirst({
    where: and(
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, userId),
    ),
  });
}

async function verifyAdmin(workspaceId: string, userId: string) {
  const member = await db.query.workspaceMembers.findFirst({
    where: and(
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, userId),
    ),
  });
  if (!member) return null;
  if (member.role !== 'owner' && member.role !== 'admin') return null;
  return member;
}


function getCredits(workspaceId: string) {
  if (!creditStore.has(workspaceId)) {
    creditStore.set(workspaceId, { balance: 1000, history: [] });
  }
  return creditStore.get(workspaceId)!;
}

// ============================================
// GET /workspaces/:workspaceId/settings
// ============================================

router.get('/workspaces/:workspaceId/settings', async (req, res) => {
  try {
    const { workspaceId } = req.params;

    const member = await verifyMembership(workspaceId, req.user!.userId);
    if (!member) {
      noAccess(res); // the 404 of a workspace that does not exist
      return;
    }

    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, workspaceId),
    });

    if (!workspace) {
      fail(res, 404, 'not_found', 'Workspace not found', { what: 'workspace' });
      return;
    }

    // The workspace's stored keys, read by the one place that reads them (services/secret-store.ts),
    // and shown masked: never a key.
    const keys = await readWorkspaceKeys(workspaceId);
    const maskedKeys: Record<string, string | null> = {
      fal: null,
      openai: null,
      openrouter: null,
      elevenlabs: null,
      google_ai: null,
      anthropic: null,
      xai: null,
      berget: null,
      grunden: null,
      hedra: null,
    };
    // A provider this server does not offer (ElevenLabs in server mode) is not in the tab at
    // all; a key a workspace stored for it earlier stays in the database, unused and unshown.
    for (const p of Object.keys(maskedKeys)) if (!providerOffered(keyProvider(p) ?? p)) delete maskedKeys[p];
    for (const [provider, read] of keys.entries()) {
      if (!(provider in maskedKeys)) continue;
      // Only the providers a key can be stored for: a key stored for one that was removed
      // (Replicate, 2026-11-17) stays in the database untouched, and is neither shown nor used.
      if (!API_KEY_PROVIDERS.includes(provider)) continue;
      // A reader sees that a key is set and nothing of it (lib/key-mask.ts). A key that cannot
      // be read (sealed with another encryption key) is set, and `keyStorage` says which.
      maskedKeys[provider] = 'unreadable' in read ? KEY_IS_SET : maskKeyFor(member.role, read.value);
    }
    // For the workspace's administrators: whether the server encrypts what it stores, which
    // stored keys are still in plain text and which cannot be read. Names only.
    const isAdmin = member.role === 'owner' || member.role === 'admin';

    // Members with user info. The addresses are for the workspace's administrators
    // (lib/member-email.ts): everyone else gets names, and their own address.
    const memberRows = await db
      .select({
        id: workspaceMembers.id,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
        createdAt: workspaceMembers.createdAt,
        userName: users.name,
        userEmail: users.email,
        userAvatar: users.avatarUrl,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(workspaceMembers.userId, users.id))
      .where(eq(workspaceMembers.workspaceId, workspaceId));
    const seesEmails = seesMemberEmails(member.role);
    const members = memberRows.map((m) => ({ ...m, userEmail: emailFor(seesEmails, req.user!.userId, m.userId, m.userEmail) }));

    const credits = getCredits(workspaceId);
    const defaultModel = await getWsSetting(workspaceId, 'default_model');
    const defaultVideoModel = await getWsSetting(workspaceId, 'default_video_model');
    const defaultChatModel = await getWsSetting(workspaceId, 'default_chat_model');
    const defaultScriptModel = await getWsSetting(workspaceId, 'default_script_model');
    const defaultVisionModel = await getWsSetting(workspaceId, 'default_vision_model');
    const defaultContinuityModel = await getWsSetting(workspaceId, 'default_continuity_model');
    const defaultLipsyncModel = await getWsSetting(workspaceId, 'default_lipsync_model');

    res.json({
      data: {
        name: workspace.name,
        slug: workspace.slug,
        ownerId: workspace.ownerId,
        apiKeys: maskedKeys,
        // No fallback: a cleared default reads as unset (clients pick the first enabled model).
        defaultModel: defaultModel || undefined,
        defaultVideoModel: defaultVideoModel || undefined,
        defaultChatModel: defaultChatModel || undefined,
        defaultScriptModel: defaultScriptModel || undefined,
        defaultVisionModel: defaultVisionModel || undefined,
        defaultContinuityModel: defaultContinuityModel || undefined,
        defaultLipsyncModel: defaultLipsyncModel || undefined,
        creditBalance: credits.balance,
        ...(isAdmin ? { keyStorage: await keyStorage(workspaceId) } : {}),
        members,
        // Whether the Copilot may send a clip's sound to a cloud model (services/audio-consent.ts).
        audioCloudConsent: await audioConsentView(workspaceId),
        // How lip sync uploads the video and the sound to fal: `restricted` (private, the
        // default) or `public_expiring` (lib/fal-lifecycle.ts), and the models it can run.
        falUploadAccess: await workspaceFalUploadAccess(workspaceId),
        lipsyncModels: LIPSYNC_MODELS,
        // The automatic image analysis in this workspace (services/workspace-keys.ts rule 4):
        // whether the server has it on, whether the owner or an administrator chose the
        // workspace's own key for it (off by default), and whose key it runs on now
        // (`workspace`, `server`, or `none`: nothing is analysed and nothing is charged).
        autoAnalysis: {
          on: autoAnalyzeEnabled(),
          ownKey: await autoAnalyzeOwnKeyChosen(workspaceId),
          key: await autoAnalysisKey(workspaceId).catch(() => 'none' as const),
        },
      },
    });
  } catch (err) {
    console.error('Settings get error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PATCH /workspaces/:workspaceId/settings
// ============================================

/** Every field `PATCH /workspaces/:workspaceId/settings` knows. */
const WORKSPACE_SETTINGS_FIELDS = ['name', 'defaultModel', 'defaultVideoModel', 'defaultChatModel', 'defaultScriptModel',
  'defaultVisionModel', 'defaultContinuityModel', 'defaultLipsyncModel', 'falUploadAccess', 'autoAnalyzeOwnKey'] as const;

declareBody('PATCH', '/workspaces/:workspaceId/settings', WORKSPACE_SETTINGS_FIELDS);
router.patch('/workspaces/:workspaceId/settings', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const { name, defaultModel, defaultVideoModel, defaultChatModel, defaultScriptModel, defaultVisionModel, defaultContinuityModel, defaultLipsyncModel, falUploadAccess, autoAnalyzeOwnKey } = req.body;

    const admin = await verifyAdmin(workspaceId, req.user!.userId);
    if (!admin) {
      fail(res, 403, 'admin_required', 'Admin access required');
      return;
    }

    // A key the route does not know is refused by name before anything is stored: a misspelt
    // `defaultModel` used to answer success and change nothing (lib/strict-body.ts).
    const unknown = unknownFieldsOf(req.body, WORKSPACE_SETTINGS_FIELDS);
    if (unknown.length) { failWith(res, 400, unknownFieldAnswer(unknown, WORKSPACE_SETTINGS_FIELDS)); return; }

    // The access mode of lip-sync uploads: one of the two values or the request is refused
    // whole, before anything is stored. Never guessed from something else.
    if (falUploadAccess !== undefined && !(FAL_UPLOAD_ACCESS as readonly unknown[]).includes(falUploadAccess)) {
      fail(res, 400, 'invalid_fal_upload_access', `falUploadAccess must be one of: ${FAL_UPLOAD_ACCESS.join(', ')}`);
      return;
    }

    // "Använd vår nyckel för automatisk bildanalys": a JSON boolean or nothing, before anything is stored.
    if (autoAnalyzeOwnKey !== undefined && typeof autoAnalyzeOwnKey !== 'boolean') {
      fail(res, 400, 'invalid_auto_analyze_own_key', 'autoAnalyzeOwnKey must be true or false');
      return;
    }

    if (name) {
      await db
        .update(workspaces)
        .set({ name, updatedAt: new Date() })
        .where(eq(workspaces.id, workspaceId));
    }

    // Each default model: absent leaves it, `null` (or "") clears it, a string sets it.
    const modelKeys: Array<[unknown, string]> = [
      [defaultModel, 'default_model'],
      [defaultVideoModel, 'default_video_model'],
      [defaultChatModel, 'default_chat_model'],
      [defaultScriptModel, 'default_script_model'],
      [defaultVisionModel, 'default_vision_model'],
      [defaultContinuityModel, 'default_continuity_model'],
      [defaultLipsyncModel, 'default_lipsync_model'],
    ];
    for (const [value, key] of modelKeys) {
      const change = settingChange(value);
      if (change.kind === 'set') await setWsSetting(workspaceId, key, change.value);
      else if (change.kind === 'clear') await deleteWsSetting(workspaceId, key);
    }

    if (falUploadAccess !== undefined) await setWorkspaceFalUploadAccess(workspaceId, falUploadAccess as FalUploadAccess);
    // Off is no row: the default.
    if (autoAnalyzeOwnKey === true) await setWsSetting(workspaceId, AUTO_ANALYZE_OWN_KEY, 'true');
    else if (autoAnalyzeOwnKey === false) await deleteWsSetting(workspaceId, AUTO_ANALYZE_OWN_KEY);

    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Settings update error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PUT /workspaces/:workspaceId/api-keys
// ============================================

/** The providers a workspace can store a key for, as the settings name them. */
const API_KEY_PROVIDERS = ['fal', 'openai', 'openrouter', 'elevenlabs', 'google_ai', 'anthropic', 'xai', 'berget', 'grunden', 'hedra'];

declareBody('PUT', '/workspaces/:workspaceId/api-keys', ['provider', 'apiKey']);
router.put('/workspaces/:workspaceId/api-keys', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const { provider, apiKey } = req.body;

    const admin = await verifyAdmin(workspaceId, req.user!.userId);
    if (!admin) {
      fail(res, 403, 'admin_required', 'Admin access required');
      return;
    }

    const unknown = unknownFieldsOf(req.body, ['provider', 'apiKey']);
    if (unknown.length) { failWith(res, 400, unknownFieldAnswer(unknown, ['provider', 'apiKey'])); return; }

    if (!API_KEY_PROVIDERS.includes(provider)) {
      fail(res, 400, 'invalid_request', `Invalid provider. Must be one of: ${API_KEY_PROVIDERS.join(', ')}`);
      return;
    }
    if (!providerOffered(keyProvider(provider) ?? provider)) { sendError(res, new ProviderNotOfferedError(keyProvider(provider) ?? provider)); return; }

    if (!apiKey || typeof apiKey !== 'string' || apiKey.trim().length < 8) {
      fail(res, 400, 'invalid_request', 'API key must be at least 8 characters');
      return;
    }

    // The stored form of an encrypted key is not a key (it would be read back as sealed).
    if (isSealed(apiKey.trim())) {
      fail(res, 400, 'invalid_request', 'That is not an API key: it is the stored form of an encrypted one');
      return;
    }

    await writeWorkspaceKey(workspaceId, provider, apiKey.trim());

    res.json({
      data: {
        provider,
        maskedKey: maskKey(apiKey.trim()),
      },
    });
  } catch (err) {
    // Never the error itself: a database error can quote the values of the statement it failed on.
    console.error('API key set error:', errorName(err));
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// DELETE /workspaces/:workspaceId/api-keys/:provider
//
// Takes the workspace's stored key for a provider away (the server's own key from its
// environment, if it has one, is then what the workspace's calls run on). Also the way out
// for a stored key that cannot be read any more. Owner or administrator.
// ============================================

router.delete('/workspaces/:workspaceId/api-keys/:provider', async (req, res) => {
  try {
    const { workspaceId, provider } = req.params;
    const admin = await verifyAdmin(workspaceId, req.user!.userId);
    if (!admin) {
      fail(res, 403, 'admin_required', 'Admin access required');
      return;
    }
    if (!API_KEY_PROVIDERS.includes(provider)) {
      fail(res, 400, 'invalid_request', `Invalid provider. Must be one of: ${API_KEY_PROVIDERS.join(', ')}`);
      return;
    }
    // A stored key of a provider this server does not offer is left as it is: not deleted, not changed.
    if (!providerOffered(keyProvider(provider) ?? provider)) { sendError(res, new ProviderNotOfferedError(keyProvider(provider) ?? provider)); return; }
    const removed = await removeWorkspaceKey(workspaceId, provider);
    if (!removed) {
      fail(res, 404, 'not_found', 'The workspace has no stored key for that provider', { what: 'api_key' });
      return;
    }
    res.json({ data: { provider, removed: true } });
  } catch (err) {
    console.error('API key remove error:', errorName(err));
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PUT /workspaces/:workspaceId/audio-consent
//
// Body `{ "allowed": true | false }`. True: the caller, an owner or admin, allows the Copilot
// to send a segment of a clip's sound to the cloud model named in the answer; stored with who
// and when. False withdraws it. Answers the new state (services/audio-consent.ts).
// ============================================

const putWorkspacesAudioConsentBody = z.object({ allowed: z.boolean() }).strict();
declareBody('PUT', '/workspaces/:workspaceId/audio-consent', putWorkspacesAudioConsentBody);
router.put('/workspaces/:workspaceId/audio-consent', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const body = putWorkspacesAudioConsentBody.safeParse(req.body);
    if (!body.success) {
      fail(res, 400, 'invalid_request', 'Send { "allowed": true } or { "allowed": false }');
      return;
    }

    const admin = await verifyAdmin(workspaceId, req.user!.userId);
    if (!admin) {
      fail(res, 403, 'admin_required', 'Admin access required');
      return;
    }

    await setAudioConsent(workspaceId, body.data.allowed ? req.user!.userId : null);
    res.json({ data: await audioConsentView(workspaceId) });
  } catch (err) {
    console.error('Audio consent error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /workspaces/:workspaceId/credits
// ============================================

router.get('/workspaces/:workspaceId/credits', async (req, res) => {
  try {
    const { workspaceId } = req.params;

    const member = await verifyMembership(workspaceId, req.user!.userId);
    if (!member) {
      noAccess(res); // the 404 of a workspace that does not exist
      return;
    }

    const credits = getCredits(workspaceId);
    // A member sees their OWN credits and costs; the owner and admins see everyone's.
    // `balance` is the workspace's pool, which every member draws from, so it is shown to all.
    const everyone = member.role === 'owner' || member.role === 'admin';
    const own = everyone ? undefined : eq(generationLog.userId, req.user!.userId);

    // Calculate used from generation_log cost totals
    const [costResult] = await db
      .select({
        totalCost: sql<number>`coalesce(sum(${generationLog.cost}), 0)`,
        unpriced: sql<number>`(count(*) filter (where ${generationLog.cost} is null and ${generationLog.status} = 'completed'))::int`,
        atMost: atMostRows(),
      })
      .from(generationLog)
      .where(and(eq(generationLog.workspaceId, workspaceId), own));

    const used = Number(costResult.totalCost);

    // Daily usage for last 7 days
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const dailyUsage = await db
      .select({
        date: sql<string>`to_char(${generationLog.createdAt}, 'YYYY-MM-DD')`,
        cost: sql<number>`coalesce(sum(${generationLog.cost}), 0)`,
        count: sql<number>`count(*)::int`,
        atMost: atMostRows(),
      })
      .from(generationLog)
      .where(
        and(
          eq(generationLog.workspaceId, workspaceId),
          sql`${generationLog.createdAt} >= ${sevenDaysAgo}`,
          own,
        ),
      )
      .groupBy(sql`to_char(${generationLog.createdAt}, 'YYYY-MM-DD')`)
      .orderBy(sql`to_char(${generationLog.createdAt}, 'YYYY-MM-DD')`);

    res.json({
      data: {
        balance: credits.balance,
        used,
        // Completed generations whose cost is not known: NOT in `used` (not counted as 0).
        unpricedGenerations: costResult.unpriced,
        // Rows whose cost is Flimmer's upper bound: `used` is "at most" (lib/cost-bound.ts).
        ...costBoundOf(costResult.atMost),
        dailyUsage: dailyUsage.map((d) => ({
          date: d.date,
          cost: Number(d.cost),
          count: d.count,
          ...costBoundOf(d.atMost),
        })),
        history: everyone ? credits.history : credits.history.filter((entry) => entry.userId === req.user!.userId),
        // Whose figures these are: `everyone` (owner/admin) or `own` (the caller's alone).
        scope: everyone ? 'everyone' : 'own',
      },
    });
  } catch (err) {
    console.error('Credits get error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /workspaces/:workspaceId/credits/allocate
// ============================================

declareBody('POST', '/workspaces/:workspaceId/credits/allocate', ['userId', 'amount']);
router.post('/workspaces/:workspaceId/credits/allocate', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const { userId, amount } = req.body;

    const admin = await verifyAdmin(workspaceId, req.user!.userId);
    if (!admin) {
      fail(res, 403, 'admin_required', 'Admin access required');
      return;
    }

    if (!userId || typeof userId !== 'string') {
      fail(res, 400, 'invalid_request', 'userId is required');
      return;
    }

    if (!amount || typeof amount !== 'number' || amount <= 0) {
      fail(res, 400, 'invalid_request', 'amount must be a positive number');
      return;
    }

    // Verify target user is a member
    const targetMember = await verifyMembership(workspaceId, userId);
    if (!targetMember) {
      fail(res, 400, 'invalid_request', 'Target user is not a workspace member');
      return;
    }

    const targetUser = await db.query.users.findFirst({
      where: eq(users.id, userId),
    });

    const credits = getCredits(workspaceId);

    const entry: CreditEntry = {
      id: crypto.randomUUID(),
      date: new Date().toISOString(),
      amount,
      description: `Allocated to ${targetUser?.name || 'Unknown'}`,
      userId,
      userName: targetUser?.name || 'Unknown',
    };

    credits.history.unshift(entry);

    res.json({ data: entry });
  } catch (err) {
    console.error('Credit allocate error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /workspaces/:workspaceId/costs/per-user
// Per-user cost breakdown from generation_log
// ============================================

router.get('/workspaces/:workspaceId/costs/per-user', async (req, res) => {
  try {
    const { workspaceId } = req.params;

    const member = await verifyMembership(workspaceId, req.user!.userId);
    if (!member) {
      noAccess(res); // the 404 of a workspace that does not exist
      return;
    }
    // What each person has spent is not for a reader (the policy refuses it first; this is
    // the route's own check), and the addresses are for administrators (lib/member-email.ts).
    if (member.role === 'viewer') { failWith(res, 403, refusal('workspace', member.role, 'write')); return; }
    const seesEmails = seesMemberEmails(member.role);
    // An editor sees their own row only; the owner and admins see everyone's.
    const own = member.role === 'owner' || member.role === 'admin' ? undefined : eq(generationLog.userId, req.user!.userId);

    // Per-user totals (all time)
    const perUser = await db
      .select({
        userId: generationLog.userId,
        userName: users.name,
        userEmail: users.email,
        totalCost: sql<number>`coalesce(sum(${generationLog.cost}), 0)`,
        unpriced: sql<number>`(count(*) filter (where ${generationLog.cost} is null and ${generationLog.status} = 'completed'))::int`,
        atMost: atMostRows(),
        totalGenerations: sql<number>`count(*)::int`,
      })
      .from(generationLog)
      .innerJoin(users, eq(generationLog.userId, users.id))
      .where(and(eq(generationLog.workspaceId, workspaceId), own))
      .groupBy(generationLog.userId, users.name, users.email)
      .orderBy(sql`coalesce(sum(${generationLog.cost}), 0) desc`);

    // Per-user per-model breakdown
    const perUserModel = await db
      .select({
        userId: generationLog.userId,
        model: generationLog.model,
        provider: generationLog.provider,
        totalCost: sql<number>`coalesce(sum(${generationLog.cost}), 0)`,
        count: sql<number>`count(*)::int`,
        atMost: atMostRows(),
      })
      .from(generationLog)
      .where(and(eq(generationLog.workspaceId, workspaceId), own))
      .groupBy(generationLog.userId, generationLog.model, generationLog.provider)
      .orderBy(sql`coalesce(sum(${generationLog.cost}), 0) desc`);

    // Per-user daily usage (last 30 days)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const perUserDaily = await db
      .select({
        userId: generationLog.userId,
        date: sql<string>`to_char(${generationLog.createdAt}, 'YYYY-MM-DD')`,
        cost: sql<number>`coalesce(sum(${generationLog.cost}), 0)`,
        count: sql<number>`count(*)::int`,
        atMost: atMostRows(),
      })
      .from(generationLog)
      .where(
        and(
          eq(generationLog.workspaceId, workspaceId),
          sql`${generationLog.createdAt} >= ${thirtyDaysAgo}`,
          own,
        ),
      )
      .groupBy(generationLog.userId, sql`to_char(${generationLog.createdAt}, 'YYYY-MM-DD')`)
      .orderBy(sql`to_char(${generationLog.createdAt}, 'YYYY-MM-DD')`);

    res.json({
      data: {
        users: perUser.map((u) => ({
          userId: u.userId,
          userName: u.userName,
          userEmail: emailFor(seesEmails, req.user!.userId, u.userId, u.userEmail),
          totalCost: Number(u.totalCost),
          totalGenerations: u.totalGenerations,
          unpricedGenerations: u.unpriced,
          ...costBoundOf(u.atMost),
          models: perUserModel
            .filter((m) => m.userId === u.userId)
            .map((m) => ({
              model: m.model,
              provider: m.provider,
              cost: Number(m.totalCost),
              count: m.count,
              ...costBoundOf(m.atMost),
            })),
        })),
        dailyByUser: perUserDaily.map((d) => ({
          userId: d.userId,
          date: d.date,
          cost: Number(d.cost),
          count: d.count,
          ...costBoundOf(d.atMost),
        })),
      },
    });
  } catch (err) {
    console.error('Per-user costs error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// GET /workspaces/:workspaceId/models/discover
// Fetch available models from all configured providers
// ============================================

router.get('/workspaces/:workspaceId/models/discover', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const { type, search, provider } = req.query;

    // This workspace's keys (its own, else the server's): services/workspace-keys.ts.
    const keys = await workspaceKeys(workspaceId);
    const apiKeys: Record<string, string> = {
      openrouter: keys.openrouter, openai: keys.openai, fal: keys.fal,
      anthropic: keys.anthropic, xai: keys.xai, google: keys.google, berget: keys.berget, grunden: keys.grunden,
    };

    // Check cache. The cache remembers which keys its list was made with as a digest, never
    // the keys themselves: nothing at module level holds a workspace's key.
    const cacheKey = createHash('sha256').update(JSON.stringify(apiKeys)).digest('hex');
    if (discoveryCache && discoveryCache.keys === cacheKey && Date.now() - discoveryCache.timestamp < DISCOVERY_CACHE_TTL && !search) {
      let models = discoveryCache.models;
      if (type) models = models.filter((m) => m.type === type);
      if (provider) models = models.filter((m) => m.provider === provider);
      res.json({ data: models });
      return;
    }

    const models = await discoverModels(apiKeys, {
      type: type as DiscoveredModel['type'],
      search: search as string,
      providers: provider ? [provider as string] : undefined,
    });

    // Update cache (only for unfiltered results)
    if (!search && !type && !provider) {
      discoveryCache = { models, timestamp: Date.now(), keys: cacheKey };
    }

    res.json({ data: models });
  } catch (err) {
    console.error('Model discovery error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// GET /workspaces/:workspaceId/models/enabled
// Get the list of enabled model IDs for this workspace
// ============================================

router.get('/workspaces/:workspaceId/models/enabled', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const modelIds = await getWsEnabledModels(workspaceId);
    // Sync to in-memory store
    enabledModelsStore.set(workspaceId, new Set(modelIds));
    res.json({ data: modelIds });
  } catch (err) {
    console.error('Get enabled models error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PUT /workspaces/:workspaceId/models/enabled
// Set which models are enabled for this workspace
// ============================================

declareBody('PUT', '/workspaces/:workspaceId/models/enabled', ['modelIds']);
router.put('/workspaces/:workspaceId/models/enabled', async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const { modelIds } = req.body;

    const admin = await verifyAdmin(workspaceId, req.user!.userId);
    if (!admin) {
      fail(res, 403, 'admin_required', 'Admin access required');
      return;
    }

    const unknown = unknownFieldsOf(req.body, ['modelIds']);
    if (unknown.length) { failWith(res, 400, unknownFieldAnswer(unknown, ['modelIds'])); return; }

    if (!Array.isArray(modelIds)) {
      fail(res, 400, 'invalid_request', 'modelIds must be an array of strings');
      return;
    }

    await setWsEnabledModels(workspaceId, modelIds);
    res.json({ data: { enabled: modelIds } });
  } catch (err) {
    console.error('Enable models error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// PATCH /workspaces/:workspaceId/members/:memberId/role
// ============================================

const patchWorkspacesMembersRoleBody = z.object({
  role: z.enum(['admin', 'editor', 'viewer']),
});
declareBody('PATCH', '/workspaces/:workspaceId/members/:memberId/role', patchWorkspacesMembersRoleBody);
router.patch('/workspaces/:workspaceId/members/:memberId/role', async (req, res) => {
  try {
    const { workspaceId, memberId } = req.params;

    // Only owners/admins can change roles
    const admin = await verifyAdmin(workspaceId, req.user!.userId);
    if (!admin) {
      fail(res, 403, 'admin_required', 'Admin or owner access required');
      return;
    }

    const { role } = patchWorkspacesMembersRoleBody.parse(req.body);

    // Can't change the owner's role
    // Scope to this workspace: admins of one workspace can't change roles in another.
    const targetMember = await db.query.workspaceMembers.findFirst({
      where: and(eq(workspaceMembers.id, memberId), eq(workspaceMembers.workspaceId, workspaceId)),
    });
    if (!targetMember) {
      fail(res, 404, 'not_found', 'Member not found', { what: 'member' });
      return;
    }
    if (targetMember.role === 'owner') {
      fail(res, 400, 'owner_role_fixed', 'Cannot change the owner role');
      return;
    }

    const [updated] = await db.update(workspaceMembers)
      .set({ role })
      .where(eq(workspaceMembers.id, memberId))
      .returning();

    res.json({ data: updated });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Update member role error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /workspaces/:workspaceId/members — invite a member by email
// ============================================

const postWorkspacesMembersBody = z.object({
  email: z.string().email(),
  role: z.enum(['admin', 'editor', 'viewer']).default('editor'),
});
declareBody('POST', '/workspaces/:workspaceId/members', postWorkspacesMembersBody);
router.post('/workspaces/:workspaceId/members', async (req, res) => {
  try {
    const { workspaceId } = req.params;

    // Only owners/admins can invite members
    const admin = await verifyAdmin(workspaceId, req.user!.userId);
    if (!admin) {
      fail(res, 403, 'admin_required', 'Admin or owner access required');
      return;
    }

    const { email, role } = postWorkspacesMembersBody.parse(req.body);

    // Find the user by email
    const targetUser = await db.query.users.findFirst({
      where: eq(users.email, email.toLowerCase().trim()),
    });
    if (!targetUser) {
      fail(res, 404, 'no_such_user', `No user found with email "${email}"`);
      return;
    }

    // Check not already a member
    const existing = await db.query.workspaceMembers.findFirst({
      where: and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, targetUser.id),
      ),
    });
    if (existing) {
      fail(res, 409, 'already_member', 'User is already a workspace member');
      return;
    }

    const [inserted] = await db.insert(workspaceMembers).values({
      workspaceId,
      userId: targetUser.id,
      role,
    }).returning();

    res.status(201).json({
      data: {
        id: inserted.id,
        userId: targetUser.id,
        role: inserted.role,
        createdAt: inserted.createdAt,
        userName: targetUser.name,
        userEmail: targetUser.email,
        userAvatar: targetUser.avatarUrl,
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      failWith(res, 400, validationAnswer(err));
      return;
    }
    console.error('Invite member error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;
