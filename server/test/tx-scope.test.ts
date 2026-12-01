/**
 * Source guard for the embedded database's one connection: inside a `db.transaction(…)`
 * callback only the transaction handle may be used. A top-level `db.` there hangs forever on
 * PGlite (see src/db/tx-guard.ts, which catches it at run time; this catches it in review).
 *
 * A deliberate exception carries `// tx-scope: <reason>` on the line or up to three above.
 * No database: this reads the server source.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const MARKER = /tx-scope:\s*\S+/;

export interface Finding { line: number; text: string }

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (_m, pre: string) => pre);
}

/** End (exclusive) of the parenthesised argument list that opens at `open`. */
function matchingParen(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return i;
  }
  return code.length;
}

/** Top-level `db.` uses inside the arguments of `<something>.transaction(` calls. */
export function strayDbUses(source: string): Finding[] {
  const code = stripComments(source);
  const rawLines = source.split('\n');
  const findings: Finding[] = [];
  const call = /\.transaction\(/g;
  for (let m = call.exec(code); m; m = call.exec(code)) {
    const open = m.index + m[0].length - 1;
    const end = matchingParen(code, open);
    const body = code.slice(open, end);
    const stray = /(?<![\w.$])db\s*\.\s*(?!transaction\s*\()\w+|(?<![\w.$])db\s*\.\s*transaction\s*\(/g;
    for (let s = stray.exec(body); s; s = stray.exec(body)) {
      const line = code.slice(0, open + s.index).split('\n').length;
      const context = rawLines.slice(Math.max(0, line - 4), line).join('\n');
      if (MARKER.test(context)) continue;
      findings.push({ line, text: rawLines[line - 1].trim() });
    }
  }
  return findings;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : e.name.endsWith('.ts') ? [full] : [];
  });
}

test('the scanner finds a stray db call inside a transaction callback', () => {
  const bad = `
    await db.transaction(async (tx) => {
      await tx.insert(a).values(x);
      const rows = await db.select().from(a);
    });`;
  assert.deepEqual(strayDbUses(bad).map((f) => f.line), [4]);
  assert.equal(strayDbUses(`await db.transaction(async (tx) => { await db.query.users.findFirst(); });`).length, 1);
  assert.equal(strayDbUses(`await db.transaction(async (tx) => { await db.transaction(async (t2) => {}); });`).length, 1);
});

test('the scanner accepts the transaction handle, comments, other names and marked exceptions', () => {
  const good = `
    const before = await db.select().from(a);
    await db.transaction(async (tx) => {
      // db.select() would hang here
      await tx.select().from(a);
      await helper(tx, otherDb.thing, mydb.select());
    });
    return tx ? run(tx) : db.transaction(run);
    const after = await db.select().from(a);`;
  assert.deepEqual(strayDbUses(good), []);
  const marked = `
    await db.transaction(async (tx) => {
      // tx-scope: fire-and-forget log, runs after the commit
      void later(() => db.insert(log).values(x));
    });`;
  assert.deepEqual(strayDbUses(marked), []);
});

test('no transaction callback in the server uses the top-level db', () => {
  const problems: string[] = [];
  let transactions = 0;
  for (const file of sourceFiles(SRC)) {
    const source = fs.readFileSync(file, 'utf8');
    transactions += (source.match(/\.transaction\(/g) ?? []).length;
    for (const f of strayDbUses(source)) problems.push(`${path.relative(SRC, file)}:${f.line}  ${f.text}`);
  }
  assert.ok(transactions >= 10, `expected to scan the server's transactions, saw ${transactions}`);
  assert.deepEqual(problems, [], `top-level db inside a transaction callback (use tx):\n${problems.join('\n')}`);
});

test('every database test runs on the embedded database too (none is skipped for lack of a URL)', () => {
  // A test that only reads TEST_DATABASE_URL would be skipped under DB_DRIVER=pglite, and the
  // embedded database would silently lose its coverage of that feature.
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const missing = fs.readdirSync(dir).filter((f) => f.endsWith('.test.ts')).filter((f) => {
    const source = fs.readFileSync(path.join(dir, f), 'utf8');
    return /const url = [^\n]*TEST_DATABASE_URL/.test(source) && !/DB_DRIVER === 'pglite'/.test(source);
  });
  assert.deepEqual(missing, [], `these tests use TEST_DATABASE_URL without the DB_DRIVER=pglite branch:\n${missing.join('\n')}`);
});
