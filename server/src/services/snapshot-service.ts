import { db } from '../db/index.js';
import { eq, inArray } from 'drizzle-orm';
import {
  stories, scenes, shots, clips, takes, assets, assetTags, audioTracks,
  characters, locations, props, entityStates,
  canvasObjects, comments,
  moodBoards, styleReferences,
  scripts, scriptVersions, scriptBranches, scriptStash, scriptComments, scriptBreakdowns,
  sceneCharacters, sceneLocations, sceneProps,
  continuityIssues, crewMembers,
  shootDays, shootDayScenes, callSheets, callSheetEntries,
  changeEvents, scoutReports, radioPlays, animatics,
  projectMembers, projectSnapshots,
  generationLog,
} from '../db/schema.js';

// ============================================
// Collect all project data into a snapshot blob
// ============================================

export async function collectProjectSnapshot(projectId: string): Promise<{
  data: Record<string, unknown[]>;
  dataSize: number;
  tableRowCounts: Record<string, number>;
}> {
  // Tier 1: tables with direct projectId
  const [
    storiesData, charactersData, locationsData, propsData, assetsData,
    canvasData, moodBoardsData, styleRefsData,
    scriptsData, breakdownsData,
    continuityData, crewData, shootDaysData, callSheetsData,
    changeEventsData, scoutReportsData, radioPlaysData, animaticsData,
    membersData,
  ] = await Promise.all([
    // stories-scope: snapshot (a snapshot is a full backup: what is in the trash keeps its
    // deleted_at and deleted_with, so after a restore it is still there and still restorable)
    db.select().from(stories).where(eq(stories.projectId, projectId)),
    db.select().from(characters).where(eq(characters.projectId, projectId)),
    db.select().from(locations).where(eq(locations.projectId, projectId)),
    db.select().from(props).where(eq(props.projectId, projectId)),
    // assets-scope: snapshot (trashed assets are backed up with their deleted_at)
    db.select().from(assets).where(eq(assets.projectId, projectId)),
    db.select().from(canvasObjects).where(eq(canvasObjects.projectId, projectId)),
    db.select().from(moodBoards).where(eq(moodBoards.projectId, projectId)),
    db.select().from(styleReferences).where(eq(styleReferences.projectId, projectId)),
    db.select().from(scripts).where(eq(scripts.projectId, projectId)),
    db.select().from(scriptBreakdowns).where(eq(scriptBreakdowns.projectId, projectId)),
    db.select().from(continuityIssues).where(eq(continuityIssues.projectId, projectId)),
    db.select().from(crewMembers).where(eq(crewMembers.projectId, projectId)),
    db.select().from(shootDays).where(eq(shootDays.projectId, projectId)),
    db.select().from(callSheets).where(eq(callSheets.projectId, projectId)),
    db.select().from(changeEvents).where(eq(changeEvents.projectId, projectId)),
    db.select().from(scoutReports).where(eq(scoutReports.projectId, projectId)),
    db.select().from(radioPlays).where(eq(radioPlays.projectId, projectId)),
    db.select().from(animatics).where(eq(animatics.projectId, projectId)),
    db.select().from(projectMembers).where(eq(projectMembers.projectId, projectId)),
  ]);

  // Tier 2: via storyIds
  const storyIds = storiesData.map(s => s.id);
  const scenesData = storyIds.length > 0
    // scenes-scope: snapshot (as the stories)
    ? await db.select().from(scenes).where(inArray(scenes.storyId, storyIds))
    : [];

  // Tier 3: via sceneIds
  const sceneIds = scenesData.map(s => s.id);
  const [shotsData, sceneCharsData, sceneLocsData, scenePropsData, shootDayScenesData] = sceneIds.length > 0
    ? await Promise.all([
        // shots-scope: snapshot (a snapshot is a full backup: deleted shots keep their deleted_at,
        // so after a restore they are still deleted and can still be restored)
        db.select().from(shots).where(inArray(shots.sceneId, sceneIds)),
        db.select().from(sceneCharacters).where(inArray(sceneCharacters.sceneId, sceneIds)),
        db.select().from(sceneLocations).where(inArray(sceneLocations.sceneId, sceneIds)),
        db.select().from(sceneProps).where(inArray(sceneProps.sceneId, sceneIds)),
        db.select().from(shootDayScenes).where(inArray(shootDayScenes.sceneId, sceneIds)),
      ])
    : [[], [], [], [], []];

  // Tier 4: via shotIds
  const shotIds = shotsData.map(s => s.id);
  const [takesData, clipsData] = shotIds.length > 0
    ? await Promise.all([
        db.select().from(takes).where(inArray(takes.shotId, shotIds)),
        db.select().from(clips).where(inArray(clips.shotId, shotIds)),
      ])
    : [[], []];

  // Tier 5: via other IDs
  const scriptIds = scriptsData.map(s => s.id);
  const assetIds = assetsData.map(a => a.id);
  const callSheetIds = callSheetsData.map(c => c.id);
  const entityIds = [
    ...charactersData.map(c => c.id),
    ...locationsData.map(l => l.id),
    ...propsData.map(p => p.id),
  ];

  const [
    scriptVersionsData, scriptBranchesData, scriptCommentsData, scriptStashData,
    entityStatesData, callSheetEntriesData, assetTagsData, commentsData,
  ] = await Promise.all([
    scriptIds.length > 0 ? db.select().from(scriptVersions).where(inArray(scriptVersions.scriptId, scriptIds)) : Promise.resolve([]),
    scriptIds.length > 0 ? db.select().from(scriptBranches).where(inArray(scriptBranches.scriptId, scriptIds)) : Promise.resolve([]),
    scriptIds.length > 0 ? db.select().from(scriptComments).where(inArray(scriptComments.scriptId, scriptIds)) : Promise.resolve([]),
    scriptIds.length > 0 ? db.select().from(scriptStash).where(inArray(scriptStash.scriptId, scriptIds)) : Promise.resolve([]),
    entityIds.length > 0 ? db.select().from(entityStates).where(inArray(entityStates.entityId, entityIds)) : Promise.resolve([]),
    callSheetIds.length > 0 ? db.select().from(callSheetEntries).where(inArray(callSheetEntries.callSheetId, callSheetIds)) : Promise.resolve([]),
    assetIds.length > 0 ? db.select().from(assetTags).where(inArray(assetTags.assetId, assetIds)) : Promise.resolve([]),
    // Comments link via targetId to assets, shots, or scenes
    (() => {
      const allTargetIds = [...assetIds, ...shotIds, ...sceneIds];
      return allTargetIds.length > 0
        ? db.select().from(comments).where(inArray(comments.targetId, allTargetIds))
        : Promise.resolve([]);
    })(),
  ]);

  const snapshotData: Record<string, unknown[]> = {
    stories: storiesData,
    scenes: scenesData,
    shots: shotsData,
    clips: clipsData,
    takes: takesData,
    assets: assetsData,
    assetTags: assetTagsData,
    characters: charactersData,
    locations: locationsData,
    props: propsData,
    entityStates: entityStatesData,
    canvasObjects: canvasData,
    comments: commentsData,
    moodBoards: moodBoardsData,
    styleReferences: styleRefsData,
    scripts: scriptsData,
    scriptVersions: scriptVersionsData,
    scriptBranches: scriptBranchesData,
    scriptStash: scriptStashData,
    scriptComments: scriptCommentsData,
    scriptBreakdowns: breakdownsData,
    sceneCharacters: sceneCharsData,
    sceneLocations: sceneLocsData,
    sceneProps: scenePropsData,
    continuityIssues: continuityData,
    crewMembers: crewData,
    shootDays: shootDaysData,
    shootDayScenes: shootDayScenesData,
    callSheets: callSheetsData,
    callSheetEntries: callSheetEntriesData,
    changeEvents: changeEventsData,
    scoutReports: scoutReportsData,
    radioPlays: radioPlaysData,
    animatics: animaticsData,
    projectMembers: membersData,
  };

  const jsonStr = JSON.stringify(snapshotData);
  const tableRowCounts: Record<string, number> = {};
  for (const [key, arr] of Object.entries(snapshotData)) {
    if (arr.length > 0) tableRowCounts[key] = arr.length;
  }

  return {
    data: snapshotData,
    dataSize: Buffer.byteLength(jsonStr, 'utf-8'),
    tableRowCounts,
  };
}

// ============================================
// Restore project data from a snapshot
// ============================================

// Mapping from snapshot key → drizzle table object
const TABLE_MAP = {
  callSheetEntries, shootDayScenes, takes, clips, comments, assetTags,
  scriptComments, scriptStash, scriptVersions, scriptBranches,
  sceneCharacters, sceneLocations, sceneProps, entityStates,
  shots, scenes, callSheets, shootDays, scriptBreakdowns, scripts,
  animatics, radioPlays, scoutReports, changeEvents,
  continuityIssues, crewMembers, canvasObjects, styleReferences, moodBoards,
  stories, assets, characters, locations, props,
} as const;

// Delete order: children first
// Project membership is deliberately not restored: a restore must never change who has access.
const DELETE_ORDER: (keyof typeof TABLE_MAP)[] = [
  'callSheetEntries', 'shootDayScenes', 'takes', 'clips', 'comments', 'assetTags',
  'scriptComments', 'scriptStash', 'scriptVersions', 'scriptBranches',
  'sceneCharacters', 'sceneLocations', 'sceneProps', 'entityStates',
  'shots', 'scenes',
  'callSheets', 'shootDays', 'scriptBreakdowns', 'scripts',
  'animatics', 'radioPlays', 'scoutReports', 'changeEvents',
  'continuityIssues', 'crewMembers', 'canvasObjects', 'styleReferences', 'moodBoards',
  'stories', 'assets', 'characters', 'locations', 'props',
];

// Insert order: parents first (reverse of delete)
const INSERT_ORDER = [...DELETE_ORDER].reverse();

// Column that links to projectId for each table (used for delete WHERE clause)
function getProjectFilter(tableName: keyof typeof TABLE_MAP, projectId: string) {
  const table = TABLE_MAP[tableName];
  // All tables either have projectId directly or will be deleted via cascade from parent deletes.
  // For safety we delete by projectId where available, or rely on cascade.
  if ('projectId' in table) {
    return eq((table as any).projectId, projectId);
  }
  // For junction/child tables without projectId, we need to delete via parent IDs.
  // But since we delete children first and parents after, this is handled by the
  // snapshot data itself — we simply delete everything that belongs to this project.
  return undefined;
}

const BATCH_SIZE = 500;

export async function restoreProjectSnapshot(
  projectId: string,
  snapshotData: Record<string, unknown[]>,
  userId: string,
): Promise<void> {
  // 1. Create a pre-restore backup snapshot
  const backup = await collectProjectSnapshot(projectId);
  await db.insert(projectSnapshots).values({
    projectId,
    name: `Before restore (auto-backup)`,
    data: backup.data,
    dataSize: backup.dataSize,
    tableRowCounts: backup.tableRowCounts,
    isAutomatic: true,
    createdById: userId,
  });

  // 2–5 run in one transaction so a failure can't leave the project half-deleted.
  await db.transaction(async (tx) => {
    // 2. Collect IDs we need for child-table deletes
    // stories-scope: restore (every row is replaced, the ones in the trash included)
    const currentStories = await tx.select({ id: stories.id }).from(stories).where(eq(stories.projectId, projectId));
    const storyIds = currentStories.map(s => s.id);
    const currentScenes = storyIds.length > 0
      // scenes-scope: restore (every row is replaced, the ones in the trash included)
      ? await tx.select({ id: scenes.id }).from(scenes).where(inArray(scenes.storyId, storyIds))
      : [];
    const sceneIds = currentScenes.map(s => s.id);
    const currentShots = sceneIds.length > 0
      // shots-scope: restore (every shot row is replaced, deleted ones included)
      ? await tx.select({ id: shots.id }).from(shots).where(inArray(shots.sceneId, sceneIds))
      : [];
    const shotIds = currentShots.map(s => s.id);
    const currentScripts = await tx.select({ id: scripts.id }).from(scripts).where(eq(scripts.projectId, projectId));
    const scriptIds = currentScripts.map(s => s.id);
    // assets-scope: snapshot (every asset row of the project is replaced, trashed ones included)
    const currentAssets = await tx.select({ id: assets.id }).from(assets).where(eq(assets.projectId, projectId));
    const assetIds = currentAssets.map(a => a.id);
    const currentCallSheets = await tx.select({ id: callSheets.id }).from(callSheets).where(eq(callSheets.projectId, projectId));
    const callSheetIds = currentCallSheets.map(c => c.id);
    const currentShootDays = await tx.select({ id: shootDays.id }).from(shootDays).where(eq(shootDays.projectId, projectId));
    const shootDayIds = currentShootDays.map(d => d.id);

    // 3. Nullify FK references from tables outside the snapshot
    // generation_log.styleReferenceId → style_references (no cascade)
    await tx.update(generationLog)
      .set({ styleReferenceId: null })
      .where(eq(generationLog.projectId, projectId));

    // Audio tracks aren't part of snapshots but may point at scenes/shots: unlink them now and
    // relink after the restore where the scene/shot still exists.
    // The shot a clip followed before its shot was deleted is kept the same way.
    const audioLinks = await tx.select({
      id: audioTracks.id, sceneId: audioTracks.sceneId, linkedShotId: audioTracks.linkedShotId,
      unlinkedFromShotId: audioTracks.unlinkedFromShotId,
    })
      .from(audioTracks).where(eq(audioTracks.projectId, projectId));
    if (audioLinks.length > 0) {
      await tx.update(audioTracks).set({ sceneId: null, linkedShotId: null, unlinkedFromShotId: null })
        .where(eq(audioTracks.projectId, projectId));
    }

    // 4. Delete all current data (children first)
    for (const tableName of DELETE_ORDER) {
      const table = TABLE_MAP[tableName];
      const filter = getProjectFilter(tableName, projectId);
      if (filter) {
        await tx.delete(table).where(filter);
        continue;
      }
      // Tables without projectId — delete by parent FK
      switch (tableName) {
        case 'takes':
          if (shotIds.length > 0) await tx.delete(takes).where(inArray(takes.shotId, shotIds));
          break;
        case 'clips':
          if (shotIds.length > 0) await tx.delete(clips).where(inArray(clips.shotId, shotIds));
          break;
        case 'shots':
          if (sceneIds.length > 0) await tx.delete(shots).where(inArray(shots.sceneId, sceneIds));
          break;
        case 'scenes':
          if (storyIds.length > 0) await tx.delete(scenes).where(inArray(scenes.storyId, storyIds));
          break;
        case 'sceneCharacters':
          if (sceneIds.length > 0) await tx.delete(sceneCharacters).where(inArray(sceneCharacters.sceneId, sceneIds));
          break;
        case 'sceneLocations':
          if (sceneIds.length > 0) await tx.delete(sceneLocations).where(inArray(sceneLocations.sceneId, sceneIds));
          break;
        case 'sceneProps':
          if (sceneIds.length > 0) await tx.delete(sceneProps).where(inArray(sceneProps.sceneId, sceneIds));
          break;
        case 'shootDayScenes':
          if (sceneIds.length > 0) await tx.delete(shootDayScenes).where(inArray(shootDayScenes.sceneId, sceneIds));
          break;
        case 'scriptVersions':
          if (scriptIds.length > 0) await tx.delete(scriptVersions).where(inArray(scriptVersions.scriptId, scriptIds));
          break;
        case 'scriptBranches':
          if (scriptIds.length > 0) await tx.delete(scriptBranches).where(inArray(scriptBranches.scriptId, scriptIds));
          break;
        case 'scriptComments':
          if (scriptIds.length > 0) await tx.delete(scriptComments).where(inArray(scriptComments.scriptId, scriptIds));
          break;
        case 'scriptStash':
          if (scriptIds.length > 0) await tx.delete(scriptStash).where(inArray(scriptStash.scriptId, scriptIds));
          break;
        case 'assetTags':
          if (assetIds.length > 0) await tx.delete(assetTags).where(inArray(assetTags.assetId, assetIds));
          break;
        case 'entityStates':
          // entityStates link to characters/locations/props via entityId
          const entityIds = [
            ...(await tx.select({ id: characters.id }).from(characters).where(eq(characters.projectId, projectId))).map(c => c.id),
            ...(await tx.select({ id: locations.id }).from(locations).where(eq(locations.projectId, projectId))).map(l => l.id),
            ...(await tx.select({ id: props.id }).from(props).where(eq(props.projectId, projectId))).map(p => p.id),
          ];
          if (entityIds.length > 0) await tx.delete(entityStates).where(inArray(entityStates.entityId, entityIds));
          break;
        case 'callSheetEntries':
          if (callSheetIds.length > 0) await tx.delete(callSheetEntries).where(inArray(callSheetEntries.callSheetId, callSheetIds));
          break;
        case 'comments': {
          // Comments link via targetId to assets, shots, or scenes
          const allTargetIds = [...assetIds, ...shotIds, ...sceneIds];
          if (allTargetIds.length > 0) await tx.delete(comments).where(inArray(comments.targetId, allTargetIds));
          break;
        }
        default:
          break;
      }
    }

    // 5. Insert snapshot data (parents first)
    for (const tableName of INSERT_ORDER) {
      const rows = snapshotData[tableName] as Record<string, unknown>[] | undefined;
      if (!rows || rows.length === 0) continue;

      const table = TABLE_MAP[tableName];
      // Convert ISO date strings back to Date objects (JSONB serializes Date → string)
      const fixedRows = rows.map(row => {
        const fixed: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(row as Record<string, unknown>)) {
          if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(val)) {
            fixed[key] = new Date(val);
          } else {
            fixed[key] = val;
          }
        }
        return fixed;
      });
      // Insert in batches
      for (let i = 0; i < fixedRows.length; i += BATCH_SIZE) {
        const batch = fixedRows.slice(i, i + BATCH_SIZE);
        await tx.insert(table).values(batch as any);
      }
    }

    // 6. Relink audio tracks to scenes/shots that exist after the restore.
    const restoredScenes = new Set(((snapshotData.scenes ?? []) as Array<{ id: string }>).map((r) => r.id));
    const restoredShots = new Set(((snapshotData.shots ?? []) as Array<{ id: string }>).map((r) => r.id));
    for (const link of audioLinks) {
      const sceneId = link.sceneId && restoredScenes.has(link.sceneId) ? link.sceneId : null;
      const linkedShotId = link.linkedShotId && restoredShots.has(link.linkedShotId) ? link.linkedShotId : null;
      const unlinkedFromShotId = link.unlinkedFromShotId && restoredShots.has(link.unlinkedFromShotId)
        ? link.unlinkedFromShotId : null;
      if (sceneId || linkedShotId || unlinkedFromShotId) {
        await tx.update(audioTracks).set({ sceneId, linkedShotId, unlinkedFromShotId }).where(eq(audioTracks.id, link.id));
      }
    }
  });
}
