/**
 * CLAIMS ABOUT WHAT WAS DONE ("Påståenden om vad som gjordes"): a sentence
 * that says something was done must not stand when it was not.
 *
 *  - When every change of the turn was left out, refused or held as a proposal, and nothing
 *    was done, the model's summary is not shown at all: only Flimmer's own line about what was
 *    not done and why (`summaryWithheld`).
 *  - Otherwise a sentence that claims a change ("I added…", "Jag har skrivit om…", "Done.")
 *    stands only when every kind of thing it names (a scene, a shot, a story, the screenplay, a
 *    revision, a sound or a picture in a sibling) is among what WAS done; one that names nothing
 *    stands only when nothing of the turn was left undone (Flimmer cannot tell what it means).
 *    Flimmer's own list of what changed is shown under the answer in any case.
 *
 * The check sees the naming of things and a set of change words, not grammar. Pure.
 */
import { sentences } from './numbers.js';

export type ChangeKind = 'story' | 'scene' | 'shot' | 'screenplay' | 'revision' | 'note' | 'sound' | 'picture' | 'other';
/** What a sentence can name: a kind, or dialogue, which a shot or the screenplay holds. */
export type NamedKind = ChangeKind | 'dialogue';

export interface ClaimContext {
  /** What was done in this turn. */
  done: ChangeKind[];
  /** What the model asked for and did not get (refused, held as a proposal, failed, not yet run). */
  notDone: ChangeKind[];
}

export interface ClaimCheck {
  /** The text to show; null when the model's summary is withheld. */
  text: string | null;
  removed: string[];
  summaryWithheld: boolean;
}

/** Words that say the work is finished, as a word of their own. */
const FINISHED = ['done', 'finished', 'completed', 'klart', 'färdigt', 'fixat'];
/** Past forms of change verbs, English and Swedish. */
const CHANGED = [
  'added', 'created', 'updated', 'changed', 'rewrote', 'rewritten', 'removed', 'deleted', 'moved', 'renamed', 'replaced', 'inserted',
  'shortened', 'lengthened', 'wrote', 'written', 'saved', 'applied', 'made', 'raised', 'lowered', 'trimmed', 'merged', 'fixed', 'put', 'turned',
  'lade', 'lagt', 'skapade', 'skapat', 'uppdaterade', 'uppdaterat', 'ändrade', 'ändrat', 'skrev', 'skrivit', 'tog', 'tagit', 'raderade', 'raderat',
  'flyttade', 'flyttat', 'döpte', 'döpt', 'ersatte', 'ersatt', 'kortade', 'kortat', 'förlängde', 'förlängt', 'sparade', 'sparat', 'gjorde', 'gjort',
  'höjde', 'höjt', 'sänkte', 'sänkt', 'delade', 'delat', 'satte', 'satt',
  // Swedish participles ("är nu ändrad") and passive ("har lagts till", "har skapats").
  'ändrad', 'uppdaterad', 'tillagd', 'tillagda', 'skapad', 'skapade', 'borttagen', 'borttagna', 'omskriven', 'kortad', 'förlängd', 'flyttad', 'sparad', 'ersatt',
  'lagts', 'skapats', 'ändrats', 'uppdaterats', 'skrivits', 'tagits', 'flyttats', 'raderats', 'ersatts', 'sparats', 'kortats', 'förlängts', 'höjts', 'sänkts',
];
const PERSON = [' i have ', " i've ", ' i ', ' jag har ', ' jag ', ' vi har ', ' we have ', " we've ", ' has been ', ' have been ', ' har nu ', ' är nu ', ' is now ', ' are now '];
/** What a sentence names. */
const KIND_WORDS: Record<Exclude<NamedKind, 'other'>, string[]> = {
  story: ['story', 'stories', 'episode', 'episodes', 'avsnitt', 'avsnittet', 'episod', 'episoden'],
  scene: ['scene', 'scenes', 'scen', 'scenen', 'scener', 'scenerna'],
  shot: ['shot', 'shots', 'shoten', 'shotet', 'shotsen', 'bildruta'],
  screenplay: ['screenplay', 'script', 'manus', 'manuset', 'manuskript'],
  dialogue: ['dialogue', 'dialog', 'dialogen', 'replik', 'repliken', 'repliker', 'replikerna', 'lines', 'line'],
  revision: ['revision', 'revisions', 'revisionen', 'version', 'versionen', 'snapshot'],
  note: ['note', 'sticky', 'lapp', 'lappen', 'anteckning'],
  sound: ['audio', 'sound', 'clip', 'volume', 'echo', 'track', 'ljud', 'ljudet', 'klipp', 'klippet', 'volym', 'volymen', 'eko', 'spår', 'spåret', 'jämmer', 'jammer'],
  picture: ['cover', 'image', 'picture', 'layer', 'omslag', 'omslaget', 'bild', 'bilden', 'lager', 'glimmer'],
};

const tokens = (text: string) => text.toLowerCase().replace(/[’']/g, "'").split(/[^\p{L}']+/u).filter(Boolean);

/**
 * Whether the sentence says that a change was made: "Done.", "Klart!", "I added a scene",
 * "Jag har skrivit om scenen", "Added two shots.", "Tre shots har lagts till." A question never
 * does, and a past verb that is not said of the work ("The scene was made in one take" is said
 * of the story) does only with a person or "now" before it, or first in the sentence.
 */
export function claimsAChange(sentence: string): boolean {
  if (/\?\s*$/.test(sentence.trim())) return false;
  const list = tokens(sentence);
  const words = new Set(list);
  if (FINISHED.some((w) => words.has(w))) return true;
  const changed = CHANGED.filter((w) => words.has(w));
  if (changed.length === 0) return false;
  if (CHANGED.includes(list[0]) || (list[0] === 'i' && CHANGED.includes(list[1]))) return true;
  const lower = ` ${list.join(' ')} `;
  // Swedish perfect and passive ("har lagt till", "har lagts till"), or a person or "now".
  return lower.includes(' har ') || PERSON.some((p) => lower.includes(p));
}

/** The kinds a sentence names. */
export function kindsNamed(sentence: string): NamedKind[] {
  const words = new Set(tokens(sentence));
  return (Object.entries(KIND_WORDS) as [NamedKind, string[]][]).filter(([, list]) => list.some((w) => words.has(w))).map(([kind]) => kind);
}

/** Whether a named kind is among what was done (dialogue is in a shot or in the screenplay). */
export function namedWasDone(kind: NamedKind, done: ReadonlySet<ChangeKind>): boolean {
  return kind === 'dialogue' ? done.has('shot') || done.has('screenplay') : done.has(kind);
}

export function checkClaims(text: string, context: ClaimContext): ClaimCheck {
  if (context.done.length === 0 && context.notDone.length > 0) {
    return { text: null, removed: text.trim() ? [text.trim()] : [], summaryWithheld: true };
  }
  const done = new Set(context.done);
  const removed: string[] = [];
  let out = '';
  let inFence = false;
  for (const sentence of sentences(text)) {
    // A fenced block is the text written for the user, not a claim.
    const fences = (sentence.match(/```/g) ?? []).length;
    const wasInFence = inFence;
    if (fences % 2 === 1) inFence = !inFence;
    if (wasInFence || fences > 0 || !claimsAChange(sentence)) { out += sentence; continue; }
    const named = kindsNamed(sentence);
    const stands = named.length > 0 ? named.every((k) => namedWasDone(k, done)) : context.notDone.length === 0 && context.done.length > 0;
    if (stands) out += sentence;
    else { removed.push(sentence.trim()); if (sentence.endsWith('\n')) out += '\n'; }
  }
  const result = out.replace(/\n{3,}/g, '\n\n').trim();
  return { text: result, removed, summaryWithheld: false };
}
