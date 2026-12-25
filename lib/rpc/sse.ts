import { processGlobal } from "../process-globals";

interface SseWriter {
  readonly closed: boolean;
  /** The client has not yet taken every frame already sent. */
  readonly backlogged: boolean;
  send(data: unknown, prefix?: string): boolean;
  /** An SSE comment line; `comment` is what follows the colon. */
  heartbeat(comment?: string): void;
  end(): void;
  onClose(release: () => void): void;
  /** Runs when the server is asked to stop, while the stream can still send a last frame. */
  onServerStop(notify: () => void): void;
}

/**
 * Unread bytes a client may leave queued before the stream ends. Large enough for the biggest
 * observed session snapshot frame (about 6 MiB) plus the events behind it while a normal reader drains.
 */
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;

/**
 * `next start` finishes every open response before it exits, and an event stream never finishes by
 * itself, so one open tab would hold a restart until the service manager kills the process.
 * Routes answer with `Connection: close`; a kept-alive socket would hold the exit five more seconds.
 */
function openStreams() {
  return processGlobal("__cueloSseStreams", () => {
    const state = { ends: new Set<() => void>(), stopping: false };
    const stop = () => {
      state.stopping = true;
      for (const end of [...state.ends]) end();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return state;
  });
}

/** A disconnect can surface as a write failure before either abort or cancel arrives. */
export function createSseStream(signal: AbortSignal | undefined, source: { start(writer: SseWriter): void | Promise<void> }) {
  const encoder = new TextEncoder();
  const releases: (() => void)[] = [];
  const stopNotices: (() => void)[] = [];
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
      const open = openStreams();
      if (signal?.aborted || open.stopping) return end();
      const stop = () => {
        for (const notify of stopNotices) release(notify);
        end();
      };
      open.ends.add(stop);
      releases.push(() => open.ends.delete(stop));
      signal?.addEventListener("abort", end, { once: true });
      releases.push(() => signal?.removeEventListener("abort", end));
      const write = (data?: unknown, prefix = "") => {
        if (closed) return false;
        let frame: string;
        try {
          frame = data === undefined ? `:${prefix}\n\n` : `${prefix}data: ${JSON.stringify(data)}\n\n`;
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
          get backlogged() { return !closed && controller.desiredSize !== null && controller.desiredSize < MAX_QUEUED_BYTES; },
          send: write,
          heartbeat: (comment) => write(undefined, comment),
          end,
          // A subscription may synchronously replay into a disconnected stream before returning its disposer.
          onClose(fn) { if (closed) release(fn); else releases.push(fn); },
          onServerStop(fn) { stopNotices.push(fn); },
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
