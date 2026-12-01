import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { dueDateField, settingChange } from '../src/lib/patch-fields.js';

const schema = z.object({ dueDate: dueDateField });

test('a calendar day is stored as noon UTC', () => {
  const { dueDate } = schema.parse({ dueDate: '2026-11-20' });
  assert.equal((dueDate as Date).toISOString(), '2026-11-20T12:00:00.000Z');
});

test('an ISO timestamp is kept as is', () => {
  const { dueDate } = schema.parse({ dueDate: '2026-11-20T08:30:00+01:00' });
  assert.equal((dueDate as Date).toISOString(), '2026-11-20T07:30:00.000Z');
});

test('null clears the due date and a missing field leaves it', () => {
  assert.equal(schema.parse({ dueDate: null }).dueDate, null);
  assert.equal('dueDate' in schema.parse({}) ? schema.parse({}).dueDate : undefined, undefined);
});

test('nonsense dates are rejected', () => {
  assert.throws(() => schema.parse({ dueDate: '2026-13-45' }));
  assert.throws(() => schema.parse({ dueDate: 'tomorrow' }));
});

test('settings: absent keeps, null or empty clears, a string sets', () => {
  assert.deepEqual(settingChange(undefined), { kind: 'keep' });
  assert.deepEqual(settingChange(null), { kind: 'clear' });
  assert.deepEqual(settingChange('  '), { kind: 'clear' });
  assert.deepEqual(settingChange(' fal-ai/x '), { kind: 'set', value: 'fal-ai/x' });
  assert.deepEqual(settingChange(42), { kind: 'keep' });
});
