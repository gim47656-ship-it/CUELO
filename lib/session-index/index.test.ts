import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, truncateSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSessionIndex, type SessionIndex } from "./index";

let dir: string;
let file: string;
let db: string;
let open: SessionIndex[];

const index = () => {
  const i = openSessionIndex(db);
  open.push(i);
  return i;
};
const all = async (i: SessionIndex, path = file) => {
  const out: Record<string, unknown>[] = [];
  for await (const entry of i.entries<Record<string, unknown>>(path)) out.push(entry);
  return out;
};
const line = (id: string, pad = 0) => JSON.stringify({ type: "custom", id, timestamp: "2026-12-01T00:00:00.000Z", pad: "x".repeat(pad) }) + "\n";
const ids = (entries: Record<string, unknown>[]) => entries.map((e) => e.id);
const FIXED_TIME = 1_700_000_000;
/** Overwrites bytes in place and restores the stat a sync compares (size and mtime stay the same). */
const patchInPlace = (at: number, text: string, keepMtime: boolean) => {
  const fd = openSync(file, "r+");
  writeSync(fd, text, at);
  closeSync(fd);
  if (keepMtime) utimesSync(file, FIXED_TIME, FIXED_TIME);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "session-index-"));
  file = join(dir, "s.jsonl");
  db = join(dir, "index.sqlite");
  open = [];
});
afterEach(() => {
  for (const i of open) i.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("session index sync", () => {
  test("an unchanged file is served from the index without reading it", async () => {
    writeFileSync(file, line("a") + line("b"));
    utimesSync(file, FIXED_TIME, FIXED_TIME);
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a", "b"]);
    // Same size and mtime: the changed byte is not read.
    patchInPlace(line("a").indexOf('"a"') + 1, "z", true);
    assert.deepEqual(ids(await all(i)), ["a", "b"]);
  });

  test("an appended file parses only the bytes after the stored offset", async () => {
    writeFileSync(file, line("a") + line("b"));
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a", "b"]);
    // Mark a stored row: a re-parse of the old bytes would overwrite it.
    const raw = new Database(db);
    raw.run(`UPDATE entries SET entry = '{"id":"stored"}' WHERE seq = 0`);
    raw.close();
    appendFileSync(file, line("c"));
    assert.deepEqual(ids(await all(i)), ["stored", "b", "c"]);
  });

  test("a same-inode rewrite that changes only middle bytes is indexed again", async () => {
    const head = line("a", 5000);
    const middle = line("m");
    writeFileSync(file, head + middle + line("c", 5000));
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a", "m", "c"]);
    patchInPlace(head.length + middle.indexOf('"m"') + 1, "q", false);
    appendFileSync(file, line("d"));
    assert.deepEqual(ids(await all(i)), ["a", "q", "c", "d"]);
  });

  test("a truncated or rewritten file is indexed again from the start", async () => {
    writeFileSync(file, line("a") + line("b") + line("c"));
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a", "b", "c"]);
    truncateSync(file, line("a").length);
    assert.deepEqual(ids(await all(i)), ["a"]);
    // Rewritten and grown with a different first line: the head fingerprint differs.
    writeFileSync(file, line("x") + line("y") + line("z") + line("w"));
    assert.deepEqual(ids(await all(i)), ["x", "y", "z", "w"]);
    // Replaced by a new file (another inode) of the same content length.
    rmSync(file);
    writeFileSync(file, line("p") + line("q") + line("r") + line("s"));
    assert.deepEqual(ids(await all(i)), ["p", "q", "r", "s"]);
  });

  test("malformed and non-object lines are skipped, arrays kept, as the scan read them before", async () => {
    writeFileSync(file, [line("a").trim(), "{bad", "42", "null", '"text"', "[1,2]", "", "   ", line("b").trim()].join("\n") + "\n");
    assert.deepEqual(await all(index()), [{ type: "custom", id: "a", timestamp: "2026-12-01T00:00:00.000Z" }, [1, 2], { type: "custom", id: "b", timestamp: "2026-12-01T00:00:00.000Z" }]);
  });

  test("lines split on CR, LF, CRLF and U+2028/U+2029 like readline", async () => {
    writeFileSync(file, `${line("a").trim()}\r${line("b").trim()}\r\n${line("c").trim()}\u2028${line("d").trim()}\u2029${line("e")}`);
    assert.deepEqual(ids(await all(index())), ["a", "b", "c", "d", "e"]);
  });

  test("a line ended by U+2028/U+2029 alone advances the offset", async () => {
    writeFileSync(file, `${line("a").trim()}\u2028`);
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a"]);
    const raw = new Database(db);
    raw.run(`UPDATE entries SET entry = '{"id":"stored"}' WHERE seq = 0`);
    raw.close();
    appendFileSync(file, `${line("b").trim()}\u2029`);
    assert.deepEqual(ids(await all(i)), ["stored", "b"]);
  });

  test("a U+2028 that straddles the 4 MiB read boundary still ends the line", async () => {
    const base = line("a").trim().length;
    writeFileSync(file, `${line("a", (4 << 20) - 1 - base).trim()}\u2028`);
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a"]);
    const raw = new Database(db);
    raw.run(`UPDATE entries SET entry = '{"id":"stored"}' WHERE seq = 0`);
    raw.close();
    appendFileSync(file, line("b"));
    assert.deepEqual(ids(await all(i)), ["stored", "b"]);
  });

  test("a path replaced by something unreadable yields no stale rows and throws", async () => {
    writeFileSync(file, line("a"));
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a"]);
    rmSync(file);
    mkdirSync(file);
    const seen: unknown[] = [];
    await assert.rejects(async () => {
      for await (const entry of i.entries(file)) seen.push(entry);
    });
    assert.deepEqual(seen, []);
  });

  test("a file that can no longer be opened fails even when its rows are current", { skip: process.getuid?.() === 0 }, async () => {
    writeFileSync(file, line("a"));
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a"]);
    chmodSync(file, 0);
    await assert.rejects(all(i));
  });

  test("a trailing line without a newline is read but does not advance the offset", async () => {
    const full = line("b");
    writeFileSync(file, line("a") + full.slice(0, 20));
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a"]);
    appendFileSync(file, full.slice(20, -1));
    // Complete JSON but still unterminated: counted, as the old reader counted the last line at end of file.
    assert.deepEqual(ids(await all(i)), ["a", "b"]);
    appendFileSync(file, "\n" + line("c"));
    assert.deepEqual(ids(await all(i)), ["a", "b", "c"]);
  });

  test("concurrent syncs of one file from two connections store each line once", async () => {
    // Over two 4 MiB chunks so both syncs interleave between chunk transactions.
    const lines = Array.from({ length: 900 }, (_, n) => line(String(n), 10_000)).join("");
    writeFileSync(file, lines);
    const [a, b] = await Promise.all([all(index()), all(index())]);
    assert.equal(a.length, 900);
    assert.deepEqual(ids(b), ids(a));
    assert.deepEqual(ids(await all(index())), ids(a));
  });

  test("a stat failure is thrown, prune drops rows of deleted files, a version change rebuilds", async () => {
    const i = index();
    await assert.rejects(all(i, join(dir, "missing.jsonl")));
    writeFileSync(file, line("a"));
    await all(i);
    rmSync(file);
    i.prune();
    const raw = new Database(db);
    assert.equal(raw.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM files").get()?.n, 0);
    raw.run("PRAGMA user_version = 0");
    raw.close();
    writeFileSync(file, line("b"));
    assert.deepEqual(ids(await all(index())), ["b"]);
  });
});

describe("session index projection", () => {
  test("keeps the fields the scan reads and measures a read result from its stored JSON text", async () => {
    // Non-compact spacing, a \u escape and a duplicate key: JSON.stringify of the parsed value would differ from the text.
    const read = '{"type":"message","id":"r","timestamp":"2026-12-01T00:00:00.000Z","message":{ "role":"toolResult","toolName":"read","toolCallId":"c1","content":"old", "content" : [ {"type":"text","text":"\\u0041 b"} ] ,"isError":false}}';
    const assistant = JSON.stringify({ type: "message", id: "s", timestamp: "2026-12-01T00:00:00.000Z", message: { role: "assistant", provider: "p", model: "m", usage: { input: 1 }, content: [{ type: "text", text: "hi" }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "/x" } }] } });
    writeFileSync(file, `${read}\n${assistant}\n`);
    const [r, s] = await all(index());
    const raw = '[ {"type":"text","text":"\\u0041 b"} ]';
    const m = r.message as Record<string, unknown>;
    assert.equal(m.contentBytes, Buffer.byteLength(raw));
    assert.notEqual(m.contentBytes, Buffer.byteLength(JSON.stringify(JSON.parse(raw))));
    assert.equal(typeof m.contentHash, "string");
    assert.equal(m.content, undefined);
    assert.deepEqual(s, { type: "message", id: "s", timestamp: "2026-12-01T00:00:00.000Z", message: { role: "assistant", usage: { input: 1 }, model: "m", provider: "p", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/x" } }] } });
  });
});
