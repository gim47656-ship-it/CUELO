import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSessionRuns } from "../cross-review";
import { runGate, runResolve, runReview, spawnExec, type SessionRun } from "../lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";

const check = "bash check.sh && git diff --check";
const alternate = "git status --short";
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const signal = new AbortController().signal;

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "check-failure-")));
  roots.push(dir);
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const put = (path: string, content: string) => writeFileSync(join(cwd, path), content);
  put("a.ts", "export const a = 1;\n");
  put("contract.txt", "original input\n");
  const origin = Math.ceil(Math.max(...["a.ts", "contract.txt"].flatMap(path => {
    const { ctimeMs, mtimeMs } = statSync(join(cwd, path));
    return [ctimeMs, mtimeMs];
  }))) + 60_000;
  const run = (code: number, start: number, end = start + 1, command = check, executionDir = cwd) => {
    put("check.sh", `exit ${code}\n`);
    const result = Bun.spawnSync(["bash", "-c", command], { cwd: executionDir, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(code);
    const id = `run-${start}-${end}-${code}`;
    const time = (offset: number) => new Date(origin + offset).toISOString();
    return collectSessionRuns([
      { type: "message", timestamp: time(start), message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } },
      { type: "custom", customType: "tool_execution_start", data: { toolCallId: id, startedAt: time(start) } },
      { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: id, dirs: [executionDir] } },
      // Session entries may flush in invocation order, independently of result completion timestamps.
      { type: "message", timestamp: time(100), message: { role: "toolResult", timestamp: origin + end, toolCallId: id, details: { exitCode: result.exitCode }, isError: result.exitCode !== 0 } },
    ])[0]!;
  };
  const ledger = join(dir, "ledger.jsonl");
  const deps = {
    cwd, exec: spawnExec(), sessionId: "reviewer", snapshotRoot: join(dir, "snapshots"),
    readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
    complete: async () => ({ model: "openai-codex/gpt-6-astra", text: '{"findings":[],"summary":"Fixture accepts"}' }),
  };
  const review = (sessionRuns: SessionRun[] = [], checks = [check], inputs?: string[]) =>
    runReview({ files: ["a.ts"], acceptance: "Exercise declared checks", authors: ["anthropic/claude-opus-5-5"], checks, inputs, sessionRuns }, deps, signal);
  const resolve = (reviewId: string, sessionRuns: SessionRun[] = []) => runResolve({ reviewId, resolutions: [], sessionRuns }, deps);
  const gate = (sessionRuns?: SessionRun[]) => runGate({ cwd, files: ["a.ts"], ledgerPath: ledger, highRisk: ["a.ts"], sessionRuns });
  return { cwd, put, run, review, resolve, gate, ledger };
}

test("same check success then failure blocks resolve and review-record reuse", async () => {
  const r = repo();
  const runs = [r.run(0, 10), r.run(1, 20)];
  const review = await r.review(runs);
  await expect(r.resolve(review.reviewId, runs)).resolves.toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  await expect(r.resolve(review.reviewId)).resolves.toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
});

test("same check failure then success restores resolve", async () => {
  const r = repo();
  const failed = r.run(1, 10);
  const { reviewId } = await r.review([failed]);
  await expect(r.resolve(reviewId, [failed])).resolves.toMatchObject({ pass: false });
  await expect(r.resolve(reviewId, [failed, r.run(0, 20)])).resolves.toMatchObject({ pass: true });
});

test("current failure invalidates a successful run recorded by review", async () => {
  const r = repo();
  const { reviewId } = await r.review([r.run(0, 10)]);
  await expect(r.resolve(reviewId, [r.run(1, 20)])).resolves.toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
});

test("same-byte timestamp changes cannot hide a failure from resolve or finalize", async () => {
  const r = repo();
  const success = r.run(0, 10);
  const { reviewId } = await r.review([success]);
  expect(await r.resolve(reviewId)).toMatchObject({ pass: true });
  const failed = r.run(1, 20);
  const afterFailure = new Date(failed.startedAt! + 5_000);
  utimesSync(join(r.cwd, "a.ts"), afterFailure, afterFailure);
  await expect(r.gate([failed])).rejects.toThrow("then resolve the existing cross_review chain again");
  expect(await r.resolve(reviewId, [failed])).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  const retry = r.run(0, 10_000);
  expect(await r.resolve(reviewId, [failed, retry])).toMatchObject({ pass: true });
});

test("another declared check, repository or execution directory cannot invalidate the success", async () => {
  const r = repo();
  const other = repo();
  const sub = join(r.cwd, "sub");
  mkdirSync(sub);
  writeFileSync(join(sub, "check.sh"), "exit 1\n");
  const { reviewId } = await r.review([r.run(0, 10, 11, alternate)], [check, alternate]);
  await expect(r.resolve(reviewId, [r.run(1, 20)])).resolves.toMatchObject({ pass: true, acceptanceRun: { command: alternate } });
  const second = repo();
  const secondSub = join(second.cwd, "sub");
  mkdirSync(secondSub);
  writeFileSync(join(secondSub, "check.sh"), "exit 1\n");
  const own = await second.review([second.run(0, 10)]);
  expect(await second.resolve(own.reviewId, [other.run(1, 20), second.run(1, 21, 22, check, secondSub)])).toMatchObject({ pass: true });
});

test.each(["a.ts", "contract.txt"])("changed %s invalidates stored success", async (path) => {
  const r = repo();
  const { reviewId } = await r.review([r.run(0, 10)], [check], ["contract.txt"]);
  r.put(path, path === "a.ts" ? "export const a = 2;\n" : "changed input\n");
  await expect(r.resolve(reviewId)).resolves.toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
});

test("a valid success with no newer failure is reused", async () => {
  const r = repo();
  const { reviewId } = await r.review([r.run(0, 20)]);
  await expect(r.resolve(reviewId, [r.run(1, 10)])).resolves.toMatchObject({ pass: true, acceptanceRun: { command: check, from: reviewId } });
});

test.each([[40, false], [30, false], [25, true]] as const)("overlapping runs use completion, failing closed for equal times (failure ends %d)", async (failureEnd, pass) => {
  const r = repo();
  const oldFailure = r.run(1, 10, failureEnd);
  const { reviewId } = await r.review([r.run(0, 20, 30)]);
  await expect(r.resolve(reviewId, [oldFailure])).resolves.toMatchObject({ pass });
});

test("unknown-time, unknown-origin, incomplete and cancelled evidence cannot pass", async () => {
  const r = repo();
  const { reviewId } = await r.review();
  const good = r.run(0, 10);
  const invalid = [{ ...good, startedAt: undefined }, { ...good, endedAt: NaN }, { ...good, dirs: undefined }, { ...good, exitCode: undefined }, { ...good, cancelled: true }];
  for (const bad of invalid) await expect(r.resolve(reviewId, [bad])).resolves.toMatchObject({ pass: false });
});

test("legacy review success is reusable unless a same-command failure has ambiguous order", async () => {
  const r = repo();
  const success = r.run(0, 10, 30);
  const { reviewId } = await r.review();
  const ledger = createRoutingLedger(r.ledger);
  const review = readCrossReviewRecords(r.ledger).find(row => row.type === "cross-review")!;
  const legacy = { ...review, reviewId: `${reviewId}-legacy`, acceptanceRuns: [{ command: check, startedAt: new Date(success.startedAt!).toISOString() }] };
  expect(ledger.append(legacy)).toBe(true);
  expect(await r.resolve(legacy.reviewId)).toMatchObject({ pass: true });
  expect(await r.resolve(legacy.reviewId, [r.run(1, 20, 25)])).toMatchObject({ pass: false });
  expect(await r.resolve(legacy.reviewId, [r.run(0, 30)])).toMatchObject({ pass: true });
});

test("a recorded failure revokes prior finalize coverage until another resolve passes", async () => {
  const r = repo();
  const { reviewId } = await r.review();
  expect(await r.resolve(reviewId, [r.run(0, 10)])).toMatchObject({ pass: true });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
  const failed = r.run(1, 20);
  const retry = r.run(0, 30);
  await expect(r.gate([failed])).rejects.toThrow("then resolve the existing cross_review chain again");
  await expect(r.gate([failed, retry])).rejects.toThrow("then resolve the existing cross_review chain again");
  expect(await r.resolve(reviewId, [failed])).toMatchObject({ pass: false });
  expect(await r.resolve(reviewId)).toMatchObject({ pass: false });
  await expect(r.gate()).rejects.toThrow("no passed review");
  expect(await r.resolve(reviewId, [retry])).toMatchObject({ pass: true });
  expect(await r.gate([failed, retry])).toMatchObject({ decision: { uncovered: [] } });
});
