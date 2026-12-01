/**
 * The pause between two polls of a provider's job. One function so that a test can replace the
 * pause (with a latch, or with nothing) and never has to wait for real seconds.
 */
let wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function pollWait(ms: number): Promise<void> {
  return wait(ms);
}

/** Tests only: replaces the pause. Returns a function that puts the real one back. */
export function replacePollWaitForTests(replacement: (ms: number) => Promise<void>): () => void {
  const previous = wait;
  wait = replacement;
  return () => { wait = previous; };
}
