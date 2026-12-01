/**
 * Stories and scenes in the trash must never show: every query that reads the `stories` or the
 * `scenes` table carries the scope from src/db/active.ts (`activeStory`, `activeStoriesWith`,
 * `activeStorySql`; `activeScene`, `activeScenesWith`, `activeSceneSql`) or an explicit
 * `deletedAt`/`deleted_at` filter. The few that read trashed rows on purpose (restore, the trash
 * list, snapshots) say so with a marker `// stories-scope: <reason>` / `// scenes-scope: <reason>`
 * on the line or up to three lines above. A new listing, export or count that forgets the
 * scope fails here.
 *
 * No database: this reads the server source. The detector is test/helpers/scope-detector.ts
 * (the same one test/shots-scope.test.ts uses for shots).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findUnscopedQueries, tsFiles, type ScopedTable } from './helpers/scope-detector.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

const STORIES: ScopedTable = { table: 'stories', helpers: ['activeStory', 'activeStoriesWith', 'activeStorySql'] };
const SCENES: ScopedTable = { table: 'scenes', helpers: ['activeScene', 'activeScenesWith', 'activeSceneSql'] };

test('detector: flags unscoped reads of stories and scenes in every form', () => {
  const samples: [ScopedTable, string][] = [
    [STORIES, `const rows = await db.select().from(stories).where(eq(stories.projectId, id));`],
    [STORIES, `const s = await db.query.stories.findMany({ where: eq(stories.projectId, id) });`],
    [STORIES, `await db.execute(sql\`select st.project_id from scenes sc join stories st on st.id = sc.story_id\`);`],
    [STORIES, `const p = await db.query.projects.findFirst({ with: { stories: true } });`],
    [SCENES, `const rows = await db.select().from(scenes).where(inArray(scenes.storyId, ids));`],
    [SCENES, `const s = await db.query.scenes.findFirst({ where: eq(scenes.id, id) });`],
    [SCENES, `const r = await db.select().from(shots)\n  .innerJoin(scenes, eq(shots.sceneId, scenes.id));`],
    [SCENES, `await db.execute(sql\`select count(*) from scenes where story_id = \${id}\`);`],
    [SCENES, `const p = await db.query.stories.findFirst({\n  with: {\n    scenes: { orderBy: (s, { asc }) => [asc(s.sortOrder)] },\n  },\n});`],
  ];
  for (const [table, s] of samples) assert.equal(findUnscopedQueries(s, table).length, 1, s);
});

test('detector: accepts the scope, an explicit filter and allowed markers', () => {
  const ok: [ScopedTable, string][] = [
    [STORIES, `const rows = await db.select().from(stories).where(and(eq(stories.projectId, id), activeStory));`],
    [STORIES, `const p = await db.query.projects.findFirst({ with: { stories: { where: activeStoriesWith } } });`],
    [STORIES, `await db.execute(sql\`select 1 from stories st where st.id = \${id} and \${activeStorySql('st')}\`);`],
    [STORIES, `// stories-scope: restore (reads the trashed story on purpose)\nconst [row] = await db.select().from(stories).where(eq(stories.id, id));`],
    [SCENES, `const rows = await db.select().from(scenes).where(and(inArray(scenes.storyId, ids), activeScene));`],
    [SCENES, `const s = await db.query.scenes.findFirst({ where: and(eq(scenes.id, id), isNull(scenes.deletedAt)) });`],
    [SCENES, `const p = await db.query.stories.findFirst({ with: { scenes: { where: activeScenesWith } } });`],
    // Not queries: a type, a data literal, prose.
    [SCENES, `type T = { scenes: { id: string }[] };`],
    [SCENES, `const body = { name: 'x', scenes: [{ name: 'a' }] };`],
    [STORIES, `const prompt = 'Pick from stories: a, b';`],
  ];
  for (const [table, s] of ok) assert.deepEqual(findUnscopedQueries(s, table), [], s);
});

test('a marker for another table does not excuse the query', () => {
  const f = findUnscopedQueries(`// shots-scope: restore\nconst rows = await db.select().from(scenes);`, SCENES);
  assert.equal(f.length, 1);
});

test('every query on stories and scenes in server/src is scoped to the ones not in the trash (or explicitly allowed)', () => {
  const problems: string[] = [];
  for (const file of tsFiles(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    if (rel === 'db/schema.ts' || rel === 'db/active.ts') continue;
    const source = fs.readFileSync(file, 'utf8');
    for (const table of [STORIES, SCENES]) {
      for (const f of findUnscopedQueries(source, table)) problems.push(`src/${rel}:${f.line} (${f.pattern}): ${f.problem}`);
    }
  }
  assert.deepEqual(problems, [], `Add activeStory/activeScene (src/db/active.ts), or a marker with the reason:\n${problems.join('\n')}`);
});
