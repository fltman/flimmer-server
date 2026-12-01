import * as Y from 'yjs';
import { TiptapTransformer } from '@hocuspocus/transformer';

/**
 * The plain text of a screenplay document, as the collaboration server stores it in `content`
 * beside the Yjs state (`storeScreenplayState`, yjs/hocuspocus.ts): the text of each top-level
 * block, the empty ones left out, one per line. `scripts:repair-content` uses the same functions,
 * so what it compares with `content` is exactly what an editor's next store would write.
 */
export function extractTextFromJson(json: any): string {
  if (!json?.content) return '';
  return json.content.map((node: any) => {
    const text = node.content?.map((c: any) => c.text || '').join('') || '';
    return text;
  }).filter(Boolean).join('\n');
}

/**
 * `content` IS DERIVED FROM THE DOCUMENT, never written freely: every path that stores a
 * screenplay's document (the collaboration server's store, the import, the AI writer's tools, a
 * branch merge, a package import, PATCH /scripts/:id, POST with a text) sets `content` to this of
 * the document it stores, so that what the breakdown, the AI writer, search and export read is
 * what the editor shows (test round D, R2.1; before, each path wrote a text of its own).
 */
export function contentOf(document: unknown): string {
  return extractTextFromJson(document);
}

/** The TipTap JSON of a Yjs state (throws when it cannot be read). */
export function jsonOfScreenplayState(state: Uint8Array): any {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, state);
  return TiptapTransformer.fromYdoc(ydoc, 'default');
}
