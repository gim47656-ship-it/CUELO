import assert from "node:assert/strict";
import { mock } from "bun:test";
import * as realFs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const realReadSync = realFs.readSync;
// Reads at or past `failAt` fail with EIO; a read that crosses it returns the bytes before it first (a short read).
let failAt: number | null = null;
mock.module("node:fs", () => ({
  ...realFs,
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
    if (failAt !== null && position + length > failAt) {
      if (position >= failAt) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      length = failAt - position;
    }
    return realReadSync(fd, buffer, offset, length, position);
  },
}));
const { openSessionIndex } = await import("./index");
const { scanSessions } = await import("../upkeep/sessions");

const dir = mkdtempSync(join(tmpdir(), "session-index-eio-"));
after(() => {
  failAt = null;
  rmSync(dir, { recursive: true, force: true });
});

const line = (id: number) => JSON.stringify({ type: "custom", id: String(id), timestamp: "2026-12-01T00:00:00.000Z", pad: "x".repeat(10_000) }) + "\n";

test("a read error after a first good chunk yields the lines read before it, then throws", async () => {
  const file = join(dir, "eio.jsonl");
  const lines = Array.from({ length: 700 }, (_, n) => line(n));
  writeFileSync(file, lines.join(""));
  failAt = 5_000_000; // past the first 4 MiB chunk, inside the second
  let readable = 0;
  for (let end = 0; readable < lines.length && end + lines[readable].length <= failAt; readable++) end += lines[readable].length;
  const index = openSessionIndex(join(dir, "index.sqlite"));
  const seen: string[] = [];
  await assert.rejects(
    async () => {
      for await (const entry of index.entries<{ id: string }>(file)) seen.push(entry.id);
    },
    { code: "EIO" },
  );
  index.close();
  failAt = null;
  assert.equal(seen.length, readable);
  assert.deepEqual(seen, lines.slice(0, readable).map((_, n) => String(n)));
});

test("the upkeep scan keeps the old warning when a session file fails mid-read", async () => {
  const sessions = join(dir, "sessions");
  realFs.mkdirSync(join(sessions, "cwd"), { recursive: true });
  writeFileSync(join(sessions, "cwd", "s.jsonl"), Array.from({ length: 700 }, (_, n) => line(n)).join(""));
  failAt = 5_000_000;
  const scan = await scanSessions(sessions, Date.now());
  failAt = null;
  assert.ok(scan.warnings.includes("세션 파일 일부를 읽지 못했습니다."), scan.warnings.join("\n"));
});
