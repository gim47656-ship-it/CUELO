import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { classifyToolError } from "../run-xray";
import { buildRunTurns } from "../run-xray-turns";
import { scanSessions } from "../upkeep/sessions";
import { MakerBatch, RunBatch, messageWindows, roleSegments } from "./workload";

// More events than one page can hold. Keep another batch outstanding when
// the first one crosses a page boundary and verify exact ordered f64 sums.
test("overlapping requests carry clocks, cost and status across pages and isolated scans", () => {
  const a = new RunBatch(0, -Infinity, -Infinity);
  const b = new RunBatch(0, 23, 41);
  const run = a.window(0, Infinity), other = b.window(0, Infinity);
  const message = { session_file: "a", entry_id: "m", model: "모델", provider: "a", timestamp: 0,
    duration: 2, ttft: 0, stop_reason: "length", total_tokens: 7, cost_total: 0.01, cost_unpriced: 0 };
  b.message(other, message, true, undefined);
  let total = 0;
  for (let i = 0; i < 20000; i++) {
    message.timestamp = i;
    a.message(run, message, true, undefined);
    total += 0.01;
  }
  a.message(run, { ...message, stop_reason: "stop", cost_total: 0, cost_unpriced: 1 }, true, { role: null, purpose: "helper" });
  b.closeWindows([other], false);
  a.closeWindows([run], false);
  assert.equal(run.clock.covered, 20001);
  assert.equal(run.clock.summary().outcome, "error");
  assert.equal(other.clock.covered, 2);
  assert.equal(b.lastObserved, 23);
  assert.equal(b.sessionEnd, 41);
  const role = run.roles.get("a")!.segment({ id: "main", kind: "main", purpose: null, efforts: [] });
  assert.deepEqual([role.requestCount, role.errorCount, role.estimatedCostUsd, role.unpricedRequests], [20000, 20000, total, 1]);
  assert.deepEqual([role.ttftMs, role.ttftRequests, role.helpers[0].unpricedRequests], [0, 20000, 1]);
});

test("command and error markers survive page splits and old and new abort notices", () => {
  const n = 524288;
  const exit = "\n\nCommand exited with code 1";
  const command = "cd " + "x".repeat(n - 4) + "&& rg\u3000a";
  assert.equal(classifyToolError("bash", command, exit), "noMatch");
  const traceback = "x".repeat(n - 8) + "Traceback (most recent call last)";
  assert.equal(classifyToolError("bash", command, traceback + exit), "failed");
  assert.equal(classifyToolError("bash", "cd x 2> \t/dev/null && grep foo", exit), "failed");
  assert.equal(classifyToolError("bash", "echo \\<<<; test -d x", exit), "noMatch");
  for (const marker of ["[aborted]", "[Command aborted]"]) {
    const text = "x".repeat(n - 3) + "\n\n" + marker + "\n\n[notice]\ufeff";
    assert.equal(classifyToolError("bash", null, text), "cancelled");
    assert.equal(classifyToolError("bash", null, text + exit), "failed");
  }
});

test("assignment and effort pages keep tied starts, file order, exact task names and completion caps", () => {
  const batch = new RunBatch(10, -Infinity, -Infinity);
  const windows = [batch.window(1, 10), batch.window(10, 10), batch.window(10, Infinity)];
  const msg = { session_file: "parent", entry_id: "m", model: "model", provider: "p", timestamp: 10,
    duration: 15, ttft: 0.25, stop_reason: "stop", total_tokens: 10, cost_total: 1, cost_unpriced: 0 };
  const rows = Array.from({ length: 140000 }, (_, i) => i < 131072 ? { ...msg, timestamp: 0 } : msg);
  const plan = messageWindows(windows, rows);
  assert.deepEqual([plan[0], plan[131071], plan[131072], plan[139999]], [0, 0, 2, 2]);
  batch.message(windows[2], msg, true, undefined);
  batch.message(windows[2], { ...msg, session_file: "child" }, false, undefined);
  batch.closeWindows(windows, false);
  const marks = Array.from({ length: 16384 }, () => ({ at: 9, level: "low" }));
  marks.push({ at: 10, level: "medium" }, { at: 11, level: "high" });
  batch.attribute(windows, "parent", "main", true, new Map(), marks);
  batch.attribute(windows, "child", "child-2", false, new Map([
    ["child", { agent: "maker", purpose: "primary" }],
    ["child-2", { agent: "checker", purpose: "review" }],
  ]), [{ at: 11, level: "high" }, { at: 8, level: "low" }]);
  batch.flush();
  const { roles } = roleSegments(windows[2], true);
  assert.deepEqual(roles.map(r => [r.id, r.kind, r.purpose, r.efforts]), [
    ["main", "main", null, ["medium"]], ["child-2", "checker", "review", ["low"]],
  ]);
  const summary = windows[2].clock.summary();
  assert.deepEqual([summary.endedAt, summary.childCount, summary.totalTokens, summary.unmeasured], [25, 1, 20, []]);
});

test("tool clocks and injection sources cross pages, with duplicates, missing snapshots and reversed time", () => {
  const time = new Date(1000).toISOString();
  const requests = Array.from({ length: 1025 }, (_, i) => ({ type: "message", id: String(i), timestamp: time, message: {
    role: "assistant", timestamp: i, requestControls: i === 1 ? undefined : { tools: { active: i ? ["x", "x"] : ["한글"] } },
  } }));
  const built = buildRunTurns([...requests, { type: "custom_message", customType: "trace", content: "trace" }]);
  assert.equal(built.turns[1000].durationMs, 0);
  assert.equal(built.turns[1024].durationMs, null);
  assert.deepEqual(built.turns[2].toolsRemoved, ["한글"]);
  assert.deepEqual(built.turns[2].toolsAdded, ["x", "x"]);
  assert.deepEqual([built.counts.turns, built.counts.injections, built.counts.bySource.trace], [1025, 1, 1]);
});

test("ledger keeps stable ties for the latest ten reworks and the first ten undirected exits", () => {
  const batch = new MakerBatch();
  for (let i = 0; i < 20000; i++) {
    batch.verdict(0, "rework", "implementation", i % 3, i);
    batch.completion(0, "m", true, i % 2 === 0, i);
  }
  batch.verdict(1, "held", "unknown", 100, 20000);
  const { tally, reworks, exits, byModel } = batch.finish();
  assert.deepEqual(reworks, [2, 5, 8, 11, 14, 17, 20, 23, 26, 29]);
  assert.deepEqual(exits, [1, 3, 5, 7, 9, 11, 13, 15, 17, 19]);
  assert.deepEqual(byModel.m, { early: 10000, total: 20000 });
  assert.deepEqual([tally[0].judged, tally[1].held, tally[1].judged], [20000, 1, 0]);
});

test("overlapping usage destinations span pages and keep previous targets at range boundaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workload-"));
  try {
    const now = Date.now(), split = now - 100;
    const rows = [
      { type: "session", id: "s" },
      { type: "message", id: "a", timestamp: new Date(split - 1).toISOString(), message: { role: "assistant", model: "m", provider: "anthropic",
        usage: { input: 4, cacheWrite: 25000, cacheRead: 0, cost: { total: 0.1, cacheWrite: 0.03 } } } },
      { type: "message", id: "b", timestamp: new Date(split - 1).toISOString(), message: { role: "toolResult", content: "x" } },
      { type: "message", id: "c", timestamp: new Date(split).toISOString(), message: { role: "toolResult", content: "y".repeat(19999) } },
      { type: "model_usage", id: "d", timestamp: new Date(split).toISOString(), purpose: "검색", provider: "other", usage: { cost: { total: 0.2 } } },
    ];
    writeFileSync(join(dir, "test.jsonl"), rows.map(x => JSON.stringify(x)).join("\n") + "\n{broken\n");
    const ranges = Array.from({ length: 2100 }, () => ({ from: split - 1, to: split }));
    const scan = await scanSessions(dir, now, [split], [], false, ranges);
    assert.deepEqual(scan.warnings, []);
    assert.equal(scan.windows[0].cost, 0.1 + 0.2);
    assert.equal(scan.windows[0].tokens.main.missing, true);
    assert.equal(scan.windows[0].purposes["검색"].missingCache, true);
    assert.equal(scan.splits.get(split)!.after.load!.m.largeBatches, 0);
    for (const i of [0, 2048, 2099]) {
      assert.equal(scan.ranges[i].cost, 0.1);
      assert.equal(scan.ranges[i].rewrites.first.cost, 0.03);
      assert.deepEqual(scan.ranges[i].load!.m, { requests: 1, compactions: 0, results: 1, chars: 1, batches: 1, largeBatches: 1 });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
