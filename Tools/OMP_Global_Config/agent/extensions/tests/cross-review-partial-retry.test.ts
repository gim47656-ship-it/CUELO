import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Effort } from "@oh-my-pi/pi-ai";
import { chainOf, commandDirs, coveredBlobs, markDuplicates, MAX_WORK_UNIT_CALLS, nextReview, openSessionChains, ReviewerCallError, runGate, runResolve, runReview, spawnExec, workUnitReviews, type Lane, type ReviewDeps, type ReviewInput } from "../lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";
import { integrateTool } from "../../tools/git-finalizer/integrate";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const signal = new AbortController().signal;
const clean = '{"findings":[]}';
const check = "test -s a.ts";
const defect = JSON.stringify({ findings: [{ file: "a.ts", line: 1, severity: "major", claim: "Wrong value", why: "Expected 2", probe: { steps: "Check the value", expectIfReal: "1" } }] });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cross-review-partial-retry-"));
  roots.push(root);
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git("init", "-q", "--template=");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const put = (path: string, text: string) => writeFileSync(join(cwd, path), text);
  put("a.ts", "export const a = 1;\n");
  put("contract.md", "Original contract\n");
  put("context.md", "Original context\n");
  const ledger = join(root, "ledger.jsonl");
  const calls: { lane: Lane; prompt: string }[] = [];
  const model = { anthropic: "anthropic/fixture", openai: "openai/fixture" };
  const data = {
    policy: "v1", effort: "high" as Effort,
    answer: (_lane: Lane, _prompt: string): string | Error => clean,
  };
  const deps: ReviewDeps = {
    cwd, sessionId: "maker", exec: spawnExec(), snapshotRoot: join(root, "snapshots"),
    reviewLedgerPath: ledger,
    readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
    complete: async () => { throw new Error("Unbound completion used"); },
    chooseEffort: async () => data.effort, policyFingerprint: () => data.policy,
    prepareReviewer: async (lane, effort) => {
      const name = model[lane];
      return { model: name, effort, fingerprint: JSON.stringify([name, effort]), complete: async (prompt) => {
        calls.push({ lane, prompt });
        const text = data.answer(lane, prompt);
        if (text instanceof Error) throw new ReviewerCallError(text.message, name, undefined, { cause: text });
        return { model: name, effort, text };
      } };
    },
  };
  const review = (input: Partial<ReviewInput> = {}) => runReview({
    files: ["a.ts"], acceptance: "Review the value and its check", authors: ["anthropic/author", "openai/author"], checks: [check], ...input,
  }, deps, signal);
  const retry = (id: string, input: Partial<ReviewInput> = {}) => review({ files: [], authors: [], acceptance: "", checks: [], previousReviewId: id, ...input });
  const passingRun = (command = check) => {
    const startedAt = Date.now();
    const bash = Bun.spawnSync(["bash", "-c", command], { cwd, env: { PATH: process.env.PATH } });
    expect(bash.exitCode).toBe(0);
    return { tool: "bash" as const, command, exitCode: 0, isError: false, output: "check passed", startedAt, endedAt: Date.now(), dirs: commandDirs(command, cwd) };
  };
  const resolve = (reviewId: string, resolutions: { id: string; status: string; evidence: string }[] = [], command = check) =>
    runResolve({ reviewId, resolutions, sessionRuns: [passingRun(command)] }, deps);
  return { cwd, put, git, calls, data, model, deps, review, retry, resolve, passingRun, ledger };
}

for (const [kind, failure] of [
  ["timeout", new Error("TimeoutError: operation timed out")],
  ["rate limit", new Error("429 rate_limit_error")],
  ["unparsable output", "PASS but no JSON"],
] as const) {
  test(`${kind}: only the failed lane runs again; the completed round alone can pass`, async () => {
    const f = fixture();
    f.data.answer = (lane) => lane === "openai" ? failure : clean;
    const first = await f.review();
    expect(first.passable).toBe(false);
    expect((await f.resolve(first.reviewId)).pass).toBe(false);
    expect(coveredBlobs(f.deps.readAll(), f.cwd).size).toBe(0);
    f.calls.length = 0;
    f.data.answer = () => clean;
    const done = await f.retry(first.reviewId);
    expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
    expect(done).toMatchObject({ round: 1, retryOf: first.reviewId, passable: true, parts: [
      { family: "anthropic", batch: 1, status: "ok", reused: true },
      { family: "openai", batch: 1, status: "ok", reused: false },
    ] });
    expect(chainOf(f.deps.readAll(), done.reviewId)?.map(({ reviewId }) => reviewId)).toEqual([done.reviewId]);
    expect((await f.resolve(done.reviewId)).pass).toBe(true);
    expect(coveredBlobs(f.deps.readAll(), f.cwd).get("a.ts")?.size).toBe(1);
    await expect(f.retry(first.reviewId)).rejects.toThrow("latest reviewId");
  });
}

const invalidations: [string, (f: ReturnType<typeof fixture>) => Partial<ReviewInput> | void][] = [
  ["code blob", (f) => f.put("a.ts", "export const a = 2;\n")],
  ["input blob", (f) => f.put("contract.md", "Revised contract\n")],
  ["reference blob", (f) => f.put("context.md", "Revised context\n")],
  ["acceptance", () => ({ acceptance: "Revised criteria" })],
  ["checks", () => ({ checks: ["test -f a.ts"] })],
  ["policy", (f) => { f.data.policy = "v2"; }],
  ["reviewer model", (f) => { f.model.openai = "openai/replacement"; }],
  ["reviewer effort", (f) => { f.data.effort = "medium" as Effort; }],
];
for (const [kind, change] of invalidations) {
  test(`changed ${kind} invalidates every lane`, async () => {
    const f = fixture();
    f.data.answer = (lane) => lane === "openai" ? new Error("provider offline") : clean;
    const first = await f.review({ inputs: ["contract.md"], references: ["context.md"] });
    f.calls.length = 0;
    const overrides = change(f);
    f.data.answer = () => clean;
    const done = await f.retry(first.reviewId, overrides ?? {});
    expect(f.calls.map(({ lane }) => lane).sort()).toEqual(["anthropic", "openai"]);
    expect(done.passable).toBe(true);
    expect(done.parts.every(({ reused }) => !reused)).toBe(true);
  });
}

test("a changed batch partition invalidates every previously completed part", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? new Error("provider offline") : clean;
  const first = await f.review();
  f.put("b.ts", "// filler\n".repeat(16_000));
  f.put("c.ts", "// filler\n".repeat(16_000));
  f.data.answer = () => clean;
  f.calls.length = 0;
  const done = await f.retry(first.reviewId, { files: ["a.ts", "b.ts", "c.ts"] });
  expect(done.batches).toBe(2);
  expect(f.calls).toHaveLength(4);
  expect(done.parts.every(({ reused }) => !reused)).toBe(true);
});

test("a failed split batch does not cancel or discard its sibling; the same failure on its one retry ends in HOLD", async () => {
  const f = fixture();
  f.deps.now = () => new Date(Date.now() - 25 * 3600_000);
  f.put("a.ts", "// a filler\n".repeat(15_000));
  f.put("b.ts", "// b filler\n".repeat(15_000));
  f.data.answer = (_lane, prompt) => prompt.includes('path="a.ts"') ? new Error("timeout") : clean;
  const first = await f.review({ files: ["a.ts", "b.ts"], authors: ["anthropic/author"] });
  expect(first).toMatchObject({ batches: 2, passable: false });
  f.calls.length = 0;
  const still = await f.retry(first.reviewId);
  expect(f.calls).toHaveLength(1);
  expect(still).toMatchObject({ action: "HOLD", round: 1, passable: false, retryOf: first.reviewId });
  expect(still.nextStep).toContain(`HOLD: ${still.reviewId} retried ${first.reviewId} and failed on the same calls`);
  expect((await f.resolve(still.reviewId)).pass).toBe(false);
  // Resolving the original attempt points at its latest retry instead of advertising a retry that admission refuses.
  expect(await f.resolve(first.reviewId)).toMatchObject({ action: "HOLD", unusable: expect.stringContaining(still.reviewId) });
  f.calls.length = 0;
  f.data.answer = () => clean;
  await expect(f.retry(still.reviewId)).rejects.toThrow("failed on the same calls");
  f.deps.sessionId = "replacement";
  f.deps.now = () => new Date();
  await expect(f.review({ files: ["a.ts", "b.ts"], authors: ["anthropic/author"], acceptance: "Reworded" })).rejects.toThrow("failed on the same calls");
  expect(still.nextStep).not.toContain("before retrying");
  expect(f.calls).toHaveLength(0);
  f.model.openai = "openai/replacement";
  expect((await f.review({ files: ["a.ts", "b.ts"], authors: ["anthropic/author"] })).passable).toBe(true);
});

test("split usage ids belong only to the row that incurred the charge", async () => {
  const f = fixture();
  f.put("a.ts", "// a filler\n".repeat(15_000));
  f.put("b.ts", "// b filler\n".repeat(15_000));
  let n = 0;
  const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: 0 };
  f.deps.prepareReviewer = async lane => ({
    model: f.model[lane], fingerprint: "fixture", complete: async () => {
      const attemptId = `call-${++n}`;
      if (n === 2) throw new ReviewerCallError("timeout", f.model[lane], undefined, undefined, usage, undefined, attemptId);
      return { model: f.model[lane], text: clean, usage, attemptId };
    },
  });
  const first = await f.review({ files: ["a.ts", "b.ts"], authors: ["anthropic/author"] });
  expect(first.passable).toBe(false);
  const done = await f.retry(first.reviewId);
  expect(done.passable).toBe(true);
  expect(f.deps.readAll().filter(row => row.type === "cross-review").map(row => row.reviewers[0])).toMatchObject([
    { accountedAttemptIds: ["call-1", "call-2"], usage: { totalTokens: 2 } },
    { accountedAttemptIds: ["call-3"], usage: { totalTokens: 1 } },
  ]);
});

test("a fully reused lane records no accounted attempt ids on its resumed row", async () => {
  const f = fixture();
  let n = 0;
  f.deps.prepareReviewer = async lane => ({ model: f.model[lane], fingerprint: lane, complete: async () => {
    if (lane === "openai" && n++ === 0) throw new Error("timeout");
    return { model: f.model[lane], text: clean, attemptId: lane, usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: 0 } };
  } });
  const first = await f.review();
  const done = await f.retry(first.reviewId);
  expect(done.passable).toBe(true);
  expect(f.deps.readAll().filter(row => row.type === "cross-review").map(row => row.reviewers.find(reviewer => reviewer.family === "anthropic")?.accountedAttemptIds))
    .toEqual([["anthropic"], []]);
});

test("a corrupt cached answer is called again instead of silently passing", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : defect;
  const first = await f.review();
  writeFileSync(join(first.snapshotDir, "answer-anthropic-1.txt"), clean);
  f.calls.length = 0;
  f.data.answer = () => clean;
  const done = await f.retry(first.reviewId);
  expect(f.calls).toHaveLength(2);
  expect(done.parts.every(({ reused }) => !reused)).toBe(true);
});

test("a failed delta never becomes a successor; its retry uses only the one permitted delta", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
  const failed = await f.review({ previousReviewId: first.reviewId });
  expect(failed).toMatchObject({ round: 2, passable: false });
  expect(f.deps.readAll().filter((r) => r.type === "cross-review" && r.previousReviewId === first.reviewId)).toHaveLength(0);
  expect((await f.resolve(failed.reviewId)).pass).toBe(false);
  f.calls.length = 0;
  f.data.answer = () => clean;
  const done = await f.retry(failed.reviewId);
  expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
  expect(done).toMatchObject({ round: 2, passable: true });
  expect(chainOf(f.deps.readAll(), done.reviewId)?.map(({ reviewId }) => reviewId)).toEqual([first.reviewId, done.reviewId]);
  expect((await f.resolve(done.reviewId, [{ id: first.findings[0]!.id, status: "fixed", evidence: "Corrected value and ran test -s a.ts" }])).pass).toBe(true);
  await expect(f.retry(done.reviewId)).rejects.toThrow("already used its second code-review round");
});

test("a failed verdict-only probe requires its results again and uses the sole probe slot only when complete", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  const probeResults = [{ findingId: first.findings[0]!.id, command: "test -s a.ts", output: "unexpected value", exitCode: 1 }];
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
  const failed = await f.review({ previousReviewId: first.reviewId, probeResults });
  expect(failed).toMatchObject({ round: 2, passable: false });
  await expect(f.retry(failed.reviewId)).rejects.toThrow("submit probeResults again");
  f.calls.length = 0;
  f.data.answer = () => clean;
  const done = await f.retry(failed.reviewId, { probeResults });
  expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
  expect(done).toMatchObject({ round: 2, passable: true });
  expect(chainOf(f.deps.readAll(), done.reviewId)?.map(({ reviewId }) => reviewId)).toEqual([first.reviewId, done.reviewId]);
  await expect(f.retry(done.reviewId, { probeResults })).rejects.toThrow("already used its one probe round");
});

test("a Main model switch cannot replace the original author's required reviewer", async () => {
  const f = fixture();
  f.deps.mainModel = "anthropic/author";
  f.data.answer = () => new Error("timeout");
  const first = await f.review({ authors: ["main"] });
  f.deps.mainModel = "openai/author";
  f.data.answer = () => clean;
  f.calls.length = 0;
  const done = await f.retry(first.reviewId);
  expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
  expect(done).toMatchObject({ round: 1, passable: true });
});

test("repeating an unchanged symbolic main author does not invalidate reusable answers", async () => {
  const f = fixture();
  f.deps.mainModel = "anthropic/author";
  const authors = ["main", "openai/author"];
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
  const first = await f.review({ authors });
  f.data.answer = () => clean;
  f.calls.length = 0;
  expect((await f.retry(first.reviewId, { authors })).passable).toBe(true);
  expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
});

test("a replacement Maker's own author family is independently reviewed on an initial retry", async () => {
  const f = fixture();
  f.deps.mainModel = "anthropic/author";
  f.data.answer = () => new Error("timeout");
  const first = await f.review({ maker: true, authors: ["anthropic/author"] });
  f.deps.mainModel = "openai/author";
  f.deps.sessionId = "replacement";
  f.put("b.ts", "export const b = 2;\n");
  f.data.answer = () => clean;
  f.calls.length = 0;
  const done = await f.retry(first.reviewId, { maker: true, files: ["b.ts"] });
  expect(f.calls.map(({ lane }) => lane).sort()).toEqual(["anthropic", "openai"]);
  expect(done.passable).toBe(true);
});

test("Thin Main's completed parent ID still continues the pending delta after a session handoff", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const parent = await f.review();
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
  const failed = await f.retry(parent.reviewId);
  f.deps.sessionId = "replacement";
  f.data.answer = () => clean;
  f.calls.length = 0;
  f.data.effort = "medium" as Effort;
  const diskBefore = readdirSync(f.deps.snapshotRoot);
  await expect(f.retry(parent.reviewId)).rejects.toThrow("different or unverifiable plan");
  expect(f.calls).toHaveLength(0);
  expect(f.deps.readAll()).toHaveLength(2);
  expect(readdirSync(f.deps.snapshotRoot)).toEqual(diskBefore);
  f.data.effort = "high" as Effort;
  f.data.answer = (lane) => lane === "anthropic" ? new Error("timeout") : clean;
  const handedOffFailure = await f.retry(parent.reviewId);
  expect(handedOffFailure).toMatchObject({ round: 2, retryOf: failed.reviewId, passable: false });
  f.data.answer = () => clean;
  f.calls.length = 0;
  f.data.effort = "medium" as Effort;
  await expect(f.retry(handedOffFailure.reviewId)).rejects.toThrow("different or unverifiable plan");
  expect(f.calls).toHaveLength(0);
  f.deps.sessionId = "maker";
  await expect(f.retry(handedOffFailure.reviewId)).rejects.toThrow("different or unverifiable plan");
  expect(f.calls).toHaveLength(0);
  f.deps.sessionId = "replacement";
  f.data.effort = "high" as Effort;
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const done = await f.retry(handedOffFailure.reviewId);
  expect(f.calls.map(({ lane }) => lane).sort()).toEqual(["anthropic", "openai"]);
  expect(done).toMatchObject({ round: 2, retryOf: handedOffFailure.reviewId, passable: true });
  const [failedRow, completedRow] = f.deps.readAll().filter((row) => row.type === "cross-review").slice(-2) as { planFingerprint?: string }[];
  expect(failedRow!.planFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(completedRow!.planFingerprint).toBe(failedRow!.planFingerprint);
  const probeResults = [{ findingId: done.findings[0]!.id, command: check, output: "unexpected value", exitCode: 1 }];
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
  const failedProbe = await f.retry(done.reviewId, { probeResults });
  expect(failedProbe).toMatchObject({ round: 3, passable: false });
  f.data.answer = () => clean;
  f.calls.length = 0;
  expect(await f.retry(failedProbe.reviewId, { probeResults })).toMatchObject({ round: 3, passable: true });
  expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
});

test.each(["delta", "initial"] as const)("shared ledger prevents concurrent %s review across processes", async (kind) => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? (kind === "delta" ? defect : new Error("timeout")) : clean;
  const parent = await f.review();
  let failed = parent;
  if (kind === "delta") {
    f.put("a.ts", "export const a = 2;\n");
    f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
    failed = await f.retry(parent.reviewId);
  }
  const lockId = kind === "delta" ? parent.reviewId : `initial\0${f.deps.sessionId}\0${realpathSync(f.cwd)}\0a.ts`;
  const key = createHash("sha256").update(`${realpathSync(f.ledger)}\0${lockId}`).digest("hex");
  const path = join(dirname(f.ledger), `.cross-review-${key}`);
  const alias = `${f.deps.snapshotRoot}/ledger-alias`;
  symlinkSync(dirname(f.ledger), alias, "junction");
  f.deps.reviewLedgerPath = join(alias, "ledger.jsonl");
  const processLock = Bun.spawn([process.execPath, "-e", `
    import { tryAcquireFileLock } from "@oh-my-pi/pi-utils";
    const lock = tryAcquireFileLock(process.argv[1]);
    if (!lock) process.exit(1);
    console.log("locked");
    await new Response(Bun.stdin.stream()).text();
    lock.release();
  `, path], { cwd: import.meta.dir, stdin: "pipe", stdout: "pipe" });
  try {
    const { value } = await processLock.stdout.getReader().read();
    expect(new TextDecoder().decode(value).trim()).toBe("locked");
    f.calls.length = 0;
    await expect(f.retry(failed.reviewId)).rejects.toThrow("still running");
    expect(f.calls).toHaveLength(0);
    if (kind === "initial") await expect(f.review()).rejects.toThrow("still running in this session");
    expect(f.calls).toHaveLength(0);
  } finally {
    processLock.kill("SIGKILL");
    await processLock.exited;
  }
  f.data.answer = () => clean;
  expect(await f.retry(failed.reviewId)).toMatchObject({ round: kind === "delta" ? 2 : 1, passable: true });
});

test("a prompt-only change invalidates reuse even when the reviewed blobs and batch count match", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
  const first = await f.review({ userRequest: { messages: ["Original user context"] } });
  expect(f.calls[0]!.prompt).toContain("Original user context");
  f.calls.length = 0;
  f.data.answer = () => clean;
  const done = await f.retry(first.reviewId, { userRequest: { messages: ["Updated user context"] } });
  expect(f.calls.map(({ lane }) => lane).sort()).toEqual(["anthropic", "openai"]);
  expect(f.calls.every(({ prompt }) => prompt.includes("Updated user context"))).toBe(true);
  expect(done.batches).toBe(first.batches);
  const rows = f.deps.readAll().filter((row) => row.type === "cross-review");
  expect(rows[1]!.files).toEqual(rows[0]!.files);
});

test.each(["serialized", "structured", "raw map"] as const)("a %s provider retry deadline blocks premature calls and then allows reuse", async (kind) => {
  const f = fixture();
  const start = new Date(2026, 11, 2, 16, 6).getTime();
  let now = start;
  f.deps.now = () => new Date(now);
  const limit = kind === "serialized" ? new Error('429 rate_limit_error headers={"retry-after":"600"}')
    : Object.assign(new Error("429 rate_limit_error"), {
      headers: kind === "structured" ? new Headers({ "Retry-After": "600" }) : { "retry-after": ["600"] },
    });
  f.data.answer = (lane) => lane === "openai" ? limit : clean;
  const first = await f.review();
  expect(first.nextStep).toContain("retry after 16:16 local time (600s remaining)");
  expect(first.parts.find((part) => part.family === "openai")?.retryAfter).toBe(start + 600_000);
  now += 53_000;
  f.calls.length = 0;
  await expect(f.review({ acceptance: "Try again now" })).rejects.toThrow("547s remaining");
  f.data.answer = () => clean;
  await expect(f.retry(first.reviewId)).rejects.toThrow("retry after 16:16 local time (547s remaining)");
  expect(f.calls).toHaveLength(0);
  expect(f.deps.readAll()).toHaveLength(1);
  const originalModel = f.model.openai;
  f.model.openai = "openai/changed";
  await expect(f.retry(first.reviewId)).rejects.toThrow("547s remaining");
  expect(f.calls).toHaveLength(0);
  f.model.openai = originalModel;
  now = start + 600_000;
  const done = await f.retry(first.reviewId);
  expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
  expect(done).toMatchObject({ round: 1, passable: true });
});

test("a stale read before the lock cannot recreate an already completed initial retry", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
  const failed = await f.review();
  f.data.answer = () => clean;
  expect((await f.retry(failed.reviewId)).passable).toBe(true);
  const read = f.deps.readAll;
  let reads = 0;
  f.deps.readAll = () => ++reads === 2 ? [] : read();
  f.calls.length = 0;
  await expect(f.retry(failed.reviewId)).rejects.toThrow("could not be reread");
  expect(f.calls).toHaveLength(0);
});

test("a same-cwd handoff retains the initial attempt's approved supersedes relationship", async () => {
  const f = fixture();
  const old = await f.review();
  f.data.answer = (lane) => lane === "openai" ? new Error("timeout") : clean;
  const supersedes = [{ reviewId: old.reviewId, reason: "Original scope could not close" }];
  const failed = await f.review({ supersedes });
  f.deps.sessionId = "replacement";
  f.data.answer = (lane) => lane === "anthropic" ? new Error("timeout") : clean;
  const failsAgain = await f.retry(failed.reviewId);
  expect(failsAgain).toMatchObject({ action: "RETRY", passable: false });
  f.data.answer = () => clean;
  const done = await f.retry(failsAgain.reviewId);
  expect(done).toMatchObject({ round: 1, passable: true });
  expect(f.deps.readAll().at(-1)).toMatchObject({ reviewId: done.reviewId, supersedes });
});

test.each(["checked fix", "unrelated check", "unsupported refutation", "document", "brace test"] as const)("fixes-only coverage defect on unchanged code: %s", async (method) => {
  const f = fixture();
  const coverage = JSON.stringify({ findings: [{ file: "a.ts", line: 1, severity: "major", kind: "defect", claim: "No declared check tests criterion 3", why: "The check only tests existence." }] });
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const command = method === "checked fix" ? "bash criterion.test.sh"
    : method === "document" ? "test -s contract.md"
      : method === "brace test" ? "bun test criterion{,-other}.test.ts" : check;
  const path = method === "document" ? "contract.md" : method === "brace test" ? "criterion-other.test.ts" : "criterion.test.sh";
  const first = await f.review(method === "document" || method === "brace test" ? { checks: [check, command] } : {});
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = (lane) => lane === "openai" ? coverage : clean;
  const second = await f.retry(first.reviewId);
  const coverageId = second.findings[0]!.id;
  if (method === "brace test") f.put("criterion.test.ts", 'import { test } from "bun:test"; test("first", () => {});');
  f.put(path, method === "checked fix" ? "grep -Fxq 'export const a = 2;' a.ts\n"
    : method === "brace test" ? 'import {expect, test} from "bun:test"; import {a} from "./a"; test("criterion 3", () => expect(a).toBe(2));'
      : method === "document" ? "Changed contract without a test\n" : "exit 1\n");
  const resolutions = [
    { id: first.findings[0]!.id, status: "fixed", evidence: "Corrected the value" },
    { id: coverageId, status: method === "unsupported refutation" ? "refuted" : "fixed", evidence: `Added ${path}; ${command}` },
  ];
  expect((await f.resolve(second.reviewId, resolutions)).open).toContain(coverageId);
  f.data.answer = () => JSON.stringify({ findings: [], verdicts: resolutions.map(({ id }) => ({ id, verdict: "withdrawn", why: "The new checked test covers it." })) });
  f.calls.length = 0;
  const done = await f.retry(second.reviewId, { verifyFixes: true, resolutions, inputs: [path], checks: [command], sessionRuns: [f.passingRun(command)] });
  expect(done).toMatchObject({ round: 3, passable: true });
  expect(f.calls.every(({ prompt }) => prompt.includes("VERIFY FIXES ONLY") && prompt.includes("CHANGED BOUND INPUTS") && prompt.includes("check passed"))).toBe(true);
  const resolved = await f.resolve(done.reviewId, resolutions, command);
  const closes = method === "checked fix" || method === "brace test";
  expect(resolved).toMatchObject({ pass: closes, open: closes ? [] : [coverageId] });
  await expect(f.retry(done.reviewId, { verifyFixes: true, resolutions })).rejects.toThrow("used all 3 code reviews");
});

test.each(["probe", "delta"] as const)("a needs-run finding becomes blocking only after owner confirmation by %s", async (method) => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [
    { file: "a.ts", line: 1, severity: "major", proof: "needs-run", claim: "Runtime result may be wrong", why: "Needs execution" },
  ] }) : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  expect(first.advisoryFindings).toEqual([id]);
  expect(await f.resolve(first.reviewId)).toMatchObject({ pass: true, open: [], advisoryOpen: [id] });
  const verdicts = [{ id, verdict: "confirmed", why: "The failure was observed." }];
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [], verdicts }) : clean;
  const resolutions = [{ id, status: "fixed", evidence: "Author claim is evidence only." }];
  if (method === "delta") f.put("a.ts", "export const a = 3;\n");
  const checked = await f.retry(first.reviewId, method === "probe"
    ? { probeResults: [{ findingId: id, command: "test a.ts", exitCode: 1, output: "Runtime failure" }] }
    : { resolutions });
  expect(checked.verdicts).toMatchObject([{ id, verdict: "confirmed" }]);
  if (method === "delta") expect(f.calls.at(-1)?.prompt).toContain(resolutions[0]!.evidence);
  expect(await f.resolve(checked.reviewId)).toMatchObject({ pass: false, open: [id] });
});

test.each(["owner", "other", "owner on a new chain"] as const)("BCA-1 gate: a later verdict from %s affects only its confirmed binding", async (reviewer) => {
  const f = fixture();
  f.put("b.ts", "export const b = 1;\n");
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [
    { file: "a.ts", line: 1, severity: "major", proof: "needs-run", claim: "The returned value is wrong", why: "Needs execution" },
  ] }) : clean;
  const input = { files: ["a.ts", "b.ts"], inputs: ["contract.md"] };
  const first = await f.review(input);
  const gate = (path = "a.ts") => runGate({ cwd: f.cwd, files: [path], highRisk: [path], ledgerPath: f.ledger, exec: f.deps.exec });
  expect(await f.resolve(first.reviewId)).toMatchObject({ pass: true, advisoryOpen: [first.findings[0]!.id] });
  expect(await gate()).toMatchObject({ checked: true, decision: { uncovered: [] } });
  const source = reviewer === "owner on a new chain" ? await f.review(input) : first;
  if (reviewer === "owner on a new chain") expect(source.carriedFrom).toBeUndefined();
  const id = source.findings[0]!.id;
  f.data.answer = (lane) => lane === (reviewer === "other" ? "anthropic" : "openai")
    ? JSON.stringify({ findings: [], verdicts: [{ id, verdict: "confirmed", why: "The defect is real." }] }) : clean;
  const probe = await f.retry(source.reviewId, {
    probeResults: [{ findingId: id, command: check, exitCode: 0, output: "The value is still wrong." }],
  });
  expect(probe.passable).toBe(true);
  if (reviewer !== "other") {
    await expect(gate()).rejects.toThrow("have no passed review for their current content");
    expect(await gate("b.ts")).toMatchObject({ checked: true, decision: { uncovered: [] } });
    f.put("a.ts", "export const a = 2;\n");
    f.data.answer = () => clean;
    const delta = await f.retry(probe.reviewId);
    expect(await f.resolve(delta.reviewId, [{ id, status: "fixed", evidence: "Corrected and checked." }])).toMatchObject({ pass: true });
  }
  expect(await gate()).toMatchObject({ checked: true, decision: { uncovered: [] } });
});

test.each(["probe", "fixes-only"] as const)("BCA-1: an acknowledgement cannot close an owner-confirmed finding (%s)", async (method) => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  const resolutions = [{ id, status: "fixed", evidence: "Edited a.ts and ran the declared check." }];
  const confirmation = (lane: Lane) => JSON.stringify({ findings: [],
    verdicts: [{ id, verdict: lane === "openai" ? "confirmed" : "withdrawn", why: "Inspected the evidence." }],
  });
  let tip;
  if (method === "probe") {
    f.data.answer = confirmation;
    const probe = await f.retry(first.reviewId, {
      probeResults: [{ findingId: id, command: check, exitCode: 0, output: "The value is still wrong." }],
    });
    expect(probe.verdicts).toContainEqual(expect.objectContaining({ id, verdict: "confirmed", reviewer: f.model.openai }));
    tip = probe;
  } else {
    f.put("a.ts", "export const a = 3;\n");
    f.data.answer = (lane) => lane === "openai" ? confirmation(lane) : clean;
    const delta = await f.retry(first.reviewId);
    tip = await f.retry(delta.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
    expect(tip.verdicts).toMatchObject([{ id, verdict: "confirmed", reviewer: f.model.openai }]);
    // The verify round spent the third code review: resolve must not offer a fresh review it cannot open.
    expect(await f.resolve(tip.reviewId, resolutions)).toMatchObject({ action: "HOLD", pass: false, open: [id],
      rejected: [{ id, reason: expect.stringContaining("HOLD: This work unit") }] });
  }
  f.put("a.ts", method === "probe" ? "export const a = 2;\n" : "export const a = 1;\nexport const unrelated = 3;\n");
  if (method === "probe") {
    // A delta covers the previous blob, not an edit made after that review.
    f.data.answer = () => clean;
    tip = await f.retry(tip.reviewId);
    expect(await f.resolve(tip.reviewId, resolutions)).toMatchObject({ pass: true, open: [] });
    f.put("a.ts", "export const a = 1;\nexport const unrelated = 4;\n");
  }
  // The acceptance record requires the Bash start to be strictly later than the edit timestamp.
  await Bun.sleep(5);
  const result = await runResolve({ reviewId: tip.reviewId, resolutions,
    unreviewedAcknowledgements: [{ path: "a.ts", evidence: "Current blob exercised" }], sessionRuns: [f.passingRun()] }, f.deps);
  expect(result).toMatchObject({ action: method === "probe" ? "VERIFY" : "HOLD", pass: false, open: [id], acknowledgedUnreviewed: [{ path: "a.ts" }],
    acceptanceRun: { command: check }, rejected: [{ id, reason: expect.stringContaining(method === "probe" ? "previousReviewId" : "HOLD: This work unit") }] });
});

test("BCA-1: an unrelated delta does not close a finding; a current fixes-only withdrawal can", async () => {
  const f = fixture();
  f.put("b.ts", "export const b = 1;\n");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const id = first.findings[0]!.id;
  const answer = (verdict: string) => (lane: Lane) => lane === "openai" ? JSON.stringify({ findings: [],
    verdicts: [{ id, verdict, why: "Inspected the evidence." }],
  }) : clean;
  f.data.answer = answer("confirmed");
  const probe = await f.retry(first.reviewId, {
    probeResults: [{ findingId: id, command: check, exitCode: 0, output: "The original check does not exercise the value." }],
  });
  f.put("b.ts", "export const b = 2;\n");
  f.data.answer = () => clean;
  const delta = await f.retry(probe.reviewId);
  const resolutions = [{ id, status: "fixed", evidence: "Added and ran bash criterion.test.sh." }];
  expect(await f.resolve(delta.reviewId, resolutions)).toMatchObject({ pass: false, open: [id],
    rejected: [{ id, reason: expect.stringContaining("verifyFixes:true") }] });
  f.put("a.ts", "export const a = 2;\n");
  f.put("criterion.test.sh", "grep -Fxq 'export const a = 2;' a.ts\n");
  f.data.answer = answer("withdrawn");
  await Bun.sleep(5);
  const verification = await f.retry(delta.reviewId, { verifyFixes: true, resolutions,
    inputs: ["criterion.test.sh"], checks: ["bash criterion.test.sh"], sessionRuns: [f.passingRun("bash criterion.test.sh")] });
  expect(await f.resolve(verification.reviewId, resolutions, "bash criterion.test.sh")).toMatchObject({ pass: true, open: [] });
});

test("BCA-1: confirmation and withdrawal survive direct resolution; the spent work unit refuses a successor", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  const delta = await f.retry(first.reviewId);
  const answer = (verdict: string) => (lane: Lane) => lane === "openai" ? JSON.stringify({ findings: [],
    verdicts: [{ id, verdict, why: "Inspected the evidence." }],
  }) : clean;
  f.data.answer = answer("confirmed");
  const verification = await f.retry(delta.reviewId, { verifyFixes: true,
    resolutions: [{ id, status: "fixed", evidence: "Corrected the value." }], sessionRuns: [f.passingRun()] });
  expect(verification.nextStep).toContain("used all 3 code reviews");
  f.data.answer = () => clean;
  await expect(f.review()).rejects.toThrow("used all 3 code reviews");
  f.data.answer = answer("withdrawn");
  const probe = await f.retry(verification.reviewId, {
    probeResults: [{ findingId: id, command: "grep -Fx 'export const a = 2;' a.ts", exitCode: 0, output: "export const a = 2;" }],
  });
  expect(await f.resolve(probe.reviewId, [{ id, status: "refuted", evidence: "Owner withdrew on the current probe." }]))
    .toMatchObject({ pass: true, open: [] });
});

test.each(["carried", "full fallback"] as const)("BCA-1: an owner confirmation carries into a %s successor", async (route) => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [
    { ...JSON.parse(defect).findings[0], proof: "reasoned" },
  ] }) : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  const answer = (findingId: string, verdict: string) => (lane: Lane) => lane === "openai" ? JSON.stringify({ findings: [],
    verdicts: [{ id: findingId, verdict, why: "Inspected the evidence." }],
  }) : clean;
  f.data.answer = answer(id, "confirmed");
  const probe = await f.retry(first.reviewId, { probeResults: [{ findingId: id, command: check, exitCode: 0, output: "The value is still 1." }] });
  if (route === "full fallback") f.data.policy = "changed";
  f.data.answer = () => clean;
  const next = await f.review();
  if (route === "full fallback") {
    expect(next.carriedFrom).toBeUndefined();
    expect(await f.resolve(next.reviewId, [{ id: "R0-OAI-1", status: "fixed", evidence: "No new fix." }]))
      .toMatchObject({ pass: false, open: ["R0-OAI-1"], rejected: [{ reason: expect.stringContaining("owning reviewer confirmed") }] });
    return;
  }
  expect(next.carriedFrom).toBe(probe.reviewId);
  f.data.answer = answer("R0-OAI-1", "withdrawn");
  const withdrawal = await f.retry(next.reviewId, {
    probeResults: [{ findingId: "R0-OAI-1", command: "grep -Fx 'export const a = 2;' a.ts", exitCode: 1, output: "" }],
  });
  expect(await f.resolve(withdrawal.reviewId, [{ id: "R0-OAI-1", status: "refuted", evidence: "Owner withdrew on the current probe." }]))
    .toMatchObject({ pass: true, open: [] });
});

test("BCA-1: carrying a finding without showing a fix preserves owner confirmation", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [],
    verdicts: [{ id, verdict: "confirmed", why: "The value is still wrong." }],
  }) : clean;
  const probe = await f.retry(first.reviewId, {
    probeResults: [{ findingId: id, command: check, exitCode: 0, output: "The value is still wrong." }],
  });
  f.data.answer = () => clean;
  const carried = await f.review();
  expect(carried).toMatchObject({ carriedFrom: probe.reviewId, passable: true });
  const resolutions = [{ id: carried.findings[0]!.id, status: "fixed", evidence: "Edited and ran the check." }];
  f.put("a.ts", "export const a = 2;\n");
  expect(await f.resolve(carried.reviewId, resolutions)).toMatchObject({ pass: false, open: [resolutions[0]!.id],
    rejected: [{ id: resolutions[0]!.id, reason: expect.stringContaining(`previousReviewId=${carried.reviewId}`) }] });
  const delta = await f.retry(carried.reviewId);
  expect(await f.resolve(delta.reviewId, resolutions)).toMatchObject({ pass: true, open: [] });
});

test("BCA-1: an unchanged carry preserves the already-reviewed closure of another finding", async () => {
  const f = fixture();
  f.put("b.ts", "export const b = 1;\n");
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: ["a.ts", "b.ts"].map((file) =>
    ({ file, line: 1, severity: "major", claim: `${file} has the wrong value`, why: "Expected 2" })) }) : clean;
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const [a, b] = first.findings;
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [],
    verdicts: [{ id: a!.id, verdict: "confirmed", why: "Still wrong." }],
  }) : clean;
  const probe = await f.retry(first.reviewId, {
    probeResults: [{ findingId: a!.id, command: check, exitCode: 0, output: "Still wrong." }],
  });
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  const delta = await f.retry(probe.reviewId);
  const resolutions = [{ id: a!.id, status: "fixed", evidence: "Corrected a.ts and ran the check." }];
  expect(await f.resolve(delta.reviewId, resolutions)).toMatchObject({ pass: false, open: [b!.id] });
  const carried = await f.review({ files: ["a.ts", "b.ts"] });
  expect(carried).toMatchObject({ carriedFrom: delta.reviewId, passable: true });
  expect(await f.resolve(carried.reviewId)).toMatchObject({ pass: false, open: ["R0-OAI-2"] });
});

test("a fresh review carries an exact-scope open chain as a delta and preserves findings", async () => {
  const f = fixture();
  f.put("a.ts", `export const a = 1;\n${"// unchanged baseline\n".repeat(30)}export const untouched = 73;\n`);
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const prior = await f.review();
  f.put("a.ts", `export const a = 2;\n${"// unchanged baseline\n".repeat(30)}export const untouched = 73;\n`);
  f.data.answer = () => clean;
  f.calls.length = 0;
  const current = await f.review();
  expect(current).toMatchObject({ carriedFrom: prior.reviewId, round: 1, passable: true });
  expect(current.findings).toMatchObject([{ id: "R0-OAI-1", claim: "Wrong value" }]);
  expect(f.calls.every(({ prompt }) => prompt.includes('<delta path="a.ts">') && !prompt.includes("untouched = 73"))).toBe(true);
  expect(f.deps.readAll().at(-1)).toMatchObject({ supersedes: [{ reviewId: prior.reviewId }] });
  expect(await f.resolve(current.reviewId)).toMatchObject({ pass: false, open: ["R0-OAI-1"] });
  expect((await f.resolve(current.reviewId, [{ id: "R0-OAI-1", status: "fixed", evidence: "Corrected the value and ran test -s a.ts" }])).pass).toBe(true);
});

test.each(["policy", "model", "snapshot", "input"] as const)("unsafe chain carry (%s) falls back to a full review", async (kind) => {
  const f = fixture();
  const inputs = kind === "input" ? ["contract.md"] : undefined;
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review({ inputs });
  if (kind === "policy") f.data.policy = "changed";
  if (kind === "model") f.model.openai = "openai/replacement";
  if (kind === "snapshot") f.put("../snapshots/" + first.reviewId + "/f0", "corrupt");
  if (kind === "input") f.put("contract.md", "New contract\n");
  f.calls.length = 0;
  f.data.answer = () => clean;
  const next = await f.review({ inputs });
  expect(next).toMatchObject({ round: 1, passable: true });
  expect(next.carriedFrom).toBeUndefined();
  expect(f.calls.every(({ prompt }) => prompt.includes("ROUND 1: the full change"))).toBe(true);
  expect(f.deps.readAll().at(-1)).toMatchObject({ supersedes: [{ reviewId: first.reviewId }] });
  expect(await f.resolve(next.reviewId)).toMatchObject({ pass: false, open: ["R0-OAI-1"] });
});

test.skipIf(process.platform !== "linux")("carry snapshot fallback verifies the opened worktree entry before reading it", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  f.put("../snapshots/" + first.reviewId + "/f0", "corrupt");
  f.put("a.ts", "export const a = 2;\n");
  f.calls.length = 0;
  const actualReadlink = fs.readlinkSync;
  const reads = spyOn(fs, "readFileSync");
  const absolute = fs.realpathSync(join(f.cwd, "a.ts"));
  let rejectedFd: number | undefined;
  const links = spyOn(fs, "readlinkSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
    const result = Reflect.apply(actualReadlink, fs, [path, options]);
    if (typeof path === "string" && path.startsWith("/proc/self/fd/") && result === absolute) {
      rejectedFd = Number(path.slice("/proc/self/fd/".length));
      return absolute + " (unverified)";
    }
    return result;
  }) as typeof fs.readlinkSync);
  try {
    await expect(f.review()).rejects.toThrow("Cannot verify a.ts; start a new chain");
    expect(rejectedFd).toBeDefined();
    expect(reads.mock.calls.some(([path]) => path === rejectedFd)).toBe(false);
    expect(f.calls).toHaveLength(0);
  } finally {
    links.mockRestore();
    reads.mockRestore();
  }
});

test("only the owner can promote a needs-run finding, and carry remaps the saved probe evidence", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [
    { file: "a.ts", line: 1, severity: "major", proof: "needs-run", claim: "Maybe wrong", why: "Needs a run" },
  ] }) : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  f.data.answer = (lane) => JSON.stringify({ findings: [], verdicts: [{ id, verdict: lane === "anthropic" ? "confirmed" : "unresolved", why: "Inspected run" }] });
  const probe = await f.retry(first.reviewId, { probeResults: [{ findingId: id, command: "test a.ts", exitCode: 1, output: "Probe evidence" }] });
  f.data.answer = () => clean;
  f.calls.length = 0;
  const carried = await f.review();
  expect(carried).toMatchObject({ carriedFrom: probe.reviewId, advisoryFindings: ["R0-OAI-1"] });
  expect(f.calls[0]?.prompt).toContain('"findingId":"R0-OAI-1"');
  expect(f.calls[0]?.prompt).toContain('"id":"R0-OAI-1","verdict":"confirmed"');
  expect(f.calls[0]?.prompt).not.toContain(`"findingId":"${id}"`);
  expect(await f.resolve(carried.reviewId)).toMatchObject({ pass: true, open: [], advisoryOpen: ["R0-OAI-1"] });
});

test("a historical fixed disposition does not automatically cover a different blob", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  const second = await f.retry(first.reviewId);
  const resolutions = [{ id: first.findings[0]!.id, status: "fixed", evidence: "Corrected v2" }];
  expect((await f.resolve(second.reviewId, resolutions)).pass).toBe(true);
  f.put("a.ts", "export const a = 3;\n");
  const third = await runResolve({ reviewId: second.reviewId, resolutions: [],
    unreviewedAcknowledgements: [{ path: "a.ts", evidence: "v3 exercised" }], sessionRuns: [f.passingRun()] }, f.deps);
  expect(third).toMatchObject({ pass: false, open: [resolutions[0]!.id] });
});

test("a pre-existing defect on an untouched line is advisory; the same label on a changed line still blocks", async () => {
  const f = fixture();
  f.put("a.ts", "export const a = 1;\nexport const untouched = 0;\n");
  f.git("add", "a.ts");
  f.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "a");
  f.put("a.ts", "export const a = 2;\nexport const untouched = 0;\n");
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [
    { file: "a.ts", line: 2, severity: "major", origin: "pre-existing", claim: "Old bug", why: "It existed before the change" },
    { file: "a.ts", line: 1, severity: "major", origin: "pre-existing", claim: "Mislabelled", why: "This line changed" },
  ] }) : clean;
  const first = await f.review();
  expect(f.calls[0]?.prompt).toContain('"origin":"change|pre-existing"');
  expect(first).toMatchObject({ preExistingFindings: ["R1-OAI-1"], advisoryFindings: ["R1-OAI-1"] });
  expect(first.nextStep).toContain("report them to the user as separate work");
  expect(await f.resolve(first.reviewId)).toMatchObject({ pass: false, open: ["R1-OAI-2"], advisoryOpen: ["R1-OAI-1"] });
});

test("a review superseding one open chain sees only its delta, new files against HEAD and the changed acceptance", async () => {
  const f = fixture();
  f.put("a.ts", `export const a = 1;\n${"// unchanged baseline\n".repeat(30)}export const untouched = 73;\n`);
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const prior = await f.review();
  f.put("a.ts", `export const a = 2;\n${"// unchanged baseline\n".repeat(30)}export const untouched = 73;\n`);
  f.put("b.ts", "export const b = 1;\n");
  f.calls.length = 0;
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [{ file: "b.ts", severity: "major", claim: "b misses the revised criterion", why: "No line to anchor" }] }) : clean;
  const next = await f.review({ files: ["a.ts", "b.ts"], acceptance: "Revised criteria", supersedes: [{ reviewId: prior.reviewId, reason: "the user changed the acceptance" }] });
  expect(next).toMatchObject({ carriedFrom: prior.reviewId, round: 1, passable: true });
  expect(next.findings.map(({ id }) => id)).toEqual(["R0-OAI-1", "R1-OAI-1"]);
  expect(next.advisoryFindings ?? []).not.toContain("R1-OAI-1");
  for (const { prompt } of f.calls) { if (process.env.XR_DEBUG) console.log("CALL", prompt.includes("<delta path=\"a.ts\""), prompt.includes("<delta path=\"b.ts\""), JSON.stringify(ids), prompt.slice(0, 1500).replace(/\n/g, " | "));
    expect(prompt).toContain('<delta path="a.ts">');
    expect(prompt).toContain('<new-file path="b.ts">');
    expect(prompt).not.toContain("untouched = 73");
    expect(prompt).toContain("ACCEPTANCE CHANGED");
    expect(prompt).toContain("Review the value and its check");
  }
  expect(f.deps.readAll().at(-1)).toMatchObject({ supersedes: [{ reviewId: prior.reviewId, reason: "the user changed the acceptance" }] });
});

test("a superseding delta under the same acceptance keeps unanchored new findings advisory", async () => {
  const f = fixture();
  f.put("b.ts", "export const b = 1;\n");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const prior = await f.review({ files: ["a.ts", "b.ts"] });
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [
    { file: "b.ts", line: 1, severity: "major", claim: "Untouched file", why: "Not in the delta" },
    { file: "a.ts", line: 1, severity: "major", claim: "Changed line", why: "In the delta" },
  ] }) : clean;
  const next = await f.review({ files: ["a.ts"], supersedes: [{ reviewId: prior.reviewId, reason: "the blocking finding needs a new chain" }] });
  expect(next.carriedFrom).toBe(prior.reviewId);
  expect(next.findings.filter(({ id }) => id.startsWith("R1-"))).toMatchObject([
    { id: "R1-OAI-1", outsideChange: "unanchored" },
    { id: "R1-OAI-2" },
  ]);
  expect(next.findings.find(({ id }) => id === "R1-OAI-2")?.outsideChange).toBeUndefined();
  expect(next.advisoryFindings).toEqual(["R1-OAI-1"]);
});

test("a fixes-only round keeps an off-delta finding as advisory instead of discarding the answer", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  const delta = await f.retry(first.reviewId);
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({
    findings: [{ file: "a.ts", line: 9, severity: "major", claim: "Unrelated", why: "Not in the delta" }],
    verdicts: [{ id, verdict: "withdrawn", why: "Fixed." }],
  }) : clean;
  const verify = await f.retry(delta.reviewId, { verifyFixes: true, resolutions: [{ id, status: "fixed", evidence: "Corrected the value." }], sessionRuns: [f.passingRun()] });
  expect(verify.reviewers.map(({ status }) => status)).toEqual(["ok", "ok"]);
  expect(verify.findings).toMatchObject([{ id: "R3-OAI-1", outsideChange: "unanchored" }]);
  expect(verify.advisoryFindings).toEqual(["R3-OAI-1"]);
});

test("every chain linked by supersedes shares one cap of three code reviews", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  f.put("a.ts", "export const a = 2;\n");
  const second = await f.review({ supersedes: [{ reviewId: first.reviewId, reason: "round 1 alone cannot close it" }] });
  expect(second.carriedFrom).toBe(first.reviewId);
  f.put("a.ts", "export const a = 3;\n");
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [{ file: "a.ts", line: 1, severity: "major", claim: "Still wrong", why: "x" }] }) : clean;
  const third = await f.retry(second.reviewId);
  expect(third.nextStep).toContain("used all 3 code reviews");
  expect(third.nextStep).not.toContain("verifyFixes:true");
  f.put("a.ts", "export const a = 4;\n");
  await expect(f.review({ supersedes: [{ reviewId: third.reviewId, reason: "the chain cannot close any more" }] })).rejects.toThrow("used all 3 code reviews");
  await expect(f.retry(third.reviewId)).rejects.toThrow("used all 3 code reviews");
  await expect(f.retry(third.reviewId, { verifyFixes: true, resolutions: [{ id: "R2-OAI-1", status: "fixed", evidence: "Corrected." }], sessionRuns: [f.passingRun()] }))
    .rejects.toThrow("used all 3 code reviews");
});

test("the work unit counts successor branches as well as predecessors", () => {
  const row = (reviewId: string, supersedes?: string) => ({ type: "cross-review", ts: "2026-12-05T00:00:00.000Z", reviewId, sessionId: "s", root: "/r",
    round: 1, passable: true, files: [], findings: [], reviewers: [], skipped: [], authors: [], highRisk: false, triggers: [], snapshotDir: "/s",
    ...(supersedes ? { supersedes: [{ reviewId: supersedes, reason: "branch of the same task" }] } : {}) });
  const records = [row("A"), row("B", "A"), row("C", "A")] as unknown as Parameters<typeof workUnitReviews>[0];
  for (const start of ["A", "B", "C"]) expect(workUnitReviews(records, [start]).count).toBe(3);
});

test("a named successor from another cwd falls back to a full review but keeps the open blocker", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const prior = await f.review();
  mkdirSync(join(f.cwd, "sub"));
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  const next = await runReview({ files: ["../a.ts"], acceptance: "Review the value and its check", authors: ["anthropic/author", "openai/author"], checks: [check],
    supersedes: [{ reviewId: prior.reviewId, reason: "continued from a subdirectory" }] }, { ...f.deps, cwd: join(f.cwd, "sub") }, signal);
  expect(next.carriedFrom).toBeUndefined();
  expect(next.findings).toMatchObject([{ id: "R0-OAI-1", claim: "Wrong value" }]);
  expect(await f.resolve(next.reviewId)).toMatchObject({ pass: false, open: ["R0-OAI-1"] });
});

test("naming a chain while listing only a file new to it carries the chain and diffs the tracked file against HEAD", async () => {
  const f = fixture();
  f.put("b.ts", `export const top = 1;\n${"// gap\n".repeat(30)}export const distant = 7;\n`);
  f.git("add", "b.ts");
  f.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "b");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const prior = await f.review();
  f.put("a.ts", "export const a = 2;\n");
  f.put("b.ts", `export const top = 2;\n${"// gap\n".repeat(30)}export const distant = 7;\n`);
  f.data.answer = () => clean;
  f.calls.length = 0;
  const next = await f.review({ files: ["b.ts"], supersedes: [{ reviewId: prior.reviewId, reason: "the task moved on to b.ts" }] });
  expect(next).toMatchObject({ carriedFrom: prior.reviewId, findings: [{ id: "R0-OAI-1" }] });
  for (const { prompt } of f.calls) { if (process.env.XR_DEBUG) console.log("CALL", prompt.includes("<delta path=\"a.ts\""), prompt.includes("<delta path=\"b.ts\""), JSON.stringify(ids), prompt.slice(0, 1500).replace(/\n/g, " | "));
    expect(prompt).toContain('<delta path="a.ts">');
    expect(prompt).toContain('<diff path="b.ts">');
    expect(prompt).not.toContain("distant = 7");
  }
});

test.each(["file", "parent directory"] as const)("an auto-included file of the superseded chain behind a symbolic link (%s) is not read", async (where) => {
  const f = fixture();
  mkdirSync(join(f.cwd, "src"));
  f.put("src/b.ts", "export const b = 1;\n");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const prior = await f.review({ files: ["a.ts", "src/b.ts"] });
  const outside = join(dirname(f.cwd), "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "b.ts"), "export const marker = 'outside the repository';\n");
  if (where === "file") {
    rmSync(join(f.cwd, "src/b.ts"));
    symlinkSync(join(outside, "b.ts"), join(f.cwd, "src/b.ts"));
  } else {
    rmSync(join(f.cwd, "src"), { recursive: true });
    symlinkSync(outside, join(f.cwd, "src"));
  }
  f.put("a.ts", "export const a = 2;\n");
  f.calls.length = 0;
  await expect(f.review({ supersedes: [{ reviewId: prior.reviewId, reason: "continue with a.ts only" }] })).rejects.toThrow("symbolic link");
  expect(f.calls).toHaveLength(0);
});

test("an ordinary directory whose name starts with two dots is still auto-included", async () => {
  const f = fixture();
  mkdirSync(join(f.cwd, "..cache"));
  f.put("..cache/b.ts", "export const b = 1;\n");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const prior = await f.review({ files: ["a.ts", "..cache/b.ts"] });
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  const next = await f.review({ supersedes: [{ reviewId: prior.reviewId, reason: "continue with a.ts only" }] });
  expect(next).toMatchObject({ carriedFrom: prior.reviewId, passable: true });
});

test("a platform closure is not carried into a successor chain", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [], verdicts: [{ id, verdict: "platform", why: "Refuses on win32." }] }) : clean;
  const probe = await f.retry(first.reviewId, { sessionRuns: [f.passingRun()],
    probeResults: [{ findingId: id, command: check, exitCode: 0, output: "refused on win32", platform: "win32" }] });
  // No acceptance run: the scoped resolution is recorded, but the chain stays open.
  const scoped = await runResolve({ reviewId: probe.reviewId, resolutions: [{ id, status: "platform", evidence: "Owner attested win32 fail-closed." }] }, f.deps);
  expect(scoped).toMatchObject({ pass: false, open: [], rejected: [] });
  expect(f.deps.readAll().findLast((row) => row.type === "cross-review-resolve")).toMatchObject({ resolutions: [{ id, status: "platform", platform: "win32" }] });
  f.put("a.ts", "export const a = 2;\n");
  await expect(runGate({ cwd: f.cwd, files: ["a.ts"], ledgerPath: f.ledger, exec: f.deps.exec })).rejects.toThrow(/review required/i);
  f.put("a.ts", "export const a = 1;\n");
  f.data.answer = () => clean;
  const carried = await f.review();
  expect(carried).toMatchObject({ carriedFrom: probe.reviewId, passable: true });
  const carriedId = carried.findings[0]!.id;
  expect(await f.resolve(carried.reviewId)).toMatchObject({ pass: false, open: [carriedId] });
});

test.skipIf(process.platform !== "linux")("a carry kind disagreement refuses before calling the reviewer", async () => {
  const f = fixture();
  f.data.answer = lane => lane === "openai" ? defect : clean;
  const first = await f.review();
  const read = f.deps.readAll;
  // Supply a recorded link kind and a harmless current regular file without following a link.
  f.deps.readAll = () => read().map(row => row.type === "cross-review" && row.reviewId === first.reviewId
    ? { ...row, files: row.files.map(file => ({ ...file, symlink: true as const })) } : row);
  f.calls.length = 0;
  await expect(f.review()).rejects.toThrow("Entry kind changed for a.ts; start a new chain");
  expect(f.calls).toHaveLength(0);
});

test.skipIf(process.platform !== "linux")("off Linux a successor never reads the worktree file it would carry", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  await f.review();
  f.put("a.ts", "export const a = 2;\n");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const reads = spyOn(fs, "readFileSync");
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    await expect(f.review()).rejects.toThrow("Cannot verify a.ts off Linux");
    expect(reads.mock.calls.filter(([path]) => path === join(f.cwd, "a.ts"))).toEqual([]);
  } finally {
    Object.defineProperty(process, "platform", platform);
    reads.mockRestore();
  }
});

test.each([undefined, "critical"])("invalid reviewer severity (%s) is unusable rather than an invented major", async (severity) => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [{ severity, file: "a.ts", line: 1, claim: "Inspect this value" }] }) : clean;
  const review = await f.review();
  expect(review.passable).toBe(false);
  expect(review.reviewers.find(({ family }) => family === "openai")?.status).toBe("unparsable");
  expect(review.findings).toEqual([]);
});

test.each([false, true])("the implicit work-unit cap crosses sessions and resets after a passing resolve (commit: %s)", async (commit) => {
  const f = fixture();
  const reviewed = [];
  for (const session of ["one", "two", "three"]) {
    f.deps.sessionId = session;
    reviewed.push(await f.review());
  }
  expect(reviewed[2]!.nextStep).toContain("used all 3 code reviews");
  f.deps.sessionId = "four";
  f.calls.length = 0;
  await expect(f.review()).rejects.toThrow("used all 3 code reviews");
  expect(f.calls).toHaveLength(0);
  f.put("b.ts", "export const independent = 1;\n");
  expect((await f.review({ files: ["b.ts"] })).passable).toBe(true);
  expect((await f.resolve(reviewed[2]!.reviewId)).pass).toBe(true);
  if (commit) {
    f.git("add", "a.ts");
    f.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "reviewed a");
  }
  f.put("a.ts", "export const a = 2;\n");
  for (const session of ["one", "new-two", "new-three"]) {
    f.deps.sessionId = session;
    const next = await f.review();
    expect(next.passable).toBe(true);
    expect(next.nextStep.includes("used all 3 code reviews")).toBe(session === "new-three");
  }
});

test("the needs-run probe budget survives a successor but provider failure does not spend it", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [
    { file: "a.ts", line: 1, severity: "major", proof: "needs-run", claim: "Needs a check" },
  ] }) : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  const result = { command: check, exitCode: 1, output: "Observed result" };
  f.data.answer = (lane) => lane === "openai" ? new Error("provider timeout") : clean;
  const failed = await f.retry(first.reviewId, { probeResults: [{ findingId: id, ...result }] });
  expect(failed.passable).toBe(false);
  f.data.answer = () => clean;
  const probed = await f.retry(failed.reviewId, { probeResults: [{ findingId: id, ...result }] });
  expect(probed.passable).toBe(true);
  expect(workUnitReviews(f.deps.readAll(), [probed.reviewId]).count).toBe(1);
  const successor = await f.review();
  expect(successor).toMatchObject({ carriedFrom: probed.reviewId, findings: [{ id: "R0-OAI-1", severity: "major", proof: "needs-run" }] });
  f.calls.length = 0;
  await expect(f.retry(successor.reviewId, { probeResults: [{ findingId: "R0-OAI-1", ...result }] })).rejects.toThrow("already used its probe");
  expect(f.calls).toHaveLength(0);
});

test.each(["acceptance receipt", "inputs", "checks", "references", "omitted reference"] as const)("a named successor with an unbound carry contract (%s) gets a full review", async (field) => {
  const f = fixture();
  const plan = { inputs: ["contract.md"], references: ["context.md"], checks: [check] };
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review(plan);
  if (field === "acceptance receipt") f.put("../snapshots/" + first.reviewId + "/acceptance.txt", "Unbound prior acceptance");
  if (field === "inputs") f.put("contract.md", "Newly required input contract\n");
  if (field === "checks") plan.checks = ["test -r a.ts"];
  if (field === "references") f.put("context.md", "New reference contract\n");
  if (field === "omitted reference") plan.references = [];
  f.put("a.ts", "export const a = 2;\n");
  f.calls.length = 0;
  f.data.answer = () => clean;
  const next = await f.review({ ...plan, supersedes: [{ reviewId: first.reviewId, reason: "the reviewed contract was updated" }] });
  expect(next.carriedFrom).toBeUndefined();
  expect(next.findings).toMatchObject([{ id: "R0-OAI-1" }]);
  for (const { prompt } of f.calls) { if (process.env.XR_DEBUG) console.log("CALL", prompt.includes("<delta path=\"a.ts\""), prompt.includes("<delta path=\"b.ts\""), JSON.stringify(ids), prompt.slice(0, 1500).replace(/\n/g, " | "));
    expect(prompt).toContain("ROUND 1: the full change");
    if (field === "inputs") expect(prompt).toContain("Newly required input contract");
    if (field === "checks") expect(prompt).toContain("test -r a.ts");
    if (field === "references") expect(prompt).toContain("New reference contract");
    if (field === "acceptance receipt") expect(prompt).not.toContain("Unbound prior acceptance");
  }
});

test.each(["criterion.test.ts", "contract.ts"])("the carry contract includes changes to reviewed files (%s)", async (path) => {
  const f = fixture();
  f.put(path, "export const requiredOutcome = 1;\n");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review({ files: ["a.ts", path] });
  f.put(path, "export const requiredOutcome = 2;\n");
  f.calls.length = 0;
  f.data.answer = () => clean;
  const next = await f.review({ supersedes: [{ reviewId: first.reviewId, reason: "need to review the updated test or contract" }] });
  expect(next.carriedFrom).toBe(first.reviewId);
  for (const { prompt } of f.calls) { if (process.env.XR_DEBUG) console.log("CALL", prompt.includes("<delta path=\"a.ts\""), prompt.includes("<delta path=\"b.ts\""), JSON.stringify(ids), prompt.slice(0, 1500).replace(/\n/g, " | "));
    expect(prompt).toContain(`<delta path="${path}">`);
    expect(prompt).toContain("+export const requiredOutcome = 2;");
  }
});


test("a named successor shows the new user request while preserving an independently verified carry contract", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review({ userRequest: { messages: ["Initial user request"] } });
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  f.calls.length = 0;
  const next = await f.review({ userRequest: { messages: ["Initial user request", "New user clarification"] },
    supersedes: [{ reviewId: first.reviewId, reason: "also show the user's latest clarification" }] });
  expect(next.carriedFrom).toBe(first.reviewId);
  expect(f.calls[0]?.prompt).toContain("New user clarification");
  expect(f.calls[0]?.prompt).toContain('<delta path="a.ts">');
});

test.each([false, true])("a changed reviewed test already in HEAD is shown on a full successor (also dirty: %s)", async (dirty) => {
  const f = fixture();
  const path = "criterion.test.ts";
  const gap = "// padding\n".repeat(40);
  f.put(path, `export const expected = 1;\n${gap}export const other = 10;\n`);
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review({ files: ["a.ts", path] });
  f.put(path, `export const expected = 2;\n${gap}export const other = 10;\n`);
  f.git("add", path);
  f.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "edited test");
  if (dirty) f.put(path, `export const expected = 2;\n${gap}export const other = 11;\n`);
  f.calls.length = 0;
  const checks = ["test -r a.ts"];
  const next = await f.review({ checks, supersedes: [{ reviewId: first.reviewId, reason: "verify the new test contract" }] });
  expect(next.carriedFrom).toBeUndefined();
  expect(next.skipped.some((item) => item.path === path)).toBe(false);
  for (const { prompt } of f.calls) { if (process.env.XR_DEBUG) console.log("CALL", prompt.includes("<delta path=\"a.ts\""), prompt.includes("<delta path=\"b.ts\""), JSON.stringify(ids), prompt.slice(0, 1500).replace(/\n/g, " | "));
    expect(prompt).toContain("expected = 2");
    if (dirty) expect(prompt).toContain("other = 11");
  }
  f.data.answer = () => clean;
  f.put("a.ts", "export const a = 3;\n");
  const last = await f.review({ checks, supersedes: [{ reviewId: next.reviewId, reason: "inspect the code fix since the full review" }] });
  expect(last.carriedFrom).toBe(next.reviewId);
});

test("converted reviewer snapshots cannot serve as verified raw delta input", async () => {
  const f = fixture();
  f.put(".gitattributes", "criterion.test.ts text eol=lf\n");
  f.put("criterion.test.ts", "export const expected = 1;\r\n");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review({ files: ["a.ts", "criterion.test.ts"] });
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  const next = await f.review({ supersedes: [{ reviewId: first.reviewId, reason: "review the normalized test safely" }] });
  expect(next.carriedFrom).toBeUndefined();
  expect(next.passable).toBe(true);
});

test("a carried delta reads each verified snapshot only once", async () => {
  const f = fixture();
  const path = "criterion.test.ts";
  f.put(path, "export const expected = 1;\n");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review({ files: ["a.ts", path] });
  const manifest = JSON.parse(fs.readFileSync(join(first.snapshotDir, "manifest.json"), "utf8")) as { path: string; file: string }[];
  const snapshot = join(first.snapshotDir, manifest.find((item) => item.path === path)!.file);
  f.put(path, "export const expected = 2;\n");
  f.data.answer = () => clean;
  const read = spyOn(fs, "readFileSync");
  try {
    const next = await f.review({ supersedes: [{ reviewId: first.reviewId, reason: "inspect the changed test" }] });
    expect(next.carriedFrom).toBe(first.reviewId);
    expect(read.mock.calls.filter(([file]) => file === snapshot)).toHaveLength(1);
    expect(f.calls.at(-1)?.prompt).toContain("+export const expected = 2;");
  } finally { read.mockRestore(); }
});

test.skipIf(process.platform !== "linux")("a committed symlink keeps its kind for a later delta on another file", async () => {
  const f = fixture();
  const base = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: f.cwd }).stdout.toString().trim();
  symlinkSync("a.ts", join(f.cwd, "link.ts"));
  f.git("add", "a.ts", "link.ts");
  f.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "review inputs");
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review({ base, files: ["a.ts", "link.ts"] });
  expect(f.deps.readAll().at(-1)).toMatchObject({ files: expect.arrayContaining([expect.objectContaining({ path: "link.ts", symlink: true })]) });
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => clean;
  const next = await f.retry(first.reviewId);
  expect(next.passable).toBe(true);
});

test("a base review shows a committed deletion even when its path is now ignored", async () => {
  const f = fixture();
  f.git("add", "a.ts");
  f.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "add a");
  const base = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: f.cwd }).stdout.toString().trim();
  rmSync(join(f.cwd, "a.ts"));
  f.put(".gitignore", "/a.ts\n");
  f.git("add", ".gitignore", "a.ts");
  f.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "drop a");
  const reviewed = await f.review({ base });
  expect(reviewed.passable).toBe(true);
  expect(f.deps.readAll().at(-1)).toMatchObject({ files: [{ path: "a.ts", blob: "deleted" }] });
  expect(f.calls[0]?.prompt).toContain("-export const a = 1;");
});

// 2026-12-05 termination: one decision for review, resolve, the gate and Thin Main; budget, duplicates and split verification.
test("chains of different sessions share the cap; resolve closes with an acknowledgement instead of an impossible delta", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  f.data.answer = () => clean;
  for (const session of ["other-1", "other-2"]) { f.deps.sessionId = session; await f.review(); }
  f.deps.sessionId = "maker";
  f.put("a.ts", "export const a = 2;\n");
  // The acceptance record requires the Bash start to be strictly later than the edit timestamp.
  await Bun.sleep(5);
  const records = f.deps.readAll();
  expect(workUnitReviews(records, [first.reviewId]).count).toBe(3);
  const next = nextReview(records, chainOf(records, first.reviewId)!);
  expect(next).toMatchObject({ next: "none", hold: expect.stringContaining("HOLD: This work unit") });
  f.calls.length = 0;
  await expect(f.retry(first.reviewId)).rejects.toThrow("used all 3 code reviews");
  expect(f.calls).toHaveLength(0);
  const fixedA = [{ id, status: "fixed", evidence: `Corrected the value; ran ${check}` }];
  const without = await f.resolve(first.reviewId, fixedA);
  expect(without).toMatchObject({ action: "RESOLVE", pass: false, unreviewedBlocking: ["a.ts"] });
  expect(without.unreviewedNote).toContain("no further code review can be run");
  const closed = await runResolve({ reviewId: first.reviewId, resolutions: fixedA,
    unreviewedAcknowledgements: [{ path: "a.ts", evidence: `ran ${check} on this content` }], sessionRuns: [f.passingRun()] }, f.deps);
  expect(closed).toMatchObject({ action: "PASS", pass: true, open: [] });
  expect(coveredBlobs(f.deps.readAll(), f.cwd).get("a.ts")?.size).toBe(1);
});

test("failed attempts and probes count against the work-unit call budget, which ends in HOLD", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? new Error("provider offline") : clean;
  let last;
  for (let spent = 0; spent < MAX_WORK_UNIT_CALLS; spent += 2) {
    f.put("a.ts", `export const a = ${spent};\n`);
    expect((last = await f.review()).passable).toBe(false);
  }
  // The failure that spends the budget already says HOLD, and so does resolving it.
  expect(last).toMatchObject({ action: "HOLD" });
  expect(await f.resolve(last!.reviewId)).toMatchObject({ action: "HOLD", pass: false, hold: expect.stringContaining("reviewer calls") });
  const unit = workUnitReviews(f.deps.readAll(), [], { root: realpathSync(f.cwd), paths: new Set(["a.ts"]) });
  expect(unit).toMatchObject({ count: 0, calls: MAX_WORK_UNIT_CALLS });
  f.calls.length = 0;
  await expect(f.review()).rejects.toThrow(`used ${MAX_WORK_UNIT_CALLS} of ${MAX_WORK_UNIT_CALLS} reviewer calls`);
  expect(f.calls).toHaveLength(0);
  await expect(runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger, exec: f.deps.exec })).rejects.toThrow(/HOLD: This work unit[\s\S]*Or commit with a crossReviewWaiver/);
});

test("a running probe and another chain share the same admission lock", async () => {
  const f = fixture();
  f.data.answer = lane => lane === "openai" ? defect : clean;
  const first = await f.review();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.deps.prepareReviewer = async lane => ({ model: lane, fingerprint: lane, complete: async () => {
    entered.resolve();
    await release.promise;
    return { model: lane, text: clean };
  } });
  const probe = f.retry(first.reviewId, { probeResults: [{ findingId: first.findings[0]!.id, command: check, output: "value is 1", exitCode: 0 }] });
  await entered.promise;
  f.deps.sessionId = "other";
  f.deps.prepareReviewer = async lane => ({ model: lane, fingerprint: lane, complete: async () => ({ model: lane, text: clean }) });
  try { await expect(f.review()).rejects.toThrow("work unit is still running"); }
  finally { release.resolve(); await probe; }
});

test.each([false, true])("only a real sibling worktree closes the same relative path: sibling=%s", async sibling => {
  const f = fixture(), g = fixture();
  await f.review();
  const target = sibling ? join(dirname(f.cwd), "sibling") : g.cwd;
  if (sibling) { f.git("worktree", "add", "--detach", target, "HEAD"); writeFileSync(join(target, "a.ts"), "export const a = 2;\n"); }
  await runGate({ cwd: target, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger, exec: f.deps.exec,
    waiver: "Fixture authorization", authorizeWaiver: async () => true });
  expect(workUnitReviews(f.deps.readAll(), [], { root: f.cwd, paths: new Set(["a.ts"]) }).count).toBe(sibling ? 0 : 1);
  expect(openSessionChains(f.deps.readAll(), undefined, f.cwd, new Set(["a.ts"]), Date.now(), true)).toHaveLength(sibling ? 0 : 1);
  if (!sibling) {
    const records = f.deps.readAll().map(row => row.type === "cross-review-waiver" ? { ...row, root: f.cwd } : row);
    expect(workUnitReviews(records, [], { root: f.cwd, paths: new Set(["a.ts"]) }).count).toBe(1);
    expect(openSessionChains(records, undefined, f.cwd, new Set(["a.ts"]), Date.now(), true)).toHaveLength(1);
  }
  expect(coveredBlobs(f.deps.readAll(), f.cwd).size).toBe(0);
});

test("47 spent calls refuse two new calls but admit one verified retry lane", async () => {
  const f = fixture();
  f.data.answer = lane => lane === "openai" ? new Error("offline") : clean;
  const first = await f.review();
  await expect(runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger })).rejects.toThrow(`previousReviewId "${first.reviewId}"`);
  const row = f.deps.readAll()[0]!;
  if (row.type !== "cross-review") throw new Error("missing attempt");
  f.deps.append({ ...row, reviewId: "prior", parts: Array(45).fill(first.parts[0]) } as typeof row);
  f.calls.length = 0;
  f.put("a.ts", "export const a = 3;\n");
  await expect(f.review()).rejects.toThrow(/48 reviewer calls/);
  expect(f.calls).toHaveLength(0);
  await expect(runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger })).rejects.toThrow(/HOLD: .*48 reviewer calls/);
  f.put("a.ts", "export const a = 1;\n");
  f.data.answer = () => clean;
  expect((await f.retry(first.reviewId)).passable).toBe(true);
  expect(f.calls).toHaveLength(1);
});

test("45 spent calls allow fresh guidance but exact admission stops a two-lane two-batch plan", async () => {
  const f = fixture();
  f.data.answer = () => new Error("offline");
  const first = await f.review();
  const row = f.deps.readAll()[0]!;
  if (row.type !== "cross-review") throw new Error("missing attempt");
  f.deps.append({ ...row, reviewId: "prior", parts: Array(43).fill(first.parts[0]) } as typeof row);
  f.put("a.ts", "export const a = 2;\n" + "// a filler\n".repeat(15_000));
  f.put("b.ts", "// b filler\n".repeat(15_000));
  f.calls.length = 0;
  await expect(f.review({ files: ["a.ts", "b.ts"] })).rejects.toThrow(/HOLD: .*used 45 calls; 4 more would exceed 48/);
  expect(f.calls).toHaveLength(0);
  const gate = runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger });
  await expect(gate).rejects.toThrow("Next: run cross_review");
});

test("publication reconnects to unfinished A after a later failed blob B", async () => {
  const f = fixture();
  f.data.answer = () => new Error("offline");
  const first = await f.review();
  f.put("a.ts", "export const a = 2;\n");
  await f.review();
  f.put("a.ts", "export const a = 1;\n");
  const message = `previousReviewId "${first.reviewId}"`;
  await expect(f.review()).rejects.toThrow(message);
  await expect(runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger })).rejects.toThrow(message);
});

test("legacy material key reconnects a reworded request under the same policy", async () => {
  const f = fixture();
  f.data.answer = () => new Error("offline");
  const first = await f.review();
  const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const policy = ["../lib/cross-review.ts", "../cross-review.ts", "../../rules/harness-policy.json", "../../rules/cross-review-procedure.md"]
    .map(path => hash(fs.readFileSync(new URL(path, import.meta.url)))).join(":");
  const rows = f.deps.readAll().map(row => row.type !== "cross-review" ? row : { ...row, materialPlan: hash(JSON.stringify([
    row.root, null, JSON.stringify(row.files.map(file => [file.path, file.blob])), "[]", "[]", [check], { [check]: "" },
    false, policy, policy, f.data.policy, row.reviewers.map(reviewer => [reviewer.family, reviewer.model]),
  ])) });
  f.deps.readAll = () => rows;
  f.calls.length = 0;
  await expect(f.review({ acceptance: "Reworded" })).rejects.toThrow(`previousReviewId "${first.reviewId}"`);
  expect(f.calls).toHaveLength(0);
});

test("same-model effort change admits a fresh plan after HOLD", async () => {
  const f = fixture();
  f.data.answer = () => new Error("offline");
  const first = await f.review();
  expect((await f.retry(first.reviewId)).action).toBe("HOLD");
  f.data.effort = "low";
  f.data.answer = () => clean;
  expect((await f.review()).passable).toBe(true);
});

test("remaining work-unit time aborts a slow lane and keeps the completed sibling", async () => {
  const f = fixture();
  f.data.answer = () => new Error("offline");
  await f.review();
  const row = f.deps.readAll()[0]!;
  if (row.type !== "cross-review") throw new Error("missing attempt");
  f.deps.append({ ...row, reviewId: "timed", reviewers: row.reviewers.map(r => ({ ...r, elapsedMs: 3_599_960 - Math.max(...row.reviewers.map(r => r.elapsedMs ?? 0)) })) });
  f.put("a.ts", "export const a = 2;\n");
  f.deps.prepareReviewer = async lane => ({ model: lane, fingerprint: lane, complete: async () => {
    if (lane === "openai") await new Promise(resolve => setTimeout(resolve, 200));
    return { model: lane, text: clean };
  } });
  const result = await f.review();
  expect(result).toMatchObject({ passable: false, parts: [{ status: "ok" }, { status: "error" }] });
});

test("a retry that fails on another lane may retry once more; a second retry that fails ends in HOLD", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? new Error("TimeoutError: operation timed out") : clean;
  const first = await f.review();
  expect(first).toMatchObject({ action: "RETRY", passable: false });
  expect(first.nextStep.startsWith("ACTION RETRY:")).toBe(true);
  f.data.answer = (lane) => lane === "openai" ? "PASS but no JSON" : clean;
  const second = await f.retry(first.reviewId);
  expect(second).toMatchObject({ action: "RETRY", passable: false });
  f.data.answer = (lane) => lane === "openai" ? new Error("TimeoutError: operation timed out") : clean;
  const third = await f.retry(second.reviewId);
  expect(third).toMatchObject({ action: "HOLD", passable: false });
  expect(third.nextStep).toContain("was already the second retry");
  expect(await f.resolve(third.reviewId)).toMatchObject({ action: "HOLD", pass: false });
  f.calls.length = 0;
  f.data.answer = () => clean;
  await expect(f.retry(third.reviewId)).rejects.toThrow("was already the second retry");
  expect(f.calls).toHaveLength(0);
});

test("similar claims on the same line group fixes but require evidence for each finding", async () => {
  const f = fixture();
  const same = (claim: string) => JSON.stringify({ findings: [{ file: "a.ts", line: 1, severity: "major", claim, why: "Expected 2" }] });
  f.data.answer = (lane) => lane === "openai" ? same("The exported value a is wrong") : same("The exported value a is not wrong");
  const first = await f.review();
  expect(first.findings.find((finding) => finding.duplicateOf)).toMatchObject({ reviewer: expect.any(String), severity: "major", why: "Expected 2" });
  expect(first.nextStep).toContain("duplicate finding(s)");
  const dup = first.findings.find((finding) => finding.duplicateOf)!;
  const primary = first.findings.find((finding) => finding.id === dup.duplicateOf)!;
  f.put("a.ts", "export const a = 2;\n");
  await Bun.sleep(5);
  // Similar words group the edits; they do not establish that the opposite claim was resolved.
  const evidence = `Corrected the value; ran ${check}`;
  const resolved = await f.resolve(first.reviewId, [{ id: primary.id, status: "fixed", evidence }]);
  expect(resolved).toMatchObject({ action: "DELTA", open: [dup.id], rejected: [] });
  expect(await f.resolve(first.reviewId, [{ id: dup.id, status: "fixed", evidence }])).toMatchObject({ open: [] });

  const g = fixture();
  g.data.answer = (lane) => lane === "openai" ? same("The exported value a is wrong") : same("Missing documentation comment for export");
  const distinct = await g.review();
  expect(distinct.findings.some((finding) => finding.duplicateOf)).toBe(false);
});

test("a closed finding raised again on unchanged code is an advisory duplicate and does not reopen work", async () => {
  const f = fixture();
  f.put("a.ts", "export const a = 1;\nexport const b = 1;\n");
  const claim = (line: number) => JSON.stringify({ findings: [{ file: "a.ts", line, severity: "major", claim: "Wrong exported value", why: "Expected 2" }] });
  f.data.answer = (lane) => lane === "openai" ? claim(1) : clean;
  const first = await f.review();
  f.put("a.ts", "export const a = 2;\nexport const b = 1;\n");
  await Bun.sleep(5);
  f.data.answer = (lane) => lane === "openai" ? claim(2) : clean;
  const delta = await f.retry(first.reviewId);
  const again = delta.findings.find((finding) => finding.id.startsWith("R2-"))!;
  expect(again).toMatchObject({ outsideChange: "unanchored", duplicateOf: first.findings[0]!.id });
  expect(delta.advisoryFindings).toContain(again.id);
  expect(await f.resolve(delta.reviewId, [{ id: first.findings[0]!.id, status: "fixed", evidence: `Corrected a; ran ${check}` }]))
    .toMatchObject({ action: "PASS", pass: true, open: [] });
});

test("a split fixes-only round sends each batch only the submissions it can verify", async () => {
  const f = fixture();
  f.put("a.ts", "// a filler\n".repeat(15_000));
  f.put("b.ts", "// b filler\n".repeat(15_000));
  const finding = (file: string) => ({ file, line: 1, severity: "major", claim: `Wrong ${file}`, why: "Expected 2" });
  f.data.answer = (lane, prompt) => lane !== "openai" ? clean
    : JSON.stringify({ findings: ["a.ts", "b.ts"].filter((file) => prompt.includes(`path="${file}"`)).map(finding) });
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const ids = Object.fromEntries(first.findings.map((item) => [item.file, item.id]));
  f.put("a.ts", "// A filler\n".repeat(15_000));
  f.put("b.ts", "// B filler\n".repeat(15_000));
  f.data.answer = () => clean;
  const delta = await f.retry(first.reviewId);
  expect(delta.batches).toBeGreaterThan(1);
  const resolutions = ["a.ts", "b.ts"].map((file) => ({ id: ids[file]!, status: "fixed", evidence: `Rewrote ${file}; ran ${check}` }));
  // The fixes-only delta itself must be large enough to split.
  f.put("a.ts", "// A2 filler\n".repeat(15_000));
  f.put("b.ts", "// B2 filler\n".repeat(15_000));
  await Bun.sleep(5);
  const submitted = (prompt: string, id: string) => prompt.includes(`"submission":{"id":"${id}"`);
  f.calls.length = 0;
  f.data.answer = (_lane, prompt) => JSON.stringify({ findings: [], verdicts: resolutions.filter(({ id }) => submitted(prompt, id)).map(({ id }) => ({ id, verdict: "withdrawn", why: "Fixed." })) });
  const verified = await f.retry(delta.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(verified).toMatchObject({ passable: true });
  expect(verified.batches).toBeGreaterThan(1);
  for (const { prompt } of f.calls) {
    expect(submitted(prompt, ids["a.ts"]!)).toBe(prompt.includes('<delta path="a.ts"'));
    expect(submitted(prompt, ids["b.ts"]!)).toBe(prompt.includes('<delta path="b.ts"'));
  }
});

test("a single-file verification sends a cited-line fix only with its complete old-coordinate hunk", async () => {
  const f = fixture();
  const content = (value: number, head: string) => `${head}\n${"// keep\n".repeat(40)}export const anchor = ${value};\n`;
  f.put("a.ts", content(0, "// v0"));
  f.data.answer = lane => lane === "openai" ? defect : clean;
  const first = await f.review();
  f.put("a.ts", content(1, "// v0"));
  f.data.answer = lane => lane === "openai" ? JSON.stringify({ findings: [{ file: "a.ts", line: 42, severity: "major",
    probe: { steps: "Read the anchor literal", expectIfReal: "1" },
    proof: "cited-line", claim: "Wrong anchor", why: "The literal 1 should be 2" }] }) : clean;
  const delta = await f.retry(first.reviewId);
  const id = delta.findings[0]!.id;
  f.put("a.ts", content(2, "// shift lines\n".repeat(24000)));
  await Bun.sleep(5);
  f.calls.length = 0;
  const submitted = (prompt: string) => prompt.includes(`"submission":{"id":"${id}"`);
  f.data.answer = (_lane, prompt) => JSON.stringify({ findings: [], verdicts: [{ id, verdict: submitted(prompt) ? "withdrawn" : "unresolved", why: submitted(prompt) ? "Corrected." : "Code absent." }] });
  const verify = await f.retry(delta.reviewId, { verifyFixes: true, resolutions: [{ id, status: "fixed", evidence: `Fixed anchor; ran ${check}` }], sessionRuns: [f.passingRun()] });
  expect(verify.batches).toBeGreaterThan(1);
  expect(verify.verdicts).toContainEqual(expect.objectContaining({ id, verdict: "withdrawn" }));
  expect(f.calls.some(({ prompt }) => submitted(prompt))).toBe(true);
  for (const { prompt } of f.calls) expect(submitted(prompt)).toBe(prompt.includes("+export const anchor = 2;"));
});

test("git_integrate stops on a held attempt without asking for the same review", async () => {
  const f = fixture(), parent = dirname(f.cwd), tree = join(parent, "linked");
  f.git("branch", "-M", "main");
  f.git("clone", "--bare", ".", join(parent, "origin.git"));
  f.git("remote", "add", "origin", join(parent, "origin.git"));
  f.git("worktree", "add", "-b", "wt/held", tree, "HEAD");
  writeFileSync(join(tree, "a.ts"), "import { rmSync } from 'node:fs';\nexport const wipe = (path: string) => rmSync(path, { recursive: true });\n");
  f.deps.cwd = tree;
  f.data.answer = () => new Error("offline");
  const first = await f.review({ highRisk: true });
  const held = await f.retry(first.reviewId);
  expect(held.action).toBe("HOLD");
  f.git("-C", tree, "add", "a.ts");
  f.git("-C", tree, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  const saved = process.env.OMP_CROSS_REVIEW_LEDGER;
  process.env.OMP_CROSS_REVIEW_LEDGER = f.ledger;
  try {
    const schema: object = new Proxy(function () {}, { get: () => schema, apply: () => schema });
    const tool = integrateTool({ cwd: tree, zod: schema } as never);
    const result = await tool.execute("fixture", { checks: [] }, undefined, {} as never, signal);
    const text = result.content[0].text;
    expect(text).toContain(`HOLD: ${held.reviewId}`);
    expect(text).not.toContain("Committed review required");
  } finally {
    if (saved === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = saved;
  }
}, 120_000); // real pwsh lock holder, as in git-finalizer/integrate.test.ts (cold pwsh start exceeds 5 s on CI)

test("a held failed delta cannot turn the parent's blob and bound inputs into a pass", async () => {
  const f = fixture();
  f.data.answer = lane => lane === "openai" ? defect : clean;
  f.put("bound.test.ts", "export const expected = 1;\n");
  const parent = await f.review({ inputs: ["bound.test.ts"] });
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = () => new Error("offline");
  const failed = await f.retry(parent.reviewId);
  expect((await f.retry(failed.reviewId)).action).toBe("HOLD");
  const request = { reviewId: parent.reviewId, resolutions: [{ id: parent.findings[0]!.id, status: "fixed", evidence: `Corrected a; ran ${check}` }],
    unreviewedAcknowledgements: [{ path: "a.ts", evidence: `ran ${check}` }], sessionRuns: [f.passingRun()] };
  expect(await runResolve(request, f.deps)).toMatchObject({ pass: false, action: "HOLD", unreviewedBlocking: ["a.ts"] });
  f.put("bound.test.ts", "export const expected = 2;\n");
  const stale = await runResolve({ ...request, sessionRuns: [f.passingRun()], unreviewedAcknowledgements: [{ path: "bound.test.ts", evidence: `ran ${check}` }] }, f.deps);
  expect(stale.pass).toBe(false);
  expect(stale.acceptanceMissing).toContain("failed review");
  expect(stale.rejectedAcknowledgements).toContainEqual(expect.objectContaining({path: "bound.test.ts"}));
  expect(coveredBlobs(f.deps.readAll(), f.cwd).size).toBe(0);
});

test("an open blocker at the cap blocks publication with HOLD while an earlier pass keeps its blob evidence", async () => {
  const f = fixture();
  f.put("b.ts", "export const b = 1;\n");
  f.data.answer = () => clean;
  const passed = await f.review({ files: ["b.ts"], checks: ["test -s b.ts"] });
  expect(await f.resolve(passed.reviewId, [], "test -s b.ts")).toMatchObject({ action: "PASS", pass: true });
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  f.data.answer = () => clean;
  for (const session of ["other-1", "other-2"]) { f.deps.sessionId = session; await f.review(); }
  f.deps.sessionId = "maker";
  const request = { reviewId: first.reviewId, resolutions: [], sessionRuns: [f.passingRun()] };
  const open = await runResolve(request, f.deps);
  expect(open).toMatchObject({ action: "FIX", pass: false, open: [first.findings[0]!.id] });
  f.put("c.ts", "export const c = 1;\n");
  await f.review({ files: ["c.ts"] });
  const count = f.deps.readAll().length;
  expect(await runResolve(request, f.deps)).toMatchObject({ action: "HOLD", pass: false, open: open.open });
  expect(f.deps.readAll()).toHaveLength(count);
  await expect(runGate({ cwd: f.cwd, files: ["a.ts"], ledgerPath: f.ledger, exec: f.deps.exec })).rejects.toThrow("HOLD: This work unit");
  expect(await runGate({ cwd: f.cwd, files: ["b.ts"], ledgerPath: f.ledger, exec: f.deps.exec })).toMatchObject({ checked: true, decision: { uncovered: [] } });
  const baseSha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: f.cwd }).stdout.toString().trim();
  f.git("add", "a.ts");
  f.git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "integrate");
  const headSha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: f.cwd }).stdout.toString().trim();
  await expect(runGate({ cwd: f.cwd, files: [], highRisk: ["a.ts"], ledgerPath: f.ledger, committedRange: { baseSha, headSha } })).rejects.toThrow("HOLD: This work unit");
});

test("a waiver commit ends the work unit of its paths, so the next change can be reviewed", async () => {
  const f = fixture();
  f.data.answer = () => clean;
  for (const session of ["one", "two", "three"]) { f.deps.sessionId = session; await f.review(); }
  f.deps.sessionId = "four";
  await expect(f.review()).rejects.toThrow("used all 3 code reviews");
  // Chains idle for a day no longer join by path overlap; only a commit without a record could have ended them.
  const scope = { root: realpathSync(f.cwd), paths: new Set(["a.ts"]) };
  expect(workUnitReviews(f.deps.readAll(), [], scope).count).toBe(3);
  expect(workUnitReviews(f.deps.readAll(), [], scope, Date.now() + 25 * 60 * 60 * 1000).count).toBe(0);
  await runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger, exec: f.deps.exec, waiver: "User approved publishing at the cap.", authorizeWaiver: async () => true });
  expect(f.deps.readAll().at(-1)).toMatchObject({ type: "cross-review-waiver" });
  f.put("a.ts", "export const a = 3;\n");
  expect(await f.review()).toMatchObject({ passable: true, action: "RESOLVE" });
});

test("each duplicate points at the finding it matched, so every pair passed the proximity test", () => {
  const at = (id: string, line: number) => ({ id, severity: "major" as const, file: "a.ts", line, claim: "Wrong exported value here", why: "w", reviewer: "r" });
  const findings = [at("R1-OAI-1", 10), at("R1-OAI-2", 13), at("R1-ANT-1", 16)];
  markDuplicates(findings, [], new Set(["a.ts"]), "/repo");
  expect(findings.map(({ duplicateOf }) => duplicateOf)).toEqual([undefined, "R1-OAI-1", "R1-OAI-2"]);
});

test("the gate sends a path an open chain covers back to that chain instead of a fresh review", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  f.put("a.ts", "export const a = 2;\n");
  const refusal = runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger, exec: f.deps.exec });
  await expect(refusal).rejects.toThrow(`Open review chain ${first.reviewId} covers a.ts: next: delta review with previousReviewId`);
  await expect(runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger, exec: f.deps.exec })).rejects.not.toThrow("Next: run cross_review");
});

test("short words count, so two different claims are not merged as duplicates", () => {
  const at = (id: string, claim: string) => ({ id, severity: "major" as const, file: "a.ts", line: 4, claim, why: "w", reviewer: "r" });
  const findings = [at("R1-OAI-1", "x is lost"), at("R1-ANT-1", "y or z lost")];
  markDuplicates(findings, [], new Set(["a.ts"]), "/repo");
  expect(findings[1]!.duplicateOf).toBeUndefined();
});

test("a changed non-test input with no review left resolves to HOLD, not a repeatable RESOLVE", async () => {
  const f = fixture();
  const first = await f.review({ inputs: ["contract.md"] });
  for (const session of ["other-1", "other-2"]) { f.deps.sessionId = session; await f.review(); }
  f.deps.sessionId = "maker";
  f.put("contract.md", "Revised contract\n");
  expect(await f.resolve(first.reviewId)).toMatchObject({ action: "HOLD", pass: false, hold: expect.stringContaining("used all 3 code reviews") });
});
