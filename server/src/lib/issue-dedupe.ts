/**
 * Turns raw LLM output for continuity checks and change propagation into rows to insert,
 * dropping anything already on record so re-running an analysis doesn't pile up duplicates.
 * Pure (no DB, no LLM), unit-tested in test/issue-dedupe.test.ts.
 *
 * An item counts as already on record when an existing row with the same natural key is still
 * open/pending/reviewed or was dismissed (the user said it isn't a problem). Resolved continuity
 * issues and applied change events don't block a new identical item.
 */

const CONTINUITY_TYPES = ['costume', 'prop', 'location', 'timeline', 'custom'] as const;
const SEVERITIES = ['error', 'warning', 'info'] as const;
const ENTITY_TYPES = ['character', 'location', 'prop'] as const;
const CHANGE_TYPES = ['created', 'updated', 'deleted'] as const;

type ContinuityType = typeof CONTINUITY_TYPES[number];
type Severity = typeof SEVERITIES[number];
type EntityType = typeof ENTITY_TYPES[number];
type ChangeType = typeof CHANGE_TYPES[number];

const oneOf = <T extends string>(values: readonly T[], v: unknown): T | undefined =>
  typeof v === 'string' && (values as readonly string[]).includes(v) ? (v as T) : undefined;

/** Case- and whitespace-insensitive text for comparing descriptions/summaries. */
export function normalizeText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

// MARK: - Continuity issues

export interface ContinuityIssueRow {
  type: ContinuityType;
  severity: Severity;
  description: string;
  sceneIds: string[];
  entityType: EntityType | null;
  entityId: string | null;
}

export interface ExistingContinuityIssue {
  type: string;
  description: string;
  sceneIds: string[] | null;
  entityType: string | null;
  entityId: string | null;
  status: string;
}

export function continuityKey(i: { type: string; description: string; entityType: string | null; entityId: string | null; sceneIds: string[] | null }): string {
  return JSON.stringify([
    i.type, i.entityType ?? null, i.entityId ?? null,
    [...new Set(i.sceneIds ?? [])].sort(), normalizeText(i.description),
  ]);
}

export interface ContinuityContext {
  existing: ExistingContinuityIssue[];
  /** Lower-cased entity name → id, per entity type, for the project. */
  entityIds: Record<EntityType, Map<string, string>>;
  /** Scene ids of the project; ids outside it are dropped. */
  projectSceneIds: Set<string>;
}

export function planContinuityIssues(raw: unknown, ctx: ContinuityContext): ContinuityIssueRow[] {
  const seen = new Set(
    ctx.existing.filter((e) => e.status === 'open' || e.status === 'dismissed').map(continuityKey),
  );
  const out: ContinuityIssueRow[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const description = typeof r.description === 'string' ? r.description.trim() : '';
    if (!description) continue;
    const entityType = oneOf(ENTITY_TYPES, r.entityType) ?? null;
    const entityName = typeof r.entityName === 'string' ? r.entityName.trim().toLowerCase() : '';
    const entityId = entityType && entityName ? ctx.entityIds[entityType].get(entityName) ?? null : null;
    const sceneIds = Array.isArray(r.sceneIds)
      ? [...new Set(r.sceneIds.filter((id): id is string => typeof id === 'string' && ctx.projectSceneIds.has(id)))]
      : [];
    const row: ContinuityIssueRow = {
      type: oneOf(CONTINUITY_TYPES, r.type) ?? 'custom',
      severity: oneOf(SEVERITIES, r.severity) ?? 'warning',
      description,
      sceneIds,
      entityType,
      entityId,
    };
    const key = continuityKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

// MARK: - Change events

export interface AffectedEntity { type: string; id: string; name: string }

export interface ChangeEventRow {
  changeType: ChangeType;
  changeSummary: string;
  affectedEntities: AffectedEntity[];
}

export interface ExistingChangeEvent {
  sourceType: string;
  sourceId: string;
  changeType: string;
  changeSummary: string;
  propagationStatus: string;
}

export function changeKey(sourceType: string, sourceId: string, changeType: string, summary: string): string {
  return JSON.stringify([sourceType, sourceId, changeType, normalizeText(summary)]);
}

export function planChangeEvents(
  raw: unknown,
  source: { sourceType: string; sourceId: string },
  existing: ExistingChangeEvent[],
): ChangeEventRow[] {
  const seen = new Set(existing
    .filter((e) => e.propagationStatus !== 'applied')
    .map((e) => changeKey(e.sourceType, e.sourceId, e.changeType, e.changeSummary)));
  const out: ChangeEventRow[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const changeType = oneOf(CHANGE_TYPES, r.changeType) ?? 'updated';
    const changeSummary = typeof r.changeSummary === 'string' && r.changeSummary.trim()
      ? r.changeSummary.trim() : 'Unspecified change';
    const affectedEntities = (Array.isArray(r.affectedEntities) ? r.affectedEntities : [])
      .filter((e): e is AffectedEntity => !!e && typeof e === 'object'
        && typeof e.type === 'string' && typeof e.id === 'string' && typeof e.name === 'string')
      .map(({ type, id, name }) => ({ type, id, name }));
    const key = changeKey(source.sourceType, source.sourceId, changeType, changeSummary);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ changeType, changeSummary, affectedEntities });
  }
  return out;
}
