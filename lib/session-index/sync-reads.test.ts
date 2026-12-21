import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

// Each scenario counts the bytes a sync reads through a `node:fs` mock, so it runs in its own process.
const fixture = join(import.meta.dir, "sync-reads.fixture.ts");
const run = (scenario: string) => {
  const child = Bun.spawnSync([process.execPath, "run", fixture, scenario], { stdout: "pipe", stderr: "pipe" });
  const stdout = child.stdout.toString();
  assert.equal(child.exitCode, 0, `${scenario}\n${stdout}\n${child.stderr.toString()}`);
  return stdout;
};

test("a sync reads each byte once: first sync, append, unchanged, same-size first-line rewrite", { timeout: 60_000 }, () => {
  const reads = JSON.parse(run("linear").trim().split("\n").at(-1)!) as Record<string, number>;
  console.log(`session index reads: ${JSON.stringify(reads)}`);
  assert.ok(reads.first > 0 && reads.append > 0 && reads.rewrite > 0, JSON.stringify(reads));
});

test("a same-size edit during a sync, of bytes it already read, is indexed by the next sync", { timeout: 60_000 }, () => {
  run("edit-during-sync");
});

test("an append during a sync is stored once", { timeout: 60_000 }, () => {
  run("append-during-sync");
});

test("a truncate or a replace by another file during a sync is indexed again by the next sync", { timeout: 60_000 }, () => {
  run("truncate-or-replace-during-sync");
});

test("a row moved back by another connection during a sync is followed, not overwritten", { timeout: 60_000 }, () => {
  run("row-moved-back");
});

test("a replacement another connection indexed during a sync keeps its rows", { timeout: 60_000 }, () => {
  run("replaced-and-indexed-by-another-connection");
});

test("a read error is reported when another connection's commit makes the chunk moot", { timeout: 60_000 }, () => {
  run("read-error-with-conflict");
});
