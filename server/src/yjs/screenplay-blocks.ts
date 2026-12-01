/**
 * The native bridge's view of a collaborative screenplay: the TipTap/y-prosemirror
 * `Y.XmlFragment` as a flat list of blocks with their text and inline formatting, and the
 * edit ops native clients send. Pure Yjs, no I/O (see `native-screenplay.ts` for the socket).
 */
import * as Y from 'yjs';

export const BLOCK_TYPES = new Set(['sceneHeading', 'action', 'character', 'dialogue', 'parenthetical', 'transition']);

export const MARK_TYPES = ['bold', 'italic', 'underline'] as const;
export type MarkType = typeof MARK_TYPES[number];
export interface Mark { type: MarkType; from: number; to: number }
export interface Block { type: string; attrs: Record<string, unknown>; text: string; marks?: Mark[] }
export type Op =
  | { op: 'set'; index: number; old: string; type: string; text: string; attrs?: Record<string, unknown>; marks?: Mark[] }
  | { op: 'insert'; index: number; type: string; text: string; attrs?: Record<string, unknown>; marks?: Mark[] }
  | { op: 'delete'; index: number; old: string };

// MARK: - Y.XmlFragment <-> blocks

function textOf(el: Y.XmlElement): string {
  let out = '';
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlText) {
      for (const d of child.toDelta() as Array<{ insert: unknown }>) {
        if (typeof d.insert === 'string') out += d.insert;
      }
    } else if (child instanceof Y.XmlElement && child.nodeName === 'hardBreak') {
      out += '\n';
    }
  }
  return out;
}

/** The bold/italic/underline runs of an element, as `Mark`s over `textOf(el)`. */
export function marksOf(el: Y.XmlElement): Mark[] {
  const runs: Record<MarkType, Array<[number, number]>> = { bold: [], italic: [], underline: [] };
  let offset = 0;
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlText) {
      for (const d of child.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>) {
        if (typeof d.insert !== 'string') continue;
        const end = offset + d.insert.length;
        for (const type of MARK_TYPES) {
          const v = d.attributes?.[type];
          if (v === undefined || v === null || v === false) continue;
          const list = runs[type];
          const last = list[list.length - 1];
          if (last && last[1] === offset) last[1] = end; else list.push([offset, end]);
        }
        offset = end;
      }
    } else if (child instanceof Y.XmlElement && child.nodeName === 'hardBreak') {
      offset += 1;
    }
  }
  const marks: Mark[] = [];
  for (const type of MARK_TYPES) for (const [from, to] of runs[type]) marks.push({ type, from, to });
  return marks.sort((a, b) => a.from - b.from || a.to - b.to || MARK_TYPES.indexOf(a.type) - MARK_TYPES.indexOf(b.type));
}

/** Validated marks from a client: known types, integer ranges clipped to the text, non-empty. */
export function cleanMarks(raw: unknown, length: number): Mark[] {
  if (!Array.isArray(raw)) throw new Error('marks must be an array');
  const out: Mark[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') throw new Error('bad mark');
    const { type, from, to } = m as Record<string, unknown>;
    if (!MARK_TYPES.includes(type as MarkType)) throw new Error(`unknown mark ${String(type)}`);
    if (!Number.isInteger(from) || !Number.isInteger(to)) throw new Error('bad mark range');
    const a = Math.max(0, Math.min(length, from as number));
    const b = Math.max(0, Math.min(length, to as number));
    if (b > a) out.push({ type: type as MarkType, from: a, to: b });
  }
  return out;
}

/**
 * Makes the element's bold/italic/underline exactly `marks`, changing only the characters
 * whose formatting differs (so an unchanged block produces no Yjs change at all).
 */
export function applyMarks(el: Y.XmlElement, marks: Mark[]) {
  let offset = 0;
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlElement) {
      if (child.nodeName === 'hardBreak') offset += 1;
      continue;
    }
    if (!(child instanceof Y.XmlText)) continue;
    const base = offset;
    const length = child.length;
    offset += length;
    if (length === 0) continue;
    for (const type of MARK_TYPES) {
      const current = new Array<boolean>(length).fill(false);
      let i = 0;
      for (const d of child.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>) {
        const n = typeof d.insert === 'string' ? d.insert.length : 1;
        const v = d.attributes?.[type];
        if (v !== undefined && v !== null && v !== false) current.fill(true, i, i + n);
        i += n;
      }
      const wanted = new Array<boolean>(length).fill(false);
      for (const m of marks) {
        if (m.type !== type) continue;
        const a = Math.max(0, m.from - base), b = Math.min(length, m.to - base);
        if (b > a) wanted.fill(true, a, b);
      }
      let j = 0;
      while (j < length) {
        if (current[j] === wanted[j]) { j++; continue; }
        let k = j;
        while (k < length && current[k] !== wanted[k] && wanted[k] === wanted[j]) k++;
        child.format(j, k - j, { [type]: wanted[j] ? {} : null });
        j = k;
      }
    }
  }
}

export function blocksOf(fragment: Y.XmlFragment): Block[] {
  return fragment.toArray()
    .filter((n): n is Y.XmlElement => n instanceof Y.XmlElement)
    .map((el) => {
      const block: Block = { type: el.nodeName, attrs: el.getAttributes() as Record<string, unknown>, text: textOf(el) };
      const marks = marksOf(el);
      if (marks.length) block.marks = marks;
      return block;
    });
}

function elements(fragment: Y.XmlFragment): Y.XmlElement[] {
  return fragment.toArray().filter((n): n is Y.XmlElement => n instanceof Y.XmlElement);
}

function makeElement(type: string, text: string, attrs?: Record<string, unknown>): Y.XmlElement {
  const el = new Y.XmlElement(type);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v !== null && v !== undefined) el.setAttribute(k, v as any);
  }
  const t = new Y.XmlText();
  if (text) t.insert(0, text);
  el.insert(0, [t]);
  return el;
}

/** Applies a text change as a minimal splice inside the element's first XmlText. */
function setText(el: Y.XmlElement, next: string) {
  const current = textOf(el);
  if (current === next) return;
  const texts = el.toArray().filter((c): c is Y.XmlText => c instanceof Y.XmlText);
  const hasBreaks = el.toArray().some((c) => c instanceof Y.XmlElement);
  if (texts.length !== 1 || hasBreaks) {
    // Unusual structure (hard breaks / several text nodes): replace the content wholesale.
    el.delete(0, el.length);
    const t = new Y.XmlText();
    t.insert(0, next);
    el.insert(0, [t]);
    return;
  }
  let start = 0;
  while (start < current.length && start < next.length && current[start] === next[start]) start++;
  let endCur = current.length;
  let endNext = next.length;
  while (endCur > start && endNext > start && current[endCur - 1] === next[endNext - 1]) { endCur--; endNext--; }
  const yText = texts[0];
  if (endCur > start) yText.delete(start, endCur - start);
  if (endNext > start) yText.insert(start, next.slice(start, endNext));
}

export function applyOp(fragment: Y.XmlFragment, op: Op) {
  const els = elements(fragment);
  // Fragment children are all elements in practice; map element index → fragment index.
  const fragIndex = (i: number) => (i >= els.length ? fragment.length : fragment.toArray().indexOf(els[i]));
  switch (op.op) {
    case 'set': {
      const el = els[op.index];
      if (!el || textOf(el) !== op.old) throw new Error(`block ${op.index} changed`);
      if (!BLOCK_TYPES.has(op.type)) throw new Error(`unknown block type ${op.type}`);
      const marks = op.marks === undefined ? undefined : cleanMarks(op.marks, op.text.length);
      let target = el;
      if (el.nodeName !== op.type) {
        const at = fragIndex(op.index);
        fragment.delete(at, 1);
        target = makeElement(op.type, op.text, op.attrs);
        fragment.insert(at, [target]);
      } else {
        setText(el, op.text);
        for (const [k, v] of Object.entries(op.attrs ?? {})) {
          if (v === null || v === undefined) el.removeAttribute(k); else el.setAttribute(k, v as any);
        }
      }
      if (marks) applyMarks(target, marks);
      break;
    }
    case 'insert': {
      if (!BLOCK_TYPES.has(op.type)) throw new Error(`unknown block type ${op.type}`);
      if (op.index < 0 || op.index > els.length) throw new Error(`insert index ${op.index} out of range`);
      const marks = op.marks === undefined ? undefined : cleanMarks(op.marks, op.text.length);
      const el = makeElement(op.type, op.text, op.attrs);
      fragment.insert(fragIndex(op.index), [el]);
      if (marks?.length) applyMarks(el, marks);
      break;
    }
    case 'delete': {
      const el = els[op.index];
      if (!el || textOf(el) !== op.old) throw new Error(`block ${op.index} changed`);
      fragment.delete(fragIndex(op.index), 1);
      break;
    }
    default:
      throw new Error('unknown op');
  }
}


// MARK: - Positions (collaborator cursors)

/** A caret position in block terms: the block's index and a UTF-16 offset into its text. */
export interface Pos { block: number; offset: number }

function childLength(c: unknown): number {
  if (c instanceof Y.XmlText) return c.length;
  return c instanceof Y.XmlElement && c.nodeName === 'hardBreak' ? 1 : 0;
}

/**
 * A Yjs relative position for a block position, so the caret stays on the same character
 * while others edit. Out-of-range positions are clamped; `null` for an empty document.
 */
export function relativePosition(fragment: Y.XmlFragment, pos: Pos): Y.RelativePosition | null {
  const els = elements(fragment);
  if (els.length === 0) return null;
  const el = els[Math.max(0, Math.min(els.length - 1, Math.floor(pos.block)))];
  let remaining = Math.max(0, Math.floor(pos.offset));
  const children = el.toArray();
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c instanceof Y.XmlText) {
      if (remaining <= c.length) return Y.createRelativePositionFromTypeIndex(c, remaining);
      remaining -= c.length;
    } else {
      const n = childLength(c);
      if (remaining < n || (n === 0 && remaining === 0)) return Y.createRelativePositionFromTypeIndex(el, i);
      remaining -= n;
    }
  }
  const last = children[children.length - 1];
  if (last instanceof Y.XmlText) return Y.createRelativePositionFromTypeIndex(last, last.length);
  return Y.createRelativePositionFromTypeIndex(el, children.length);
}

/** Where a relative position is now, or `null` when its block is gone. */
export function absolutePosition(fragment: Y.XmlFragment, doc: Y.Doc, rel: Y.RelativePosition): Pos | null {
  const abs = Y.createAbsolutePositionFromRelativePosition(rel, doc);
  if (!abs) return null;
  let el: Y.XmlElement;
  let offset = 0;
  if (abs.type instanceof Y.XmlText) {
    if (!(abs.type.parent instanceof Y.XmlElement)) return null;
    el = abs.type.parent;
    for (const c of el.toArray()) {
      if (c === abs.type) break;
      offset += childLength(c);
    }
    offset += Math.min(abs.index, abs.type.length);
  } else if (abs.type instanceof Y.XmlElement) {
    el = abs.type;
    const children = el.toArray();
    for (let i = 0; i < Math.min(abs.index, children.length); i++) offset += childLength(children[i]);
  } else {
    return null;
  }
  const block = elements(fragment).indexOf(el);
  return block < 0 ? null : { block, offset };
}

/** A position from a client message, or `undefined` when it is not one. */
export function parsePos(raw: unknown): Pos | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { block, offset } = raw as Record<string, unknown>;
  if (!Number.isInteger(block) || !Number.isInteger(offset) || (block as number) < 0 || (offset as number) < 0) return undefined;
  return { block: block as number, offset: offset as number };
}
