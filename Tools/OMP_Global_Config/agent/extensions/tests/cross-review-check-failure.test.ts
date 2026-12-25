import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSessionRuns } from "../cross-review";
import { commandDirs, coveredBlobs, currentBlobs, FULL_SHA, readRoundEntry, recordCheckouts, retainReviewObligations, runGate, runResolve, runReview, spawnExec, type RequiredFile, type SessionRun } from "../lib/cross-review";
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
    return result.stdout.toString().trim();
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
    // Like the cross-review tool_call/tool_result hooks: a command naming a full sha records its directories' checkout state at start and end.
    const runDirs = commandDirs(command, executionDir) ?? [];
    const atStart = FULL_SHA.test(command) ? recordCheckouts("git", runDirs) : undefined;
    const result = Bun.spawnSync(["bash", "-c", command], { cwd: executionDir, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(code);
    const id = `run-${start}-${end}-${code}`;
    const time = (offset: number) => new Date(origin + offset).toISOString();
    return collectSessionRuns([
      { type: "message", timestamp: time(start), message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } },
      { type: "custom", customType: "tool_execution_start", data: { toolCallId: id, startedAt: time(start) } },
      { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: id, dirs: commandDirs(command, executionDir) } },
      ...(atStart ? [
        { type: "custom", customType: "cross-review-run-checkouts", data: { toolCallId: id, phase: "start", checkouts: atStart } },
        { type: "custom", customType: "cross-review-run-checkouts", data: { toolCallId: id, phase: "end", checkouts: recordCheckouts("git", runDirs) } },
      ] : []),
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
  const gateWithoutDeclaration = async (committed: boolean, sessionRuns?: SessionRun[], files = ["a.ts"]) => {
    if (!committed) return runGate({ cwd, files, ledgerPath: ledger, sessionRuns });
    commitCandidate(files);
    return runGate({ cwd, files: [], committedRange: { baseSha, headSha: git("rev-parse", "HEAD") }, ledgerPath: ledger, sessionRuns });
  };
  const baseSha = git("rev-parse", "HEAD");
  const commitCandidate = (files: string[]) => {
    git("add", "--", ...files);
    if (git("diff", "--cached", "--name-only")) git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "candidate");
  };
  return { cwd, put, run, review, resolve, gate, ledger, deps, gateWithoutDeclaration, commitCandidate, baseSha };
}

test.each([false, true])("markerless gate honors a later check failure (committed: %s)", async (committed) => {
  const r = repo();
  const { reviewId } = await r.review();
  expect(await r.resolve(reviewId, [r.run(0, 10)])).toMatchObject({ pass: true });
  expect(await r.gateWithoutDeclaration(committed)).toMatchObject({ decision: { uncovered: [] } });
  const failed = r.run(1, 20);
  await expect(r.gateWithoutDeclaration(committed, [failed])).rejects.toThrow("then resolve the existing cross_review chain again");
  expect(await r.resolve(reviewId, [failed])).toMatchObject({ pass: false });
  await expect(r.gateWithoutDeclaration(committed)).rejects.toThrow(/review required/i);
  expect(await r.resolve(reviewId, [r.run(0, 30)])).toMatchObject({ pass: true });
  expect(await r.gateWithoutDeclaration(committed, [failed])).toMatchObject({ decision: { uncovered: [] } });
});

test.each([false, true])("markerless gate keeps a file under review after its first resolve failed on an open blocker (committed: %s)", async (committed) => {
  const r = repo();
  const blocker = { findings: [{ severity: "blocker", kind: "defect", file: "a.ts", line: 1, claim: "Defect", why: "fixture", proof: "cited-line" }] };
  const deps = { ...r.deps, complete: async () => ({ model: "openai-codex/gpt-6-astra", text: JSON.stringify(blocker) }) };
  const review = await runReview({ files: ["a.ts"], authors: ["anthropic/claude-opus-5-5"], acceptance: "Open blocker", checks: [check] }, deps, signal);
  expect(await r.resolve(review.reviewId, [r.run(0, 10)])).toMatchObject({ pass: false, open: [review.findings[0]!.id] });
  const required: RequiredFile[] = [];
  await retainReviewObligations([{ path: "a.ts", blob: "new-revision" } as Parameters<typeof retainReviewObligations>[0][number]], required, r.cwd, r.deps.readAll(), [], async () => new Map());
  expect(required).toContainEqual(expect.objectContaining({ path: "a.ts", blob: "new-revision", priorReview: true }));
  await expect(r.gateWithoutDeclaration(committed)).rejects.toThrow(/review required/i);
});

test.skipIf(process.platform !== "linux")("review rows distinguish a link from a regular fixture", async () => {
  const r = repo();
  symlinkSync("a.ts", join(r.cwd, "alias.ts"));
  await r.review([], [check], undefined, ["alias.ts", "a.ts"]);
  const files = r.deps.readAll().findLast(row => row.type === "cross-review")?.files;
  expect(files?.find(item => item.path === "alias.ts")?.symlink).toBe(true);
  expect(files?.find(item => item.path === "a.ts")).not.toHaveProperty("symlink");
});

test.skipIf(process.platform !== "linux")("round entry verifies the parent and recorded kind before consuming bytes", () => {
  const r = repo();
  mkdirSync(join(r.cwd, "nested"));
  mkdirSync(join(r.cwd, "nested/sub"));
  r.put("nested/sub/file.ts", "fixture\n");
  symlinkSync("file.ts", join(r.cwd, "nested/sub/link.ts"));
  r.put("nested/file.ts", "fixture\n");
  symlinkSync("nested", join(r.cwd, "alias"));
  symlinkSync("nested/file.ts", join(r.cwd, "link.ts"));
  expect(readRoundEntry(r.cwd, "nested/file.ts", false)?.toString()).toBe("fixture\n");
  expect(readRoundEntry(r.cwd, "link.ts", true)?.toString()).toBe("nested/file.ts");
  const reads = spyOn(fs, "readFileSync");
  const links = spyOn(fs, "readlinkSync");
  try {
    expect(() => readRoundEntry(r.cwd, "alias/file.ts", false)).toThrow();
    expect(() => readRoundEntry(r.cwd, "alias/sub/file.ts", false)).toThrow("Cannot verify the parent");
    expect(() => readRoundEntry(r.cwd, "alias/sub/link.ts", true)).toThrow("Cannot verify the parent");
    expect(() => readRoundEntry(r.cwd, "nested/file.ts", true)).toThrow("start a new chain");
    expect(() => readRoundEntry(r.cwd, "link.ts", false)).toThrow("start a new chain");
    expect(reads).not.toHaveBeenCalled();
    expect(links.mock.calls.filter(([path]) => String(path).endsWith("/link.ts"))).toEqual([]);
  } finally { links.mockRestore(); reads.mockRestore(); }
});

test.skipIf(process.platform !== "linux")("missing descriptor verification is not a deleted entry", () => {
  const r = repo();
  const links = spyOn(fs, "readlinkSync").mockImplementation(() => { throw Object.assign(new Error("descriptor unavailable"), { code: "ENOENT" }); });
  try {
    expect(() => readRoundEntry(r.cwd, "a.ts", false)).toThrow();
  } finally { links.mockRestore(); }
  expect(readRoundEntry(r.cwd, "missing.ts", false)).toBeNull();
});

test.skipIf(process.platform !== "linux")("deletion requires an absent path without link ancestors", () => {
  const r = repo();
  const path = "top/sub/a.ts";
  expect(readRoundEntry(r.cwd, path, false)).toBeNull();
  symlinkSync("absent-directory", join(r.cwd, "top"));
  expect(() => readRoundEntry(r.cwd, path, false)).toThrow(`Cannot verify the parent of ${path}; start a new chain.`);
});

test.skipIf(process.platform === "win32")("current blobs verify absence before recording deletion", async () => {
  const r = repo();
  const path = "sub/a.ts";
  const observe = () => currentBlobs(r.deps.exec, "git", r.cwd, [path]);
  expect((await observe()).get(path)).toBe("deleted");
  r.put("sub", "not a directory");
  expect((await observe()).get(path)).toBe("deleted");
  fs.unlinkSync(join(r.cwd, "sub"));
  symlinkSync("absent-directory", join(r.cwd, "sub"));
  await expect(observe()).rejects.toThrow(`Cannot verify the parent of ${path}`);
});

test.skipIf(process.platform !== "linux")("a parent swapped during the deletion check cannot certify deletion", async () => {
  const r = repo();
  const top = join(r.cwd, "top"), real = join(r.cwd, "real");
  fs.mkdirSync(real);
  writeFileSync(join(real, "a"), "present\n");
  symlinkSync("absent-directory", top);
  const lstat = fs.lstatSync;
  let phase = 0;
  const spy = spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) => {
    if (phase === 0) {
      // The first lookup goes through the dangling link; a real directory holding the file then takes its place.
      phase = 1;
      try { return lstat(path, options as never); } finally { fs.unlinkSync(top); fs.renameSync(real, top); }
    }
    if (phase === 1 && String(path).endsWith("/top")) {
      // The directory is observed, and the dangling link returns before the next lookup.
      phase = 2;
      const stat = lstat(path, options as never);
      fs.renameSync(top, real);
      symlinkSync("absent-directory", top);
      return stat;
    }
    return lstat(path, options as never);
  }) as typeof fs.lstatSync);
  try {
    await expect(currentBlobs(r.deps.exec, "git", r.cwd, ["top/a"])).rejects.toThrow("Cannot verify the parent of top/a");
    expect(phase).toBe(2);
  } finally { spy.mockRestore(); }
});

test.each(["cross-review", "cross-review-resolve"])("strict ledger checks the files array of %s rows", type => {
  const r = repo();
  for (const files of [undefined, [{}], [{ path: "a.ts" }], [{ blob: "deleted" }],
    ...["../a.ts", "a/../b.ts", "/a.ts", "C:\\a.ts", "//host/a.ts"].map((path) => [{ path, blob: "deleted" }])]) {
    writeFileSync(r.ledger, `\n${JSON.stringify({ type, root: "/repo", passable: true, files })}\n`);
    expect(() => readCrossReviewRecords(r.ledger, true)).toThrow("line 2; the user must repair or remove this ledger line");
    expect(readCrossReviewRecords(r.ledger)).toHaveLength(1);
  }
});

test("a working-tree document consults the same ledger as a committed document", async () => {
  const r = repo();
  r.put("guide.md", "First draft\n");
  const gate = () => r.gateWithoutDeclaration(false, undefined, ["guide.md"]);
  writeFileSync(r.ledger, '{"type":"dispatch"}\n');
  expect(await gate()).toMatchObject({ decision: { required: [] } });
  appendFileSync(r.ledger, "incomplete evidence\n");
  await expect(gate()).rejects.toThrow("line 2; the user must repair or remove this ledger line");
});

test("a document keeps its failed resolve obligation after an edit", async () => {
  const { r, deps, args, answerWith, scoped } = scopedChain(1);
  r.put("guide.md", "First draft\n");
  const request = { ...args, files: ["guide.md"] };
  answerWith({ findings: [{ file: "guide.md", line: 1, severity: "major", proof: "reasoned", claim: "Fixture defect", why: "Fixture" }] });
  const review = await runReview(request, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: review.findings[0]!.id, verdict: "platform", why: "Observed on win32" }] });
  const probe = await runReview({ ...request, previousReviewId: review.reviewId, sessionRuns: [r.run(1, 5, 6, probeCommand)],
    probeResults: [scoped({ platform: "win32" })] }, deps, signal);
  expect(probe.verdicts).toMatchObject([{ verdict: "platform" }]);
  expect(await r.resolve(probe.reviewId)).toMatchObject({ pass: false });
  r.put("guide.md", "Second draft\n");
  await expect(r.gateWithoutDeclaration(false, undefined, ["guide.md"])).rejects.toThrow(/review required/i);
});

test.each([false, true])("markerless gate honors changed bound inputs (committed: %s)", async (committed) => {
  const r = repo();
  if (committed) r.commitCandidate(["contract.txt"]);
  const { reviewId } = await r.review([r.run(0, 10)], [check], ["contract.txt"]);
  expect(await r.resolve(reviewId)).toMatchObject({ pass: true });
  expect(await r.gateWithoutDeclaration(committed)).toMatchObject({ decision: { uncovered: [] } });
  r.put("contract.txt", "changed input\n");
  if (committed) r.commitCandidate(["contract.txt"]);
  await expect(r.gateWithoutDeclaration(committed)).rejects.toThrow(/review required/i);
});

test.each([false, true])("markerless gate honors a reviewer-confirmed blocker (committed: %s)", async (committed) => {
  const r = repo();
  r.put("contract.md", "fixture contract\n");
  const first = await r.review([r.run(0, 1)], [check], undefined, ["a.ts"], "prior");
  expect(await r.resolve(first.reviewId)).toMatchObject({ pass: true });
  const signal = new AbortController().signal;
  let answer = { findings: [{ severity: "blocker", file: "a.ts", line: 1, claim: "Confirmed defect", why: "fixture", proof: "needs-run",
    probe: { steps: "bash check.sh", expectIfReal: "exit 1" } }] } as object;
  const deps = { ...r.deps, complete: async () => ({ model: "openai-codex/gpt-6-astra", text: JSON.stringify(answer) }) };
  const args = { files: ["a.ts"], authors: ["anthropic/claude-opus-5-5"], acceptance: "Check blocker", checks: [check] };
  const review = await runReview({ ...args, inputs: ["contract.md"] }, deps, signal);
  const failed = r.run(1, 20);
  answer = { findings: [], verdicts: [{ id: review.findings[0]!.id, verdict: "confirmed", why: "Observed failure" }] };
  const probe = await runReview({ ...args, previousReviewId: review.reviewId,
    probeResults: [{ findingId: review.findings[0]!.id, command: check, exitCode: 1, output: failed.output }] }, deps, signal);
  expect(probe.verdicts).toMatchObject([{ verdict: "confirmed" }]);
  r.put("other.ts", "export const b = 1;\n");
  if (!committed) expect(await r.gateWithoutDeclaration(false, undefined, ["other.ts"])).toMatchObject({ decision: { required: [] } });
  await expect(r.gateWithoutDeclaration(committed, undefined, ["a.ts", "other.ts"])).rejects.toThrow(/review required/i);
  // Valid JSONL formatting cannot hide the confirmation, and a damaged review row is unknown evidence.
  const original = fs.readFileSync(r.ledger, "utf8");
  writeFileSync(r.ledger, original.replaceAll('"type":', '"type": '));
  await expect(r.gateWithoutDeclaration(committed, undefined, ["a.ts", "other.ts"])).rejects.toThrow(/review required/i);
  writeFileSync(`${r.ledger}.orig`, original);
  writeFileSync(r.ledger, original.replaceAll("cross-review", "cross\\u002dreview"));
  expect(readCrossReviewRecords(r.ledger, true)).toEqual(readCrossReviewRecords(`${r.ledger}.orig`, true));
  await expect(r.gateWithoutDeclaration(committed, undefined, ["a.ts", "other.ts"])).rejects.toThrow(/review required/i);
  writeFileSync(r.ledger, `${original}{"type":"cross-review","reviewId":\n`);
  await expect(r.gateWithoutDeclaration(committed, undefined, ["a.ts", "other.ts"])).rejects.toThrow("Review ledger has an unreadable review row");
  // A row damaged inside its type token is unknown evidence too.
  writeFileSync(r.ledger, `${original}{"type":"cro\n`);
  await expect(r.gateWithoutDeclaration(committed, undefined, ["a.ts", "other.ts"])).rejects.toThrow("Review ledger has an unreadable review row");
  writeFileSync(r.ledger, original.replace("\n", "\n\n \t\r\n"));
  expect(readCrossReviewRecords(r.ledger, true)).toEqual(readCrossReviewRecords(`${r.ledger}.orig`, true));
  for (const damaged of [Buffer.from("garbage"), Buffer.from([0xff]), Buffer.from("\uFEFF{}")]) {
    writeFileSync(r.ledger, Buffer.concat([Buffer.from("{}\n\n"), damaged, Buffer.from("\n")]));
    expect(() => readCrossReviewRecords(r.ledger, true)).toThrow("line 3; the user must repair or remove this ledger line");
  }
  // An unterminated last row is an append in progress, not damage.
  writeFileSync(r.ledger, `${original}{"type":"cross-review","reviewId":`);
  await expect(r.gateWithoutDeclaration(committed, undefined, ["a.ts", "other.ts"])).rejects.toThrow(/review required/i);
  writeFileSync(r.ledger, original);
  const fresh = await runReview({ ...args, ...(committed ? { base: r.baseSha } : {}) },
    { ...r.deps, sessionId: "follow-up" }, signal);
  expect(await r.resolve(fresh.reviewId, [r.run(0, 40)])).toMatchObject({ pass: true });
  expect(await r.gateWithoutDeclaration(committed, undefined, ["a.ts", "other.ts"])).toMatchObject({
    decision: { required: [expect.objectContaining({ path: "a.ts" })], uncovered: [] },
  });
});

const SIX = "export const l1 = 1;\nexport const l2 = 2;\nexport const l3 = 3;\nexport const l4 = 4;\nexport const l5 = 5;\nexport const l6 = 6;\n";
const probeCommand = "bash check.sh && echo probe";
/** The baseline command names the full sha it ran on. */
const baselineCommandAt = (sha: string) => `bash check.sh && echo baseline ${sha}`;

/** a.ts has six committed lines; the reviewed change edits only line 6. */
function scopedChain(line: number | undefined, proof = "reasoned", files = ["a.ts"]) {
  const r = repo();
  r.put("a.ts", SIX);
  r.put("b.ts", "export const b = 1;\n");
  r.commitCandidate(["a.ts", "b.ts"]);
  const baseline = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: r.cwd, stdout: "pipe" }).stdout.toString().trim();
  const baselineCommand = baselineCommandAt(baseline);
  r.put("a.ts", SIX.replace("l6 = 6", "l6 = 60"));
  if (files.includes("b.ts")) r.put("b.ts", "export const b = 2;\n");
  let answer: object = { findings: [{ severity: "blocker", kind: "defect", file: "a.ts", ...(line ? { line } : {}), claim: "Defect", why: "fixture", proof,
    ...(proof === "needs-run" ? { probe: { steps: probeCommand, expectIfReal: "exit 1" } } : {}) }] };
  const deps = { ...r.deps, complete: async () => ({ model: "openai-codex/gpt-6-astra", text: JSON.stringify(answer) }) };
  const args = { files, authors: ["anthropic/claude-opus-5-5"], acceptance: "Scoped closure", checks: [check] };
  const answerWith = (value: object) => { answer = value; };
  const resolveWith = (reviewId: string, status: string, sessionRuns: SessionRun[]) =>
    runResolve({ reviewId, resolutions: [{ id: "R1-OAI-1", status, evidence: "baseline and current runs fail the same way" }], sessionRuns }, r.deps);
  // Harness-observed probe runs, as the tool collects them from the session.
  // The baseline run executes in a clean detached worktree of the baseline commit, as the rule requires.
  let baseDir: string | undefined;
  const baselineDir = () => {
    if (baseDir) return baseDir;
    const parent = mkdtempSync(join(tmpdir(), "cross-review-scope-base-"));
    roots.push(parent);
    baseDir = join(parent, "base");
    expect(Bun.spawnSync(["git", "worktree", "add", "-q", "--detach", baseDir, baseline], { cwd: r.cwd }).exitCode).toBe(0);
    return baseDir;
  };
  const runs = () => [r.run(1, 5, 6, probeCommand), r.run(1, 7, 8, baselineCommand, baselineDir())];
  const scoped = (extra: object) => ({ findingId: "R1-OAI-1", command: probeCommand, exitCode: 1, output: "failed", ...extra });
  const baselineEvidence = (revision = baseline) => ({ baseline: { revision, command: baselineCommand, exitCode: 1, output: "failed the same way" } });
  return { r, baseline, baselineCommand, deps, args, answerWith, resolveWith, runs, scoped, baselineEvidence };
}

test("a pre-existing or platform closure claimed by the author alone is rejected", async () => {
  const { r, deps, args, resolveWith } = scopedChain(1);
  const review = await runReview(args, deps, signal);
  for (const status of ["preexisting", "platform"]) {
    const result = await resolveWith(review.reviewId, status, [r.run(0, 10)]);
    expect(result).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
    expect(result.rejected).toMatchObject([{ id: "R1-OAI-1", reason: expect.stringContaining("The author's text alone does not close it") }]);
  }
});

test("scope evidence must come from runs the harness observed after the reviewed round, on a full baseline sha", async () => {
  const { r, deps, args, answerWith, runs, scoped, baselineEvidence, baselineCommand } = scopedChain(1);
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const observed = runs();
  await expect(runReview({ ...args, previousReviewId: review.reviewId, probeResults: [scoped(baselineEvidence())] }, deps, signal))
    .rejects.toThrow("needs the probe command to be a run observed in this session");
  await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: [observed[0]!],
    probeResults: [scoped(baselineEvidence())] }, deps, signal)).rejects.toThrow("baseline.command must be a separate run observed in this session");
  // Runs that started before the round reviewed the current content may have exercised other code.
  const stale = [r.run(1, -600_000, -599_000, probeCommand), r.run(1, -598_000, -597_000, baselineCommand)];
  await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: stale,
    probeResults: [scoped(baselineEvidence())] }, deps, signal)).rejects.toThrow("needs the probe command to be a run observed in this session");
  // A moving name could resolve to another commit than the one the run used.
  await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: observed,
    probeResults: [scoped({ baseline: { revision: "HEAD", command: baselineCommand, exitCode: 1, output: "x" } })] }, deps, signal))
    .rejects.toThrow("baseline.revision must be the full commit sha");
  // A command that only names the sha but runs the changed worktree is not a baseline run.
  const here = [r.run(1, 5, 6, probeCommand), r.run(1, 9, 10, baselineCommand)];
  await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: here,
    probeResults: [scoped(baselineEvidence())] }, deps, signal)).rejects.toThrow("the baseline run did not execute in a clean checkout");
});

test("a worktree moved to the baseline after the run does not prove the run executed there", async () => {
  const { r, baseline, baselineCommand, deps, args, answerWith, scoped, baselineEvidence } = scopedChain(1);
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const parent = mkdtempSync(join(tmpdir(), "cross-review-scope-moved-"));
  roots.push(parent);
  const moved = join(parent, "moved");
  // The baseline command names the baseline sha but runs on the commit before it; the worktree is moved to the baseline afterwards.
  expect(Bun.spawnSync(["git", "worktree", "add", "-q", "--detach", moved, `${baseline}~1`], { cwd: r.cwd }).exitCode).toBe(0);
  const observed = [r.run(1, 5, 6, probeCommand), r.run(1, 7, 8, baselineCommand, moved)];
  expect(Bun.spawnSync(["git", "-C", moved, "checkout", "-q", "--detach", baseline]).exitCode).toBe(0);
  await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: observed,
    probeResults: [scoped(baselineEvidence())] }, deps, signal)).rejects.toThrow("the baseline run did not execute in a clean checkout");
});

test("a finding line past the reviewed copy's end cannot take pre-existing scope", async () => {
  const { deps, args, answerWith, runs, scoped, baselineEvidence } = scopedChain(200);
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(),
    probeResults: [scoped(baselineEvidence())] }, deps, signal)).rejects.toThrow("is past the reviewed copy's last line (6)");
});

test("a scope verdict counts as the owner's confirmation: the finding stays open until it is closed with its scope", async () => {
  const { r, deps, args, answerWith, resolveWith, runs, scoped, baselineEvidence } = scopedChain(1, "needs-run");
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const probe = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal);
  expect(await runResolve({ reviewId: probe.reviewId, resolutions: [], sessionRuns: [r.run(0, 10)] }, r.deps)).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
  expect(await resolveWith(probe.reviewId, "preexisting", [r.run(0, 20)])).toMatchObject({ pass: true, open: [] });
});

test("fixes-only verification accepts a fix for a finding whose owner gave a scope verdict", async () => {
  const { r, deps, args, answerWith, runs, scoped, baselineEvidence } = scopedChain(1, "needs-run");
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const probe = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal);
  r.put("a.ts", SIX.replace("l1 = 1", "l1 = 10").replace("l6 = 6", "l6 = 60"));
  answerWith({ findings: [] });
  const delta = await runReview({ files: args.files, authors: args.authors, acceptance: args.acceptance, previousReviewId: probe.reviewId }, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "withdrawn", why: "Fixed" }] });
  const outcome = await runReview({ files: args.files, authors: args.authors, acceptance: args.acceptance, previousReviewId: delta.reviewId, verifyFixes: true,
    resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: "line 1 corrected" }], sessionRuns: [r.run(0, 30)] }, deps, signal)
    .then(() => "ran", (error: Error) => error.message);
  expect(outcome).toBe("ran");
});

// 12-05 xr-20261205170641-d1248c: the reviewer withdrew on the submitted text, resolve got a rewritten one and was refused
// without the text it wanted; the next call copied the submission back and passed.
test("a resolve that rewrites the fixes-only submission is refused with the submitted text, which then closes the finding", async () => {
  const { r, deps, args, answerWith, runs, scoped, baselineEvidence } = scopedChain(1, "needs-run");
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const probe = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal);
  r.put("a.ts", SIX.replace("l1 = 1", "l1 = 10").replace("l6 = 6", "l6 = 60"));
  answerWith({ findings: [] });
  const delta = await runReview({ files: args.files, authors: args.authors, acceptance: args.acceptance, previousReviewId: probe.reviewId }, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "withdrawn", why: "The echo-key test checks both representations." }] });
  const submitted = "unmaskIdentity now restores object keys too (a.ts line 1). New test 'a structured answer keyed by the masked sentence gets the sentence back in its keys' asserts json key is the sentence. Declared check: 135 pass.";
  const verified = await runReview({ files: args.files, authors: args.authors, acceptance: args.acceptance, previousReviewId: delta.reviewId, verifyFixes: true,
    resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: submitted }], sessionRuns: [r.run(0, 30)] }, deps, signal);
  expect(verified.nextStep).toContain("submitted status and evidence text copied unchanged");
  const rewritten = `Keys restored by unmaskIdentity (a.ts:1); reviewer withdrew in ${verified.reviewId}; declared check 135/135 after last edit.`;
  const refused = await runResolve({ reviewId: verified.reviewId, resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: rewritten }], sessionRuns: [r.run(0, 40)] }, r.deps);
  expect(refused).toMatchObject({ pass: false, rejected: [{ id: "R1-OAI-1", reason: expect.stringContaining(`status fixed, evidence ${JSON.stringify(submitted)}`) }] });
  expect(await runResolve({ reviewId: verified.reviewId, resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: submitted }], sessionRuns: [r.run(0, 50)] }, r.deps))
    .toMatchObject({ pass: true, open: [] });
});

test.skipIf(process.platform !== "linux")("current blobs refuse a regular file off Linux without opening it, and still hash a link by its bytes", async () => {
  const r = repo();
  writeFileSync(join(r.cwd, "plain.ts"), "x\n");
  symlinkSync("plain.ts", join(r.cwd, "link.ts"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const opens = spyOn(fs, "openSync");
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    await expect(currentBlobs(spawnExec(), "git", r.cwd, ["plain.ts"])).rejects.toThrow("plain.ts: on win32 the opened file cannot be verified");
    expect(opens.mock.calls.filter(([path]) => String(path).endsWith("plain.ts"))).toEqual([]);
    const linkBlob = Bun.spawnSync(["git", "hash-object", "--stdin"], { cwd: r.cwd, stdin: Buffer.from("plain.ts"), stdout: "pipe" }).stdout.toString().trim();
    expect((await currentBlobs(spawnExec(), "git", r.cwd, ["link.ts"])).get("link.ts")).toBe(linkBlob);
  } finally {
    Object.defineProperty(process, "platform", platform);
    opens.mockRestore();
  }
});

test("the baseline must be exactly the chain's diff base, and a filtered file cannot take pre-existing scope", async () => {
  const older = scopedChain(1);
  const review = await runReview(older.args, older.deps, signal);
  const ancestor = Bun.spawnSync(["git", "rev-parse", "HEAD~1"], { cwd: older.r.cwd, stdout: "pipe" }).stdout.toString().trim();
  const ancestorCommand = baselineCommandAt(ancestor);
  const runs = [older.r.run(1, 5, 6, probeCommand), older.r.run(1, 7, 8, ancestorCommand)];
  await expect(runReview({ ...older.args, previousReviewId: review.reviewId, sessionRuns: runs,
    probeResults: [older.scoped({ baseline: { revision: ancestor, command: ancestorCommand, exitCode: 1, output: "x" } })] }, older.deps, signal))
    .rejects.toThrow("is not the chain's diff base");
  // A clean filter at review time: a copy swapped for the filter's output hashes to the recorded blob, so the path is refused
  // even after the attribute is gone (the round recorded that its bytes were converted).
  const filtered = scopedChain(1);
  Bun.spawnSync(["git", "config", "filter.upper.clean", "tr a-z A-Z"], { cwd: filtered.r.cwd });
  writeFileSync(join(filtered.r.cwd, ".gitattributes"), "a.ts filter=upper\n");
  const filteredReview = await runReview(filtered.args, filtered.deps, signal);
  fs.rmSync(join(filtered.r.cwd, ".gitattributes"));
  const row = readCrossReviewRecords(filtered.r.ledger).findLast((item) => item.type === "cross-review")!;
  const manifest = JSON.parse(fs.readFileSync(join(row.snapshotDir, "manifest.json"), "utf8")) as { path: string; file: string }[];
  writeFileSync(join(row.snapshotDir, manifest.find((entry) => entry.path === "a.ts")!.file), SIX.replace("l6 = 6", "l6 = 60").toUpperCase());
  await expect(runReview({ ...filtered.args, previousReviewId: filteredReview.reviewId, sessionRuns: filtered.runs(),
    probeResults: [filtered.scoped(filtered.baselineEvidence())] }, filtered.deps, signal)).rejects.toThrow("is converted on its way into Git");
  // core.autocrlf converts without any attribute.
  const crlf = scopedChain(1);
  Bun.spawnSync(["git", "config", "core.autocrlf", "input"], { cwd: crlf.r.cwd });
  const crlfReview = await runReview(crlf.args, crlf.deps, signal);
  await expect(runReview({ ...crlf.args, previousReviewId: crlfReview.reviewId, sessionRuns: crlf.runs(),
    probeResults: [crlf.scoped(crlf.baselineEvidence())] }, crlf.deps, signal)).rejects.toThrow("is converted on its way into Git");
});

test("a reviewer-attested pre-existing finding closes with its baseline recorded, and the gate treats it as closed", async () => {
  const { r, baseline, baselineCommand, deps, args, answerWith, resolveWith, runs, scoped, baselineEvidence } = scopedChain(1);
  const review = await runReview(args, deps, signal);
  await expect(r.gate()).rejects.toThrow(/review required/i);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const probe = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal);
  expect(probe.verdicts).toMatchObject([{ id: "R1-OAI-1", verdict: "preexisting" }]);
  const rows = readCrossReviewRecords(r.ledger).filter((row) => row.type === "cross-review");
  expect(rows.at(-1)).toMatchObject({ probeResults: [{ findingId: "R1-OAI-1", baseline: { revision: baseline, command: baselineCommand, exitCode: 1 } }] });
  // The reviewer saw the observed runs' output, not the excerpts the author typed.
  const shown = JSON.parse(fs.readFileSync(join(rows.at(-1)!.snapshotDir, "probe-results.json"), "utf8")) as { output: string; baseline: { output: string } }[];
  expect(shown[0]!.output).not.toContain("failed");
  expect(shown[0]!.baseline.output).not.toContain("failed the same way");
  const result = await resolveWith(probe.reviewId, "preexisting", [r.run(0, 10)]);
  expect(result).toMatchObject({ pass: true, open: [] });
  const resolveRow = readCrossReviewRecords(r.ledger).findLast((row) => row.type === "cross-review-resolve");
  expect(resolveRow).toMatchObject({ pass: true, resolutions: [{ id: "R1-OAI-1", status: "preexisting", baseline }] });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
  // The attestation binds to the finding file's bytes: a symlink to a copy of them is a different file.
  const bytes = fs.readFileSync(join(r.cwd, "a.ts"));
  writeFileSync(join(r.cwd, "copy.txt"), bytes);
  fs.rmSync(join(r.cwd, "a.ts"));
  symlinkSync("copy.txt", join(r.cwd, "a.ts"));
  expect(await resolveWith(probe.reviewId, "preexisting", [r.run(0, 20)])).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
  // So does an edit.
  fs.rmSync(join(r.cwd, "a.ts"));
  r.put("a.ts", SIX.replace("l6 = 6", "l6 = 61"));
  expect(await resolveWith(probe.reviewId, "preexisting", [r.run(0, 30)])).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
});

test.skipIf(process.platform !== "linux")("scope binds to the entry type read with the blob, not a later lstat", async () => {
  const { r, deps, args, answerWith, runs, scoped, baselineEvidence } = scopedChain(1);
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const probe = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal);
  // A link whose target text equals the reviewed bytes has the same blob id; it turns back into a regular file right after hashing.
  const content = SIX.replace("l6 = 6", "l6 = 60");
  const file = join(r.cwd, "a.ts");
  fs.rmSync(file);
  symlinkSync(content, file);
  let swapped = false;
  const exec: typeof r.deps.exec = async (command, args, options) => {
    const result = await r.deps.exec(command, args, options);
    if (!swapped && args.join(" ") === "hash-object --no-filters --stdin") { swapped = true; fs.rmSync(file); writeFileSync(file, content); }
    return result;
  };
  const result = await runResolve({ reviewId: probe.reviewId, resolutions: [{ id: "R1-OAI-1", status: "preexisting", evidence: "baseline and current runs fail the same way" }],
    sessionRuns: [r.run(0, 10)] }, { ...r.deps, exec });
  expect(swapped).toBe(true);
  expect(result).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
});

test("a scoped decision requires consistent recorded kinds for every reviewed file", async () => {
  const { r, deps, args, answerWith, runs, scoped, baselineEvidence } = scopedChain(1, "needs-run", ["a.ts", "b.ts"]);
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const probe = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal);
  // Simulate a historical review of link bytes while the observed worktree contains ordinary files.
  const rows = deps.readAll().map(row => row.type === "cross-review" && row.reviewId === review.reviewId
    ? { ...row, files: row.files.map(file => file.path === "b.ts" ? { ...file, symlink: true as const } : file) } : row);
  const result = await runResolve({ reviewId: probe.reviewId, resolutions: [{ id: "R1-OAI-1", status: "preexisting", evidence: "Observed baseline" }],
    sessionRuns: [r.run(0, 20)] }, { ...deps, readAll: () => rows });
  expect(result).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
});

test("a platform verdict needs platform evidence on a located finding", async () => {
  const { r, deps, args, answerWith, resolveWith, runs, scoped } = scopedChain(6);
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "platform", why: "Refuses on win32" }] });
  const observed = runs();
  // Blank optional fields claim nothing: the result is a plain probe and still cannot close the finding.
  const blanks = { platform: "", baseline: { revision: "", command: "", exitCode: 0, output: "" } };
  await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: observed,
    probeResults: [scoped({ baseline: { ...blanks.baseline, output: "failed there too" } })] }, deps, signal)).rejects.toThrow("baseline.revision must be the full commit sha");
  await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: observed,
    probeResults: [scoped({ baseline: [{ revision: "HEAD", command: "test", exitCode: 1, output: "failed" }] })] }, deps, signal)).rejects.toThrow("baseline.revision must be the full commit sha");
  const bare = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: observed, probeResults: [scoped(blanks)] }, deps, signal);
  expect(bare.verdicts).toMatchObject([{ id: "R1-OAI-1", verdict: "unresolved", why: expect.stringContaining("no platform evidence") }]);
  expect(await resolveWith(bare.reviewId, "platform", [r.run(0, 10)])).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
  // Platform scope may cover a changed line (line 6), but needs a real non-Linux platform name.
  const other = scopedChain(6);
  const second = await runReview(other.args, other.deps, signal);
  other.answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "platform", why: "Refuses on win32" }] });
  const otherRuns = other.runs();
  for (const platform of ["linux", "linux64"])
    await expect(runReview({ ...other.args, previousReviewId: second.reviewId, sessionRuns: otherRuns, probeResults: [other.scoped({ platform })] }, other.deps, signal))
      .rejects.toThrow("platform must name a non-Linux");
  const attested = await runReview({ ...other.args, previousReviewId: second.reviewId, sessionRuns: otherRuns, probeResults: [other.scoped({ platform: "win32" })] }, other.deps, signal);
  expect(attested.verdicts).toMatchObject([{ verdict: "platform" }]);
  expect(await other.resolveWith(attested.reviewId, "platform", [other.r.run(0, 10)])).toMatchObject({ pass: true, open: [] });
  expect(readCrossReviewRecords(other.r.ledger).findLast((row) => row.type === "cross-review-resolve"))
    .toMatchObject({ resolutions: [{ status: "platform", platform: "win32" }] });
  // A finding without a line cannot take a scope.
  const unlocated = scopedChain(undefined);
  const third = await runReview(unlocated.args, unlocated.deps, signal);
  await expect(runReview({ ...unlocated.args, previousReviewId: third.reviewId, sessionRuns: unlocated.runs(), probeResults: [unlocated.scoped({ platform: "win32" })] }, unlocated.deps, signal))
    .rejects.toThrow("scope evidence needs a finding that names a reviewed file and line");
});

test("a finding on or next to a line the diff changed, or in new code, cannot be closed as pre-existing", async () => {
  for (const line of [5, 6]) {
    const { deps, args, runs, scoped, baselineEvidence } = scopedChain(line);
    const review = await runReview(args, deps, signal);
    await expect(runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal))
      .rejects.toThrow(`a.ts:${line} is changed since baseline`);
  }
  // A file absent at the baseline is new code.
  const fresh = repo();
  const finding = { findings: [{ severity: "blocker", kind: "defect", file: "a.ts", line: 1, claim: "Defect", why: "fixture", proof: "reasoned" }] };
  const freshDeps = { ...fresh.deps, complete: async () => ({ model: "openai-codex/gpt-6-astra", text: JSON.stringify(finding) }) };
  const freshArgs = { files: ["a.ts"], authors: ["anthropic/claude-opus-5-5"], acceptance: "Scoped closure", checks: [check] };
  const evidenceAt = (cwd: string) => {
    const sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd, stdout: "pipe" }).stdout.toString().trim();
    return { findingId: "R1-OAI-1", command: probeCommand, exitCode: 1, output: "failed", baseline: { revision: sha, command: baselineCommandAt(sha), exitCode: 1, output: "failed" } };
  };
  const newFile = await runReview(freshArgs, freshDeps, signal);
  const freshEvidence = evidenceAt(fresh.cwd);
  const freshRuns = [fresh.run(1, 5, 6, probeCommand), fresh.run(1, 7, 8, freshEvidence.baseline.command)];
  await expect(runReview({ ...freshArgs, previousReviewId: newFile.reviewId, sessionRuns: freshRuns, probeResults: [freshEvidence] }, freshDeps, signal))
    .rejects.toThrow("is not a regular file at baseline");
  // A committed review: HEAD holds the reviewed change, so it is not a baseline.
  const committed = repo();
  committed.commitCandidate(["a.ts"]);
  const committedDeps = { ...committed.deps, complete: freshDeps.complete };
  const range = await runReview({ ...freshArgs, base: committed.baseSha }, committedDeps, signal);
  const committedEvidence = evidenceAt(committed.cwd);
  const committedRuns = [committed.run(1, 5, 6, probeCommand), committed.run(1, 7, 8, committedEvidence.baseline.command)];
  await expect(runReview({ ...freshArgs, previousReviewId: range.reviewId, sessionRuns: committedRuns, probeResults: [committedEvidence] }, committedDeps, signal))
    .rejects.toThrow("is not the chain's diff base");
});

test("a later owner confirmation or a later change to any reviewed file voids a scope verdict, and scope verdicts outside a scoped probe are unresolved", async () => {
  const { r, deps, args, answerWith, resolveWith, runs, scoped, baselineEvidence } = scopedChain(1, "needs-run", ["a.ts", "b.ts"]);
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const probe = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal);
  expect(probe.verdicts).toMatchObject([{ verdict: "preexisting" }]);
  // A delta round cannot attest a scope: its preexisting answer is recorded as unresolved.
  r.put("b.ts", "export const b = 3;\n");
  const delta = await runReview({ files: args.files, authors: args.authors, acceptance: args.acceptance, previousReviewId: probe.reviewId }, deps, signal);
  expect(delta.verdicts).toMatchObject([{ id: "R1-OAI-1", verdict: "unresolved", why: expect.stringContaining("judged only in a probe round") }]);
  // The attestation judged the whole diff; b.ts changed since (it could add a caller), so it no longer closes the finding.
  expect(await resolveWith(delta.reviewId, "preexisting", [r.run(0, 10)])).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
});

test("a confirmation after the scope verdict reopens the finding", async () => {
  const { r, deps, args, answerWith, resolveWith, runs, scoped, baselineEvidence } = scopedChain(1, "needs-run", ["a.ts", "b.ts"]);
  const review = await runReview(args, deps, signal);
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "preexisting", why: "Same failure at baseline" }] });
  const probe = await runReview({ ...args, previousReviewId: review.reviewId, sessionRuns: runs(), probeResults: [scoped(baselineEvidence())] }, deps, signal);
  r.put("b.ts", "export const b = 3;\n");
  answerWith({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "confirmed", why: "Diff widens it" }] });
  const delta = await runReview({ files: args.files, authors: args.authors, acceptance: args.acceptance, previousReviewId: probe.reviewId }, deps, signal);
  expect(delta.verdicts).toMatchObject([{ id: "R1-OAI-1", verdict: "confirmed" }]);
  const result = await resolveWith(delta.reviewId, "preexisting", [r.run(0, 10)]);
  expect(result).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
});

test("pre-existing scope binds to the finding's own reviewed copy, its recorded blob and raw baseline bytes", async () => {
  // The file changed after the round that raised the finding: its line no longer locates the code.
  const moved = scopedChain(1, "reasoned", ["a.ts", "b.ts"]);
  const first = await runReview(moved.args, moved.deps, signal);
  moved.r.put("a.ts", `// one\n// two\n${SIX.replace("l6 = 6", "l6 = 60")}`);
  moved.answerWith({ findings: [] });
  const delta = await runReview({ files: moved.args.files, authors: moved.args.authors, acceptance: moved.args.acceptance, previousReviewId: first.reviewId }, moved.deps, signal);
  await expect(runReview({ ...moved.args, previousReviewId: delta.reviewId, sessionRuns: moved.runs(), probeResults: [moved.scoped(moved.baselineEvidence())] }, moved.deps, signal))
    .rejects.toThrow("changed after the round that raised this finding");
  // A reviewed copy that no longer matches its recorded blob is not compared.
  const tampered = scopedChain(1);
  const review = await runReview(tampered.args, tampered.deps, signal);
  const row = readCrossReviewRecords(tampered.r.ledger).findLast((item) => item.type === "cross-review")!;
  const manifest = JSON.parse(fs.readFileSync(join(row.snapshotDir, "manifest.json"), "utf8")) as { path: string; file: string }[];
  writeFileSync(join(row.snapshotDir, manifest.find((entry) => entry.path === "a.ts")!.file), SIX);
  await expect(runReview({ ...tampered.args, previousReviewId: review.reviewId, sessionRuns: tampered.runs(), probeResults: [tampered.scoped(tampered.baselineEvidence())] }, tampered.deps, signal))
    .rejects.toThrow("no longer matches its recorded blob");
  // Baseline bytes are compared raw: an invalid UTF-8 byte replaced by U+FFFD is a change.
  const raw = scopedChain(1);
  writeFileSync(join(raw.r.cwd, "a.ts"), Buffer.concat([Buffer.from("// "), Buffer.from([0xff]), Buffer.from("\n"), Buffer.from(SIX)]));
  raw.r.commitCandidate(["a.ts"]);
  writeFileSync(join(raw.r.cwd, "a.ts"), Buffer.concat([Buffer.from("// "), Buffer.from([0xef, 0xbf, 0xbd]), Buffer.from("\n"), Buffer.from(SIX)]));
  const rawReview = await runReview(raw.args, raw.deps, signal);
  const rawHead = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: raw.r.cwd, stdout: "pipe" }).stdout.toString().trim();
  const rawCommand = baselineCommandAt(rawHead);
  await expect(runReview({ ...raw.args, previousReviewId: rawReview.reviewId, sessionRuns: [raw.r.run(1, 5, 6, probeCommand), raw.r.run(1, 7, 8, rawCommand)],
    probeResults: [raw.scoped({ baseline: { revision: rawHead, command: rawCommand, exitCode: 1, output: "x" } })] }, raw.deps, signal))
    .rejects.toThrow("a.ts:1 is changed since baseline");
});

test("round 1 diffs against exactly the HEAD it records, or refuses", async () => {
  const chain = scopedChain(1);
  let moved = false;
  const exec: typeof chain.deps.exec = async (command, args, options) => {
    const result = await chain.deps.exec(command, args, options);
    if (!moved && args.join(" ") === "rev-parse --verify -q HEAD") {
      moved = true;
      Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "moved"], { cwd: chain.r.cwd });
    }
    return result;
  };
  await expect(runReview(chain.args, { ...chain.deps, exec }, signal)).rejects.toThrow("HEAD moved while the change was being collected");
  expect(moved).toBe(true);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("current blobs refuse an unreadable path instead of calling it deleted, and hash a link by its own bytes", async () => {
  const r = repo();
  mkdirSync(join(r.cwd, "sub"));
  writeFileSync(join(r.cwd, "sub", "a.ts"), "x\n");
  chmodSync(join(r.cwd, "sub"), 0o000);
  try {
    await expect(currentBlobs(spawnExec(), "git", r.cwd, ["sub/a.ts"])).rejects.toThrow();
  } finally { chmodSync(join(r.cwd, "sub"), 0o755); }
  writeFileSync(join(r.cwd, "target.txt"), "outside bytes\n");
  symlinkSync("target.txt", join(r.cwd, "link.ts"));
  const linkBlob = Bun.spawnSync(["git", "hash-object", "--stdin"], { cwd: r.cwd, stdin: Buffer.from("target.txt"), stdout: "pipe" }).stdout.toString().trim();
  expect((await currentBlobs(spawnExec(), "git", r.cwd, ["link.ts"])).get("link.ts")).toBe(linkBlob);
});

test.each([false, true])("markerless gate retains a first resolve that observes both success and failure (committed: %s)", async (committed) => {
  const r = repo();
  const { reviewId } = await r.review();
  expect((await r.resolve(reviewId, [r.run(0, 10), r.run(1, 20)])).pass).toBe(false);
  await expect(r.gateWithoutDeclaration(committed)).rejects.toThrow(/review required/i);
  expect((await r.resolve(reviewId, [r.run(0, 30)])).pass).toBe(true);
  await expect(r.gateWithoutDeclaration(committed)).resolves.toMatchObject({ decision: { uncovered: [] } });
});

test("a clean-to-dirty race cannot bind unchecked worktree bytes", async () => {
  const r = repo();
  r.commitCandidate(["a.ts"]);
  const exec = spawnExec();
  const head = (await exec("git", ["rev-parse", "HEAD:a.ts"], { cwd: r.cwd })).stdout.trim();
  const gate = await runGate({ cwd: r.cwd, files: ["a.ts"], ledgerPath: r.ledger, exec: async (cmd, args, options) => {
    const result = await exec(cmd, args, options);
    if (args.includes("status")) r.put("a.ts", "export const stop = () => process.kill(1);\n");
    return result;
  } });
  const dirty = (await exec("git", ["hash-object", "a.ts"], { cwd: r.cwd })).stdout.trim();
  expect(gate.gateBlobs?.["a.ts"]).toBe(head);
  expect(gate.gateBlobs?.["a.ts"]).not.toBe(dirty);
});

test("a commit after status cannot seal unchecked HEAD bytes", async () => {
  const r = repo();
  r.commitCandidate(["a.ts"]);
  const exec = spawnExec();
  const head = (await exec("git", ["rev-parse", "HEAD:a.ts"], { cwd: r.cwd })).stdout.trim();
  let moved = false;
  const gate = await runGate({ cwd: r.cwd, files: ["a.ts"], ledgerPath: r.ledger, exec: async (cmd, args, options) => {
    const result = await exec(cmd, args, options);
    if (args.includes("status") && !moved) {
      moved = true;
      r.put("a.ts", "export const stop = () => process.kill(1);\n");
      r.commitCandidate(["a.ts"]);
    }
    return result;
  } });
  const committed = (await exec("git", ["rev-parse", "HEAD:a.ts"], { cwd: r.cwd })).stdout.trim();
  expect(committed).not.toBe(head);
  expect(gate.gateBlobs?.["a.ts"]).toBe(head);
});

test("a publication target cannot disagree with its bound-input observation", async () => {
  const r = repo();
  const { reviewId } = await r.review([r.run(0, 10)], [check], ["contract.txt"]);
  expect((await r.resolve(reviewId)).pass).toBe(true);
  r.put("contract.txt", "changed candidate input\n");
  const exec = spawnExec();
  await expect(runGate({ cwd: r.cwd, files: ["a.ts", "contract.txt"], ledgerPath: r.ledger, highRisk: ["a.ts"], exec: async (cmd, args, options) => {
    if (args.includes("check-attr") && args.includes("contract.txt")) r.put("contract.txt", "original input\n");
    return exec(cmd, args, options);
  } })).rejects.toThrow("changed between publication and bound-input reads");
});

test("markerless code cannot treat an unreadable ledger path as empty history", async () => {
  const r = repo();
  mkdirSync(r.ledger);
  await expect(r.gateWithoutDeclaration(false)).rejects.toThrow("Review ledger is not a regular file");
});

test.skipIf(process.platform === "win32")("markerless gate refuses a dangling ledger symlink", async () => {
  const r = repo();
  symlinkSync("absent-target", r.ledger);
  await expect(r.gateWithoutDeclaration(false)).rejects.toThrow("Review ledger is not a regular file");
});

test.skipIf(process.platform === "win32")("strict ledger refuses post-lookup symlink replacement without O_NOFOLLOW", () => {
  const r = repo();
  const empty = `${r.ledger}.empty`;
  writeFileSync(r.ledger, '{"type":"cross-review","reviewId":"prior"}\n');
  writeFileSync(empty, "");
  const open = fs.openSync;
  const race = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (path !== r.ledger) return open(path, flags, mode);
    fs.renameSync(r.ledger, `${r.ledger}.original`);
    symlinkSync(empty, r.ledger);
    return open(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK, mode);
  });
  try {
    expect(() => readCrossReviewRecords(r.ledger, true)).toThrow("Review ledger was replaced while opening it");
  } finally {
    race.mockRestore();
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("markerless gate preserves a ledger permission error", async () => {
  const r = repo();
  writeFileSync(r.ledger, "");
  chmodSync(r.ledger, 0);
  try {
    await expect(r.gateWithoutDeclaration(false)).rejects.toThrow(/EACCES|permission denied/i);
  } finally {
    chmodSync(r.ledger, 0o600);
  }
});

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

test("replaying a check across review and resolve stores it once without losing another completion or a failure", async () => {
  const r = repo();
  const first = r.run(0, 10, 11);
  const second = r.run(0, 10, 13);
  const { reviewId } = await r.review([first]);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await r.resolve(reviewId, [first, second])).toMatchObject({ pass: true, acceptanceRun: { from: reviewId } });
    expect(readCrossReviewRecords(r.ledger).at(-1)).toMatchObject({
      acceptedOutcomes: [{ endedAt: first.endedAt }, { endedAt: second.endedAt }],
    });
  }
  const failure = r.run(1, 12, 13);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await r.resolve(reviewId, [first, second, failure])).toMatchObject({ pass: false });
    expect(readCrossReviewRecords(r.ledger).at(-1)).toMatchObject({ failedOutcomes: [{ passed: false, endedAt: failure.endedAt }] });
  }
  await expect(r.gate()).rejects.toThrow("no passed review");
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


test.skipIf(process.platform !== "linux")("publication accepts only the reviewed entry kind, even for equal blob bytes", async () => {
  const r = repo();
  r.put("a.ts", "fixture-target.ts");
  const reviewed = await r.review();
  expect(await r.resolve(reviewed.reviewId, [r.run(0, 10)])).toMatchObject({ pass: true });
  expect(await r.gate()).toMatchObject({ decision: { uncovered: [] } });
  fs.rmSync(join(r.cwd, "a.ts"));
  symlinkSync("fixture-target.ts", join(r.cwd, "a.ts"));
  await expect(r.gate()).rejects.toThrow(/review required/i);
  r.commitCandidate(["a.ts"]);
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: r.cwd }).stdout.toString().trim();
  await expect(runGate({ cwd: r.cwd, files: [], highRisk: ["a.ts"], ledgerPath: r.ledger,
    committedRange: { baseSha: r.baseSha, headSha: head } })).rejects.toThrow(/review required/i);
});

test.skipIf(process.platform !== "linux")("current link fingerprints require a verified parent directory", async () => {
  const r = repo();
  fs.mkdirSync(join(r.cwd, "nested", "sub"), { recursive: true });
  symlinkSync("fixture-target", join(r.cwd, "nested", "sub", "link.ts"));
  expect((await currentBlobs(r.deps.exec, "git", r.cwd, ["nested/sub/link.ts"])).size).toBe(1);
  symlinkSync("nested", join(r.cwd, "alias"));
  await expect(currentBlobs(r.deps.exec, "git", r.cwd, ["alias/sub/link.ts"])).rejects.toThrow("Cannot verify the parent");
});

test("a declared check that moved to the background counts once its job delivery reports the exit code", async () => {
  const r = repo();
  const { reviewId } = await r.review();
  const startedAt = Date.now() + 120_000;
  const backgrounded = (id: string, jobId: string) => [
    { type: "message", timestamp: new Date(startedAt).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: check } }] } },
    { type: "custom", customType: "tool_execution_start", data: { toolCallId: id, startedAt: new Date(startedAt).toISOString() } },
    { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: id, dirs: [r.cwd] } },
    { type: "message", timestamp: new Date(startedAt + 60_000).toISOString(), message: { role: "toolResult", toolName: "bash", timestamp: startedAt + 60_000, toolCallId: id, isError: false, details: { async: { state: "running", jobId, type: "bash" } } } },
  ];
  const delivery = (jobId: string, exitCode: number, status = "completed", extra: Record<string, unknown> = {}) => ({ type: "custom_message", customType: "async-result", timestamp: new Date(startedAt + 200_000).toISOString(), details: { jobs: [null, { jobId, type: "bash", status, exitCode, ...extra }] } });
  const waitSnapshot = (jobId: string, exitCode: number, extra: Record<string, unknown> = { settledAtMs: startedAt + 205_000 }) => ({ type: "message", timestamp: new Date(startedAt + 210_000).toISOString(), message: { role: "toolResult", toolName: "wait", toolCallId: "w1", details: { jobs: [{ id: jobId, type: "bash", status: "completed", exitCode, ...extra }] } } });

  const pending = collectSessionRuns(backgrounded("b0", "job-0"));
  expect(pending[0]?.exitCode).toBeUndefined();
  let launches = 0;
  const deps = { ...r.deps, runCheck: async () => { launches++; return r.run(0, 120_001); } };
  const piped = r.run(0, 10, 11, `${check} | tail`);
  expect(await runResolve({ reviewId, resolutions: [], sessionRuns: [piped, ...pending] }, deps)).toMatchObject({ pass: false });
  expect(launches).toBe(0);
  // A delivery finishes when it is delivered, even if a row carries some other settledAtMs; a null row is skipped.
  expect(collectSessionRuns([...backgrounded("b1", "job-1"), delivery("job-1", 1, "completed", { settledAtMs: startedAt + 150_000 })])[0]).toMatchObject({ exitCode: 1, isError: true, endedAt: startedAt + 200_000 });
  expect(collectSessionRuns([...backgrounded("b2", "job-2"), delivery("job-2", 0, "failed")])[0]?.exitCode).toBeUndefined();
  const viaWait = collectSessionRuns([...backgrounded("b3", "job-3"), waitSnapshot("job-3", 0)]);
  expect(viaWait[0]).toMatchObject({ exitCode: 0, isError: false, endedAt: startedAt + 205_000 });
  // Each source is keyed by its own field: a wait row's stray jobId never credits another run, and a wait row without settledAtMs is not a finish time.
  const keyed = collectSessionRuns([...backgrounded("a5", "job-A"), ...backgrounded("b5", "job-B"), waitSnapshot("job-A", 0, { jobId: "job-B", settledAtMs: startedAt + 205_000 })]);
  expect(keyed.map(run => run.exitCode)).toEqual([0, undefined]);
  expect(collectSessionRuns([...backgrounded("b6", "job-6"), waitSnapshot("job-6", 0, {})])[0]?.exitCode).toBeUndefined();
  writeFileSync(join(r.cwd, "check.sh"), "exit 0\n");
  expect(await r.resolve(reviewId, collectSessionRuns([...backgrounded("b4", "job-4"), delivery("job-4", 0)]))).toMatchObject({ pass: true });
});
