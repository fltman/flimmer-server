/**
 * WHAT AN EXPORT WOULD BE MISSING, SAID BEFORE IT IS MADE.
 *
 * A project whose server has lost originals (services/missing-media.ts) could be exported,
 * rendered or shared without a word: the package lacked files, the film had black shots, the
 * share page showed broken pictures. This is the one pre-flight every export asks:
 *
 *   GET /api/projects/:projectId/export/preflight[?sceneIds=a,b][&storyId=…]
 *
 * It answers how many files the export would use that are not on the server, and which shots
 * and scenes they are in, by the SAME rows and the same "shown take" rule as the render and
 * the exports (services/exporters.ts `loadTimelineRows`, lib/timeline-export.ts
 * `selectedTake`, `clipTakes`). `state` tells "the original is gone, its thumbnail is left"
 * (`thumbnailOnly`: a storyboard can still show it; a film cannot) from "nothing is left"
 * (`gone`). It READS ONLY.
 *
 * The routes that produce an export answer the same numbers themselves, so that a client
 * that did not ask first (an agent, a script) still sees them: the headers
 * `X-Flimmer-Missing-Media` (files) and `X-Flimmer-Missing-Shots` (shots) on a file answer,
 * and a `missingMedia` field on a JSON answer. A header is only there when something is missing.
 */
import type { Response } from 'express';
import { clipTakes, selectedTake } from '../lib/timeline-export.js';
import { loadTimelineRows, type TimelineRows, type TimelineScope } from './exporters.js';
import { missingAssetIds, stateOf, type MissingAsset, type MissingState } from './missing-media.js';

export interface PreflightShot {
  shotId: string;
  shotName: string;
  sceneId: string;
  sceneName: string;
  /** `gone` when any file the shot shows has nothing left; else `thumbnailOnly`. */
  state: MissingState;
  /** The missing assets the shot shows. */
  assetIds: string[];
}

export interface ExportPreflight {
  projectId: string;
  /** Distinct files the export would use that are not on the server. */
  missing: number;
  /** Of those, how many still have their thumbnail. */
  withThumbnail: number;
  /** Shots in the export, and the affected ones in timeline order. */
  shotsTotal: number;
  shots: PreflightShot[];
  /** The affected scenes in timeline order, with how many of their shots are affected. */
  scenes: { sceneId: string; sceneName: string; shots: number }[];
}

export const MISSING_MEDIA_HEADER = 'X-Flimmer-Missing-Media';
export const MISSING_SHOTS_HEADER = 'X-Flimmer-Missing-Shots';

/** The pre-flight of rows already loaded (the exports load them anyway). */
export function preflightOf(projectId: string, rows: TimelineRows, missing: ReadonlyMap<string, MissingAsset>): ExportPreflight {
  const sceneOrder = new Map(rows.scenes.map((scene, index) => [scene.id, index]));
  const sceneNames = new Map(rows.scenes.map((scene) => [scene.id, scene.name]));
  const files = new Map<string, MissingAsset>();
  const shots: (PreflightShot & { order: [number, number, string] })[] = [];
  for (const shot of rows.shots) {
    const shown = (shot.clips && shot.clips.length > 0)
      ? shot.clips.map((clip) => selectedTake(clipTakes(shot, clip)))
      : [selectedTake(shot.takes)];
    const gone = shown.flatMap((take) => { const m = take && missing.get(take.asset?.id ?? ''); return m ? [m] : []; });
    if (gone.length === 0) continue;
    for (const m of gone) files.set(m.assetId, m);
    shots.push({
      shotId: shot.id, shotName: shot.name, sceneId: shot.sceneId, sceneName: sceneNames.get(shot.sceneId) ?? '',
      state: stateOf(gone.every((m) => m.hasThumbnail)), assetIds: [...new Set(gone.map((m) => m.assetId))].sort(),
      order: [sceneOrder.get(shot.sceneId) ?? 0, shot.sortOrder, shot.id],
    });
  }
  shots.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1] || a.order[2].localeCompare(b.order[2]));
  const scenes: ExportPreflight['scenes'] = [];
  for (const shot of shots) {
    const last = scenes[scenes.length - 1];
    if (last && last.sceneId === shot.sceneId) last.shots += 1;
    else scenes.push({ sceneId: shot.sceneId, sceneName: shot.sceneName, shots: 1 });
  }
  return {
    projectId, missing: files.size, withThumbnail: [...files.values()].filter((m) => m.hasThumbnail).length,
    shotsTotal: rows.shots.length, shots: shots.map(({ order: _order, ...shot }) => shot), scenes,
  };
}

/** What an export of this scope would be missing. A failure of the check is "nothing known": null. */
export async function exportPreflight(projectId: string, scope: TimelineScope = {}, rows?: TimelineRows): Promise<ExportPreflight | null> {
  try {
    return preflightOf(projectId, rows ?? await loadTimelineRows(projectId, scope), await missingAssetIds());
  } catch (err) {
    console.error('export pre-flight failed:', err);
    return null;
  }
}

/** The short form for a JSON answer: counts, and the affected shots by name. */
export function missingMediaField(preflight: ExportPreflight | null): { missing: number; shots: { shotId: string; shotName: string; sceneName: string; state: MissingState }[] } | undefined {
  if (!preflight || preflight.missing === 0) return undefined;
  return { missing: preflight.missing, shots: preflight.shots.map(({ shotId, shotName, sceneName, state }) => ({ shotId, shotName, sceneName, state })) };
}

/** The headers on a file answer; nothing when nothing is missing (or nothing is known). */
export function setMissingHeaders(res: Response, preflight: ExportPreflight | null): void {
  if (!preflight || preflight.missing === 0) return;
  res.setHeader(MISSING_MEDIA_HEADER, String(preflight.missing));
  res.setHeader(MISSING_SHOTS_HEADER, String(preflight.shots.length));
}

/** Lines for an export's own manifest: which shots lack their file. */
export function manifestLines(preflight: ExportPreflight | null): string[] {
  if (!preflight || preflight.missing === 0) return [];
  return [
    `${preflight.missing} file(s) of ${preflight.shots.length} shot(s) were not on the server when this was made:`,
    ...preflight.shots.map((shot) => `  ${shot.sceneName} / ${shot.shotName}: ${shot.state === 'gone' ? 'the file is gone' : 'the original is gone, only its thumbnail is left'}`),
  ];
}
