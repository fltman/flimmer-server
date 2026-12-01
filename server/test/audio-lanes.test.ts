import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nextTrackName, packLanes, planLinkedAudio, planTracks, type LaneClip, type StoryTimeline } from '../src/lib/audio-lanes.js';
import { checkTrackName, currentTrackName, trackNamerFrom, trackNaming } from '../src/lib/track-names.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/audio-lanes.json', import.meta.url), 'utf8'));

const clip = (c: any): LaneClip => ({
  id: c.id, sceneId: c.sceneId ?? null, linkedShotId: c.linkedShotId ?? null, clipRelativeOffset: c.clipRelativeOffset ?? 0,
  timelineOffset: c.timelineOffset ?? 0, startTime: c.startTime ?? 0, endTime: c.endTime ?? 0, duration: c.duration ?? 0,
  createdAt: c.createdAt, trackId: c.trackId ?? null,
});

for (const c of fixture.cases) {
  test(`lanes as the app packs them: ${c.name}`, () => {
    const { lanes, count } = packLanes(c.timeline, c.clips.map(clip));
    assert.deepEqual(Object.fromEntries(lanes), c.lanes);
    assert.equal(count, c.laneCount);
  });
}

test('a project without tracks gets "Audio 1…n" (the default name) from the packing; without clips, none', () => {
  const c = fixture.cases[0];
  const plan = planTracks({ timelines: [c.timeline], clips: c.clips.map(clip), tracks: [] });
  assert.deepEqual(plan.create, ['Audio 1', 'Audio 2']);
  assert.deepEqual(Object.fromEntries(plan.assign.map((a) => [a.clipId, a.track])),
    { a: { created: 0 }, b: { created: 1 }, c: { created: 0 } });
  // Lazy: a project without audio gets no empty "Audio 1"; its first clip brings one.
  assert.deepEqual(planTracks({ timelines: [], clips: [], tracks: [] }), { create: [], assign: [] });
  assert.deepEqual(planTracks({ timelines: [c.timeline], clips: [], tracks: [] }), { create: [], assign: [] });
  const first = clip({ id: 'first', sceneId: 'gone', timelineOffset: 0, endTime: 1, duration: 1, createdAt: '1' });
  assert.deepEqual(planTracks({ timelines: [c.timeline], clips: [first], tracks: [] }),
    { create: ['Audio 1'], assign: [{ clipId: 'first', track: { created: 0 } }] });
});

test('clips without a track go to the first track where they fit, or a new one; placed clips are never touched', () => {
  const timeline = { sceneIds: ['sc1'], shots: [] };
  const clips = [
    clip({ id: 'x', sceneId: 'sc1', timelineOffset: 0, endTime: 4, duration: 4, createdAt: '2026-01-01T00:00:00.000Z', trackId: 'T1' }),
    clip({ id: 'y', sceneId: 'sc1', timelineOffset: 0, endTime: 4, duration: 4, createdAt: '2026-01-01T00:00:01.000Z', trackId: 'T2' }),
    clip({ id: 'fitsT1', sceneId: 'sc1', timelineOffset: 5, endTime: 1, duration: 1, createdAt: '2026-01-02T00:00:00.000Z' }),
    clip({ id: 'needsNew', sceneId: 'sc1', timelineOffset: 1, endTime: 1, duration: 1, createdAt: '2026-01-03T00:00:00.000Z' }),
    clip({ id: 'nowFitsNew', sceneId: 'sc1', timelineOffset: 3, endTime: 1, duration: 1, createdAt: '2026-01-04T00:00:00.000Z' }),
  ];
  const plan = planTracks({ timelines: [timeline], clips, tracks: [{ id: 'T2', position: 1 }, { id: 'T1', position: 0 }] });
  assert.deepEqual(plan.create, ['Audio 3']);
  assert.deepEqual(plan.assign, [
    { clipId: 'fitsT1', track: { existing: 'T1' } },
    { clipId: 'needsNew', track: { created: 0 } },
    { clipId: 'nowFitsNew', track: { created: 0 } },
  ]);
  // Nothing to do the second time.
  const placed = clips.map((c) => ({ ...c, trackId: c.trackId ?? 'T1' }));
  assert.deepEqual(planTracks({ timelines: [timeline], clips: placed, tracks: [{ id: 'T1', position: 0 }, { id: 'T2', position: 1 }] }),
    { create: [], assign: [] });
});

test('a clip on several stories must fit on each; a clip on none goes to the first track', () => {
  const story1 = { sceneIds: ['a'], shots: [] };
  const story2 = { sceneIds: ['b'], shots: [] };
  const clips = [
    clip({ id: 'onA', sceneId: 'a', timelineOffset: 0, endTime: 5, duration: 5, createdAt: '1', trackId: 'T1' }),
    clip({ id: 'onB', sceneId: 'b', timelineOffset: 10, endTime: 5, duration: 5, createdAt: '2', trackId: 'T1' }),
    // No scene: shows on both stories, and overlaps onB on story 2.
    clip({ id: 'everywhere', sceneId: null, timelineOffset: 11, endTime: 1, duration: 1, createdAt: '3' }),
    clip({ id: 'nowhere', sceneId: 'gone', timelineOffset: 0, endTime: 1, duration: 1, createdAt: '4' }),
  ];
  const plan = planTracks({ timelines: [story1, story2], clips, tracks: [{ id: 'T1', position: 0 }] });
  assert.deepEqual(plan.assign, [
    { clipId: 'everywhere', track: { created: 0 } },
    { clipId: 'nowhere', track: { existing: 'T1' } },
  ]);
});

test('a new clip never goes into a locked track', () => {
  const timeline = { sceneIds: ['sc1'], shots: [] };
  const clips = [clip({ id: 'new', sceneId: 'sc1', timelineOffset: 0, endTime: 1, duration: 1, createdAt: '1' })];
  const plan = planTracks({ timelines: [timeline], clips, tracks: [{ id: 'L', position: 0, locked: true }, { id: 'U', position: 1 }] });
  assert.deepEqual(plan.assign, [{ clipId: 'new', track: { existing: 'U' } }]);
  const onlyLocked = planTracks({ timelines: [timeline], clips, tracks: [{ id: 'L', position: 0, locked: true }] });
  assert.deepEqual(onlyLocked, { create: ['Audio 2'], assign: [{ clipId: 'new', track: { created: 0 } }] });
});

// MARK: - Linked audio when shots move

test('linked audio: a clip that would overlap moves to the first unlocked track with room, or a new one', () => {
  const timeline = (order: string[]): StoryTimeline => ({
    sceneIds: ['A'], shots: order.map((id) => ({ id, sceneId: 'A', duration: 2 })),
  });
  const before = [timeline(['s1', 's2', 's3'])];   // s1 0–2, s2 2–4, s3 4–6
  const after = [timeline(['s2', 's3', 's1'])];    // s1 now 4–6
  const tracks = [{ id: 'T1', position: 0, name: 'Ljud 1' }, { id: 'T2', position: 1, name: 'Musik', locked: true }, { id: 'T3', position: 2, name: 'Ljud 3' }];
  const linked = clip({ id: 'L', sceneId: 'A', linkedShotId: 's1', endTime: 2, duration: 2, createdAt: '1', trackId: 'T1' });
  const free = (id: string, track: string, at: number) => clip({ id, sceneId: 'A', timelineOffset: at, endTime: 2, duration: 2, createdAt: '2', trackId: track });

  // Room in its own track: nothing changes.
  assert.deepEqual(planLinkedAudio({ before, after, tracks, movingShotIds: ['s1'], clips: [linked, free('f', 'T1', 0)] }),
    { locked: [], create: [], moves: [] });
  // On top of a free clip: the next unlocked track with room (Musik is locked and skipped).
  assert.deepEqual(planLinkedAudio({ before, after, tracks, movingShotIds: ['s1'], clips: [linked, free('f', 'T1', 4)] }),
    { locked: [], create: [], moves: [{ clipId: 'L', from: 'T1', track: { existing: 'T3' } }] });
  // No room anywhere: a new track, named after the free "Audio n" (the default).
  assert.deepEqual(planLinkedAudio({ before, after, tracks, movingShotIds: ['s1'], clips: [linked, free('f', 'T1', 4), free('g', 'T3', 5)] }),
    { locked: [], create: ['Audio 4'], moves: [{ clipId: 'L', from: 'T1', track: { created: 0 } }] });
  // In a locked track: refused, nothing planned.
  assert.deepEqual(planLinkedAudio({ before, after, tracks, movingShotIds: ['s1'], clips: [{ ...linked, trackId: 'T2' }] }),
    { locked: [{ clipId: 'L', trackId: 'T2' }], create: [], moves: [] });
  // A clip linked to a shot that only shifted (s3) gives way too, after the moving shot's clip.
  const shifted = clip({ id: 'S', sceneId: 'A', linkedShotId: 's3', endTime: 2, duration: 2, createdAt: '0', trackId: 'T1' });
  // s3 was 4–6, now 2–4; L now 4–6: no overlap between them. Put a free clip at 2–4 in T1.
  assert.deepEqual(planLinkedAudio({ before, after, tracks, movingShotIds: ['s1'], clips: [linked, shifted, free('f', 'T1', 2)] }),
    { locked: [], create: [], moves: [{ clipId: 'S', from: 'T1', track: { existing: 'T3' } }] });
  // A length change (no moving shot) is refused by a linked clip in a locked track that it
  // shifts (S, s3 shifted from 4 to 2), not by one that stays put (L's s1 did not shift).
  const lengthAfter = [{ sceneIds: ['A'], shots: [{ id: 's1', sceneId: 'A', duration: 2 }, { id: 's2', sceneId: 'A', duration: 0.5 }, { id: 's3', sceneId: 'A', duration: 2 }] }];
  assert.deepEqual(planLinkedAudio({ before, after: lengthAfter, tracks, movingShotIds: [], refuseShiftedLocked: true,
    clips: [{ ...linked, trackId: 'T2' }, { ...shifted, trackId: 'T2' }] }),
  { locked: [{ clipId: 'S', trackId: 'T2' }], create: [], moves: [] });
  // Without the option (a move), a shifted clip in a locked track just stays.
  assert.deepEqual(planLinkedAudio({ before, after: lengthAfter, tracks, movingShotIds: [],
    clips: [{ ...linked, trackId: 'T2' }, { ...shifted, trackId: 'T2' }] }),
  { locked: [], create: [], moves: [] });
  // Free clips never move, and nothing happens when nothing shifted.
  assert.deepEqual(planLinkedAudio({ before, after: before, tracks, movingShotIds: [], clips: [linked, free('f', 'T1', 0), free('g', 'T1', 1)] }),
    { locked: [], create: [], moves: [] });
});

// MARK: - Names of the tracks the server makes (lib/track-names.ts)

test('new tracks are named after the pattern the app sent in its language; without one, the English "Audio n"', () => {
  const audio = trackNamerFrom(encodeURIComponent('Audio {n}'));
  const c = fixture.cases[0];
  assert.deepEqual(planTracks({ timelines: [c.timeline], clips: c.clips.map(clip), tracks: [], name: audio }).create, ['Audio 1', 'Audio 2']);
  // The first free n, whatever language the other tracks were made in.
  assert.equal(nextTrackName(['Ljud 1', 'Audio 3'], 2, audio), 'Audio 4');
  assert.equal(nextTrackName(['Ljud 1', 'Ljud 3'], 2), 'Audio 3', 'the default is English');
  const ljud = trackNamerFrom(encodeURIComponent('Ljud {n}'));
  assert.equal(nextTrackName(['Ljud 1', 'Ljud 3'], 2, ljud), 'Ljud 4');
  const timeline = (order: string[]): StoryTimeline => ({ sceneIds: ['A'], shots: order.map((id) => ({ id, sceneId: 'A', duration: 2 })) });
  const tracks = [{ id: 'T1', position: 0, name: 'Ljud 1' }];
  const linked = clip({ id: 'L', sceneId: 'A', linkedShotId: 's1', endTime: 2, duration: 2, createdAt: '1', trackId: 'T1' });
  const free = clip({ id: 'f', sceneId: 'A', timelineOffset: 2, endTime: 2, duration: 2, createdAt: '2', trackId: 'T1' });
  const move = { before: [timeline(['s1', 's2'])], after: [timeline(['s2', 's1'])], tracks, movingShotIds: ['s1'], clips: [linked, free] };
  assert.deepEqual(planLinkedAudio({ ...move, name: audio }).create, ['Audio 2']);
  assert.deepEqual(planLinkedAudio(move).create, ['Audio 2']);
});

test('the header\'s pattern: one {n}, at most 40 characters, no control characters, percent-encoded, a name besides the number; anything else is refused by name', () => {
  const named = (raw: string | string[] | undefined) => trackNamerFrom(raw)(3);
  assert.equal(named('Audio%20%7Bn%7D'), 'Audio 3');
  assert.equal(named(encodeURIComponent('Spår {n}')), 'Spår 3');
  assert.equal(named(['Audio%20%7Bn%7D', 'x']), 'Audio 3');
  assert.equal(named(encodeURIComponent(`${'A'.repeat(36)} {n}`)), `${'A'.repeat(36)} 3`, '40 characters with {n}');
  // No header: the server's English default.
  assert.equal(named(undefined), 'Audio 3');
  assert.deepEqual(checkTrackName(undefined), { namer: checkTrackName(undefined).namer! });
  const refused = (raw: string) => { const c = checkTrackName(raw); return 'refused' in c ? c.refused : null; };
  assert.equal(refused(''), 'needs_one_n');
  assert.equal(refused('Audio'), 'needs_one_n');
  assert.equal(refused(encodeURIComponent('{n} {n}')), 'needs_one_n');
  assert.equal(refused(encodeURIComponent(' {n} ')), 'only_the_number');
  assert.equal(refused('%E0%A4%A'), 'not_percent_encoded');
  assert.equal(refused(encodeURIComponent('Audio\n{n}')), 'control_characters');
  assert.equal(refused(encodeURIComponent('Audio\u0007 {n}')), 'control_characters');
  assert.equal(refused(encodeURIComponent(`${'A'.repeat(37)} {n}`)), 'too_long');
  // Outside a request (the migration script): the default.
  assert.equal(currentTrackName()(1), 'Audio 1');
});

test('a request with a header the server does not take is refused with its code before anything is done; one without gets "Audio n"', async () => {
  const sent: Array<{ status: number; body: any }> = [];
  const res = { status(code: number) { return { json(body: any) { sent.push({ status: code, body }); } }; } } as any;
  let reached: string | null = null;
  trackNaming({ headers: { 'x-flimmer-track-name': encodeURIComponent('Spår {n} {n}') } } as any, res, () => { reached = 'yes'; });
  assert.equal(reached, null, 'nothing ran');
  assert.equal(sent[0].status, 400);
  assert.equal(sent[0].body.code, 'invalid_track_name');
  assert.equal(sent[0].body.reason, 'needs_one_n');
  trackNaming({ headers: {} } as any, res, () => { reached = currentTrackName()(2); });
  assert.equal(reached, 'Audio 2');
  trackNaming({ headers: { 'x-flimmer-track-name': encodeURIComponent('Ljud {n}') } } as any, res, () => { reached = currentTrackName()(2); });
  assert.equal(reached, 'Ljud 2', 'the name is the app\'s, kept as content');
});
