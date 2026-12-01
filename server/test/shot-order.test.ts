/**
 * One shot order. Every consumer that can be run without a database gets the same shots and
 * must put them in the same order: the fixture's `expected`, which the native app's test
 * (ShotOrderTests, same JSON file) checks its own sort against. The database consumers
 * (track planning, shot moves, GET /scenes/:id, the render's rows) are in
 * `tracks-moves-db.test.ts` and `export-db.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { compareShots, sortShots } from '../src/lib/shot-order.js';
import { buildCsv, buildEdl, buildFcpXml, layoutTimeline, planPicture, renderInputs, TIMELINE_DEFAULTS, type ShotInput, type TimelineModel } from '../src/lib/timeline-export.js';
import { orderShotsByScene } from '../src/lib/radio-play.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/shot-order.json', import.meta.url), 'utf8')) as {
  shots: { id: string; name: string; sortOrder: number }[]; expected: string[];
};
const scenes = [{ id: 'sc', name: 'Scen', sortOrder: 0 }];
/** The fixture's shots as rows of one scene, created in the order of the file, each with a
 * picture named after its id. */
const rows = (list = fixture.shots): ShotInput[] => list.map((s, i) => ({
  ...s, sceneId: 'sc', duration: 1, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
  takes: [{ isSelected: true, version: 1, asset: { url: `/uploads/user/${s.id}.png`, filename: `${s.id}.png`, mimeType: 'image/png' } }],
}));
const resolve = (url: string) => '/srv' + url;
const rotations = <T>(list: T[]) => [list, [...list].reverse(), [...list.slice(5), ...list.slice(0, 5)]];

test('the rule: sortOrder, then the name by code point, then the id', () => {
  assert.deepEqual(sortShots(fixture.shots).map((s) => s.id), fixture.expected);
  const by = (a: string, b: string) => compareShots({ id: 'x', name: a, sortOrder: 0 }, { id: 'x', name: b, sortOrder: 0 });
  assert.ok(by('Shot 10', 'Shot 2') < 0, 'no natural number order');
  assert.ok(by('B', 'a') < 0 && by('Z', 'Å') < 0, 'no locale');
  assert.equal(by('É', 'É'), 0, 'composed and decomposed are the same name');
  assert.ok(by('ﬁ', '\u{1F600}') < 0, 'code points, not UTF-16 units');
  assert.ok(compareShots({ id: 'a', name: 'z', sortOrder: 0 }, { id: 'b', name: 'a', sortOrder: 1 }) < 0, 'sortOrder first');
  assert.ok(compareShots({ id: 'a', name: 'n', sortOrder: 0 }, { id: 'b', name: 'n', sortOrder: 0 }) < 0, 'the id last');
  assert.ok(compareShots({ id: 'a', name: null, sortOrder: null }, { id: 'b', name: '', sortOrder: 0 }) < 0, 'missing values are 0 and ""');
});

test('the render, every export, the radio play and the animatic agree, whatever order the rows come in', () => {
  for (const list of rotations(fixture.shots)) {
    const picture = planPicture(scenes, rows(list), resolve);
    // The render's content list.
    assert.deepEqual(renderInputs(picture, false).map((s) => s.sourcePath.replace(/^.*\/|\.png$/g, '')), fixture.expected, 'render');
    assert.deepEqual([...picture.shotStarts.keys()], fixture.expected, 'shot starts (linked audio)');
    // The exports are written from the same plan: read the order back from each file.
    const model: TimelineModel = { projectName: 'Ordning', format: { ...TIMELINE_DEFAULTS }, picture, audio: [], media: new Map(), mediaSrc: (p) => 'file://' + p };
    const layout = layoutTimeline(model);
    assert.deepEqual(layout.spine.map((i) => i.seg.shot.id), fixture.expected, 'layout');
    const ids = (text: string) => [...text.matchAll(/id-\d\d(?=\.png)/g)].map((m) => m[0]);
    assert.deepEqual([...buildFcpXml(model).matchAll(/src="[^"]*\/(id-\d\d)\.png"/g)].map((m) => m[1]), fixture.expected, 'fcpxml assets, in order of use');
    assert.deepEqual(ids(buildEdl(model)), fixture.expected, 'edl');
    const names = sortShots(fixture.shots).map((s) => s.name);
    assert.deepEqual(buildCsv(model).split('\n').slice(1).map((l) => JSON.parse(`[${l}]`)[2]), names, 'csv');
    // Radio play and animatic.
    assert.deepEqual(orderShotsByScene(scenes, rows(list)).map((s) => s.id), fixture.expected, 'radio play / animatic');
  }
});

test('nothing in the server sorts shots by sortOrder on its own', () => {
  // A shot sort outside lib/shot-order.ts is a second rule waiting to disagree. Known sorts of
  // OTHER things by sortOrder (scenes, clips, stories, presets…) are listed here by file.
  const allowed: Record<string, number> = {
    'lib/shot-order.ts': 1, 'lib/timeline-export.ts': 2, 'lib/radio-play.ts': 1, 'services/shot-moves.ts': 1,
  };
  const found: Record<string, number> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.name.endsWith('.ts')) continue;
      const n = [...readFileSync(path, 'utf8').matchAll(/\.sortOrder\b[^\n]*-[^\n]*\.sortOrder\b/g)].length;
      if (n > 0) found[path.split('/src/')[1]] = n;
    }
  };
  walk(new URL('../src', import.meta.url).pathname);
  assert.deepEqual(found, allowed);
});
