interface SseWriter {
  readonly closed: boolean;
  send(data: unknown, prefix?: string): boolean;
  heartbeat(): void;
  end(): void;
  onClose(release: () => void): void;
}

/** A disconnect can surface as a write failure before either abort or cancel arrives. */
export function createSseStream(signal: AbortSignal | undefined, source: { start(writer: SseWriter): void | Promise<void> }) {
  const encoder = new TextEncoder();
  const releases: (() => void)[] = [];
  let closed = false;
  const release = (fn: () => void) => {
    try { fn(); } catch (error) { console.error("[sse] cleanup failed", error); }
  };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    for (const fn of releases) release(fn);
    releases.length = 0;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const end = () => {
        if (closed) return;
        cleanup();
        try { controller.close(); } catch { /* reader already gone */ }
      };
      if (signal?.aborted) return end();
      signal?.addEventListener("abort", end, { once: true });
      releases.push(() => signal?.removeEventListener("abort", end));
      const write = (data?: unknown, prefix = "") => {
        if (closed) return false;
        let frame: string;
        try {
          frame = data === undefined ? ":\n\n" : `${prefix}data: ${JSON.stringify(data)}\n\n`;
        } catch (error) {
          console.error("[sse] event serialization failed", error);
          return false;
        }
        try {
          controller.enqueue(encoder.encode(frame));
          return true;
        } catch {
          end();
          return false;
        }
      };
      try {
        const started = source.start({
          get closed() { return closed; },
          send: write,
          heartbeat: () => write(),
          end,
          // A subscription may synchronously replay into a disconnected stream before returning its disposer.
          onClose(fn) { if (closed) release(fn); else releases.push(fn); },
        });
        return started?.catch(error => {
          cleanup();
          throw error;
        });
      } catch (error) {
        cleanup();
        throw error;
      }
    },
    cancel: cleanup,
  });
}
