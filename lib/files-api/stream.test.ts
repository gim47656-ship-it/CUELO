import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { streamFile } from "./stream";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "files-stream-"));
const file = path.join(root, "big.bin");
const bytes = Buffer.alloc(32 * 1024 * 1024);
for (let i = 0; i < bytes.length; i += 4096) bytes[i] = (i / 4096) & 0xff;
fs.writeFileSync(file, bytes);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function open(range: string | null) {
  const fd = fs.openSync(file, "r");
  return { fd, response: streamFile(file, fd, fs.fstatSync(fd), "application/octet-stream", range) };
}

async function readRest(reader: ReadableStreamDefaultReader<Uint8Array>, first: Uint8Array) {
  const chunks = [first];
  for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
  return Buffer.concat(chunks);
}

for (const [range, expected] of [[null, bytes], ["bytes=1000-", bytes.subarray(1000)]] as const) {
  test(`a stalled reader does not pull the whole file into memory (range ${range})`, async () => {
    const enqueue = spyOn(ReadableStreamDefaultController.prototype, "enqueue");
    try {
      const { response } = open(range);
      const reader = response.body!.getReader();
      const first = await reader.read();
      await Bun.sleep(150);
      const buffered = enqueue.mock.calls.reduce((sum, [chunk]) => sum + (chunk as Uint8Array).byteLength, 0);
      expect(buffered).toBeLessThan(1024 * 1024);
      expect((await readRest(reader, first.value!)).equals(expected)).toBe(true);
    } finally {
      enqueue.mockRestore();
    }
  });
}

test("cancelling a paused file stream closes its descriptor", async () => {
  const { fd, response } = open(null);
  const reader = response.body!.getReader();
  await reader.read();
  await Bun.sleep(50);
  await reader.cancel();
  for (let i = 0; i < 50; i++) {
    try { fs.fstatSync(fd); } catch (error) { expect((error as NodeJS.ErrnoException).code).toBe("EBADF"); return; }
    await Bun.sleep(10);
  }
  throw new Error("descriptor still open after cancel");
});
