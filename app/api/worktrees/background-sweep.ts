/** Runs a per-project cleanup off the request path: at most one run per key at
 *  a time, and no new run until `cooldownMs` after the last successful one.
 *  A failed run starts no cooldown, so the next request retries it. */
export function createBackgroundSweeper(options: {
  sweep: (target: string) => Promise<unknown>;
  cooldownMs: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}) {
  const now = options.now ?? Date.now;
  const running = new Map<string, Promise<void>>();
  const lastSuccess = new Map<string, number>();

  /** Starts a sweep of `target` keyed by `key`; returns its promise, or
   *  undefined when one is already running or the key is cooling down. */
  return function schedule(key: string, target: string): Promise<void> | undefined {
    if (running.has(key)) return undefined;
    const last = lastSuccess.get(key);
    if (last !== undefined && now() - last < options.cooldownMs) return undefined;
    const run = Promise.resolve()
      .then(() => options.sweep(target))
      .then(
        () => { lastSuccess.set(key, now()); },
        (error) => { options.onError?.(error); },
      )
      .finally(() => { running.delete(key); });
    running.set(key, run);
    return run;
  };
}
