import fs from "fs";

/**
 * Watches `filePath` by name, so editors that save by replacing the file keep the stream alive. Every event reports
 * `statCurrent()`, which re-applies the read check to whatever the path names now. A missing path reports a change of
 * size 0 (the client refetches and sees 404); once the path fails the check the watch ends without another event.
 */
export function watchFile(filePath: string, stat: fs.Stats, statCurrent: () => fs.Stats | "not-found" | "denied"): Response {
  let watcher: fs.FSWatcher | null = null;
  let lastMtimeMs = stat.mtimeMs;
  let lastSize = stat.size;
  const stopWatching = () => {
    try { watcher?.close(); } catch { /* ignore */ }
    watcher = null;
  };
  const stream = new ReadableStream({
    start(controller) {
      const send = (eventName: string, data: Record<string, unknown>) => {
        const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
        try {
          controller.enqueue(new TextEncoder().encode(payload));
        } catch {
          // client disconnected
        }
      };
      const end = () => {
        stopWatching();
        try { controller.close(); } catch { /* ignore */ }
      };
      // Send initial ping so client knows connection is live
      send("connected", { filePath });
      try {
        watcher = fs.watch(filePath, () => {
          if (!watcher) return;
          const s = statCurrent();
          if (s === "denied") {
            end();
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
        watcher.on("error", end);
      } catch {
        send("error", { message: "Failed to watch file" });
        controller.close();
      }
    },
    cancel() {
      stopWatching();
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
