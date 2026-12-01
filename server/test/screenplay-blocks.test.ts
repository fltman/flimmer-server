import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { TiptapTransformer } from '@hocuspocus/transformer';
import { applyOp, blocksOf, marksOf, cleanMarks, relativePosition, absolutePosition } from '../src/yjs/screenplay-blocks.js';

/** A doc as the web editor (y-prosemirror) writes it: one element per block, marks as text attributes. */
function webDoc() {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  doc.transact(() => {
    const heading = new Y.XmlElement('sceneHeading');
    heading.insert(0, [new Y.XmlText('INT. KÖK - NATT')]);
    const action = new Y.XmlElement('action');
    const t = new Y.XmlText();
    action.insert(0, [t]);
    fragment.insert(0, [heading, action]);
    t.insert(0, 'Hon ');
    t.insert(4, 'springer', { bold: {} });
    t.insert(12, ' ut i ', {}); // explicit {}: Yjs inserts otherwise inherit the formatting before them
    t.insert(18, 'regnet', { comment: { commentId: 'comment-1' } });
    t.insert(24, '.', {});
  });
  return { doc, fragment };
}

test('snapshots carry bold/italic/underline as marks and leave other marks out', () => {
  const { fragment } = webDoc();
  const blocks = blocksOf(fragment);
  assert.equal(blocks[0].marks, undefined);
  assert.equal(blocks[1].text, 'Hon springer ut i regnet.');
  assert.deepEqual(blocks[1].marks, [{ type: 'bold', from: 4, to: 12 }]);
});

test('a set op with marks makes the formatting exactly that and keeps comment highlights', () => {
  const { doc, fragment } = webDoc();
  applyOp(fragment, {
    op: 'set', index: 1, old: 'Hon springer ut i regnet.', type: 'action', text: 'Hon springer ut i regnet.',
    marks: [{ type: 'italic', from: 0, to: 3 }, { type: 'underline', from: 18, to: 24 }],
  });
  const el = fragment.get(1) as Y.XmlElement;
  assert.deepEqual(marksOf(el), [{ type: 'italic', from: 0, to: 3 }, { type: 'underline', from: 18, to: 24 }]);
  const json = TiptapTransformer.fromYdoc(doc, 'default') as any;
  const runs = json.content[1].content.map((n: any) => [n.text, (n.marks ?? []).map((m: any) => m.type).sort().join('+')]);
  assert.deepEqual(runs, [['Hon', 'italic'], [' springer ut i ', ''], ['regnet', 'comment+underline'], ['.', '']]);
  assert.equal(json.content[1].content[2].marks.find((m: any) => m.type === 'comment').attrs.commentId, 'comment-1');
});

test('an unchanged block with the same marks produces no Yjs change', () => {
  const { doc, fragment } = webDoc();
  let changes = 0;
  doc.on('update', () => { changes++; });
  applyOp(fragment, {
    op: 'set', index: 1, old: 'Hon springer ut i regnet.', type: 'action', text: 'Hon springer ut i regnet.',
    marks: [{ type: 'bold', from: 4, to: 12 }],
  });
  assert.equal(changes, 0);
});

test('typing inside a bold word with marks from the client keeps the right run bold', () => {
  const { fragment } = webDoc();
  applyOp(fragment, {
    op: 'set', index: 1, old: 'Hon springer ut i regnet.', type: 'action', text: 'Hon springer fort ut i regnet.',
    marks: [{ type: 'bold', from: 4, to: 17 }],
  });
  assert.deepEqual(blocksOf(fragment)[1].marks, [{ type: 'bold', from: 4, to: 17 }]);
});

test('ops without marks (older clients) leave the formatting to the text splice', () => {
  const { fragment } = webDoc();
  applyOp(fragment, { op: 'set', index: 1, old: 'Hon springer ut i regnet.', type: 'action', text: 'Hon springer ut i regnet!' });
  assert.deepEqual(blocksOf(fragment)[1].marks, [{ type: 'bold', from: 4, to: 12 }]);
});

test('an inserted block gets its marks, also across a type change', () => {
  const { fragment } = webDoc();
  applyOp(fragment, { op: 'insert', index: 2, type: 'dialogue', text: 'Nej!', marks: [{ type: 'bold', from: 0, to: 3 }] });
  applyOp(fragment, { op: 'set', index: 0, old: 'INT. KÖK - NATT', type: 'action', text: 'INT. KÖK - NATT', marks: [{ type: 'underline', from: 0, to: 3 }] });
  const blocks = blocksOf(fragment);
  assert.deepEqual(blocks[2], { type: 'dialogue', attrs: {}, text: 'Nej!', marks: [{ type: 'bold', from: 0, to: 3 }] });
  assert.deepEqual(blocks[0].marks, [{ type: 'underline', from: 0, to: 3 }]);
});

test('marks from clients are validated and clipped', () => {
  assert.deepEqual(cleanMarks([{ type: 'bold', from: -2, to: 99 }, { type: 'italic', from: 3, to: 3 }], 5), [{ type: 'bold', from: 0, to: 5 }]);
  assert.throws(() => cleanMarks([{ type: 'strike', from: 0, to: 1 }], 5));
  assert.throws(() => cleanMarks([{ type: 'bold', from: 0.5, to: 1 }], 5));
  assert.throws(() => cleanMarks('bold', 5));
});

test('a hard break counts as one character for marks', () => {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  doc.transact(() => {
    const el = new Y.XmlElement('dialogue');
    el.insert(0, [new Y.XmlText('Ja'), new Y.XmlElement('hardBreak'), new Y.XmlText('nej')]);
    fragment.insert(0, [el]);
  });
  applyOp(fragment, { op: 'set', index: 0, old: 'Ja\nnej', type: 'dialogue', text: 'Ja\nnej', marks: [{ type: 'italic', from: 3, to: 6 }] });
  assert.deepEqual(blocksOf(fragment)[0].marks, [{ type: 'italic', from: 3, to: 6 }]);
});

test('a caret anchored to a character follows edits made before it and is gone with its block', () => {
  const { doc, fragment } = webDoc();
  const rel = relativePosition(fragment, { block: 1, offset: 12 })!; // after "springer"
  applyOp(fragment, { op: 'insert', index: 0, type: 'action', text: 'Först.' });
  applyOp(fragment, { op: 'set', index: 2, old: 'Hon springer ut i regnet.', type: 'action', text: 'Nu hon springer ut i regnet.' });
  assert.deepEqual(absolutePosition(fragment, doc, rel), { block: 2, offset: 15 });
  applyOp(fragment, { op: 'delete', index: 2, old: 'Nu hon springer ut i regnet.' });
  assert.equal(absolutePosition(fragment, doc, rel), null);
  // Positions past the end are clamped; an empty block still has a caret position.
  applyOp(fragment, { op: 'insert', index: 2, type: 'action', text: '' });
  assert.deepEqual(absolutePosition(fragment, doc, relativePosition(fragment, { block: 9, offset: 99 })!), { block: 2, offset: 0 });
  assert.deepEqual(absolutePosition(fragment, doc, relativePosition(fragment, { block: 1, offset: 99 })!), { block: 1, offset: 15 });
});
