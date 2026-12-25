import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectTaskCost } from "./task-cost.ts";
import { costSection, taskCostMetrics } from "./collect.ts";

const lines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n");
const HOUR = 3_600_000, DAY = 24 * HOUR;

/** 부모 세션 `P` 아래 Maker 하위 세션 파일을 만든다. */
function fixture(now, { dispatches, verdicts = [], usages }) {
  const root = mkdtempSync(join(tmpdir(), "upkeep-task-cost-"));
  const sessions = join(root, "sessions");
  const dir = join(sessions, "-cwd-", "2026-11-10T00-00-00-000Z_P");
  mkdirSync(dir, { recursive: true });
  const iso = (ago) => new Date(now - ago).toISOString();
  const rows = [
    ...dispatches.map(({ ago, model = "openai-codex/gpt-6.1-sol", attempt = 1, agent = "Fix", n = 0 }) => ({ type: "dispatch", ts: iso(ago), sessionId: "P", attemptId: `P#t#${n}#a${attempt}`, agentId: agent, chosenModel: model })),
    ...verdicts.map(({ ago, verdict, attempt = 1, n = 0 }) => ({ type: "verdict", ts: iso(ago), sessionId: "P", attemptId: `P#t#${n}#a${attempt}`, verdict })),
  ];
  writeFileSync(join(root, "routing-ledger.jsonl"), `${lines(rows)}\nnot json\n`);
  const byAgent = {};
  for (const { ago, cost, agent = "Fix" } of usages) (byAgent[agent] ??= []).push({ type: "message", timestamp: iso(ago), message: { role: "assistant", usage: cost === undefined ? { input: 1 } : { cost: { total: cost } } } });
  for (const [agent, entries] of Object.entries(byAgent)) writeFileSync(join(dir, `${agent}.jsonl`), lines([{ type: "session", id: agent, timestamp: iso(0) }, ...entries]));
  return { root, sessions };
}

test("cost is split by attempt time range and divided by accepted attempts", async () => {
  const now = Date.now();
  const f = fixture(now, {
    dispatches: [{ ago: 2 * DAY, attempt: 1 }, { ago: 1 * DAY, attempt: 2 }, { ago: 9 * DAY, agent: "Old", n: 1 }],
    verdicts: [{ ago: 1.5 * DAY, verdict: "rework", attempt: 1 }, { ago: 6 * HOUR, verdict: "held", attempt: 2 }, { ago: 5 * HOUR, verdict: "accepted", attempt: 2 }, { ago: 8 * DAY, verdict: "accepted", agent: "Old", n: 1 }],
    usages: [{ ago: 2 * DAY - HOUR, cost: 1 }, { ago: DAY + HOUR, cost: 2 }, { ago: DAY - HOUR, cost: 4 }, { ago: 8.9 * DAY, cost: 10, agent: "Old" }],
  });
  try {
    const result = await collectTaskCost(f.root, f.sessions, now);
    assert.deepEqual(result.unlinked, [0, 0]);
    const [sol] = result.models;
    assert.equal(sol.model, "openai-codex/gpt-6.1-sol");
    // 시도 1은 시도 2 발주 직전까지(1+2=3), 시도 2는 그 뒤(4). 시도 2의 마지막 판정은 accepted.
    assert.deepEqual(sol.windows[0], { attempts: 2, accepted: 1, rework: 1, held: 0, cost: 7, missingCost: false });
    assert.deepEqual(sol.windows[1], { attempts: 1, accepted: 1, rework: 0, held: 0, cost: 10, missingCost: false });
    const [m] = taskCostMetrics(result);
    assert.equal(m.id, "task-cost:gpt-6.1-sol");
    assert.equal(m.current, 7);
    assert.equal(m.previous, 10);
    assert.equal(m.status, "ok");
    assert.match(m.note, /시도 2건, 수용 1건, rework 1건/);
    assert.match(m.note, /수용 시도가 \d+건 미만/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("missing costs and missing child sessions are not turned into zero", async () => {
  const now = Date.now();
  const f = fixture(now, {
    dispatches: [{ ago: DAY, agent: "A", n: 0 }, { ago: DAY, agent: "Gone", n: 1 }],
    verdicts: [{ ago: HOUR, verdict: "accepted", n: 0 }, { ago: HOUR, verdict: "accepted", n: 1 }],
    usages: [{ ago: DAY - HOUR, cost: undefined, agent: "A" }],
  });
  try {
    const result = await collectTaskCost(f.root, f.sessions, now);
    assert.deepEqual(result.unlinked, [1, 0]);
    const [m] = taskCostMetrics(result);
    assert.equal(m.current, null);
    assert.match(m.note, /비용이 없어/);
    assert.match(m.note, /시도 2건/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a missing child session blanks the model even when other attempts have costs, and a response without usage is missing cost", async () => {
  const now = Date.now();
  const f = fixture(now, {
    dispatches: [{ ago: DAY, agent: "A", n: 0 }, { ago: DAY, agent: "Gone", n: 1 }, { ago: 9 * DAY, agent: "Old", n: 2 }],
    verdicts: [{ ago: HOUR, verdict: "accepted", n: 0 }, { ago: HOUR, verdict: "accepted", n: 1 }, { ago: HOUR, verdict: "accepted", n: 2 }],
    usages: [{ ago: DAY - HOUR, cost: 5, agent: "A" }, { ago: 9 * DAY - HOUR, cost: 3, agent: "Old" }],
  });
  try {
    appendFileSync(join(f.sessions, "-cwd-", "2026-11-10T00-00-00-000Z_P", "Old.jsonl"), `\n${JSON.stringify({ type: "message", timestamp: new Date(now - 9 * DAY + HOUR).toISOString(), message: { role: "assistant" } })}`);
    const result = await collectTaskCost(f.root, f.sessions, now);
    assert.deepEqual(result.unlinked, [1, 0]);
    const [m] = taskCostMetrics(result);
    assert.equal(m.current, null);
    assert.equal(m.previous, null);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("rows appear in the cost section without changing its status", () => {
  const rows = taskCostMetrics({ models: [{ model: "a/x:high", windows: [{ attempts: 3, accepted: 3, rework: 0, held: 0, cost: 6, missingCost: false }, { attempts: 0, accepted: 0, rework: 0, held: 0, cost: 0, missingCost: false }] }], unlinked: [0, 0] });
  assert.equal(rows[0].current, 2);
  assert.equal(rows[0].previous, null);
  assert.equal(rows[0].criterionId, "task-cost-v1");
  const scan = { windows: [0, 1].map(() => ({ turns: 0, cost: 0, missingCost: false, purposes: {}, models: {}, rewrites: Object.fromEntries(["first", "compaction", "prompt", "model", "credential", "expired", "prefix"].map((c) => [c, { count: 0, cost: 0 }])), deployRewrites: { count: 0, cost: 0 }, apiKeyCost: 0, apiKeyCalls: 0, requests: 0 })), evidence: {}, topSessions: {} };
  const section = costSection(scan, [], rows);
  assert.ok(section.metrics.some((m) => m.id === "task-cost:x"));
});

/** 원장 행을 직접 쓰는 fixture: 부모 세션 P, 하위 세션 Fix. */
function rawFixture(now, rows, usages) {
  const root = mkdtempSync(join(tmpdir(), "upkeep-task-cost-raw-"));
  const sessions = join(root, "sessions");
  const dir = join(sessions, "-cwd-", "2026-11-10T00-00-00-000Z_P");
  mkdirSync(dir, { recursive: true });
  const iso = (ago) => new Date(now - ago).toISOString();
  writeFileSync(join(root, "routing-ledger.jsonl"), lines(rows.map(({ ago, ...row }) => ({ ts: iso(ago), sessionId: "P", agentId: "Fix", ...row }))));
  if (usages) writeFileSync(join(dir, "Fix.jsonl"), lines([{ type: "session", id: "Fix", timestamp: iso(0) }, ...usages.map(({ ago, cost }) => ({ type: "message", timestamp: iso(ago), message: { role: "assistant", usage: cost === undefined ? { input: 1 } : { cost: { total: cost } } } }))]));
  return { root, sessions, iso };
}
const dsp = (ago, n, extra = {}) => ({ type: "dispatch", ago, attemptId: `P#t#0#a${n}`, chosenModel: "anthropic/sonnet", ...extra });
const out = (ago, n, extra = {}) => ({ type: "outcome", ago, attemptId: `P#t#0#a${n}`, status: "completed", durationSec: 600, ...extra });
const ver = (ago, n, verdict) => ({ type: "verdict", ago, attemptId: `P#t#0#a${n}`, verdict });

test("inline cost 5 survives current and historical ledger formats", async () => {
  const now = Date.now();
  for (const rows of [
    [dsp(HOUR, 1, { startedAt: new Date(now - HOUR - 900).toISOString() }), out(HOUR, 1)],
    [dsp(HOUR, 1), out(HOUR, 1, { durationSec: 1 })],
    [dsp(HOUR, 1), out(HOUR, 1, { jobId: "", durationSec: 0 })],
    [dsp(HOUR, 1, { jobId: "J" }), out(HOUR, 1, { durationSec: 60 })],
    [dsp(HOUR, 1)],
  ]) {
    const f = rawFixture(now, [...rows, ver(HOUR / 2, 1, "accepted")], [{ ago: HOUR + 800, cost: 5 }]);
    try {
      const result = await collectTaskCost(f.root, f.sessions, now);
      assert.deepEqual(result.models[0].windows[0], { attempts: 1, accepted: 1, rework: 0, held: 0, cost: 5, missingCost: false });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("delayed previous outcome bounds an inferred rework start", async () => {
  const now = Date.now();
  const f = rawFixture(now, [
    dsp(120000, 1, { jobId: "J", chosenModel: "m/a" }), out(59000, 1),
    dsp(60000, 2, { jobId: "", chosenModel: "m/b" }), out(60000, 2, { durationSec: 10 }),
  ], [{ ago: 70500, cost: 5 }]);
  try {
    const result = await collectTaskCost(f.root, f.sessions, now);
    assert.deepEqual(result.models.map(m => [m.model, m.windows[0].cost]), [["m/a", 5], ["m/b", 0]]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("inline attempt recorded at completion keeps its cost, startedAt and legacy durations both work", async () => {
  const now = Date.now();
  // 시도 1: 시작 10분 전 기록(startedAt), 시도 2: 옛 inline 행(발주=완료 시각, jobId 비어 있음, 소요 600초).
  const f = rawFixture(now, [
    dsp(HOUR, 1, { jobId: "J" }), out(HOUR - 5 * 60_000, 1),
    dsp(30 * 60_000, 2, { jobId: "" }), out(30 * 60_000, 2),
    dsp(20 * 60_000, 3, { startedAt: new Date(now - 25 * 60_000).toISOString(), jobId: "" }), out(20 * 60_000, 3, { durationSec: 300 }),
    ver(10 * 60_000, 1, "accepted"), ver(10 * 60_000, 2, "accepted"), ver(10 * 60_000, 3, "accepted"),
  ], [{ ago: HOUR - 60_000, cost: 1 }, { ago: 38 * 60_000, cost: 2 }, { ago: 24 * 60_000, cost: 4 }]);
  try {
    const result = await collectTaskCost(f.root, f.sessions, now);
    assert.equal(result.models.length, 1);
    // 시도 2 구간은 완료 30분 전 - 600초 - 1초 부터이므로 38분 전 응답이 2, 시도 3은 25분 전부터라 24분 전 응답이 4.
    assert.deepEqual(result.models[0].windows[0], { attempts: 3, accepted: 3, rework: 0, held: 0, cost: 7, missingCost: false });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("fallback model gets attempts, verdicts and cost together", async () => {
  const now = Date.now();
  const f = rawFixture(now, [dsp(HOUR, 1), out(30 * 60_000, 1, { resolvedModel: "openai/fallback" }), ver(HOUR / 2, 1, "accepted")], [{ ago: 40 * 60_000, cost: 3 }]);
  try {
    const result = await collectTaskCost(f.root, f.sessions, now);
    assert.deepEqual(result.models.map((m) => m.model), ["openai/fallback"]);
    assert.deepEqual(result.models[0].windows[0], { attempts: 1, accepted: 1, rework: 0, held: 0, cost: 3, missingCost: false });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("accepted attempt with no matching usage in an existing file is missing cost", async () => {
  const now = Date.now();
  const f = rawFixture(now, [dsp(HOUR, 1, { jobId: "J" }), out(30 * 60_000, 1), ver(10 * 60_000, 1, "accepted")], [{ ago: 3 * HOUR, cost: 5 }]);
  try {
    const result = await collectTaskCost(f.root, f.sessions, now);
    assert.equal(result.models[0].windows[0].missingCost, true);
    assert.equal(result.models[0].windows[0].cost, 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("legacy inline row without jobId is recovered from duration; explicit startedAt is not pushed later by a previous outcome", async () => {
  const now = Date.now();
  const a = rawFixture(now, [dsp(HOUR, 1), out(HOUR, 1, { durationSec: 60 })], [{ ago: HOUR + 30_000, cost: 5 }]);
  const b = rawFixture(now, [
    dsp(HOUR, 1, { jobId: "J", chosenModel: "m/a" }), out(HOUR - 40_000, 1),
    dsp(HOUR - 60_000, 2, { chosenModel: "m/b", startedAt: new Date(now - HOUR + 20_000).toISOString(), jobId: "" }), out(HOUR - 60_000, 2, { durationSec: 40 }),
  ], [{ ago: HOUR - 30_000, cost: 5 }]);
  try {
    const ra = await collectTaskCost(a.root, a.sessions, now);
    assert.deepEqual(ra.models[0].windows[0], { attempts: 1, accepted: 0, rework: 0, held: 0, cost: 5, missingCost: false });
    const rb = await collectTaskCost(b.root, b.sessions, now);
    const cost = Object.fromEntries(rb.models.map((m) => [m.model, m.windows[0].cost]));
    assert.deepEqual(cost, { "m/a": 0, "m/b": 5 });
  } finally { rmSync(a.root, { recursive: true, force: true }); rmSync(b.root, { recursive: true, force: true }); }
});

test("helper calls of a child session add their cost, but do not stand in for a missing response", async () => {
  const now = Date.now();
  const f = fixture(now, {
    dispatches: [{ ago: DAY, agent: "A", n: 0 }, { ago: DAY, agent: "OnlyHelper", n: 1 }],
    verdicts: [{ ago: HOUR, verdict: "accepted", n: 0 }, { ago: HOUR, verdict: "accepted", n: 1 }],
    usages: [{ ago: DAY - HOUR, cost: 2, agent: "A" }],
  });
  const dir = join(f.sessions, "-cwd-", "2026-11-10T00-00-00-000Z_P");
  const helper = (cost) => JSON.stringify({ type: "model_usage", timestamp: new Date(now - DAY + 2 * HOUR).toISOString(), purpose: "compaction", usage: { cost: { total: cost } } });
  appendFileSync(join(dir, "A.jsonl"), `\n${helper(0.5)}`);
  writeFileSync(join(dir, "OnlyHelper.jsonl"), helper(0.25));
  try {
    const { models: [sol] } = await collectTaskCost(f.root, f.sessions, now);
    assert.deepEqual(sol.windows[0], { attempts: 2, accepted: 2, rework: 0, held: 0, cost: 2.75, missingCost: true });
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("an unfinished attempt with only a helper call leaves the model's window unknown, an attempt with no calls does not", async () => {
  const now = Date.now();
  const f = fixture(now, {
    dispatches: [{ ago: DAY, agent: "A", n: 0 }, { ago: DAY, agent: "Unknown", n: 1 }],
    verdicts: [{ ago: HOUR, verdict: "accepted", n: 0 }],
    usages: [{ ago: DAY - HOUR, cost: 2, agent: "A" }],
  });
  const file = join(f.sessions, "-cwd-", "2026-11-10T00-00-00-000Z_P", "Unknown.jsonl");
  const read = async () => {
    const result = await collectTaskCost(f.root, f.sessions, now);
    return [result.models[0].windows[0], taskCostMetrics(result)[0].current];
  };
  try {
    writeFileSync(file, "");
    assert.deepEqual(await read(), [{ attempts: 2, accepted: 1, rework: 0, held: 0, cost: 2, missingCost: false }, 2]);
    writeFileSync(file, JSON.stringify({ type: "model_usage", timestamp: new Date(now - DAY + HOUR).toISOString(), purpose: "compaction", usage: { cost: { total: 0 } } }));
    assert.deepEqual(await read(), [{ attempts: 2, accepted: 1, rework: 0, held: 0, cost: 2, missingCost: true }, null]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
