/**
 * WHAT THE QUESTION ASKED FOR. A change the user did not ask for (the script chat rewriting a
 * scene when the user only asked what it thought of it) is not made at once: it is shown as a
 * proposal with "Gör det" / "Låt bli". What the user asked for is done as before.
 *
 * HOW "ASKED FOR" IS DECIDED, so that it can be tested and not guessed:
 *  1. Every tool or action that changes the project carries `asked`: the user's OWN words that
 *     ask for this change, copied from the message ("skriv om scen 3").
 *  2. Flimmer checks that those words are in the user's message of this turn (letters and
 *     digits compared, case and punctuation ignored), and
 *  3. that they hold a word that asks for a change (`CHANGE_WORDS`: "skriv", "ändra", "lägg
 *     till", "write", "rewrite", "add", "make" …).
 * A change whose `asked` is missing, is not in the message or asks for nothing is a proposal.
 * The rule cannot tell a sincere quote from a lucky one; it can tell a question from a request,
 * and an invented request from the user's own. Pure.
 */

/** Stems of words that ask for a change, Swedish and English (a word starting with one counts). */
export const CHANGE_WORDS = [
  // Swedish
  'skriv', 'ändr', 'lägg', 'lägga', 'skapa', 'gör', 'göra', 'byt', 'flytt', 'kort', 'förläng', 'uppdater', 'rätta', 'ersätt', 'sätt',
  'döp', 'ta bort', 'radera', 'dela', 'slå ihop', 'fyll', 'höj', 'sänk', 'skruva', 'klipp', 'tona', 'spara', 'infoga', 'formulera', 'putsa',
  'stryk', 'kapa', 'utöka', 'utveckla', 'bygg',
  // English
  'write', 'rewrite', 'change', 'create', 'make', 'rename', 'update', 'shorten', 'lengthen', 'fix', 'replace', 'move', 'insert',
  'turn', 'raise', 'lower', 'trim', 'split', 'merge', 'remove', 'delete', 'edit', 'revise', 'polish', 'build', 'expand',
  'apply', 'give', 'generate', 'draft',
];

/** Short words that ask for a change only as themselves ("ge", not "genom"; "add", not "address"). */
export const CHANGE_WORDS_EXACT = ['ge', 'ny', 'nytt', 'nya', 'add', 'adds', 'added', 'put', 'set', 'cut', 'new'];

/** Letters and digits only, lower case, one space between words. */
export function normalized(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export type AskedVerdict = { asked: true } | { asked: false; reason: 'no_quote' | 'not_in_message' | 'no_change_word' };

/** Whether `quote` (the model's `asked`) shows that `message` asked for the change. */
export function askedFor(quote: unknown, message: string): AskedVerdict {
  if (typeof quote !== 'string' || normalized(quote).length < 3) return { asked: false, reason: 'no_quote' };
  const q = normalized(quote);
  const m = ` ${normalized(message)} `;
  if (!m.includes(` ${q} `)) return { asked: false, reason: 'not_in_message' };
  const words = ` ${q} `;
  const list = q.split(' ');
  const asks = CHANGE_WORDS.some((stem) => (stem.includes(' ') ? words.includes(` ${stem} `) || words.includes(` ${stem}`) : list.some((w) => w.startsWith(stem))))
    || CHANGE_WORDS_EXACT.some((w) => list.includes(w));
  return asks ? { asked: true } : { asked: false, reason: 'no_change_word' };
}

/** The parameter every changing tool gets (the model fills it in). */
export const ASKED_PARAMETER = {
  type: 'string',
  description: 'The user\'s own words, copied from their latest message, that ask for this change. Leave out if they did not ask: it is then shown as a proposal.',
} as const;

/** `parameters` with `asked` added (not required: leaving it out makes a proposal). */
export function withAsked(parameters: Record<string, unknown>): Record<string, unknown> {
  const properties = { ...((parameters.properties as Record<string, unknown> | undefined) ?? {}), asked: ASKED_PARAMETER };
  return { ...parameters, properties };
}
