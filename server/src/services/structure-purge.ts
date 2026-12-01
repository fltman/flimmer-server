/**
 * Purging the structure trash (stories, scenes and shots in the trash):
 * `npm run purge:structure -- --older-than 30d [--apply] [--log <file>]` (dry without `--apply`)
 * (src/cli/purge-structure.ts). Never automatic, and with the same rules as the asset trash
 * (services/asset-purge.ts): only what has been in the trash longer than the given age, one
 * item at a time in its own transaction, locked and checked again first, and logged.
 *
 * What goes, and nothing else:
 *   a story in the trash  -> the story, its scenes and their shots (all of them are in the trash:
 *                            the ones that went with it, and the ones deleted on their own
 *                            before it)
 *   a scene deleted on its own (its story is not in the purge) -> the scene and its shots
 *   a shot deleted on its own (its scene is not in the purge)  -> the shot
 * and, with each scene and shot, what the database removes with it (the cascade a hard delete
 * always had): a shot's clips and takes; a scene's canvas objects, its links to characters,
 * locations and props, and its shoot-day entries. A scene or shot that went to the trash WITH
 * its story or scene (`deleted_with`) is never purged on its own: it goes with what it went with,
 * or comes back with it.
 *
 * What is kept:
 *   - Assets. A take's row goes, the asset it pointed at does not: it stays in the library, no
 *     longer used by that take, and the asset trash (`DELETE /api/assets/:id`,
 *     `npm run purge:assets`) is how it and its files are removed. No file is deleted here.
 *   - Audio. Clips do not go with a scene (`audio_tracks.scene_id` has no cascade). A clip that
 *     moved to another scene when its scene went to the trash stays there and forgets the
 *     purged scene. A clip still on a purged scene moves to another scene of the story when
 *     there is one, and otherwise loses its scene (what deleting a story's last scene always
 *     did). A clip that remembered a purged shot forgets it and stays free.
 *   - A screenplay linked to a purged story stays, without the link.
 *
 * What also goes, although no foreign key says so (a hard delete used to leave these behind):
 * rows that belonged ONLY to a purged scene or shot: its comments (and the replies to them),
 * its reference pins and its saved canvas versions. And a purged scene's id is taken out of the
 * scene lists of continuity issues, radio plays and animatics; the lists keep their other ids
 * in their order, and the rows stay. A comment, pin or version of a scene or shot that is not
 * purged is never touched.
 *
 * FILES are never deleted here. A removed pin or canvas version may have been the last row
 * that referred to a file of an asset in the asset trash (lib/file-references.ts): the report
 * counts the removed rows that named a file under /uploads (`fileRows`), and the command then
 * says to run `npm run purge:assets`, which is what removes files.
 *
 * The check again, inside the transaction: the row is still in the trash and still old enough
 * (a restore meanwhile wins), and nothing under it is active (cannot happen through the API:
 * a restore into a trashed scene or story is refused; if it has happened anyway the item is
 * skipped and logged, never purged).
 *
 * The log is JSON lines, by default `<uploads>/.purge-log/purge-structure-<timestamp>.jsonl`
 * (the same dot folder as the asset purge's). `dryRun` changes nothing and writes no log: it
 * reports what would go, with the counts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  animatics, audioTracks, canvasObjects, canvasVersions, clips, comments, continuityIssues, radioPlays, referencePins, sceneCharacters, sceneLocations, sceneProps, scenes, scripts, shootDayScenes, shots, stories, takes,
} from '../db/schema.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface StructurePurgeOptions {
  /** Only what has been in the trash for longer than this. */
  olderThanMs: number;
  dryRun?: boolean;
  /** Where the default log goes (`<uploadsDir>/.purge-log/`); not needed with `logFile` or a dry run. */
  uploadsDir?: string;
  logFile?: string;
  now?: Date;
  say?: (line: string) => void;
}

/** How many rows went (or would go) with one purged item. */
export interface PurgeCounts {
  stories: number; scenes: number; shots: number; clips: number; takes: number;
  canvasObjects: number; sceneLinks: number; shootDayEntries: number;
  /** Audio clips kept and changed: moved to another scene, or freed of the purged scene or shot. */
  audioKept: number;
  /** Screenplays kept that lose their link to the purged story. */
  scriptsUnlinked: number;
  /** Rows without a foreign key that belonged only to what is purged. */
  comments: number; referencePins: number; canvasVersions: number;
  /** Continuity issues, radio plays and animatics whose scene list loses a purged scene (the rows stay). */
  sceneListsCleaned: number;
  /** Removed pins and canvas versions that named a file under /uploads (the files stay: `purge:assets`). */
  fileRows: number;
}

export interface PurgedItem extends PurgeCounts {
  kind: 'story' | 'scene' | 'shot';
  id: string;
  name: string;
  deletedAt: string;
}

export interface StructurePurgeReport {
  cutoff: string;
  dryRun: boolean;
  logFile: string | null;
  /** What was purged (or, in a dry run, would be), in order. */
  purged: PurgedItem[];
  /** Items left in the trash because something under them is active. */
  skipped: { kind: 'story' | 'scene' | 'shot'; id: string; reason: string }[];
  /** The sums over `purged`. */
  totals: PurgeCounts;
}

const NO_COUNTS: PurgeCounts = {
  stories: 0, scenes: 0, shots: 0, clips: 0, takes: 0, canvasObjects: 0, sceneLinks: 0, shootDayEntries: 0, audioKept: 0, scriptsUnlinked: 0,
  comments: 0, referencePins: 0, canvasVersions: 0, sceneListsCleaned: 0, fileRows: 0,
};

const stamp = (d: Date) => d.toISOString().replace(/[:.]/g, '-');

async function count(tx: Tx, table: any, where: any): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(table).where(where);
  return Number(row?.n ?? 0);
}

/** What goes with these scenes and shots by cascade. */
async function cascadeCounts(tx: Tx, sceneIds: string[], shotIds: string[]): Promise<Pick<PurgeCounts, 'clips' | 'takes' | 'canvasObjects' | 'sceneLinks' | 'shootDayEntries'>> {
  const ofShots = async (table: any, column: any) => (shotIds.length === 0 ? 0 : count(tx, table, inArray(column, shotIds)));
  const ofScenes = async (table: any, column: any) => (sceneIds.length === 0 ? 0 : count(tx, table, inArray(column, sceneIds)));
  return {
    clips: await ofShots(clips, clips.shotId),
    takes: await ofShots(takes, takes.shotId),
    canvasObjects: await ofScenes(canvasObjects, canvasObjects.sceneId),
    sceneLinks: await ofScenes(sceneCharacters, sceneCharacters.sceneId) + await ofScenes(sceneLocations, sceneLocations.sceneId) + await ofScenes(sceneProps, sceneProps.sceneId),
    shootDayEntries: await ofScenes(shootDayScenes, shootDayScenes.sceneId),
  };
}

/**
 * Audio of scenes that are about to go. The clips are kept: `scene_id` of a clip on one of the
 * scenes becomes `moveTo` (or null), and a clip elsewhere forgets that it came from one of them.
 * Returns how many clips are (or, when `apply` is false, would be) changed.
 */
async function releaseAudioOfScenes(tx: Tx, sceneIds: string[], moveTo: string | null, apply: boolean): Promise<number> {
  if (sceneIds.length === 0) return 0;
  const onScene = inArray(audioTracks.sceneId, sceneIds);
  const cameFrom = and(inArray(audioTracks.movedFromSceneId, sceneIds), or(isNull(audioTracks.sceneId), notInArray(audioTracks.sceneId, sceneIds)));
  const n = await count(tx, audioTracks, onScene) + await count(tx, audioTracks, cameFrom);
  if (apply) {
    await tx.update(audioTracks).set({ movedFromSceneId: null }).where(inArray(audioTracks.movedFromSceneId, sceneIds));
    await tx.update(audioTracks).set({ sceneId: moveTo }).where(onScene);
  }
  return n;
}

/** Audio that remembers (or is linked to) shots that are about to go: the foreign keys clear themselves. */
async function audioOfShots(tx: Tx, shotIds: string[]): Promise<number> {
  if (shotIds.length === 0) return 0;
  return count(tx, audioTracks, sql`${inArray(audioTracks.unlinkedFromShotId, shotIds)} or ${inArray(audioTracks.linkedShotId, shotIds)}`);
}

type Orphans = Pick<PurgeCounts, 'comments' | 'referencePins' | 'canvasVersions' | 'sceneListsCleaned' | 'fileRows'>;

/**
 * The rows that belonged only to these scenes and shots and have no foreign key: counted, and
 * with `apply` removed (comments with their replies, reference pins, canvas versions) or
 * cleaned (the scene lists). Must run BEFORE the scenes and shots are deleted, in the same
 * transaction.
 */
async function orphansOf(tx: Tx, sceneIds: string[], shotIds: string[], apply: boolean): Promise<Orphans> {
  const out: Orphans = { comments: 0, referencePins: 0, canvasVersions: 0, sceneListsCleaned: 0, fileRows: 0 };
  const names = (column: any) => sql`coalesce(${column}, '') like '%/uploads/%'`;

  // Comments on a purged scene or shot, and the replies to them (a reply has the same target,
  // but an older row may not: the parent decides too).
  const targets = [
    sceneIds.length > 0 ? and(eq(comments.targetType, 'scene'), inArray(comments.targetId, sceneIds)) : undefined,
    shotIds.length > 0 ? and(eq(comments.targetType, 'shot'), inArray(comments.targetId, shotIds)) : undefined,
  ].filter((c): c is NonNullable<typeof c> => !!c);
  if (targets.length > 0) {
    const direct = (await tx.select({ id: comments.id }).from(comments).where(or(...targets))).map((c) => c.id);
    const all = new Set(direct);
    for (let layer = direct; layer.length > 0;) {
      layer = (await tx.select({ id: comments.id }).from(comments).where(inArray(comments.parentId, layer))).map((c) => c.id).filter((id) => !all.has(id));
      layer.forEach((id) => all.add(id));
    }
    out.comments = all.size;
    if (apply && all.size > 0) await tx.delete(comments).where(inArray(comments.id, [...all]));
  }

  // Reference pins of a purged shot, or of a purged scene.
  const pinOf = [
    shotIds.length > 0 ? inArray(referencePins.shotId, shotIds) : undefined,
    sceneIds.length > 0 ? inArray(referencePins.sceneId, sceneIds) : undefined,
  ].filter((c): c is NonNullable<typeof c> => !!c);
  if (pinOf.length > 0) {
    const where = or(...pinOf)!;
    out.referencePins = await count(tx, referencePins, where);
    out.fileRows += await count(tx, referencePins, and(where, or(names(referencePins.url), names(referencePins.thumbnailUrl))));
    if (apply && out.referencePins > 0) await tx.delete(referencePins).where(where);
  }

  if (sceneIds.length > 0) {
    // Saved canvas versions of a purged scene.
    const where = inArray(canvasVersions.sceneId, sceneIds);
    out.canvasVersions = await count(tx, canvasVersions, where);
    out.fileRows += await count(tx, canvasVersions, and(where, or(names(sql`${canvasVersions.nodes}::text`), names(canvasVersions.thumbnail))));
    if (apply && out.canvasVersions > 0) await tx.delete(canvasVersions).where(where);

    // The scene lists: the purged ids go, the other ids stay in their order, the row stays.
    const gone = new Set(sceneIds);
    for (const table of [continuityIssues, radioPlays, animatics] as const) {
      const rows = await tx.select({ id: table.id, sceneIds: table.sceneIds }).from(table)
        .where(sql`exists (select 1 from jsonb_array_elements_text(case when jsonb_typeof(${table.sceneIds}) = 'array' then ${table.sceneIds} else '[]'::jsonb end) as listed(id) where ${inArray(sql`listed.id`, sceneIds)})`);
      for (const row of rows) {
        out.sceneListsCleaned += 1;
        if (apply) await tx.update(table).set({ sceneIds: (row.sceneIds ?? []).filter((id) => !gone.has(id)) }).where(eq(table.id, row.id));
      }
    }
  }
  return out;
}

type Outcome = { kind: 'gone' } | { kind: 'skip'; reason: string } | { kind: 'purge'; item: PurgedItem };

/** Purges the structure trash (see the top of the file). */
export async function purgeStructure(opts: StructurePurgeOptions): Promise<StructurePurgeReport> {
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - opts.olderThanMs);
  const dryRun = !!opts.dryRun;
  const say = opts.say ?? (() => {});
  const logFile = dryRun ? null : opts.logFile ?? (opts.uploadsDir ? path.join(opts.uploadsDir, '.purge-log', `purge-structure-${stamp(now)}.jsonl`) : null);
  if (!dryRun && !logFile) throw new Error('purgeStructure: a log file or an uploads folder is required (nothing is purged without a log)');
  const report: StructurePurgeReport = { cutoff: cutoff.toISOString(), dryRun, logFile, purged: [], skipped: [], totals: { ...NO_COUNTS } };
  const log = (entry: Record<string, unknown>) => {
    if (!logFile) return;
    fs.appendFileSync(logFile, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
  };
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    log({ event: 'structure-purge-started', olderThanMs: opts.olderThanMs, cutoff: cutoff.toISOString() });
  }

  const record = (kind: 'story' | 'scene' | 'shot', id: string, outcome: Outcome) => {
    if (outcome.kind === 'gone') return;
    if (outcome.kind === 'skip') {
      report.skipped.push({ kind, id, reason: outcome.reason });
      log({ event: 'skipped', kind, id, reason: outcome.reason });
      say(`  skipped ${kind} ${id}: ${outcome.reason}`);
      return;
    }
    const item = outcome.item;
    report.purged.push(item);
    for (const key of Object.keys(NO_COUNTS) as (keyof PurgeCounts)[]) report.totals[key] += item[key];
    log({ event: `${kind}-purged`, ...item });
    const withIt = [
      kind === 'story' ? `${item.scenes} scene(s)` : '', kind !== 'shot' ? `${item.shots} shot(s)` : '',
      `${item.clips} clip(s)`, `${item.takes} take(s)`,
    ].filter(Boolean).join(', ');
    say(`  ${dryRun ? 'would purge' : 'purged'} ${kind} ${id} ("${item.name}", in the trash since ${item.deletedAt}): ${withIt}`
      + (item.comments + item.referencePins + item.canvasVersions > 0 ? `, ${item.comments} comment(s), ${item.referencePins} reference pin(s), ${item.canvasVersions} canvas version(s)` : '')
      + (item.sceneListsCleaned > 0 ? `; ${item.sceneListsCleaned} scene list(s) cleaned` : '')
      + (item.audioKept > 0 ? `; ${item.audioKept} audio clip(s) kept` : ''));
  };

  // 1. Stories.
  const storyIds = (await db.select({ id: stories.id }).from(stories)
    .where(and(isNotNull(stories.deletedAt), lt(stories.deletedAt, cutoff))).orderBy(stories.deletedAt)).map((s) => s.id);
  // 2. Scenes deleted on their own. (One whose story is purged above is gone by then; one whose
  //    story is in the trash but too young to purge is purged here: it was deleted on its own.)
  const sceneIds = (await db.select({ id: scenes.id }).from(scenes)
    .where(and(isNotNull(scenes.deletedAt), lt(scenes.deletedAt, cutoff), isNull(scenes.deletedWith))).orderBy(scenes.deletedAt)).map((s) => s.id);
  // 3. Shots deleted on their own.
  const shotIds = (await db.select({ id: shots.id }).from(shots)
    .where(and(isNotNull(shots.deletedAt), lt(shots.deletedAt, cutoff), isNull(shots.deletedWith))).orderBy(shots.deletedAt)).map((s) => s.id);
  say(`In the trash since before ${cutoff.toISOString()}: ${storyIds.length} story(ies), ${sceneIds.length} scene(s) and ${shotIds.length} shot(s) deleted on their own${dryRun ? ' (dry run: nothing is deleted)' : ''}.`);

  // In a dry run nothing is removed, so a scene or shot under a story that would be purged is
  // still there when its turn comes: it is counted with the story, once.
  const counted = { scenes: new Set<string>(), shots: new Set<string>() };

  for (const id of storyIds) {
    record('story', id, await db.transaction(async (tx): Promise<Outcome> => {
      const [story] = await tx.select().from(stories)
        .where(and(eq(stories.id, id), isNotNull(stories.deletedAt), lt(stories.deletedAt, cutoff))).for('update');
      if (!story) return { kind: 'gone' };   // restored (or removed) meanwhile
      // scenes-scope: admin (the purge reads every scene of the trashed story, and checks that each is in the trash)
      const sceneRows = await tx.select({ id: scenes.id, deletedAt: scenes.deletedAt }).from(scenes).where(eq(scenes.storyId, id));
      if (sceneRows.some((s) => !s.deletedAt)) return { kind: 'skip', reason: 'a scene of the story is not in the trash' };
      const ofScenes = sceneRows.map((s) => s.id);
      // shots-scope: admin (the purge reads every shot of the trashed story, and checks that each is in the trash)
      const shotRows = ofScenes.length === 0 ? [] : await tx.select({ id: shots.id, deletedAt: shots.deletedAt }).from(shots).where(inArray(shots.sceneId, ofScenes));
      if (shotRows.some((s) => !s.deletedAt)) return { kind: 'skip', reason: 'a shot of the story is not in the trash' };
      const ofShots = shotRows.map((s) => s.id);
      const cascade = await cascadeCounts(tx, ofScenes, ofShots);
      const scriptsUnlinked = await count(tx, scripts, eq(scripts.storyId, id));
      const audioKept = await releaseAudioOfScenes(tx, ofScenes, null, !dryRun) + await audioOfShots(tx, ofShots);
      const orphans = await orphansOf(tx, ofScenes, ofShots, !dryRun);
      if (dryRun) {
        ofScenes.forEach((s) => counted.scenes.add(s));
        ofShots.forEach((s) => counted.shots.add(s));
      } else {
        await tx.delete(stories).where(eq(stories.id, id));   // cascades to scenes, shots and theirs
      }
      return { kind: 'purge', item: {
        kind: 'story', id, name: story.name, deletedAt: story.deletedAt!.toISOString(),
        stories: 1, scenes: ofScenes.length, shots: ofShots.length, ...cascade, audioKept, scriptsUnlinked, ...orphans,
      } };
    }));
  }

  for (const id of sceneIds) {
    if (counted.scenes.has(id)) continue;
    record('scene', id, await db.transaction(async (tx): Promise<Outcome> => {
      const [scene] = await tx.select().from(scenes)
        .where(and(eq(scenes.id, id), isNotNull(scenes.deletedAt), lt(scenes.deletedAt, cutoff), isNull(scenes.deletedWith))).for('update');
      if (!scene) return { kind: 'gone' };   // restored, or gone with its story
      // shots-scope: admin (the purge reads every shot of the trashed scene, and checks that each is in the trash)
      const shotRows = await tx.select({ id: shots.id, deletedAt: shots.deletedAt }).from(shots).where(eq(shots.sceneId, id));
      if (shotRows.some((s) => !s.deletedAt)) return { kind: 'skip', reason: 'a shot of the scene is not in the trash' };
      const ofShots = shotRows.map((s) => s.id);
      const cascade = await cascadeCounts(tx, [id], ofShots);
      // Clips still on the scene stay on the story's timeline when it has another scene.
      const [sibling] = await tx.select({ id: scenes.id }).from(scenes)
        .where(and(eq(scenes.storyId, scene.storyId), ne(scenes.id, id), isNull(scenes.deletedAt)))
        .orderBy(asc(scenes.sortOrder), asc(scenes.createdAt), asc(scenes.id)).limit(1);
      const audioKept = await releaseAudioOfScenes(tx, [id], sibling?.id ?? null, !dryRun) + await audioOfShots(tx, ofShots);
      const orphans = await orphansOf(tx, [id], ofShots, !dryRun);
      if (dryRun) ofShots.forEach((s) => counted.shots.add(s));
      else await tx.delete(scenes).where(eq(scenes.id, id));   // cascades to shots and theirs
      return { kind: 'purge', item: {
        kind: 'scene', id, name: scene.name, deletedAt: scene.deletedAt!.toISOString(),
        stories: 0, scenes: 1, shots: ofShots.length, ...cascade, audioKept, scriptsUnlinked: 0, ...orphans,
      } };
    }));
  }

  for (const id of shotIds) {
    if (counted.shots.has(id)) continue;
    record('shot', id, await db.transaction(async (tx): Promise<Outcome> => {
      const [shot] = await tx.select().from(shots)
        .where(and(eq(shots.id, id), isNotNull(shots.deletedAt), lt(shots.deletedAt, cutoff), isNull(shots.deletedWith))).for('update');
      if (!shot) return { kind: 'gone' };   // restored, or gone with its scene or story
      const cascade = await cascadeCounts(tx, [], [id]);
      const audioKept = await audioOfShots(tx, [id]);
      const orphans = await orphansOf(tx, [], [id], !dryRun);
      if (!dryRun) await tx.delete(shots).where(eq(shots.id, id));   // cascades to clips and takes
      return { kind: 'purge', item: {
        kind: 'shot', id, name: shot.name, deletedAt: shot.deletedAt!.toISOString(),
        stories: 0, scenes: 0, shots: 1, ...cascade, audioKept, scriptsUnlinked: 0, ...orphans,
      } };
    }));
  }

  log({ event: 'structure-purge-finished', purged: report.purged.length, skipped: report.skipped.length, ...report.totals });
  return report;
}

/**
 * The lines a purge command ends with: what went (or would go) per kind of row, and whether
 * `purge:assets` has something to do afterwards. No file is ever deleted by this purge.
 */
export function structureSummary(report: StructurePurgeReport): string[] {
  const t = report.totals;
  const verb = report.dryRun ? 'Would purge' : 'Purged';
  const lines = [
    `${verb} ${t.stories} story(ies), ${t.scenes} scene(s), ${t.shots} shot(s); ${report.skipped.length} skipped.`,
    `  rows ${report.dryRun ? 'that would go' : 'removed'} with them: ${t.clips} clip(s), ${t.takes} take(s), ${t.canvasObjects} canvas object(s), `
      + `${t.sceneLinks} scene link(s), ${t.shootDayEntries} shoot-day entry(ies), ${t.comments} comment(s), ${t.referencePins} reference pin(s), ${t.canvasVersions} canvas version(s)`,
    `  rows kept and changed: ${t.audioKept} audio clip(s), ${t.scriptsUnlinked} screenplay(s) without their story, ${t.sceneListsCleaned} scene list(s) of continuity issues, radio plays and animatics`,
    '  files: none (this command deletes no file and no asset; it frees 0 bytes)',
  ];
  if (t.fileRows > 0) {
    lines.push(`  ${t.fileRows} of the ${report.dryRun ? 'rows that would go' : 'removed rows'} named files under /uploads. Files that nothing refers to any more are removed by the file purge: run purge:assets.`);
  }
  if (report.dryRun) lines.push('Nothing was changed: this was a dry run. To purge, run again with --apply.');
  return lines;
}
