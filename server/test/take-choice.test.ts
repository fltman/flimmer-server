/**
 * Which take the film shows. The fixture is the same file as the native app's
 * (TakeChoiceTests, ClipLayout.segments), so the timeline's picture and the render's are the
 * same take for the same data, also when the rows come in another order.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planPicture, posterTake, type ShotInput, type TakeInput } from '../src/lib/timeline-export.js';

type Row = { id: string; version: number; selected: boolean };
const fixture = JSON.parse(readFileSync(new URL('./fixtures/take-choice.json', import.meta.url), 'utf8')) as {
  cases: { name: string; takes: Row[]; clips: { id: string; sortOrder: number; takes: Row[] }[]; expected: (string | null)[] }[];
};
const take = (r: Row): TakeInput => ({
  id: r.id, isSelected: r.selected, version: r.version,
  asset: { url: `/uploads/user/${r.id}.png`, filename: `${r.id}.png`, mimeType: 'image/png' },
});
const chosen = (c: typeof fixture.cases[number], order: <T>(l: T[]) => T[]) => {
  const shot: ShotInput = {
    id: 's', sceneId: 'sc', name: 'S', sortOrder: 0, duration: 4,
    takes: order(c.takes).map(take),
    clips: c.clips.map((k) => ({ id: k.id, sortOrder: k.sortOrder, takes: order(k.takes).map(take) })),
  };
  return planPicture([{ id: 'sc', name: 'Scen', sortOrder: 0 }], [shot], (url) => '/srv' + url)
    .segments.map((s) => (s.kind === 'black' ? null : s.asset!.filename.replace('.png', '')));
};

for (const c of fixture.cases) {
  test(`take choice: ${c.name}`, () => {
    assert.deepEqual(chosen(c, (l) => l), c.expected);
    assert.deepEqual(chosen(c, (l) => [...l].reverse()), c.expected, 'the order of the rows does not matter');
    // The storyboard PDF and the share page show the shot's first picture, chosen by the same
    // rule from the rows as those routes load them: all the shot's takes with their clip ids.
    for (const order of [<T>(l: T[]) => l, <T>(l: T[]) => [...l].reverse()]) {
      const flat = order([...c.takes.map((t) => ({ ...t, isSelected: t.selected, clipId: null as string | null })),
        ...c.clips.flatMap((k) => k.takes.map((t) => ({ ...t, isSelected: t.selected, clipId: k.id as string | null })))]);
      assert.equal(posterTake(flat, order(c.clips))?.id ?? null, c.expected[0], 'poster');
    }
  });
}
