import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { devNull, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { Effort } from "@oh-my-pi/pi-ai";
import { chainOf, commandDirs, coveredBlobs, markDuplicates, MAX_WORK_UNIT_CALLS, MAX_WORK_UNIT_REVIEW_SECONDS, nextReview, openSessionChains, ReviewerCallError, runGate, runResolve, runReview, spawnExec, workUnitReviews, type Lane, type ReviewDeps, type ReviewInput } from "../lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";
import { executeCrossReview } from "../cross-review";
import { bindWriterOwners, claimSharedWriters, createWriterClaimState, unbindWriterOwners } from "../command-guard/task-guard";
import { integrateTool } from "../../tools/git-finalizer/integrate";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
/** An unchanged tail for the split-round fixtures: a later round may then replace a large part, but under half, of each file (rewrite guard, 2026-12-09). */
const KEEP = "// keep\n".repeat(8_001);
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
  ["rate limit on a sole lane", new Error("429 rate_limit_error")],
  ["unparsable output", "PASS but no JSON"],
] as const) {
  test(`${kind}: only the failed lane runs again; the completed round alone can pass`, async () => {
    const f = fixture();
    const limit = kind === "rate limit on a sole lane";
    f.data.answer = (lane) => lane === "openai" ? failure : clean;
    // Two lanes with one limited would already pass (2026-12-15); a limit is only retried when nothing else answered.
    const first = await f.review(limit ? { authors: ["anthropic/author"] } : {});
    expect(first.passable).toBe(false);
    expect((await f.resolve(first.reviewId)).pass).toBe(false);
    expect(coveredBlobs(f.deps.readAll(), f.cwd).size).toBe(0);
    f.calls.length = 0;
    f.data.answer = () => clean;
    const done = await f.retry(first.reviewId);
    if (limit) {
      // The limited lane is skipped at once and the other family reviews instead.
      expect(f.calls.map(({ lane }) => lane)).toEqual(["anthropic"]);
      expect(done).toMatchObject({ round: 1, retryOf: first.reviewId, passable: true, parts: [{ family: "anthropic", batch: 1, status: "ok", reused: false }] });
      expect(f.deps.readAll().at(-1)).toMatchObject({ passable: true, limitSkipped: ["openai"] });
    } else {
      expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
      expect(done).toMatchObject({ round: 1, retryOf: first.reviewId, passable: true, parts: [
        { family: "anthropic", batch: 1, status: "ok", reused: true },
        { family: "openai", batch: 1, status: "ok", reused: false },
      ] });
    }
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

async function heldReview(error = "The operation was aborted.", sibling: string | Error = clean) {
  const f = fixture();
  f.data.answer = lane => lane === "anthropic" ? new Error(error) : sibling;
  const first = await f.review({ userRequest: { messages: [] } });
  f.deps.promptEntries = 0;
  const held = await f.retry(first.reviewId, { userRequest: { messages: [] } });
  expect(held.action).toBe("HOLD");
  f.calls.length = 0;
  f.data.answer = () => clean;
  const dialogs: string[] = [];
  const agentId = "Main-held-review";
  const resume = (answer: () => Promise<number | undefined>, kind = "main", hasUI = true) =>
    executeCrossReview({ action: "review", previousReviewId: held.reviewId }, {
      cwd: f.cwd, agent: { kind, id: agentId }, hasUI,
      sessionManager: { getSessionId: () => f.deps.sessionId, getBranch: () => [
        { type: "message", role: "user", message: { role: "user", content: "What happened?" } },
        { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", id: "late", arguments: { command: check } }] } },
        { type: "message", message: { role: "toolResult", toolCallId: "late", details: { exitCode: 0 }, content: [{ type: "text", text: "later check" }] } },
      ] },
      ui: { select: async (title: string, options: string[]) => {
        dialogs.push(title);
        expect(options[0]).toBe("거부");
        const selected = await answer();
        return selected === undefined ? undefined : options[selected];
      } },
    } as unknown as Parameters<typeof executeCrossReview>[1], signal, () => f.deps);
  return { ...f, first, held, dialogs, resume, agentId };
}

test("HOLD recovery: only interactive Main in the original session can grant one call, not PASS", async () => {
  const f = await heldReview();
  expect(f.held.nextStep).toContain(`previousReviewId:"${f.held.reviewId}"`);
  expect(await f.resolve(f.first.reviewId)).toMatchObject({ action: "HOLD", pass: false, hold: expect.stringContaining("호출 중단") });
  const grant = async () => 1;
  await expect(f.review()).rejects.toThrow(f.held.reviewId);
  await expect(f.resume(grant, "sub")).rejects.toThrow("HOLD");
  await expect(f.resume(grant, "main", false)).rejects.toThrow("HOLD");
  const session = f.deps.sessionId;
  f.deps.sessionId = "replacement";
  await expect(f.resume(grant)).rejects.toThrow("HOLD");
  f.deps.sessionId = session;
  expect(f.dialogs).toEqual([]);
  for (const answer of [0, undefined]) await expect(f.resume(async () => answer)).rejects.toThrow("not approved");
  expect(f.calls).toEqual([]);
  const result = await f.resume(async () => {
    await expect(f.resume(grant)).rejects.toThrow("still running");
    return 1;
  });
  expect(f.dialogs).toHaveLength(3);
  expect(f.dialogs[2]).toContain(f.held.reviewId);
  expect(f.dialogs[2]).toContain("호출 중단");
  expect(f.calls.map(c => c.lane)).toEqual(["anthropic"]);
  expect(result).toMatchObject({ action: "RESOLVE", retryOf: f.held.reviewId });
  expect(coveredBlobs(f.deps.readAll(), f.cwd).size).toBe(0);
  await expect(f.resume(grant)).rejects.toThrow("already has a retry");
  expect((await f.resolve(result.reviewId)).pass).toBe(true);
});

test("HOLD recovery: another timeout exhausts the grant even on its new ID", async () => {
  const f = await heldReview("TimeoutError: The operation timed out");
  f.data.answer = () => new Error("timeout");
  const again = await f.resume(async () => 1);
  expect(again.action).toBe("HOLD");
  expect(f.dialogs[0]).toContain("시간 초과");
  f.deps.confirmRecovery = async () => { throw Error("unexpected dialog"); };
  await expect(f.retry(again.reviewId)).rejects.toThrow("used its one approved retry");
  expect(f.calls).toHaveLength(1);
});

test("HOLD recovery: preserved findings still block resolve", async () => {
  const f = await heldReview("timeout", defect);
  const result = await f.resume(async () => 1);
  expect(result.action).toBe("FIX");
  expect((await f.resolve(result.reviewId)).pass).toBe(false);
  expect(f.calls.map(c => c.lane)).toEqual(["anthropic"]);
});

test("HOLD recovery binds only the latest plan and its answers after a changed ordinary retry", async () => {
  const f = fixture();
  const abort = new Error("The operation was aborted.");
  f.data.answer = lane => lane === "anthropic" ? abort : clean;
  const first = await f.review();
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = lane => lane === "anthropic" ? abort : defect;
  const held = await f.retry(first.reviewId, { references: ["context.md"] });
  expect(held.action).toBe("HOLD");
  expect(held.parts.every(part => !part.reused)).toBe(true);
  expect((await f.resolve(first.reviewId)).hold).toContain(`previousReviewId:"${held.reviewId}"`);
  const prompt = f.calls.findLast(call => call.lane === "anthropic")!.prompt;
  f.calls.length = 0;
  let dialogs = 0;
  f.deps.confirmRecovery = async () => { dialogs++; return true; };
  f.data.answer = () => clean;
  f.put("a.ts", "export const a = 1;\n");
  await expect(f.retry(held.reviewId)).rejects.toThrow("identical review plan");
  f.put("a.ts", "export const a = 2;\n");
  const recovered = await f.retry(held.reviewId);
  expect(dialogs).toBe(1);
  expect(f.calls).toEqual([{ lane: "anthropic", prompt }]);
  expect(recovered.action).toBe("FIX");
  expect((await f.resolve(recovered.reviewId)).pass).toBe(false);
});

test("HOLD recovery: changed plan, lost sibling, or edit during consent never widens the grant", async () => {
  const f = await heldReview();
  f.deps.confirmRecovery = async () => { throw Error("unexpected dialog"); };
  await expect(f.retry(f.held.reviewId, { acceptance: "different" })).rejects.toThrow("identical review plan");
  f.data.policy = "other";
  await expect(f.resume(async () => 1)).rejects.toThrow("identical review plan");
  f.data.policy = "v1";
  await expect(f.resume(async () => { f.put("a.ts", "changed"); return 1; })).rejects.toThrow("changed during confirmation");
  f.put("a.ts", "export const a = 1;\n");
  const state = createWriterClaimState();
  const view = { cwd: f.cwd, state, running: () => [] };
  bindWriterOwners(f.agentId, view);
  try {
    await expect(f.resume(async () => {
      claimSharedWriters(state, "dispatch", [{ name: "Maker", index: 0, ownedPaths: ["a.ts"] }]);
      return 1;
    })).rejects.toThrow('active shared Maker "Maker"');
  } finally { unbindWriterOwners(f.agentId, view); }
  writeFileSync(join(f.held.snapshotDir, "answer-openai-1.txt"), "damaged");
  await expect(f.resume(async () => 1)).rejects.toThrow("successful saved answer");
  expect(f.dialogs).toHaveLength(2);
  expect(f.calls).toEqual([]);
});

test.each(["401 unauthorized", "policy refusal", "429 rate_limit_error", "gateway offline"])("HOLD recovery excludes %s", async error => {
  const f = await heldReview(error, new Error(error));
  await expect(f.resume(async () => 1)).rejects.toThrow("HOLD");
  expect(f.dialogs).toEqual([]);
  expect(f.calls).toEqual([]);
});

test.each(["calls", "time"])("HOLD recovery cannot extend the %s budget", async budget => {
  const f = await heldReview();
  const row = f.deps.readAll()[0]!;
  if (row.type !== "cross-review") throw Error("missing attempt");
  f.deps.append({ ...row, reviewId: "spent", parts: Array(budget === "calls" ? MAX_WORK_UNIT_CALLS : 1).fill(f.first.parts[0]),
    reviewers: row.reviewers.map(r => ({ ...r, elapsedMs: budget === "time" ? MAX_WORK_UNIT_REVIEW_SECONDS * 1000 : 1 })) } as typeof row);
  await expect(f.resume(async () => 1)).rejects.toThrow(/reviewer (calls|minutes)/);
  expect(f.dialogs).toEqual([]);
  expect(f.calls).toEqual([]);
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
  const path = join("/tmp", `cuelo-review-locks-${userInfo().uid}`, key);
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

test.each(["serialized", "structured", "raw map"] as const)("a %s provider limit on one of two lanes passes now and records the skipped lane", async (kind) => {
  const f = fixture();
  const start = new Date(2026, 11, 2, 16, 6).getTime();
  f.deps.now = () => new Date(start);
  const limit = kind === "serialized" ? new Error('429 rate_limit_error headers={"retry-after":"600"}')
    : Object.assign(new Error("429 rate_limit_error"), {
      headers: kind === "structured" ? new Headers({ "Retry-After": "600" }) : { "retry-after": ["600"] },
    });
  f.data.answer = (lane) => lane === "openai" ? limit : clean;
  const first = await f.review();
  expect(first).toMatchObject({ passable: true, action: "RESOLVE" });
  expect(first.parts.find((part) => part.family === "openai")?.retryAfter).toBe(start + 600_000);
  expect(f.deps.readAll().at(-1)).toMatchObject({ passable: true, limitSkipped: ["openai"] });
  expect((await f.resolve(first.reviewId)).pass).toBe(true);
});

test("a limited lane beside a malformed answer still cannot pass", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? new Error("429 rate_limit_error") : "PASS but no JSON";
  const first = await f.review();
  expect(first.passable).toBe(false);
  f.calls.length = 0;
  f.data.answer = () => clean;
  // The retry skips the limited lane and asks only the lane that failed for another reason.
  const done = await f.retry(first.reviewId);
  expect(f.calls.map(({ lane }) => lane)).toEqual(["anthropic"]);
  expect(done.passable).toBe(true);
  expect(f.deps.readAll().at(-1)).toMatchObject({ passable: true, limitSkipped: ["openai"] });
});

test("when every lane is limited the retry still waits for the provider deadline", async () => {
  const f = fixture();
  const start = new Date(2026, 11, 2, 16, 6).getTime();
  const limit = new Error('429 rate_limit_error headers={"retry-after":"600"}');
  f.deps.now = () => new Date(start);
  f.data.answer = () => limit;
  const first = await f.review();
  expect(first.passable).toBe(false);
  f.deps.now = () => new Date(start + 53_000);
  f.calls.length = 0;
  f.data.answer = () => clean;
  await expect(f.retry(first.reviewId)).rejects.toThrow("547s remaining");
  expect(f.calls).toHaveLength(0);
});

test("a lane that answered one batch and hit a limit on another is not skipped", async () => {
  const f = fixture();
  f.put("a.ts", "// a filler\n".repeat(15_000));
  f.put("b.ts", "// b filler\n".repeat(15_000));
  f.data.answer = (lane, prompt) => lane === "openai" && prompt.includes('path="a.ts"') ? new Error("429 rate_limit_error") : clean;
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  expect(first).toMatchObject({ batches: 2, passable: false });
  f.calls.length = 0;
  f.data.answer = () => clean;
  const done = await f.retry(first.reviewId);
  // Only the limited openai batch runs again; anthropic and the answered openai batch are reused.
  expect(f.calls.map(({ lane }) => lane)).toEqual(["openai"]);
  expect(done.passable).toBe(true);
  expect(f.deps.readAll().at(-1)).not.toHaveProperty("limitSkipped");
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
  // One refusal names everything the next call has to change.
  await expect(f.retry(second.reviewId, { verifyFixes: true, probeResults: [{ findingId: coverageId, command, exitCode: 0, output: "" }] }))
    .rejects.toThrow(new RegExp(`drop probeResults .*resolutions\\[\\]\\.evidence; add resolutions:.*${coverageId}`));
  await expect(f.retry(second.reviewId, { verifyFixes: true, capExtension: { reason: "", userQuote: "" } })).rejects.toThrow(new RegExp(`drop capExtension; add resolutions:.*${coverageId}`));
  await expect(f.retry(second.reviewId, { verifyFixes: true, sessionRuns: [f.passingRun(command)] })).rejects.toThrow(coverageId);
  expect(f.calls).toHaveLength(0);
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
  expect(checked.action).toBe("FIX");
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

// 2026-12-06 (xr-20261205163449-80bfe4): R1 fixes made before round 2 were absent from the fixes-only delta, the reviewer could
// only answer "unresolved", and resolve refused them until a waiver published the change.
test.each(["unresolved", "confirmed"] as const)("fixes-only: an earlier fix reaches the reviewer; %s after a rerun", async (verdict) => {
  const f = fixture();
  f.put("b.ts", "export const b = 1;\n");
  const finding = (file: string) => JSON.stringify({ findings: [{ ...JSON.parse(defect).findings[0], file, proof: "cited-line" }] });
  f.data.answer = (lane) => lane === "openai" ? finding("a.ts") : clean;
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const r1 = first.findings[0]!.id;
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = (lane) => lane === "openai" ? finding("b.ts") : clean;
  const second = await f.retry(first.reviewId);
  const r2 = second.findings[0]!.id;
  f.put("b.ts", "export const b = 2;\n");
  await Bun.sleep(5);
  const resolutions = [
    { id: r1, status: "fixed", evidence: "a.ts now exports 2; ran the declared check." },
    { id: r2, status: "fixed", evidence: "b.ts now exports 2; ran the declared check." },
  ];
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [], verdicts: [
    { id: r1, verdict, why: verdict === "unresolved" ? "No diff for a.ts is included in the provided delta." : "a.ts still exports the wrong value." },
    { id: r2, verdict: "withdrawn", why: "b.ts exports 2." },
  ] }) : clean;
  f.calls.length = 0;
  const early = f.passingRun();
  const smoke = { ...f.passingRun("grep -c const a.ts"), output: "1" };
  const verify = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [early, smoke] });
  const prompt = f.calls.find(({ lane }) => lane === "openai")!.prompt;
  expect(prompt).toContain('<delta path="a.ts" since-round="1"');
  expect(prompt).toContain("-export const a = 1;\n+export const a = 2;");
  expect(prompt).toContain('<delta path="b.ts"');
  expect(prompt).toContain("grep -c const a.ts");
  expect(verify.action).toBe(verdict === "unresolved" ? "RESOLVE" : "FIX");
  // The checks recorded before the fixes-only round do not count as the rerun.
  expect(await runResolve({ reviewId: verify.reviewId, resolutions, sessionRuns: [early] }, f.deps)).toMatchObject({ pass: false, open: [r1],
    rejected: [{ id: r1, reason: expect.stringContaining(verdict === "unresolved" ? "unresolved (insufficient evidence)" : "HOLD") }] });
  await Bun.sleep(5);
  const after = await f.resolve(verify.reviewId, resolutions);
  const gate = () => runGate({ cwd: f.cwd, files: ["a.ts", "b.ts"], highRisk: ["a.ts", "b.ts"], ledgerPath: f.ledger, exec: f.deps.exec });
  if (verdict === "unresolved") {
    expect(after).toMatchObject({ action: "PASS", pass: true, open: [] });
    expect(await gate()).toMatchObject({ checked: true, decision: { uncovered: [] } });
  } else {
    expect(after).toMatchObject({ pass: false, open: [r1] });
    await expect(gate()).rejects.toThrow();
  }
});

test.each(["a.ts", "a.test.ts"] as const)("fixes-only: an unresolved fix in evidence-named %s", async (edited) => {
  const f = fixture();
  f.put("b.ts", "import { a } from './a';\nexport const b = a;\n");
  f.put("a.test.ts", "// a test\n");
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [{ ...JSON.parse(defect).findings[0], file: "b.ts", proof: "reasoned" }] }) : clean;
  const first = await f.review({ files: ["a.ts", "b.ts", "a.test.ts"] });
  const id = first.findings[0]!.id;
  f.put(edited, edited === "a.ts" ? "export const a = 2;\n" : "// a test\nexpect(a).toBe(2);\n");
  f.data.answer = () => clean;
  const second = await f.retry(first.reviewId);
  await Bun.sleep(5);
  const resolutions = [{ id, status: "fixed", evidence: `b.ts reads a from a.ts; fixed in ${edited} and ran the declared check.` }];
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [], verdicts: [{ id, verdict: "unresolved", why: "Cannot tell from the material." }] }) : clean;
  f.calls.length = 0;
  const verify = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(f.calls.find(({ lane }) => lane === "openai")!.prompt).toContain(`<delta path="${edited}" since-round="1"`);
  await Bun.sleep(5);
  const after = await f.resolve(verify.reviewId, resolutions);
  // A changed test file never stands in for the code fix the finding asks for.
  expect(after).toMatchObject(edited === "a.ts" ? { pass: true, open: [] }
    : { pass: false, open: [id], rejected: [{ id, reason: expect.stringContaining("b.ts is unchanged since the finding") }] });
});

test("a round-2 withdrawal of a caller finding closes on the evidence-named runner fix", async () => {
  const f = fixture();
  f.put("b.ts", "import { a } from './a';\nexport const b = a;\n");
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [{ ...JSON.parse(defect).findings[0], file: "b.ts", proof: "reasoned" }] }) : clean;
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const id = first.findings[0]!.id;
  f.put("a.ts", "export const a = 2;\n");
  f.data.answer = (lane) => lane === "openai" ? JSON.stringify({ findings: [], verdicts: [{ id, verdict: "withdrawn", why: "a.ts now exports 2." }] }) : clean;
  const second = await f.retry(first.reviewId);
  expect(second.verdicts).toContainEqual(expect.objectContaining({ id, verdict: "withdrawn" }));
  await Bun.sleep(5);
  expect(await f.resolve(second.reviewId, [{ id, status: "fixed", evidence: "b.ts reads a from a.ts; fixed in a.ts and ran the declared check." }]))
    .toMatchObject({ pass: true, open: [] });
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
  const modules = new URL("../lib/cross-review/", import.meta.url);
  const library = hash(fs.readdirSync(modules).filter(name => name.endsWith(".ts")).sort().map(name => hash(fs.readFileSync(new URL(name, modules)))).join(":"));
  const policy = [library, ...["../cross-review.ts", "../../rules/harness-policy.json", "../../rules/cross-review-procedure.md"]
    .map(path => hash(fs.readFileSync(new URL(path, import.meta.url))))].join(":");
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
  f.deps.append({ ...row, reviewId: "timed", reviewers: row.reviewers.map(r => ({ ...r, elapsedMs: MAX_WORK_UNIT_REVIEW_SECONDS * 1000 - 40 - Math.max(...row.reviewers.map(r => r.elapsedMs ?? 0)) })) });
  f.put("a.ts", "export const a = 2;\n");
  f.deps.prepareReviewer = async lane => ({ model: lane, fingerprint: lane, complete: async () => {
    if (lane === "openai") await new Promise(resolve => setTimeout(resolve, 200));
    return { model: lane, text: clean };
  } });
  const result = await f.review();
  expect(result).toMatchObject({ passable: false, parts: [{ status: "ok" }, { status: "error" }] });
});

test("progress then repeated timeouts allow only one approved retry of remaining calls", async () => {
  const f = fixture();
  f.data.answer = () => new Error("timeout");
  const first = await f.review();
  f.data.answer = lane => lane === "openai" ? new Error("timeout") : clean;
  const second = await f.retry(first.reviewId);
  expect(second.action).toBe("RETRY");
  const held = await f.retry(second.reviewId);
  expect(held.nextStep).toContain("interactive retry");
  let dialogs = 0;
  f.deps.confirmRecovery = async () => { dialogs++; return true; };
  f.calls.length = 0;
  const last = await f.retry(held.reviewId);
  expect(last.action).toBe("HOLD");
  await expect(f.retry(last.reviewId)).rejects.toThrow("used its one approved retry");
  expect(dialogs).toBe(1);
  expect(f.calls.map(c => c.lane)).toEqual(["openai"]);
});

test("max and high both use 300 KiB batches", async () => {
  const run = async (effort: Effort, lines: number) => {
    const f = fixture();
    f.data.effort = effort;
    f.put("a.ts", `// ${"x".repeat(96)}\n`.repeat(lines));
    await f.review({ authors: ["openai/author"] });
    return f.calls.map(c => Buffer.byteLength(c.prompt));
  };
  const high = await run("high", 2200);
  expect(high).toHaveLength(1);
  expect(high[0]).toBeGreaterThan(160 * 1024);
  const max = await run("max", 2200);
  expect(max).toHaveLength(1);
  expect(max[0]).toBeGreaterThan(160 * 1024);
  const fallback = await run("max", 28000);
  expect(Math.max(...fallback)).toBeGreaterThan(160 * 1024);
  expect(Math.max(...fallback)).toBeLessThanOrEqual(300 * 1024);
  expect(fallback.length).toBeLessThanOrEqual(16);
});

test("queued batches share the round deadline with three active calls per lane", async () => {
  const f = fixture();
  f.put("a.ts", "// 123456\n".repeat(110000));
  f.data.effort = "max";
  let active = 0, peak = 0;
  const deadlines: number[] = [];
  f.deps.prepareReviewer = async (lane, effort) => ({
    model: f.model[lane], effort, fingerprint: lane,
    complete: async (_prompt, _signal, deadline) => {
      deadlines.push(deadline!);
      peak = Math.max(peak, ++active);
      await Bun.sleep(15);
      active--;
      return {model:f.model[lane], effort, text:clean};
    },
  });
  await f.review({authors:["openai/author"]});
  expect(peak).toBe(3);
  expect(deadlines[3]).toBe(deadlines[0]!);
});

function splitLane() {
  const f = fixture();
  f.put("a.ts", "// 123456\n".repeat(145000));
  return { ...f, start: () => f.review({ authors: ["openai/author"] }) };
}

test.each(["failure", "limit", "outage", "partial"])("split lane stops only on complete or provider failure: %s", async kind => {
  const f = splitLane();
  f.data.answer = () => {
    if (kind === "failure") return new Error("bad response");
    if (f.calls.length !== 1) return clean;
    if (kind === "limit") return new Error("429 rate_limit_error");
    if (kind === "outage") return Object.assign(new Error("Service unavailable"), { errorStatus: 503, stopReason: "error", errorMessage: "Service unavailable" });
    return new Error("bad response");
  };
  const result = await f.start();
  const parts = result.parts!;
  expect(parts.length).toBeGreaterThan(3);
  const calls = f.calls.length;
  if (kind === "failure") expect(calls).toBe(3);
  if (kind === "partial") expect(calls).toBe(parts.length);
  else expect(calls).toBeLessThan(parts.length);
  for (const part of parts.slice(calls)) expect(part.notCalled).toBe(true);
  expect(workUnitReviews(f.deps.readAll(), [result.reviewId]).calls).toBe(calls);
  if (kind === "partial") {
    f.deps.roundTimeoutMs = 0;
    const retry = await f.retry(result.reviewId);
    expect(retry.parts![0]).toMatchObject({ notCalled: true });
    for (const part of retry.parts!.slice(1)) expect(part).toMatchObject({ reused: true, status: "ok" });
    expect(f.calls).toHaveLength(calls);
  }
});

test("round timeout bounds in-flight calls and does not charge queued batches", async () => {
  const f = splitLane();
  f.deps.roundTimeoutMs = 40;
  let started = 0;
  f.deps.prepareReviewer = async lane => ({
    model: f.model[lane], fingerprint: lane, complete: async () => {
      started++;
      return new Promise<never>(() => {});
    },
  });
  const before = Date.now();
  const result = await f.start();
  expect(Date.now() - before).toBeLessThan(3000);
  expect(started).toBe(3);
  expect(result.parts![3]).toMatchObject({ notCalled: true });
  expect(workUnitReviews(f.deps.readAll(), [result.reviewId]).calls).toBe(3);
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
  f.deps.confirmRecovery = async () => true;
  const recovered = await f.retry(third.reviewId);
  expect(f.calls.map(c => c.lane)).toEqual(["openai"]);
  expect(recovered.action).toBe("RESOLVE");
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
  f.put("a.ts", "// a filler\n".repeat(8_000) + KEEP);
  f.put("b.ts", "// b filler\n".repeat(8_000) + KEEP);
  const finding = (file: string) => ({ file, line: 1, severity: "major", claim: `Wrong ${file}`, why: "Expected 2" });
  f.data.answer = (lane, prompt) => lane !== "openai" ? clean
    : JSON.stringify({ findings: ["a.ts", "b.ts"].filter((file) => prompt.includes(`path="${file}"`)).map(finding) });
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const ids = Object.fromEntries(first.findings.map((item) => [item.file, item.id]));
  f.put("a.ts", "// A filler\n".repeat(8_000) + KEEP);
  f.put("b.ts", "// B filler\n".repeat(8_000) + KEEP);
  f.data.answer = () => clean;
  const delta = await f.retry(first.reviewId);
  expect(delta.batches).toBeGreaterThan(1);
  const resolutions = ["a.ts", "b.ts"].map((file) => ({ id: ids[file]!, status: "fixed", evidence: `Rewrote ${file}; ran ${check}` }));
  // The fixes-only delta itself must be large enough to split.
  f.put("a.ts", "// A2 filler\n".repeat(8_000) + KEEP);
  f.put("b.ts", "// B2 filler\n".repeat(8_000) + KEEP);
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
  // The work unit's structural pre-check (round 0) precedes this high-risk review.
  appendFileSync(f.ledger, `${JSON.stringify({ type: "cross-review-precheck", ts: new Date().toISOString(), precheckId: "pc-fixture", sessionId: "fixture",
    root: realpathSync(tree), files: [{ path: "a.ts", blob: "0".repeat(40) }], status: "ok" })}\n`);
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

// ── 2026-12-06 수렴율: 지적별 수정 증거, delta 라운드의 명시 판정, 종결 증거 유지 ──────────────────────────

const majors = (...items: [file: string, line: number, claim: string][]) => JSON.stringify({ findings: items.map(([file, line, claim]) =>
  ({ file, line, severity: "major", proof: "reasoned", claim, why: "Walked the failing path", probe: { steps: "Read the value", expectIfReal: "wrong" } })) });
const judged = (verdicts: Record<string, string>, findings: object[] = []) => JSON.stringify({ findings,
  verdicts: Object.entries(verdicts).map(([id, verdict]) => ({ id, verdict, why: `Judged ${verdict} from the shown code.` })) });
const fromOpenai = (answer: string | ((prompt: string) => string)) => (lane: Lane, prompt: string) =>
  lane !== "openai" ? clean : typeof answer === "string" ? answer : answer(prompt);
const submittedIn = (prompt: string, id: string) => prompt.includes(`"submission":{"id":"${id}"`);

/** seat.ts and wiring.ts depend on each other (wiring imports seat); ledger.ts and notes.ts name no other file. */
function seatRepo() {
  const f = fixture();
  f.put("seat.ts", "export const seat = 1;\nexport const origin = 'chang';\n");
  f.put("wiring.ts", 'import { seat } from "./seat";\nexport const wired = seat;\n');
  f.put("ledger.ts", "export const total = 1;\n");
  f.put("notes.ts", "export const memo = 1;\n");
  const files = ["seat.ts", "wiring.ts", "ledger.ts", "notes.ts"];
  const openaiPrompt = () => f.calls.findLast(({ lane }) => lane === "openai")!.prompt;
  return { ...f, files, openaiPrompt };
}

test("12-05 ba14c5: four round-1 findings fixed before round 2 close there, and round 3 verifies only the one left", async () => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"], ["seat.ts", 2, "Origin label is misspelt"],
    ["wiring.ts", 2, "Wiring exports the raw seat"], ["ledger.ts", 1, "Total starts at one"], ["notes.ts", 1, "Memo starts at one"]));
  const first = await f.review({ files: f.files });
  const ids = first.findings.map(({ id }) => id);
  const [seat, origin, wired, total, memo] = ids as [string, string, string, string, string];
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'change';\n");
  f.put("wiring.ts", 'import { seat } from "./seat";\nexport const wired = seat + 1;\n');
  f.put("ledger.ts", "export const total = 2;\n");
  f.data.answer = fromOpenai(judged({ [seat]: "withdrawn", [origin]: "withdrawn", [wired]: "withdrawn", [total]: "withdrawn", [memo]: "confirmed" }));
  const second = await f.retry(first.reviewId);
  expect(f.openaiPrompt()).toContain(`EARLIER FINDING VERDICTS: return exactly one verdict for each of ${ids.join(", ")}`);
  expect(second).toMatchObject({ round: 2, action: "FIX" });
  expect(second.verdicts?.filter(({ verdict }) => verdict === "withdrawn").map(({ id }) => id)).toEqual([seat, origin, wired, total]);
  f.put("notes.ts", "export const memo = 2;\n");
  await Bun.sleep(5);
  const resolutions = ids.map((id) => ({ id, status: "fixed", evidence: `Corrected the value for ${id}; ran ${check}` }));
  f.data.answer = fromOpenai((prompt) => judged(Object.fromEntries(ids.filter((id) => submittedIn(prompt, id)).map((id) => [id, "withdrawn"]))));
  const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  // The four findings round 2 closed are neither submitted again nor shown again.
  expect(verified).toMatchObject({ round: 3, action: "RESOLVE", alreadyVerified: [seat, origin, wired, total] });
  expect(ids.filter((id) => submittedIn(f.openaiPrompt(), id))).toEqual([memo]);
  expect(f.openaiPrompt()).toContain('<delta path="notes.ts">');
  for (const path of ["seat.ts", "wiring.ts", "ledger.ts"]) expect(f.openaiPrompt()).not.toContain(`<delta path="${path}"`);
  expect(f.openaiPrompt()).not.toContain("Origin label is misspelt");
  expect(verified.verdicts).toMatchObject([{ id: memo, verdict: "withdrawn" }]);
  expect(await f.resolve(verified.reviewId, resolutions)).toMatchObject({ action: "PASS", pass: true, open: [] });
});

test("12-05 ba14c5 replay: a fixes-only round shows the fix of a round-1 finding that round 2 already saw", async () => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: f.files });
  const id = first.findings[0]!.id;
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  // Round 2 gives no verdict, as every round recorded before this change did.
  f.data.answer = () => clean;
  const second = await f.retry(first.reviewId);
  expect(second.verdicts).toBeUndefined();
  await Bun.sleep(5);
  const resolutions = [{ id, status: "fixed", evidence: `seat is 2 now; ran ${check}` }];
  // The reviewer withdraws only when it can read the fix itself.
  f.data.answer = fromOpenai((prompt) => judged({ [id]: prompt.includes("+export const seat = 2;") ? "withdrawn" : "unresolved" }));
  const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(f.openaiPrompt()).toContain('<delta path="seat.ts" since-round="1" changed-since-round-2="none">');
  expect(f.openaiPrompt()).toContain("round 1 snapshot, when the finding was raised");
  expect(f.openaiPrompt()).not.toContain('<delta path="notes.ts"');
  expect(verified.verdicts).toMatchObject([{ id, verdict: "withdrawn" }]);
  expect(await f.resolve(verified.reviewId, resolutions)).toMatchObject({ action: "PASS", pass: true, open: [] });
});

test("fix verification shows an imported module changed with its caller, but not unrelated edits", async () => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["wiring.ts", 2, "Wrong value reaches the caller"]));
  const first = await f.review({ files: f.files });
  const id = first.findings[0]!.id;
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  f.put("wiring.ts", 'import { seat } from "./seat";\nexport const wired = seat + 1;\n');
  f.put("notes.ts", "export const memo = 2;\n");
  f.data.answer = () => clean;
  const second = await f.retry(first.reviewId);
  await Bun.sleep(5);
  const resolutions = [{ id, status: "fixed", evidence: `Corrected wiring.ts; ran ${check}` }];
  f.data.answer = fromOpenai((prompt) => judged({ [id]: prompt.includes("+export const seat = 2;") ? "withdrawn" : "unresolved" }));
  const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(f.openaiPrompt()).toContain('<delta path="seat.ts" since-round="1" changed-since-round-2="none">');
  expect(f.openaiPrompt()).not.toContain('<delta path="notes.ts"');
  expect(await f.resolve(verified.reviewId, resolutions)).toMatchObject({ pass: true, open: [] });
});

test.each([
  ["keeps its import", 'import { seat } from "./seat";\nexport const wired = seat * 2;\n'],
  ["drops its import", "export const wired = 0;\n"],
] as const)("a verified closure survives an edit to an unrelated file and is void after an edit to related code (the caller %s)", async (_case, wiring) => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: f.files });
  const id = first.findings[0]!.id;
  f.put("seat.ts", "export const seat = 3;\nexport const origin = 'chang';\n");
  f.data.answer = fromOpenai(judged({ [id]: "confirmed" }));
  const second = await f.retry(first.reviewId);
  const resolutions = [{ id, status: "fixed", evidence: `seat is 2 now; ran ${check}` }];
  expect(await f.resolve(second.reviewId, resolutions)).toMatchObject({ action: "VERIFY", pass: false, open: [id],
    rejected: [{ id, reason: expect.stringContaining("owning reviewer confirmed") }] });
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  await Bun.sleep(5);
  f.data.answer = fromOpenai(judged({ [id]: "withdrawn" }));
  const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  const resolveWith = async (...paths: string[]) => {
    await Bun.sleep(5);
    return runResolve({ reviewId: verified.reviewId, resolutions, sessionRuns: [f.passingRun()],
      unreviewedAcknowledgements: paths.map((path) => ({ path, evidence: `Ran ${check} on this content` })) }, f.deps);
  };
  // notes.ts names no reviewed file and none names it: the withdrawal of the seat.ts finding still stands.
  f.put("notes.ts", "export const memo = 5;\n");
  expect(await resolveWith("notes.ts")).toMatchObject({ action: "PASS", pass: true, open: [] });
  // wiring.ts imported seat when the reviewer withdrew the finding: a change there may bring the defect back, so the reviewer
  // has to see it, also when the edit removes the import that made it a caller.
  f.put("wiring.ts", wiring);
  expect(await resolveWith("notes.ts", "wiring.ts")).toMatchObject({ action: "HOLD", pass: false, open: [id],
    rejected: [{ id, reason: expect.stringContaining("owning reviewer confirmed") }] });
});

test.each([false, true])("a round-2 withdrawal needs no third round unless a bound input changed (changed: %p)", async (inputChanged) => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: f.files, inputs: ["contract.md"] });
  const id = first.findings[0]!.id;
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  f.data.answer = fromOpenai(judged({ [id]: "withdrawn" }));
  const second = await f.retry(first.reviewId);
  expect(second).toMatchObject({ round: 2, action: "RESOLVE" });
  if (inputChanged) f.put("contract.md", "Revised contract\n");
  await Bun.sleep(5);
  const resolutions = [{ id, status: "fixed", evidence: `seat is 2 now; ran ${check}` }];
  const verify = () => f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  if (inputChanged) {
    // The verdict was given against the old contract, so the fix is judged again with its evidence.
    const verified = await verify();
    expect(verified.alreadyVerified).toBeUndefined();
    expect(submittedIn(f.openaiPrompt(), id)).toBe(true);
    return;
  }
  await expect(verify()).rejects.toThrow("no verification round is needed");
  expect(workUnitReviews(f.deps.readAll(), [second.reviewId]).count).toBe(2);
  expect(await f.resolve(second.reviewId, resolutions)).toMatchObject({ action: "PASS", pass: true, open: [] });
});

test("fix evidence follows shifted lines, and only lines changed since the previous round anchor a new finding", async () => {
  const f = fixture();
  const body = (head: string, value: number) => `${head}${"// keep\n".repeat(20)}export const anchor = ${value};\n${"// keep\n".repeat(20)}export const other = 1;\n`;
  f.put("seat.ts", body("", 0));
  f.data.answer = fromOpenai(JSON.stringify({ findings: [{ file: "seat.ts", line: 21, severity: "major", proof: "cited-line", claim: "Wrong anchor",
    why: "The literal 0 should be 2", probe: { steps: "Read the anchor literal", expectIfReal: "0" } }] }));
  const first = await f.review({ files: ["seat.ts"] });
  const id = first.findings[0]!.id;
  // Round 2 sees only seven new lines above the finding; the defect moves from line 21 to line 28.
  f.put("seat.ts", body("// moved\n".repeat(7), 0));
  f.data.answer = () => clean;
  const second = await f.retry(first.reviewId);
  f.put("seat.ts", body("// moved\n".repeat(7), 2));
  await Bun.sleep(5);
  const finding = (line: number, claim: string, origin?: string) => ({ file: "seat.ts", line, severity: "major", claim, why: "Read the shown code", ...(origin ? { origin } : {}) });
  f.data.answer = fromOpenai(judged({ [id]: "withdrawn" }, [finding(28, "The new literal is off by one"), finding(3, "The moved header is wrong"), finding(49, "The other export was always wrong", "pre-existing")]));
  const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions: [{ id, status: "fixed", evidence: `anchor is 2 now; ran ${check}` }], sessionRuns: [f.passingRun()] });
  const prompt = f.calls.findLast(({ lane }) => lane === "openai")!.prompt;
  expect(prompt).toContain('<delta path="seat.ts" since-round="1" changed-since-round-2="28">');
  expect(prompt).toContain("+// moved");
  expect(prompt).toContain("+export const anchor = 2;");
  expect(verified.verdicts).toMatchObject([{ id, verdict: "withdrawn" }]);
  // Line 28 changed after round 2 and blocks; line 3 was already reviewed in round 2; line 49 never changed.
  expect(verified.findings.map(({ line, outsideChange }) => [line, outsideChange])).toEqual([[28, undefined], [3, "unanchored"], [49, "pre-existing"]]);
});

test("a split delta round keeps the verdict of the part that saw each fix, and closed findings need no third round", async () => {
  const f = fixture();
  f.put("a.ts", "// a filler\n".repeat(8_000) + KEEP);
  f.put("b.ts", "// b filler\n".repeat(8_000) + KEEP);
  f.data.answer = (lane, prompt) => lane !== "openai" ? clean
    : majors(...["a.ts", "b.ts"].filter((file) => prompt.includes(`path="${file}"`)).map((file) => [file, 1, `Wrong ${file}`] as [string, number, string]));
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const ids = Object.fromEntries(first.findings.map((item) => [item.file, item.id]));
  f.put("a.ts", "// A filler\n".repeat(8_000) + KEEP);
  f.put("b.ts", "// B filler\n".repeat(8_000) + KEEP);
  // Each part withdraws the finding whose file it shows and cannot settle the other one.
  f.data.answer = fromOpenai((prompt) => judged(Object.fromEntries(["a.ts", "b.ts"].map((file) => [ids[file]!, prompt.includes(`<delta path="${file}"`) ? "withdrawn" : "unresolved"]))));
  const delta = await f.retry(first.reviewId);
  expect(delta.batches).toBeGreaterThan(1);
  expect(delta).toMatchObject({ action: "RESOLVE", verdicts: [{ id: ids["a.ts"], verdict: "withdrawn" }, { id: ids["b.ts"], verdict: "withdrawn" }] });
  const resolutions = ["a.ts", "b.ts"].map((file) => ({ id: ids[file]!, status: "fixed", evidence: `Rewrote ${file}; ran ${check}` }));
  await Bun.sleep(5);
  await expect(f.retry(delta.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] })).rejects.toThrow("no verification round is needed");
  expect(await f.resolve(delta.reviewId, resolutions)).toMatchObject({ action: "PASS", pass: true, open: [] });
});

test("a split fixes-only round carries each round-1 fix to the batch that shows it", async () => {
  const f = fixture();
  f.put("a.ts", "// a filler\n".repeat(8_000) + KEEP);
  f.put("b.ts", "// b filler\n".repeat(8_000) + KEEP);
  f.data.answer = (lane, prompt) => lane !== "openai" ? clean
    : majors(...["a.ts", "b.ts"].filter((file) => prompt.includes(`path="${file}"`)).map((file) => [file, 1, `Wrong ${file}`] as [string, number, string]));
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const ids = Object.fromEntries(first.findings.map((item) => [item.file, item.id]));
  f.put("a.ts", "// A filler\n".repeat(8_000) + KEEP);
  f.put("b.ts", "// B filler\n".repeat(8_000) + KEEP);
  f.data.answer = () => clean;
  const delta = await f.retry(first.reviewId);
  // Nothing changes after round 2: the only evidence of both fixes is the round-1 to current diff.
  const resolutions = ["a.ts", "b.ts"].map((file) => ({ id: ids[file]!, status: "fixed", evidence: `Rewrote ${file}; ran ${check}` }));
  await Bun.sleep(5);
  f.calls.length = 0;
  f.data.answer = (_lane, prompt) => judged(Object.fromEntries(resolutions.filter(({ id }) => submittedIn(prompt, id)).map(({ id }) => [id, "withdrawn"])));
  const verified = await f.retry(delta.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(verified.batches).toBeGreaterThan(1);
  for (const { prompt } of f.calls) for (const file of ["a.ts", "b.ts"])
    expect(submittedIn(prompt, ids[file]!)).toBe(prompt.includes(`<delta path="${file}" since-round="1"`));
  expect(verified.verdicts?.filter(({ verdict }) => verdict !== "withdrawn")).toEqual([]);
  expect(await f.resolve(verified.reviewId, resolutions)).toMatchObject({ action: "PASS", pass: true, open: [] });
});

test("a round-2 'still open' verdict keeps the finding blocking, and the cap ends in HOLD", async () => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: f.files });
  const id = first.findings[0]!.id;
  // The file changes, but not into a fix: a changed blob alone used to close the finding.
  f.put("seat.ts", "export const seat = 3;\nexport const origin = 'chang';\n");
  f.data.answer = fromOpenai(judged({ [id]: "confirmed" }));
  const second = await f.retry(first.reviewId);
  expect(second).toMatchObject({ action: "FIX", findings: [], verdicts: [{ id, verdict: "confirmed" }] });
  const resolutions = [{ id, status: "fixed", evidence: `Changed the seat value; ran ${check}` }];
  expect(await f.resolve(second.reviewId, resolutions)).toMatchObject({ action: "VERIFY", pass: false, open: [id] });
  f.put("seat.ts", "export const seat = 4;\nexport const origin = 'chang';\n");
  await Bun.sleep(5);
  const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(verified).toMatchObject({ round: 3, action: "FIX", verdicts: [{ id, verdict: "confirmed" }] });
  expect(await f.resolve(verified.reviewId, resolutions)).toMatchObject({ action: "HOLD", pass: false, open: [id] });
  await expect(runGate({ cwd: f.cwd, files: ["seat.ts"], highRisk: ["seat.ts"], ledgerPath: f.ledger, exec: f.deps.exec })).rejects.toThrow("HOLD: This work unit");
});

test("12-05 ci-local: a waiver that published a held chain lets the same session review the next change; nothing else lifts the cap", async () => {
  const f = fixture();
  f.data.answer = (lane) => lane === "openai" ? defect : clean;
  const first = await f.review();
  const id = first.findings[0]!.id;
  f.put("a.ts", "export const a = 3;\n");
  f.data.answer = fromOpenai(judged({ [id]: "confirmed" }));
  const second = await f.retry(first.reviewId);
  f.put("a.ts", "export const a = 4;\n");
  await Bun.sleep(5);
  const resolutions = [{ id, status: "fixed", evidence: `Changed the value; ran ${check}` }];
  const held = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(await f.resolve(held.reviewId, resolutions)).toMatchObject({ action: "HOLD", pass: false, open: [id] });
  // The same work cannot start over under reworded criteria, from another session, or by superseding its own chain.
  f.data.answer = () => clean;
  await expect(f.review({ acceptance: "Reworded criteria for the same change" })).rejects.toThrow("used all 3 code reviews");
  f.deps.sessionId = "another";
  await expect(f.review()).rejects.toThrow("used all 3 code reviews");
  f.deps.sessionId = "maker";
  await expect(f.review({ supersedes: [{ reviewId: held.reviewId, reason: "The held chain cannot close any more" }] })).rejects.toThrow("used all 3 code reviews");
  const reviews = () => f.deps.readAll().filter(({ type }) => type === "cross-review").length;
  expect(reviews()).toBe(3);
  // The user approves publishing the held content. The next change to the same file is separate work.
  await runGate({ cwd: f.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: f.ledger, exec: f.deps.exec, waiver: "User approved publishing the held chain.", authorizeWaiver: async () => true });
  f.put("a.ts", "export const a = 5;\n");
  expect(await f.review()).toMatchObject({ round: 1, passable: true, action: "RESOLVE", findings: [] });
});

test("a closure given by another engine on the same seat still stands for the finding", async () => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"], ["notes.ts", 1, "Memo starts at one"]));
  const first = await f.review({ files: f.files });
  const [seat, memo] = first.findings.map(({ id }) => id) as [string, string];
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  // The seat's first engine is unavailable in round 2 and another engine answers for the same lane.
  f.model.openai = "agy/fixture-neon";
  f.data.answer = fromOpenai(judged({ [seat]: "withdrawn", [memo]: "confirmed" }));
  const second = await f.retry(first.reviewId);
  expect(second.verdicts).toMatchObject([{ id: seat, verdict: "withdrawn", reviewer: "agy/fixture-neon" }, { id: memo, verdict: "confirmed", reviewer: "agy/fixture-neon" }]);
  f.model.openai = "openai/fixture";
  f.put("notes.ts", "export const memo = 2;\n");
  await Bun.sleep(5);
  const resolutions = [seat, memo].map((id) => ({ id, status: "fixed", evidence: `Corrected ${id}; ran ${check}` }));
  f.data.answer = fromOpenai(judged({ [memo]: "withdrawn" }));
  const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(verified).toMatchObject({ alreadyVerified: [seat], verdicts: [{ id: memo, verdict: "withdrawn", reviewer: "openai/fixture" }] });
  expect(await f.resolve(verified.reviewId, resolutions)).toMatchObject({ action: "PASS", pass: true, open: [] });
});

test.each(["withdrawn", "silent", "code defect confirmed", "unresolved, then verified"] as const)("12-05 b6797c: a missing-test finding closes in round 2 only on the owner's withdrawal and the new declared check (%s)", async (mode) => {
  const f = fixture();
  f.put("value.test.sh", "test -s a.ts\n");
  f.data.answer = fromOpenai(JSON.stringify({ findings: [
    { file: "value.test.sh", line: 1, severity: "major", kind: "defect", claim: "No declared check covers criterion 2", why: "The check only tests existence." },
    { file: "a.ts", line: 1, severity: "major", kind: "defect", claim: "Wrong value", why: "Expected 2" },
  ] }));
  const first = await f.review({ files: ["a.ts", "value.test.sh"] });
  const [missingTest, wrongValue] = first.findings.map(({ id }) => id) as [string, string];
  // The fix of the test finding is a new test file; the file the finding names stays as it was.
  f.put("a.ts", "export const a = 2;\n");
  f.put("live.test.sh", "grep -Fxq 'export const a = 2;' a.ts\n");
  const command = "bash live.test.sh";
  f.data.answer = mode === "silent" ? () => clean
    : fromOpenai(judged({ [missingTest]: mode === "unresolved, then verified" ? "unresolved" : "withdrawn", [wrongValue]: mode === "code defect confirmed" ? "confirmed" : "withdrawn" }));
  const second = await f.retry(first.reviewId, { files: ["live.test.sh"], checks: [command] });
  expect(f.calls.findLast(({ lane }) => lane === "openai")!.prompt).toContain('<new-since-last-round path="live.test.sh">');
  const resolutions = [
    { id: missingTest, status: "fixed", evidence: `Added live.test.sh; ${command} exits 0 and fails on the old value` },
    { id: wrongValue, status: "fixed", evidence: `a is 2 now; ${command}` },
  ];
  if (mode === "unresolved, then verified") {
    // Round 2 could not settle the test finding. The third round shows the new test file whole, although round 2 already saw it
    // and it has not changed since, and leaves out the code finding round 2 closed.
    await Bun.sleep(5);
    f.data.answer = fromOpenai((prompt) => judged({ [missingTest]: prompt.includes("+grep -Fxq 'export const a = 2;' a.ts") ? "withdrawn" : "unresolved" }));
    const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun(), f.passingRun(command)] });
    expect(f.calls.findLast(({ lane }) => lane === "openai")!.prompt).toContain('<delta path="live.test.sh" since-round="1" changed-since-round-2="none">');
    expect(verified).toMatchObject({ round: 3, alreadyVerified: [wrongValue], verdicts: [{ id: missingTest, verdict: "withdrawn" }] });
    expect(await f.resolve(verified.reviewId, resolutions, command)).toMatchObject({ action: "PASS", pass: true, open: [] });
    return;
  }
  const resolved = await f.resolve(second.reviewId, resolutions, command);
  if (mode === "withdrawn") expect(resolved).toMatchObject({ action: "PASS", pass: true, open: [] });
  // Without the reviewer's verdict the old rule stands: the named test file did not change.
  else if (mode === "silent") expect(resolved).toMatchObject({ pass: false, open: [missingTest],
    rejected: [{ id: missingTest, reason: expect.stringContaining("changed blob on the identified finding path") }] });
  // A test that now exists does not close a code defect the reviewer still sees.
  else expect(resolved).toMatchObject({ action: "VERIFY", pass: false, open: [wrongValue],
    rejected: [{ id: wrongValue, reason: expect.stringContaining("owning reviewer confirmed") }] });
});

test("a delta round shows the runs made since the previous round and leaves the older ones out", async () => {
  const f = seatRepo();
  const early = { ...f.passingRun("test -s seat.ts"), output: "early run before round 1" };
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: f.files, sessionRuns: [early] });
  expect(f.openaiPrompt()).toContain("early run before round 1");
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  await Bun.sleep(5);
  const later = { ...f.passingRun("grep -c seat seat.ts"), output: "2 lines after the fix" };
  f.data.answer = () => clean;
  await f.retry(first.reviewId, { sessionRuns: [early, later] });
  expect(f.openaiPrompt()).toContain("===== OBSERVED RUNS");
  expect(f.openaiPrompt()).toContain("command: grep -c seat seat.ts");
  expect(f.openaiPrompt()).toContain("2 lines after the fix");
  expect(f.openaiPrompt()).not.toContain("early run before round 1");
});

// ── 2026-12-06 1회차 교차 검토(xr-20261205164324-bcd123)의 지적 8건 ──────────────────────────────────────

test("an owner's probe withdrawal on the current content is not asked for again in the next code round", async () => {
  const f = fixture();
  f.put("b.ts", "export const b = 1;\n");
  f.data.answer = fromOpenai(JSON.stringify({ findings: [
    { file: "a.ts", line: 1, severity: "major", proof: "needs-run", claim: "The runtime value may be wrong", why: "Needs execution", probe: { steps: "Run the check", expectIfReal: "1" } },
    { file: "b.ts", line: 1, severity: "major", proof: "reasoned", claim: "b starts at one", why: "Expected 2" },
  ] }));
  const first = await f.review({ files: ["a.ts", "b.ts"] });
  const [probed, open] = first.findings.map(({ id }) => id) as [string, string];
  f.data.answer = fromOpenai(judged({ [probed]: "withdrawn" }));
  const probe = await f.retry(first.reviewId, { probeResults: [{ findingId: probed, command: check, exitCode: 0, output: "The value is right." }] });
  // Only the other finding's file changes, so the probe withdrawal is still bound to a.ts.
  f.put("b.ts", "export const b = 2;\n");
  f.data.answer = fromOpenai(judged({ [open]: "withdrawn" }));
  const delta = await f.retry(probe.reviewId);
  const prompt = f.calls.findLast(({ lane }) => lane === "openai")!.prompt;
  expect(prompt).toContain(`EARLIER FINDING VERDICTS: return exactly one verdict for each of ${open}, judged`);
  expect(prompt.split("ALREADY VERIFIED")[1]).toContain(probed);
  // The probe was the chain's second round; this delta spends the second code review.
  expect(delta).toMatchObject({ round: 3, action: "RESOLVE" });
});

test.each([
  ["a caller of the finding's file", 'import { seat } from "./seat";\nexport const called = seat;\n', true],
  ["an unrelated file", "export const called = 1;\n", false],
] as const)("a file added to the review in the fixes-only round voids a round-2 withdrawal only when it is %s", async (_case, text, related) => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: f.files });
  const id = first.findings[0]!.id;
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  f.data.answer = fromOpenai(judged({ [id]: "withdrawn" }));
  const second = await f.retry(first.reviewId);
  f.put("caller.ts", text);
  await Bun.sleep(5);
  const resolutions = [{ id, status: "fixed", evidence: `seat is 2 now; ran ${check}` }];
  const verify = () => f.retry(second.reviewId, { verifyFixes: true, files: ["caller.ts"], resolutions, sessionRuns: [f.passingRun()] });
  if (!related) { await expect(verify()).rejects.toThrow("no verification round is needed"); return; }
  const verified = await verify();
  expect(verified.alreadyVerified).toBeUndefined();
  expect(submittedIn(f.openaiPrompt(), id)).toBe(true);
  expect(f.openaiPrompt()).toContain('path="caller.ts"');
});

test.each(["withdrawn", "confirmed"] as const)("the fixes-only round shows both baselines and holds only outstanding later defects (%s)", async (verdict) => {
  const f = fixture();
  const body = (head: number, far: number) => `export const head = ${head};\n${"// keep\n".repeat(40)}export const far = ${far};\n`;
  f.put("seat.ts", body(0, 0));
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Head is wrong"]));
  const first = await f.review({ files: ["seat.ts"] });
  // Round 2 sees half of the first fix and a new bad literal 41 lines below.
  f.put("seat.ts", body(1, 1));
  f.data.answer = fromOpenai(majors(["seat.ts", 42, "far must stay 0"]));
  const second = await f.retry(first.reviewId);
  const ids = [first.findings[0]!.id, second.findings[0]!.id];
  expect(second.findings[0]).toMatchObject({ line: 42 });
  expect(second.findings[0]!.outsideChange).toBeUndefined();
  // The second finding is fixed by undoing round 2's change, which a round-1-to-current diff cannot show.
  f.put("seat.ts", body(2, 0));
  await Bun.sleep(5);
  const resolutions = ids.map((id) => ({ id, status: "fixed", evidence: `Corrected ${id}; ran ${check}` }));
  f.data.answer = fromOpenai(judged({ [ids[0]!]: "withdrawn", [ids[1]!]: verdict }));
  const verified = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  const prompt = f.calls.findLast(({ lane }) => lane === "openai")!.prompt;
  const [sinceFirst, sincePrevious] = prompt.slice(prompt.indexOf('<delta path="seat.ts" since-round="1"')).split("# The same file again: only the change since the previous round");
  expect(sinceFirst).toContain("+export const head = 2;");
  expect(sinceFirst).not.toContain("export const far = 1;");
  expect(sincePrevious).toContain("-export const far = 1;\n+export const far = 0;");
  if (verdict === "confirmed") {
    expect(verified).toMatchObject({ action: "FIX", roundCap: { heldFindings: [ids[1]] } });
    expect(await f.resolve(verified.reviewId, resolutions)).toMatchObject({ action: "HOLD", pass: false, open: [ids[1]] });
  } else {
    expect(verified).toMatchObject({ action: "RESOLVE", roundCap: { heldFindings: [] } });
    expect(verified.nextStep).not.toContain("mainAcceptance:true");
    expect(await f.resolve(verified.reviewId)).toMatchObject({ pass: false, open: ids });
    expect(await f.resolve(verified.reviewId, resolutions)).toMatchObject({ action: "PASS", pass: true, open: [] });
  }
});

test("a split fixes-only round sends a submission to the batch that shows the test its evidence cites", async () => {
  const f = fixture();
  f.put("a.ts", "// a filler\n".repeat(8_000) + KEEP);
  f.put("b.test.ts", "// b filler\n".repeat(15_000));
  f.data.answer = fromOpenai((prompt) => prompt.includes('path="a.ts"') ? majors(["a.ts", 1, "Wrong a.ts"]) : clean);
  const first = await f.review({ files: ["a.ts", "b.test.ts"] });
  f.put("a.ts", "// A filler\n".repeat(8_000) + KEEP);
  f.put("b.test.ts", "// B filler\n".repeat(15_000));
  f.data.answer = () => clean;
  const delta = await f.retry(first.reviewId);
  const resolutions = first.findings.map(({ id }) => ({ id, status: "fixed", evidence: `Rewrote a.ts; b.test.ts now covers it; ran ${check}` }));
  await Bun.sleep(5);
  f.calls.length = 0;
  // The batch that sees only the cited test cannot settle the code; the batch that sees the fix withdraws.
  f.data.answer = (_lane, prompt) => judged(Object.fromEntries(resolutions.filter(({ id }) => submittedIn(prompt, id))
    .map(({ id }) => [id, prompt.includes('<delta path="a.ts"') ? "withdrawn" : "unresolved"])));
  const verified = await f.retry(delta.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] });
  expect(verified.batches).toBeGreaterThan(1);
  const testOnly = f.calls.filter(({ prompt }) => prompt.includes('<delta path="b.test.ts"') && !prompt.includes('<delta path="a.ts"'));
  expect(testOnly.length).toBeGreaterThan(0);
  for (const { prompt } of f.calls) if (prompt.includes('<delta path="b.test.ts"') || prompt.includes('<delta path="a.ts"'))
    expect(resolutions.every(({ id }) => submittedIn(prompt, id))).toBe(true);
  expect(verified.verdicts?.filter(({ verdict }) => verdict !== "withdrawn")).toEqual([]);
});

test("a saved copy that is not what its round reviewed is not shown as fix evidence", async () => {
  const f = seatRepo();
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: f.files });
  const id = first.findings[0]!.id;
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  f.data.answer = () => clean;
  const second = await f.retry(first.reviewId);
  const saved = (JSON.parse(fs.readFileSync(join(first.snapshotDir, "manifest.json"), "utf8")) as { path: string; file: string }[]).find(({ path }) => path === "seat.ts")!;
  fs.chmodSync(join(first.snapshotDir, saved.file), 0o600);
  writeFileSync(join(first.snapshotDir, saved.file), "export const seat = 9;\nexport const origin = 'chang';\n");
  await Bun.sleep(5);
  f.data.answer = fromOpenai(judged({ [id]: "unresolved" }));
  await f.retry(second.reviewId, { verifyFixes: true, resolutions: [{ id, status: "fixed", evidence: `seat is 2 now; ran ${check}` }], sessionRuns: [f.passingRun()] });
  expect(f.openaiPrompt()).toContain("FIX EVIDENCE GAP: the saved copy of seat.ts (round 1) is not the content that round reviewed");
  expect(f.openaiPrompt()).not.toContain('since-round="1"');
  expect(f.openaiPrompt()).not.toContain("export const seat = 9;");
});

test("a reviewed file reached through a symlinked directory never leaves a withdrawal standing", async () => {
  const f = seatRepo();
  mkdirSync(join(f.cwd, "sub"));
  f.put("sub/caller.ts", "export const called = 1;\n");
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: [...f.files, "sub/caller.ts"] });
  const id = first.findings[0]!.id;
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  f.data.answer = fromOpenai(judged({ [id]: "withdrawn" }));
  const second = await f.retry(first.reviewId);
  // The directory becomes a link to a place outside the checkout whose caller.ts names no module.
  const outside = mkdtempSync(join(tmpdir(), "cross-review-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "caller.ts"), "export const called = 2;\n");
  rmSync(join(f.cwd, "sub"), { recursive: true });
  symlinkSync(outside, join(f.cwd, "sub"));
  await Bun.sleep(5);
  const resolutions = [{ id, status: "fixed", evidence: `seat is 2 now; ran ${check}` }];
  const outcome = await f.retry(second.reviewId, { verifyFixes: true, resolutions, sessionRuns: [f.passingRun()] })
    .then((result) => result.alreadyVerified ?? [], (error: unknown) => String(error));
  // Either the round refuses the unverifiable path or it sends the submission again: the withdrawal is never taken as standing.
  if (typeof outcome === "string") expect(outcome).not.toContain("no verification round is needed");
  else expect(outcome).toEqual([]);
});

test("a declared check run from its own directory reaches the next round's observed runs", async () => {
  const f = seatRepo();
  mkdirSync(join(f.cwd, "sub"));
  writeFileSync(join(f.cwd, "sub", "verify"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: f.files, checks: [check, "cd sub && ./verify"] });
  f.put("seat.ts", "export const seat = 2;\nexport const origin = 'chang';\n");
  await Bun.sleep(5);
  // The command names no reviewed file and no test runner: only the declaration makes it a check run.
  const startedAt = Date.now();
  const run = { tool: "bash" as const, command: "./verify", exitCode: 0, isError: false, output: "verify ran inside sub", startedAt, endedAt: startedAt + 1, dirs: [realpathSync(join(f.cwd, "sub"))] };
  f.data.answer = () => clean;
  await f.retry(first.reviewId, { sessionRuns: [run] });
  expect(f.openaiPrompt()).toContain("command: ./verify");
  expect(f.openaiPrompt()).toContain("verify ran inside sub");
});

// ── 2026-12-06 2회차 교차 검토(xr-20261205170202-8c86c0)의 지적 2건 ──────────────────────────────────────

test("a withdrawal on a line-ending-converted file survives an edit to an unrelated converted file", async () => {
  const f = fixture();
  // With text=auto a CRLF working file hashes to its LF blob, so its raw bytes never equal the recorded blob.
  f.put(".gitattributes", "* text=auto\n");
  const crlf = (text: string) => text.replace(/\n/g, "\r\n");
  f.put("seat.ts", crlf("export const seat = 1;\nexport const origin = 'chang';\n"));
  f.put("notes.ts", crlf("export const memo = 1;\n"));
  f.data.answer = fromOpenai(majors(["seat.ts", 1, "Seat value is wrong"]));
  const first = await f.review({ files: ["seat.ts", "notes.ts"] });
  const id = first.findings[0]!.id;
  f.put("seat.ts", crlf("export const seat = 2;\nexport const origin = 'chang';\n"));
  f.data.answer = fromOpenai(judged({ [id]: "withdrawn" }));
  const second = await f.retry(first.reviewId);
  f.put("notes.ts", crlf("export const memo = 2;\n"));
  await Bun.sleep(5);
  await expect(f.retry(second.reviewId, { verifyFixes: true, resolutions: [{ id, status: "fixed", evidence: `seat is 2 now; ran ${check}` }], sessionRuns: [f.passingRun()] }))
    .rejects.toThrow("no verification round is needed");
  expect(workUnitReviews(f.deps.readAll(), [second.reviewId]).count).toBe(2);
});

test("a probe withdrawal of a finding that names no file does not stand once the call adds a file", async () => {
  const f = fixture();
  // A safety finding still blocks when it names no reviewed file (2026-12-07), so its probe binds to every reviewed file.
  f.data.answer = fromOpenai(JSON.stringify({ findings: [{ file: "", severity: "major", basis: "safety", proof: "reasoned", claim: "A failed save is reported as saved", trigger: "the write throws", why: "No file implements the error path", impact: "the user loses the edit" }] }));
  const first = await f.review();
  const id = first.findings[0]!.id;
  f.data.answer = fromOpenai(judged({ [id]: "withdrawn" }));
  const probe = await f.retry(first.reviewId, { probeResults: [{ findingId: id, command: check, exitCode: 0, output: "Criterion 2 holds." }] });
  // The withdrawal covered every reviewed file; b.ts was not among them.
  f.put("b.ts", "export const b = 1;\n");
  f.data.answer = () => clean;
  await f.retry(probe.reviewId, { files: ["b.ts"] });
  const prompt = f.calls.findLast(({ lane }) => lane === "openai")!.prompt;
  expect(prompt).toContain(`EARLIER FINDING VERDICTS: return exactly one verdict for each of ${id}, judged`);
  expect(prompt).not.toContain("ALREADY VERIFIED");
});
