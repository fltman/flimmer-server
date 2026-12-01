/**
 * Aborts a long-running streamed response (SSE) when the client goes away or an overall
 * deadline passes. Pass `signal` to upstream requests; `reason` tells the catch block why.
 */
export interface StreamGuard {
  readonly signal: AbortSignal;
  readonly reason: 'timeout' | 'disconnect' | null;
  dispose(): void;
}

interface ClosableResponse {
  on(event: 'close', listener: () => void): unknown;
  readonly writableEnded: boolean;
}

export function createStreamGuard(
  res: ClosableResponse,
  timeoutMs: number,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } = { setTimeout, clearTimeout },
): StreamGuard {
  const controller = new AbortController();
  let reason: StreamGuard['reason'] = null;
  const timer = timers.setTimeout(() => {
    if (reason) return;
    reason = 'timeout';
    controller.abort(new Error('Stream timed out'));
  }, timeoutMs);
  // `res` (not `req`) closes when the connection drops; after a normal end() writableEnded is set.
  res.on('close', () => {
    timers.clearTimeout(timer);
    if (reason || res.writableEnded) return;
    reason = 'disconnect';
    controller.abort(new Error('Client disconnected'));
  });
  return {
    signal: controller.signal,
    get reason() { return reason; },
    dispose: () => timers.clearTimeout(timer),
  };
}
