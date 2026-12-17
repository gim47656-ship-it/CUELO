import fs from "fs";
import { createSseStream } from "../rpc/sse";

/**
 * Watches `filePath` by name, so editors that save by replacing the file keep the stream alive. Every event reports
 * `statCurrent()`, which re-applies the read check to whatever the path names now. A missing path reports a change of
 * size 0 (the client refetches and sees 404); once the path fails the check the watch ends without another event.
 */
export function watchFile(filePath: string, stat: fs.Stats, statCurrent: () => fs.Stats | "not-found" | "denied", signal?: AbortSignal): Response {
  let lastMtimeMs = stat.mtimeMs;
  let lastSize = stat.size;
  const stream = createSseStream(signal, {
    start(sse) {
      const send = (event: string, data: Record<string, unknown>) => sse.send(data, `event: ${event}\n`);
      if (!send("connected", { filePath })) return;
      try {
        const watcher = fs.watch(filePath, () => {
          if (sse.closed) return;
          const s = statCurrent();
          if (s === "denied") {
            sse.end();
            return;
          }
          if (s === "not-found") {
            // The client now shows the missing file; a file recreated with the same size and time is a change again.
            lastMtimeMs = Number.NaN;
            lastSize = -1;
            send("change", { mtime: new Date().toISOString(), size: 0 });
            return;
          }
          // Some platforms emit watch events for file reads/attribute
          // access. Ignore those or the client's refresh read loops.
          if (s.mtimeMs === lastMtimeMs && s.size === lastSize) return;
          lastMtimeMs = s.mtimeMs;
          lastSize = s.size;
          send("change", { mtime: s.mtime.toISOString(), size: s.size });
        });
        sse.onClose(() => watcher.close());
        watcher.on("error", sse.end);
      } catch {
        send("error", { message: "Failed to watch file" });
        sse.end();
      }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
