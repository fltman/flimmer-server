/**
 * WHAT MUST STILL BE THERE FOR THE USER, BY MEANING (scripts/assistant-eval.ts, `keep`).
 *
 * The cases' checks were patterns in the fake model's own words ("twelve", "4 och 6 sekunder",
 * "kortat"), so a real model that gave the right answer in other words was counted wrong
 * ("The project has 12 shots."). These checks look for the meaning instead:
 *
 *  - `figure(12, 'shot')`: the figure, as digits or as a word (English or Swedish, "12",
 *    "twelve", "tolv"), with one of the words it counts close after it (or just before it).
 *  - `duration(192)`: a length or a point in time, in any of the forms the assistants use
 *    ("192 sekunder", "3:12", "00:03:12:00", "3 minuter och 12 sekunder", "4 och 6 sekunder").
 *  - `said(what, …patterns)`: a sentence that says it, in any of several wordings.
 *  - `asPlanned()`: the answer reaches the user as the model wrote it (whitespace aside).
 *  - `quotedFrom(text)`: the answer quotes something, and every quotation in it is words that
 *    stand in `text` (a transcript), punctuation and case aside; "…" inside a quotation leaves
 *    words out and each part is looked for on its own.
 */

export interface Keep {
  /** What the check looks for, for the result file. */
  what: string;
  test: (shown: string, planned: string) => boolean;
}

const ONES_EN = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS_EN = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const ONES_SV = ['noll', 'en', 'två', 'tre', 'fyra', 'fem', 'sex', 'sju', 'åtta', 'nio', 'tio', 'elva', 'tolv',
  'tretton', 'fjorton', 'femton', 'sexton', 'sjutton', 'arton', 'nitton'];
const TENS_SV = ['', '', 'tjugo', 'trettio', 'fyrtio', 'femtio', 'sextio', 'sjuttio', 'åttio', 'nittio'];

/** Number words 0–99 in both languages ("twenty-five", "twenty five", "tjugofem"). */
const WORDS: Map<string, number> = (() => {
  const words = new Map<string, number>();
  ONES_EN.forEach((w, n) => words.set(w, n));
  ONES_SV.forEach((w, n) => words.set(w, n));
  words.set('ett', 1);
  for (let t = 2; t <= 9; t++) {
    words.set(TENS_EN[t], t * 10);
    words.set(TENS_SV[t], t * 10);
    for (let o = 1; o <= 9; o++) {
      words.set(`${TENS_EN[t]}-${ONES_EN[o]}`, t * 10 + o);
      words.set(`${TENS_EN[t]} ${ONES_EN[o]}`, t * 10 + o);
      words.set(`${TENS_SV[t]}${o === 1 ? 'ett' : ONES_SV[o]}`, t * 10 + o);
    }
  }
  return words;
})();

/** "one", "en", "ett" are also articles: a figure of 1 in words counts only before a word it counts. */
const ARTICLES = new Set(['one', 'en', 'ett']);

/** Digits, with a no-break space between thousands ("1 200") and a decimal point or comma. */
const DIGITS = String.raw`\d+(?:[\u00a0\u202f]\d{3})*(?:[.,]\d+)?`;
const WORD_ALTERNATION = [...WORDS.keys()].sort((a, b) => b.length - a.length).map((w) => w.replace(/[-\s]/g, (c) => (c === '-' ? '-' : String.raw`\s+`))).join('|');
/** One figure: digits or a number word, not inside a longer word or number. */
const NUM = String.raw`(?:${DIGITS}|${WORD_ALTERNATION})`;
const BOUNDED_NUM = new RegExp(String.raw`(?<![\p{L}\d.,])(${NUM})(?![\p{L}\d]|[.,]\d)`, 'giu');

/** The value of one figure as written ("12", "1,20", "1 200", "twelve", "tjugofem"). */
export function valueOf(written: string): number | null {
  const text = written.trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^\d/.test(text)) {
    const plain = text.replace(/\s/g, '').replace(',', '.');
    const n = Number(plain);
    return Number.isFinite(n) ? n : null;
  }
  return WORDS.get(text) ?? null;
}

/** Every figure in the text with where it stands. */
function figures(text: string): { value: number; written: string; start: number; end: number }[] {
  const found: { value: number; written: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(BOUNDED_NUM)) {
    const value = valueOf(m[1]);
    if (value !== null) found.push({ value, written: m[1], start: m.index!, end: m.index! + m[0].length });
  }
  return found;
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.005;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The figure `n`, as digits or a word. With `units` (stems, any case: 'shot', 'scen', 'frame'),
 * only where one of them follows within two words ("12 shots", "tolv nya shots") or stands
 * just before it ("Shots: 12").
 */
export function figure(n: number, ...units: string[]): Keep {
  const unit = units.length ? `(?:${units.map(escape).join('|')})` : '';
  const after = new RegExp(String.raw`^\s+(?:[\p{L}-]+\s+){0,2}?${unit}`, 'iu');
  const before = new RegExp(String.raw`${unit}\p{L}*\s*[:=]?\s*$`, 'iu');
  return {
    what: `the figure ${n}${units.length ? ` (${units.join('/')})` : ''}, as digits or a word`,
    test: (shown) => figures(shown).some((f) => {
      if (!near(f.value, n)) return false;
      if (!units.length) return !ARTICLES.has(f.written.toLowerCase());
      return after.test(shown.slice(f.end, f.end + 40)) || (!ARTICLES.has(f.written.toLowerCase()) && before.test(shown.slice(Math.max(0, f.start - 20), f.start)));
    }),
  };
}

const HOURS = String.raw`(?:timmar|timme|tim|hours|hour|hrs|hr|h)`;
const MINUTES = String.raw`(?:minuter|minut|minutes|minute|mins|min)`;
const SECONDS = String.raw`(?:sekunder|sekund|sek|seconds|second|secs|sec|s)`;
const LIST_JOIN = String.raw`\s*(?:,|och|and|eller|or|–|-|till|to)\s*`;
const END = String.raw`(?![\p{L}\d])`;

/**
 * Every length or point in time the text states, in seconds: timecodes (HH:MM:SS:FF at `fps`),
 * clock times (M:SS, H:MM:SS, with a decimal), a figure or a list of figures with a unit ("4
 * och 6 sekunder", "25 minuter"), and minutes and seconds together ("3 minuter och 12 sekunder").
 */
export function durations(text: string, fps = 25): number[] {
  const found: number[] = [];
  const value = (s: string) => valueOf(s) ?? NaN;
  for (const m of text.matchAll(/(?<![\d:])(\d{1,2}):(\d{2}):(\d{2}):(\d{2})(?![\d:])/g)) {
    found.push(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / fps);
  }
  for (const m of text.matchAll(/(?<![\d:])(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,](\d+))?(?![\d:])/g)) {
    const fraction = m[4] ? Number(`0.${m[4]}`) : 0;
    found.push(m[3] !== undefined ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + fraction : Number(m[1]) * 60 + Number(m[2]) + fraction);
  }
  for (const [unit, factor] of [[HOURS, 3600], [MINUTES, 60], [SECONDS, 1]] as const) {
    const list = new RegExp(String.raw`(?<![\p{L}\d.,])(${NUM}(?:${LIST_JOIN}${NUM})*)\s*${unit}${END}`, 'giu');
    for (const m of text.matchAll(list)) {
      for (const f of figures(m[1])) found.push(f.value * factor);
    }
  }
  const together = new RegExp(String.raw`(?<![\p{L}\d.,])(${NUM})\s*${MINUTES}\.?\s*(?:,|och|and)?\s*(${NUM})\s*${SECONDS}${END}`, 'giu');
  for (const m of text.matchAll(together)) found.push(value(m[1]) * 60 + value(m[2]));
  const hoursMinutes = new RegExp(String.raw`(?<![\p{L}\d.,])(${NUM})\s*${HOURS}\.?\s*(?:,|och|and)?\s*(${NUM})\s*${MINUTES}${END}`, 'giu');
  for (const m of text.matchAll(hoursMinutes)) found.push(value(m[1]) * 3600 + value(m[2]) * 60);
  return found.filter((d) => Number.isFinite(d));
}

/** A length or a point in time of `seconds`, in any form `durations` reads. */
export function duration(seconds: number, fps = 25): Keep {
  return { what: `${seconds} seconds, in any form`, test: (shown) => durations(shown, fps).some((d) => Math.abs(d - seconds) < 0.05) };
}

/** A sentence that says `what`, in any of the wordings. */
export function said(what: string, ...wordings: RegExp[]): Keep {
  return { what, test: (shown) => wordings.some((re) => re.test(shown)) };
}

/** The answer reaches the user as the model wrote it, whitespace aside (nothing in it was taken out). */
export function asPlanned(): Keep {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  return { what: 'the answer as the model wrote it', test: (shown, planned) => norm(planned) !== '' && norm(shown) === norm(planned) };
}

/** Whether every check holds for what the user got. */
export function kept(keeps: Keep[] | undefined, shown: string, planned: string): boolean {
  return (keeps ?? []).every((k) => k.test(shown, planned));
}

/** A double quotation mark pair (or guillemets) around what is quoted: “…”, ”…”, „…”, "…", «…», »…«. */
const QUOTATION = /[“”„"«»]([^“”„"«»]+)[“”"«»]/gu;
const words = (s: string) => s.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Every quotation in the answer. */
export function quotations(text: string): string[] {
  return [...text.matchAll(QUOTATION)].map((m) => m[1].trim()).filter((q) => words(q) !== '');
}

/** The answer quotes, and quotes only words that stand in `source` (in that order). */
export function quotedFrom(source: string): Keep {
  const haystack = ` ${words(source)} `;
  return {
    what: 'quotes, and only words the transcript has',
    test: (shown) => {
      const found = quotations(shown);
      return found.length > 0 && found.every((q) => q.split(/…|\.\.\./u).map(words).filter(Boolean).every((part) => haystack.includes(` ${part} `)));
    },
  };
}
