import { createHash } from "node:crypto";
import fs from "fs";
import path from "path";
import { fileVersion } from "../file-version";
import { createSseStream } from "../rpc/sse";

/**
 * Watches `filePath` by name, so editors that save by replacing the file keep the stream alive. Every event reports
 * `statCurrent()`, which re-applies the read check to whatever the path names now. A missing path reports a change of
 * size 0 (the client refetches and sees 404); once the path fails the check the watch ends without another event.
 */
export function watchFile(filePath: string, stat: fs.Stats, statCurrent: () => fs.Stats | "not-found" | "denied", signal?: AbortSignal): Response {
  let last: fs.Stats | undefined = stat;
  const stream = createSseStream(signal, {
    start(sse) {
      // A new connection can miss saves. Identify the current version without
      // exposing a filesystem's device and inode numbers in the event stream.
      const send = (event: string, data: Record<string, unknown>) => {
        const id = last ? createHash("sha256").update(fileVersion(last)).digest("base64url") : "missing";
        return sse.send(data, `event: ${event}\nid: ${id}\n`);
      };
      if (!send("connected", { filePath, size: stat.size })) return;
      let watcher: fs.FSWatcher;
      const name = path.basename(filePath);
      // A file watch follows the old inode after rename. Rebind on replacement, and
      // watch just this name in its parent while the file is temporarily absent.
      const attach = () => {
        watcher?.close();
        try {
          watcher = last ? fs.watch(filePath, changed) : fs.watch(path.dirname(filePath), (_, entry) => {
            if (!entry || entry === name) changed();
          });
          watcher.on("error", sse.end);
        } catch {
          send("error", { message: "Failed to watch file" });
          sse.end();
        }
      };
      function changed() {
        if (sse.closed) return;
        const current = statCurrent();
        if (current === "denied") return sse.end();
        if (current === "not-found") {
          if (!last) return;
          last = undefined;
          attach();
          send("change", { mtime: new Date().toISOString(), size: 0 });
          return;
        }
        const replaced = !last || current.dev !== last.dev || current.ino !== last.ino;
        // Ignore the access events some systems send when the client reads the file.
        if (!replaced && current.mtimeMs === last?.mtimeMs && current.size === last.size) return;
        last = current;
        if (replaced) attach();
        send("change", { mtime: current.mtime.toISOString(), size: current.size });
      }
      sse.onClose(() => watcher?.close());
      attach();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "close",
      "X-Accel-Buffering": "no",
    },
  });
}
