/**
 * `npm run scripts:repair-content` (services/repair-content.ts) against a real database: a
 * screenplay whose `content` is not the text of its document gets that text, worked out exactly
 * as the collaboration server stores it, and nothing else changes.
 *
 *  - a dry run writes nothing (every column of every row the same before and after) and names
 *    the screenplays that differ, by id only, never a text;
 *  - `--apply` writes `content` of exactly those, from the Yjs state (else from
 *    `screenplayJson`), the same text `storeScreenplayState` writes; `updatedAt`, `yjsBinary` and
 *    `screenplayJson` stay as they were, and a screenplay whose `content` is right is untouched;
 *  - skipped: no document, an empty document, a Yjs state that cannot be read; a second run
 *    finds nothing.
 *
 * Restricted to this file's screenplays with `ids`, so that rows of other tests on a shared test
 * database are never written. Needs the embedded database (`npm run test:bare`) or a SEPARATE
 * test database (never `videoproducer`); skipped without either.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const url = process.env.DB_DRIVER === 'pglite' ? 'postgresql://pglite/embedded' : process.env.TEST_DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.replace(/^\//, '') : '';
const skip = !url ? 'TEST_DATABASE_URL is not set' : dbName === 'videoproducer' ? 'refusing to run against the videoproducer database' : false;
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: skip ? 'postgresql://test:test@127.0.0.1:1/none' : url,
  JWT_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
});

const { randomUUID } = await import('node:crypto');
const { eq, inArray } = await import('drizzle-orm');
const { db } = await import('../src/db/index.js');
const S = await import('../src/db/schema.js');
const { repairContent, repairContentLines, parseRepairContentArgs, classifyDifference } = await import('../src/services/repair-content.js');
const { screenplayJsonToYjs, storeScreenplayState } = await import('../src/yjs/hocuspocus.js');
const { parseFountain } = await import('../src/lib/fountain-parser.js');

const run = randomUUID().slice(0, 8);
const owner = randomUUID();
const workspace = randomUUID();
const project = randomUUID();

const EDITOR = 'INT. TORGET - DAG\n\nAnna väntar vid fontänen.\n';
const FILE_TEXT = 'EXT. HAMNEN - NATT\n\nBåten lägger till.\n';
const yjsOf = (text: string) => Buffer.from(screenplayJsonToYjs(parseFountain(text))).toString('base64');
const OLD_DATE = new Date('2026-11-01T10:00:00Z');

const ids: Record<'yjsDiffers' | 'jsonDiffers' | 'spaces' | 'emptyContent' | 'right' | 'noDocument' | 'empty' | 'unreadable' | 'reference', string> = {
  yjsDiffers: randomUUID(), jsonDiffers: randomUUID(), spaces: randomUUID(), emptyContent: randomUUID(), right: randomUUID(),
  noDocument: randomUUID(), empty: randomUUID(), unreadable: randomUUID(), reference: randomUUID(),
};
/** The differing ones, sorted by id as the report lists them, with their class. */
const expectedDiffering = () => [
  { id: ids.yjsDiffers, kind: 'text' }, { id: ids.jsonDiffers, kind: 'text' },
  { id: ids.spaces, kind: 'whitespace' }, { id: ids.emptyContent, kind: 'empty-content' },
].sort((a, b) => a.id.localeCompare(b.id));
const ours = () => Object.values(ids).filter((id) => id !== ids.reference);

before(async () => {
  if (skip) return;
  await db.insert(S.users).values({ id: owner, email: `${run}@repair-content.test`, passwordHash: 'x', name: 'user' });
  await db.insert(S.workspaces).values({ id: workspace, name: 'Repair content test', slug: `repair-content-${run}`, ownerId: owner });
  await db.insert(S.projects).values({ id: project, workspaceId: workspace, name: `Repair ${run}`, createdById: owner });
  const row = (id: string, values: Partial<typeof S.scripts.$inferInsert>) => ({ id, projectId: project, name: id.slice(0, 8), format: 'fountain', updatedAt: OLD_DATE, ...values });
  await db.insert(S.scripts).values([
    // The import's leftover: the editor's document is the old text, `content` the file's.
    row(ids.yjsDiffers, { content: FILE_TEXT, screenplayJson: parseFountain(EDITOR), yjsBinary: yjsOf(EDITOR) }),
    // Never opened in an editor: only `screenplayJson`.
    row(ids.jsonDiffers, { content: FILE_TEXT, screenplayJson: parseFountain(EDITOR) }),
    // The same words, other line breaks: what the server's own store does to Fountain's blank lines.
    row(ids.spaces, { content: EDITOR, yjsBinary: yjsOf(EDITOR) }),
    row(ids.emptyContent, { content: '', screenplayJson: parseFountain(EDITOR) }),
    row(ids.right, { content: 'INT. TORGET - DAG\nAnna väntar vid fontänen.', screenplayJson: parseFountain(EDITOR), yjsBinary: yjsOf(EDITOR) }),
    row(ids.noDocument, { content: FILE_TEXT }),
    row(ids.empty, { content: FILE_TEXT, screenplayJson: { type: 'doc', content: [] } }),
    row(ids.unreadable, { content: FILE_TEXT, yjsBinary: Buffer.from('not a yjs state at all').toString('base64') }),
    // What the collaboration server itself stores for the same document (the yardstick).
    row(ids.reference, { content: '', yjsBinary: yjsOf(EDITOR) }),
  ]);
});

after(async () => {
  if (skip) return;
  await db.delete(S.workspaces).where(eq(S.workspaces.id, workspace));
  await db.delete(S.users).where(eq(S.users.id, owner));
  await (db as any).$client.end();
});

const dump = async () => (await db.select().from(S.scripts).where(inArray(S.scripts.id, Object.values(ids)))).sort((a, b) => a.id.localeCompare(b.id));
const byId = async () => Object.fromEntries((await dump()).map((r) => [r.id, r]));

test('the arguments: dry by default, --apply, --ids with uuids only', () => {
  assert.deepEqual(parseRepairContentArgs([]), { apply: false });
  assert.deepEqual(parseRepairContentArgs(['--apply']), { apply: true });
  const a = randomUUID(), b = randomUUID();
  assert.deepEqual(parseRepairContentArgs(['--ids', `${a},${b.toUpperCase()}`]), { apply: false, ids: [a, b] });
  assert.deepEqual(parseRepairContentArgs([`--ids=${a}`, '--apply']), { apply: true, ids: [a] });
  assert.throws(() => parseRepairContentArgs(['--ids']), /--ids needs/);
  assert.throws(() => parseRepairContentArgs(['--ids', 'abc']), /not one: abc/);
  assert.throws(() => parseRepairContentArgs(['--force']), /Unknown argument: --force/);
  assert.deepEqual(parseRepairContentArgs(['--only', 'text', '--apply']), { apply: true, only: ['text'] });
  assert.deepEqual(parseRepairContentArgs(['--only=text,whitespace,text']), { apply: false, only: ['text', 'whitespace'] });
  assert.throws(() => parseRepairContentArgs(['--only', 'words']), /not one: words/);
  assert.throws(() => parseRepairContentArgs(['--only']), /--only takes/);
});

test('the classes: white space only, other words, an empty content', () => {
  assert.equal(classifyDifference('INT. TORGET - DAG\n\nAnna väntar.\n', 'INT. TORGET - DAG\nAnna väntar.'), 'whitespace');
  assert.equal(classifyDifference('  INT.  TORGET\t- DAG ', 'INT. TORGET - DAG'), 'whitespace');
  assert.equal(classifyDifference('EXT. HAMNEN - NATT', 'INT. TORGET - DAG'), 'text');
  assert.equal(classifyDifference('INT. TORGET - DAG!', 'INT. TORGET - DAG'), 'text');
  assert.equal(classifyDifference('INTTORGET', 'INT TORGET'), 'text', 'a space taken away is not only white space');
  assert.equal(classifyDifference('', 'INT. TORGET - DAG'), 'empty-content');
  assert.equal(classifyDifference(' \n ', 'INT. TORGET - DAG'), 'empty-content');
});

test('a dry run writes nothing and names the screenplays that differ by id, never a text', { skip }, async () => {
  const before = await dump();
  const report = await repairContent({ apply: false, ids: ours() });
  assert.deepEqual(await dump(), before, 'every column of every row is what it was');
  assert.deepEqual(report.differing.map(({ id, kind }) => ({ id, kind })), expectedDiffering());
  const yjs = report.differing.find((d) => d.id === ids.yjsDiffers)!;
  assert.deepEqual([yjs.contentChars, yjs.documentChars], [FILE_TEXT.length, 'INT. TORGET - DAG\nAnna väntar vid fontänen.'.length]);
  assert.equal(report.checked, 8);
  assert.deepEqual(report.skipped, { noDocument: [ids.noDocument], emptyDocument: [ids.empty], unreadable: [ids.unreadable] });
  const lines = repairContentLines(report).join('\n');
  assert.match(lines, /dry run, nothing written/);
  assert.ok(lines.includes(ids.yjsDiffers) && lines.includes(ids.jsonDiffers), lines);
  assert.match(lines, /whitespace 1, text 2, empty-content 1/);
  assert.match(lines, new RegExp(`whitespace +${ids.spaces}  content ${EDITOR.length} chars, document \\d+ chars`));
  assert.match(lines, new RegExp(`empty-content ${ids.emptyContent}  content 0 chars`));
  for (const text of ['TORGET', 'Anna', 'HAMNEN', 'Båten', 'fontänen']) assert.ok(!lines.includes(text), `a text in the output: ${lines}`);
});

test('--apply writes content as the collaboration server would, and nothing else; a second run finds nothing', { skip }, async () => {
  const before = await byId();
  // The yardstick: what storeScreenplayState writes for the editor's document.
  await storeScreenplayState(ids.reference, new Uint8Array(Buffer.from(before[ids.reference].yjsBinary!, 'base64')));
  const expected = (await byId())[ids.reference].content;
  assert.equal(expected, 'INT. TORGET - DAG\nAnna väntar vid fontänen.');

  // Limited to the real differences: the white space and the empty content are left as they are.
  const report = await repairContent({ apply: true, ids: ours(), only: ['text'] });
  assert.deepEqual(report.differing.map((d) => d.id), [ids.yjsDiffers, ids.jsonDiffers].sort());
  assert.deepEqual(report.leftOut, { whitespace: 1, text: 0, 'empty-content': 1 });
  const applied = repairContentLines(report).join('\n');
  assert.match(applied, /APPLIED/);
  assert.match(applied, /only text/);
  assert.match(applied, /left out by --only: whitespace 1, empty-content 1/);
  const after = await byId();
  for (const id of [ids.yjsDiffers, ids.jsonDiffers]) {
    assert.equal(after[id].content, expected, 'the text of the document, the same as the server stores');
    assert.equal(after[id].updatedAt.getTime(), OLD_DATE.getTime(), 'updatedAt is left alone');
    assert.equal(after[id].yjsBinary, before[id].yjsBinary);
    assert.deepEqual(after[id].screenplayJson, before[id].screenplayJson);
  }
  for (const id of [ids.spaces, ids.emptyContent, ids.right, ids.noDocument, ids.empty, ids.unreadable]) assert.deepEqual(after[id], before[id], `untouched: ${id}`);

  assert.deepEqual((await repairContent({ apply: false, ids: ours(), only: ['text'] })).differing, []);
  // Then the rest, without --only: written too, and a run after it finds nothing.
  const rest = await repairContent({ apply: true, ids: ours() });
  assert.deepEqual(rest.differing.map((d) => d.id), [ids.spaces, ids.emptyContent].sort());
  assert.equal((await byId())[ids.spaces].content, expected);
  assert.equal((await byId())[ids.emptyContent].content, expected);
  const again = await repairContent({ apply: false, ids: ours() });
  assert.deepEqual(again.differing, []);
});

test('ids that are not screenplays are named, and only the given screenplays are read', { skip }, async () => {
  const stranger = randomUUID();
  const report = await repairContent({ apply: false, ids: [ids.right, stranger] });
  assert.equal(report.checked, 1);
  assert.deepEqual(report.unknownIds, [stranger]);
  assert.match(repairContentLines(report).join('\n'), new RegExp(`not screenplays: ${stranger}`));
});

test('a missing or empty document never writes content, also with --apply and with --only: it is skipped and listed by id', { skip }, async () => {
  const before = await byId();
  for (const only of [undefined, ['empty-content'], ['text', 'whitespace', 'empty-content']] as const) {
    const report = await repairContent({ apply: true, ids: [ids.noDocument, ids.empty], ...(only ? { only: [...only] } : {}) });
    assert.deepEqual(report.differing, []);
    assert.deepEqual(report.skipped.noDocument, [ids.noDocument]);
    assert.deepEqual(report.skipped.emptyDocument, [ids.empty]);
    const lines = repairContentLines(report).join('\n');
    assert.match(lines, new RegExp(`no-document +${ids.noDocument}`));
    assert.match(lines, new RegExp(`empty-document ${ids.empty}`));
    assert.match(lines, /skipped, never written: 1 without a document, 1 with an empty document/);
  }
  const after = await byId();
  assert.deepEqual(after[ids.noDocument], before[ids.noDocument], 'content is still the text it had');
  assert.deepEqual(after[ids.empty], before[ids.empty]);
  assert.equal(after[ids.empty].content, FILE_TEXT);
});
