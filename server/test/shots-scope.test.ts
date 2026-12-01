/**
 * Soft-deleted shots must never show: every query that reads the `shots` table carries the
 * scope from src/db/active.ts (`activeShot`, `activeShotsWith`, `activeShotSql`) or an explicit
 * `deletedAt`/`deleted_at` filter. The few that deliberately read deleted shots too (restore,
 * snapshots, admin) say so with a marker comment `// shots-scope: <reason>` on the line or up
 * to three lines above, and the reason must be one of `ALLOWED_REASONS`.
 *
 * No database: this reads the server source. The detector is test/helpers/scope-detector.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findUnscopedQueries, tsFiles } from './helpers/scope-detector.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

/** Files that only resolve ids (never list shots): a deleted shot's project must still resolve,
 * or restoring it would be refused by the policy. */
const ALLOWED_FILES: Record<string, string> = {
  'services/access.ts': 'access: resolves the project of any shot id, deleted ones included (restore)',
};

const SHOTS = { table: 'shots', helpers: ['activeShot', 'activeShotsWith', 'activeShotSql'] };
const findUnscopedShotQueries = (source: string) => findUnscopedQueries(source, SHOTS);

// MARK: - The detector itself

test('detector: flags unscoped reads in every form', () => {
  const samples = [
    `const rows = await db.select().from(shots).where(eq(shots.sceneId, id));`,
    `const s = await db.query.shots.findMany({ where: inArray(shots.sceneId, ids) });`,
    `const r = await db.select({ n: stories.name }).from(stories)\n  .innerJoin(shots, eq(shots.sceneId, scenes.id));`,
    `await db.execute(sql\`select id from shots where scene_id = \${id}\`);`,
    `await db.execute(sql\`select 1 from scenes sc join shots sh on sh.scene_id = sc.id\`);`,
    `const scene = await db.query.scenes.findFirst({ with: { shots: true } });`,
    `const scene = await db.query.scenes.findFirst({\n  with: {\n    clips: true,\n    shots: { orderBy: (s, { asc }) => [asc(s.sortOrder)] },\n  },\n});`,
  ];
  for (const s of samples) assert.equal(findUnscopedShotQueries(s).length, 1, s);
});

test('detector: accepts the scope, an explicit filter and allowed markers', () => {
  const ok = [
    `const rows = await db.select().from(shots).where(and(eq(shots.sceneId, id), activeShot));`,
    `const s = await db.query.shots.findMany({\n  where: and(inArray(shots.sceneId, ids), isNull(shots.deletedAt)),\n});`,
    `const r = await db.select().from(stories)\n  .innerJoin(shots, eq(shots.sceneId, scenes.id))\n  .where(and(eq(stories.projectId, p), activeShot));`,
    `await db.execute(sql\`select id from shots sh where sh.scene_id = \${id} and \${activeShotSql('sh')}\`);`,
    `const scene = await db.query.scenes.findFirst({ with: { shots: { where: activeShotsWith } } });`,
    `// shots-scope: restore (brings the shot back)\nconst [row] = await db.select().from(shots).where(eq(shots.id, id));`,
    // Not queries: a type, a data literal, prose in a prompt, a comment.
    `type T = { shots: { id: string }[] };`,
    `const tpl = { name: 'x', shots: [{ name: 'a' }] };`,
    `const prompt = 'Pick the best of the shots: a, b';`,
    `// db.select().from(shots)`,
  ];
  for (const s of ok) assert.deepEqual(findUnscopedShotQueries(s), [], s);
});

test('detector: a marker with an unknown reason does not excuse the query', () => {
  const f = findUnscopedShotQueries(`// shots-scope: because\nconst rows = await db.select().from(shots);`);
  assert.equal(f.length, 1);
  assert.match(f[0].problem, /not allowed/);
});

// MARK: - The server source

test('every query on shots in server/src is scoped to active shots (or explicitly allowed)', () => {
  const problems: string[] = [];
  for (const file of tsFiles(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    if (rel === 'db/schema.ts' || rel === 'db/active.ts' || ALLOWED_FILES[rel]) continue;
    for (const f of findUnscopedShotQueries(fs.readFileSync(file, 'utf8'))) {
      problems.push(`src/${rel}:${f.line} (${f.pattern}): ${f.problem}`);
    }
  }
  assert.deepEqual(problems, [], `Add activeShot/activeShotsWith/activeShotSql (src/db/active.ts):\n${problems.join('\n')}`);
});
