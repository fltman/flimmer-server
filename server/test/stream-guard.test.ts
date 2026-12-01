import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createStreamGuard } from '../src/lib/stream-guard.js';

function fakeRes() {
  const e = new EventEmitter() as EventEmitter & { writableEnded: boolean };
  e.writableEnded = false;
  return e;
}

test('aborts with reason timeout after the deadline', async () => {
  const res = fakeRes();
  const g = createStreamGuard(res, 20);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(g.signal.aborted, true);
  assert.equal(g.reason, 'timeout');
});

test('aborts with reason disconnect when the response closes early', () => {
  const res = fakeRes();
  const g = createStreamGuard(res, 10_000);
  res.emit('close');
  assert.equal(g.signal.aborted, true);
  assert.equal(g.reason, 'disconnect');
});

test('a normal end does not abort, and dispose cancels the deadline', async () => {
  const res = fakeRes();
  const g = createStreamGuard(res, 20);
  res.writableEnded = true;
  res.emit('close');
  g.dispose();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(g.signal.aborted, false);
  assert.equal(g.reason, null);
});
