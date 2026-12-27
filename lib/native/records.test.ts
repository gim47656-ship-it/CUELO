import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openSessionIndex } from "../session-index";
import { searchTranscripts } from "../transcript-search";

function file(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "session-records-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "log.jsonl");
}

test("large tool results preserve UTF-16 counts and the exact raw read fingerprint, with and without Wasm", async (t) => {
  const path = file(t);
  const text = '한글😀 \n"\\'.repeat(340) + "\ud800";
  const raw = `[ {"type":"text", "text":"earlier","text":${JSON.stringify(text)}}, {"text":"\\u0041"} ]`;
  const read = (id: string, suffix = "", content = raw) =>
    `{"id":"${id}","message":{"role":"toolResult","toolName":"read","content":0,"content": ${content} ${suffix}}}`;
  const bad = read("damaged", "", raw.replace("\\u0041", "\\u00g1"));
  const damagedUtf8 = Buffer.from(read("lossy"));
  damagedUtf8[damagedUtf8.indexOf("한글")] = 0xff;
  writeFileSync(path, Buffer.concat([
    Buffer.from(`${read("ok")}\u2028${bad}\u2029${read("failed", ',"isError":true')}\r`),
    damagedUtf8,
    Buffer.from(`\r\n${read("role", ',"r\\u006fle":"user"')}\n${read("late", ',"content":"x"')}\n{"id":"torn"}`),
  ]));
  const index = openSessionIndex();
  try {
    const entries = await Array.fromAsync(index.entries<{ id: string; message: Record<string, unknown> }>(path));
    assert.deepEqual(entries.map(({ id }) => id), ["ok", "failed", "lossy", "role", "late", "torn"]);
    assert.deepEqual(entries[0].message, {
      role: "toolResult", toolName: "read", contentChars: text.length + 1,
      contentBytes: Buffer.byteLength(raw), contentHash: Bun.hash(raw).toString(16),
    });
    assert.deepEqual(entries[1].message.content, [{ text }, { text: "A" }]);
    assert.equal(entries[2].message.contentChars, text.length + 3);
    assert.equal(entries[3].message.role, "user");
    assert.deepEqual(entries[3].message.content, [{ text }, { text: "A" }]);
    assert.equal(entries[4].message.contentChars, 1);
    assert.equal(entries[4].message.contentHash, Bun.hash('"x"').toString(16));
    const fallback = execFileSync(process.execPath, ["-e", `
      const { openSessionIndex } = await import(${JSON.stringify(new URL("../session-index/index.ts", import.meta.url).href)});
      globalThis.WebAssembly = undefined;
      const index = openSessionIndex();
      try { console.log(JSON.stringify(await Array.fromAsync(index.entries(${JSON.stringify(path)})))); }
      finally { index.close(); }
    `], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(fallback), entries);
    appendFileSync(path, "x\n{}");
    assert.deepEqual((await Array.fromAsync(index.entries(path))).at(-1), {});
    assert.equal((await Array.fromAsync(index.entries(path))).length, entries.length);
  } finally {
    index.close();
  }
});

test("a cyclic branch hides only its prefix, preserving duplicate IDs, empty IDs and unknown links", async (t) => {
  const path = file(t);
  const sessions = [{ id: "s", path, modified: "2026-12-01" }];
  const say = (id: string, parentId: string | null, content: string) =>
    ({ id, parentId, type: "message", message: { role: "user", content } });
  const lines = [
    say("old", "tail", "alpha old"), say("keep", "old", "alpha first"),
    say("keep", "old", "alpha second"),
    { type: "compaction", id: "cut", parentId: "keep", firstKeptEntryId: "missing" },
    { type: "future", id: "link", parentId: "cut" },
    say("tail", "link", "alpha\t\u2028tail"),
    { ...say("", null, "alpha side"), activeLeafId: "tail" },
  ];
  writeFileSync(path, lines.map((entry) => JSON.stringify(entry)).join("\n"));
  const first = await searchTranscripts(sessions, "alpha");
  assert.equal(first.compactedHits, 3);
  assert.deepEqual(first.hits.map((hit) => hit.snippet), ["alpha tail"]);
  assert.deepEqual(await searchTranscripts(sessions, "alpha"), first);
  assert.deepEqual((await searchTranscripts(sessions, "side")).hits.map((hit) => hit.entryId), [""]);
  appendFileSync(path, '\n{"type":"future","id":"empty","activeLeafId":null}');
  const detached = await searchTranscripts(sessions, "alpha");
  assert.equal(detached.compactedHits, 0);
  assert.deepEqual(detached.hits.map((hit) => hit.snippet), ["alpha old", "alpha first", "alpha second"]);
});

test("a later batch replaces side hits without spending its quota on hidden matches", async (t) => {
  const path = file(t);
  const sessions = [{ id: "s", path, modified: "2026-12-01" }];
  const lines = Array.from({ length: 600 }, (_, i) => JSON.stringify({
    type: "message", id: `m${i}`, parentId: i === 300 ? null : `m${i - 1}`,
    message: { role: "user", content: `needle ${i}` },
  }));
  lines.push(JSON.stringify({ type: "compaction", id: "cut", parentId: "m599", firstKeptEntryId: "m550" }));
  writeFileSync(path, lines.join("\n"));
  const result = await searchTranscripts(sessions, "needle");
  assert.equal(result.compactedHits, 250);
  assert.deepEqual(result.hits.map((hit) => hit.entryId), ["m550", "m551", "m552"]);
  assert.deepEqual(await searchTranscripts(sessions, "needle"), result);
});
