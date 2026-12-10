import fs from "fs";

/**
 * Watches `filePath` by name, so editors that save by replacing the file keep the stream alive. Every event reports
 * `statCurrent()`, which re-applies the read check to whatever the path names now and is null when it no longer passes.
 */
export function watchFile(filePath: string, stat: fs.Stats, statCurrent: () => fs.Stats | null): Response {
  let watcher: fs.FSWatcher | null = null;
  let lastMtimeMs = stat.mtimeMs;
  let lastSize = stat.size;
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
      // Send initial ping so client knows connection is live
      send("connected", { filePath });
      try {
        watcher = fs.watch(filePath, () => {
          const s = statCurrent();
          if (!s) {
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
        watcher.on("error", () => {
          try { controller.close(); } catch { /* ignore */ }
        });
      } catch {
        send("error", { message: "Failed to watch file" });
        controller.close();
      }
    },
    cancel() {
      try { watcher?.close(); } catch { /* ignore */ }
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
