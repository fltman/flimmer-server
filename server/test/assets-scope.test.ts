/**
 * Assets in the trash must never show: every query that reads the `assets` table carries the
 * scope from src/db/active.ts (`activeAsset`, `activeAssetsWith`, `activeAssetSql`) or an
 * explicit `deletedAt`/`deleted_at` filter. The few that deliberately read trashed assets too
 * (restore, purge, the trash list, access checks, snapshots) say so with a marker comment
 * `// assets-scope: <reason>` on the line or up to three lines above, and the reason must be
 * one of `ALLOWED_REASONS`.
 *
 * Relational `with: { asset: true }` from a take, a radio play or an animatic is not a read
 * the scope has to cover: an asset used by one of those can't be put in the trash
 * (services/asset-usage.ts), so a trashed asset is never reached that way.
 *
 * No database: this reads the server source.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

/** Reasons a query may read trashed assets too. */
export const ALLOWED_REASONS = new Set([
  'restore',   // bringing an asset back
  'purge',     // removing trashed assets for good (npm run purge:assets)
  'trash',     // listing the trash
  'access',    // resolving whom an asset belongs to (policy, comment recipients)
  'snapshot',  // a snapshot is a full backup; trashed assets keep their deleted_at
]);

/** Files that only resolve ids: a trashed asset's workspace must still resolve, or restoring
 * it would be refused by the policy. */
const ALLOWED_FILES: Record<string, string> = {
  'services/access.ts': 'access: resolves the workspace of any asset id, trashed ones included (restore)',
};

const SCOPE = /\b(activeAsset|activeAssetsWith|activeAssetSql|deletedAt|deleted_at)\b/;
const MARKER = /assets-scope:\s*([\w-]+)/;

/** Patterns that read the assets table. */
const PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'query.assets', re: /\bquery\.assets\.find(?:First|Many)\b/g },
  { name: 'from(assets)', re: /\.from\(\s*assets\s*\)/g },
  { name: 'join(assets)', re: /\.(?:inner|left|right|full)?[jJ]oin\(\s*assets\b/g },
  { name: 'raw sql', re: /\b(?:from|join)\s+"?assets"?(?=[\s"`;)]|$)/gi },
  { name: 'with assets', re: /\bassets\s*:\s*(?:true\b|\{)/g },
];

export interface Finding { line: number; pattern: string; problem: string }

/** Removes `//` line comments and block comments, keeping line breaks (so line numbers hold). */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (_m, pre: string) => pre);
}

function enclosingBrace(code: string, index: number): number {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const c = code[i];
    if (c === '}') depth++;
    else if (c === '{') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

function matchingBrace(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}') { depth--; if (depth === 0) return i; }
  }
  return code.length;
}

/** The statement from `index`: up to the first `;` (or 15 lines, whichever comes first). */
function statementWindow(code: string, index: number): string {
  let end = code.indexOf(';', index);
  if (end < 0) end = code.length;
  let lines = 0;
  for (let i = index; i < end; i++) {
    if (code[i] === '\n' && ++lines >= 15) { end = i; break; }
  }
  return code.slice(index, end);
}

/** Every unscoped read of the assets table in one file's source. */
export function findUnscopedAssetQueries(source: string): Finding[] {
  const code = stripComments(source);
  const rawLines = source.split('\n');
  const lineOf = (index: number) => code.slice(0, index).split('\n').length;
  const findings: Finding[] = [];
  for (const { name, re } of PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(code); m; m = re.exec(code)) {
      const line = lineOf(m.index);
      let window: string;
      if (name === 'with assets') {
        const open = enclosingBrace(code, m.index);
        if (open < 0 || !/\bwith\s*:\s*$/.test(code.slice(Math.max(0, open - 40), open))) continue;
        if (/true$/.test(m[0])) {
          window = m[0];
        } else {
          const start = m.index + m[0].length - 1;
          window = code.slice(start, matchingBrace(code, start) + 1);
        }
      } else {
        window = statementWindow(code, m.index);
      }
      if (SCOPE.test(window)) continue;
      const nearby = rawLines.slice(Math.max(0, line - 4), line).join('\n');
      const marker = nearby.match(MARKER);
      if (marker && ALLOWED_REASONS.has(marker[1])) continue;
      findings.push({
        line, pattern: name,
        problem: marker ? `marker reason "${marker[1]}" is not allowed` : 'reads assets without the trash scope',
      });
    }
  }
  return findings.sort((a, b) => a.line - b.line);
}

function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return tsFiles(p);
    return e.isFile() && p.endsWith('.ts') ? [p] : [];
  });
}

// MARK: - The detector itself

test('detector: flags unscoped reads of assets in every form', () => {
  const samples = [
    `const rows = await db.select().from(assets).where(eq(assets.workspaceId, id));`,
    `const a = await db.query.assets.findFirst({ where: eq(assets.id, id) });`,
    `const r = await db.select().from(takes)\n  .innerJoin(assets, eq(takes.assetId, assets.id));`,
    `await db.execute(sql\`select url from assets where id = \${id}\`);`,
    `await db.execute(sql\`select 1 from takes t join assets a on a.id = t.asset_id\`);`,
    `const w = await db.query.workspaces.findFirst({ with: { assets: true } });`,
  ];
  for (const s of samples) assert.equal(findUnscopedAssetQueries(s).length, 1, s);
});

test('detector: accepts the scope, an explicit filter and allowed markers', () => {
  const ok = [
    `const rows = await db.select().from(assets).where(and(eq(assets.workspaceId, id), activeAsset));`,
    `const a = await db.query.assets.findFirst({\n  where: and(eq(assets.id, id), isNull(assets.deletedAt)),\n});`,
    `await db.execute(sql\`select url from assets a where a.id = \${id} and \${activeAssetSql('a')}\`);`,
    `// assets-scope: restore (brings it back)\nconst [row] = await db.select().from(assets).where(eq(assets.id, id));`,
    // Not reads of the table: a type, a data literal, prose, a comment, a take's asset.
    `type T = { assets: { id: string }[] };`,
    `const payload = { assets: [{ id: 'a' }] };`,
    `const prompt = 'Pick from the assets: a, b';`,
    `// db.select().from(assets)`,
    `const take = await db.query.takes.findFirst({ where: eq(takes.id, id), with: { asset: true } });`,
  ];
  for (const s of ok) assert.deepEqual(findUnscopedAssetQueries(s), [], s);
});

test('detector: a marker with an unknown reason does not excuse the query', () => {
  const f = findUnscopedAssetQueries(`// assets-scope: because\nconst rows = await db.select().from(assets);`);
  assert.equal(f.length, 1);
  assert.match(f[0].problem, /not allowed/);
});

// MARK: - The server source

test('every query on assets in server/src is scoped to assets outside the trash (or explicitly allowed)', () => {
  const problems: string[] = [];
  for (const file of tsFiles(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    if (rel === 'db/schema.ts' || rel === 'db/active.ts' || ALLOWED_FILES[rel]) continue;
    for (const f of findUnscopedAssetQueries(fs.readFileSync(file, 'utf8'))) {
      problems.push(`src/${rel}:${f.line} (${f.pattern}): ${f.problem}`);
    }
  }
  assert.deepEqual(problems, [], `Add activeAsset/activeAssetsWith/activeAssetSql (src/db/active.ts):\n${problems.join('\n')}`);
});
