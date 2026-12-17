import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchFile } from "./watch";

for (const reason of ["pre-abort", "abort", "cancel", "initial failure", "change failure"]) {
  test(`file watch releases its native handle on ${reason}`, async () => {
    const client = new AbortController();
    const dir = fs.mkdtempSync(join(tmpdir(), "watch-sse-"));
    const file = join(dir, "file");
    fs.writeFileSync(file, "original");
    const watch = spyOn(fs, "watch");
    const enqueue = spyOn(ReadableStreamDefaultController.prototype, "enqueue");
    const fail = () => { throw new TypeError("Controller is already closed"); };
    try {
      if (reason === "pre-abort") client.abort();
      if (reason === "initial failure") enqueue.mockImplementationOnce(fail);
      const response = watchFile(file, fs.statSync(file), () => fs.statSync(file), client.signal);
      const reader = response.body!.getReader();
      if (reason === "pre-abort" || reason === "initial failure") {
        expect(watch).not.toHaveBeenCalled();
      } else {
        const opened = watch.mock.results[0];
        if (opened.type !== "return") throw new Error("Expected a live watcher");
        const watcher = opened.value;
        const closed = once(watcher, "close");
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: connected");
        if (reason === "abort") client.abort();
        if (reason === "cancel") await reader.cancel();
        if (reason === "change failure") {
          enqueue.mockImplementationOnce(fail);
          fs.appendFileSync(file, "changed");
        }
        await closed;
      }
      expect((await reader.read()).done).toBe(true);
    } finally {
      client.abort();
      enqueue.mockRestore();
      watch.mockRestore();
      fs.rmSync(dir, { recursive: true });
    }
  });
}
