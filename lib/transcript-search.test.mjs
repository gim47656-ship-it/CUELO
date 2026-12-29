import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { searchTranscripts, buildSnippet } = await import("./transcript-search.ts");
const { SUPER_MODE_HEADER } = await import("./harness-contracts/super-mode.ts");
const { createSessionRecallTool, SESSION_RECALL_LIMITS } = await import("./session-recall.ts");

function message(id, role, content, timestamp = "2026-09-30T00:00:00.000Z") {
  return JSON.stringify({ type: "message", id, parentId: null, timestamp, message: { role, content } });
}

// Core files link every record to the one before it unless it starts another branch.
function chain(lines) {
  let previous = null;
  return lines.map((line, at) => {
    const entry = JSON.parse(line);
    entry.id ??= `e${at}`;
    entry.parentId = entry.parentId || previous;
    previous = entry.id;
    return JSON.stringify(entry);
  });
}

function writeSession(dir, name, records) {
  const lines = chain(records);
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, `${[JSON.stringify({ type: "session", id: name }), ...lines].join("\n")}\n`);
  return path;
}

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "transcript-search-"));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const LIMITS = { maxMs: 60_000, maxBytes: 1024 * 1024 * 1024, maxHits: 50, maxHitsPerSession: 3 };

test("searches user and assistant text newest-first, not thinking or tool output", () => withDir(async (dir) => {
  const older = writeSession(dir, "older", [message("u1", "user", "Where is the Deploy script?")]);
  const newer = writeSession(dir, "newer", [
    message("a1", "assistant", [
      { type: "thinking", thinking: "deploy in thinking only" },
      { type: "toolCall", id: "t", name: "bash", arguments: { command: "deploy" } },
    ]),
    JSON.stringify({ type: "message", id: "r1", message: { role: "toolResult", content: [{ type: "text", text: "deploy output" }] } }),
    message("a2", "assistant", [{ type: "text", text: "Run the deploy step after the build." }]),
  ]);
  const result = await searchTranscripts([
    { id: "older", path: older, modified: "2026-09-01T00:00:00.000Z" },
    { id: "newer", path: newer, modified: "2026-09-02T00:00:00.000Z" },
  ], "DEPLOY", LIMITS);

  assert.deepEqual(result.hits.map((hit) => [hit.sessionId, hit.entryId, hit.role]), [
    ["newer", "a2", "assistant"],
    ["older", "u1", "user"],
  ]);
  assert.equal(result.truncated, null);
  assert.equal(result.scannedSessions, 2);
  const hit = result.hits[0];
  assert.equal(hit.snippet.slice(hit.matchStart, hit.matchStart + 6).toLowerCase(), "deploy");
}));

test("drops hits in history the latest compaction replaced and counts them", () => withDir(async (dir) => {
  const path = writeSession(dir, "compacted", [
    message("old", "user", "alpha before compaction"),
    message("kept", "user", "alpha kept after compaction point"),
    JSON.stringify({ type: "compaction", id: "c1", firstKeptEntryId: "kept", summary: "alpha summary" }),
    message("new", "assistant", [{ type: "text", text: "alpha after" }]),
  ]);
  const result = await searchTranscripts([{ id: "s", path, modified: "2026-09-02T00:00:00.000Z" }], "alpha", LIMITS);

  assert.deepEqual(result.hits.map((hit) => hit.entryId), ["kept", "new"]);
  assert.equal(result.compactedHits, 1);
}));

test("large tool results can anchor compaction and a role after long content is still searchable", () => withDir(async (dir) => {
  const content = "한글 ".repeat(2000) + "needle";
  const path = writeSession(dir, "large", [
    message("old", "user", "needle"),
    JSON.stringify({ type: "message", label: "한".repeat(130), id: "tool", message: { role: "toolResult", content } }),
    JSON.stringify({ type: "message", id: "kept", message: { content, role: "user" } }),
    JSON.stringify({ type: "compaction", firstKeptEntryId: "tool" }),
  ]);
  const result = await searchTranscripts([{ id: "s", path, modified: "2026-12-12" }], "needle", { ...LIMITS, maxHitsPerSession: 1 });
  assert.deepEqual(result.hits.map((hit) => hit.entryId), ["kept"]);
  assert.equal(result.compactedHits, 1);
}));

test("only a complete tool record can move the branch, and later keys still win", () => withDir(async (dir) => {
  const prefix = `\uFEFF${message("left", "user", "needle left")}\r\n${message("right", "user", "needle right")}\n`;
  // The unicode escape straddles a scanner page. The quote and backslash
  // after it are data, not a string boundary or an extra member.
  const text = "x".repeat(65533) + String.raw`\uD83D\uDE00\"\\\n` + "한글 needle";
  const tool = `{"type":"message","id":"tool","parentId":"left","message":{"role":"toolResult","content":[{"type":"text","text":"${text}"}]}}`;
  const cases = [
    [tool, ["left"]],
    [tool.replace('"content":', ' "content" : ') + "\r\n", ["left"]],
    [tool.slice(0, -1) + ',"activeLeafId":"right"}', ["right"]],
    [tool.slice(0, -2) + ',"r\\u006fle":"assistant"}}', ["left", "tool"]],
    [tool.slice(0, -1) + ',"message":{"role":"user","content":"needle duplicate"}}', ["left", "tool"]],
    [tool.replace("\\uDE00", "\\uDE0X"), ["right"]],
    [tool.replace("\\n", "\\q"), ["right"]],
    [tool.replace("한글", "\t"), ["right"]],
    [tool.slice(0, -1), ["right"]],
    [tool + " extra\n", ["right"]],
  ];
  for (const [i, [tail, expected]] of cases.entries()) {
    const path = join(dir, `record-${i}.jsonl`);
    writeFileSync(path, prefix + tail);
    const sessions = [{ id: "s", path, modified: "2026-12-12" }];
    const result = await searchTranscripts(sessions, "needle", LIMITS);
    assert.deepEqual(result.hits.map(h => h.entryId), expected, `record ${i}`);
    assert.equal(result.scannedBytes, Buffer.byteLength(prefix + tail));
    assert.equal(result.failedSessions, 0);
    assert.equal(result.truncated, null);
  }
}));

test("split tool results preserve byte limits and compaction without WebAssembly", () => withDir(async (dir) => {
  const path = writeSession(dir, "split", [
    message("old", "user", "needle old"),
    message("tool", "toolResult", [{ type: "text", text: "한글\n".repeat(165000) }]),
    message("kept", "user", "needle kept"),
    JSON.stringify({ type: "compaction", firstKeptEntryId: "tool" }),
  ]);
  const sessions = [{ id: "split", path, modified: "2026-12-12" }];
  const result = await searchTranscripts(sessions, "needle", LIMITS);
  assert.deepEqual(result.hits.map(h => h.entryId), ["kept"]);
  assert.equal(result.compactedHits, 1);
  const cut = await searchTranscripts(sessions, "needle", { ...LIMITS, maxBytes: 1048577 });
  assert.equal(cut.truncated, "bytes");
  assert.equal(cut.scannedBytes, 1048577);
  assert.deepEqual(cut.hits.map(h => h.entryId), ["old"]);

  // Isolate the host setting from other tests and from the warm projection.
  const out = execFileSync(process.execPath, ["-e", `
    const { searchTranscripts } = await import(${JSON.stringify(new URL("./transcript-search.ts", import.meta.url).href)});
    globalThis.WebAssembly = undefined;
    console.log(JSON.stringify(await searchTranscripts(${JSON.stringify(sessions)}, "needle")));
  `], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(out), result);
}));

test("compacted matches do not spend the per-session quota of retained messages", () => withDir(async (dir) => {
  const path = writeSession(dir, "quota", [
    message("o1", "user", "alpha old 1"),
    message("o2", "user", "alpha old 2"),
    message("o3", "user", "alpha old 3"),
    message("kept", "user", "alpha retained before marker"),
    message("kept2", "assistant", [{ type: "text", text: "no match here" }]),
    JSON.stringify({ type: "compaction", id: "c1", firstKeptEntryId: "kept", summary: "s" }),
    message("new", "assistant", [{ type: "text", text: "alpha after" }]),
  ]);
  const result = await searchTranscripts([{ id: "s", path, modified: "2026-09-02T00:00:00.000Z" }], "alpha", LIMITS);

  assert.deepEqual(result.hits.map((hit) => hit.entryId), ["kept", "new"]);
  assert.equal(result.compactedHits, 3);
}));

test("a match skipped while old history filled the quota is found when the marker frees it, and the cap still holds", () => withDir(async (dir) => {
  const lines = [1, 2, 3].map((n) => message(`o${n}`, "user", `alpha old ${n}`));
  lines.push(message("k1", "user", "alpha k1"), message("k2", "user", "alpha k2"), message("k3", "user", "alpha k3"), message("k4", "user", "alpha k4"));
  lines.push(
    JSON.stringify({ type: "compaction", id: "c1", firstKeptEntryId: "k1", summary: "s" }),
    message("n1", "user", "alpha n1"),
  );
  const path = writeSession(dir, "quota2", lines);
  const result = await searchTranscripts([{ id: "s", path, modified: "2026-09-02T00:00:00.000Z" }], "alpha", LIMITS);

  assert.deepEqual(result.hits.map((hit) => hit.entryId), ["k1", "k2", "k3"]);
}));

test("only the latest compaction decides visibility when an earlier one already pruned", () => withDir(async (dir) => {
  const path = writeSession(dir, "two", [
    message("a", "user", "alpha a"),
    message("b", "user", "alpha b"),
    message("c", "user", "alpha c"),
    message("d", "user", "alpha d"),
    JSON.stringify({ type: "compaction", id: "c1", firstKeptEntryId: "c", summary: "s" }),
    message("e", "user", "alpha e"),
    JSON.stringify({ type: "compaction", id: "c2", firstKeptEntryId: "d", summary: "s" }),
    message("f", "user", "alpha f"),
  ]);
  const result = await searchTranscripts([{ id: "s", path, modified: "2026-09-02T00:00:00.000Z" }], "alpha", LIMITS);

  assert.deepEqual(result.hits.map((hit) => hit.entryId), ["d", "e", "f"]);
}));

test("a retained match before the marker still ranks first when post-marker matches refill the quota", () => withDir(async (dir) => {
  const path = writeSession(dir, "refill", [
    message("o1", "user", "alpha old 1"),
    message("o2", "user", "alpha old 2"),
    message("o3", "user", "alpha old 3"),
    message("kept", "user", "alpha retained before marker"),
    JSON.stringify({ type: "compaction", id: "c1", firstKeptEntryId: "kept", summary: "s" }),
    message("n1", "user", "alpha n1"),
    message("n2", "user", "alpha n2"),
    message("n3", "user", "alpha n3"),
  ]);
  const result = await searchTranscripts([{ id: "s", path, modified: "2026-09-02T00:00:00.000Z" }], "alpha", LIMITS);

  assert.deepEqual(result.hits.map((hit) => hit.entryId), ["kept", "n1", "n2"]);
  assert.equal(result.compactedHits, 3);
}));

test("a later compaction keeping earlier history neither hides nor miscounts the hits it gives back", () => withDir(async (dir) => {
  const path = writeSession(dir, "backup", [
    message("a", "user", "alpha a"),
    message("b", "user", "alpha b"),
    JSON.stringify({ type: "compaction", id: "c1", firstKeptEntryId: "b", summary: "s" }),
    message("c", "user", "alpha c"),
    JSON.stringify({ type: "compaction", id: "c2", firstKeptEntryId: "a", summary: "s" }),
  ]);
  const result = await searchTranscripts([{ id: "s", path, modified: "2026-09-02T00:00:00.000Z" }], "alpha", LIMITS);

  assert.deepEqual(result.hits.map((hit) => hit.entryId), ["a", "b", "c"]);
  assert.equal(result.compactedHits, 0);
}));

test("reports the budget that cut the scan short", () => withDir(async (dir) => {
  const sessions = [0, 1, 2].map((n) => ({
    id: `s${n}`,
    path: writeSession(dir, `s${n}`, [message(`m${n}a`, "user", "needle one"), message(`m${n}b`, "user", "needle two")]),
    modified: `2026-09-0${n + 1}T00:00:00.000Z`,
  }));

  const byResults = await searchTranscripts(sessions, "needle", { ...LIMITS, maxHits: 3 });
  assert.equal(byResults.hits.length, 3);
  assert.equal(byResults.truncated, "results");

  const perSession = await searchTranscripts(sessions, "needle", { ...LIMITS, maxHitsPerSession: 1 });
  assert.deepEqual(perSession.hits.map((hit) => hit.sessionId), ["s2", "s1", "s0"]);

  let clock = 0;
  const byTime = await searchTranscripts(sessions, "needle", { ...LIMITS, maxMs: 10 }, () => (clock += 6));
  assert.equal(byTime.truncated, "time");
  assert.ok(byTime.scannedSessions < sessions.length);

  const byBytes = await searchTranscripts(sessions, "needle", { ...LIMITS, maxBytes: 1 });
  assert.equal(byBytes.truncated, "bytes");
  assert.equal(byBytes.scannedSessions, 1);
  assert.equal(byBytes.scannedBytes, 1);
  assert.deepEqual(byBytes.hits, []);
}));

test("seeks retained messages by raw offset despite BOM, malformed bytes, and split UTF-8", () => withDir(async (dir) => {
  const path = join(dir, "damaged.jsonl");
  const sessions = [{ id: "d", path, modified: "2026-12-12" }];
  const old = message("old", "user", "alpha old");
  const marker = JSON.stringify({ type: "compaction", id: "c", parentId: "kept", firstKeptEntryId: "kept" });
  for (const prefix of [Buffer.alloc(0), Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([0xff])]) {
    const header = Buffer.concat([prefix, Buffer.from(`{}\n${old}\n`)]);
    const beforeHangul = message("kept", "user", "한글").indexOf("한글");
    const padding = " ".repeat(1024 * 1024 - header.length - beforeHangul - 1);
    const kept = chain([old, message("kept", "user", `${padding}한글 alpha`)])[1];
    writeFileSync(path, Buffer.concat([header, Buffer.from(`${kept}\n${marker}\n`)]));
    const result = await searchTranscripts(sessions, "한글 alpha", LIMITS);
    assert.deepEqual(result.hits.map(h => h.entryId), ["kept"]);
    const capped = await searchTranscripts(sessions, "alpha", { ...LIMITS, maxHitsPerSession: 1 });
    assert.deepEqual(capped.hits.map(h => h.entryId), ["kept"]);
  }
}));

test("respects the byte limit and only accepts complete lines", () => withDir(async (dir) => {
  const path = join(dir, "limits.jsonl");
  const sessions = [{ id: "s", path, modified: "2026-12-12" }];
  const old = message("old", "user", "needle") + "\n";
  const kept = chain([old, message("kept", "user", "needle")])[1] + "\n";
  const file = old + kept + JSON.stringify({ type: "compaction", id: "c", parentId: "kept", firstKeptEntryId: "kept" });
  writeFileSync(path, file);
  for (const [maxBytes, expected] of [
    [old.length - 1, []], [old.length, ["old"]], [file.length - 1, ["old"]], [file.length, ["kept"]], [file.length + 1, ["kept"]],
  ]) {
    const result = await searchTranscripts(sessions, "needle", { ...LIMITS, maxHitsPerSession: 1, maxBytes });
    assert.equal(result.scannedBytes, Math.min(maxBytes, file.length));
    assert.deepEqual(result.hits.map(h => h.entryId), expected);
  }
  writeFileSync(path, old.trimEnd());
  const exact = await searchTranscripts(sessions, "needle", { ...LIMITS, maxBytes: old.length - 1 });
  assert.equal(exact.truncated, null);
  assert.deepEqual(exact.hits.map(h => h.entryId), ["old"]);
}));

test("follows the current branch: abandoned compactions and late side appends do not move it", () => withDir(async (dir) => {
  const at = (id, parentId, content, extra = {}) =>
    JSON.stringify({ type: "message", id, parentId, message: { role: "user", content }, ...extra });
  const path = writeSession(dir, "branched", [
    at("root", null, "start"),
    at("first", "root", "alpha first"),
    at("a1", "first", "alpha abandoned 1"),
    at("a2", "a1", "alpha abandoned 2"),
    JSON.stringify({ type: "compaction", id: "c", parentId: "a2", firstKeptEntryId: "a2" }),
    at("a3", "first", "alpha abandoned 3"),
    at("now", "first", "alpha current"),
    // Larger than the header cut, so the trailing leaf pointer must survive it.
    at("late", "a2", `alpha late ${"x".repeat(2000)}`, { activeLeafId: "now" }),
  ]);
  const sessions = [{ id: "s", path, modified: "2026-12-12" }];
  const result = await searchTranscripts(sessions, "alpha", LIMITS);
  assert.deepEqual(result.hits.map(h => h.entryId), ["first", "now"]);
  assert.equal(result.compactedHits, 0);
  // Neither a torn line nor a JSON object with an incomplete message can become the leaf.
  const intact = readFileSync(path, "utf8");
  const torn = '{"type":"message","id":"t","parentId":"a2",';
  const broken = (message) => JSON.stringify({ type: "message", id: "broken", parentId: "a2", message }) + "\n";
  for (const tail of [
    torn, `${torn}\n`, `${torn}"message":{"role":"toolResult","content":{}}\n`,
    broken(), broken(null), broken({}), broken({ role: "assistant" }), broken({ role: "toolResult", content: {} }),
  ]) {
    writeFileSync(path, intact + tail);
    assert.deepEqual((await searchTranscripts(sessions, "alpha", LIMITS)).hits.map(h => h.entryId), ["first", "now"]);
  }
  writeFileSync(path, intact);
  // A session that matches only on other branches can still be found.
  const other = await searchTranscripts(sessions, "abandoned", { ...LIMITS, maxHitsPerSession: 2 });
  assert.deepEqual(other.hits.map(h => h.entryId), ["a1", "a2"]);
}));

test("an expired budget never returns an unverified branch or poisons the next search", () => withDir(async (dir) => {
  const rows = [message("hit", "user", "needle")];
  for (let n = 0; n < 2000; n++) rows.push(JSON.stringify({ type: "custom", id: `c${n}`, data: "x".repeat(1000) }));
  const big = writeSession(dir, "big", rows);
  const small = writeSession(dir, "small", rows.slice(0, 500));
  // Expire during the scan, both within a single chunk and in a multi-chunk file.
  for (const [path, ticks] of [[big, 3], [small, 4]]) {
    let calls = 0;
    const sessions = [{ id: "s", path, modified: "2026-12-12" }];
    const result = await searchTranscripts(sessions, "needle", { ...LIMITS, maxMs: 10 }, () => (++calls > ticks ? 100 : 0));
    assert.equal(result.truncated, "time");
    assert.deepEqual(result.hits, []);
    assert.deepEqual((await searchTranscripts(sessions, "needle", LIMITS)).hits.map(h => h.entryId), ["hit"]);
    calls = 0;
    const expired = await searchTranscripts(sessions, "needle", { ...LIMITS, maxMs: 10 }, () => (++calls > 2 ? 100 : 0));
    assert.equal(expired.truncated, "time");
    assert.deepEqual(expired.hits, []);
  }
}));

test("cancelling a multi-chunk scan rejects without visiting the next file or caching a prefix", () => withDir(async (dir) => {
  const path = writeSession(dir, "large", [
    message("start", "user", "needle"),
    JSON.stringify({ type: "custom", id: "big", data: "x".repeat(2 * 1024 * 1024) }),
    message("end", "user", "needle"),
  ]);
  const first = { id: "first", path, modified: "2026-12-12" };
  let visited = false;
  const next = { id: "next", modified: "2026-12-11", get path() { visited = true; return path; } };
  const controller = new AbortController();
  let ticks = 0;
  const now = () => {
    // Start, file budget, first chunk, then the first record in that chunk.
    if (++ticks === 4) controller.abort();
    return 0;
  };
  await assert.rejects(searchTranscripts([first, next], "needle", LIMITS, now, controller.signal),
    (error) => error === controller.signal.reason);
  assert.equal(ticks, 4);
  assert.equal(visited, false);
  const retry = await searchTranscripts([first], "needle", LIMITS);
  assert.deepEqual(retry.hits.map(hit => hit.entryId), ["start", "end"]);
  assert.deepEqual(await searchTranscripts([first], "needle", LIMITS), retry);
}));

test("a later query finds text across blocks and cannot reuse a replaced or deleted transcript", () => withDir(async (dir) => {
  const row = (word) => JSON.stringify({ type: "message", id: "1", parentId: null, message: {
    role: "assistant", content: [{ type: "text", text: word }, { type: "text", text: "점검" }],
  } });
  const path = join(dir, "live.jsonl");
  const sessions = [{ id: "s", path, modified: "2026-12-12" }];
  writeFileSync(path, row("장비"));
  const first = await searchTranscripts(sessions, "미포함", LIMITS);
  assert.deepEqual(first.hits, []);
  const second = await searchTranscripts(sessions, "장비 점검", LIMITS);
  assert.equal(second.hits[0].snippet, "장비 점검");
  assert.equal(second.scannedBytes, first.scannedBytes);
  const prefix = await searchTranscripts(sessions, "장비", { ...LIMITS, maxBytes: first.scannedBytes - 1 });
  assert.equal(prefix.truncated, "bytes");
  assert.deepEqual(prefix.hits, []);
  writeFileSync(`${path}.tmp`, row("생산"));
  renameSync(`${path}.tmp`, path);
  assert.deepEqual((await searchTranscripts(sessions, "장비", LIMITS)).hits, []);
  assert.equal((await searchTranscripts(sessions, "생산", LIMITS)).hits[0].snippet, "생산 점검");
  rmSync(path);
  const gone = await searchTranscripts(sessions, "생산", LIMITS);
  assert.equal(gone.failedSessions, 1);
  assert.deepEqual(gone.hits, []);
}));

test("distinguishes unreadable sessions from empty results and keeps successful hits", () => withDir(async (dir) => {
  const missing = { id: "missing", path: join(dir, "missing"), modified: "2026-12-12" };
  const valid = { id: "ok", path: writeSession(dir, "ok", [message("a", "user", "needle")]), modified: "2026-12-12" };
  assert.equal((await searchTranscripts([valid], "absent")).failedSessions, 0);
  const failed = await searchTranscripts([missing], "needle");
  assert.equal(failed.failedSessions, 1);
  assert.equal(failed.scannedSessions, 1);
  assert.equal(JSON.stringify(failed).includes(dir), false);
  const mixed = await searchTranscripts([missing, valid], "needle");
  assert.equal(mixed.failedSessions, 1);
  assert.equal(mixed.scannedSessions, 2);
  assert.deepEqual(mixed.hits.map(h => h.entryId), ["a"]);
}));

test("matches a needle JSON would escape and ignores queries shorter than two characters", () => withDir(async (dir) => {
  const path = writeSession(dir, "quoted", [message("q", "user", 'say "hi" to it')]);
  const sessions = [{ id: "q", path, modified: "2026-09-02T00:00:00.000Z" }];

  assert.deepEqual((await searchTranscripts(sessions, '"hi"', LIMITS)).hits.map((hit) => hit.entryId), ["q"]);
  assert.equal((await searchTranscripts(sessions, "s", LIMITS)).scannedSessions, 0);
}));

test("query literals preserve case expansions, Kelvin signs and regex syntax", () => withDir(async (dir) => {
  const path = writeSession(dir, "case", [
    message("a", "user", "Kelvin, İdea, ſeed"),
    message("b", "user", "A+B[0] .*"),
    message("c", "user", "AAAB0"),
  ]);
  const files = [{ id: "s", modified: "2026-12-01", path }];
  for (const [term, ids] of [["seed", []], ["kelvin", ["a"]], ["i\u0307dea", ["a"]], ["A+B[0]", ["b"]], [".*", ["b"]]]) {
    assert.deepEqual((await searchTranscripts(files, term, LIMITS)).hits.map(hit => hit.entryId), ids);
  }
}));

test("warm projections preserve hidden counts, escaped Unicode, case expansion and cross-block offsets", () => withDir(async (dir) => {
  const long = "한글\u{1f600}\\\"".repeat(24000);
  const text = `${long} \t\n  TARGET\u3000다음`;
  const path = writeSession(dir, "unicode", [
    message("a", "user", "Target old"),
    message("b", "user", "target old"),
    message("kept", "assistant", [{ type: "text", text }, { type: "text", text: "줄" }]),
    JSON.stringify({ type: "compaction", id: "c", firstKeptEntryId: "kept" }),
    message("expansion", "user", "İ İ ΟΣ"),
  ]);
  const files = [{ id: "s", modified: "2026-12-01", path }];
  assert.deepEqual((await searchTranscripts(files, "empty result", LIMITS)).hits, []);
  const capped = await searchTranscripts(files, "target", { ...LIMITS, maxHitsPerSession: 0 });
  assert.equal(capped.compactedHits, 2);
  assert.deepEqual(capped.hits, []);
  for (const word of ["target", "target 다음 줄", "ΟΣ", "İ İ", "\u{1f600}\\"]) {
    const flat = word === "ΟΣ" || word === "İ İ" ? "İ İ ΟΣ" : `${long} TARGET 다음 줄`;
    const at = flat.toLowerCase().indexOf(word.toLowerCase());
    const left = Math.max(0, at - 50);
    const right = at + word.length + 90;
    const result = await searchTranscripts(files, word, LIMITS);
    assert.ok(at >= 0);
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].snippet, (left ? "…" : "") + flat.slice(left, right) + (right < flat.length ? "…" : ""));
    assert.equal(result.hits[0].matchStart, at - left + Number(left > 0));
    assert.equal(result.compactedHits, word === "target" ? 2 : 0);
  }
}));

test("builds a one-line excerpt around the match", () => {
  const long = `${"a ".repeat(60)}TARGET\n\nword ${"b ".repeat(80)}`;
  const excerpt = buildSnippet(long, "target");
  assert.ok(excerpt.snippet.startsWith("…") && excerpt.snippet.endsWith("…"));
  assert.equal(excerpt.snippet.slice(excerpt.matchStart, excerpt.matchStart + 6), "TARGET");
  assert.ok(!excerpt.snippet.includes("\n"));
});

test("super mode stock instructions are not search matches, cold or warm; the request still is", () => withDir(async (dir) => {
  const path = writeSession(dir, "super", [
    message("u1", "user", `${SUPER_MODE_HEADER}\n\n휴대폰 알림을 고쳐줘`),
  ]);
  const sessions = [{ id: "super", path, modified: "2026-09-02T00:00:00.000Z" }];
  const ids = async (query) => (await searchTranscripts(sessions, query, LIMITS)).hits.map((hit) => hit.entryId);
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(await ids("배포"), []);
    assert.deepEqual(await ids("알림"), ["u1"]);
    assert.deepEqual(await ids("슈퍼모드"), ["u1"]);
  }
  appendFileSync(path, `${JSON.stringify({ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "배포를 마쳤습니다" }] } })}\n`);
  assert.deepEqual(await ids("배포"), ["a1"]);
}));

test("the autonomy preamble is not a match in Ctrl+K or recall, cold or warm; label, request and quotes are", () => withDir(async (dir) => {
  const preamble = "[자율 진행] 전체 문제를 이해하고 가장 효과적인 방법으로 끝까지 해결해라. 구현과 작업 분할은 스스로 판단하고, 기존 동작을 지키며 실제 실행 결과로 검증해라. 통과한 검사는 반복하지 말고 미확인 사항은 밝혀라.\n\n";
  const path = writeSession(dir, "auto", [
    message("stock", "user", `${preamble}휴대폰 알림을 고쳐줘`),
    message("both", "user", `${SUPER_MODE_HEADER}\n\n${preamble}여행 준비`),
    message("quoted", "user", `이 문구를 봐: ${preamble}인용`),
    message("edited", "user", "[자율 진행] 직접 검증해라"),
  ]);
  const session = { id: "auto", path, cwd: dir, modified: "2026-09-02T00:00:00.000Z" };
  const tool = createSessionRecallTool({
    listSessions: async () => [session], archivedIds: () => new Set(), projectRootOf: async () => dir,
    now: Date.now, limits: { ...SESSION_RECALL_LIMITS, maxPerSession: 8 },
  });
  const ctx = { sessionManager: { getSessionId: () => "me", getSessionFile: () => undefined, getCwd: () => dir, getBranch: () => [], getEntry: () => undefined } };
  const both = async (query) => [
    (await searchTranscripts([session], query, { ...LIMITS, maxHitsPerSession: 8 })).hits.map((hit) => hit.entryId),
    JSON.parse((await tool.execute("call", { query }, undefined, ctx)).content[0].text).hits.map((hit) => hit.entryId),
  ];
  for (let pass = 0; pass < 2; pass++) {
    for (const [query, ids] of [
      ["검증", ["quoted", "edited"]],
      ["알림", ["stock"]],
      ["여행", ["both"]],
      ["자율", ["stock", "both", "quoted", "edited"]],
    ]) assert.deepEqual(await both(query), [ids, ids], query);
  }
}));
