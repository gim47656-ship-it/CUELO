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
const noTokens = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: false };
/** measureRange 입력용 구간 집계. 필요한 칸만 덮어쓴다. */
const counts = (extra = {}) => ({
  turns: 0, finalizeRuns: [], requestMs: [], models: {}, tokens: { main: noTokens, child: noTokens, aux: noTokens },
  firstPass: { calls: 0, none: 0, candidates: 0, adopted: 0, byFallback: 0, unreadable: 0 },
  planHolds: { holds: 0, withSimplify: 0, resubmitted: 0, adopted: 0, noSimplify: 0, noResubmit: 0, unreadable: 0 },
  ...extra,
});
const range = (extra) => ({ counts: counts(extra), makers: 0, review: null, resolves: null, ci: null });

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
  const missing = measureRange(range({ turns: 30, tokens: { main: { requests: 3, input: 1, output: 0, cacheRead: 1, cacheWrite: 1, missing: true }, child: noTokens, aux: noTokens } }));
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
  const unrecorded = measureRange({ ...range({ turns: 25 }), makers: 25 });
  assert.deepEqual([unrecorded["tokens-main"].value, unrecorded["tokens-child"].value, unrecorded["tokens-aux"].value], [null, null, null]);
  // 검사 목록을 모르는 게시 실행은 같은 묶음인지 알 수 없어 경과 시간을 견주지 않는다.
  const unknownRuns = Array.from({ length: 25 }, (_, i) => ({ at: T0 + i, ms: 1e5, tool: "git_finalize", outcome: "ok", group: "git_finalize · 검사 기록 없음", source: "call" }));
  const measured = measureRange(range({ finalizeRuns: unknownRuns }));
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
    assert.deepEqual({ ...first.review, examples: first.review.examples.length }, { blockers: { astra: outcomes(), opus: outcomes(), otherSeats: 0 }, code: 2, repeat: 1, hold: 1, probe: 1, fixCheck: 1, retry: 1, waivers: 1, reviewers: { count: 2, medianMs: 2000, p90Ms: 3000 }, examples: 1 });
    assert.deepEqual([first.aggregate.resolves, first.aggregate.resolveFailures], [1, 1]);
    assert.deepEqual([second.review.code, second.review.repeat], [1, 0]);
  }));

const outcomes = (extra = {}) => ({ rejected: 0, upheld: 0, limit: 0, other: 0, open: 0, ...extra });
const reviewStats = (blockers) => ({ code: 0, repeat: 0, hold: 0, probe: 0, fixCheck: 0, retry: 0, waivers: 0, reviewers: null, examples: [], blockers });

test("request time and tokens per request: one definition each, unknown instead of zero", () => {
  const sample = measureRange(range({ turns: 4, requestMs: [300_000, 20_000, 40_000, 700_000, 100_000] }));
  assert.deepEqual([sample["request-time"].value, sample["request-time"].sample], [100_000, 5]);
  assert.match(sample["request-time"].note, /^p90 /);
  const none = measureRange(range());
  assert.deepEqual([none["request-time"].value, none["request-time"].sample], [null, 0]);
  const tally = (input) => ({ requests: 1, input, output: 0, cacheRead: 0, cacheWrite: 0, missing: false });
  // 하위 세션·보조 호출 묶음에 요청이 없으면 0 토큰으로 더한다.
  const total = measureRange(range({ turns: 10, tokens: { main: tally(1000), child: noTokens, aux: tally(500) } }));
  assert.deepEqual([total["tokens-request"].value, total["tokens-request"].sample], [150, 10]);
  assert.match(total["tokens-request"].note, /사람 세션 1000, 하위 세션 0, 보조 호출 500/);
  // 토큰 필드가 빠진 묶음이 하나라도 있으면 값이 없다. 요청이 0건이어도 값이 없다.
  assert.equal(measureRange(range({ turns: 10, tokens: { main: tally(1000), child: { ...tally(1), missing: true }, aux: noTokens } }))["tokens-request"].value, null);
  assert.equal(measureRange(range({ turns: 0, tokens: { main: tally(1000), child: noTokens, aux: noTokens } }))["tokens-request"].value, null);
});

test("blocking-finding rejection, Terra adoption and Simplify adoption are rates with their own sample, never a fabricated zero", () => {
  const stats = measureRange({ ...range(), review: reviewStats({ astra: outcomes({ rejected: 3, upheld: 9, limit: 4, other: 1, open: 2 }), opus: outcomes({ upheld: 5 }), otherSeats: 7 }) });
  assert.deepEqual([stats["xr-astra-reject"].value, stats["xr-astra-reject"].sample, stats["xr-astra-reject"].incidents], [0.25, 12, 3]);
  assert.match(stats["xr-astra-reject"].note, /한계 4, preexisting·platform 1, 처리 기록 없음 2, 다른 검토 모델 지적 7건/);
  assert.deepEqual([stats["xr-opus-reject"].value, stats["xr-opus-reject"].sample], [0, 5]); // 처리된 지적이 있고 기각이 0건이면 진짜 0
  const empty = measureRange({ ...range(), review: reviewStats({ astra: outcomes({ limit: 2 }), opus: outcomes(), otherSeats: 0 }) });
  assert.deepEqual([empty["xr-astra-reject"].value, empty["xr-astra-reject"].sample], [null, 0]);
  assert.equal(measureRange(range())["xr-astra-reject"].value, null); // 원장을 못 읽음
  const noData = measureRange(range({ firstPass: { calls: 3, none: 3, candidates: 0, adopted: 0, byFallback: 0, unreadable: 1 } }));
  assert.deepEqual([noData["terra-adopt"].value, noData["terra-adopt"].sample, noData["simplify-adopt"].value, noData["simplify-adopt"].sample], [null, 0, null, 0]);
  assert.match(noData["terra-adopt"].note, /호출 3건 중 후보 없음\(NONE\) 3건/);
  const terra = measureRange(range({ firstPass: { calls: 6, none: 2, candidates: 4, adopted: 1, byFallback: 1, unreadable: 0 }, planHolds: { holds: 5, withSimplify: 4, resubmitted: 2, adopted: 1, noSimplify: 1, noResubmit: 2, unreadable: 0 } }));
  assert.deepEqual([terra["terra-adopt"].value, terra["terra-adopt"].sample, terra["terra-adopt"].incidents], [0.25, 4, 3]);
  assert.deepEqual([terra["simplify-adopt"].value, terra["simplify-adopt"].sample], [0.5, 2]);
  assert.match(terra["simplify-adopt"].note, /Simplify 없음 1건.*다시 발주하지 않음 2건/);
});

test("section: rows added after freezing show unknown without touching old rows; adoption rows get worse when they fall; request time needs the same host", () => {
  const values = {
    "xr-repeat": [ratio(9, 40), ratio(8, 40)],
    "terra-adopt": [{ value: 0.2, sample: 25, incidents: 20 }, { value: 0.8, sample: 25, incidents: 5 }],
    "request-time": [{ value: 400_000, sample: 30 }, { value: 100_000, sample: 30 }],
    "xr-astra-reject": [{ value: 0.4, sample: 30, incidents: 12 }, { value: 0.1, sample: 30, incidents: 3 }],
  };
  const s = baselineSection(context(values));
  assert.equal(row(s, "terra-adopt").status, "problem"); // 반영 비율이 1/4로 떨어짐
  assert.equal(row(s, "xr-astra-reject").status, "problem");
  assert.equal(row(s, "request-time").status, "problem");
  assert.equal(row(baselineSection(context({ ...values, "terra-adopt": [{ value: 0.9, sample: 25, incidents: 2 }, { value: 0.8, sample: 25, incidents: 5 }] })), "terra-adopt").status, "ok"); // 오르는 것은 나쁘지 않다
  const env = baselineSection(context(values, { curMix: { ...mix(), host: "other-pc" } }));
  assert.equal(row(env, "request-time").status, "unknown");
  assert.match(row(env, "request-time").note, /실행 환경이 달라/);
  // 동결 기준선에 없는 행: 기준 값이 없으니 미측정이고, 현재 값은 보이며, 옛 행은 그대로다.
  const old = context({ "xr-repeat": [ratio(9, 40), ratio(8, 40)] });
  old.current.values["simplify-adopt"] = { value: 0.5, sample: 3, note: "보류 4건" };
  const section = baselineSection(old);
  const added = row(section, "simplify-adopt");
  assert.deepEqual([added.status, added.current, added.previous, added.baseline.sample], ["unknown", 0.5, null, [3, 0]]);
  assert.match(added.note, /기준선 고정 때 없던 행/);
  assert.equal(row(section, "xr-repeat").status, "ok");
  // 검토 사례 링크는 xr-* 검토 회차 행에만 붙는다.
  const withExamples = { ...context(values), reviewExamples: [{ label: "예시", sessionId: "s" }] };
  const examples = baselineSection(withExamples);
  assert.equal(row(examples, "xr-repeat").evidence.length, 1);
  assert.equal(row(examples, "xr-astra-reject").evidence.length, 0);
  assert.equal(row(examples, "terra-adopt").evidence.length, 0);
});

test("ledger: blocking findings by seat, advisory shapes, chain keys, and outcomes that arrive after the range", () =>
  withDir("baseline-blockers-", async (dir) => {
    const ts = (h) => new Date(T0 + h * H).toISOString();
    const finding = (id, reviewer, severity = "major", extra = {}) => ({ id, reviewer, severity, kind: "defect", claim: "x", file: "a.ts", why: "w", ...extra });
    const astra = "openai-codex/gpt-6.2-astra", opus = "anthropic/claude-opus-5-5";
    const rows = [
      // 체인 A(root가 저장소 경로로 같아도 체인은 previousReviewId로 가른다): Astra R1-1 철회, R1-2 fixed, R1-3 refuted, R1-4 limit, R1-5 preexisting
      { type: "cross-review", ts: ts(1), reviewId: "a1", root: "/repo", round: 1, findings: [finding("R1-1", astra), finding("R1-2", astra, "blocker"), finding("R1-3", astra), finding("R1-4", astra), finding("R1-5", astra), finding("R1-6", astra, "minor"), finding("R1-7", astra, "major", { advisory: true }), finding("R1-8", astra), finding("R1-9", "agy/gemini-4-neon-high")], advisory: { status: "ok", model: "m", findings: 1 } },
      { type: "cross-review", ts: ts(2), reviewId: "a2", previousReviewId: "a1", root: "/repo", round: 2, findings: [], verdicts: [{ id: "R1-1", verdict: "withdrawn" }, { id: "R1-2", verdict: "unresolved" }] },
      // 체인 B: 같은 지적 id를 다른 체인에서 다시 쓴다. Opus 확인, Opus 철회 뒤 fixed(철회가 우선), Opus 처리 기록 없음. advisory 배열 모양(id 문자열·객체)
      { type: "cross-review", ts: ts(3), reviewId: "b1", root: "/repo", round: 1, findings: [finding("R1-1", opus), finding("R1-2", opus), finding("R1-3", opus), finding("R1-4", opus), finding("R1-5", opus)], advisory: ["R1-4", { id: "R1-5" }] },
      { type: "cross-review", ts: ts(4), reviewId: "b2", previousReviewId: "b1", root: "/repo", round: 2, findings: [], verdicts: [{ id: "R1-1", verdict: "confirmed" }, { id: "R1-2", verdict: "withdrawn" }] },
      // 기간 밖(뒤)의 같은 지적과 기간 뒤에 오는 resolve
      { type: "cross-review", ts: ts(60), reviewId: "c1", root: "/repo", round: 1, findings: [finding("R1-1", astra)] },
      { type: "cross-review-resolve", ts: ts(30), reviewId: "a2", chain: ["a1", "a2"], resolutions: [{ id: "R1-2", status: "fixed" }, { id: "R1-3", status: "refuted" }, { id: "R1-4", status: "limit" }, { id: "R1-5", status: "preexisting" }, { id: "R1-8", status: "fixed" }], pass: true },
      { type: "cross-review-resolve", ts: ts(31), reviewId: "b2", chain: ["b1", "b2"], resolutions: [{ id: "R1-2", status: "fixed" }, { id: "R1-3", status: "limit" }], pass: true },
      { type: "cross-review-resolve", ts: ts(70), reviewId: "c1", chain: ["c1"], resolutions: [{ id: "R1-1", status: "refuted" }], pass: true },
    ];
    writeFileSync(join(dir, "routing-ledger.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
    const [first, second] = await collectLedgerRanges(dir, [{ from: T0, to: T0 + 24 * H }, { from: T0 + 24 * H, to: T0 + 72 * H }]);
    // Astra: 철회 1 + refuted 1 = 기각 2, fixed(R1-2, R1-8) = 인정 2, limit 1, preexisting 1. neon은 제외 1건.
    assert.deepEqual(first.review.blockers.astra, { rejected: 2, upheld: 2, limit: 1, other: 1, open: 0 });
    // Opus: 확인 1 + R1-2는 철회(뒤의 fixed보다 우선) → 기각 1, 인정 1, R1-3 limit 1(체인 B의 처리), R1-4·R1-5는 참고라 제외
    assert.deepEqual(first.review.blockers.opus, { rejected: 1, upheld: 1, limit: 1, other: 0, open: 0 });
    assert.equal(first.review.blockers.otherSeats, 1);
    // 기간 뒤 resolve(refuted)는 지적이 처음 나온 검토의 기간에 센다.
    assert.deepEqual(second.review.blockers.astra, { rejected: 1, upheld: 0, limit: 0, other: 0, open: 0 });
    assert.deepEqual(second.review.blockers.opus, { rejected: 0, upheld: 0, limit: 0, other: 0, open: 0 });
  }));

test("one scan counts request completion time (auto-inputs are not requests), Terra first-pass adoption and plan-hold Simplify adoption", () =>
  withDir("baseline-signals-", async (dir) => {
    const now = Date.now();
    const at = (ms) => new Date(now - ms).toISOString();
    const user = (id, ms, text) => ({ type: "message", id, timestamp: at(ms), message: { role: "user", content: [{ type: "text", text }] } });
    const assistant = (id, ms, content = []) => ({ type: "message", id, timestamp: at(ms), message: { role: "assistant", content, model: "m" } });
    // 요청 1: 4시간 전 시작, 자동 재개 입력은 경계가 아니라 같은 요청이고 마지막 어시스턴트는 5분 뒤. 요청 2: 20초. 요청 3: 응답이 없어 표본이 아니다.
    const timing = [
      { type: "session", id: "t1", timestamp: at(5 * H) },
      user("u1", 4 * H, "해줘"), assistant("a1", 4 * H - 60_000), user("u2", 4 * H - 120_000, "[자동 재개] 이어서"), assistant("a2", 4 * H - 300_000),
      user("u3", 3 * H, "다음"), assistant("a3", 3 * H - 20_000),
      user("u4", 2 * H, "응답 없는 요청"),
    ];
    writeFileSync(join(dir, "timing.jsonl"), timing.map((r) => JSON.stringify(r)).join("\n"));

    let n = 0;
    const tick = () => at(5 * H - (n += 1000) - 2 * H); // 파일 안에서 시각이 늘어난다
    const call = (id, name, args) => ({ type: "message", id: `c-${id}`, timestamp: tick(), message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } });
    const result = (id, name, text, details) => ({ type: "message", id: `r-${id}`, timestamp: tick(), message: { role: "toolResult", toolCallId: id, toolName: name, isError: false, ...(details ? { details } : {}), content: [{ type: "text", text }] } });
    const consult = `F=a; consult --model openai-codex/gpt-6.1-terra --question "First-pass review of this diff: report only real defects" --context "$(git diff -- $F)"`;
    const answer = (body) => `requested: openai-codex/gpt-6.1-terra\nresolved: openai-codex/gpt-6.1-terra\nreasoning: off\nstatus: complete\n\n${body}\n\n\n[took 2s]\n\nCommand exited with code 0`;
    const edit = (path) => ({ input: `[${path}#AB12]\nPUT 1.=1:\n+x` });
    const terra = [
      { type: "session", id: "t2", timestamp: at(5 * H) },
      // 읽은 파일을 고쳐 반영
      call("t1", "bash", { command: consult }), result("t1", "bash", answer("- **`lib/a.ts` — `foo`:** drops the last row")),
      call("e1", "edit", edit("lib/a.ts")), call("x1", "cross_review", { action: "review" }),
      // NONE
      call("t2", "bash", { command: consult }), result("t2", "bash", answer("NONE")),
      // 다른 파일만 고침 + 다음 cross_review 뒤에 지목 파일을 고친 것은 반영이 아니다
      call("t3", "bash", { command: consult }), result("t3", "bash", answer("1. `lib/b.ts:12` — wrong branch")),
      call("e2", "write", { path: "lib/c.ts", content: "x" }), call("x2", "cross_review", { action: "review" }), call("e3", "edit", edit("lib/b.ts")),
      // 파일을 못 가리는 답은 편집이 있었는지로 본다
      call("t4", "bash", { command: consult }), result("t4", "bash", answer("- the loop skips the final element")),
      call("e4", "edit", edit("lib/z.ts")),
      // 읽을 수 없는 답, 질문 문구만 인용한 명령, 1차 검토가 아닌 consult
      call("t5", "bash", { command: consult }), result("t5", "bash", "timed out"),
      call("q1", "bash", { command: `grep -n 'consult --model openai-codex/gpt-6.1-terra First-pass review' notes.md` }), result("q1", "bash", answer("- **`lib/a.ts`**")),
      call("q2", "bash", { command: `consult --model openai-codex/gpt-6.1-terra --question "hello"` }), result("q2", "bash", answer("OK")),
    ];
    writeFileSync(join(dir, "terra.jsonl"), terra.map((r) => JSON.stringify(r)).join("\n"));

    const hold = (record, simplify) => `[refused by command-guard] Not executed.\n[PlanGuard] This dispatch is held once. m drafted the plan below.\nPLAN_RECORD: ${record}\nPlan:\n1. s\n   files: a\nOverall risks: -${simplify ? "\nSimplify: drop the cache layer" : ""}`;
    const task = (id, brief) => call(id, "task", { tasks: [{ name: "n", agent: "maker", steps: [brief] }] });
    const refused = (id, text) => result(id, "task", text, { refused: { by: "command-guard" } });
    const plan = [
      { type: "session", id: "t3", timestamp: at(5 * H) },
      // 반영: 다시 발주한 브리프가 다르다
      task("h1", "TASK_TITLE: A\nwork one"), refused("h1", hold("plan-1", true)),
      task("h1b", "TASK_TITLE: A\nPLAN_RECORD: plan-1\nwork one, smaller"), result("h1b", "task", "Spawned 1 background agent"),
      // 미반영: PLAN_RECORD 줄만 붙여 그대로 다시 발주
      task("h2", "TASK_TITLE: B\nwork two"), refused("h2", hold("plan-2", true)),
      task("h2b", "TASK_TITLE: B\nPLAN_RECORD: plan-2\nwork two"), result("h2b", "task", "Spawned 1 background agent"),
      // Simplify 없는 보류, 다시 발주하지 않은 보류, 계획 보류가 아닌 다른 거절
      task("h3", "TASK_TITLE: C\nwork three"), refused("h3", hold("plan-3", false)),
      task("h4", "TASK_TITLE: D\nwork four"), refused("h4", hold("plan-4", true)),
      task("h5", "TASK_TITLE: E\nwork five"), refused("h5", "[refused by command-guard] Not executed.\n[TaskGuard] missing OWNED_PATHS"),
    ];
    writeFileSync(join(dir, "plan.jsonl"), plan.map((r) => JSON.stringify(r)).join("\n"));
    for (const f of ["timing", "terra", "plan"]) utimesSync(join(dir, `${f}.jsonl`), new Date(now), new Date(now));

    const scan = await scanSessions(dir, now, [], [], false, [{ from: now - 6 * H, to: now }]);
    const [counts_] = scan.ranges;
    assert.deepEqual([...counts_.requestMs].sort((a, b) => a - b), [20_000, 300_000]);
    assert.equal(counts_.turns, 4); // 기존 turns는 자동 입력도 센다(tokens-main 분모)
    assert.deepEqual(counts_.firstPass, { calls: 4, none: 1, candidates: 3, adopted: 2, byFallback: 1, unreadable: 1 });
    assert.deepEqual(counts_.planHolds, { holds: 4, withSimplify: 3, resubmitted: 2, adopted: 1, noSimplify: 1, noResubmit: 1, unreadable: 0 });
    const values = measureRange({ ...range(), counts: counts_ });
    assert.deepEqual([values["request-time"].value, values["request-time"].sample], [160_000, 2]);
    assert.deepEqual([values["terra-adopt"].value, values["terra-adopt"].sample], [2 / 3, 3]);
    assert.deepEqual([values["simplify-adopt"].value, values["simplify-adopt"].sample], [0.5, 2]);
  }));
