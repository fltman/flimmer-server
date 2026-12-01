/**
 * Consent to send sound to a cloud model.
 *
 * The Copilot's listening tool (`analyze_audio`, services/audio-analysis.ts) is the one place
 * where a clip's sound leaves this process as sound: a segment of it goes to a language model
 * that answers in text. That happens only in a workspace where an owner or admin has been
 * shown where the sound goes and has said yes.
 *
 * WHERE IT IS STORED. One row in `workspace_settings` (the table the workspace's other
 * settings are in; no schema change): key `consent:audio_cloud`, value
 * `{"userId":"<who said yes>","at":"<ISO time>"}`. No row means not allowed, which is what
 * every workspace has until someone says yes. Withdrawing removes the row. The same in server
 * mode (PostgreSQL) and in local mode (the embedded database).
 *
 * WHO. Giving and withdrawing are workspace administration (owner/admin), like the workspace's
 * other settings: `PUT /workspaces/:workspaceId/audio-consent`. Any member can read the state
 * (`GET /workspaces/:workspaceId/settings`, field `audioCloudConsent`).
 *
 * The destination is named here once, and the tool sends to exactly this (through the common
 * text interface, services/llm.ts, on OpenRouter's own host).
 */
import { and, eq } from 'drizzle-orm';
import { modelWithRole } from '../lib/model-registry.js';
import { db } from '../db/index.js';
import { users, workspaceSettings } from '../db/schema.js';
import { STANDALONE } from '../lib/runtime.js';

/** Where the listening tool sends a segment: the service, and the model's provider behind it. */
export const AUDIO_ANALYSIS_DESTINATION = {
  service: 'OpenRouter',
  model: modelWithRole('listening', 'openrouter').id,   // the register's listening model
  modelProvider: 'Google',
} as const;

export const AUDIO_CONSENT_KEY = 'consent:audio_cloud';

/**
 * Whose key pays for the listening: the server's own environment key (workspace-keys.ts,
 * rule 3). On a server that is the server owner's; in local mode it is the user's own key,
 * which the Flimmer app passes at launch.
 */
export type AudioPayer = 'server' | 'own_key';
export const audioPayer = (): AudioPayer => (STANDALONE ? 'own_key' : 'server');

/** What a client is told about the consent: the state, and what saying yes means. */
export interface AudioConsentView {
  allowed: boolean;
  /** The name of who allowed it, and when (ISO); null when not allowed. */
  grantedBy: string | null;
  grantedAt: string | null;
  service: string;
  model: string;
  modelProvider: string;
  paidBy: AudioPayer;
}

interface Stored { userId: string; at: string }

async function stored(workspaceId: string): Promise<Stored | null> {
  const row = await db.query.workspaceSettings.findFirst({
    where: and(eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.key, AUDIO_CONSENT_KEY)),
  });
  if (!row) return null;
  try {
    const value = JSON.parse(row.value) as Partial<Stored>;
    // Anything that is not a complete record of who and when is not a yes.
    if (typeof value?.userId === 'string' && value.userId && typeof value.at === 'string' && value.at) {
      return { userId: value.userId, at: value.at };
    }
  } catch { /* not a record: not allowed */ }
  return null;
}

/** True only when someone has said yes for this workspace and it has not been withdrawn. */
export async function audioConsentAllowed(workspaceId: string): Promise<boolean> {
  return (await stored(workspaceId)) !== null;
}

export async function audioConsentView(workspaceId: string): Promise<AudioConsentView> {
  const record = await stored(workspaceId);
  let grantedBy: string | null = null;
  if (record) {
    const user = await db.query.users.findFirst({ where: eq(users.id, record.userId), columns: { name: true, email: true } });
    grantedBy = user?.name || user?.email || null;
  }
  return {
    allowed: record !== null,
    grantedBy,
    grantedAt: record?.at ?? null,
    service: AUDIO_ANALYSIS_DESTINATION.service,
    model: AUDIO_ANALYSIS_DESTINATION.model,
    modelProvider: AUDIO_ANALYSIS_DESTINATION.modelProvider,
    paidBy: audioPayer(),
  };
}

/** `userId` said yes (stored with the time), or, with null, the consent is withdrawn. */
export async function setAudioConsent(workspaceId: string, userId: string | null): Promise<void> {
  await db.delete(workspaceSettings).where(and(
    eq(workspaceSettings.workspaceId, workspaceId), eq(workspaceSettings.key, AUDIO_CONSENT_KEY),
  ));
  if (userId) {
    const value: Stored = { userId, at: new Date().toISOString() };
    await db.insert(workspaceSettings).values({ workspaceId, key: AUDIO_CONSENT_KEY, value: JSON.stringify(value) });
  }
}
