import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planChangeEvents, planContinuityIssues } from '../src/lib/issue-dedupe.js';

const ctx = (existing: any[] = []) => ({
  existing,
  entityIds: { character: new Map([['anna', 'char-anna']]), location: new Map(), prop: new Map([['cup', 'prop-cup']]) },
  projectSceneIds: new Set(['s1', 's2']),
});

const llm = [
  { type: 'costume', severity: 'error', description: 'Anna changes coat', sceneIds: ['s2', 's1'], entityType: 'character', entityName: 'Anna' },
  { type: 'prop', severity: 'warning', description: 'Cup disappears', sceneIds: ['s1', 'foreign'], entityType: 'prop', entityName: 'CUP' },
];

test('continuity: first run inserts everything, with ids resolved and foreign scenes dropped', () => {
  const rows = planContinuityIssues(llm, ctx());
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { type: 'costume', severity: 'error', description: 'Anna changes coat', sceneIds: ['s2', 's1'], entityType: 'character', entityId: 'char-anna' });
  assert.deepEqual(rows[1].sceneIds, ['s1']);
  assert.equal(rows[1].entityId, 'prop-cup');
});

test('continuity: re-run against existing open/dismissed issues inserts nothing; resolved ones do not block', () => {
  const first = planContinuityIssues(llm, ctx());
  const asOpen = first.map((r) => ({ ...r, status: 'open' }));
  assert.deepEqual(planContinuityIssues(llm, ctx(asOpen)), []);
  // Same text with different case/whitespace and scene order is still a duplicate.
  const variant = [{ ...llm[0], description: '  anna  CHANGES coat ', sceneIds: ['s1', 's2'] }];
  assert.deepEqual(planContinuityIssues(variant, ctx(asOpen)), []);
  assert.deepEqual(planContinuityIssues(llm, ctx(first.map((r) => ({ ...r, status: 'dismissed' })))), []);
  assert.equal(planContinuityIssues(llm, ctx(first.map((r) => ({ ...r, status: 'resolved' })))).length, 2);
});

test('continuity: duplicates within one LLM answer and invalid values are normalised', () => {
  const rows = planContinuityIssues([llm[0], llm[0], { type: 'nonsense', severity: 'huge', description: 'x', entityType: 'alien' }, { description: '' }, 'junk'], ctx());
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], { type: 'custom', severity: 'warning', description: 'x', sceneIds: [], entityType: null, entityId: null });
  assert.deepEqual(planContinuityIssues({ not: 'an array' }, ctx()), []);
});

test('changes: re-running propagate does not duplicate pending events of the same source', () => {
  const src = { sourceType: 'character', sourceId: 'c1' };
  const impacts = [
    { changeType: 'updated', changeSummary: 'Update costume notes', affectedEntities: [{ type: 'scene', id: 's1', name: 'S1' }, { bogus: true }] },
    { changeType: 'weird', changeSummary: 'Reschedule day 2' },
  ];
  const rows = planChangeEvents(impacts, src, []);
  assert.deepEqual(rows, [
    { changeType: 'updated', changeSummary: 'Update costume notes', affectedEntities: [{ type: 'scene', id: 's1', name: 'S1' }] },
    { changeType: 'updated', changeSummary: 'Reschedule day 2', affectedEntities: [] },
  ]);
  const existing = rows.map((r) => ({ ...r, ...src, propagationStatus: 'pending' }));
  assert.deepEqual(planChangeEvents(impacts, src, existing), []);
  assert.equal(planChangeEvents(impacts, { ...src, sourceId: 'c2' }, existing).length, 2); // other source
  assert.equal(planChangeEvents(impacts, src, existing.map((e) => ({ ...e, propagationStatus: 'applied' }))).length, 2);
});
