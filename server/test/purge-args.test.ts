/**
 * The arguments of `npm run purge:assets` and `npm run purge:structure`
 * (services/purge-args.ts): a command that deletes does not do it because a word was left out.
 * Dry unless `--apply`; `--apply` needs `--older-than`; `--dry-run` is still accepted. And the
 * closing lines of both commands. No database: the modules are imported with a URL nothing
 * connects to.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL || 'postgresql://test:test@127.0.0.1:1/none', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64) });
const { parsePurgeArgs, purgeUsage } = await import('../src/services/purge-args.js');
const { assetSummary, bytesText } = await import('../src/services/asset-purge.js');

const CWD = '/srv/flimmer/server';
const parse = (...args: string[]) => parsePurgeArgs(args, CWD);
const DAY = 86_400_000;

test('without --apply the command is a dry run, with or without an age', () => {
  assert.deepEqual(parse(), { olderThanMs: 0, olderThanGiven: false, apply: false, logFile: undefined, uploadsDir: '/srv/flimmer/server/uploads' });
  assert.deepEqual(parse('--older-than', '30d'), { olderThanMs: 30 * DAY, olderThanGiven: true, apply: false, logFile: undefined, uploadsDir: '/srv/flimmer/server/uploads' });
  // What an operator's cron job said until 2026-11-16: it no longer deletes.
  assert.equal((parse('--older-than=30d') as any).apply, false);
  // The old habit is accepted and changes nothing.
  assert.deepEqual(parse('--older-than', '30d', '--dry-run'), parse('--older-than', '30d'));
  assert.deepEqual(parse('--dry-run'), parse());
});

test('--apply purges, and only with an age', () => {
  assert.deepEqual(parse('--older-than', '12h', '--apply', '--log', 'p.jsonl', '--uploads', '/data/uploads'),
    { olderThanMs: DAY / 2, olderThanGiven: true, apply: true, logFile: '/srv/flimmer/server/p.jsonl', uploadsDir: '/data/uploads' });
  assert.equal((parse('--apply', '--older-than=90s') as any).apply, true);
  assert.deepEqual(parse('--apply'), { error: '--apply needs --older-than (nothing is removed without an age).' });
  assert.deepEqual(parse('--apply', '--log', 'x'), { error: '--apply needs --older-than (nothing is removed without an age).' });
  assert.deepEqual(parse('--older-than', '30d', '--apply', '--dry-run'), { error: '--apply and --dry-run contradict each other: give one of them.' });
});

test('anything it does not understand is refused, never guessed', () => {
  assert.deepEqual(parse('--older-than', 'soon', '--apply'), { error: 'Not an age: soon' });
  assert.deepEqual(parse('--older-than'), { error: '--older-than needs a value' });
  assert.deepEqual(parse('--log'), { error: '--log needs a value' });
  assert.deepEqual(parse('--aply', '--older-than', '30d'), { error: 'Unknown argument: --aply' });
  assert.deepEqual(parse('--force'), { error: 'Unknown argument: --force' });
  assert.match(purgeUsage('purge:assets'), /Without --apply nothing is removed/);
});

test('the asset purge ends by saying how many rows and files, and the space', () => {
  const file = (size: number) => ({ path: '/x', url: '/uploads/x', size, assetId: 'a', timestamp: 't' });
  const report = { cutoff: 'c', logFile: null, purged: ['a', 'b'], skipped: [{ assetId: 'c', usedBy: [] }],
    files: [file(1024 * 1024), file(512 * 1024)], kept: [{ path: '/k', url: '/uploads/k', assetId: 'a', reason: 'shared' as const }] };
  assert.deepEqual(assetSummary({ ...report, dryRun: true }), [
    'Would purge 2 asset(s) (each with its versions); 1 skipped (in use again).',
    '  files that would be deleted: 2, 1572864 bytes (1.5 MB) would be freed',
    '  files kept: 1 that another row refers to, 0 not on disk',
    'Nothing was changed: this was a dry run. To purge, run again with --apply.',
  ]);
  assert.deepEqual(assetSummary({ ...report, dryRun: false }).slice(0, 2), [
    'Purged 2 asset(s) (each with its versions); 1 skipped (in use again).',
    '  files deleted: 2, 1572864 bytes (1.5 MB) freed',
  ]);
  assert.deepEqual([bytesText(0), bytesText(1023), bytesText(1536)], ['0 bytes', '1023 bytes', '1536 bytes (1.5 KB)']);
});

test('both commands take their arguments from the one place, and none purges by default', () => {
  const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli');
  for (const name of ['purge-assets.ts', 'purge-structure.ts']) {
    const source = fs.readFileSync(path.join(scripts, name), 'utf8');
    assert.ok(source.includes('parsePurgeArgs(process.argv.slice(2))'), name);
    assert.ok(source.includes('dryRun: !args.apply'), name);
    assert.ok(!/let dryRun = false/.test(source), name);
  }
});
