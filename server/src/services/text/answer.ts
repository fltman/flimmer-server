/**
 * What becomes of an assistant's answer before the user reads it: the figures are checked
 * (services/text/numbers.ts) and so are the claims about what was done
 * (services/text/claims.ts). The Copilot, the script chat and the dramaturg all go through
 * here; the answer that is stored and sent is the checked one, with `withheld` saying how many
 * sentences were held back (the window then shows Flimmer's own line about it).
 */
import { checkClaims, claimsAChange, kindsNamed, namedWasDone, type ClaimContext } from './claims.js';
import { NumberGate, checkNumbers, type NumberEvidence, type Removal } from './numbers.js';

export interface Withheld {
  /** Sentences held back because a figure in them was not backed. */
  numbers: number;
  /** Sentences held back because they said something was done that was not. */
  claims: number;
}

export interface CheckedAnswer {
  text: string;
  withheld: Withheld;
  /** The model's summary was not shown at all: nothing it planned was done. */
  summaryWithheld: boolean;
  /** For the evaluation and the logs: what went and why. */
  removedNumbers: Removal[];
  removedClaims: string[];
}

export function checkAnswer(text: string, evidence: NumberEvidence, claims: ClaimContext): CheckedAnswer {
  const numbers = checkNumbers(text, evidence);
  const claimCheck = checkClaims(numbers.text, claims);
  return {
    text: claimCheck.text ?? '',
    withheld: { numbers: numbers.removed.length, claims: claimCheck.summaryWithheld ? 0 : claimCheck.removed.length },
    summaryWithheld: claimCheck.summaryWithheld,
    removedNumbers: numbers.removed,
    removedClaims: claimCheck.removed,
  };
}

/**
 * The same for an answer that streams: each finished sentence is checked for figures and for
 * claims and only then sent on; the unfinished one is held until it is finished. `claims` is
 * read when a sentence is ready (the tools of the turn have run by then). When nothing the
 * model planned was done, nothing of its text is sent (`summaryWithheld`).
 */
export class AnswerGate {
  private readonly numbers: NumberGate;
  readonly removedClaims: string[] = [];
  private withheldWhole = false;
  private sent = '';

  constructor(evidence: NumberEvidence, private readonly claims: () => ClaimContext, private readonly emit: (text: string) => void) {
    this.numbers = new NumberGate(evidence, (sentence) => this.onSentence(sentence));
  }

  private onSentence(sentence: string): void {
    const context = this.claims();
    if (context.done.length === 0 && context.notDone.length > 0) {
      this.withheldWhole = true;
      if (sentence.trim()) this.removedClaims.push(sentence.trim());
      return;
    }
    if (!sentence.includes('```') && claimsAChange(sentence)) {
      const named = kindsNamed(sentence);
      const done = new Set(context.done);
      const stands = named.length > 0 ? named.every((k) => namedWasDone(k, done)) : context.notDone.length === 0 && context.done.length > 0;
      if (!stands) { this.removedClaims.push(sentence.trim()); if (sentence.endsWith('\n')) { this.sent += '\n'; this.emit('\n'); } return; }
    }
    this.sent += sentence;
    this.emit(sentence);
  }

  push(text: string): void { this.numbers.push(text); }
  end(): void { this.numbers.end(); }

  /** What was sent, and what was held back. */
  result(): CheckedAnswer {
    return {
      text: this.withheldWhole ? '' : this.sent.trim(),
      withheld: { numbers: this.numbers.removed.length, claims: this.withheldWhole ? 0 : this.removedClaims.length },
      summaryWithheld: this.withheldWhole,
      removedNumbers: this.numbers.removed,
      removedClaims: this.removedClaims,
    };
  }
}
