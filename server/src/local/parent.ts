/**
 * A helper must not outlive the app that started it (it would hold the folder lock and the
 * port). When the parent process goes away, the helper is adopted by launchd and its parent
 * pid changes: that is the signal to shut down gracefully.
 */
export function watchParent(onGone: () => void, intervalMs = 2_000): void {
  const parent = process.ppid;
  if (parent <= 1) return;
  const timer = setInterval(() => {
    if (process.ppid === parent) return;
    clearInterval(timer);
    onGone();
  }, intervalMs);
  timer.unref();
}
