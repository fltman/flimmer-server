/**
 * FIGURES IN THE ASSISTANTS' ANSWERS. The assistant does not make figures up: every
 * figure in an answer is checked before the user sees it, and a sentence with a figure that is
 * not backed is taken out (the window then says that something was held back).
 *
 * A figure is BACKED when it is
 *  1. in the user's question, written in digits or in words ("en och en halv sekund", "twelve");
 *  2. in the app's own facts sent with the question (the project's counts and lengths: `state`);
 *  3. in the closed set the app worked out from those facts before it read the answer
 *     (`worked`: frames and timecodes at the project's frame rate, minutes from seconds,
 *     minutes from pages; services/text/facts.ts). Membership, at the rounding a person sees
 *     ("12,4 s" stated as "12 sekunder"), never "looks plausible";
 *  4. in an operation's result, but only in a sentence that names that operation or its
 *     subject (`operations[].names`).
 * Always free: 0, 1 and the numbers up to the count of the plan's steps, a numbered list's own
 * markers, and "scene 3" when the project has at least three scenes (`positions`).
 *
 * NEVER backed by a working-out: money and prices, how long something takes (rendering,
 * exporting, waiting), sizes on disk and anything about a service (prices, limits, models).
 * A sentence about one of those keeps its figure only when the question, the app's own facts
 * or an operation it names gave it.
 *
 * Figures written as words in the ANSWER are checked too ("tre scener", "a dozen shots"). Text
 * the assistant writes FOR the user inside a fenced block (```), such as dialogue, a poem or a
 * rewritten scene, is the requested text itself and is not read for figures.
 *
 * Pure: text in, text out. `test/assistant-numbers.test.ts`.
 */

export type PositionKind = 'scene' | 'shot' | 'take' | 'episode' | 'page';

export interface NumberEvidence {
  /** What the user wrote in this turn. */
  question: string;
  /** The app's own facts as text (the context block): their figures count everywhere. */
  state: string[];
  /** The closed set worked out from the facts: numbers, and timecodes as written ("00:01:02:12", "1:02"). */
  worked?: { numbers: number[]; timecodes: string[] };
  /** Operation results, each with the words that name the operation or its subject. */
  operations?: { names: string[]; text: string }[];
  /** How many steps the plan of this turn has. */
  steps?: number;
  /** How many of each there are, for "scene 3" / "shot 12". */
  positions?: Partial<Record<PositionKind, number>>;
}

export interface Removal {
  sentence: string;
  /** The figures that were not backed, as written. */
  figures: string[];
  /** Whether the sentence was about a held subject (money, time taken, size on disk, a service). */
  held: boolean;
}

export interface NumberCheck {
  text: string;
  removed: Removal[];
}

// ============================================================================================
// Reading figures
// ============================================================================================

/** A stated figure: its value, how many decimals it was written with, and how it was written. */
interface Figure { value: number; decimals: number; written: string; percent?: boolean; timecode?: string }

const DIGITS = /\d{1,3}(?:[   .,]\d{3})+(?![\d,.]\d)|\d+(?:[.,]\d+)?/g;
const GROUPED = /^\d{1,3}(?:[   .,]\d{3})+$/;
const TIMECODE = /(?<![\d:.,])\d{1,2}:\d{2}(?::\d{2})?(?:[:;]\d{2})?(?![\d:])/g;
const PERCENT_AFTER = /^\s*(%|procent\b|percent\b|per cent\b)/i;

function parseDigits(token: string): Figure | null {
  if (GROUPED.test(token)) {
    const value = Number(token.replace(/\D/g, ''));
    return Number.isFinite(value) ? { value, decimals: 0, written: token } : null;
  }
  const plain = token.replace(',', '.');
  const value = Number(plain);
  if (!Number.isFinite(value)) return null;
  const dot = plain.indexOf('.');
  return { value, decimals: dot < 0 ? 0 : plain.length - dot - 1, written: token };
}

/** Seconds of a timecode: `m:ss`, `h:mm:ss`, or `hh:mm:ss:ff` (frames not counted). */
export function timecodeSeconds(tc: string): number | null {
  const parts = tc.split(/[:;]/).map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 4) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  noll: 0, en: 1, ett: 1, två: 2, tre: 3, fyra: 4, fem: 5, sex: 6, sju: 7, åtta: 8, nio: 9, tio: 10,
  elva: 11, tolv: 12, tretton: 13, fjorton: 14, femton: 15, sexton: 16, sjutton: 17, arton: 18, aderton: 18, nitton: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  tjugo: 20, trettio: 30, fyrtio: 40, femtio: 50, sextio: 60, sjuttio: 70, åttio: 80, nittio: 90,
};
const HUNDREDS = new Set(['hundred', 'hundra']);
const THOUSANDS = new Set(['thousand', 'tusen']);
const DOZENS: Record<string, number> = { dozen: 12, dussin: 12 };
const HALVES = new Set(['half', 'halv', 'halva', 'halvt', 'hälften']);
const QUARTERS = new Set(['quarter', 'kvart', 'fjärdedel']);
/** Words that are a number only to someone who means one ("a", "en"): 1, free anyway. */

function wordValue(token: string): number | null {
  if (token in UNITS) return UNITS[token];
  if (token in TENS) return TENS[token];
  for (const [ten, value] of Object.entries(TENS)) {
    if (token.startsWith(ten) && token.length > ten.length) {
      const unit = UNITS[token.slice(ten.length)];
      if (unit !== undefined && unit >= 1 && unit <= 9) return value + unit;
    }
  }
  for (const hundred of HUNDREDS) {
    if (token.endsWith(hundred) && token.length > hundred.length) {
      const unit = UNITS[token.slice(0, -hundred.length)];
      if (unit !== undefined && unit >= 1 && unit <= 9) return unit * 100;
    }
  }
  if (HUNDREDS.has(token)) return 100;
  if (THOUSANDS.has(token)) return 1000;
  return null;
}

const tokensOf = (text: string) => text.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);

/**
 * The figures a text gives in words, English and Swedish: "twenty-five", "tvåhundra", "three
 * thousand", "ett dussin" (12), "en och en halv" (1.5). With `relative`, also "half" (0.5) and
 * "a quarter" (0.25): what a QUESTION gives; in an answer those words are not figures.
 */
export function numbersInWords(text: string, relative = false): number[] {
  const tokens = tokensOf(text);
  const found: number[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token in DOZENS) { found.push(DOZENS[token]); i++; continue; }
    if (relative && HALVES.has(token)) { found.push(0.5); i++; continue; }
    if (relative && QUARTERS.has(token)) { found.push(0.25); i++; continue; }
    let value = wordValue(token);
    if (value === null) { i++; continue; }
    i++;
    if (value >= 20 && value < 100 && value % 10 === 0 && i < tokens.length && UNITS[tokens[i]] >= 1 && UNITS[tokens[i]] <= 9) { value += UNITS[tokens[i]]; i++; }
    if (value < 10 && i < tokens.length && HUNDREDS.has(tokens[i])) {
      value *= 100; i++;
      if (i + 1 < tokens.length && (tokens[i] === 'and' || tokens[i] === 'och') && wordValue(tokens[i + 1]) !== null) i++;
      const rest = i < tokens.length ? wordValue(tokens[i]) : null;
      if (rest !== null && rest < 100) {
        value += rest; i++;
        if (rest >= 20 && rest % 10 === 0 && i < tokens.length && UNITS[tokens[i]] >= 1 && UNITS[tokens[i]] <= 9) { value += UNITS[tokens[i]]; i++; }
      }
    }
    if (i < tokens.length && THOUSANDS.has(tokens[i]) && value < 1000) { value *= 1000; i++; }
    if (i < tokens.length && DOZENS[tokens[i]] && value < 100) { value *= 12; i++; }
    if (i + 2 < tokens.length && (tokens[i] === 'and' || tokens[i] === 'och') && ['a', 'en', 'ett', 'one'].includes(tokens[i + 1]) && HALVES.has(tokens[i + 2])) { value += 0.5; i += 3; }
    found.push(value);
  }
  return found;
}

/** A tool result without its ids (`sh1`, a UUID): the digits of an id are no figure. */
export function withoutIdentifiers(text: string): string {
  return text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\b(?=[\w-]*[A-Za-z_])(?=[\w-]*\d)[\w-]*[A-Za-z_][\w-]*\b/g, (token) => (/^\d+(?:[.,]\d+)?(s|ms|db|fps|px|k)$/i.test(token) ? token : ' '));
}

/** Every figure a text gives (digits, timecodes as seconds, words): what counts as given. */
export function givenNumbers(text: string): number[] {
  const out: number[] = [];
  for (const tc of text.match(TIMECODE) ?? []) { const s = timecodeSeconds(tc); if (s !== null) out.push(s); }
  const withoutTimecodes = text.replace(TIMECODE, (tc) => ` ${tc.split(/[:;]/).join(' ')} `);
  for (const token of withoutTimecodes.match(DIGITS) ?? []) { const f = parseDigits(token); if (f) out.push(f.value); }
  out.push(...numbersInWords(text, true));
  return out;
}

/** The figures an answer's sentence states. */
function statedFigures(sentence: string): Figure[] {
  const figures: Figure[] = [];
  // A numbered list's own marker is not a figure.
  let text = sentence.replace(/^(\s*)\d{1,3}[.)](?=\s)/, '$1');
  text = text.replace(TIMECODE, (tc) => {
    figures.push({ value: timecodeSeconds(tc) ?? NaN, decimals: 0, written: tc, timecode: tc });
    return ' ';
  });
  DIGITS.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DIGITS.exec(text))) {
    const figure = parseDigits(match[0]);
    if (!figure) continue;
    if (PERCENT_AFTER.test(text.slice(match.index + match[0].length))) figure.percent = true;
    figures.push(figure);
  }
  for (const value of numbersInWords(text)) {
    if (value > 1) figures.push({ value, decimals: 0, written: String(value) });
  }
  return figures;
}

// ============================================================================================
// What a sentence is about
// ============================================================================================

const MONEY = ['$', '€', '£', 'kr', 'sek', 'usd', 'eur', 'cent', 'cents', 'dollar', 'dollars', 'euro', 'euros', 'kronor', 'krona', 'öre',
  'price', 'prices', 'pris', 'priset', 'priser', 'cost', 'costs', 'kosta', 'kostar', 'kostnad', 'kostnaden', 'credit', 'credits', 'kredit', 'krediter', 'billed', 'debiteras'];
const TIME_TAKEN = ['render', 'rendering', 'renders', 'rendera', 'renderingen', 'renderas', 'export', 'exporting', 'exportera', 'exporten', 'exporteras',
  'upload', 'uploading', 'ladda', 'laddar', 'uppladdning', 'generate', 'generating', 'generation', 'generera', 'genereras', 'genereringen',
  // Not "takes" alone: a take is a film word, and "three takes" is a count.
  'it takes', 'takes about', 'takes around', 'take about', 'will take', 'tar', 'kommer att ta', 'wait', 'waiting', 'vänta', 'väntetid', 'queue', 'kö', 'kön'];
const DISK = ['kb', 'mb', 'gb', 'tb', 'byte', 'bytes', 'kilobyte', 'megabyte', 'gigabyte', 'disk', 'disken', 'storage', 'lagring', 'filstorlek', 'file size'];
const SERVICE = ['openrouter', 'openai', 'anthropic', 'xai', 'grok', 'google', 'gemini', 'berget', 'grunden', 'ollama', 'fal', 'elevenlabs', 'claude', 'gpt',
  'model', 'models', 'modell', 'modellen', 'modeller', 'api', 'token', 'tokens', 'limit', 'limits', 'gräns', 'gränsen', 'quota', 'kvot', 'service', 'tjänst', 'tjänsten'];

function words(sentence: string): Set<string> {
  const lower = sentence.toLowerCase();
  const set = new Set(tokensOf(lower));
  for (const c of lower) if ('$€£'.includes(c)) set.add(c);
  return set;
}

function has(sentence: string, set: Set<string>, list: string[]): boolean {
  const lower = ` ${sentence.toLowerCase().replace(/\s+/g, ' ')} `;
  return list.some((w) => (w.includes(' ') ? lower.includes(` ${w} `) : set.has(w)));
}

/** Money, how long something takes, size on disk, a service: figures only from what was given. */
function heldSubject(sentence: string): boolean {
  const set = words(sentence);
  // "take" is a film word (a take); "tar" in Swedish is "takes": only the phrases count for it.
  const taken = TIME_TAKEN.filter((w) => w !== 'tar' || / tar (ungefär|cirka|ca|runt|minst|högst|\d)/i.test(` ${sentence} `));
  return has(sentence, set, MONEY) || has(sentence, set, taken) || has(sentence, set, DISK) || has(sentence, set, SERVICE);
}

const POSITION_WORDS: Record<PositionKind, string[]> = {
  scene: ['scene', 'scen', 'scenen', 'scener'],
  shot: ['shot', 'shoten', 'shots'],
  take: ['take', 'taken', 'tagning', 'tagningen'],
  episode: ['episode', 'avsnitt', 'avsnittet', 'episod', 'story'],
  page: ['page', 'sida', 'sidan'],
};

/** Figures written right after "scene", "shot" …, as positions that exist. */
function positionalValues(sentence: string, positions: NumberEvidence['positions']): Set<number> {
  const backed = new Set<number>();
  if (!positions) return backed;
  for (const [kind, list] of Object.entries(POSITION_WORDS) as [PositionKind, string[]][]) {
    const count = positions[kind];
    if (!count) continue;
    const re = new RegExp(`\\b(?:${list.join('|')})\\s+(?:nr\\.?\\s*|no\\.?\\s*|#)?(\\d+)\\b`, 'giu');
    for (const m of sentence.matchAll(re)) { const n = Number(m[1]); if (n >= 1 && n <= count) backed.add(n); }
  }
  return backed;
}

// ============================================================================================
// The check
// ============================================================================================

/** Whether `n` as written (with `decimals`) is what `v` reads as at that rounding. */
function readsAs(v: number, n: number, decimals: number): boolean {
  // Within half a unit of the last digit written, the half itself excluded: 12.4 reads as 12,
  // 2.6 as 3, and 2.5 (two and a half minutes) as neither 2 nor 3.
  const half = 0.5 * 10 ** -Math.min(decimals, 6);
  return Math.abs(v - n) < half - 1e-12 || Math.abs(v - n) < 1e-9;
}

function backedBy(figure: Figure, allowed: number[], timecodes: Set<string>): boolean {
  if (figure.timecode) {
    if (timecodes.has(figure.timecode) || timecodes.has(figure.timecode.replace(/^0(\d:)/, '$1'))) return true;
    // A clock time without frames is as good as the seconds it reads as.
    return figure.timecode.split(/[:;]/).length <= 3 && Number.isFinite(figure.value) && allowed.some((v) => readsAs(v, figure.value, 0));
  }
  if (allowed.some((v) => readsAs(v, figure.value, figure.decimals))) return true;
  // "50 %" is backed by a share of 0.5 as well as by 50.
  return !!figure.percent && allowed.some((v) => v > 0 && v <= 1 && readsAs(v * 100, figure.value, figure.decimals));
}

/** The sentences of a text (a newline ends one; so does . ! ? before white space). */
export function sentences(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    current += c;
    if (c === '\n') { parts.push(current); current = ''; continue; }
    if ((c === '.' || c === '!' || c === '?') && i + 1 < text.length && /\s/.test(text[i + 1])) {
      // A numbered list's marker ("2. ") at the start of a line ends nothing.
      if (c === '.' && /(^|\n)[ \t]*\d{1,3}\.$/.test(current)) continue;
      // The white space after the sentence belongs to it, up to and with a line break.
      while (i + 1 < text.length && /[ \t]/.test(text[i + 1])) current += text[++i];
      if (text[i + 1] === '\n') current += text[++i];
      parts.push(current); current = '';
    }
  }
  if (current) parts.push(current);
  return parts;
}

/** The text in pieces: fenced blocks (kept as they are) and the prose between them. */
function pieces(text: string): { fenced: boolean; text: string }[] {
  const out: { fenced: boolean; text: string }[] = [];
  const re = /```[\s\S]*?(```|$)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push({ fenced: false, text: text.slice(last, m.index) });
    out.push({ fenced: true, text: m[0] });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ fenced: false, text: text.slice(last) });
  return out;
}

/** Whether a sentence names one of the words (whole words; a phrase or a tool name as written). */
function names(sentence: string, list: string[]): boolean {
  const lower = sentence.toLowerCase();
  const set = new Set(tokensOf(lower));
  return list.some((name) => {
    const n = name.toLowerCase();
    return /[\s_]/.test(n) ? lower.includes(n) || lower.includes(n.replace(/_/g, ' ')) : set.has(n) || (n.length >= 5 && [...set].some((t) => t.startsWith(n)));
  });
}

/** One sentence: kept, or the figures that are not backed. */
function checkSentence(sentence: string, evidence: NumberEvidence, given: number[], stateNumbers: number[], timecodes: Set<string>): Removal | null {
  const figures = statedFigures(sentence);
  if (figures.length === 0) return null;
  const held = heldSubject(sentence);
  const allowed = [...given];
  for (let n = 0; n <= Math.max(evidence.steps ?? 0, 1); n++) allowed.push(n);
  for (const op of evidence.operations ?? []) if (names(sentence, op.names)) allowed.push(...givenNumbers(withoutIdentifiers(op.text)));
  // A price, a time something takes, a size on disk, a fact about a service: the project's
  // counts and lengths do not give one ("4 scenes" is no render time of 4 minutes).
  if (!held) {
    allowed.push(...stateNumbers);
    allowed.push(...(evidence.worked?.numbers ?? []));
    allowed.push(...positionalValues(sentence, evidence.positions));
  }
  const tcs = held ? new Set<string>() : timecodes;
  const unbacked = figures.filter((f) => !backedBy(f, allowed, tcs));
  return unbacked.length ? { sentence: sentence.trim(), figures: unbacked.map((f) => f.written), held } : null;
}

/** `text` without the sentences that state a figure that is not backed, and what went. */
export function checkNumbers(text: string, evidence: NumberEvidence): NumberCheck {
  const given = givenNumbers(evidence.question);
  const stateNumbers = evidence.state.flatMap(givenNumbers);
  const timecodes = new Set([...(evidence.worked?.timecodes ?? []), ...evidence.state.flatMap((s) => s.match(TIMECODE) ?? []), ...(evidence.question.match(TIMECODE) ?? [])]);
  const removed: Removal[] = [];
  let out = '';
  for (const piece of pieces(text)) {
    if (piece.fenced) { out += piece.text; continue; }
    for (const sentence of sentences(piece.text)) {
      const removal = checkSentence(sentence, evidence, given, stateNumbers, timecodes);
      if (removal) {
        removed.push(removal);
        // Keep the line break a removed line ended with, so a list stays a list.
        if (sentence.endsWith('\n')) out += '\n';
      } else {
        out += sentence;
      }
    }
  }
  return { text: out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), removed };
}

/**
 * For an answer that streams: hands on each finished sentence once it is checked, and holds
 * the unfinished one until it is finished. A figure the check would remove is never sent, not
 * even for a moment. Fenced blocks are passed on as they come.
 */
export class NumberGate {
  private buffer = '';
  private inFence = false;
  readonly removed: Removal[] = [];
  constructor(private readonly evidence: NumberEvidence, private readonly emit: (text: string) => void) {}

  push(text: string): void {
    this.buffer += text;
    this.drain(false);
  }

  /** The rest, at the end of the answer. */
  end(): void {
    this.drain(true);
  }

  private drain(final: boolean): void {
    while (this.buffer) {
      const fence = this.buffer.indexOf('```');
      if (this.inFence) {
        if (fence < 0) {
          // Pass the fenced text on, but keep a trailing part that could be the start of ```.
          const keep = final ? 0 : Math.min(2, this.buffer.length);
          const out = this.buffer.slice(0, this.buffer.length - keep);
          if (out) this.emit(out);
          this.buffer = this.buffer.slice(this.buffer.length - keep);
          return;
        }
        this.emit(this.buffer.slice(0, fence + 3));
        this.buffer = this.buffer.slice(fence + 3);
        this.inFence = false;
        continue;
      }
      const prose = fence < 0 ? this.buffer : this.buffer.slice(0, fence);
      const parts = sentences(prose);
      // The last part is finished only when white space follows it ("2400." may go on as "2400.5").
      let ready = parts;
      let rest = '';
      if (fence < 0 && !final) {
        const last = parts.at(-1) ?? '';
        if (!/\n$/.test(last) && !/[.!?][ \t]+$/.test(last)) { ready = parts.slice(0, -1); rest = last; }
        // A trailing "`" or "``" may be the start of a fence.
        if (/`{1,2}$/.test(rest)) { /* held with the rest */ }
      }
      for (const sentence of ready) {
        const check = checkNumbers(sentence, this.evidence);
        if (check.removed.length) { this.removed.push(...check.removed); if (sentence.endsWith('\n')) this.emit('\n'); }
        else this.emit(sentence);
      }
      if (fence < 0) { this.buffer = rest; return; }
      this.buffer = this.buffer.slice(fence + 3);
      this.emit('```');
      this.inFence = true;
    }
  }
}
