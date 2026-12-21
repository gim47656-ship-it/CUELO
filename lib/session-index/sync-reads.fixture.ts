/**
 * Read-counting scenarios for `sync-reads.test.ts`, run one per child process (`bun run sync-reads.fixture.ts <name>`)
 * so the `node:fs` mock below never reaches another suite. Exits non-zero on a failed assertion; the measured scenario
 * prints one JSON line with the byte counts.
 */
import assert from "node:assert/strict";
import { mock } from "bun:test";
import * as realFs from "node:fs";
import { appendFileSync, closeSync, mkdtempSync, openSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const realReadSync = realFs.readSync;
const CHUNK = 4 << 20;
// Bytes read from session files, and a hook run once before the first read at or past `hookAt`. `failNext` makes the
// read right after the hook fail with EIO once; reads at or past `failAt` always fail, and one crossing it is short.
let readBytes = 0;
let hookAt = Infinity;
let hook: (() => void) | null = null;
let failNext = false;
let failAt: number | null = null;
mock.module("node:fs", () => ({
  ...realFs,
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
    if (hook && position >= hookAt) {
      const run = hook;
      hook = null;
      run();
    }
    if (failNext) {
      failNext = false;
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    }
    if (failAt !== null && position + length > failAt) {
      if (position >= failAt) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      length = failAt - position;
    }
    const n = realReadSync(fd, buffer, offset, length, position);
    readBytes += n;
    return n;
  },
}));
const { openSessionIndex } = await import("./index");

const dir = mkdtempSync(join(tmpdir(), "session-index-reads-"));
const file = join(dir, "s.jsonl");
const db = join(dir, "index.sqlite");

const line = (id: string) => JSON.stringify({ type: "custom", id, timestamp: "2026-12-01T00:00:00.000Z", pad: "x".repeat(10_000) }) + "\n";
// About 17 MiB: five 4 MiB chunks, so a sync commits several chunk transactions.
const LINES = 1700;
const writeLines = () => writeFileSync(file, Array.from({ length: LINES }, (_, n) => line(String(n))).join(""));
const ids = async (index: ReturnType<typeof openSessionIndex>) => {
  const out: string[] = [];
  for await (const entry of index.entries<{ id: string }>(file)) out.push(entry.id);
  return out;
};
const expected = (first = "0", extra: string[] = []) => [first, ...Array.from({ length: LINES - 1 }, (_, n) => String(n + 1)), ...extra];
/** Reading `size` bytes in chunks: each chunk after the first starts again at the line the previous one cut. */
const once = (size: number) => size + Math.ceil(size / CHUNK) * line("0").length;
/** Overwrites the id of the first line with a same-length one: the title line rewrite of a session file. */
const patchFirstLine = (id: string) => {
  const fd = openSync(file, "r+");
  writeSync(fd, id, line("0").indexOf('"0"') + 1);
  closeSync(fd);
};
/** Runs `change` the first time the sync reads at or past the third chunk, and checks that it ran. */
const during = async (index: ReturnType<typeof openSessionIndex>, change: () => void) => {
  hookAt = 2 * CHUNK;
  hook = change;
  const seen = await ids(index);
  assert.equal(hook, null, "the change did not run during the sync");
  return seen;
};

/** Rewrites the only row as another connection that indexed `text` from the file now at the path would. */
const storeAsOtherConnection = (text: string, ids: string[]) => {
  const st = statSync(file);
  const raw = new Database(db);
  raw.transaction(() => {
    const id = raw.query<{ id: number }, []>("SELECT id FROM files").get()!.id;
    raw.run("DELETE FROM entries");
    raw.run("UPDATE files SET ino = ?, size = ?, mtime_ms = ?, offset = ?, lines = ?, checksum = ?", [st.ino, st.size, st.mtimeMs, Buffer.byteLength(text), ids.length, Bun.hash(Buffer.from(text), 0).toString(16)]);
    ids.forEach((entryId, seq) => raw.run("INSERT INTO entries (file_id, seq, entry) VALUES (?, ?, ?)", [id, seq, JSON.stringify({ type: "custom", id: entryId, timestamp: "2026-12-01T00:00:00.000Z" })]));
  })();
  raw.close();
  return st.ino;
};

const scenarios: Record<string, (index: ReturnType<typeof openSessionIndex>) => Promise<void>> = {
  async linear(index) {
    writeLines();
    const size = statSync(file).size;
    assert.deepEqual(await ids(index), expected());
    const first = readBytes;
    readBytes = 0;
    appendFileSync(file, line("new"));
    assert.deepEqual(await ids(index), expected("0", ["new"]));
    const append = readBytes;
    readBytes = 0;
    assert.deepEqual(await ids(index), expected("0", ["new"]));
    const unchanged = readBytes;
    readBytes = 0;
    patchFirstLine("t");
    assert.deepEqual(await ids(index), expected("t", ["new"]));
    const rewrite = readBytes;
    console.log(JSON.stringify({ size, first, append, unchanged, rewrite }));
    assert.ok(first > 0 && first <= once(size), `first sync read ${first}`);
    assert.ok(append > 0 && append <= once(statSync(file).size), `append sync read ${append}`);
    assert.equal(unchanged, 0);
    // One pass finds the changed prefix, one indexes the file again.
    assert.ok(rewrite > 0 && rewrite <= 2 * once(statSync(file).size), `rewrite sync read ${rewrite}`);
  },

  async "edit-during-sync"(index) {
    writeLines();
    // The sync that saw the edit may give either first line, but every other line once.
    assert.deepEqual((await during(index, () => patchFirstLine("e"))).slice(1), expected().slice(1));
    assert.deepEqual(await ids(index), expected("e"));
  },

  async "append-during-sync"(index) {
    writeLines();
    assert.deepEqual((await during(index, () => appendFileSync(file, line("late")))).slice(0, LINES), expected());
    assert.deepEqual(await ids(index), expected("0", ["late"]));
  },

  async "truncate-or-replace-during-sync"(index) {
    writeLines();
    await during(index, () => truncateSync(file, line("0").length));
    assert.deepEqual(await ids(index), ["0"]);

    writeLines();
    await ids(index);
    appendFileSync(file, line("x"));
    // The sync follows the path to the new file, so this sync or the next one gives the replacement.
    await during(index, () => {
      const next = join(dir, "next.jsonl");
      writeFileSync(next, line("r1") + line("r2"));
      renameSync(next, file);
    });
    assert.deepEqual(await ids(index), ["r1", "r2"]);
  },

  async "row-moved-back"(index) {
    writeLines();
    // Another process found the file rewritten and reset the row while this sync was reading outside its lock.
    const seen = await during(index, () => {
      const raw = new Database(db);
      raw.run("DELETE FROM entries");
      raw.run("UPDATE files SET offset = 0, lines = 0, checksum = '', size = -1");
      raw.close();
    });
    assert.deepEqual(seen, expected());
    const raw = new Database(db, { readonly: true });
    try {
      assert.equal(raw.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM entries").get()?.n, LINES);
    } finally {
      raw.close();
    }
  },

  async "replaced-and-indexed-by-another-connection"(index) {
    writeLines();
    let replacement = -1;
    const seen = await during(index, () => {
      const next = join(dir, "next.jsonl");
      writeFileSync(next, line("r1") + line("r2"));
      renameSync(next, file);
      replacement = storeAsOtherConnection(line("r1") + line("r2"), ["r1", "r2"]);
    });
    // The other connection's rows for the new file are kept, not overwritten with the old file's lines.
    assert.deepEqual(seen, ["r1", "r2"]);
    const raw = new Database(db, { readonly: true });
    try {
      assert.equal(raw.query<{ ino: number }, []>("SELECT ino FROM files").get()?.ino, replacement);
    } finally {
      raw.close();
    }
  },

  async "read-error-with-conflict"(index) {
    writeLines();
    const resetRow = () => {
      const raw = new Database(db);
      raw.run("DELETE FROM entries");
      raw.run("UPDATE files SET offset = 0, lines = 0, checksum = '', size = -1");
      raw.close();
    };
    const drain = async () => {
      const seen: string[] = [];
      await assert.rejects(async () => {
        for await (const entry of index.entries<{ id: string }>(file)) seen.push(entry.id);
      }, { code: "EIO" });
      assert.equal(hook, null);
      return seen;
    };

    // A passing error in a chunk made moot by another connection's reset: the retry reads every line, and the error
    // is still reported after them.
    hookAt = 2 * CHUNK;
    hook = () => {
      resetRow();
      failNext = true;
    };
    assert.deepEqual(await drain(), expected());

    // A lasting error: the retry from the reset row stores and gives every complete line before it, then throws.
    writeLines();
    await ids(index);
    appendFileSync(file, line("tail"));
    const at = 2 * CHUNK + 100_000;
    hookAt = 2 * CHUNK;
    hook = () => {
      resetRow();
      failAt = at;
    };
    let readable = 0;
    for (let end = 0; end + line(String(readable)).length <= at; readable++) end += line(String(readable)).length;
    assert.deepEqual(await drain(), expected().slice(0, readable));
    failAt = null;
    assert.deepEqual(await ids(index), expected("0", ["tail"]));
  },
};

const scenario = scenarios[process.argv[2] ?? ""];
if (!scenario) throw new Error(`unknown scenario ${process.argv[2]}; one of ${Object.keys(scenarios).join(", ")}`);
const index = openSessionIndex(db);
try {
  await scenario(index);
} finally {
  index.close();
  rmSync(dir, { recursive: true, force: true });
}
