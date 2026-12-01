import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSessionRuns } from "../cross-review";
import { commandDirs, coveredBlobs, runGate, runResolve, runReview, spawnExec, type SessionRun } from "../lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";

const check = "bash check.sh && git diff --check";
const alternate = "git status --short";
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const signal = new AbortController().signal;

function repo(sharedLedger?: string) {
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
    const target = command.startsWith("cd work && ") ? join(cwd, "work") : executionDir;
    writeFileSync(join(target, "check.sh"), `exit ${code}\n`);
    const result = Bun.spawnSync(["bash", "-c", command], { cwd: executionDir, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(code);
    const id = `run-${start}-${end}-${code}`;
    const time = (offset: number) => new Date(origin + offset).toISOString();
    return collectSessionRuns([
      { type: "message", timestamp: time(start), message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } },
      { type: "custom", customType: "tool_execution_start", data: { toolCallId: id, startedAt: time(start) } },
      { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: id, dirs: commandDirs(command, executionDir) } },
      // Session entries may flush in invocation order, independently of result completion timestamps.
      { type: "message", timestamp: time(100), message: { role: "toolResult", timestamp: origin + end, toolCallId: id, details: { exitCode: result.exitCode }, isError: result.exitCode !== 0 } },
    ])[0]!;
  };
  const ledger = sharedLedger ?? join(dir, "ledger.jsonl");
  const deps = {
    cwd, exec: spawnExec(), sessionId: "reviewer", snapshotRoot: join(dir, "snapshots"),
    readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
    complete: async () => ({ model: "openai-codex/gpt-6-astra", text: '{"findings":[],"summary":"Fixture accepts"}' }),
  };
  const review = (sessionRuns: SessionRun[] = [], checks = [check], inputs?: string[], files = ["a.ts"], sessionId = deps.sessionId, declarationCwd = cwd) =>
    runReview({ files, acceptance: "Exercise declared checks", authors: ["anthropic/claude-opus-5-5"], checks, inputs, sessionRuns }, { ...deps, cwd: declarationCwd, sessionId }, signal);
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

test.each([false, true])("a recorded failure revokes both chains in a fresh gate (retry: %s)", async (retry) => {
  const r = repo();
  const a = await r.review([r.run(0, 10, 30)], [check], ["contract.txt"]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  const b = await r.review([r.run(0, 12)], [check], ["contract.txt"]);
  expect(await r.resolve(b.reviewId)).toMatchObject({ pass: true });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });

  expect(await r.resolve(b.reviewId, [r.run(1, 20, 30)])).toMatchObject({ pass: false });
  await expect(r.gate()).rejects.toThrow("no passed review");
  if (retry) {
    expect(await r.resolve(a.reviewId, [r.run(0, 40)])).toMatchObject({ pass: true });
    expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
  }
});

test.each(["root", "subdirectory"] as const)("equivalent check failure from %s revokes both spellings until a newer success", async (failureFrom) => {
  const r = repo();
  const work = join(r.cwd, "work");
  mkdirSync(work);
  const bare = "bash check.sh";
  const prefixed = `cd work && ${bare}`;
  const inputs = ["contract.txt"];
  const a = await r.review([r.run(0, 10, 30, prefixed)], [prefixed], inputs);
  const b = await r.review([r.run(0, 12, 13, bare, work)], [bare], ["../contract.txt"], ["../a.ts"], "second reviewer", work);
  for (const chain of [a, b]) expect(await r.resolve(chain.reviewId)).toMatchObject({ pass: true });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });

  const [failing, other] = failureFrom === "root" ? [a, b] : [b, a];
  const fail = failureFrom === "root" ? r.run(1, 20, 30, prefixed) : r.run(1, 20, 30, bare, work);
  await expect(r.gate([fail])).rejects.toThrow("then resolve the existing cross_review chain again");
  expect(await r.resolve(failing.reviewId, [fail])).toMatchObject({ pass: false });
  await expect(r.gate()).rejects.toThrow("no passed review");
  expect(await r.resolve(other.reviewId)).toMatchObject({ pass: false });

  const retry = failureFrom === "root" ? r.run(0, 40, 41, bare, work) : r.run(0, 40, 41, prefixed);
  expect(await r.resolve(other.reviewId, [retry])).toMatchObject({ pass: true });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
});

test.each(["command args", "execution directory", "bound input"] as const)("equivalent spelling does not collapse a different %s", async (difference) => {
  const r = repo();
  const work = join(r.cwd, "work");
  mkdirSync(work);
  const bare = "bash check.sh";
  const prefixed = `cd work && ${bare}`;
  const a = await r.review([r.run(0, 10, 11, prefixed)], [prefixed], ["contract.txt"]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  const command = difference === "command args" ? `${bare} --different` : bare;
  const dir = difference === "execution directory" ? r.cwd : work;
  const prefix = dir === work ? "../" : "";
  const b = await r.review([], [command], difference === "bound input" ? undefined : [`${prefix}contract.txt`], [`${prefix}a.ts`], "second reviewer", dir);
  expect(await r.resolve(b.reviewId, [r.run(1, 20, 21, command, dir)])).toMatchObject({ pass: false });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
});

test("an unresolved chain's review-round failure already revokes a matching pass", async () => {
  const r = repo();
  const a = await r.review([r.run(0, 10)]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  const c = await r.review([r.run(1, 20)]);
  await expect(r.gate()).rejects.toThrow("no passed review");
  expect(await r.resolve(c.reviewId)).toMatchObject({ pass: false });
  expect(readCrossReviewRecords(r.ledger).at(-1)).toMatchObject({
    reviewId: c.reviewId,
    failedOutcomes: [{ command: check, dirs: [r.cwd], passed: false }],
  });
  await expect(r.gate()).rejects.toThrow("no passed review");
});

test.each([11, 21])("a late resolve cannot reuse a check that completed before or at the failure (%d)", async (end) => {
  const r = repo();
  const older = r.run(0, 10, end);
  const a = await r.review([older]);
  const b = await r.review([r.run(0, 12)], [check], undefined, ["a.ts"], "second reviewer");
  expect(await r.resolve(b.reviewId)).toMatchObject({ pass: true });
  expect(await r.resolve(b.reviewId, [r.run(1, 20)])).toMatchObject({ pass: false });
  const stale = await r.resolve(a.reviewId);
  expect(stale.pass).toBe(false);

  // Reproduce a stale pass that a previous version already wrote after the failure.
  const recordedPass = {
    type: "cross-review-resolve" as const, ts: new Date().toISOString(), reviewId: a.reviewId,
    chain: [a.reviewId], resolutions: [], open: [], pass: true, files: stale.files,
    acceptedOutcomes: [{
      command: older.command, startedAt: new Date(older.startedAt!).toISOString(),
      endedAt: older.endedAt, dirs: older.dirs, passed: true, evidenceAfter: 0,
    }],
  };
  expect(createRoutingLedger(r.ledger).append(recordedPass)).toBe(true);
  await expect(r.gate()).rejects.toThrow("no passed review");
  expect(await r.resolve(a.reviewId, [r.run(0, 30)])).toMatchObject({ pass: true });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
});

test("a partial round failure cannot invalidate a pass on the full resolve binding", async () => {
  const r = repo();
  const files = ["a.ts", "b.ts"];
  r.put("b.ts", "export const b = 1;\n");
  const b = await r.review([], [check], undefined, files);
  r.put("a.ts", "export const a = 2;\n");
  const a = await r.review([r.run(0, 10)], [check], undefined, files, "parallel reviewer");
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  r.put("b.ts", "export const b = 2;\n");
  const partial = await r.review([r.run(1, 19, 20)], [check], undefined, ["a.ts"], "partial reviewer");
  const row = readCrossReviewRecords(r.ledger).at(-1)!;
  if (row.type !== "cross-review") throw new Error("Missing partial review record");
  // Fixture for a follow-up round with only the changed path in its recorded binding.
  const followUp = { ...row, reviewId: `${partial.reviewId}-follow-up`, previousReviewId: b.reviewId, round: 2 };
  expect(createRoutingLedger(r.ledger).append(followUp)).toBe(true);
  r.put("b.ts", "export const b = 1;\n");
  expect(await r.resolve(followUp.reviewId)).toMatchObject({ pass: false });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
  expect(readCrossReviewRecords(r.ledger).at(-1)).not.toHaveProperty("failedOutcomes");
});

test("a conflicting foreign review id cannot hide an explicit local review failure", async () => {
  const r = repo();
  const a = await r.review([r.run(0, 10)]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  await r.review([r.run(1, 19, 20)]);
  await expect(r.gate()).rejects.toThrow("no passed review");
  const local = readCrossReviewRecords(r.ledger).at(-1)!;
  if (local.type !== "cross-review") throw new Error("Missing failed review record");
  const foreign = { ...local, root: repo().cwd, checkOutcomes: [] };
  expect(createRoutingLedger(r.ledger).append(foreign)).toBe(true);
  await expect(r.gate()).rejects.toThrow("no passed review");
});

test.each([19, 20, 30])("successful run without a completion time uses start as a lower bound (%d)", async (start) => {
  const r = repo();
  const a = await r.review([{ ...r.run(0, start), endedAt: undefined }]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  await r.review([r.run(1, 18, 20)]);
  if (start <= 20) await expect(r.gate()).rejects.toThrow("no passed review");
  else expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
});

test("a failure appended later but completed earlier leaves coverage intact", async () => {
  const r = repo();
  const a = await r.review([r.run(0, 10, 40)]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  await r.review([r.run(1, 20, 21)]);
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
});

test("a recorded check failure does not remove coverage for a docs-only pass", async () => {
  const r = repo();
  r.put("README.md", "# Fixture\n");
  const a = await r.review([r.run(0, 10)], [check], undefined, ["README.md"]);
  const accepted = await r.resolve(a.reviewId);
  expect(accepted.pass).toBe(true);
  expect(accepted.acceptanceRun).toBeDefined();
  await r.review([r.run(1, 20)], [check], undefined, ["README.md"]);
  expect(coveredBlobs(readCrossReviewRecords(r.ledger), r.cwd).get("README.md")?.size).toBe(1);
});

test("recorded and live failures together revoke a pass if no check survives", async () => {
  const r = repo();
  const second = "bash ./check.sh && git diff --check";
  const a = await r.review([r.run(0, 10), r.run(0, 12, 13, second)], [check, second]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  await r.review([r.run(1, 20)]);
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
  await expect(r.gate([r.run(1, 30, 31, second)])).rejects.toThrow("then resolve the existing cross_review chain again");
});

test("a live-revoked pass still supplies its recorded failures against other passes", async () => {
  const r = repo();
  const second = "bash ./check.sh && git diff --check";
  const a = await r.review([r.run(0, 10)]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  const b = await r.review([], [check, second]);
  expect(await r.resolve(b.reviewId, [r.run(1, 20), r.run(0, 22, 23, second)])).toMatchObject({ pass: true });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
  await expect(r.gate([r.run(1, 30, 31, second)])).rejects.toThrow("then resolve the existing cross_review chain again");
});

test("a malformed string pass cannot give a failed row coverage", async () => {
  const r = repo();
  const a = await r.review([r.run(1, 20)]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: false });
  const row = readCrossReviewRecords(r.ledger).at(-1)!;
  appendFileSync(r.ledger, `${JSON.stringify({ ...row, pass: "false" })}\n`);
  await expect(r.gate()).rejects.toThrow("no passed review");
});

test("a malformed historical pass cannot supply acceptance evidence to resolve", async () => {
  const r = repo();
  const a = await r.review();
  const result = await r.resolve(a.reviewId);
  expect(result.pass).toBe(false);
  const row = readCrossReviewRecords(r.ledger).at(-1)!;
  const acceptanceRun = { command: check, startedAt: new Date().toISOString(), from: "resolve-session" };
  appendFileSync(r.ledger, `${JSON.stringify({ ...row, pass: "false", acceptanceRun })}\n`);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  await expect(r.gate()).rejects.toThrow("no passed review");
});

test("identical file bindings match regardless of the order of distinct collating paths", async () => {
  const r = repo();
  const a = await r.review([r.run(0, 10)]);
  const result = await r.resolve(a.reviewId);
  const c = await r.review([r.run(1, 20)]);
  const records = readCrossReviewRecords(r.ledger);
  const files = ["é.ts", "e\u0301.ts"].map(path => ({ path, blob: result.files[0]!.blob }));
  const reversed = [...files].reverse();
  const withBindings = records.map(row => row.type === "cross-review" || row.type === "cross-review-resolve"
    ? { ...row, files: row.reviewId === c.reviewId ? reversed : files } : row);
  expect(coveredBlobs(withBindings.filter(row => row.type !== "cross-review" || row.reviewId !== c.reviewId), r.cwd).size).toBe(2);
  expect(coveredBlobs(withBindings, r.cwd).size).toBe(0);
});

test.each(["command", "execution directory", "inputs", "reviewed files"] as const)("another chain's failure with different %s leaves coverage intact", async (difference) => {
  const r = repo();
  const a = await r.review([r.run(0, 10)]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  const command = difference === "command" ? "bash ./check.sh && git diff --check" : check;
  const dir = difference === "execution directory" ? join(r.cwd, "sub") : r.cwd;
  if (dir !== r.cwd) mkdirSync(dir);
  const run = (code: number, start: number) => {
    if (dir !== r.cwd) r.put("sub/check.sh", `exit ${code}\n`);
    return r.run(code, start, start + 1, command, dir);
  };
  const files = ["a.ts"];
  if (difference === "reviewed files") {
    r.put("b.ts", "export const b = 2;\n");
    files.push("b.ts");
  }
  const b = await r.review([run(0, 20)], [command], difference === "inputs" ? ["contract.txt"] : undefined, files);
  expect(await r.resolve(b.reviewId)).toMatchObject({ pass: true });
  expect(await r.resolve(b.reviewId, [run(1, 30)])).toMatchObject({ pass: false });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
});

function appendLegacyInvalidation(r: ReturnType<typeof repo>, result: Awaited<ReturnType<typeof runResolve>>, run?: SessionRun, failedOutcomes?: []) {
  const row = {
    type: "cross-review-resolve" as const, ts: new Date().toISOString(), reviewId: result.reviewId,
    chain: [result.reviewId], resolutions: [], open: [], pass: false, files: result.files,
    invalidatedAcceptance: true,
    ...(failedOutcomes ? { failedOutcomes } : {}),
    ...(run ? { checkOutcomes: [{
      command: run.command, startedAt: new Date(run.startedAt!).toISOString(), endedAt: run.endedAt,
      dirs: run.dirs, passed: false, evidenceAfter: 0,
    }] } : {}),
  };
  expect(createRoutingLedger(r.ledger).append(row)).toBe(true);
}

test.each(["none", "historical", "empty failedOutcomes"] as const)("legacy invalidation rows use persisted failures only when present (%s)", async (shape) => {
  const r = repo();
  const a = await r.review([r.run(0, 10)]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  const b = await r.review([r.run(0, 20)]);
  const result = await r.resolve(b.reviewId);
  expect(result.pass).toBe(true);
  const withFailure = shape !== "none";
  appendLegacyInvalidation(r, result, withFailure ? r.run(1, 30) : undefined, shape === "empty failedOutcomes" ? [] : undefined);

  if (withFailure) {
    await expect(r.gate()).rejects.toThrow("no passed review");
  } else {
    expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
    const coverage = coveredBlobs(readCrossReviewRecords(r.ledger), r.cwd);
    expect(coverage.get("a.ts")?.get(result.files[0]!.blob)?.map(pass => pass.reviewId)).toEqual([a.reviewId]);
  }
});

test("a legacy invalidation from a different repository cannot revoke coverage", async () => {
  const r = repo();
  const a = await r.review([r.run(0, 10)]);
  const accepted = await r.resolve(a.reviewId);
  expect(accepted.pass).toBe(true);
  const other = repo(r.ledger);
  const b = await other.review([other.run(0, 20)]);
  const result = await other.resolve(b.reviewId);
  expect(result.pass).toBe(true);
  expect(result.files).toEqual(accepted.files);
  // Give the foreign historical row the same check scope to isolate the root guard.
  appendLegacyInvalidation(other, result, r.run(1, 30));
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
});

test.each([false, true])("legacy acceptance with no directory compares completion by command (%s)", async (sameCommand) => {
  const r = repo();
  const older = r.run(0, 10);
  const a = await r.review([older]);
  expect(await r.resolve(a.reviewId)).toMatchObject({ pass: true });
  const rows = readCrossReviewRecords(r.ledger);
  const accepted = rows.at(-1)!;
  const legacy = { ...accepted, acceptedOutcomes: undefined };
  const dir = join(r.cwd, "sub");
  mkdirSync(dir);
  r.put("sub/check.sh", "exit 1\n");
  const command = sameCommand ? check : "bash ./check.sh && git diff --check";
  await r.review([r.run(1, 20, 21, command, dir)], [command]);
  const recorded = readCrossReviewRecords(r.ledger).at(-1)!;
  const withLegacy = [rows[0]!, legacy, recorded];
  expect(coveredBlobs(withLegacy, r.cwd).size).toBe(sameCommand ? 0 : 1);
});

test("a verified leading-cd failure revokes a legacy bare success without a recorded directory", async () => {
  const r = repo();
  const work = join(r.cwd, "work");
  mkdirSync(work);
  const bare = "bash check.sh";
  const prefixed = `cd work && ${bare}`;
  const a = await r.review([], [bare], undefined, ["../a.ts"], "legacy reviewer", work);
  const round = readCrossReviewRecords(r.ledger).at(-1)!;
  if (round.type !== "cross-review") throw new Error("Missing legacy review fixture");
  const success = r.run(0, 10, 11, bare, work);
  const ledger = createRoutingLedger(r.ledger);
  const legacyId = `${a.reviewId}-legacy`;
  expect(ledger.append({
    ...round,
    reviewId: legacyId,
    acceptanceRuns: [{ command: bare, startedAt: new Date(success.startedAt!).toISOString() }],
  })).toBe(true);
  expect(await r.resolve(legacyId)).toMatchObject({ pass: true });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
  await r.review([r.run(1, 20, 21, prefixed)], [prefixed]);
  await expect(r.gate()).rejects.toThrow("no passed review");
  expect(await r.resolve(legacyId)).toMatchObject({ pass: false });
});
