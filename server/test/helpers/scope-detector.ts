/**
 * Finds queries that read a soft-deleted table without its scope (src/db/active.ts). Used by
 * test/shots-scope.test.ts (shots) and test/structure-scope.test.ts (stories and scenes).
 * No database: it reads source text.
 *
 * A query is accepted when its statement mentions one of the table's scope helpers or an
 * explicit `deletedAt`/`deleted_at` filter, or when a marker comment `// <table>-scope: <reason>`
 * stands on the line or up to three lines above, with a reason from `ALLOWED_REASONS`.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Reasons a query may read trashed rows too. */
export const ALLOWED_REASONS = new Set([
  'restore',          // bringing a row back, or replacing every row (snapshot restore)
  'snapshot',         // a snapshot is a full backup; deleted rows keep their deleted_at
  'admin',            // admin/maintenance paths that must see everything
  'include-deleted',  // anything else, with the justification next to the marker
]);

export interface Finding { line: number; pattern: string; problem: string }

export interface ScopedTable {
  /** The table and its drizzle name (`shots`). */
  table: string;
  /** The names that scope a query (`activeShot`, …); `deletedAt`/`deleted_at` always count. */
  helpers: string[];
}

/** Removes `//` line comments and block comments, keeping line breaks (so line numbers hold). */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (_m, pre: string) => pre);
}

/** Index of the `{` that encloses `index`, or -1. */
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

/** End of the object literal that starts at `open` (a `{`). */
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

/** Every unscoped read of `t.table` in one file's source. */
export function findUnscopedQueries(source: string, t: ScopedTable): Finding[] {
  const name = t.table;
  const scope = new RegExp(`\\b(${[...t.helpers, 'deletedAt', 'deleted_at'].join('|')})\\b`);
  const marker = new RegExp(`${name}-scope:\\s*([\\w-]+)`);
  /** Patterns that read the table. */
  const patterns: { name: string; re: RegExp }[] = [
    { name: `query.${name}`, re: new RegExp(`\\bquery\\.${name}\\.find(?:First|Many)\\b`, 'g') },
    { name: `from(${name})`, re: new RegExp(`\\.from\\(\\s*${name}\\s*\\)`, 'g') },
    { name: `join(${name})`, re: new RegExp(`\\.(?:inner|left|right|full)?[jJ]oin\\(\\s*${name}\\b`, 'g') },
    { name: 'raw sql', re: new RegExp(`\\b(?:from|join)\\s+"?${name}"?(?=[\\s"\`;)]|$)`, 'gi') },
    { name: `with ${name}`, re: new RegExp(`\\b${name}\\s*:\\s*(?:true\\b|\\{)`, 'g') },
  ];
  const code = stripComments(source);
  const rawLines = source.split('\n');
  const lineOf = (index: number) => code.slice(0, index).split('\n').length;
  const findings: Finding[] = [];
  for (const { name: pattern, re } of patterns) {
    for (let m = re.exec(code); m; m = re.exec(code)) {
      const line = lineOf(m.index);
      let window: string;
      if (pattern.startsWith('with ')) {
        // Only a relational `with: { shots … }`, not a type or a data literal.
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
      if (scope.test(window)) continue;
      const nearby = rawLines.slice(Math.max(0, line - 4), line).join('\n');
      const found = nearby.match(marker);
      if (found && ALLOWED_REASONS.has(found[1])) continue;
      findings.push({
        line, pattern,
        problem: found ? `marker reason "${found[1]}" is not allowed` : `reads ${name} without the soft-delete scope`,
      });
    }
  }
  return findings.sort((a, b) => a.line - b.line);
}

export function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return tsFiles(p);
    return e.isFile() && p.endsWith('.ts') ? [p] : [];
  });
}
