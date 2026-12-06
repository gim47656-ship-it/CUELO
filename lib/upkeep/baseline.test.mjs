import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASELINE_FILE, DEFAULT_BASELINE, baselineMetricId, baselineSection, freezeBaseline, measureRange, planBaseline, readBaselineStore, replaceBaseline,
} from "./baseline.ts";
import { applyCheckMarks } from "./collect.ts";
import { compare } from "./criteria.ts";
import { isFixableMetricId } from "./fixes.ts";
import { collectLedgerRanges } from "./ledger-aggregate.ts";
import { bundleProblems } from "./nightly-inbox.ts";
import { openProblems } from "./nightly.ts";
import { buildFullPrompt } from "./prompt.ts";
import { scanSessions } from "./sessions.ts";

const H = 3_600_000, DAY = 24 * H;
const T0 = Date.parse("2026-12-06T15:22:15Z");
const SHA = DEFAULT_BASELINE.privateSha;
const NEXT = "a".repeat(40);
const mix = (models = { "claude-opus-5-5": 0.9 }, makersPer100 = 10) => ({ host: "pc", cpus: 12, models, makersPer100 });
const ratio = (incidents, sample) => ({ value: incidents / sample, sample, incidents });

function withDir(prefix, run) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** 고정된 기준판과 그 뒤 현재 구간이 있는 맥락. `values`는 지표 키 → [현재, 기준] 값. */
function context(values, { now = T0 + 9 * DAY, baseMix = mix(), curMix = mix(), deployedCi = okCi(), frozen = true } = {}) {
  const record = { ...DEFAULT_BASELINE, ...(frozen ? { frozen: { from: new Date(T0).toISOString(), to: new Date(T0 + 2 * DAY).toISOString(), end: "next-deploy", frozenAt: new Date(T0 + 2 * DAY).toISOString(), definition: "v1", mix: baseMix, values: {} } } : {}) };
  const plan = planBaseline(record, [{ revision: SHA, at: T0 }, { revision: NEXT, at: T0 + 2 * DAY }], now);
  const pick = (i) => Object.fromEntries(Object.entries(values).map(([key, pair]) => [key, pair[i]]));
  return {
    plan,
    base: { values: pick(1), mix: baseMix },
    current: plan.current ? { values: pick(0), mix: curMix, runs: [] } : null,
    deployedCi,
    currentVersion: "0.10.447",
    reviewExamples: [],
    warnings: [],
  };
}
const okCi = () => [{ workflowName: "비공개 CI", status: "completed", conclusion: "success", headSha: SHA }, { workflowName: "공개 CI", status: "completed", conclusion: "success", headSha: "57306568" }];
const row = (section, key) => section.metrics.find((m) => m.id === baselineMetricId(key));

test("plan: baseline runs from the baseline READY to the next deploy (or 7 days), and the current window never overlaps it", () => {
  const ready = [{ revision: "0".repeat(40), at: T0 - DAY }, { revision: SHA, at: T0 }, { revision: NEXT, at: T0 + 2 * DAY }];
  const live = planBaseline({ ...DEFAULT_BASELINE }, ready, T0 + DAY);
  assert.deepEqual([live.window, live.complete, live.current], [{ from: T0, to: T0 + 2 * DAY, end: "next-deploy" }, false, null]);
  const later = planBaseline({ ...DEFAULT_BASELINE }, ready, T0 + 3 * DAY);
  assert.deepEqual(later.current, { from: T0 + 2 * DAY, to: T0 + 3 * DAY });
  const long = planBaseline({ ...DEFAULT_BASELINE }, ready.slice(0, 2), T0 + 20 * DAY);
  assert.deepEqual([long.window.to, long.window.end, long.current.from], [T0 + 7 * DAY, "seven-days", T0 + 13 * DAY]);
  assert.equal(planBaseline({ ...DEFAULT_BASELINE }, [{ revision: NEXT, at: T0 }], T0 + DAY).window, null);
});

test("similar to the baseline is normal", () => {
  const s = baselineSection(context({ "xr-repeat": [ratio(9, 40), ratio(8, 40)], "tokens-main": [{ value: 1100, sample: 30 }, { value: 1000, sample: 30 }] }));
  assert.equal(row(s, "xr-repeat").status, "ok");
  assert.equal(row(s, "tokens-main").status, "ok");
  assert.equal(row(s, "ci").status, "ok");
});

test("cumulative drift that each weekly comparison misses is caught against the fixed baseline", () => {
  // 주마다 22% 안팎씩만 오르면 직전 7일 비교는 늘 정상이다.
  const weeks = [0.1, 0.122, 0.149, 0.182, 0.222];
  for (let i = 1; i < weeks.length; i++) assert.equal(compare(weeks[i], weeks[i - 1], 40, 40, "higher", [Math.round(weeks[i] * 40), Math.round(weeks[i - 1] * 40)]), "ok");
  const s = baselineSection(context({ "xr-hold": [{ value: 0.222, sample: 45, incidents: 10 }, { value: 0.1, sample: 40, incidents: 4 }] }));
  assert.equal(row(s, "xr-hold").status, "problem");
  assert.equal(s.status, "problem");
});

test("thin baselines, missing records, unfinished baselines and in-flight CI are never shown as normal", () => {
  const thin = baselineSection(context({ "xr-repeat": [ratio(9, 40), ratio(1, 5)] }));
  assert.equal(row(thin, "xr-repeat").status, "unknown");
  assert.match(row(thin, "xr-repeat").note, /기준선 부족/);
  const missing = measureRange({ counts: { turns: 30, finalizeRuns: [], tokens: { main: { requests: 3, input: 1, output: 0, cacheRead: 1, cacheWrite: 1, missing: true }, child: { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: false }, aux: { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: false } }, models: {} }, makers: 0, review: null, resolves: null, ci: null });
  assert.deepEqual([missing["tokens-main"].value, missing["tokens-child"].value, missing["xr-repeat"].value, missing.ci.value], [null, null, null, null]);
  const pending = baselineSection(context({ "xr-repeat": [ratio(9, 40), ratio(8, 40)] }, { frozen: false, now: T0 + DAY }));
  assert.ok(pending.metrics.filter((m) => m.id !== baselineMetricId("ci")).every((m) => m.status === "unknown"));
  assert.match(row(pending, "xr-repeat").note, /기준선 수집 중/);
  const running = baselineSection(context({}, { deployedCi: [{ ...okCi()[0] }, { workflowName: "공개 CI", status: "in_progress", conclusion: "" }] }));
  assert.equal(row(running, "ci").status, "unknown");
  assert.equal(row(baselineSection(context({}, { deployedCi: null })), "ci").status, "unknown");
  assert.equal(row(baselineSection(context({}, { deployedCi: [okCi()[0]] })), "ci").status, "unknown");
  // 확정된 CI 실패는 표본과 관계없이 문제다.
  const failed = baselineSection(context({}, { deployedCi: [{ ...okCi()[0], conclusion: "failure" }, okCi()[1]] }));
  assert.equal(row(failed, "ci").status, "problem");
  // 요청·Maker 결과는 있는데 토큰이 기록된 응답이 없으면 0이 아니라 미측정이다.
  const empty = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: false };
  const unrecorded = measureRange({ counts: { turns: 25, finalizeRuns: [], tokens: { main: empty, child: empty, aux: empty }, models: {} }, makers: 25, review: null, resolves: null, ci: null });
  assert.deepEqual([unrecorded["tokens-main"].value, unrecorded["tokens-child"].value, unrecorded["tokens-aux"].value], [null, null, null]);
  // 검사 목록을 모르는 게시 실행은 같은 묶음인지 알 수 없어 경과 시간을 견주지 않는다.
  const unknownRuns = Array.from({ length: 25 }, (_, i) => ({ at: T0 + i, ms: 1e5, tool: "git_finalize", outcome: "ok", group: "git_finalize · 검사 기록 없음", source: "call" }));
  const measured = measureRange({ counts: { turns: 0, finalizeRuns: unknownRuns, tokens: { main: empty, child: empty, aux: empty }, models: {} }, makers: 0, review: null, resolves: null, ci: null });
  assert.deepEqual(measured["finalize-time"].groups, {});
  const unknownGroup = { "git_finalize · 검사 기록 없음": { medianMs: 3e5, count: 25 } };
  const blind = baselineSection(context({ "finalize-time": [{ value: null, sample: 25, groups: unknownGroup }, { value: null, sample: 25, groups: { "git_finalize · 검사 기록 없음": { medianMs: 1e5, count: 25 } } }] }));
  assert.equal(row(blind, "finalize-time").status, "unknown");
});

test("a composition change is shown as a cause candidate and capped at watch; the same rise without it is a problem", () => {
  const values = { "tokens-main": [{ value: 2500, sample: 40 }, { value: 1000, sample: 40 }] };
  const same = baselineSection(context(values));
  assert.equal(row(same, "tokens-main").status, "problem");
  const shifted = baselineSection(context(values, { curMix: mix({ "claude-opus-5-5": 0.4, "gpt-6.1-sol": 0.5 }) }));
  assert.equal(row(shifted, "tokens-main").status, "watch");
  assert.ok(row(shifted, "tokens-main").baseline.conditions.some((line) => line.includes("모델 구성 바뀜")));
  // 실행 환경이 다르면 게시 시간은 견주지 않는다.
  const runs = { "finalize-time": [{ value: null, sample: 30, groups: { g: { medianMs: 400_000, count: 30 } } }, { value: null, sample: 30, groups: { g: { medianMs: 150_000, count: 30 } } }] };
  assert.equal(row(baselineSection(context(runs)), "finalize-time").status, "problem");
  assert.equal(row(baselineSection(context(runs, { curMix: { ...mix(), host: "office" } })), "finalize-time").status, "unknown");
});

test("freezing writes once; repeated reports, restarts, later deploys and time do not move the baseline", () =>
  withDir("baseline-freeze-", (dir) => {
    const ready = [{ revision: SHA, at: T0 }, { revision: NEXT, at: T0 + 2 * DAY }];
    const plan = planBaseline(readBaselineStore(dir).current, ready, T0 + 3 * DAY);
    const values = { "xr-repeat": ratio(8, 40) };
    const first = freezeBaseline(dir, plan, values, mix(), T0 + 3 * DAY);
    assert.ok(first?.frozen);
    const saved = readFileSync(join(dir, BASELINE_FILE), "utf8");
    // 같은 계획으로 다시 고정하려 해도(반복 조회·동시 요청) 파일은 그대로다.
    assert.equal(freezeBaseline(dir, plan, { "xr-repeat": ratio(30, 40) }, mix(), T0 + 3 * DAY + H), null);
    assert.equal(readFileSync(join(dir, BASELINE_FILE), "utf8"), saved);
    // 30일 뒤, 배포가 더 있어도 저장한 구간을 그대로 쓴다.
    const stored = readBaselineStore(dir).current;
    const later = planBaseline(stored, [...ready, { revision: "b".repeat(40), at: T0 + 10 * DAY }], T0 + 30 * DAY);
    assert.deepEqual(later.window, { from: T0, to: T0 + 2 * DAY, end: "next-deploy" });
    assert.deepEqual(stored.frozen.values, values);
    const twice = [0, 1].map(() => JSON.stringify(baselineSection({ ...context({}), plan: later, base: { values: stored.frozen.values, mix: stored.frozen.mix } })));
    assert.equal(twice[0], twice[1]);
  }));

test("fix and check marks neither change the baseline nor hide an unresolved deterioration", () => {
  assert.equal(isFixableMetricId(baselineMetricId("xr-hold")), false);
  const s = baselineSection(context({ "xr-hold": [{ value: 0.3, sample: 40, incidents: 12 }, { value: 0.1, sample: 40, incidents: 4 }] }));
  const id = baselineMetricId("xr-hold");
  applyCheckMarks([s], { [id]: { at: new Date(T0).toISOString(), note: "봤음" } });
  assert.ok(row(s, "xr-hold").check);
  assert.equal(row(s, "xr-hold").status, "problem");
  assert.equal(s.status, "problem");
});

test("a baseline alarm alone does not start nightly auto-fix work", () => {
  const s = baselineSection(context({ "xr-hold": [{ value: 0.3, sample: 40, incidents: 12 }, { value: 0.1, sample: 40, incidents: 4 }] }));
  const report = { generatedAt: new Date(T0 + 9 * DAY).toISOString(), window: { currentStart: new Date(T0 + 2 * DAY).toISOString(), currentEnd: new Date(T0 + 9 * DAY).toISOString(), previousStart: new Date(T0 - 5 * DAY).toISOString() }, scannedFiles: 0, scanMs: 0, repoCwd: null, sections: [s] };
  assert.equal(s.status, "problem");
  assert.deepEqual(openProblems(report), []);
  assert.deepEqual(bundleProblems(report), []);
  assert.doesNotMatch(buildFullPrompt(report), /HOLD로 끝난/);
});

test("baseline replacement needs a reason and a deployed revision, and keeps the previous baseline with the reason", () =>
  withDir("baseline-replace-", (dir) => {
    const ready = [{ revision: SHA, at: T0 }, { revision: NEXT, at: T0 + 2 * DAY }];
    assert.throws(() => replaceBaseline(dir, { version: "0.10.447", privateSha: NEXT, publicSha: null, reason: " " }, ready, new Date(T0 + 3 * DAY)), /사유/);
    assert.throws(() => replaceBaseline(dir, { version: "0.10.448", privateSha: "c".repeat(40), publicSha: null, reason: "새 기준" }, ready, new Date(T0 + 3 * DAY)), /배포 기록/);
    const store = replaceBaseline(dir, { version: "0.10.447", privateSha: NEXT, publicSha: null, reason: "447 안정화 뒤 기준 교체" }, ready, new Date(T0 + 3 * DAY));
    assert.equal(store.current.version, "0.10.447");
    assert.deepEqual([store.history.length, store.history[0].record.version, store.history[0].reason], [1, "0.10.446", "447 안정화 뒤 기준 교체"]);
  }));

test("one session scan counts range tokens by scope and finalize jobs by real elapsed time, not summed check time", () =>
  withDir("baseline-scan-", async (dir) => {
    const now = Date.now();
    const at = (ms) => new Date(now - ms).toISOString();
    const usage = { input: 10, output: 5, cacheRead: 100, cacheWrite: 20, cost: { total: 0.1 } };
    const job = (label, durationMs, details) => ({ jobId: "git-finalize", type: "eval", status: "completed", label, durationMs, toolResultDetails: details });
    const checks = [{ name: "harness-core", seconds: 146, reused: false }, { name: "harness-extensions", seconds: 138, reused: false }];
    const lines = [
      { type: "session", id: "s1", timestamp: at(5 * H) },
      { type: "message", id: "u", timestamp: at(4 * H), message: { role: "user", content: [{ type: "text", text: "해줘" }] } },
      { type: "message", id: "a", timestamp: at(4 * H), message: { role: "assistant", content: [], usage, model: "m" } },
      { type: "model_usage", id: "mu", timestamp: at(4 * H), purpose: "translate", usage },
      { type: "custom_message", id: "j1", customType: "async-result", timestamp: at(3 * H), content: "done", details: { jobs: [job("git_finalize /repo: msg", 153_199, { ok: true, stage: "complete", finalizeChecks: { checks } })] } },
      { type: "custom_message", id: "j2", customType: "async-result", timestamp: at(2 * H), content: "done", details: { jobs: [job("git_finalize /repo: msg", 90_000, { ok: false, stage: "finalize-checks" })] } },
      // 동기 게시: 성공 1건(5분)과 검토 게이트에서 실행 전에 거절된 1건(게시 실행이 아니다)
      { type: "message", id: "c1", timestamp: at(90 * 60_000), message: { role: "assistant", content: [{ type: "toolCall", id: "g1", name: "git_finalize", arguments: {} }] } },
      { type: "message", id: "r1", timestamp: at(85 * 60_000), message: { role: "toolResult", toolCallId: "g1", toolName: "git_finalize", isError: false, content: [{ type: "text", text: "Committed and pushed" }] } },
      { type: "message", id: "c2", timestamp: at(80 * 60_000), message: { role: "assistant", content: [{ type: "toolCall", id: "g2", name: "git_finalize", arguments: {} }] } },
      { type: "message", id: "r2", timestamp: at(79 * 60_000), message: { role: "toolResult", toolCallId: "g2", toolName: "git_finalize", isError: true, content: [{ type: "text", text: "git_finalize failed at cross-review: cross-family review required before this commit" }] } },
      { type: "message", id: "old", timestamp: at(30 * H), message: { role: "assistant", content: [], usage, model: "m" } },
    ].map((row) => JSON.stringify(row)).join("\n");
    writeFileSync(join(dir, "s1.jsonl"), lines);
    utimesSync(join(dir, "s1.jsonl"), new Date(now), new Date(now));
    const scan = await scanSessions(dir, now, [], [], false, [{ from: now - 6 * H, to: now }]);
    const [range] = scan.ranges;
    assert.deepEqual(range.tokens.main, { requests: 1, input: 10, output: 5, cacheRead: 100, cacheWrite: 20, missing: false });
    assert.equal(range.tokens.aux.requests, 1);
    assert.equal(range.tokens.child.requests, 0);
    assert.deepEqual(range.finalizeRuns.map((r) => [r.source, r.outcome, r.ms, r.group]), [
      ["job", "ok", 153_199, "git_finalize · 로컬 · harness-core+harness-extensions"],
      ["job", "blocked", 90_000, "git_finalize · 검사 기록 없음"],
      ["call", "ok", 300_000, "git_finalize · 검사 기록 없음"],
    ]);
    const values = measureRange({ counts: range, makers: 0, review: null, resolves: null, ci: null });
    assert.deepEqual(values["finalize-blocked"], { value: 1 / 3, sample: 3, incidents: 1, note: "결과별 ok 2, blocked 1" });
    assert.equal(values["finalize-time"].groups["git_finalize · 로컬 · harness-core+harness-extensions"].medianMs, 153_199);
  }));

test("one ledger read splits review rounds from probes, fix checks and retries per range", () =>
  withDir("baseline-ledger-", async (dir) => {
    const ts = (h) => new Date(T0 + h * H).toISOString();
    const rows = [
      { type: "cross-review", ts: ts(1), reviewId: "r1", sessionId: "s", round: 1, passable: true, reviewers: [{ family: "openai", elapsedMs: 1000 }] },
      { type: "cross-review", ts: ts(2), reviewId: "r2", sessionId: "s", round: 2, passable: false, reviewers: [{ family: "anthropic", elapsedMs: 3000 }] },
      { type: "cross-review", ts: ts(3), reviewId: "r3", round: 2, probeResults: [{ findingId: "x" }], reviewers: [] },
      { type: "cross-review", ts: ts(4), reviewId: "r4", round: 3, verifyFixes: { submissions: [] }, reviewers: [] },
      { type: "cross-review", ts: ts(5), reviewId: "r5", round: 2, attempt: { parent: "r2" }, reviewers: [] },
      { type: "cross-review-resolve", ts: ts(6), pass: false },
      { type: "cross-review-waiver", ts: ts(7), reason: "자유 문장" },
      { type: "cross-review", ts: ts(50), reviewId: "r6", round: 1, passable: true, reviewers: [] },
    ];
    writeFileSync(join(dir, "routing-ledger.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
    const [first, second] = await collectLedgerRanges(dir, [{ from: T0, to: T0 + 24 * H }, { from: T0 + 24 * H, to: T0 + 72 * H }]);
    assert.deepEqual({ ...first.review, examples: first.review.examples.length }, { code: 2, repeat: 1, hold: 1, probe: 1, fixCheck: 1, retry: 1, waivers: 1, reviewers: { count: 2, medianMs: 2000, p90Ms: 3000 }, examples: 1 });
    assert.deepEqual([first.aggregate.resolves, first.aggregate.resolveFailures], [1, 1]);
    assert.deepEqual([second.review.code, second.review.repeat], [1, 0]);
  }));
