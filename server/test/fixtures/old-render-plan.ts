/**
 * The render's content list as it was built BEFORE the render and the exports shared
 * `lib/timeline-export.ts`: the loop of `POST /projects/:projectId/render` in
 * `routes/export.ts` at commit 2e7df8a (the commit before 21f0bc3), kept word for word
 * except that it takes its rows as arguments instead of reading them, and returns what it
 * built instead of starting ffmpeg. `test/render-parity.test.ts` runs it next to the builder
 * of today. Do not "fix" anything here: it is the reference.
 *
 * What the old route read, and in which order (PostgreSQL promises no order beyond ORDER BY):
 *   stories  where project                       no ORDER BY
 *   scenes   where story in (…)                  ORDER BY sort_order
 *   shots    where scene in (…) and not deleted  ORDER BY sort_order
 *     clips  ORDER BY sort_order;  clip takes and shot takes: no ORDER BY
 * `oldRows` does those reads on plain arrays, with a stable sort: rows that tie come out in
 * the order the arrays hold them, which stands in for "whatever order the database had".
 */

export interface OldAsset { url: string; mimeType?: string | null }
export interface OldTake { isSelected: boolean; version?: number | null; createdAt?: Date | null; asset: OldAsset | null }
export interface OldClip { id: string; name?: string | null; duration?: number | null; clipStartOffset?: number | null; sortOrder: number; takes?: OldTake[] }
export interface OldShot {
  id: string; sceneId: string; name: string; duration?: number | null; sortOrder: number; createdAt: Date;
  deletedAt?: Date | null; clips?: OldClip[]; takes?: OldTake[];
}
export interface OldScene { id: string; storyId: string; name: string; sortOrder: number }
export interface OldStory { id: string }

export interface OldSegment {
  sourcePath: string;
  type: 'image' | 'video' | 'black';
  duration: number;
  sourceStart?: number;
  includeVideoAudio?: boolean;
}

export interface OldPlan { segments: OldSegment[]; skippedShots: string[]; shotStartTimes: Map<string, number> }

/** The old route's three reads. */
export function oldRows(tables: { stories: OldStory[]; scenes: OldScene[]; shots: OldShot[] }, sceneIds?: string[]) {
  const projectStories = tables.stories;
  const storyIds = projectStories.map((s) => s.id);
  let projectScenes = tables.scenes.filter((s) => storyIds.includes(s.storyId)).sort((a, b) => a.sortOrder - b.sortOrder);
  if (sceneIds && sceneIds.length > 0) {
    projectScenes = projectScenes.filter((s) => sceneIds.includes(s.id));
  }
  const sceneIdList = projectScenes.map((s) => s.id);
  const projectShots = tables.shots
    .filter((s) => sceneIdList.includes(s.sceneId) && !s.deletedAt)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((s) => ({ ...s, clips: s.clips ? [...s.clips].sort((a, b) => a.sortOrder - b.sortOrder) : s.clips }));
  return { projectScenes, projectShots };
}

/** The old route's loop, from "Build ordered segments" to the end of the scene loop. */
export function oldRenderPlan(
  projectScenes: OldScene[], projectShots: OldShot[],
  opts: { videoAudioMuted?: boolean; resolveLocalPath: (url: string) => string | null },
): OldPlan {
  const { resolveLocalPath } = opts;
  const segments: OldSegment[] = [];
  const skippedShots: string[] = [];
  const shotStartTimes = new Map<string, number>();

  const sortedProjectScenes = [...projectScenes].sort((a: any, b: any) => a.sortOrder - b.sortOrder);
  const videoAudioMuted = opts.videoAudioMuted === true;
  let cumTime = 0;

  for (const scene of sortedProjectScenes) {
    const sceneShots = projectShots
      .filter((s) => s.sceneId === scene.id)
      .sort((a, b) => (a.sortOrder - b.sortOrder) || (a.createdAt.getTime() - b.createdAt.getTime()));

    for (const shot of sceneShots) {
      // Same rule as the timelines: no length (or a zero/negative one) means 3 s.
      const shotDuration = shot.duration && shot.duration > 0 ? shot.duration : 3;
      // Record candidate start; only commit to shotStartTimes if we
      // actually emit at least one segment for this shot.
      const shotStartCandidate = cumTime;
      const cumTimeBeforeShot = cumTime;

      if (shot.clips && shot.clips.length > 0) {
        // Multi-clip shot: each clip is a separate segment
        // Sort clips and adjust last clip to ensure sum matches shot.duration
        const sortedClips = [...shot.clips].sort((a: any, b: any) => a.sortOrder - b.sortOrder);
        const clipDurations = sortedClips.map((c: any) => (c.duration && c.duration > 0 ? c.duration : shotDuration / sortedClips.length));
        const clipSum = clipDurations.reduce((s: number, d: number) => s + d, 0);
        if (Math.abs(clipSum - shotDuration) > 0.001 && clipDurations.length > 0) {
          // Adjust last clip to absorb rounding error (never below 0.05 s, like the timeline)
          clipDurations[clipDurations.length - 1] = Math.max(0.05, clipDurations[clipDurations.length - 1] + shotDuration - clipSum);
        }

        for (let ci = 0; ci < sortedClips.length; ci++) {
          const clip = sortedClips[ci];
          const clipDuration = clipDurations[ci];
          const selectedTake = clip.takes?.find((t: any) => t.isSelected) || clip.takes?.[0];
          const localPath = selectedTake?.asset ? resolveLocalPath(selectedTake.asset.url) : null;
          if (!selectedTake?.asset || !localPath) {
            // Keep the clip's place as black, so everything after it (and the audio)
            // stays where the timeline shows it.
            skippedShots.push(`${shot.name} / clip ${clip.name || clip.sortOrder + 1}${selectedTake?.asset ? ' (unresolvable path)' : ''}`);
            segments.push({ sourcePath: '', type: 'black', duration: clipDuration });
            cumTime += clipDuration;
            continue;
          }

          const assetType = selectedTake.asset.mimeType?.startsWith('video/') ? 'video' : 'image';
          const sourceStart = assetType === 'video' ? ((clip as any).clipStartOffset ?? 0) : 0;
          segments.push({
            sourcePath: localPath,
            type: assetType,
            duration: clipDuration,
            sourceStart,
            includeVideoAudio: assetType === 'video' && !videoAudioMuted,
          });
          cumTime += clipDuration;
        }
      } else {
        // Single-clip shot: use shot-level takes
        const selectedTake = shot.takes?.find((t: any) => t.isSelected) || shot.takes?.[0];
        const localPath = selectedTake?.asset ? resolveLocalPath(selectedTake.asset.url) : null;
        if (!selectedTake?.asset || !localPath) {
          // Black in its place (see above).
          skippedShots.push(selectedTake?.asset ? `${shot.name} (unresolvable path)` : shot.name);
          segments.push({ sourcePath: '', type: 'black', duration: shotDuration });
          cumTime += shotDuration;
          shotStartTimes.set(shot.id, shotStartCandidate);
          continue;
        }

        const assetType = selectedTake.asset.mimeType?.startsWith('video/') ? 'video' : 'image';
        segments.push({
          sourcePath: localPath,
          type: assetType,
          duration: shotDuration,
          includeVideoAudio: assetType === 'video' && !videoAudioMuted,
        });
        cumTime += shotDuration;
      }

      // Every shot keeps its place (shots without a picture as black), so linked
      // audio follows its shot exactly as on the timeline.
      if (cumTime > cumTimeBeforeShot) {
        shotStartTimes.set(shot.id, shotStartCandidate);
      }
    }
  }
  return { segments, skippedShots, shotStartTimes };
}
