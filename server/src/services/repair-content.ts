import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { scripts } from '../db/schema.js';
import { contentOf, jsonOfScreenplayState } from '../yjs/screenplay-text.js';

/**
 * A screenplay whose `content` is not the text of its document (test round D, R2.1: the import
 * wrote a file's text into `content` before the user's answer and left the document as it was;
 * whatever reads `content` (breakdown, the AI writer, search, export) then read a text the
 * editor does not show). The text is worked out exactly as the collaboration server stores it
 * (`storeScreenplayState`): from the Yjs state when there is one, else from `screenplayJson`.
 *
 *   - dry (the default): which would change; nothing is written
 *   - apply: `content` is set to the document's text, and nothing else: `updatedAt`,
 *     `yjsBinary` and `screenplayJson` stay as they are
 *
 * Skipped: a screenplay with neither a Yjs state nor a `screenplayJson` (`content` is all there
 * is), one whose document has no text (the collaboration server does not write an empty text
 * over `content` either), and one whose Yjs state cannot be read. Only ids leave this: never a text.
 *
 * Each one that differs has a class, so that a write can be limited to the real differences
 * (`only`):
 *   - `whitespace`     the same text once every run of white space is one space (line breaks,
 *                      blank lines, spaces at the ends): an editor's next store would only reformat
 *   - `text`           other words: what the breakdown, the AI writer and search read is not
 *                      what the editor shows
 *   - `empty-content`  `content` is empty (or only white space) and the document has text
 */
export type ContentDifference = 'whitespace' | 'text' | 'empty-content';
export const CONTENT_DIFFERENCES: readonly ContentDifference[] = ['whitespace', 'text', 'empty-content'];

export interface DifferingScreenplay {
  id: string;
  kind: ContentDifference;
  /** Characters (UTF-16 code units, as JavaScript counts) in `content` and in the document's text. */
  contentChars: number;
  documentChars: number;
}

const squeezed = (text: string) => text.replace(/\s+/g, ' ').trim();

/** How `content` differs from the document's text (they are not equal). */
export function classifyDifference(content: string, documentText: string): ContentDifference {
  if (!content.trim()) return 'empty-content';
  return squeezed(content) === squeezed(documentText) ? 'whitespace' : 'text';
}
export interface RepairContentReport {
  apply: boolean;
  checked: number;
  /** The screenplays whose `content` differs from their document's text, in the classes asked for (written when `apply`). */
  differing: DifferingScreenplay[];
  /** The classes the run was limited to (`only`); undefined: all. */
  only?: ContentDifference[];
  /** Differing screenplays left out by `only`, per class. */
  leftOut: Record<ContentDifference, number>;
  /** Never written, each by id. */
  skipped: { noDocument: string[]; emptyDocument: string[]; unreadable: string[] };
  /** Ids asked for (`--ids`) that are not screenplays. */
  unknownIds: string[];
}

/** The text of the screenplay's document, as the collaboration server would store it ('' when it has none). */
export function documentText(row: { yjsBinary: string | null; screenplayJson: unknown }): string {
  if (row.yjsBinary) return contentOf(jsonOfScreenplayState(new Uint8Array(Buffer.from(row.yjsBinary, 'base64'))));
  return contentOf(row.screenplayJson);
}

export async function repairContent(options: { apply: boolean; ids?: string[]; only?: ContentDifference[] }): Promise<RepairContentReport> {
  const columns = { id: scripts.id, content: scripts.content, screenplayJson: scripts.screenplayJson, yjsBinary: scripts.yjsBinary };
  const rows = options.ids
    ? (options.ids.length ? await db.select(columns).from(scripts).where(inArray(scripts.id, options.ids)) : [])
    : await db.select(columns).from(scripts);
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const report: RepairContentReport = {
    apply: options.apply, checked: rows.length, differing: [], ...(options.only ? { only: options.only } : {}),
    leftOut: { whitespace: 0, text: 0, 'empty-content': 0 },
    skipped: { noDocument: [], emptyDocument: [], unreadable: [] },
    unknownIds: (options.ids ?? []).filter((id) => !rows.some((r) => r.id === id)),
  };
  const writes: { id: string; content: string }[] = [];
  for (const row of rows) {
    // THE REPAIR NEVER WRITES `content` FROM A MISSING OR EMPTY DOCUMENT: such a screenplay is
    // skipped and listed by id. (Unlike a live store of an emptied document, which writes '' because
    // the user emptied it: here an empty document says nothing about what the text should be, and
    // `content` may be all that is left of it. Two rules on purpose; each has its own test.)
    if (!row.yjsBinary && row.screenplayJson == null) { report.skipped.noDocument.push(row.id); continue; }
    let text: string;
    try { text = documentText(row); } catch { report.skipped.unreadable.push(row.id); continue; }
    if (!text) { report.skipped.emptyDocument.push(row.id); continue; }
    if (text === row.content) continue;
    const kind = classifyDifference(row.content, text);
    if (options.only && !options.only.includes(kind)) { report.leftOut[kind]++; continue; }
    report.differing.push({ id: row.id, kind, contentChars: row.content.length, documentChars: text.length });
    writes.push({ id: row.id, content: text });
  }
  if (options.apply && writes.length) {
    await db.transaction(async (tx) => {
      for (const w of writes) await tx.update(scripts).set({ content: w.content }).where(eq(scripts.id, w.id));
    });
  }
  return report;
}

/** What the script prints: counts and ids, never a text. */
export function repairContentLines(r: RepairContentReport): string[] {
  const lines = [`scripts:repair-content (${r.apply ? 'APPLIED' : 'dry run, nothing written'}): ${r.checked} screenplay(s) checked${r.only ? `, only ${r.only.join(', ')}` : ''}`];
  const count = (kind: ContentDifference) => r.differing.filter((d) => d.kind === kind).length;
  lines.push(`  content differs from the document: ${r.differing.length} (${CONTENT_DIFFERENCES.map((k) => `${k} ${count(k)}`).join(', ')})${r.apply && r.differing.length ? ', content written' : r.differing.length ? ', would be written with --apply' : ''}`);
  for (const d of r.differing) lines.push(`    ${d.kind.padEnd(13)} ${d.id}  content ${d.contentChars} chars, document ${d.documentChars} chars`);
  const leftOut = CONTENT_DIFFERENCES.filter((k) => r.leftOut[k] > 0);
  if (leftOut.length) lines.push(`  left out by --only: ${leftOut.map((k) => `${k} ${r.leftOut[k]}`).join(', ')}`);
  lines.push(`  skipped, never written: ${r.skipped.noDocument.length} without a document, ${r.skipped.emptyDocument.length} with an empty document, ${r.skipped.unreadable.length} whose Yjs state cannot be read`);
  for (const id of r.skipped.noDocument) lines.push(`    no-document    ${id}`);
  for (const id of r.skipped.emptyDocument) lines.push(`    empty-document ${id}`);
  for (const id of r.skipped.unreadable) lines.push(`    unreadable     ${id}`);
  if (r.unknownIds.length) lines.push(`  not screenplays: ${r.unknownIds.join(', ')}`);
  return lines;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `[--apply] [--ids a,b] [--only text,whitespace,empty-content]`; throws with the reason on anything else. */
export function parseRepairContentArgs(args: string[]): { apply: boolean; ids?: string[]; only?: ContentDifference[] } {
  let apply = false;
  let ids: string[] | undefined;
  let only: ContentDifference[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--apply') apply = true;
    else if (a === '--dry-run') apply = false;
    else if (a === '--ids' || a.startsWith('--ids=')) {
      const value = a === '--ids' ? args[++i] : a.slice('--ids='.length);
      if (!value) throw new Error('--ids needs a comma-separated list of screenplay ids');
      ids = value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      const bad = ids.filter((id) => !UUID.test(id));
      if (bad.length || !ids.length) throw new Error(`--ids takes screenplay ids (uuids); not one: ${bad.join(', ') || '(empty)'}`);
    } else if (a === '--only' || a.startsWith('--only=')) {
      const value = a === '--only' ? args[++i] : a.slice('--only='.length);
      const kinds = (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const bad = kinds.filter((k) => !(CONTENT_DIFFERENCES as readonly string[]).includes(k));
      if (!kinds.length || bad.length) throw new Error(`--only takes ${CONTENT_DIFFERENCES.join(', ')} (comma-separated); not one: ${bad.join(', ') || '(empty)'}`);
      only = [...new Set(kinds)] as ContentDifference[];
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return { apply, ...(ids ? { ids } : {}), ...(only ? { only } : {}) };
}
