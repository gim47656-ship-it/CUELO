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

test("after an atomic save with preserved size and time, a later edit still reaches the reader", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "watch-replace-"));
  const file = join(dir, "code.ts");
  const saved = join(dir, "code.tmp");
  fs.writeFileSync(file, "v1");
  fs.utimesSync(file, 1700000000, 1700000000);
  const original = fs.statSync(file);
  const reader = watchFile(file, original, () => fs.statSync(file)).body!.getReader();
  const event = async () => new TextDecoder().decode((await reader.read()).value);
  try {
    const connected = await event();
    expect(connected).toContain("event: connected");
    const prior = /^id: (.+)$/m.exec(connected)?.[1];
    expect(prior).toBeTruthy();
    fs.writeFileSync(saved, "v2");
    fs.utimesSync(saved, original.atime, original.mtime);
    fs.renameSync(saved, file);
    const replaced = await event();
    expect(replaced).toContain('"size":2');
    const current = /^id: (.+)$/m.exec(replaced)?.[1];
    expect(current).toBeTruthy();
    expect(current).not.toBe(prior);
    const reconnected = watchFile(file, fs.statSync(file), () => fs.statSync(file)).body!.getReader();
    try {
      expect(new TextDecoder().decode((await reconnected.read()).value)).toContain(`id: ${current}\n`);
    } finally {
      await reconnected.cancel();
    }
    fs.appendFileSync(file, "!");
    expect(await event()).toContain('"size":3');
  } finally {
    await reader.cancel();
    fs.rmSync(dir, { recursive: true });
  }
});
