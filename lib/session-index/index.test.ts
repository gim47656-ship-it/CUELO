import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync, writeSync } from "node:fs";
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

  test("the parent link is kept as stored, and an index from the previous version is rebuilt once", async () => {
    const at = { type: "custom", timestamp: "2026-12-01T00:00:00.000Z" };
    writeFileSync(file, [{ ...at, id: "root", parentId: null }, { ...at, id: "child", parentId: "root" }, { ...at, id: "legacy" }].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const expected = [{ ...at, id: "root", parentId: null }, { ...at, id: "child", parentId: "root" }, { ...at, id: "legacy" }];
    await all(index());
    const raw = new Database(db);
    raw.run("UPDATE entries SET entry = json_remove(entry, '$.parentId')");
    raw.run("PRAGMA user_version = 6");
    assert.deepEqual(await all(index()), expected);
    // A second rebuild would overwrite this marked row.
    raw.run(`UPDATE entries SET entry = '{"id":"stored"}' WHERE seq = 0`);
    raw.close();
    assert.deepEqual(ids(await all(index())), ["stored", "child", "legacy"]);
  });
});

describe("session index streamed read", () => {
  test("an iteration left early releases its read, so the next sync still writes the index", async () => {
    writeFileSync(file, line("a") + line("b"));
    const i = index();
    // What a `for await` loop does on `break`: one entry, then return().
    const reader = i.entries(file);
    await reader.next();
    await reader.return(undefined);
    appendFileSync(file, line("c"));
    assert.deepEqual(ids(await all(i)), ["a", "b", "c"]);
    const raw = new Database(db, { readonly: true });
    assert.equal(raw.query<{ lines: number }, []>("SELECT lines FROM files").get()?.lines, 3);
    raw.close();
  });

  test("a suspended iteration keeps its snapshot while another connection indexes a rewrite", async () => {
    writeFileSync(file, line("a") + line("b") + line("c"));
    const reader = index().entries<Record<string, unknown>>(file);
    assert.equal((await reader.next()).value?.id, "a");
    writeFileSync(file, line("x") + line("y"));
    assert.deepEqual(ids(await all(index())), ["x", "y"]);
    const rest: unknown[] = [];
    for await (const entry of reader) rest.push(entry.id);
    assert.deepEqual(rest, ["b", "c"]);
  });

  test("a second iteration of the same index during a suspended one reads its file and keeps the index", async () => {
    const other = join(dir, "o.jsonl");
    writeFileSync(file, line("a") + line("b"));
    writeFileSync(other, line("o"));
    const i = index();
    const outer = i.entries<Record<string, unknown>>(file);
    assert.equal((await outer.next()).value?.id, "a");
    assert.deepEqual(ids(await all(i, other)), ["o"]);
    assert.equal((await outer.next()).value?.id, "b");
    assert.equal((await outer.next()).done, true);
    appendFileSync(other, line("p"));
    assert.deepEqual(ids(await all(i, other)), ["o", "p"]);
    const raw = new Database(db, { readonly: true });
    assert.equal(raw.query<{ lines: number }, [string]>("SELECT lines FROM files WHERE path = ?").get(other)?.lines, 2);
    raw.close();
  });

  /** Iterates a 5000-line file on a fresh connection, damages the database after the first entry, then drains. */
  const damageWhileSuspended = async (changeFile?: () => void) => {
    const many = Array.from({ length: 5000 }, (_, n) => String(n));
    writeFileSync(file, many.map((id) => line(id)).join(""));
    await all(index());
    // Every row in the main file and none in the WAL: the reader below takes each page it has not read yet from there.
    const raw = new Database(db);
    raw.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
    raw.close();
    // A fresh connection: its page cache holds only what this iteration has read so far.
    const reader = index().entries<Record<string, unknown>>(file);
    assert.equal((await reader.next()).value?.id, "0");
    changeFile?.();
    const size = statSync(db).size;
    const fd = openSync(db, "r+");
    writeSync(fd, Buffer.alloc(size, 0x41), 0, size, 0);
    closeSync(fd);
    const rest: unknown[] = [];
    const drained = (async () => {
      for await (const entry of reader) rest.push(entry.id);
    })();
    return { many, rest, drained };
  };

  test("a database damaged while an iteration is suspended continues from the file after the entries given", async () => {
    const { many, rest, drained } = await damageWhileSuspended();
    await drained;
    assert.deepEqual(rest, many.slice(1));
  });

  test("a database damaged while an iteration is suspended fails instead of splicing a changed file", async () => {
    const { many, rest, drained } = await damageWhileSuspended(() => writeFileSync(file, line("new") + readFileSync(file, "utf8")));
    await assert.rejects(drained, { code: "SQLITE_CORRUPT" });
    // Only the snapshot's own entries, up to the damaged page; none from the changed file.
    assert.ok(rest.length < many.length - 1);
    assert.deepEqual(rest, many.slice(1, 1 + rest.length));
  });

  test("a read that SQLite refuses inside its transaction releases it before reading the file", async () => {
    writeFileSync(file, line("a") + line("b"));
    openSessionIndex(db).close();
    let raw = new Database(db);
    raw.exec("PRAGMA journal_mode = DELETE");
    raw.close();
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a", "b"]);
    raw = new Database(db);
    try {
      // The row is read, then the entries query fails inside the read transaction.
      raw.run("DROP TABLE entries");
      assert.deepEqual(ids(await all(i)), ["a", "b"]);
      // In rollback-journal mode a read transaction left open would hold the shared lock this write needs.
      raw.run("PRAGMA busy_timeout = 0");
      raw.run("UPDATE files SET size = -1");
    } finally {
      raw.close();
    }
  });
});

describe("session index under another process's write lock", () => {
  const lockHolder = (version: number) => {
    const raw = new Database(db, { create: true });
    raw.run("PRAGMA journal_mode = WAL");
    raw.run(`PRAGMA user_version = ${version}`);
    raw.run("BEGIN IMMEDIATE");
    return raw;
  };

  test("opening while the schema needs a write that is locked falls back to reading the files", { timeout: 30_000 }, async () => {
    writeFileSync(file, line("a") + line("b"));
    const raw = lockHolder(0);
    try {
      const i = index();
      assert.deepEqual(ids(await all(i)), ["a", "b"]);
      i.prune();
    } finally {
      raw.run("ROLLBACK");
      raw.close();
    }
  });

  test("a sync or prune that cannot write reads the file directly and keeps going", { timeout: 30_000 }, async () => {
    writeFileSync(file, line("a"));
    const gone = join(dir, "gone.jsonl");
    writeFileSync(gone, line("g"));
    const i = index();
    await all(i, gone);
    rmSync(gone);
    const raw = new Database(db);
    raw.run("BEGIN IMMEDIATE");
    try {
      assert.deepEqual(ids(await all(i)), ["a"]);
      appendFileSync(file, line("b"));
      assert.deepEqual(ids(await all(i)), ["a", "b"]);
      i.prune();
    } finally {
      raw.run("ROLLBACK");
      raw.close();
    }
    i.prune();
    assert.deepEqual(ids(await all(i)), ["a", "b"]);
  });
});

describe("session index projection", () => {
  test("fresh and cached projections distinguish background launches without storing job metadata", async () => {
    const details = [
      { async: { state: "running", jobId: "long" } },
      { exitCode: 0, backgroundJobs: [{ label: "private command", observeOnly: true }] },
      { exitCode: 0, backgroundJobs: [] },
    ];
    writeFileSync(file, details.map((row, i) => JSON.stringify({
      type: "message", id: String(i), message: { role: "toolResult", toolName: "bash", details: row },
    })).join("\n") + "\n");
    const expected = [{ pendingJob: true }, { exitCode: 0, pendingJob: true }, { exitCode: 0 }];
    for (const source of [index(), index()]) {
      assert.deepEqual((await all(source)).map(row => (row.message as Record<string, unknown>).details), expected);
    }
  });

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
    // Every tool result carries its text length, whatever the tool; the text itself is not kept.
    assert.equal(m.contentChars, 3);
    assert.equal(m.content, undefined);
    assert.deepEqual(s, { type: "message", id: "s", timestamp: "2026-12-01T00:00:00.000Z", message: { role: "assistant", usage: { input: 1 }, model: "m", provider: "p", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/x" } }] } });
  });
});

describe("session index open errors", () => {
  test("a database file that is not SQLite is an error, not a silent direct read", () => {
    writeFileSync(db, "not a SQLite database".repeat(100));
    assert.throws(() => openSessionIndex(db));
  });
});

describe("session index damaged after it was opened", () => {
  test("entries are still served by reading the files, for this file and later ones", async () => {
    writeFileSync(file, line("a"));
    const other = join(dir, "o.jsonl");
    writeFileSync(other, line("o"));
    const i = index();
    assert.deepEqual(ids(await all(i)), ["a"]);
    // Overwrite the database and its WAL files in place while the connection stays open.
    for (const name of readdirSync(dir).filter((n) => n.startsWith("index.sqlite"))) {
      const size = Math.max(statSync(join(dir, name)).size, 4096);
      const fd = openSync(join(dir, name), "r+");
      writeSync(fd, Buffer.alloc(size, 0x41), 0, size, 0);
      closeSync(fd);
    }
    appendFileSync(file, line("b"));
    assert.deepEqual(ids(await all(i)), ["a", "b"]);
    assert.deepEqual(ids(await all(i, other)), ["o"]);
  });
});

describe("session index open of a current schema", () => {
  test("does not write: a database left in rollback-journal mode keeps that mode", () => {
    openSessionIndex(db).close();
    const raw = new Database(db);
    assert.equal(raw.query<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE").get()?.journal_mode, "delete");
    raw.close();
    openSessionIndex(db).close();
    const after = new Database(db);
    try {
      assert.equal(after.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode, "delete");
    } finally {
      after.close();
    }
  });
});

describe("session index left in rollback-journal mode", () => {
  test("reads and prunes without an error while another process holds the database", { timeout: 60_000 }, async () => {
    writeFileSync(file, line("a"));
    openSessionIndex(db).close();
    let raw = new Database(db);
    raw.exec("PRAGMA journal_mode = DELETE");
    raw.close();
    const i = index();
    raw = new Database(db);
    raw.exec("BEGIN EXCLUSIVE");
    try {
      i.prune();
      assert.deepEqual(ids(await all(i)), ["a"]);
    } finally {
      raw.exec("ROLLBACK");
      raw.close();
    }
  });
});
