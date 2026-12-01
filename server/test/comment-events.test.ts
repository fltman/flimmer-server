import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commentDeletedEvent, commentEvent, commentJson, type CommentRow } from '../src/lib/comment-events.js';

const row: CommentRow = {
  id: 'c1', targetType: 'scene', targetId: 's1', userId: 'u1', content: 'Hej',
  pinX: 12.5, pinY: -3, parentId: null, resolved: false, resolvedById: null, resolvedAt: null,
  createdAt: new Date('2026-01-02T03:04:05Z'), updatedAt: new Date('2026-01-02T03:04:05Z'),
};
const scope = { workspaceId: 'w1', projectId: 'p1' };
const now = new Date('2026-01-02T03:04:06Z');

test('comment:created carries the comment as GET /comments returns it', () => {
  const event = commentEvent('comment:created', row, { name: 'Alice', email: 'alice@example.com', avatarUrl: null }, scope, now);
  assert.equal(event.type, 'comment:created');
  assert.equal(event.timestamp, '2026-01-02T03:04:06.000Z');
  assert.deepEqual(event.payload, {
    comment: {
      id: 'c1', targetType: 'scene', targetId: 's1', userId: 'u1', content: 'Hej',
      pinX: 12.5, pinY: -3, parentId: null, resolved: false, resolvedById: null, resolvedAt: null,
      createdAt: '2026-01-02T03:04:05.000Z', updatedAt: '2026-01-02T03:04:05.000Z',
      user: { name: 'Alice', avatarUrl: null },
    },
    projectId: 'p1',
    workspaceId: 'w1',
  });
  // The author's email is not broadcast.
  assert.doesNotMatch(JSON.stringify(event), /alice@example\.com/);
});

test('comment:resolved reports both resolving and re-opening', () => {
  const resolved = commentEvent('comment:resolved',
    { ...row, resolved: true, resolvedById: 'u2', resolvedAt: new Date('2026-01-03T00:00:00Z') }, null, scope, now);
  assert.equal(resolved.payload.comment.resolved, true);
  assert.equal(resolved.payload.comment.resolvedAt, '2026-01-03T00:00:00.000Z');
  assert.equal(resolved.payload.comment.user, null);
  assert.equal(commentEvent('comment:resolved', row, null, scope, now).payload.comment.resolved, false);
});

test('comment:updated keeps string dates and replies keep their parent', () => {
  const reply = { ...row, id: 'c2', parentId: 'c1', pinX: null, pinY: null, createdAt: '2026-01-02T04:00:00.000Z', updatedAt: '2026-01-02T05:00:00.000Z' };
  const json = commentJson(reply, { name: null });
  assert.equal(json.parentId, 'c1');
  assert.equal(json.pinX, null);
  assert.equal(json.updatedAt, '2026-01-02T05:00:00.000Z');
  assert.equal(json.user, null);
  assert.equal(commentEvent('comment:updated', reply, null, { workspaceId: 'w1', projectId: null }, now).payload.projectId, null);
});

test('comment:deleted lists the comment and its replies once', () => {
  const event = commentDeletedEvent(row, ['c2', 'c3', 'c2'], scope, now);
  assert.equal(event.type, 'comment:deleted');
  assert.deepEqual(event.payload, {
    id: 'c1', targetType: 'scene', targetId: 's1', parentId: null,
    deletedIds: ['c1', 'c2', 'c3'], projectId: 'p1', workspaceId: 'w1',
  });
});
