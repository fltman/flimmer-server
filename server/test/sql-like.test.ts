import { test } from 'node:test';
import assert from 'node:assert/strict';
import { containsPattern, escapeLike } from '../src/lib/sql-like.js';

test('LIKE metacharacters are escaped', () => {
  assert.equal(escapeLike('100%_a\\b'), '100\\%\\_a\\\\b');
  assert.equal(containsPattern('50%'), '%50\\%%');
  assert.equal(containsPattern('plain'), '%plain%');
});
