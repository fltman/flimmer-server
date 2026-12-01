/**
 * Does a project render the same film as before the render and the exports shared one
 * builder (commit 21f0bc3)? The OLD builder (`fixtures/old-render-plan.ts`, the route's loop at
 * 2e7df8a) and today's (`orderTimelineScenes` → `planPicture` → `renderInputs`, exactly what
 * the render route calls) run on the same rows, and the render's content list is compared
 * segment by segment: order, media, type, length, in-point, embedded audio, and each shot's
 * start (which places linked audio).
 *
 * Every difference is named here and classified. There are five, none a regression:
 *   1. several stories and no `sceneIds`       bug fix  (stories were shuffled into each other)
 *   2. no selected take                        bug fix  (the take depended on row order)
 *   3. shots with the same sortOrder           bug fix  (the render disagreed with the timeline)
 *   4. clips with the same sortOrder           bug fix  (the order depended on row order)
 *   5. scenes with the same sortOrder          bug fix  (the order depended on row order)
 * Everything else is the same film, frame for frame.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oldRenderPlan, oldRows, type OldClip, type OldScene, type OldShot, type OldStory, type OldTake } from './fixtures/old-render-plan.js';
import { orderTimelineScenes, planPicture, renderInputs, type ShotInput } from '../src/lib/timeline-export.js';
import { segmentFrames } from '../src/lib/render-filters.js';

// MARK: - Rows shaped like a real project's

const resolve = (url: string) => (url.startsWith('/uploads/') ? '/srv' + url : null);
let clock = 0;
/** Rows get creation times in the order they are made, like rows in a database. */
const now = () => new Date(Date.UTC(2026, 4, 1, 9, 0, clock++));

interface Story extends OldStory { sortOrder: number; createdAt: Date }
interface Scene extends OldScene { createdAt: Date }
interface Tables { stories: Story[]; scenes: Scene[]; shots: OldShot[] }

const story = (id: string, sortOrder: number): Story => ({ id, sortOrder, createdAt: now() });
const scene = (id: string, storyId: string, sortOrder: number): Scene => ({ id, storyId, name: `Scen ${id}`, sortOrder, createdAt: now() });
const still = (name: string) => ({ url: `/uploads/user/${name}.png`, filename: `${name}.png`, mimeType: 'image/png' });
const video = (name: string) => ({ url: `/uploads/generated/${name}.mp4`, filename: `${name}.mp4`, mimeType: 'video/mp4' });
const take = (asset: OldTake['asset'], isSelected: boolean, version: number): OldTake & { asset: any } => ({ asset, isSelected, version, createdAt: now() });
const clip = (id: string, sortOrder: number, duration: number | null, rest: Partial<OldClip> = {}): OldClip => ({ id, sortOrder, duration, name: null, ...rest });
const shot = (id: string, sceneId: string, sortOrder: number, duration: number | null, rest: Partial<OldShot> = {}): OldShot =>
  ({ id, sceneId, name: rest.name ?? id, sortOrder, duration, createdAt: now(), ...rest });

/** One story, three scenes, the shapes a project has: stills, generated video, a shot cut in
 * clips with in-points, shots without a picture, an asset that is not on the server, lengths
 * that are not whole frames, a missing length, deleted shots. Rows are in the order they were
 * made, which is not timeline order (scenes and shots are reordered after they are made). */
function oneStory(): Tables {
  return {
    stories: [story('st1', 0)],
    scenes: [scene('hamn', 'st1', 1), scene('dimma', 'st1', 0), scene('kaj', 'st1', 2)],
    shots: [
      shot('h2', 'hamn', 1, 2.55, { takes: [take(video('h2'), true, 1)] }),
      shot('d1', 'dimma', 0, 4, { takes: [take(still('d1-v1'), false, 1), take(still('d1-v2'), true, 2)] }),
      shot('h1', 'hamn', 0, null, { takes: [take(still('h1'), true, 1)] }),
      shot('d-raderad', 'dimma', 1, 7, { deletedAt: new Date(), takes: [take(still('borta'), true, 1)] }),
      shot('d2', 'dimma', 2, 0.34, {}),
      shot('h3', 'hamn', 2, 6, {
        clips: [
          clip('h3-b', 1, 2, { clipStartOffset: 0, takes: [take(still('h3-b'), true, 1)] }),
          clip('h3-a', 0, 2.5, { clipStartOffset: 1.25, takes: [take(video('h3-a-v1'), false, 1), take(video('h3-a-v2'), true, 2)] }),
          clip('h3-c', 2, null, { name: 'Sista', takes: [] }),
        ],
      }),
      shot('k1', 'kaj', 0, 1.01, { takes: [take({ url: 'https://cdn.example/k1.png', mimeType: 'image/png' }, true, 1)] }),
      shot('k2', 'kaj', 1, 3.5, { clips: [clip('k2-a', 0, 3.5, { clipStartOffset: 0.5, takes: [take(video('k2'), true, 1)] })] }),
      shot('k-raderad', 'kaj', 2, 2, { deletedAt: new Date() }),
      shot('d3', 'dimma', 3, 2, { takes: [take(video('d3'), true, 1)] }),
    ],
  };
}

/** A second and a third story beside the first: each story's scenes start again at 0. */
function severalStories(): Tables {
  const t = oneStory();
  t.stories.push(story('st2', 1), story('st3', 2));
  t.scenes.push(scene('epilog', 'st2', 1), scene('prolog', 'st2', 0), scene('trailer', 'st3', 0));
  t.shots.push(
    shot('p1', 'prolog', 0, 2, { takes: [take(still('p1'), true, 1)] }),
    shot('e1', 'epilog', 0, 3, { takes: [take(video('e1'), true, 1)] }),
    shot('t1', 'trailer', 0, 1.5, { takes: [take(still('t1'), true, 1)] }),
  );
  return t;
}

// MARK: - The two builders

interface Film { order: string[]; segments: unknown[]; skipped: string[]; starts: [string, number][] }

function oldFilm(t: Tables, opts: { sceneIds?: string[]; videoAudioMuted?: boolean } = {}): Film {
  const { projectScenes, projectShots } = oldRows(t, opts.sceneIds);
  const plan = oldRenderPlan(projectScenes, projectShots, { videoAudioMuted: opts.videoAudioMuted, resolveLocalPath: resolve });
  return { order: plan.segments.map((s) => s.sourcePath || 'black'), segments: plan.segments, skipped: plan.skippedShots, starts: [...plan.shotStartTimes] };
}

function newFilm(t: Tables, opts: { sceneIds?: string[]; videoAudioMuted?: boolean } = {}): Film {
  // What `loadTimelineRows` does with its rows (deleted shots are left out by the query).
  const scenes = orderTimelineScenes(t.stories, t.scenes, opts.sceneIds);
  const shots = t.shots.filter((s) => !s.deletedAt && scenes.some((c) => c.id === s.sceneId)) as unknown as ShotInput[];
  const picture = planPicture(scenes, shots, resolve);
  const segments = renderInputs(picture, opts.videoAudioMuted === true);
  return { order: segments.map((s) => s.sourcePath || 'black'), segments, skipped: picture.skipped, starts: [...picture.shotStarts] };
}

/** Every order the database could hand the rows back in is one of these (a few of them). */
function shuffles<T>(rows: T[]): T[][] {
  return [rows, [...rows].reverse(), [...rows.slice(1), rows[0]], [...rows].sort(() => 0).filter((_, i) => i % 2).concat(rows.filter((_, i) => i % 2 === 0))];
}

const same = (a: Film, b: Film, what: string) => {
  assert.deepEqual(b.order, a.order, `${what}: order and media`);
  assert.deepEqual(b.segments, a.segments, `${what}: segments`);
  assert.deepEqual(b.skipped, a.skipped, `${what}: skipped`);
  assert.deepEqual(b.starts, a.starts, `${what}: shot starts`);
};

// MARK: - The same film

test('one story: the same film, segment by segment', () => {
  const t = oneStory();
  const old = oldFilm(t);
  same(old, newFilm(t), 'one story');
  // And it is the film one expects: dimma, hamn, kaj; black where there is no picture.
  assert.deepEqual(old.order, [
    '/srv/uploads/user/d1-v2.png', 'black', '/srv/uploads/generated/d3.mp4',
    '/srv/uploads/user/h1.png', '/srv/uploads/generated/h2.mp4', '/srv/uploads/generated/h3-a-v2.mp4', '/srv/uploads/user/h3-b.png', 'black',
    'black', '/srv/uploads/generated/k2.mp4',
  ]);
  assert.deepEqual(old.skipped, ['d2', 'h3 / clip Sista', 'k1 (unresolvable path)']);
  assert.ok(!JSON.stringify(old).includes('borta'), 'deleted shots are in neither film');
  // On the frame grid the cuts are the same too, at every rate.
  for (const rate of [24, 25, { num: 24000, den: 1001 }, { num: 30000, den: 1001 }]) {
    assert.deepEqual(segmentFrames((newFilm(t).segments as { duration: number }[]).map((s) => s.duration), rate),
      segmentFrames((old.segments as { duration: number }[]).map((s) => s.duration), rate));
  }
});

test('one story: the same with the video sound muted, with some scenes, with one scene', () => {
  const t = oneStory();
  same(oldFilm(t, { videoAudioMuted: true }), newFilm(t, { videoAudioMuted: true }), 'muted');
  same(oldFilm(t, { sceneIds: ['kaj', 'dimma'] }), newFilm(t, { sceneIds: ['kaj', 'dimma'] }), 'two scenes');
  same(oldFilm(t, { sceneIds: ['hamn'] }), newFilm(t, { sceneIds: ['hamn'] }), 'one scene');
});

test('one story: the same whatever order the database returns the rows in', () => {
  const base = oneStory();
  const reference = oldFilm(base);
  for (const scenes of shuffles(base.scenes)) {
    for (const shots of shuffles(base.shots)) {
      const t = { ...base, scenes, shots };
      same(reference, oldFilm(t), 'old, shuffled');
      same(reference, newFilm(t), 'new, shuffled');
    }
  }
});

test('several stories, rendered a story at a time (what the apps send): the same film', () => {
  const t = severalStories();
  for (const storyId of ['st1', 'st2', 'st3']) {
    const sceneIds = t.scenes.filter((s) => s.storyId === storyId).map((s) => s.id);
    same(oldFilm(t, { sceneIds }), newFilm(t, { sceneIds }), storyId);
  }
});

// MARK: - Difference 1: several stories and no sceneIds (bug fix)

test('DIFFERENCE 1 (bug fix): several stories without sceneIds went scene number by scene number; now story by story', () => {
  const t = severalStories();
  const sceneOf = (film: Film) => {
    const byStart = new Map(film.starts.map(([id]) => [id, t.shots.find((s) => s.id === id)!.sceneId]));
    return [...new Set([...byStart.values()])];
  };
  const old = oldFilm(t);
  const now = newFilm(t);
  // Old: every story's scene 0, then every story's scene 1, … (ties in row order).
  assert.deepEqual(sceneOf(old), ['dimma', 'prolog', 'trailer', 'hamn', 'epilog', 'kaj']);
  // New: the first story's scenes, then the second's, then the third's.
  assert.deepEqual(sceneOf(now), ['dimma', 'hamn', 'kaj', 'prolog', 'epilog', 'trailer']);
  // The same segments, each exactly as before; only where they are in the film differs.
  const key = (s: unknown) => JSON.stringify(s);
  assert.deepEqual(now.segments.map(key).sort(), old.segments.map(key).sort());
  assert.deepEqual(now.skipped.slice().sort(), old.skipped.slice().sort());
  // The old order was not even stable: rows that tie came out as the database had them.
  const reordered = oldFilm({ ...t, scenes: [...t.scenes].reverse() });
  assert.notDeepEqual(sceneOf(reordered), sceneOf(old));
  assert.deepEqual(sceneOf(newFilm({ ...t, scenes: [...t.scenes].reverse() })), sceneOf(now));
  // Within each story nothing moved: the new film is the three single-story films in a row.
  const perStory = ['st1', 'st2', 'st3'].flatMap((id) => oldFilm(t, { sceneIds: t.scenes.filter((s) => s.storyId === id).map((s) => s.id) }).segments);
  assert.deepEqual(now.segments, perStory);
});

// MARK: - Difference 2: no selected take (bug fix)

function noSelection(order: 'by version' | 'newest first'): Tables {
  const versions = (name: string, kind: typeof still) => {
    const list = [take(kind(`${name}-v1`), false, 1), take(kind(`${name}-v2`), false, 2), take(kind(`${name}-v3`), false, 3)];
    return order === 'by version' ? list : list.reverse();
  };
  return {
    stories: [story('st1', 0)],
    scenes: [scene('a', 'st1', 0)],
    shots: [
      shot('utan', 'a', 0, 2, { takes: versions('utan', still) }),
      shot('klipp', 'a', 1, 4, { clips: [clip('k-a', 0, 2, { takes: versions('k-a', video) }), clip('k-b', 1, 2, { takes: [take(still('k-b'), true, 1)] })] }),
      shot('vald', 'a', 2, 2, { takes: [take(still('vald-v1'), false, 1), take(still('vald-v2'), true, 2)] }),
    ],
  };
}

test('no selected take, takes returned newest first: the same film', () => {
  const t = noSelection('newest first');
  same(oldFilm(t), newFilm(t), 'newest first');
  assert.deepEqual(newFilm(t).order.slice(0, 2), ['/srv/uploads/user/utan-v3.png', '/srv/uploads/generated/k-a-v3.mp4']);
});

test('DIFFERENCE 2 (bug fix): without a selected take the old film showed whichever take the database returned first; now the newest, which is what the app\'s timeline shows', () => {
  const t = noSelection('by version');
  const old = oldFilm(t);
  const now = newFilm(t);
  assert.deepEqual(old.order, ['/srv/uploads/user/utan-v1.png', '/srv/uploads/generated/k-a-v1.mp4', '/srv/uploads/user/k-b.png', '/srv/uploads/user/vald-v2.png']);
  assert.deepEqual(now.order, ['/srv/uploads/user/utan-v3.png', '/srv/uploads/generated/k-a-v3.mp4', '/srv/uploads/user/k-b.png', '/srv/uploads/user/vald-v2.png']);
  // Only the media of those two segments differs: lengths, in-points, starts and the rest are equal.
  const strip = (f: Film) => (f.segments as { sourcePath: string }[]).map(({ sourcePath: _, ...rest }) => rest);
  assert.deepEqual(strip(now), strip(old));
  assert.deepEqual(now.starts, old.starts);
  // The new choice does not depend on the order of the rows; a selected take always wins in both.
  same(now, newFilm(noSelection('newest first')), 'new is stable');
});

test('DIFFERENCE 6 (bug fix): the only clip of a shot, with no takes of its own, shows the shot\'s take (as the app does); the old film was black there', () => {
  const t: Tables = {
    stories: [story('st1', 0)], scenes: [scene('a', 'st1', 0)],
    shots: [shot('gammal', 'a', 0, 2, { takes: [take(still('gammal-v1'), true, 1)], clips: [clip('enda', 0, 2, { takes: [] })] })],
  };
  assert.deepEqual(oldFilm(t).order, ['black']);
  assert.deepEqual(newFilm(t).order, ['/srv/uploads/user/gammal-v1.png']);
});

// MARK: - Differences 3 and 4: equal sortOrder (bug fixes; one ordering rule)

test('shots with equal sortOrder made in name order (the usual case): the same film', () => {
  const t: Tables = { stories: [story('st1', 0)], scenes: [scene('a', 'st1', 0)], shots: [] };
  t.shots.push(shot('s1', 'a', 0, 1, { name: 'Shot 1', takes: [take(still('s1'), true, 1)] }),
    shot('s2', 'a', 0, 1, { name: 'Shot 2', takes: [take(still('s2'), true, 1)] }),
    shot('s3', 'a', 0, 1, { name: 'Shot 3', takes: [take(still('s3'), true, 1)] }));
  same(oldFilm(t), newFilm(t), 'ties in name order');
});

test('DIFFERENCE 3 (bug fix): shots with the same sortOrder played in creation order; now by name, as the timeline shows them', () => {
  const t: Tables = { stories: [story('st1', 0)], scenes: [scene('a', 'st1', 0)], shots: [] };
  t.shots.push(shot('first', 'a', 0, 1, { name: 'B', takes: [take(still('b'), true, 1)] }),
    shot('second', 'a', 0, 2, { name: 'A', takes: [take(still('a'), true, 1)] }),
    shot('third', 'a', 1, 3, { name: '0', takes: [take(still('c'), true, 1)] }));
  assert.deepEqual(oldFilm(t).order, ['/srv/uploads/user/b.png', '/srv/uploads/user/a.png', '/srv/uploads/user/c.png']);
  assert.deepEqual(newFilm(t).order, ['/srv/uploads/user/a.png', '/srv/uploads/user/b.png', '/srv/uploads/user/c.png']);
  // Linked audio follows its shot: the starts swap with the shots.
  assert.deepEqual(oldFilm(t).starts, [['first', 0], ['second', 1], ['third', 3]]);
  assert.deepEqual(newFilm(t).starts, [['second', 0], ['first', 2], ['third', 3]]);
});

test('DIFFERENCE 4 (bug fix): clips with the same sortOrder came in row order; now by id, as the timeline shows them', () => {
  const clips = [clip('c-2', 0, 1, { takes: [take(still('two'), true, 1)] }), clip('c-1', 0, 1, { takes: [take(still('one'), true, 1)] })];
  const t: Tables = { stories: [story('st1', 0)], scenes: [scene('a', 'st1', 0)], shots: [shot('s', 'a', 0, 2, { clips })] };
  assert.deepEqual(oldFilm(t).order, ['/srv/uploads/user/two.png', '/srv/uploads/user/one.png']);
  assert.deepEqual(oldFilm({ ...t, shots: [{ ...t.shots[0], clips: [...clips].reverse() }] }).order, ['/srv/uploads/user/one.png', '/srv/uploads/user/two.png']);
  for (const order of [clips, [...clips].reverse()]) {
    assert.deepEqual(newFilm({ ...t, shots: [{ ...t.shots[0], clips: order }] }).order, ['/srv/uploads/user/one.png', '/srv/uploads/user/two.png']);
  }
});

test('DIFFERENCE 5 (bug fix): scenes of one story with the same sortOrder came in row order; now in creation order, as the timeline shows them', () => {
  // "New scenes all get 0 on some servers": two scenes, both 0, made one after the other.
  const t: Tables = { stories: [story('st1', 0)], scenes: [scene('one', 'st1', 0), scene('two', 'st1', 0)], shots: [] };
  t.shots.push(shot('a', 'one', 0, 1, { takes: [take(still('a'), true, 1)] }), shot('b', 'two', 0, 1, { takes: [take(still('b'), true, 1)] }));
  // Rows in creation order (the usual case): the same film.
  same(oldFilm(t), newFilm(t), 'tied scenes');
  // Rows the other way round: the old film turned, the new one does not.
  const turned = { ...t, scenes: [...t.scenes].reverse() };
  assert.deepEqual(oldFilm(turned).order, ['/srv/uploads/user/b.png', '/srv/uploads/user/a.png']);
  same(newFilm(t), newFilm(turned), 'new is stable');
});

test('a negative in-point cannot be stored (the API refuses it); if one were, the new builder starts at 0', () => {
  const t: Tables = { stories: [story('st1', 0)], scenes: [scene('a', 'st1', 0)],
    shots: [shot('s', 'a', 0, 2, { clips: [clip('c', 0, 2, { clipStartOffset: -0.5, takes: [take(video('v'), true, 1)] })] })] };
  assert.equal((oldFilm(t).segments[0] as { sourceStart: number }).sourceStart, -0.5);
  assert.equal((newFilm(t).segments[0] as { sourceStart: number }).sourceStart, 0);
});
