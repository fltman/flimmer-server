/**
 * The paid work in flight in this process: every job that a provider is, or is about to be,
 * paid for and whose result is not yet stored. Image, video, lip sync, upscaling, quick
 * actions, voice-over, radio plays and every call to a language or vision model register here.
 *
 * Why it exists: the app shows what is going on, and a helper that is asked to quit knows what
 * it would end. (It used to hold new jobs back before a restart for new API keys. A helper is
 * no longer restarted for a key: the app hands the running helper the key, `PUT /local/keys`,
 * and a job that already runs keeps the key it started with.)
 *
 * It only counts: nothing is ever held back.
 */

export type PaidJobKind = 'image' | 'video' | 'lipsync' | 'portrait' | 'upscale' | 'workflow' | 'voice' | 'radio-play' | 'text' | 'vision';

let running = 0;
const byKind = new Map<PaidJobKind, number>();
const listeners = new Set<(running: number) => void>();

function changed(): void {
  for (const listener of listeners) {
    try { listener(running); } catch { /* a listener's fault is not the job's */ }
  }
}

/**
 * Registers a paid job. Call it before anything is sent to the provider, and call the returned
 * function exactly when the job is over and its result is stored (calling it twice is harmless).
 */
export function beginPaidJob(kind: PaidJobKind): () => void {
  running += 1;
  byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
  changed();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    running -= 1;
    byKind.set(kind, (byKind.get(kind) ?? 1) - 1);
    changed();
  };
}

/** Runs `work` as a paid job: registered before it starts, over when it settles. */
export async function paidJob<T>(kind: PaidJobKind, work: () => Promise<T>): Promise<T> {
  const done = beginPaidJob(kind);
  try { return await work(); } finally { done(); }
}

export function paidJobsRunning(): number {
  return running;
}

/** Names and numbers only: `{ running: 2, kinds: { image: 1, text: 1 } }`. */
export function paidJobsStatus(): { running: number; kinds: Record<string, number> } {
  return { running, kinds: Object.fromEntries([...byKind].filter(([, n]) => n > 0)) };
}

/** Called with the number of running jobs every time it changes. Returns the unsubscriber. */
export function onPaidJobsChange(listener: (running: number) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests only. */
export function resetPaidJobsForTests(): void {
  running = 0;
  byKind.clear();
}
