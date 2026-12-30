import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskSecrets, scanSessions } from "./sessions.ts";
import { costSection, deployMetrics, makerMetrics, maskReport } from "./collect.ts";
import { pendingDeployFiles } from "./deploy.ts";
import { execFileSync } from "node:child_process";

const lines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n");

function withDir(prefix, run) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("a forked copy of the same calls and failure is counted once", () =>
  withDir("upkeep-dedupe-", async (dir) => {
    const now = Date.now(), timestamp = new Date(now - 1000).toISOString();
    const body = lines([
      { type: "session", id: "one", timestamp },
      { type: "message", id: "a", timestamp, message: { role: "assistant", content: [{ type: "toolCall", id: "call", name: "edit" }] } },
      { type: "message", id: "b", timestamp, message: { role: "toolResult", toolCallId: "call", isError: true, content: [{ text: "failure" }] } },
    ]);
    for (const name of ["a.jsonl", "b.jsonl"]) {
      writeFileSync(join(dir, name), body);
      utimesSync(join(dir, name), new Date(now), new Date(now));
    }
    const { windows } = await scanSessions(dir, now);
    assert.equal(windows[0].calls, 1);
    assert.equal(windows[0].errors, 1);
  }));

test("notices stored as custom_message are counted", () =>
  withDir("upkeep-custom-", async (dir) => {
    const now = Date.now(), timestamp = new Date(now - 1000).toISOString();
    writeFileSync(join(dir, "s.jsonl"), lines([
      { type: "session", id: "s", timestamp },
      ...["todo-nudge", "mid-run-todo-nudge"].map((customType, i) => ({ type: "custom_message", id: String(i), customType, timestamp })),
    ]));
    const { windows } = await scanSessions(dir, now);
    assert.equal(windows[0].nudges, 2);
  }));

test("slow-gap evidence lists the longest waits first", () =>
  withDir("upkeep-gaps-", async (dir) => {
    const now = Date.now();
    const base = now - 120_000;
    const at = (ms) => new Date(base + ms).toISOString();
    const rows = [{ type: "session", id: "s", timestamp: at(0) }];
    // 도구 결과 뒤 25초, 45초를 기다린 두 번의 다음 요청
    for (const [i, start, wait] of [[1, 0, 25_000], [2, 30_000, 45_000]]) {
      rows.push({ type: "message", id: `r${i}`, timestamp: at(start), message: { role: "toolResult", toolCallId: "x" } });
      rows.push({ type: "message", id: `a${i}`, timestamp: at(start + wait), message: { role: "assistant", timestamp: base + start + wait, content: [] } });
    }
    writeFileSync(join(dir, "s.jsonl"), lines(rows));
    const { evidence } = await scanSessions(dir, now);
    assert.deepEqual(evidence["slow-gaps"].map((e) => e.label), ["도구 결과 뒤 45초 대기", "도구 결과 뒤 25초 대기"]);
  }));

test("a wait for new input after a tool result is not a slow gap", () =>
  withDir("upkeep-input-gaps-", async (dir) => {
    const now = Date.now();
    const base = now - 3_600_000;
    const at = (ms) => new Date(base + ms).toISOString();
    const result = (id, ms, toolName) => ({ type: "message", id, timestamp: at(ms), message: { role: "toolResult", toolCallId: id, toolName } });
    const reply = (id, ms) => ({ type: "message", id, timestamp: at(ms), message: { role: "assistant", timestamp: base + ms, content: [] } });
    const cut = (id, ms) => ({ type: "message", id, timestamp: at(ms), message: { role: "assistant", timestamp: base + ms, stopReason: "aborted", usage: { input: 0, cacheRead: 0, cacheWrite: 0 }, content: [] } });
    writeFileSync(join(dir, "s.jsonl"), lines([
      { type: "session", id: "s", timestamp: at(0) },
      // yield로 끝난 child를 10분 뒤 부모 메시지가 다시 깨운다
      result("r1", 0, "yield"),
      { type: "custom_message", id: "i1", customType: "irc:incoming", content: "<irc>", timestamp: at(600_000) },
      reply("a1", 600_100),
      // 멈춘 실행 뒤 사용자가 5분 뒤 다시 말한다
      result("r2", 700_000, "bash"),
      { type: "message", id: "u2", timestamp: at(1_000_000), message: { role: "user", content: "다시" } },
      reply("a2", 1_000_100),
      // 백그라운드 결과를 기다린다
      result("r3", 1_100_000, "task"),
      { type: "custom_message", id: "j3", customType: "async-result", content: "", timestamp: at(1_400_000) },
      reply("a3", 1_400_050),
      // 세션이 닫혔다가 다시 열린다
      result("r4", 1_500_000, "bash"),
      { type: "custom", id: "x4", customType: "session_exit", timestamp: at(1_800_000) },
      reply("a4", 1_900_000),
      // 자동 압축이 끼어 압축 모델 호출 시간이 흘렀다. 압축은 「컨텍스트 압축」 행이 따로 센다.
      result("r6", 1_910_000, "read"),
      { type: "compaction", id: "c6", summary: "요약", timestamp: at(1_980_000) },
      reply("a6", 1_985_000),
      // 새 입력 없이 도구 결과 뒤 30초를 기다린 진짜 지연
      result("r5", 2_000_000, "bash"),
      reply("a5", 2_030_000),
      // 재시작 drain이 토큰 없이 요청을 끊었다. 그 응답의 시각은 요청 시작이 아니라 끊긴 시각이다.
      result("r7", 2_100_000, "bash"),
      cut("a7", 2_190_000),
      { type: "custom", id: "x7", customType: "session_exit", timestamp: at(2_193_000) },
      // 사용자가 직접 멈춘 끊김은 계속 센다.
      result("r8", 2_300_000, "bash"),
      cut("a8", 2_340_000),
      { type: "message", id: "u8", timestamp: at(2_350_000), message: { role: "user", content: "멈춰" } },
      // 출력 도중 재시작에 끊긴 응답은 요청 시작 시각을 남기므로 센다.
      result("r9", 2_400_000, "bash"),
      { ...cut("a9", 2_425_000), message: { role: "assistant", timestamp: base + 2_425_000, stopReason: "aborted", usage: { input: 10 }, content: [] } },
      { type: "custom", id: "x9", customType: "session_exit", timestamp: at(2_440_000) },
    ]));
    const { windows, evidence } = await scanSessions(dir, now);
    assert.deepEqual(windows[0].gaps, [30_000, 40_000, 25_000]);
    assert.deepEqual(evidence["slow-gaps"].map((e) => e.label), ["도구 결과 뒤 40초 대기", "도구 결과 뒤 30초 대기", "도구 결과 뒤 25초 대기"]);
  }));

test("credential-shaped values are masked but their names stay", () => {
  // Built at runtime so the public mirror's token-shape scan does not flag this fake value.
  const githubToken = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("_");
  const cases = [
    ["SECRET_KEY=abcdefgh123", "abcdefgh123"],
    ["auth_token: Bearer abcXYZ123secret", "abcXYZ123secret"],
    ['{"client_secret":"abcdEFGH1234"}', "abcdEFGH1234"],
    [`token ${githubToken}`, githubToken],
  ];
  for (const [text, secret] of cases) assert.ok(!maskSecrets(text).includes(secret), maskSecrets(text));
  assert.match(maskSecrets("SECRET_KEY=abcdefgh123"), /^SECRET_KEY=/);
});

test("hyphenated key names and quoted values with spaces are masked", () => {
  assert.equal(maskSecrets("x-api-key: abcd1234efgh5678"), "x-api-key: [가림]");
  assert.equal(maskSecrets('password: "correct horse battery staple" next'), "password: [가림] next");
  assert.equal(maskSecrets('TOKEN="abc def'), "TOKEN=[가림]");
});

test("a fork that continues a copied call still counts its new failure", () =>
  withDir("upkeep-fork-", async (dir) => {
    const now = Date.now(), timestamp = new Date(now - 5000).toISOString();
    const call = { type: "message", id: "a", timestamp, message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "edit" }] } };
    writeFileSync(join(dir, "a.jsonl"), lines([{ type: "session", id: "orig", timestamp }, call]));
    writeFileSync(join(dir, "b.jsonl"), lines([
      { type: "session", id: "fork", timestamp }, call,
      { type: "message", id: "r", timestamp, message: { role: "toolResult", toolCallId: "c1", isError: true, content: [{ text: "failure" }] } },
    ]));
    const { windows } = await scanSessions(dir, now);
    assert.equal(windows[0].calls, 1);
    assert.equal(windows[0].errors, 1);
  }));

test("Maker results arriving as async-result notices carry name, duration and partial status", () =>
  withDir("upkeep-async-", async (dir) => {
    const now = Date.now(), timestamp = new Date(now - 5000).toISOString();
    const notice = (id, duration, status) => ({
      type: "custom_message", id: `n-${id}`, customType: "async-result", timestamp,
      content: `<system-notice>\n<task-result id="${id}" agent="maker" status="completed" duration="${duration}">\n\n<output>\n{\n  "status": "${status}",\n  "summary": "x"\n}`,
    });
    writeFileSync(join(dir, "s.jsonl"), lines([{ type: "session", id: "S", timestamp }, notice("Collector", "11m6s", "partial"), notice("Screen", "2m19s", "completed")]));
    const { makerResults } = await scanSessions(dir, now);
    assert.deepEqual(makerResults.map((r) => [r.sessionId, r.name, r.durationSec, r.partial]), [["S", "Collector", 666, true], ["S", "Screen", 139, false]]);
  }));

const ledger = (dir, rows) => writeFileSync(join(dir, "routing-ledger.jsonl"), lines(rows));
const result = (name, ago, durationSec, partial = false, sessionId = "S") => ({ sessionId, name, timestamp: new Date(Date.now() - ago).toISOString(), durationSec, partial });

test("a partial Maker counts as an early exit even when it ran long, attributed to its dispatch model", () =>
  withDir("upkeep-maker-", async (dir) => {
    ledger(dir, [
      { type: "dispatch", name: "Collector", assignmentId: "S#call#0", chosenModel: "openai-codex/gpt-6.1-terra:auto" },
      { type: "dispatch", name: "Screen", assignmentId: "S#call#1", chosenModel: "anthropic/claude-opus-5-5:auto" },
      // 결과 알림과 같은 결과의 원장 행은 두 번 세지 않는다.
      { type: "outcome", agentId: "Collector", sessionId: "S", assignmentId: "S#call#0", ts: new Date(Date.now() - 5000).toISOString(), durationSec: 666 },
    ]);
    const { exits: metric } = await makerMetrics(dir, Date.now(), [], [result("Collector", 5000, 666, true), result("Screen", 5000, 1380)]);
    assert.equal(metric.current, 1);
    assert.deepEqual(metric.evidence.map((e) => e.label), ["Collector partial로 종료 (666초) · gpt-6.1-terra"]);
    assert.match(metric.note, /gpt-6.1-terra 1\/1, claude-opus-5-5 0\/1/);
    assert.equal(metric.status, "ok");
  }));

test("two partial exits of one model in the last week are reported; a short normal finish is not an exit", () =>
  withDir("upkeep-maker2-", async (dir) => {
    ledger(dir, ["A", "B", "C"].map((name, i) => ({ type: "dispatch", name, assignmentId: `S#c#${i}`, chosenModel: "openai-codex/gpt-6.1-sol:auto" })));
    const one = await makerMetrics(dir, Date.now(), [], [result("A", 5000, 53, true), result("C", 7000, 20)]);
    assert.equal(one.exits.current, 1);
    assert.equal(one.exits.status, "ok");
    const two = await makerMetrics(dir, Date.now(), [], [result("A", 5000, 53, true), result("B", 6000, 900, true)]);
    assert.equal(two.exits.status, "watch");
  }));

test("a partial the parent directed is not an early exit; a self-stopped partial still is (2026-12-02 decision)", () =>
  withDir("upkeep-maker-directed-", async (dir) => {
    ledger(dir, ["A", "B", "C"].map((name, i) => ({ type: "dispatch", name, assignmentId: `S#c#${i}`, chosenModel: "openai-codex/gpt-6.1-sol:auto" })));
    const directed = { ...result("A", 5000, 53, true), directed: true };
    const { exits } = await makerMetrics(dir, Date.now(), [], [directed, result("B", 6000, 900, true), result("C", 7000, 20)]);
    assert.equal(exits.current, 1);
    assert.deepEqual(exits.evidence.map((e) => e.label), ["B partial로 종료 (900초) · gpt-6.1-sol"]);
    assert.match(exits.note, /gpt-6.1-sol 1\/3/);
    assert.equal(exits.status, "ok");
  }));

test("partial results with no dispatch row are not treated as one model", () =>
  withDir("upkeep-maker-unknown-", async (dir) => {
    ledger(dir, [{ type: "dispatch", name: "Other", assignmentId: "S#c#0", chosenModel: "openai-codex/gpt-6.1-sol:auto" }]);
    const { exits: metric } = await makerMetrics(dir, Date.now(), [], [result("A", 5000, 53, true), result("B", 6000, 900, true)]);
    assert.equal(metric.current, 2);
    assert.equal(metric.status, "ok");
  }));

test("one partial against none the week before is below the incident floor, not a rate alarm", () =>
  withDir("upkeep-maker-floor-", async (dir) => {
    // 11-13 보고서: 최근 7일 1/109, 직전 7일 0/95. 직전 0건이면 배수가 무한대라 한 건으로 「문제」가 됐다.
    const names = Array.from({ length: 50 }, (_, i) => `M${i}`);
    ledger(dir, names.map((name, i) => ({ type: "dispatch", name, assignmentId: `S#c#${i}`, chosenModel: "hive/deepseek-ai/deepseek-v4.1-flash-1017" })));
    const recent = names.slice(0, 25).map((name, i) => result(name, 5000, 60, i === 0));
    const older = names.slice(25).map((name) => result(name, 9 * 86_400_000, 60));
    const one = await makerMetrics(dir, Date.now(), [], [...recent, ...older]);
    assert.equal(one.exits.current, 1);
    assert.equal(one.exits.previous, 0);
    assert.equal(one.exits.status, "ok");
    assert.match(one.exits.criterion, /큰 쪽 partial이 5건 이상일 때만/);
    // 큰 쪽이 하한에 닿으면 비율 비교가 그대로 판정한다(서로 다른 모델이라 모델별 2회 기준은 닿지 않는다).
    ledger(dir, names.map((name, i) => ({ type: "dispatch", name, assignmentId: `S#c#${i}`, chosenModel: `openai-codex/m${i}` })));
    const five = await makerMetrics(dir, Date.now(), [], [...names.slice(0, 25).map((name, i) => result(name, 5000, 60, i < 5)), ...older]);
    assert.equal(five.exits.status, "problem");
  }));

test("rework notes count only latest in-window reasons, without exposing text or changing verdict rates", () =>
  withDir("upkeep-reasons-", async (dir) => {
    const now = Date.now();
    const row = (attemptId, reason, days = 1, verdict = "rework") => ({
      type: "verdict", attemptId, verdict, reason, ts: new Date(now - days * 86_400_000).toISOString(),
    });
    ledger(dir, [
      row("a", "구현 오류 private-marker"), row("a", "timeout", 2),
      row("b", "delivery failure"), row("c", "timeout or bug"), row("d", undefined),
      row("e", "corrected a data loss after shutdown"), row("f", "unclear defect"),
      row("g", "회귀", 2), row("g", "handoff", 1, "accepted"), row("h", "bug", 1, "held"),
      row("i", "regression", 9), row("j", "인계 실패", 10), row("k", "시간 초과", 8),
      row("l", { reason: "bug" }, 8), row("m", "other", 11), row("n", "bug", 15),
    ]);
    const { verdicts, samples } = await makerMetrics(dir, now, [], []);
    assert.match(verdicts.note, /최근 7일 1\/6\/1, 직전 7일 0\/5\/0건/);
    assert.match(verdicts.note, /구현\/실행 또는 인계\/미분류\): 최근 7일 2\/1\/3, 직전 7일 1\/2\/2건/);
    assert.doesNotMatch(JSON.stringify(verdicts), /private-marker|delivery failure/);
    assert.equal(verdicts.current, 6 / 7);
    assert.equal(verdicts.previous, 1);
    assert.equal(samples.verdicts, 7);
    assert.equal(verdicts.evidence.length, 6);
    const before = await makerMetrics(dir, now, [], [], { includes: (time) => time < now - 1.5 * 86_400_000, label: "고침 전" });
    assert.match(before.verdicts.note, /고침 전 1\/1\/0, 직전 7일 1\/2\/2건/);
  }));

test("three reworks against none the week before are below the incident floor, not a rate alarm", () =>
  withDir("upkeep-verdict-floor-", async (dir) => {
    // 11-14 보고서: 최근 7일 rework 3/57, 직전 7일 0/49. 직전 0건이면 배수가 무한대라 세 건으로 「문제」가 됐다.
    const verdict = (i, verdict, ago) => ({ type: "verdict", verdict, attemptId: `S#c#${i}#a1`, sessionId: "S", name: `M${i}`, ts: new Date(Date.now() - ago).toISOString() });
    const rows = (reworks) => [
      ...Array.from({ length: 30 }, (_, i) => verdict(i, i < reworks ? "rework" : "accepted", 5000)),
      ...Array.from({ length: 30 }, (_, i) => verdict(100 + i, "accepted", 9 * 86_400_000)),
    ];
    ledger(dir, rows(3));
    const three = await makerMetrics(dir, Date.now(), [], []);
    assert.equal(three.verdicts.current, 0.1);
    assert.equal(three.verdicts.previous, 0);
    assert.equal(three.verdicts.status, "ok");
    assert.match(three.verdicts.criterion, /큰 쪽 rework가 5건 이상일 때만/);
    ledger(dir, rows(5));
    const five = await makerMetrics(dir, Date.now(), [], []);
    assert.equal(five.verdicts.status, "problem");
  }));

test("malformed ledger rows are skipped instead of failing the report", () =>
  withDir("upkeep-maker-malformed-", async (dir) => {
    writeFileSync(join(dir, "routing-ledger.jsonl"), [
      "null",
      JSON.stringify({ type: "dispatch", name: "A", assignmentId: 5, chosenModel: "openai-codex/gpt-6.1-terra" }),
      JSON.stringify({ type: "dispatch", name: "A", assignmentId: "S#c#0", chosenModel: "openai-codex/gpt-6.1-sol" }),
      JSON.stringify({ type: "verdict", verdict: "rework", ts: { toString: 1 } }),
    ].join("\n"));
    const { exits: metric, warning } = await makerMetrics(dir, Date.now(), [], [result("A", 5000, 53, true)]);
    assert.equal(warning, undefined);
    assert.deepEqual(metric.evidence.map((e) => e.label), ["A partial로 종료 (53초) · gpt-6.1-sol"]);
  }));

test("results older than seven days count as the previous week", () =>
  withDir("upkeep-maker3-", async (dir) => {
    ledger(dir, [{ type: "dispatch", name: "A", assignmentId: "S#c#0", chosenModel: "openai-codex/gpt-6.1-sol" }]);
    const { exits: metric } = await makerMetrics(dir, Date.now(), [], [result("A", 1000, 40, true), result("A", 9 * 86_400_000, 30, true)]);
    assert.equal(metric.current, 1);
    assert.equal(metric.previous, 1);
  }));

test("a missing or unparsable ledger leaves the metric unmeasured with a warning", () =>
  withDir("upkeep-noledger-", async (dir) => {
    mkdirSync(join(dir, "empty"));
    const missing = await makerMetrics(join(dir, "empty"), Date.now(), [], []);
    assert.equal(missing.exits.status, "unknown");
    assert.ok(missing.warning);
    writeFileSync(join(dir, "routing-ledger.jsonl"), "not json\n{broken");
    const broken = await makerMetrics(dir, Date.now(), [], []);
    assert.equal(broken.exits.current, null);
    assert.equal(broken.exits.status, "unknown");
    assert.ok(broken.warning);
  }));

function window(purposes, turns = 100) {
  const rewrites = Object.fromEntries(["first", "compaction", "prompt", "model", "credential", "expired", "prefix"].map((c) => [c, { count: 0, cost: 0 }]));
  return { turns, calls: 0, errors: 0, rejects: 0, compactions: 0, nudges: 0, recalls: 0, emptyRecalls: 0, gated: 0, nearGate: 0, recallCalls: 0,
    exportFailures: 0, complaints: 0, cost: 0, missingCost: false, apiKeyCalls: 0, apiKeyCost: 0, cacheWriteCost: 0, rewrites, deployRewrites: { count: 0, cost: 0 },
    gaps: [], purposes, models: {}, errorsBySignature: {} };
}
const usage = (cost, input = 100, write = 0, calls = 20) => ({ cost, input, write, calls, subscription: 0, unknownAuth: 0, missingCost: false, missingCache: false, providers: [] });
const costRows = (current, previous, turns = [100, 100]) => {
  const scan = { windows: [window(current, turns[0]), window(previous, turns[1])], scannedFiles: 0, warnings: [], evidence: {}, topSessions: { "purpose:new": [{ sessionId: "s1", sessionPath: "/p", cost: 3 }] }, makerResults: [] };
  return Object.fromEntries(costSection(scan, []).metrics.map((m) => [m.id, m]));
};

test("cost rows: under the floor is ok, a new key is not judged, a recorded zero is compared", () => {
  const rows = costRows({ tiny: usage(0.5), new: usage(3), zero: usage(3) }, { tiny: usage(0.1), zero: usage(0) });
  assert.equal(rows["purpose:tiny"].status, "ok");
  assert.match(rows["purpose:tiny"].note, /\$1 미만/);
  assert.equal(rows["purpose:new"].status, "unknown");
  assert.match(rows["purpose:new"].note, /직전 7일 기록 없음/);
  assert.deepEqual(rows["purpose:new"].evidence.map((e) => e.label), ["세션 비용 $3.00"]);
  assert.equal(rows["purpose:zero"].status, "problem");
});

test("cost rows are not judged while either week has fewer than 20 calls", () => {
  const rows = costRows({ few: usage(4.25, 100, 0, 210) }, { few: usage(0.2, 100, 0, 14) });
  assert.equal(rows["purpose:few"].status, "unknown");
  assert.match(rows["purpose:few"].note, /호출 210 \/ 14건/);
  assert.match(rows["purpose:few"].note, /20건 미만/);
  const enough = costRows({ few: usage(4.25, 100, 0, 210) }, { few: usage(0.2, 100, 0, 20) });
  assert.equal(enough["purpose:few"].status, "problem");
});

test("cost rows compare per 100 requests, so more work at the same unit cost is ok", () => {
  const rows = costRows({ busy: usage(30) }, { busy: usage(15) }, [200, 100]);
  assert.equal(rows["purpose:busy"].label, "보조 호출 busy (청구분, 요청 100건당)");
  assert.equal(rows["purpose:busy"].current, 15);
  assert.equal(rows["purpose:busy"].previous, 15);
  assert.equal(rows["purpose:busy"].status, "ok");
  assert.equal(costRows({ busy: usage(30) }, { busy: usage(15) })["purpose:busy"].status, "problem");
});

test("subscription, Hive and unknown-auth cost is counted per key from provider and credentialKind", () =>
  withDir("upkeep-subscription-", async (dir) => {
    const timestamp = new Date(Date.now() - 5000).toISOString();
    const used = (id, provider, cost, credentialKind) => ({
      type: "model_usage", id, timestamp, purpose: "review", provider, usage: { input: 1, cacheRead: 0, cacheWrite: 0, cost: { total: cost }, ...(credentialKind ? { credentialKind } : {}) },
    });
    writeFileSync(join(dir, "s.jsonl"), lines([
      { type: "session", id: "S", timestamp },
      used("u1", "openai-codex", 2), used("u2", "anthropic", 3, "oauth"), used("u3", "anthropic", 5), used("u4", "anthropic", 7, "api_key"), used("u5", "hive", 11),
      used("u6", "aistudio", 13),
    ]));
    const { windows } = await scanSessions(dir, Date.now());
    const row = windows[0].purposes.review;
    assert.deepEqual([row.calls, row.cost, row.subscription, row.unknownAuth], [6, 41, 29, 5]);
    const note = costRows({ review: row }, { review: row })["purpose:review"].note;
    assert.match(note, /OAuth\(구독\)과 Hive 사용분 \$29\.00/);
    assert.match(note, /구독인지 알 수 없어 청구분에 둡니다/);
  }));

test("cost-per-turn keeps small billed increases visible without alerting below $1", () => {
  const report = (cost, overrides = {}) => {
    const current = { ...window({ find: usage(cost) }), models: { sub: { ...usage(32), subscription: 32 } }, cost: 32 + cost, ...overrides };
    const previous = { ...window({ find: usage(0.121) }), cost: 0.121 };
    return costSection({ windows: [current, previous], topSessions: {}, evidence: {} }, []).metrics.find(m => m.id === "cost-per-turn");
  };
  const small = report(0.4026);
  assert.equal(small.status, "ok");
  assert.ok(Math.abs(small.current - 0.004026) < 1e-10);
  assert.match(small.note, /find .*0\.2816/);
  assert.equal(report(0.999).status, "ok");
  assert.equal(report(1).status, "problem");
  assert.equal(report(0.5, { missingCost: true }).status, "unknown");
  assert.equal(report(0.5, { turns: 19 }).status, "unknown");
});

test("cost-per-turn evidence ranks sessions by billed cost, not by subscription-heavy total cost", () =>
  withDir("upkeep-billed-evidence-", async (dir) => {
    const timestamp = new Date(Date.now() - 5000).toISOString();
    const reply = (id, provider, cost, credentialKind) => ({
      type: "message", id, timestamp,
      message: { role: "assistant", provider, model: "m", content: [], usage: { input: 1, cacheRead: 0, cacheWrite: 0, cost: { total: cost }, ...(credentialKind ? { credentialKind } : {}) } },
    });
    writeFileSync(join(dir, "oauth.jsonl"), lines([{ type: "session", id: "O", timestamp }, reply("o1", "anthropic", 90, "oauth"), reply("o2", "openai-codex", 9)]));
    writeFileSync(join(dir, "billed.jsonl"), lines([{ type: "session", id: "B", timestamp }, reply("b1", "anthropic", 3), reply("b2", "google-vertex", 2), reply("b3", "anthropic", 50, "oauth"), reply("b4", "hive", 40)]));
    const scan = await scanSessions(dir, Date.now());
    assert.deepEqual(scan.topSessions.billed.map((row) => [row.sessionId, row.cost]), [["B", 5]]);
  }));

test("cost rows judge only the billed share: a subscription-only rise stays ok, a billed rise is still judged", () => {
  const sub = (cost, subscription) => ({ ...usage(cost), subscription });
  const rows = costRows({ oauth: sub(30, 30), mixed: sub(7.5, 7.4), billed: sub(30, 10) }, { oauth: sub(10, 10), mixed: sub(2, 1.9), billed: sub(10, 0) });
  assert.equal(rows["purpose:oauth"].status, "ok");
  assert.equal(rows["purpose:oauth"].current, 0);
  assert.match(rows["purpose:oauth"].note, /청구분이 \$1 미만/);
  assert.equal(rows["purpose:mixed"].status, "ok");
  assert.equal(rows["purpose:billed"].current, 20);
  assert.equal(rows["purpose:billed"].status, "problem");
});

test("cost rows beyond the top 12 fold into one total", () => {
  const current = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`p${i}`, usage(20 - i)]));
  const rows = costRows(current, current);
  assert.equal(Object.keys(rows).filter((id) => id.startsWith("purpose:")).length, 12);
  assert.equal(rows["cost-other"].current, 7 + 8);
  assert.equal(rows["cost-other"].label, "그 밖의 2개 합계 (요청 100건당)");
});

test("a purpose row also judges its cache-write share at or above $1 and says which part set the status", () => {
  const rows = costRows(
    { big: usage(5, 100, 30), low: usage(5, 100, 5), cheap: usage(0.5, 100, 50), "user-input-translation": usage(0.2, 100, 60) },
    { big: usage(5, 100, 10), low: usage(5, 100, 5), cheap: usage(0.5, 100, 50), "user-input-translation": usage(0.2, 100, 1) },
  );
  assert.equal(rows["purpose:big"].status, "problem");
  assert.match(rows["purpose:big"].note, /캐시 쓰기 비율 30\.0% \/ 10\.0%\. 상태는 캐시 쓰기 비율 기준으로 정했습니다\./);
  assert.equal(rows["purpose:low"].status, "ok");
  assert.equal(rows["purpose:cheap"].status, "ok");
  assert.equal(rows["purpose:user-input-translation"].status, "ok");
  assert.match(rows["purpose:user-input-translation"].note, /수정 전 51\.5%/);
  assert.equal(Object.keys(rows).some((id) => id.includes("-cache:")), false);
});

test("a new row with no previous calls and fewer than 20 calls folds into the other total", () => {
  const rows = costRows({ fresh: usage(4, 100, 0, 19), grown: usage(4, 100, 0, 20), old: usage(4, 100, 0, 3) }, { old: usage(4, 100, 0, 30) });
  assert.equal(rows["purpose:fresh"], undefined);
  assert.ok(rows["purpose:grown"]);
  assert.ok(rows["purpose:old"]);
  assert.equal(rows["cost-other"].note, "보조 호출 fresh");
});

test("report masking reaches ids and session paths", () => {
  const report = { sections: [{ id: "cost", title: "", status: "ok", summary: "", warnings: [], metrics: [{
    id: "purpose:API_KEY=upkeepvalue123", label: "API_KEY=upkeepvalue123", unit: "usd", current: 1, previous: 1, status: "ok", criterion: "",
    evidence: [{ label: "x", sessionPath: "/tmp/TOKEN=pathvalue456/s.jsonl" }],
  }] }] };
  maskReport(report);
  const text = JSON.stringify(report);
  assert.ok(!text.includes("upkeepvalue123") && !text.includes("pathvalue456"), text);
});

function deployRepo(repo) {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  return { git, commit };
}

test("a HEAD ahead of the deploy only by records is ok; a runtime change is watch; an uncompared deploy is unknown", () =>
  withDir("upkeep-deploy-", async (repo) => {
    const { git, commit } = deployRepo(repo);
    const deployed = commit({ "lib/a.ts": "1" });
    const recordsOnly = commit({
      "HANDOFF.md": "h", "doc/history/x.md": "x", "Tools/CUELO_Setup/HANDOFF.md": "h",
      "Tools/OMP_Global_Config/memory-sync/memories.jsonl": "{}",
    });
    const state = (head, diff) => ({ deployed, head, pending: diff?.pending ?? null, records: diff?.records ?? 0, offPc: diff?.offPc ?? 0, ci: null, warnings: [] });
    const recordDiff = await pendingDeployFiles(repo, deployed, recordsOnly);
    assert.deepEqual(recordDiff, { pending: [], records: 4, offPc: 0 });
    assert.equal(deployMetrics(state(recordsOnly, recordDiff), Date.now())[0].status, "ok");
    // 폰에만 설치되는 브리지 코드는 PC 배포 대상이 아니다(11-01 f6f957a0 → 0c5ccfb0 오탐).
    const phoneOnly = commit({ "Tools/CUELO_Phone_Bridge/adapter/index.ts": "p", "Tools/CUELO_Phone_Bridge/doc/history/z.md": "z" });
    const phoneDiff = await pendingDeployFiles(repo, deployed, phoneOnly);
    assert.deepEqual(phoneDiff, { pending: [], records: 5, offPc: 1 });
    const phoneMetric = deployMetrics(state(phoneOnly, phoneDiff), Date.now())[0];
    assert.equal(phoneMetric.status, "ok");
    assert.match(phoneMetric.evidence[0].label, /PC 배포 밖 1개/);
    const runtime = commit({ "lib/a.ts": "2", "doc/history/y.md": "y" });
    const runtimeDiff = await pendingDeployFiles(repo, deployed, runtime);
    assert.deepEqual(runtimeDiff, { pending: ["lib/a.ts"], records: 6, offPc: 1 });
    const watched = deployMetrics(state(runtime, runtimeDiff), Date.now())[0];
    assert.equal(watched.status, "watch");
    assert.match(watched.evidence[0].label, /배포 필요 1개: lib\/a\.ts/);
    assert.equal(await pendingDeployFiles(repo, "0123456789abcdef0123456789abcdef01234567", runtime), null);
    const uncompared = deployMetrics(state(runtime, null), Date.now())[0];
    assert.equal(uncompared.status, "unknown");
    assert.equal(uncompared.current, null);
    // 배포가 HEAD보다 앞서면(개발 사본이 아직 따라오지 않음) 배포 쪽에만 있는 변경은 배포할 것이 아니다(11-14 cd63268f / 배포 cdd39f70 오탐).
    const behind = await pendingDeployFiles(repo, runtime, deployed);
    assert.deepEqual(behind, { pending: [], records: 0, offPc: 0 });
    assert.equal(deployMetrics(state(deployed, behind), Date.now())[0].status, "ok");
    // git이 따옴표로 감싸는 한글 경로도 기록으로 읽고, lib→doc 이동은 사라진 런타임 파일을 남긴다.
    git("config", "core.quotePath", "true");
    git("config", "diff.renames", "true");
    const korean = commit({ "doc/history/검토.md": "k", "팀/HANDOFF.md": "h" });
    assert.deepEqual(await pendingDeployFiles(repo, runtime, korean), { pending: [], records: 2, offPc: 0 });
    execFileSync("git", ["-C", repo, "mv", "lib/a.ts", "doc/a.ts"]);
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "move");
    assert.deepEqual(await pendingDeployFiles(repo, korean, git("rev-parse", "HEAD")), { pending: ["lib/a.ts"], records: 1, offPc: 0 });
  }));

test("cloud deploy compares the installed app separately from the profile and keeps real pending changes", () =>
  withDir("upkeep-public-release-", async (repo) => {
    const { git, commit } = deployRepo(repo);
    const asset = "public/한글 [1].js";
    const deployed = commit({ "old.js": "old", [asset]: "first" });
    const release = commit({ [asset]: "corrected" });
    const app = { repo, revision: release };
    const metric = (head, diff) => deployMetrics({ deployed, head, publicRevision: release, pending: null, ...diff }, Date.now())[0];
    const same = await pendingDeployFiles(repo, deployed, release, app);
    assert.deepEqual(same, { pending: [], records: 0, offPc: 0 });
    assert.equal(metric(release, same).status, "ok");
    assert.match(metric(release, same).evidence[0].label, new RegExp(`프로필 ${deployed.slice(0, 12)} / 앱 ${release.slice(0, 12)}`));
    assert.deepEqual((await pendingDeployFiles(repo, deployed, release)).pending, [asset]);

    git("update-index", "--chmod=+x", "--", asset);
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "mode");
    assert.deepEqual((await pendingDeployFiles(repo, deployed, git("rev-parse", "HEAD"), app)).pending, [asset]);
    git("update-index", "--chmod=-x", "--", asset);
    git("rm", "-q", "old.js");
    const head = commit({ "Tools/profile.ts": "not installed by the app", "new.ts": "other content" });
    const delta = await pendingDeployFiles(repo, deployed, head, app);
    assert.deepEqual(delta.pending, ["Tools/profile.ts", "new.ts", "old.js"]);
    assert.equal(metric(head, delta).status, "watch");
    assert.deepEqual((await pendingDeployFiles(repo, deployed, head, { repo, revision: head })).pending, ["Tools/profile.ts", "old.js"]);
    const missing = await pendingDeployFiles(repo, deployed, head, { repo, revision: "a".repeat(40) });
    assert.equal(metric(head, missing).status, "unknown");
  }));
