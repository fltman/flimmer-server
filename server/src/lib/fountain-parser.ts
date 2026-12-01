/**
 * Fountain → ProseMirror JSON parser (server-side copy).
 *
 * Mirrors `client/src/lib/screenplay/fountain.ts` parseFountain() so the
 * script-chat route can produce `screenplayJson` from Fountain content.
 * Only includes the parser — no serializer or FDX code.
 */

interface JSONContent {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: JSONContent[];
  text?: string;
}

export function parseFountain(text: string): JSONContent {
  const lines = text.split('\n');
  const content: JSONContent[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '') { i++; continue; }

    // Title page (Key: Value at the start) — skip
    if (i === 0 && /^[A-Za-z ]+:/.test(trimmed) && !trimmed.match(/^(INT|EXT|I\/E)\./i)) {
      while (i < lines.length && lines[i].trim() !== '') i++;
      i++;
      continue;
    }

    // Forced scene heading: starts with .
    if (trimmed.startsWith('.') && trimmed.length > 1 && !trimmed.startsWith('..')) {
      content.push(makeSceneHeading(trimmed.slice(1).trim()));
      i++;
      continue;
    }

    // Scene heading: INT. EXT. INT./EXT. I/E.
    if (/^(INT\.|EXT\.|INT\.\/EXT\.|I\/E\.)\s*/i.test(trimmed)) {
      content.push(makeSceneHeading(trimmed));
      i++;
      continue;
    }

    // Forced transition: >
    if (trimmed.startsWith('>') && !trimmed.endsWith('<')) {
      content.push(makeTransition(trimmed.slice(1).trim()));
      i++;
      continue;
    }

    // Transition: ALL CAPS TO:
    if (/^[A-Z\s]+TO:$/.test(trimmed)) {
      content.push(makeTransition(trimmed));
      i++;
      continue;
    }

    // Character + dialogue block
    const prevLine = i > 0 ? lines[i - 1].trim() : '';
    if (
      prevLine === '' &&
      /^[A-Z][A-Z0-9 .''-]+(\s*\(.*\))?$/.test(trimmed) &&
      trimmed.length > 1
    ) {
      content.push(makeCharacter(trimmed));
      i++;
      while (i < lines.length && lines[i].trim() !== '') {
        const dLine = lines[i].trim();
        if (dLine.startsWith('(') && dLine.endsWith(')')) {
          content.push(makeParenthetical(dLine.slice(1, -1)));
        } else {
          content.push(makeDialogue(dLine));
        }
        i++;
      }
      continue;
    }

    // Action (collect consecutive non-empty lines)
    let actionText = trimmed;
    i++;
    while (i < lines.length && lines[i].trim() !== '' && !isSpecialLine(lines[i].trim(), i, lines)) {
      actionText += '\n' + lines[i].trim();
      i++;
    }
    content.push(makeAction(actionText));
  }

  if (content.length === 0) content.push(makeAction(''));

  return { type: 'doc', content };
}

function isSpecialLine(trimmed: string, idx: number, lines: string[]): boolean {
  if (/^(INT\.|EXT\.|INT\.\/EXT\.|I\/E\.)\s*/i.test(trimmed)) return true;
  if (trimmed.startsWith('.') && trimmed.length > 1 && !trimmed.startsWith('..')) return true;
  if (trimmed.startsWith('>')) return true;
  if (/^[A-Z\s]+TO:$/.test(trimmed)) return true;
  const prevLine = idx > 0 ? lines[idx - 1].trim() : '';
  if (prevLine === '' && /^[A-Z][A-Z0-9 .''-]+(\s*\(.*\))?$/.test(trimmed)) return true;
  return false;
}

function makeSceneHeading(text: string): JSONContent {
  const match = text.match(/^(INT\.|EXT\.|INT\.\/EXT\.|I\/E\.)\s*(.*?)(?:\s*-\s*(DAY|NIGHT|DAWN|DUSK|EVENING|MORNING|LATER|CONTINUOUS|MOMENTS LATER))?$/i);
  return {
    type: 'sceneHeading',
    attrs: {
      intExt: match?.[1]?.replace(/\.$/, '') ?? null,
      location: match?.[2]?.trim() ?? text,
      timeOfDay: match?.[3] ?? null,
    },
    content: [{ type: 'text', text }],
  };
}

function makeAction(text: string): JSONContent {
  return { type: 'action', content: text ? [{ type: 'text', text }] : undefined };
}

function makeCharacter(text: string): JSONContent {
  return {
    type: 'character',
    attrs: { characterName: text.replace(/\s*\(.*\)$/, '').trim() },
    content: [{ type: 'text', text }],
  };
}

function makeDialogue(text: string): JSONContent {
  return { type: 'dialogue', content: [{ type: 'text', text }] };
}

function makeParenthetical(text: string): JSONContent {
  return { type: 'parenthetical', content: [{ type: 'text', text }] };
}

function makeTransition(text: string): JSONContent {
  return { type: 'transition', content: [{ type: 'text', text }] };
}
