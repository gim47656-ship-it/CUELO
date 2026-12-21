interface SseWriter {
  readonly closed: boolean;
  send(data: unknown, prefix?: string): boolean;
  heartbeat(): void;
  end(): void;
  onClose(release: () => void): void;
}

/**
 * Unread bytes a client may leave queued before the stream ends. Large enough for the biggest
 * observed session snapshot frame (about 6 MiB) plus the events behind it while a normal reader drains.
 */
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;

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
        // A client that stopped reading would otherwise buffer every later event in memory. Ending
        // still delivers what is queued, and EventSource reconnects through the normal replay.
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          console.warn("[sse] client stopped reading; closing stream");
          end();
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
  }, new ByteLengthQueuingStrategy({ highWaterMark: MAX_QUEUED_BYTES }));
}
