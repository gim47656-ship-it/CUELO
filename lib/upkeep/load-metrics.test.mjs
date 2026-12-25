import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bottleneckSection, costSection, maskReport, staleWorktreeMetric, workspaceMetric } from "./collect.ts";
import { buildMetricPrompt } from "./prompt.ts";
import { scanSessions } from "./sessions.ts";

const DAY = 86_400_000, MIN = 60_000;
const now = Date.now(), recent = now - 2 * DAY, before = now - 9 * DAY;
const at = (ms) => new Date(ms).toISOString();
const reply = (id, ms, { model = "opus", provider = "anthropic", read = 0, write = 0, writeCost = 0 } = {}) => ({
  type: "message", id, timestamp: at(ms),
  message: { role: "assistant", provider, model, timestamp: ms, credentialId: 1, usage: { input: 1000, cacheRead: read, cacheWrite: write, cost: { total: writeCost, cacheWrite: writeCost } } },
});
const result = (id, ms, chars, extra = {}) => ({
  type: "message", id, timestamp: at(ms),
  message: { role: "toolResult", toolCallId: id, toolName: "bash", isError: false, content: [{ type: "text", text: "x".repeat(chars) }], ...extra },
});
const metric = (id) => ({ id, label: id, unit: "count", current: 0, previous: 0, status: "ok", criterion: "", evidence: [] });
const row = (m, label) => m.breakdown.rows.find((entry) => entry.label === label)?.cells;

async function scanned(rows) {
  const dir = mkdtempSync(join(tmpdir(), "upkeep-load-"));
  try {
    writeFileSync(join(dir, "s.jsonl"), [{ type: "session", id: "S", timestamp: at(before), cwd: "/w" }, ...rows].map((entry) => JSON.stringify(entry)).join("\n"));
    return await scanSessions(dir, now);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("rewrites are measured per Anthropic call with each model's hit rate, apart from other providers and first requests", async () => {
  const scan = await scanned([
    reply("b1", before, { write: 30_000, writeCost: 9 }),
    reply("b2", before + MIN, { read: 31_000 }),
    // 5분을 넘겨 캐시가 만료된 뒤 다시 쓴 요청 하나와, 캐시를 읽은 요청 셋
    reply("a1", recent, { write: 30_000, writeCost: 2 }),
    ...[1, 2, 3].map((i) => reply(`a${i + 1}`, recent + i * MIN, { read: 99_000 })),
    reply("g1", recent + 4 * MIN, { model: "gpt", provider: "openai-codex", read: 1000 }),
  ]);
  const cost = costSection(scan, []);
  const m = cost.metrics.find((entry) => entry.id === "anthropic-cache-rewrite");
  // 최근: 2달러 / 호출 4건. 직전: 세션 첫 요청은 빼므로 0.
  assert.deepEqual([m.current, m.previous, m.status], [50, 0, "ok"]);
  assert.deepEqual(row(m, "opus"), ["4", `${((297_000 / 331_000) * 100).toFixed(1)}%`, `${((31_000 / 63_000) * 100).toFixed(1)}%`]);
  assert.deepEqual(row(m, "gpt"), ["1", "50.0%", "기록 없음"]);
  // 사용자 요청 기준 행은 그대로 있다.
  assert.ok(cost.metrics.some((entry) => entry.id === "session-cache-rewrite"));
});

test("compactions and tool output are counted per model, and results of one reply add up to one batch", async () => {
  const scan = await scanned([
    reply("a1", recent),
    // 하나씩은 2만 자 아래지만 한 묶음으로 넘는다. 실패한 결과도 컨텍스트에 들어가므로 센다.
    result("t1", recent + 1000, 12_000), result("t2", recent + 2000, 9_000, { isError: true }),
    reply("a2", recent + MIN),
    result("t3", recent + MIN + 1000, 3_000),
    { type: "compaction", id: "c1", timestamp: at(recent + 2 * MIN) },
    reply("g1", recent + 3 * MIN, { model: "gpt", provider: "openai-codex" }),
    result("t4", recent + 3 * MIN + 1000, 100),
  ]);
  const { metrics } = bottleneckSection(scan, { exits: metric("e"), verdicts: metric("v") }, []);
  const output = metrics.find((entry) => entry.id === "tool-output-volume");
  assert.deepEqual([output.current, output.status], [1 / 3, "ok"]);
  assert.deepEqual(row(output, "opus"), ["3 / 0", "8,000 / —", "50.0% / 기록 없음"]);
  assert.deepEqual(row(output, "gpt"), ["1 / 0", "100 / —", "0.0% / 기록 없음"]);
  // 압축은 직전에 응답한 모델 몫이다.
  const compactions = metrics.find((entry) => entry.id === "compactions");
  assert.deepEqual(row(compactions, "opus"), ["2 / 0", "1 / 0", "500.0 / —"]);
  assert.deepEqual(row(compactions, "gpt"), ["1 / 0", "0 / 0", "0.0 / —"]);
});

test("a batch that straddles the week boundary counts once, in the week of its first result", async () => {
  const edge = now - 7 * DAY;
  const scan = await scanned([
    reply("b1", edge - 3 * MIN), result("t1", edge - 2 * MIN, 12_000), result("t2", edge + 2 * MIN, 9_000),
    reply("a1", edge + 3 * MIN), result("t3", edge + 4 * MIN, 21_000),
  ]);
  const load = scan.windows.map((window) => window.load.opus);
  assert.deepEqual(load.map((entry) => [entry.results, entry.batches, entry.largeBatches]), [[2, 1, 1], [1, 1, 1]]);
});

test("both worktree rows show what is already published, unpublished or worth keeping, cleanable ones first", () => {
  const review = (kind, counts = {}) => ({ kind, published: 0, unpublished: 0, archive: 0, unmergedCommits: 0, examples: [], ...counts });
  const trees = [["wt/a", review("unpublished", { unpublished: 2 })], ["wt/b", review("archive", { archive: 61, unpublished: 4 })],
    ["wt/c", null], ["wt/d", review("published", { published: 13 })]];
  const stale = staleWorktreeMetric(trees.map(([branch, value]) => ({ path: `/x/${branch}`, branch, lastActive: now - 4 * DAY, changedFiles: ["f"], changedCount: 1, unmergedCommits: 0, review: value })), [], now);
  const left = workspaceMetric({ worktrees: trees.map(([branch, value]) => ({ path: `/x/${branch}`, branch, lastActive: null, review: value })), branches: [], banks: [], warnings: [] });
  for (const m of [stale, left]) {
    assert.deepEqual(m.breakdown.rows.map((entry) => [entry.label, entry.cells[0]]),
      [["wt/d", "게시 완료"], ["wt/b", "보관 필요"], ["wt/a", "미반영 변경"], ["wt/c", "확인 못 함"]]);
    assert.deepEqual(row(m, "wt/b").slice(1), ["0", "4", "61", "0"]);
    assert.match(m.evidence[0].label, /미반영 변경/);
    assert.equal(m.status, "watch");
  }
});

test("a table reaches the prompt and its names are masked like every other text", () => {
  // Assembled here so the public scan does not read the fake token as a real one.
  const secret = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
  const m = { ...metric("x"), status: "watch", breakdown: { title: "표", columns: ["모델", "값"], rows: [{ label: secret, cells: ["12"] }, { label: "opus", cells: ["34"] }] } };
  const window = { currentStart: at(now - 7 * DAY), currentEnd: at(now), previousStart: at(now - 14 * DAY) };
  const report = { generatedAt: at(now), repo: "/r", window, sections: [{ id: "ops", title: "운영", status: "watch", summary: "", warnings: [], metrics: [m] }] };
  maskReport(report);
  const prompt = buildMetricPrompt(report, "ops", "x");
  assert.match(prompt, /opus \/ 34/);
  assert.ok(!JSON.stringify(report).includes(secret) && !prompt.includes(secret));
});
