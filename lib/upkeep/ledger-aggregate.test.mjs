import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectLedgerAggregate } from "./ledger-aggregate.ts";
import { buildNightlyExport, planInboxRun, readNightlyInbox } from "./nightly-inbox.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixture-report.json", import.meta.url), "utf8"));
const NOW = new Date("2026-11-08T00:00:00.000Z");
const ago = (h) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const SECRET = "SECRET-REASON-TEXT /home/user/private";
const row = (o) => JSON.stringify(o);

function ledger(lines) {
  const dir = mkdtempSync(join(tmpdir(), "ledger-agg-"));
  writeFileSync(join(dir, "routing-ledger.jsonl"), lines.join("\n"));
  return dir;
}

test("ledger aggregate counts verdict gaps, latest verdicts, reviewer latency, superseded chains; ignores free text and out-of-window rows", async () => {
  const dir = ledger([
    row({ type: "outcome", ts: ago(5), sessionId: "S", attemptId: "a1", agentId: "A", status: "completed" }),
    row({ type: "outcome", ts: ago(5), sessionId: "S", attemptId: "a2", agentId: "B", status: "completed" }),
    row({ type: "outcome", ts: ago(5), sessionId: "S", attemptId: "a3", agentId: "C", status: "failed" }),
    row({ type: "outcome", ts: ago(5), sessionId: "S", attemptId: "a4", agentId: "D", status: "completed" }),
    row({ type: "verdict", ts: ago(4), sessionId: "S", attemptId: "a1", agentId: "A", verdict: "rework", reason: SECRET }),
    row({ type: "verdict", ts: ago(3), sessionId: "S", attemptId: "a1", agentId: "A", verdict: "accepted", reason: SECRET }),
    row({ type: "verdict", ts: ago(3), sessionId: "S", attemptId: "a2", agentId: "B", verdict: "Held up!" }),
    row({ type: "verdict", ts: ago(3), sessionId: "S", attemptId: "a3", agentId: "C", verdict: "held" }),
    // boundary: exactly 7 days ago is inside, one ms earlier and a future row are outside
    row({ type: "outcome", ts: new Date(NOW.getTime() - 7 * 86_400_000).toISOString(), sessionId: "S", attemptId: "edge", agentId: "E", status: "completed" }),
    row({ type: "outcome", ts: new Date(NOW.getTime() - 7 * 86_400_000 - 1).toISOString(), sessionId: "S", attemptId: "old", agentId: "F", status: "completed" }),
    row({ type: "outcome", ts: new Date(NOW.getTime() + 1000).toISOString(), sessionId: "S", attemptId: "future", agentId: "G", status: "completed" }),
    row({ type: "cross-review", ts: ago(2), reviewId: "r1", reviewers: [{ family: "openai", elapsedMs: 1000 }, { family: "anthropic", elapsedMs: 4000 }, { family: "openai", elapsedMs: 3000 }, { family: "openai", elapsedMs: "x" }], supersedes: [{ reviewId: "q", reason: SECRET }, { reviewId: "z", reason: SECRET }] }),
    row({ type: "cross-review", ts: ago(2), reviewId: "r2", reviewers: [{ family: "openai", elapsedMs: 5000 }] }),
    // an unknown verdict value and an unknown reviewer family are folded into "other", never exported verbatim
    row({ type: "outcome", ts: ago(5), sessionId: "S", attemptId: "a5", agentId: "H", status: "completed" }),
    row({ type: "verdict", ts: ago(3), sessionId: "S", attemptId: "a5", agentId: "H", verdict: "privatecase" }),
    row({ type: "cross-review", ts: ago(2), reviewId: "r3", reviewers: [{ family: "privatecase", elapsedMs: 9000 }] }),
    "{not json", "[1]", "",
  ]);
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.equal(agg.malformed, 2);
    assert.equal(agg.completedAttempts, 5); // a1 a2 a4 a5 edge
    assert.equal(agg.withoutVerdict, 2); // a4, edge
    assert.deepEqual(agg.verdicts, { accepted: 1, other: 2, held: 1 });
    assert.equal(agg.limitSwitches, null);
    assert.deepEqual(agg.reviewSlots, [
      { slot: "anthropic", count: 1, medianMs: 4000, p90Ms: 4000 },
      { slot: "openai", count: 3, medianMs: 3000, p90Ms: 5000 },
      { slot: "other", count: 1, medianMs: 9000, p90Ms: 9000 },
    ]);
    assert.equal(agg.supersededChains, 2);
    assert.ok(!JSON.stringify(agg).includes("SECRET") && !JSON.stringify(agg).includes("privatecase"));
    const bundle = buildNightlyExport({ source: "home", now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {}, ledgerAggregate: agg });
    assert.ok(bundle.ledgerAggregate && !JSON.stringify(bundle).includes("privatecase"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("legacy verdict does not cover a later retry; outcomes identified by agent and attempt number count; unreadable timestamps are malformed; unknown parsed names fold into other", async () => {
  const dir = ledger([
    row({ type: "outcome", ts: ago(6), sessionId: "S", agentId: "A", attempt: 1, status: "completed" }),
    row({ type: "verdict", ts: ago(5), sessionId: "S", agentId: "A", verdict: "rework" }),
    row({ type: "outcome", ts: ago(5), sessionId: "S", agentId: "A", attempt: 2, attemptId: "", status: "completed" }), // same timestamp as the verdict, recorded after it; empty attemptId
    row({ type: "outcome", ts: "not-a-date", attemptId: "z", status: "completed" }),
  ]);
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual([agg.completedAttempts, agg.withoutVerdict, agg.malformed], [2, 1, 1]);
    const zero = { ...agg, verdicts: { other: 1, privatecase: 2 }, reviewSlots: [{ slot: "other", count: 3, medianMs: 1, p90Ms: 1 }, { slot: "privatecase", count: 2, medianMs: 1, p90Ms: 2 }] };
    const parsed = buildNightlyExport({ source: "home", now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {}, ledgerAggregate: zero }).ledgerAggregate;
    assert.deepEqual(parsed.verdicts, { other: 3 });
    assert.deepEqual(parsed.reviewSlots, [{ slot: "other", count: 5, medianMs: 1, p90Ms: 2 }]);
    const dup = { ...agg, reviewSlots: [{ slot: "other", count: 1, medianMs: 1, p90Ms: 1 }, { slot: "other", count: 1, medianMs: 1, p90Ms: 1 }] };
    assert.equal(buildNightlyExport({ source: "home", now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {}, ledgerAggregate: dup }).ledgerAggregate, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("empty ledger is zeros; missing ledger is unobserved and the bundle still builds and renders", async () => {
  const empty = ledger([""]);
  const none = mkdtempSync(join(tmpdir(), "ledger-agg-none-"));
  const inbox = mkdtempSync(join(tmpdir(), "ledger-agg-inbox-"));
  try {
    const zero = await collectLedgerAggregate(empty, NOW.getTime());
    assert.deepEqual([zero.completedAttempts, zero.withoutVerdict, zero.verdicts, zero.reviewSlots, zero.supersededChains, zero.malformed], [0, 0, {}, [], 0, 0]);
    assert.equal(await collectLedgerAggregate(none, NOW.getTime()), null);
    const mk = (source, ledgerAggregate) => buildNightlyExport({ source, now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {}, ledgerAggregate });
    const withData = mk("home", zero);
    const bad = { ...JSON.parse(JSON.stringify(zero)), withoutVerdict: 5 };
    assert.ok(withData.ledgerAggregate);
    assert.equal(mk("miss", null).ledgerAggregate, undefined);
    assert.equal(mk("bad", bad).ledgerAggregate, undefined);
    for (const b of [withData, mk("miss", null)]) writeFileSync(join(inbox, `${b.source}.json`), JSON.stringify(b));
    const { bundles } = readNightlyInbox(inbox, NOW);
    const prompt = planInboxRun(bundles, { date: "2026-11-07", sessionId: "p", worktree: "/w", startedAt: ago(24), regressionReviewDate: "2026-11-06", sources: {} }, NOW, [], "/r", "/o", { status: "ok", repo: "x/y", issues: [], partial: false }).prompt;
    const block = (s) => { const i = prompt.indexOf(`# ${s}\n`); return prompt.slice(i, prompt.indexOf("\n# ", i + 1)); };
    assert.match(block("home"), /## 라우팅 원장 집계[\s\S]*끝난\(completed\) Maker 시도 0건 중 판정 없음 0건[\s\S]*검토 기록 없음/);
    assert.match(block("miss"), /## 라우팅 원장 집계[\s\S]*원장 집계가 없습니다[\s\S]*미측정/);
  } finally { for (const d of [empty, none, inbox]) rmSync(d, { recursive: true, force: true }); }
});

test("a verdict for one attempt does not hide a missing verdict of another attempt of the same agent; agent-only legacy verdicts still count", async () => {
  const dir = ledger([
    row({ type: "outcome", ts: ago(5), sessionId: "S", attemptId: "a1", agentId: "A", status: "completed" }),
    row({ type: "outcome", ts: ago(5), sessionId: "S", attemptId: "a2", agentId: "A", status: "completed" }),
    row({ type: "verdict", ts: ago(3), sessionId: "S", attemptId: "a1", agentId: "A", verdict: "accepted" }),
    // legacy verdict row: no attempt id, joined by session and agent name
    row({ type: "outcome", ts: ago(5), sessionId: "S", attemptId: "b1", agentId: "B", status: "completed" }),
    row({ type: "verdict", ts: ago(3), sessionId: "S", agentId: "B", verdict: "rework" }),
  ]);
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.equal(agg.completedAttempts, 3);
    assert.equal(agg.withoutVerdict, 1); // a2
    assert.deepEqual(agg.verdicts, { accepted: 1, rework: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("attempt identity: verdict and completion match across explicit id and attempt number; '#' in names cannot collide", async () => {
  const dir = ledger([
    row({ type: "outcome", ts: ago(5), sessionId: "S", agentId: "A", attempt: 2, status: "completed" }),
    row({ type: "verdict", ts: ago(3), sessionId: "S", agentId: "A", attempt: 2, attemptId: "retry-uuid", verdict: "rework" }),
    row({ type: "outcome", ts: ago(5), sessionId: "S#X", agentId: "A", attempt: 1, status: "completed" }),
    row({ type: "outcome", ts: ago(5), sessionId: "S", agentId: "X#A", attempt: 1, status: "completed" }),
  ]);
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual([agg.completedAttempts, agg.withoutVerdict, agg.verdicts], [3, 2, { rework: 1 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const rowOf = (o) => row({ ts: ago(2), sessionId: "s", agentId: "a", ...o });
const outcome = (n) => ({ type: "outcome", status: "completed", assignmentId: "common", attemptId: `id${n}`, attempt: n });
const exportOf = (agg) => buildNightlyExport({ source: "home", now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {}, ledgerAggregate: agg }).ledgerAggregate;

test("V3: two completed outcomes with different attempt ids under one assignment are two attempts", async () => {
  const dir = ledger([outcome(1), { ...outcome(1), type: "verdict", verdict: "held" }, outcome(2)].map(rowOf));
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual([agg.completedAttempts, agg.withoutVerdict, agg.verdicts], [2, 1, { held: 1 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V4: one attempt-less legacy verdict covers at most one completed attempt (the latest before it)", async () => {
  const bare = (n) => ({ type: "outcome", status: "completed", attempt: n });
  const dir = ledger([bare(1), bare(2), { type: "verdict", verdict: "accepted" }].map(rowOf));
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual([agg.completedAttempts, agg.withoutVerdict, agg.verdicts], [2, 1, { accepted: 1 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V5: a review id is counted once (reviews, latency, superseded chains)", async () => {
  const rev = { type: "cross-review", reviewId: "r", reviewers: [{ family: "openai", elapsedMs: 120 }], supersedes: [{ reviewId: "old" }] };
  const dir = ledger([rev, rev].map(rowOf));
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual([agg.supersededChains, agg.reviewSlots], [1, [{ slot: "openai", count: 1, medianMs: 120, p90Ms: 120 }]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V6: absurd or non-finite durations are dropped (bound 24 h) without losing other counts", async () => {
  const dir = ledger([{ type: "cross-review", reviewId: "r", reviewers: [{ family: "openai", elapsedMs: 1e308 }, { family: "openai", elapsedMs: 1e308 }, { family: "anthropic", elapsedMs: 86_400_001 }, { family: "anthropic", elapsedMs: 86_400_000 }], supersedes: [{ reviewId: "x" }] }, outcome(1)].map(rowOf));
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual(agg.reviewSlots, [{ slot: "anthropic", count: 1, medianMs: 86_400_000, p90Ms: 86_400_000 }]);
    assert.deepEqual([agg.completedAttempts, agg.supersededChains], [1, 1]);
    assert.ok(exportOf(agg));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V7: folded sums beyond the safe integer range are rejected instead of emitted inexactly", async () => {
  const dir = ledger([""]);
  try {
    const base = await collectLedgerAggregate(dir, NOW.getTime());
    assert.equal(exportOf({ ...base, verdicts: { x: Number.MAX_SAFE_INTEGER, y: 2 } }), undefined);
    assert.equal(exportOf({ ...base, reviewSlots: [{ slot: "x", count: Number.MAX_SAFE_INTEGER, medianMs: 1, p90Ms: 1 }, { slot: "y", count: 2, medianMs: 1, p90Ms: 1 }] }), undefined);
    assert.ok(exportOf({ ...base, verdicts: { x: 3, y: 2 } }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resolve failures and ownership-outside reports are counted in the window; older bundles without them read as unmeasured, impossible counts as malformed", async () => {
  const dir = ledger([
    row({ type: "cross-review-resolve", ts: ago(3), reviewId: "r1", pass: false, open: [SECRET] }),
    row({ type: "cross-review-resolve", ts: ago(2), reviewId: "r1", pass: true }),
    row({ type: "cross-review-resolve", ts: ago(24 * 8), reviewId: "r0", pass: false }),
  ]);
  const noReports = ledger([""]);
  const inbox = mkdtempSync(join(tmpdir(), "ledger-agg-inbox-"));
  writeFileSync(join(dir, "ownership-outside.jsonl"), [row({ ts: ago(1), sessionId: "S", outside: [SECRET] }), row({ ts: ago(24 * 9) })].join("\n"));
  // 기간에 넣을 수 없는 줄(깨진 JSON, 시각 없음)이나 ENOENT가 아닌 읽기 실패(파일 자리에 디렉터리)는 0이 아니라 미측정이다.
  const torn = ledger([""]), noTime = ledger([""]), oddTime = ledger([""]), isDir = ledger([""]);
  writeFileSync(join(torn, "ownership-outside.jsonl"), `${row({ ts: ago(1) })}\n{"ts":"${ago(1)}`);
  writeFileSync(join(noTime, "ownership-outside.jsonl"), row({ outside: ["x"] }));
  writeFileSync(join(oddTime, "ownership-outside.jsonl"), row({ ts: ["2000-01-01"] }));
  mkdirSync(join(isDir, "ownership-outside.jsonl"));
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual([agg.resolves, agg.resolveFailures, agg.ownershipOutside], [2, 1, 1]);
    assert.ok(!JSON.stringify(agg).includes("SECRET"));
    // 보고가 한 번도 없으면 파일이 없다: 0건이다.
    assert.equal((await collectLedgerAggregate(noReports, NOW.getTime())).ownershipOutside, 0);
    for (const d of [torn, noTime, oddTime, isDir]) assert.equal((await collectLedgerAggregate(d, NOW.getTime())).ownershipOutside, null);
    const mk = (source, ledgerAggregate) => buildNightlyExport({ source, now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {}, ledgerAggregate });
    const older = { ...agg };
    for (const key of ["resolves", "resolveFailures", "ownershipOutside"]) delete older[key];
    assert.equal(mk("bad", { ...agg, resolveFailures: 3 }).ledgerAggregate, undefined);
    for (const b of [mk("home", agg), mk("older", older), mk("unread", { ...agg, ownershipOutside: null })]) writeFileSync(join(inbox, `${b.source}.json`), JSON.stringify(b));
    const { bundles } = readNightlyInbox(inbox, NOW);
    const prompt = planInboxRun(bundles, { date: "2026-11-07", sessionId: "p", worktree: "/w", startedAt: ago(24), regressionReviewDate: "2026-11-06", sources: {} }, NOW, [], "/r", "/o", { status: "ok", repo: "x/y", issues: [], partial: false }).prompt;
    const block = (s) => { const i = prompt.indexOf(`# ${s}\n`); return prompt.slice(i, prompt.indexOf("\n# ", i + 1)); };
    assert.match(block("home"), /검토 resolve 2건 중 통과 못 함\(pass:false\) 1건\. 소유 경로 밖 변경 보고\(ownership-outside\): 1건/);
    assert.match(block("older"), /검토 resolve와 소유 밖 보고: 이 묶음에는 없어 미측정/);
    assert.match(block("unread"), /소유 경로 밖 변경 보고\(ownership-outside\): 파일이나 줄을 읽지 못해 미측정/);
  } finally { for (const d of [dir, noReports, torn, noTime, oddTime, isDir, inbox]) rmSync(d, { recursive: true, force: true }); }
});

test('maintenance notes use first-round targets and the last passing snapshot only', async () => {
  const note = { severity: 'minor', basis: 'defect', file: 'a' };
  const files = blob => [{ path: 'a', blob }, { path: 'b', blob: 'same' }];
  const review = { type: 'cross-review', ts: ago(5), reviewId: 'one', round: 1, files: files('before'), findings: [note, { ...note, file: 'b' }, { ...note, outsideChange: 'pre-existing' }, { ...note, basis: 'request' }] };
  const pass = { type: 'cross-review-resolve', reviewId: 'two', chain: ['one', 'two'], pass: true };
  const dir = ledger([review, review, { ...review, round: 2, reviewId: 'two' }, { ...review, reviewId: 'open' },
    { ...pass, ts: ago(3), files: files('before') }, { ...pass, ts: ago(2), files: files('after') }, { ...pass, pass: false, ts: ago(1), files: files('before') }].map(row));
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual(agg.maintenanceMinor, { total: 4, addressedBeforePass: 1, tasteBlockingCount: null });
  } finally { rmSync(dir, { recursive: true }); }
});

test('maintenance counts late passes but excludes duplicates and notes mixed with blockers on the same file', async () => {
  const files = blob => ['a', 'b', 'c', 'd'].map(path => ({ path, blob }));
  const first = { type: 'cross-review', round: 1, ts: ago(1), reviewId: 'first', root: '/repo', files: files('old'), findings: [
    ...files('old').map(({ path }) => ({ severity: 'minor', basis: 'defect', file: path })),
    { severity: 'minor', basis: 'defect', file: 'c', duplicateOf: 'original' },
    { severity: 'major', file: './a' }, { severity: 'blocker', file: '/repo/b' },
    { severity: 'major', file: 'c', notBlocking: 'advisory' }, { severity: 'blocker', file: 'd', outsideChange: 'pre-existing' },
  ] };
  const pass = { type: 'cross-review-resolve', reviewId: 'first', files: files('new'), pass: true };
  const dir = ledger([first, { ...first, reviewId: 'late', ts: ago(-1) }, { ...first, reviewId: 'open' },
    { ...pass, ts: ago(-2) }, { ...pass, reviewId: 'open', ts: ago(2) }].map(row));
  try {
    const agg = await collectLedgerAggregate(dir, NOW.getTime());
    assert.deepEqual(agg.maintenanceMinor, { total: 4, addressedBeforePass: 2, tasteBlockingCount: null });
  } finally { rmSync(dir, { recursive: true }); }
});
