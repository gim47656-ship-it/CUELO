import { agent, Signal, StreamRuntime, Wire } from "../native/agent";
import { processGlobal } from "../process-globals";

const encoder = new TextEncoder();
let queue: ByteLengthQueuingStrategy | undefined;

interface SseWriter {
  readonly stream: StreamRuntime;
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
 * An event stream never finishes by itself. Signal handlers must finish the
 * response so an open tab cannot hold the server in its draining phase.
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
export function createSseStream(signal: AbortSignal | undefined, source: {
  entries?: boolean;
  chat?: boolean;
  pending?: boolean;
  start(writer: SseWriter): void | Promise<void>;
}) {
  const releases: (() => void)[] = [];
  const stopNotices: (() => void)[] = [];
  const transport = new StreamRuntime(source.entries, source.chat, source.pending, true);
  const release = (fn: () => void) => {
    try { fn(); } catch (error) { console.error("[sse] cleanup failed", error); }
  };
  const cleanup = () => {
    transport.release();
    for (const fn of releases) release(fn);
    releases.length = 0;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = () => {
        cleanup();
        try { controller.close(); } catch { /* reader already gone */ }
      };
      const end = () => { if (transport.signal(Wire.End) === Signal.Close) finish(); };
      const open = openStreams();
      if (signal?.aborted || open.stopping) return end();
      const stop = () => {
        if (transport.signal(Wire.Stop) !== Signal.Notice) return;
        for (const notify of stopNotices) release(notify);
        end();
      };
      open.ends.add(stop);
      releases.push(() => open.ends.delete(stop));
      signal?.addEventListener("abort", end, { once: true });
      releases.push(() => signal?.removeEventListener("abort", end));
      const write = (data?: unknown, prefix = "") => {
        if (transport.released) return false;
        let frame: string;
        try {
          frame = data === undefined ? `:${prefix}\n\n` : `${prefix}data: ${JSON.stringify(data)}\n\n`;
        } catch (error) {
          console.error("[sse] event serialization failed", error);
          return false;
        }
        // A client that stopped reading would otherwise buffer every later event in memory. Ending
        // still delivers what is queued, and EventSource reconnects through the normal replay.
        const action = transport.signal(Wire.Write, controller.desiredSize);
        if (action === Signal.Closed) return false;
        if (action === Signal.Overflow) {
          console.warn("[sse] client stopped reading; closing stream");
          finish();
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
          stream: transport,
          get closed() { return transport.released; },
          get backlogged() { return !!transport.signal(Wire.Backlog, controller.desiredSize); },
          send: write,
          heartbeat: (comment) => write(undefined, comment),
          end,
          // A subscription may synchronously replay into a disconnected stream before returning its disposer.
          onClose(fn) { if (transport.released) release(fn); else releases.push(fn); },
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
  }, queue ??= new ByteLengthQueuingStrategy({ highWaterMark: agent().sse_limit() }));
}
