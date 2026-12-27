import assert from "node:assert/strict";
import test from "node:test";
import { buildChatSearchIndex, countOccurrences, listChatSearchHits } from "../chat-search";
import { admitRows, beginFile, excerpts, newestFirst, publishHits, readSize, recallFile, snapshotStop } from "./query";
import { load } from "./query.wasm";

// These exercise the shipped module, not just the portable host path.
test("chat rewindows a dense live index, respects edits and never spans adjacent items", () => {
  assert.ok(load());
  const index = buildChatSearchIndex([], []);
  index.push(...Array<string>(4100).fill("aaa"), "a", "a");
  const dom = new Map([[4094, 2], [4096, 1]]);
  const hits = listChatSearchHits(index, "aa", dom, 4094, 4097);
  assert.equal(hits.length, 4100);
  assert.deepEqual(hits.slice(4094, 4098), [
    { item: 4094, k: 0 }, { item: 4094, k: 1 }, { item: 4096, k: 0 }, { item: 4097, k: 0 },
  ]);
  index[4095] = "xxy";
  index[4100] = "aaa";
  assert.equal(listChatSearchHits(index, "aa", dom, 0, 0).at(-1)?.item, 4100);
  assert.equal(listChatSearchHits(index, "aaa", new Map(), 0, 0).length, 4100);
  assert.equal(listChatSearchHits(index, "", dom, 4094, 4097).length, 0);
  assert.equal(countOccurrences("a".repeat(40000), "a".repeat(4000)), 10);
  assert.equal(countOccurrences("가나".repeat(2000), "가나"), 2000);
  assert.equal(countOccurrences("a".repeat(37), "a"), 37);
  assert.equal(countOccurrences("a".repeat(37), "aa"), 18);
  assert.equal(countOccurrences("\ud800한글\ud800", "\ud800"), 2);
});

test("a mixed page intersects terms, anchors on the first longest and clears speech after lookup", () => {
  const w = load<{ TEXT: WebAssembly.Global }>();
  assert.ok(w);
  const strings = ["불일치", "  other\n FIRST", "FIRST not", "나 first other", "first\u00a0other"];
  const hits = excerpts(strings, ["first", "other"], 5);
  assert.deepEqual(hits.map(({ row, at }) => [row, at]), [[1, 6], [3, 2], [4, 0]]);
  const length = 10 + strings.join("").length;
  assert.equal(new Uint16Array(w.memory.buffer, w.TEXT.value, length).some(Boolean), false);
  const large = "가".repeat(1 << 20) + "END";
  assert.deepEqual(excerpts([large, "End"], ["end"], 3).map(hit => hit.at), [1 << 20, 0]);
});

test("recall caps the newest eligible messages across page seams in either scan direction", () => {
  const flags = new Uint8Array(9000).fill(3);
  flags.set([0, 1, 0, 2, 0], 2);
  flags[4903] = flags[4904] = flags[8999] = 0;
  const result = admitRows(flags, 5, 4, false);
  assert.deepEqual(result, { rows: [6, 4903, 4904, 8999], context: 1, duplicates: 1, offBranch: 8992, capped: 1, overflow: 1 });
  const reversed = admitRows(flags.reverse(), 5, 4, true);
  assert.deepEqual({ ...reversed, rows: reversed.rows.map(i => 8999 - i) }, result);
});

test("newest traversal preserves input ties for Ctrl+K and locale ID ties for recall", () => {
  const files = ["b", "a", "z", "z", "d"].map((id, i) => ({ id, modified: i === 4 ? "2022" : i === 2 ? "2023" : "2021" }));
  assert.deepEqual(newestFirst(files, false).map(x => x.id), ["z", "d", "b", "a", "z"]);
  assert.deepEqual(newestFirst(files, true).map(x => x.id), ["z", "d", "a", "b", "z"]);
  files[1].modified = "invalid";
  assert.deepEqual(newestFirst(files, false), [...files].sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified)));
  assert.equal(newestFirst(files, true).at(-1)?.id, "a");
});

test("partial files have distinct Ctrl+K and recall publication rules", () => {
  assert.equal(beginFile(0, () => assert.fail("already full"), 0), "results");
  assert.equal(beginFile(1, () => true, 0), "time");
  assert.equal(beginFile(1, () => false, 0), "bytes");
  assert.deepEqual(publishHits("bytes", 5, 2), { count: 2, stop: "bytes" });
  assert.deepEqual(publishHits(null, 5, 2), { count: 2, stop: "results" });
  assert.deepEqual(publishHits(null, 2, 2), { count: 2, stop: null });
  assert.equal(readSize(0, 32, 100, 101), -1);
  assert.equal(readSize(0, 32, 100, 100), 0);
  assert.equal(readSize(5, 32, 0, 101), 5);
  assert.equal(snapshotStop(20, 10, true, false), "time");
  assert.equal(snapshotStop(20, 10, false, true), "changed");
  assert.equal(snapshotStop(20, 20, false, false), "changed");
  assert.deepEqual(recallFile("time", 8, 20, 20, false),
    { scanned: 1, stop: true, oversized: false, verify: false, withheld: 8 });
  assert.deepEqual(recallFile("bytes", 0, 21, 20, false),
    { scanned: 0, stop: true, oversized: true, verify: false, withheld: 0 });
  assert.deepEqual(recallFile("changed", 8, 20, 20, true),
    { scanned: 1, stop: false, oversized: false, verify: false, withheld: 8 });
  assert.equal(recallFile(null, 0, 20, 20, true).verify, true);
});
