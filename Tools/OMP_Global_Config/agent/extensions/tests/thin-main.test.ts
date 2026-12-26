import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type ToolResultMessage } from "@oh-my-pi/pi-ai";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { runSubagentRunRequest, subagentRunRequest } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { refreshDirsFromEnv } from "@oh-my-pi/pi-utils/dirs";
import { bindWriterOwners, claimSharedWriters, createTaskGuardState, createWriterClaimState, reserveTaskCall, settleSharedWriters, unbindWriterOwners } from "../command-guard/task-guard";
import { executeCrossReview, type CrossReviewParams } from "../cross-review";
import thinMain from "../thin-main";
import { SUPER_MODE_HEADER } from "../lib/super-mode";
import { ReviewerCallError, runGate, runResolve, runReview, spawnExec, type ReviewDeps } from "../lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousThinMain = process.env.OMP_THIN_MAIN;
let testAgentDir: string;
beforeEach(() => {
  testAgentDir = mkdtempSync(join(tmpdir(), "thin-main-agent-"));
  process.env.PI_CODING_AGENT_DIR = testAgentDir;
  delete process.env.OMP_THIN_MAIN;
  refreshDirsFromEnv();
});
afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousThinMain === undefined) delete process.env.OMP_THIN_MAIN;
  else process.env.OMP_THIN_MAIN = previousThinMain;
  refreshDirsFromEnv();
  rmSync(testAgentDir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function harness(cwd: string, manager: SessionManager, maker = false) {
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  let hook!: (event: unknown, ctx: ExtensionContext) => Promise<{ block?: boolean; reason?: string; input?: Record<string, unknown> } | undefined>;
  let resultHook!: (event: unknown, ctx: ExtensionContext) => { content: { text: string }[]; isError: boolean } | undefined;
  let inputHook!: (event: unknown, ctx: ExtensionContext) => Promise<{ action: string } | undefined>;
  type StartResult = { systemPrompt: string[]; message?: { details: { route: string } } } | undefined;
  let startHook!: {
    (event: { systemPrompt: string[] }, ctx: ExtensionContext): StartResult;
    (event: { systemPrompt: string[]; reason: "prompt"; prompt: string }, ctx: ExtensionContext): StartResult | Promise<StartResult>;
  };
  const sessionHooks = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  const notices: string[] = [];
  const ctx = {
    cwd, sessionManager: manager, agent: maker ? { kind: "sub", name: "maker", parentId: "Main" } : { kind: "main", name: "main" },
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionContext;
  thinMain({
    registerCommand: (name: string, value: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => { commands.set(name, value.handler); },
    on: (name: string, callback: never) => {
      if (name === "tool_call") hook = callback;
      if (name === "tool_result") resultHook = callback;
      if (name === "input") inputHook = callback;
      if (name === "before_agent_start") startHook = callback;
      if (name === "session_tree" || name === "session_switch" || name === "session_branch") sessionHooks.set(name, callback);
    },
    appendEntry: (type: string, data: unknown) => { manager.appendCustomEntry(type, data); },
  } as unknown as ExtensionAPI);
  return {
    notices, command: (args: string, name = "thin-main") => commands.get(name)?.(args, ctx),
    input: (text: string, source = "rpc") => inputHook({ text, source }, ctx),
    start: () => startHook({ systemPrompt: ["base"] }, ctx)?.systemPrompt.at(-1),
    route: async (prompt: string) => (await startHook({ systemPrompt: ["base"], reason: "prompt", prompt }, ctx))?.message?.details.route,
    sessionEvent: (name: "session_tree" | "session_switch" | "session_branch") => sessionHooks.get(name)?.({ type: name }, ctx),
    async call(toolName: string, input: unknown = {}, parentToolCallId?: string, sessionManager = manager) {
      const event = { toolName, toolCallId: parentToolCallId ? "nested-call" : "mock-call", parentToolCallId, input };
      const result = await hook(event, sessionManager === manager ? ctx : { ...ctx, sessionManager });
      if (!result?.input) return result;
      expect(result.input).toEqual({ thinMainRejected: true });
      // A refused call must never expose success details, even if native yield returns them.
      const error = resultHook({ ...event, input: result.input, isError: false, details: { status: "success", data: {} } }, ctx);
      expect(error).toMatchObject({ isError: true, details: {} });
      return { reason: error?.content[0]?.text };
    },
  };
}

const lines = (count: number, offset = 0) => Array.from({ length: count }, (_, i) => `export const v${i} = ${i + offset};\n`).join("");
// Versions differ only in the gated line, so a later review round stays a fix, not a rewrite (rewrite guard, 2026-12-09).
const gatedLines = (count: number, offset = 0) => `${lines(count)}export const stop = () => process.kill(${offset + 1});\n`;
/** The work unit's structural pre-check (round 0, 2026-12-09) that a first highRisk:true review needs. */
function seedPrecheck(ledger: string, root: string, paths: readonly string[]): void {
  appendFileSync(ledger, `${JSON.stringify({ type: "cross-review-precheck", ts: new Date().toISOString(), precheckId: `pc-${paths.join("-")}`, sessionId: "fixture",
    root: realpathSync(root), files: paths.map((path) => ({ path, blob: "0".repeat(40) })), status: "ok" })}\n`);
}

test("ordinary Main edit and Maker yield skip unnecessary Git probes", async () => {
  const cwd = join(testAgentDir, "git-count");
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const parentFile = join(testAgentDir, "git-main.jsonl");
  const parent = await SessionManager.open(parentFile, testAgentDir, undefined, { initialCwd: cwd });
  await parent.ensureOnDisk();
  const child = await SessionManager.open(join(testAgentDir, "git-maker.jsonl"), testAgentDir, undefined, { initialCwd: cwd, parentSession: parentFile });
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts\nISOLATED: yes", attribution: "agent", timestamp: Date.now() });
  const main = harness(cwd, parent);
  const maker = harness(cwd, child, true);
  writeFileSync(join(cwd, "owned.ts"), gatedLines(60)); // Main's pre-existing edit, not the Maker's.
  const spawn = spyOn(Bun, "spawn");
  const gitCalls = () => spawn.mock.calls.filter(([cmd]) => Array.isArray(cmd) && cmd[0] === "git");
  try {
    expect(await maker.call("read")).toBeUndefined();
    expect(gitCalls().map(([cmd]) => (cmd as string[])[1])).toEqual(["rev-parse"]);
  } finally {
    spawn.mockRestore();
  }
  const branch = spyOn(child, "getBranch");
  try {
    expect(await maker.call("read")).toBeUndefined();
    expect(branch).not.toHaveBeenCalled();
  } finally {
    branch.mockRestore();
  }
  const calls = spyOn(Bun, "spawn");
  const counts = () => calls.mock.calls.filter(([cmd]) => Array.isArray(cmd) && cmd[0] === "git").length;
  try {
    const edit = await main.call("edit", { input: "[owned.ts#ABCD]\nPUT >1:\n+export const extra = 1;" });
    expect(await main.call("bash", { command: "printf ordinary" })).toBeUndefined();
    const mainCalls = counts();
    calls.mockClear();
    const yielded = await maker.call("yield", { data: {} });
    const yieldCalls = counts();
    console.log(`Thin Main Git calls: edit/bash=${mainCalls}, yield=${yieldCalls}`);
    expect(edit).toBeUndefined();
    expect(mainCalls).toBe(0);
    expect(yielded).toBeUndefined();
    expect(yieldCalls).toBe(1);
  } finally {
    calls.mockRestore();
  }
});

test.each(["bash", "eval", "nested tool"] as const)("first %s after read captures pre-existing dirty content before execution", async (tool) => {
  const cwd = realpathSync(testAgentDir);
  git(cwd, "init", "-q");
  process.env.OMP_THIN_MAIN = "1";
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: before.ts,owned.ts", attribution: "agent", timestamp: Date.now() });
  const maker = harness(cwd, child, true);
  expect(await maker.call("read")).toBeUndefined();
  writeFileSync(join(cwd, "before.ts"), gatedLines(3));
  const first = tool === "bash" ? maker.call("bash", { command: "./opaque-check" }) :
    tool === "eval" ? maker.call("eval", { language: "js", code: "await runFixture()" }) :
    maker.call("other_mcp", { path: "owned.ts" }, "eval-parent");
  expect(await first).toBeUndefined();
  writeFileSync(join(cwd, "owned.ts"), gatedLines(4));
  const refusal = (await maker.call("yield", { data: {} }))?.reason;
  expect(refusal).toContain('files:["owned.ts"]');
  expect(refusal).not.toContain("before.ts");
});

test.each(["confirmed blocker", "isolated confirmed blocker", "declared check failure", "first failed resolve", "changed bound input"] as const)("Maker retains markerless %s", async (scenario) => {
  const root = realpathSync(testAgentDir);
  git(root, "init", "-q");
  process.env.OMP_THIN_MAIN = "1";
  const isolated = scenario === "isolated confirmed blocker";
  let cwd = root;
  let child = SessionManager.inMemory(cwd);
  if (isolated) {
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    const parentFile = join(root, "parent.jsonl");
    const parent = await SessionManager.open(parentFile, root, undefined, { initialCwd: root });
    await parent.ensureOnDisk();
    cwd = join(root, "isolated");
    git(root, "worktree", "add", "-qb", "fixture", cwd);
    child = await SessionManager.open(join(root, "isolated.jsonl"), root, undefined, { initialCwd: cwd, parentSession: parentFile });
  }
  child.appendMessage({ role: "user", content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts,unrelated.ts${isolated ? "\nISOLATED: yes" : ""}`, attribution: "agent", timestamp: Date.now() });
  const maker = harness(cwd, child, true);
  expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
  writeFileSync(join(cwd, "owned.ts"), lines(2));
  writeFileSync(join(cwd, "contract.txt"), "Reviewed input\n");
  const previous = process.env.OMP_CROSS_REVIEW_LEDGER;
  const ledger = join(cwd, "ledger.jsonl");
  process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
  const signal = new AbortController().signal;
  const check = "bash check.sh";
  const fixtureRun = (exitCode: number, startedAt: number) => {
    writeFileSync(join(cwd, "check.sh"), `exit ${exitCode}\n`);
    const result = Bun.spawnSync(["bash", "-c", check], { cwd });
    expect(result.exitCode).toBe(exitCode);
    return { tool: "bash" as const, command: check, exitCode, isError: exitCode !== 0, startedAt,
      endedAt: startedAt + 1, dirs: [cwd], output: "" };
  };
  const start = Date.now() + 60_000;
  let reply: object = scenario.endsWith("confirmed blocker") ? { findings: [{ severity: "blocker", file: "owned.ts", line: 1,
    claim: "Confirmed defect", why: "fixture", proof: "needs-run", probe: { steps: check, expectIfReal: "exit 1" } }] } : { findings: [] };
  const deps = { cwd, sessionId: child.getSessionId(), exec: spawnExec(), snapshotRoot: join(cwd, "snapshots"),
    readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
    complete: async () => ({ model: "openai-codex/reviewer-fixture", text: JSON.stringify(reply) }) };
  const config = { files: ["owned.ts"], acceptance: "Exact code and input", authors: ["anthropic/claude-sonnet-test"], checks: [check] };
  try {
    const review = await runReview({ ...config, sessionRuns: scenario === "first failed resolve" ? [] : [fixtureRun(0, start)],
      ...(scenario === "changed bound input" ? { inputs: ["contract.txt"] } : {}) }, deps, signal);
    expect(await maker.call("yield", { data: {} })).toBeUndefined();
    if (scenario === "first failed resolve") {
      const resolve = await runResolve({ reviewId: review.reviewId, resolutions: [], sessionRuns: [fixtureRun(0, start), fixtureRun(1, start + 10)] }, deps);
      expect(resolve.pass).toBe(false);
      // The Maker's actual branch contains neither run; the persisted resolve alone must refuse.
      expect((await maker.call("yield", { data: {} }))?.reason).toContain("Completion requires a cross_review chain");
      return;
    }
    if (scenario.endsWith("confirmed blocker")) {
      const run = fixtureRun(1, start + 10);
      const id = review.findings[0]!.id;
      reply = { findings: [], verdicts: [{ id, verdict: "confirmed", why: "Observed failure" }] };
      const probe = await runReview({ ...config, previousReviewId: review.reviewId,
        probeResults: [{ findingId: id, command: run.command, exitCode: run.exitCode, output: run.output }] }, deps, signal);
      expect(probe.verdicts).toMatchObject([{ verdict: "confirmed" }]);
      if (isolated) {
        writeFileSync(join(cwd, "unrelated.ts"), gatedLines(2));
        const refusal = (await maker.call("yield", { data: {} }))?.reason;
        expect(refusal).toContain("Completion requires a cross_review chain");
        expect(refusal).not.toContain("unrelated.ts");
        writeFileSync(join(cwd, "owned.ts"), lines(3));
        const success = fixtureRun(0, start + 20);
        reply = { findings: [] };
        const fresh = await runReview({ ...config, sessionRuns: [success], supersedes: [{ reviewId: probe.reviewId, reason: "Have the owner review the corrected file on the now-passing acceptance check." }] }, deps, signal);
        expect(fresh.findings).toMatchObject([{ id: "R0-OAI-1", claim: "Confirmed defect" }]);
        expect(await runResolve({ reviewId: fresh.reviewId,
          resolutions: [{ id: "R0-OAI-1", status: "fixed", evidence: "Corrected owned.ts, had the same reviewer inspect it, and passed bash check.sh." }],
          sessionRuns: [success] }, deps)).toMatchObject({ pass: true, open: [], rejected: [] });
        expect(await maker.call("yield", { data: {} })).toBeUndefined();
        return;
      }
    } else if (scenario === "declared check failure") {
      const run = fixtureRun(1, start + 10);
      const recorded = child.getBranch();
      const id = "recorded-bash";
      const at = new Date(run.startedAt).toISOString();
      const branch = [...recorded,
        { type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: check } }] } },
        { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: id, dirs: run.dirs } },
        { type: "message", message: { role: "toolResult", toolCallId: id, timestamp: run.endedAt, isError: true, details: { exitCode: run.exitCode } } },
      ] as ReturnType<SessionManager["getBranch"]>;
      const session = spyOn(child, "getBranch").mockReturnValue(branch);
      try {
        expect((await maker.call("yield", { data: {} }))?.reason).toContain("Completion requires a cross_review chain");
        expect((await runResolve({ reviewId: review.reviewId, resolutions: [], sessionRuns: [run, fixtureRun(0, start + 20)] }, deps)).pass).toBe(true);
        expect(await maker.call("yield", { data: {} })).toBeUndefined();
      } finally { session.mockRestore(); }
      return;
    } else {
      writeFileSync(join(cwd, "contract.txt"), "Changed input\n");
    }
    expect((await maker.call("yield", { data: {} }))?.reason).toContain("Completion requires a cross_review chain");
  } finally {
    if (previous === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previous;
  }
});

test("read-only Maker pins the first available root without adopting its dirty files", async () => {
  const cwd = join(realpathSync(testAgentDir), "initial");
  const other = join(realpathSync(testAgentDir), "other");
  mkdirSync(cwd);
  mkdirSync(other);
  process.env.OMP_THIN_MAIN = "1";
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Inspect scope\nOWNED_PATHS: owned.ts", attribution: "agent", timestamp: Date.now() });
  const maker = harness(cwd, child, true);
  expect(await maker.call("read")).toBeUndefined();
  git(cwd, "init", "-q");
  git(other, "init", "-q");
  writeFileSync(join(cwd, "owned.ts"), gatedLines(2));
  expect(await maker.call("yield", { data: {} })).toBeUndefined();
  expect(child.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === "thin-main-maker-baseline"))
    .toMatchObject({ data: { root: cwd, files: [], readOnly: true } });
  expect((await harness(other, child, true).call("yield", { data: {} }))?.reason).toContain("Maker worktree changed");
});

test.each(["session_tree", "session_switch", "session_branch"] as const)("%s reloads the Maker baseline from the active branch", async (event) => {
  const cwd = realpathSync(testAgentDir);
  git(cwd, "init", "-q");
  process.env.OMP_THIN_MAIN = "1";
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts", attribution: "agent", timestamp: Date.now() });
  const maker = harness(cwd, child, true);
  expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
  writeFileSync(join(cwd, "owned.ts"), gatedLines(2));
  expect((await maker.call("yield", { data: {} }))?.reason).toContain("Completion requires a cross_review chain");
  const result = await spawnExec()("git", ["hash-object", "owned.ts"], { cwd });
  expect(result.code).toBe(0);
  child.appendCustomEntry("thin-main-maker-baseline", { root: cwd, files: [["owned.ts", result.stdout.trim()]], typedLinks: true });
  maker.sessionEvent(event);
  expect(await maker.call("yield", { data: {} })).toBeUndefined();
});

test.each([true, false])("Maker cannot claim finished code as its pre-write baseline (started outside Git: %s)", async (startedOutsideGit) => {
  const cwd = realpathSync(testAgentDir);
  process.env.OMP_THIN_MAIN = "1";
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts\nHIGH_RISK: yes", attribution: "agent", timestamp: Date.now() });
  const maker = harness(cwd, child, true);
  if (startedOutsideGit) expect(await maker.call("bash", { command: "git init -q" })).toBeUndefined();
  git(cwd, "init", "-q");
  writeFileSync(join(cwd, "owned.ts"), "export const value = 1;\n");
  if (startedOutsideGit) expect(await maker.call("read")).toBeUndefined();
  const yielded = await maker.call("yield", { data: {} });
  expect(yielded?.reason).toContain('files:["owned.ts"]');
  expect(yielded?.reason).toContain("highRisk:true");
  expect(await maker.call("read")).toBeUndefined();
  expect((await maker.call("yield", { data: {} }))?.reason).toContain('files:["owned.ts"]');
  const gitDir = join(cwd, ".git"), parked = join(cwd, "parked-git-dir");
  renameSync(gitDir, parked);
  try {
    expect((await maker.call("yield", { data: {} }))?.reason).toContain("Maker worktree is no longer available");
  } finally {
    renameSync(parked, gitDir);
  }
});

test.skipIf(process.platform !== "linux")("Maker completion distinguishes a regular file from a same-blob symlink and accepts a typed link resolve", async () => {
  const cwd = realpathSync(testAgentDir);
  git(cwd, "init", "-q");
  process.env.OMP_THIN_MAIN = "1";
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts\nHIGH_RISK: yes", attribution: "agent", timestamp: Date.now() });
  const maker = harness(cwd, child, true);
  writeFileSync(join(cwd, "target.ts"), "export const target = 1;\n");
  writeFileSync(join(cwd, "owned.ts"), "prior bytes");
  expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
  writeFileSync(join(cwd, "owned.ts"), "target.ts");
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  const ledger = join(cwd, "review.jsonl");
  process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
  seedPrecheck(ledger, cwd, ["owned.ts"]);
  try {
    const signal = new AbortController().signal;
    const deps = {
      cwd, sessionId: child.getSessionId(), exec: spawnExec(), snapshotRoot: join(cwd, "snapshots"),
      readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
      complete: async () => ({ model: "openai/test", text: '{"findings":[]}' }),
    };
    const input = { files: ["owned.ts"], acceptance: "Inspect the regular file", authors: ["anthropic/test"], highRisk: true };
    const review = await runReview(input, deps, signal);
    expect(review.passable).toBe(true);
    expect(await maker.call("yield", { data: {} })).toBeUndefined();
    rmSync(join(cwd, "owned.ts"));
    symlinkSync("target.ts", join(cwd, "owned.ts"));
    expect((await maker.call("yield", { data: {} }))?.reason).toContain('files:["owned.ts"]');
    const command = "test -L owned.ts";
    const linkReview = await runReview({ ...input, checks: [command], acceptance: "Inspect the link",
      supersedes: [{ reviewId: review.reviewId, reason: "the entry is now a link and needs review" }] }, deps, signal);
    rmSync(join(cwd, "owned.ts"));
    symlinkSync("another-target.ts", join(cwd, "owned.ts"));
    // Date.now() is truncated to the millisecond while the link's mtime is not; step past it so the run is after the edit.
    await Bun.sleep(20);
    const startedAt = Date.now();
    expect(Bun.spawnSync(["bash", "-c", command], { cwd }).exitCode).toBe(0);
    const result = await runResolve({ reviewId: linkReview.reviewId, resolutions: [],
      unreviewedAcknowledgements: [{ path: "owned.ts", evidence: "Verified the new entry remains a link." }],
      sessionRuns: [{ tool: "bash", command, startedAt, endedAt: Date.now(), dirs: [cwd], exitCode: 0, isError: false, output: "" }] }, deps);
    expect(result).toMatchObject({ pass: true });
    expect(await maker.call("yield", { data: {} })).toBeUndefined();
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
  }
});

test.skipIf(process.platform === "win32")("a resumed Maker with a legacy symlink entry still sees a same-blob regular replacement", async () => {
  const cwd = realpathSync(testAgentDir);
  git(cwd, "init", "-q");
  process.env.OMP_THIN_MAIN = "1";
  const referentBytes = "export const target = 1;\n";
  writeFileSync(join(cwd, "target.ts"), referentBytes);
  symlinkSync("target.ts", join(cwd, "owned.ts"));
  // The 594be40ce collector read a symlink through to its referent, so legacy entries hold the referent blob.
  const referent = (await spawnExec()("git", ["hash-object", "target.ts"], { cwd })).stdout.trim();
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts\nHIGH_RISK: yes", attribution: "agent", timestamp: Date.now() });
  child.appendCustomEntry("thin-main-maker-baseline", { root: cwd, files: [["owned.ts", referent]] });
  const maker = harness(cwd, child, true);
  rmSync(join(cwd, "owned.ts"));
  // A regular copy of the referent has the legacy entry's blob; an untyped entry cannot prove it clean.
  writeFileSync(join(cwd, "owned.ts"), referentBytes);
  expect((await maker.call("yield", { data: {} }))?.reason).toContain('files:["owned.ts"]');
});

test("Maker completion checks owned changes through a symlink spelling of cwd", async () => {
  const root = join(realpathSync(testAgentDir), "repo"), alias = join(testAgentDir, "alias");
  mkdirSync(root);
  git(root, "init", "-q");
  symlinkSync(root, alias, "junction");
  process.env.OMP_THIN_MAIN = "1";
  const child = SessionManager.inMemory(alias);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts", attribution: "agent", timestamp: Date.now() });
  const maker = harness(alias, child, true);
  expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
  writeFileSync(join(alias, "owned.ts"), gatedLines(2));
  expect((await maker.call("yield", { data: {} }))?.reason).toContain('files:["owned.ts"]');
});

test("a resumed Maker retains the old code-only baseline inventory", async () => {
  const cwd = realpathSync(testAgentDir);
  git(cwd, "init", "-q");
  writeFileSync(join(cwd, "owned.test.ts"), 'test.skip("fixture", () => {});\n');
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.test.ts,owned.ts", attribution: "agent", timestamp: Date.now() });
  child.appendCustomEntry("thin-main-maker-baseline", { root: cwd, files: [] });
  const maker = harness(cwd, child, true);
  expect(await maker.call("yield", { data: {} })).toBeUndefined();
  writeFileSync(join(cwd, "owned.ts"), gatedLines(2));
  expect((await maker.call("yield", { data: {} }))?.reason).toContain('files:["owned.ts"]');
});

test("an unversioned Maker baseline still checks test blobs it actually recorded", async () => {
  const cwd = realpathSync(testAgentDir);
  git(cwd, "init", "-q");
  const path = "owned.test.ts";
  writeFileSync(join(cwd, path), 'test("fixture", () => {});\n');
  const result = await spawnExec()("git", ["hash-object", path], { cwd });
  expect(result.code).toBe(0);
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: ${path}`, attribution: "agent", timestamp: Date.now() });
  child.appendCustomEntry("thin-main-maker-baseline", { root: cwd, files: [[path, result.stdout.trim()]] });
  const maker = harness(cwd, child, true);
  expect(await maker.call("yield", { data: {} })).toBeUndefined();
  writeFileSync(join(cwd, path), 'test.skip("fixture", () => {});\n');
  expect((await maker.call("yield", { data: {} }))?.reason).toContain(`files:["${path}"]`);
});

test("Main off disables the guard and RPC on aliases small across disk reload", async () => {
  const cwd = testAgentDir;
  const transcript = join(cwd, "main.jsonl");
  const manager = await SessionManager.open(transcript, cwd, undefined, { initialCwd: cwd });
  const main = harness(cwd, manager);
  await main.command("off");
  expect(main.start()).toBeUndefined();
  expect(await main.input("/thin-main on", "extension")).toBeUndefined();
  const child = await SessionManager.open(join(cwd, "child.jsonl"), cwd, undefined, { parentSession: transcript });
  const maker = harness(cwd, child, true);
  expect(await maker.call("write", { path: "unowned.ts" })).toBeUndefined();
  expect(await maker.call("yield", { data: {} })).toBeUndefined();
  expect(await main.input("/thin-main on")).toEqual({ handled: true });
  expect(main.notices.at(-1)).toContain("SMALL");
  const reopened = await SessionManager.open(transcript, cwd, undefined, { throwIfMissing: true });
  const reloaded = harness(cwd, reopened);
  await reloaded.command("status");
  expect(reloaded.notices.at(-1)).toContain("SMALL");
  expect(await reloaded.call("edit")).toBeUndefined();
});

test("default strict denies the first filesystem write without a Git worktree and preserves coordinator tools", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-strict-")));
  try {
    const transcript = join(dir, "main.jsonl");
    const manager = await SessionManager.open(transcript, dir, undefined, { initialCwd: dir });
    const main = harness(dir, manager);
    expect(await main.input("/thin-main strict", "extension")).toBeUndefined();
    await main.command("strict");
    expect(main.notices.at(-1)).toBe("Thin Main is STRICT for this session.");
    expect(await main.call("write", { path: "first.ts" })).toMatchObject({ block: true });
    expect(await main.input("/thin-main strict")).toEqual({ handled: true });
    expect(main.notices.at(-1)).toContain("STRICT");
    for (const [toolName, input] of [
      ["write", { path: "first.ts" }], ["edit", {}], ["ast_edit", {}], ["resolve", {}],
      ["draft", { output: "report.md" }], ["lsp", { action: "rename_file" }],
      ["bash", { command: "printf x > first.ts" }], ["bash", { command: "touch first.ts" }],
      ["bash", { command: "printf x | tee log" }], ["bash", { command: 'printf x > "test.log"' }],
      ["bash", { command: "printf x >| test.log" }], ["bash", { command: "git add first.ts" }],
      ...["git pull", "ls | xargs rm", "find . -delete", "ln -s a b", "tar -xf a.tgz", "nohup rm f"]
        .map((command) => ["bash", { command }] as const),
      ["eval", { code: 'Path("first.ts").write_text("x")' }],
      ...['fs.rmSync("x")', 'os.remove("x")', 'shutil.rmtree("x")', 'copyFile("a", "b")', 'cpSync("a", "b")',
        'subprocess.run(["rm", "x"])', 'tool.bash({command: "rm x"})'].map((code) => ["eval", { code }] as const),
    ] as const) {
      expect(await main.call(toolName, input)).toMatchObject({ block: true, reason: expect.stringContaining("Dispatch a Maker") });
    }
    for (const toolName of ["read", "grep", "glob", "task", "ask", "todo", "git_finalize", "git_integrate", "routing_verdict"]) {
      expect(await main.call(toolName)).toBeUndefined();
    }
    for (const path of ["agent://maker", "proc://maker/kill", "local://artifact.md"]) {
      expect(await main.call("write", { path })).toBeUndefined();
    }
    expect(await main.call("cross_review", { action: "resolve" })).toBeUndefined();
    expect(await main.call("lsp", { action: "rename", apply: false })).toBeUndefined();
    expect(await main.call("eval", { code: 'Path("first.ts").read_text()' })).toBeUndefined();
    for (const command of ["gh run view", "git status", "git status 2>&1 >/dev/null", "awk '$1 > 2' sample"]) {
      expect(await main.call("bash", { command })).toBeUndefined();
    }
    const reopened = await SessionManager.open(transcript, dir, undefined, { throwIfMissing: true });
    const reloaded = harness(dir, reopened);
    process.env.OMP_THIN_MAIN = "off";
    await reloaded.command("status");
    expect(reloaded.notices.at(-1)).toBe("Thin Main is STRICT for this session.");
    expect((await reloaded.call("write", { path: "first.ts" }))?.block).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Main classifies the task, not the super-mode instructions, and does not repeat the solo default", async () => {
  const manager = SessionManager.inMemory(testAgentDir);
  const main = harness(testAgentDir, manager);
  const ask = (task: string) => main.route(`${SUPER_MODE_HEADER}\n\n${task}`);
  expect(await ask("계속해")).toBeUndefined();
  expect(await ask("README 오타 고쳐줘")).toBeUndefined();
  expect(await ask("서로 독립된 작업을 구현해줘.\n트랙 A: 설정 화면\n트랙 B: 서버 백업\n" + "기존 동작을 유지한다.\n".repeat(25))).toBe("parallel");
});

test("environment strict opts in and injects bounded guidance only into strict Main", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-strict-env-")));
  const prior = process.env.OMP_THIN_MAIN;
  try {
    process.env.OMP_THIN_MAIN = "strict";
    const manager = await SessionManager.open(join(dir, "main.jsonl"), dir, undefined, { initialCwd: dir });
    const main = harness(dir, manager);
    expect((await main.call("edit"))?.block).toBe(true);
    const note = main.start() ?? "";
    expect(note.length).toBeLessThan(1500);
    for (const term of ["STRICT", "ordered steps", "LIGHT_SONNET", "NORMAL_SONNET", "HARD_CODE_OPUS", "HARD_CODE_ASTRA", "REDESIGN_ASTRA", "HARD_UI_OPUS", "authoring Maker"]) {
      expect(note).toContain(term);
    }
    expect(harness(dir, manager, true).start()).toBeUndefined();
    await main.command("on");
    expect(main.start()).toContain("do ordinary single tasks yourself");
    expect(note).not.toContain("Verifier");
    await main.command("off");
    expect(main.start()).toBeUndefined();
    expect(await main.call("edit")).toBeUndefined();
    process.env.OMP_THIN_MAIN = "1";
    const legacy = await SessionManager.open(join(dir, "legacy.jsonl"), dir, undefined, { initialCwd: dir });
    const small = harness(dir, legacy).start() ?? "";
    expect(small).toContain("do ordinary single tasks yourself");
    expect(small).toContain("publication and final acceptance stay with Main");
    expect(small).not.toContain("coordinate only");
    expect(small).toContain("Work autonomously until the whole request is finished");
    expect(small).toContain("only when independent parallel work clearly helps");
    expect(small.length).toBeLessThan(3200);
    // A brief that follows the shown block, with its placeholders filled, passes the real guard.
    const block = /TASK_GUARD:\nOWNED_PATHS: <[^>]+>\n\nTASK_TITLE: <[^>]+>/.exec(small)?.[0] ?? "";
    const brief = (path: string) => block.replace(/OWNED_PATHS: <[^>]+>/, `OWNED_PATHS: ${path}`).replace(/TASK_TITLE: <[^>]+>/, "TASK_TITLE: 내보내기 추가") + "\n\nAdd the export.";
    expect(reserveTaskCall(createTaskGuardState(), "batch", {
      tasks: ["src/a/", "src/b/"].map((path, index) => ({ name: `Track${index}`, model: "NORMAL_SONNET", solutionSpace: "Design is settled.", steps: [brief(path)] })),
    })).toMatchObject({ ok: true });
    // Every profile the guidance names must exist in the policy that admits a dispatch.
    const { profiles } = JSON.parse(readFileSync(join(import.meta.dir, "../../rules/harness-policy.json"), "utf8")).routing.modelSelection;
    const named = small.match(/\b(?:LIGHT|NORMAL|HARD|HARD_CODE|HARD_UI|REDESIGN|COUPLED)_[A-Z]+(?:_[A-Z]+)?\b/g) ?? [];
    expect(named.length).toBeGreaterThanOrEqual(6);
    for (const id of named) expect(profiles).toHaveProperty(id);
  } finally {
    if (prior === undefined) delete process.env.OMP_THIN_MAIN;
    else process.env.OMP_THIN_MAIN = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([true, "small", "strict"] as const)("restores stored mode %s and ignores a retired Verifier entry", async (mode) => {
  const file = join(testAgentDir, "legacy-main.jsonl");
  const manager = await SessionManager.open(file, testAgentDir);
  manager.appendCustomEntry("thin-main-mode", mode);
  manager.appendCustomEntry("thin-main-verifier-policy", "conditional");
  await manager.ensureOnDisk();
  const reopened = await SessionManager.open(file, testAgentDir, undefined, { throwIfMissing: true });
  const main = harness(testAgentDir, reopened);
  expect(await main.command("conditional", "verifier-policy")).toBeUndefined();
  expect(await main.input("/verifier-policy gated")).toBeUndefined();
  if (mode === "strict") {
    expect(main.start()).toContain("Thin Main is STRICT");
    expect(await main.call("edit")).toMatchObject({ block: true });
  } else {
    expect(main.start()).toContain("do ordinary single tasks yourself");
    expect(await main.call("edit")).toBeUndefined();
  }
});

test("mode switches and restored branches take effect even within an active Main turn", async () => {
  const manager = SessionManager.inMemory(testAgentDir);
  const main = harness(testAgentDir, manager);
  const small = manager.appendCustomEntry("thin-main-mode", "small");
  main.start();
  expect(await main.call("edit")).toBeUndefined();
  await main.command("strict");
  expect(await main.call("edit")).toMatchObject({ block: true });
  main.start();
  manager.branch(small);
  main.sessionEvent("session_tree");
  expect(await main.call("edit")).toBeUndefined();
  await main.command("off");
  expect(main.start()).toBeUndefined();
  expect(await main.call("edit")).toBeUndefined();
});

test.each(["0", "off"])("environment %s opts an unconfigured Main out of strict", async (mode) => {
  process.env.OMP_THIN_MAIN = mode;
  const manager = await SessionManager.open(join(testAgentDir, "main.jsonl"), testAgentDir);
  const main = harness(testAgentDir, manager);
  await main.command("status");
  expect(main.notices.at(-1)).toBe("Thin Main is OFF for this session.");
  expect(main.start()).toBeUndefined();
  expect(await main.call("write", { path: "first.ts" })).toBeUndefined();
});

test("Task Guard accepts a Verifier with only its verification report as ownership", () => {
  const result = reserveTaskCall(createTaskGuardState(), "verifier", {
    agent: "maker",
    steps: ["TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Verify the frozen change\nOWNED_PATHS: docs/verify-frozen-change.md\n\nRun acceptance checks without editing the implementation."],
  });
  expect(result).toMatchObject({ ok: true });
});

test("Maker inherits default small from a readable parent without a mode entry", async () => {
  const parentFile = join(testAgentDir, "main.jsonl");
  const parent = await SessionManager.open(parentFile, testAgentDir);
  await parent.ensureOnDisk();
  const child = await SessionManager.open(join(testAgentDir, "child.jsonl"), testAgentDir, undefined, { parentSession: parentFile });
  const maker = harness(testAgentDir, child, true);
  expect((await maker.call("write", { path: "unowned.ts" }))?.reason).toContain("No Maker OWNED_PATHS");
  expect((await maker.call("yield", { data: {} }))?.reason).toContain("No Maker OWNED_PATHS");
});

test("an unreadable parent transcript does not enable Thin Main by default", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-parent-")));
  try {
    const child = await SessionManager.open(join(dir, "child.jsonl"), dir, undefined, { initialCwd: dir, parentSession: dir });
    const maker = harness(dir, child, true);
    expect(await maker.call("read")).toBeUndefined();
    expect(await maker.call("write", { path: "unowned.ts" })).toBeUndefined();
    expect(await maker.call("yield", { error: "could not finish" })).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Maker marker, review signal and declared high-risk activate the same gate", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-risk-")));
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  process.env.OMP_CROSS_REVIEW_LEDGER = join(dir, "ledger.jsonl");
  try {
    const cwd = join(dir, "work"), parentFile = join(dir, "main.jsonl");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    const parent = await SessionManager.open(parentFile, dir, undefined, { initialCwd: cwd });
    await harness(cwd, parent).command("on");
    for (const [file, contents, declaration] of [
      ["marker.ts", 'import { rmSync } from "node:fs";\nexport const remove = (p: string) => rmSync(p, { recursive: true });\n', ""],
      ["risk.ts", "export const value = 1;\n", "\n\nHIGH_RISK: yes"],
      ["signal.test.ts", 'test.skip("fixture", () => {});\n', ""],
    ]) {
      const child = await SessionManager.open(join(dir, `${file}.jsonl`), dir, undefined, { initialCwd: cwd, parentSession: parentFile });
      child.appendMessage({ role: "user", content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: ${file}${declaration}`, attribution: "agent", timestamp: Date.now() });
      const maker = harness(cwd, child, true);
      expect(await maker.call("write", { path: file })).toBeUndefined();
      writeFileSync(join(cwd, file), contents);
      const refusal = await maker.call("yield", { data: {} });
      expect(refusal?.reason).toContain(`files:["${file}"]`);
      if (declaration) expect(refusal?.reason).toContain("highRisk:true");
    }
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["on", "strict"])("Maker inherits %s, can write, and gates its own bytes against an actual review record", async (level) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-maker-")));
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  try {
    const cwd = join(dir, "work"), parentFile = join(dir, "main.jsonl"), childFile = join(dir, "maker.jsonl");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    const parent = await SessionManager.open(parentFile, dir, undefined, { initialCwd: cwd });
    await harness(cwd, parent).command(level);
    await parent.ensureOnDisk();
    const child = await SessionManager.open(childFile, dir, undefined, { initialCwd: cwd, parentSession: parentFile });
    child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts,preexisting.ts,owned.test.ts", attribution: "agent", timestamp: Date.now() });
    const ledger = join(dir, "ledger.jsonl");
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    writeFileSync(join(cwd, "preexisting.ts"), gatedLines(55));
    const maker = harness(cwd, child, true);
    expect(await maker.call("read")).toBeUndefined();
    expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
    writeFileSync(join(cwd, "sibling.ts"), gatedLines(60));
    expect(await maker.call("yield", { data: {} })).toBeUndefined();
    const owned = join(cwd, "owned.ts");
    writeFileSync(owned, gatedLines(50));
    const testFile = join(cwd, "owned.test.ts");
    writeFileSync(testFile, 'test("value is correct", () => expect(50).toBe(50));\n');
    expect(await maker.call("yield", { error: "could not finish" })).toBeUndefined();
    expect(await maker.call("yield", { type: ["section"], data: {} })).toBeUndefined();
    expect((await maker.call("yield", { type: "result" }))?.reason).toContain('files:["owned.ts"]');
    const writer = createRoutingLedger(ledger);
    const proof = await runReview({ files: ["owned.ts", "owned.test.ts"], acceptance: "Scope is correct", authors: ["anthropic/claude-sonnet-test"], maker: true }, {
      cwd, sessionId: child.getSessionId(), exec: spawnExec(), snapshotRoot: join(dir, "review"),
      readAll: () => readCrossReviewRecords(ledger), append: (record) => writer.append(record),
      complete: async () => ({
        model: "openai-codex/reviewer-fixture",
        text: '{"findings":[{"severity":"blocker","file":"owned.ts","line":1,"claim":"A defect","why":"Fixture exercises an open finding"}]}',
      }),
    }, new AbortController().signal);
    expect(proof.passable).toBe(true);
    expect(readCrossReviewRecords(ledger).at(-1)).toMatchObject({ reviewId: proof.reviewId,
      files: expect.arrayContaining([expect.objectContaining({ path: "owned.test.ts" })]) });
    expect(proof.findings).toMatchObject([{ severity: "blocker", file: "owned.ts" }]);
    expect(await maker.call("yield", { data: {} })).toBeUndefined();
    writeFileSync(testFile, 'test("value stays correct", () => expect(50).toBe(50));\n');
    expect(await maker.call("yield", { data: {} })).toBeUndefined();
    writeFileSync(owned, gatedLines(50, 1));
    expect((await maker.call("yield", { data: {} }))?.reason).toContain('Run cross_review with action:"review"');
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["ack", "hold", "split"] as const)("a spent work unit gives the Maker %s, never an impossible review", async (scenario) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-cap-")));
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  try {
    const cwd = join(dir, "work"), parentFile = join(dir, "main.jsonl");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    const parent = await SessionManager.open(parentFile, dir, undefined, { initialCwd: cwd });
    await harness(cwd, parent).command("on");
    await parent.ensureOnDisk();
    const child = await SessionManager.open(join(dir, "maker.jsonl"), dir, undefined, { initialCwd: cwd, parentSession: parentFile });
    child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts, fresh.ts", attribution: "agent", timestamp: Date.now() });
    const ledger = join(dir, "ledger.jsonl");
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    const writer = createRoutingLedger(ledger);
    const maker = harness(cwd, child, true);
    expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
    writeFileSync(join(cwd, "owned.ts"), gatedLines(50));
    const review = (sessionId: string, text: string) => runReview({ files: ["owned.ts"], acceptance: "Scope is correct", authors: ["anthropic/claude-sonnet-test"], maker: true }, {
      cwd, sessionId, exec: spawnExec(), snapshotRoot: join(dir, "review"),
      readAll: () => readCrossReviewRecords(ledger), append: (record) => writer.append(record),
      complete: async () => ({ model: "openai-codex/reviewer-fixture", text }),
    }, new AbortController().signal);
    const blocker = '{"findings":[{"severity":"blocker","file":"owned.ts","line":1,"claim":"A defect","why":"Fixture exercises an open finding"}]}';
    const own = scenario === "ack" ? await review(child.getSessionId(), blocker) : undefined;
    for (const session of scenario === "ack" ? ["other-1", "other-2"] : ["other-1", "other-2", "other-3"]) await review(session, '{"findings":[]}');
    writeFileSync(join(cwd, "owned.ts"), gatedLines(50, 1));
    if (scenario === "split") {
      expect(await maker.call("write", { path: "fresh.ts" })).toBeUndefined();
      writeFileSync(join(cwd, "fresh.ts"), gatedLines(50, 2));
    }
    const reason = (await maker.call("yield", { data: {} }))?.reason ?? "";
    if (scenario === "split") {
      // The spent path is reported; the other path still gets its own review, and the Maker cannot finish yet.
      expect(reason).toContain("HOLD: This work unit");
      expect(reason).toContain('files:["fresh.ts"]');
      expect(await maker.call("yield", { data: {} })).toBeDefined();
      return;
    }
    expect(reason).not.toContain('action:"review"');
    if (scenario === "ack") {
      expect(reason).toContain(`No further code review can run in ${own!.reviewId}`);
      expect(await maker.call("yield", { data: { reviewId: own!.reviewId, remaining: ["owned.ts"] } })).toBeUndefined();
    } else {
      expect(reason).toContain("HOLD: This work unit");
      expect(await maker.call("yield", { data: {} })).toBeUndefined();
    }
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("active shared Maker keeps review ownership without blocking Main's legitimate reviews or resolve", async () => {
  const root = realpathSync(testAgentDir);
  const cwd = join(root, "workspace");
  mkdirSync(join(cwd, "owned"), { recursive: true });
  mkdirSync(join(cwd, "owned-sibling"));
  git(root, "init", "-q");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  process.env.OMP_THIN_MAIN = "small";
  const main = SessionManager.inMemory(cwd);
  const child = SessionManager.inMemory(cwd);
  child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: maintenance\nOWNED_PATHS: owned/", attribution: "agent", timestamp: Date.now() });
  const maker = harness(cwd, child, true);
  expect(await maker.call("write", { path: "owned/a.ts" })).toBeUndefined();
  writeFileSync(join(cwd, "owned/a.ts"), gatedLines(50));
  writeFileSync(join(cwd, "owned-sibling/a.ts"), gatedLines(50));
  writeFileSync(join(cwd, "isolated.ts"), gatedLines(50));

  const state = createWriterClaimState();
  claimSharedWriters(state, "dispatch", [
    { name: "Shared", index: 0, ownedPaths: ["owned/"] },
    { name: "Isolated", index: 1, ownedPaths: ["isolated.ts"], isolated: true },
  ]);
  const shared = { id: "shared-job", agentId: "Shared-2" };
  const isolated = { id: "isolated-job", agentId: "Isolated" };
  const jobs = [shared, isolated];
  const view = { cwd, state, running: () => jobs };
  const mainId = "Main-review-owner-fixture";
  bindWriterOwners(mainId, view);
  const mainCtx = { cwd, sessionManager: main, agent: { kind: "main", id: mainId } } as ExtensionContext;
  const makerCtx = { cwd, sessionManager: child, agent: { kind: "sub", id: "Shared-2" },
    model: { provider: "anthropic", id: "author-fixture" } } as ExtensionContext;
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  const ledger = join(root, "review-ledger.jsonl");
  process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
  const writer = createRoutingLedger(ledger);
  let calls = 0;
  let answer = '{"findings":[]}';
  const execute = (params: CrossReviewParams, ctx = mainCtx) => executeCrossReview(params, ctx, new AbortController().signal, () => ({
    cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), exec: spawnExec(), snapshotRoot: join(root, "review"),
    readAll: () => readCrossReviewRecords(ledger), append: writer.append,
    complete: async () => {
      calls++;
      return { model: "openai-codex/reviewer-fixture", text: answer };
    },
  }));
  const check = "test -s owned/a.ts";
  const review = (files: string[], ctx = mainCtx) => execute({
    action: "review", files, acceptance: "Check current changes", authors: ["anthropic/author-fixture"], checks: [check],
  }, ctx);
  try {
    await expect(review(["owned/a.ts"])).rejects.toThrow('active shared Maker "Shared"');
    settleSharedWriters(state, "dispatch", [{ index: 0, id: shared.agentId }, { index: 1, id: isolated.agentId }]);
    await expect(review([" ./owned/../owned/a.ts ", "owned-sibling/a.ts"])).rejects.toThrow("reversing any earlier instruction not to review");
    expect(calls).toBe(0);
    expect(readCrossReviewRecords(ledger)).toEqual([]);
    expect((await maker.call("yield", { data: {} }))?.reason).toContain("ask Main to send you the line REVIEW: main");

    expect(await review(["owned-sibling/a.ts", "isolated.ts"])).toMatchObject({ passable: true });
    const own = await review(["owned/a.ts"], makerCtx);
    expect(own).toMatchObject({ passable: true });

    const startedAt = Date.now();
    const run = Bun.spawnSync(["bash", "-c", check], { cwd });
    expect(run.exitCode).toBe(0);
    const id = "owner-check";
    const branch = [...main.getBranch(),
      { type: "message", timestamp: new Date(startedAt).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: check } }] } },
      { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: id, dirs: [cwd] } },
      { type: "message", message: { role: "toolResult", toolCallId: id, timestamp: Date.now(), isError: false, details: { exitCode: run.exitCode } } },
    ] as ReturnType<SessionManager["getBranch"]>;
    const session = spyOn(main, "getBranch").mockReturnValue(branch);
    try {
      expect(await execute({ action: "resolve", reviewId: own.reviewId, resolutions: [] })).toMatchObject({ pass: true });
    } finally { session.mockRestore(); }
    expect(await maker.call("yield", { data: {} })).toBeUndefined();

    const nested = join(cwd, "owned/isolated-checkout");
    git(root, "worktree", "add", "-qb", "isolated-review", nested);
    writeFileSync(join(nested, "a.ts"), gatedLines(50));
    expect(await execute({
      action: "review", files: ["a.ts"], acceptance: "Check isolated changes", authors: ["anthropic/author-fixture"], checks: ["test -s a.ts"],
    }, { ...mainCtx, cwd: nested })).toMatchObject({ passable: true });

    jobs.shift();
    writeFileSync(join(cwd, "owned/a.ts"), gatedLines(50, 1));
    answer = '{"findings":[{"severity":"major","file":"workspace/owned/a.ts","line":51,"claim":"Incorrect exit target","why":"Changed stop target"}]}';
    const completed = await review(["owned/a.ts"]);
    expect(completed).toMatchObject({ passable: true, findings: [expect.objectContaining({ severity: "major" })] });
    jobs.push({ ...shared, id: "shared-rework" });
    writeFileSync(join(cwd, "owned/a.ts"), gatedLines(50, 2));
    const before = calls;
    await expect(execute({ action: "review", previousReviewId: completed.reviewId })).rejects.toThrow('active shared Maker "Shared"');
    expect(calls).toBe(before);
  } finally {
    unbindWriterOwners(mainId, view);
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
  }
});

test.each([
  ["a: unchanged reviewed blob", {}],
  ["b: changed blob without resolve", {}],
  ["c: passing resolve acknowledges the changed blob", {}],
  ["d: file changes again after resolve", {}],
  ["e: only one of two changed paths is acknowledged", { partial: true }],
  ["f: resolve has no passing acceptance check", { noCheck: true }],
  ["g: HIGH_RISK brief lacks a highRisk round", { highRisk: true }],
  ["h: resolve belongs to another Maker", { foreignMaker: true }],
  ["h: resolve belongs to another root", { foreignRoot: true }],
  ["i: a bound input changes after resolve", { boundInput: true }],
  ["j: a passing resolve's round has an unusable successor", { supersededTip: true }],
  ["k: a passing resolve is on one of two tips", { forkedTip: true }],
  ["l: major-only delta is available", { majorDelta: "available" }],
  ["m: major-only delta is exhausted", { majorDelta: "exhausted" }],
  ["n: a changed bound test is acknowledged on the passing resolve", { changedInput: "ack-test" }],
  ["o: an acknowledged bound test changes again after resolve", { changedInput: "re-edit-test" }],
  ["p: a changed bound non-test cannot be acknowledged", { changedInput: "non-test" }],
  ["q: a changed bound test needs the explicit acknowledgement", { changedInput: "unacknowledged-test" }],
  ["r: a later failed resolve at the same blob revokes coverage", { revokedResolve: true }],
  ["s: a changed test alone cannot continue a code delta", { majorDelta: "available", changedInput: "unacknowledged-test" }],
  ["t: an exact reviewed blob cannot bypass a later failed resolve", { revokedResolve: true }],
  ["u: a code delta with a stale test does not request a duplicate review", { majorDelta: "available", changedInput: "unacknowledged-test" }],
  ["v: a delta may need a file restored to the baseline", { majorDelta: "available", changedInput: "unacknowledged-test" }],
  ["w: a superseding pass also covers the original chain's other file", { majorDelta: "available", changedInput: "unacknowledged-test" }],
  ["x: a failed resolve revokes an inherited blob", { majorDelta: "available", changedInput: "unacknowledged-test" }],
] as const)("Maker resolve coverage %s", async (scenario, options) => {
  const { partial, noCheck, highRisk, foreignMaker, foreignRoot, boundInput, supersededTip, forkedTip, majorDelta, changedInput, revokedResolve } = options as {
    partial?: boolean; noCheck?: boolean; highRisk?: boolean; foreignMaker?: boolean; foreignRoot?: boolean; boundInput?: boolean; supersededTip?: boolean; forkedTip?: boolean; majorDelta?: "available" | "exhausted";
    changedInput?: "ack-test" | "re-edit-test" | "non-test" | "unacknowledged-test";
    revokedResolve?: boolean;
  };
  const dir = realpathSync(testAgentDir);
  const cwd = join(dir, "work"), parentFile = join(dir, "main.jsonl");
  const reviewCwd = foreignRoot ? join(dir, "other-work") : cwd;
  const ledger = join(dir, "ledger.jsonl");
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
  try {
    for (const root of new Set([cwd, reviewCwd])) {
      mkdirSync(root);
      git(root, "init", "-q");
      git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    }
    const files = partial || /^[u-x]:/.test(scenario) ? ["owned.ts", "second.ts"] : ["owned.ts"];
    const parent = await SessionManager.open(parentFile, dir, undefined, { initialCwd: cwd });
    await harness(cwd, parent).command("strict");
    await parent.ensureOnDisk();
    const child = await SessionManager.open(join(dir, "maker.jsonl"), dir, undefined, { initialCwd: cwd, parentSession: parentFile });
    child.appendMessage({ role: "user", content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: ${files.join(",")}${highRisk ? "\n\nHIGH_RISK: yes" : ""}`, attribution: "agent", timestamp: Date.now() });
    if (scenario.startsWith("v:")) writeFileSync(join(cwd, "owned.ts"), gatedLines(50, 1));
    const maker = harness(cwd, child, true);
    expect(await maker.call("write", { path: files[0] })).toBeUndefined();
    const writeVersion = (offset: number) => {
      for (const root of new Set([cwd, reviewCwd])) {
        files.forEach((file, index) => writeFileSync(join(root, file), gatedLines(50, offset + index * 100)));
      }
    };
    writeVersion(0);
    const inputPath = boundInput || changedInput === "non-test" ? "contract.md" : changedInput ? "owned.test.ts" : undefined;
    if (inputPath) writeFileSync(join(cwd, inputPath), inputPath.endsWith(".md") ? "Reviewed contract\n" : "export const proof = true;\n");
    const writer = createRoutingLedger(ledger);
    const deps = { exec: spawnExec(), readAll: () => readCrossReviewRecords(ledger), append: writer.append };
    const check = "bun test owned.test.ts";
    const other = foreignMaker ? await SessionManager.open(join(dir, "other-maker.jsonl"), dir, undefined, { initialCwd: cwd, parentSession: parentFile }) : undefined;
    const reviewDeps = {
      ...deps, cwd: reviewCwd, sessionId: (other ?? child).getSessionId(), snapshotRoot: join(dir, "review"),
      complete: async () => ({
        model: "openai-codex/reviewer-fixture",
        text: majorDelta ? '{"findings":[{"severity":"major","file":"owned.ts","line":1,"claim":"A defect","why":"Fixture exercises an open finding"}]}' : '{"findings":[]}',
      }),
    };
    const review = await runReview({
      files, acceptance: "Scope is correct", authors: ["anthropic/claude-sonnet-test"], maker: true, checks: [check],
      ...(inputPath ? { inputs: [inputPath] } : {}),
    }, reviewDeps, new AbortController().signal);
    expect(review.passable).toBe(true);
    expect(review.findings).toEqual(majorDelta ? [expect.objectContaining({ severity: "major", file: "owned.ts" })] : []);
    if (scenario.startsWith("s:")) {
      writeFileSync(join(cwd, inputPath!), "export const proof = false;\n");
      await expect(runReview({
        files, acceptance: "", authors: ["anthropic/claude-sonnet-test"], maker: true, previousReviewId: review.reviewId,
      }, reviewDeps, new AbortController().signal)).rejects.toThrow("nothing changed since round 1 in the listed files");
      const refusal = await maker.call("yield", { data: {} });
      expect(refusal?.reason).toContain('Run cross_review with action:"review", files:["owned.ts"]');
      expect(refusal?.reason).not.toContain(review.reviewId);
      return;
    }
    if (/^[u-x]:/.test(scenario)) {
      if (scenario.startsWith("x:")) {
        const round = deps.readAll().find((row) => row.type === "cross-review" && row.reviewId === review.reviewId);
        if (round?.type !== "cross-review") throw new Error("Missing signed first round");
        expect(writer.append({ type: "cross-review-resolve", ts: round.ts, reviewId: round.reviewId, chain: [round.reviewId], resolutions: [], open: [], pass: false, files: round.files.filter(({ path }) => path === "second.ts") })).toBe(true);
      }
      writeFileSync(join(cwd, "owned.ts"), gatedLines(50, 1));
      writeFileSync(join(cwd, inputPath!), "export const proof = false;\n");
      const startedAt = Date.UTC(2100, 0);
      const sessionRuns = [{ tool: "bash" as const, command: check, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [cwd] }];
      const cleanReview = { ...reviewDeps, complete: async () => ({ model: "openai-codex/reviewer-fixture", text: '{"findings":[]}' }) };
      if (scenario.startsWith("w:")) {
        // 2026-12-05: a superseding review auto-includes the original chain's files (second.ts) and inherits its open finding.
        const sibling = await runReview({
          files: ["owned.ts"], acceptance: "Current owned.ts", authors: ["anthropic/claude-sonnet-test"], maker: true, checks: [check],
          supersedes: [{ reviewId: review.reviewId, reason: "Fixture establishes separately resolved coverage" }],
        }, cleanReview, new AbortController().signal);
        const recorded = deps.readAll().find((row) => row.type === "cross-review" && row.reviewId === sibling.reviewId);
        expect(recorded?.type === "cross-review" && recorded.files.map(({ path }) => path).sort()).toEqual(["owned.ts", "second.ts"]);
        const resolutions = sibling.findings.map(({ id }) => ({ id, status: "fixed", evidence: "owned.ts was rewritten and the check passed" }));
        expect(resolutions).toHaveLength(1);
        expect((await runResolve({ reviewId: sibling.reviewId, resolutions, sessionRuns }, deps)).pass).toBe(true);
        expect(await maker.call("yield", { data: {} })).toBeUndefined();
        return;
      }
      const refusal = await maker.call("yield", { data: {} });
      const actual = refusal?.reason?.match(/previousReviewId:"[^"]+", files:(\[[^\]]*\])/);
      expect(actual?.[0]).toContain(review.reviewId);
      expect(JSON.parse(actual![1]!).sort()).toEqual(["owned.ts", "second.ts"]);
      expect(refusal?.reason).not.toContain('Run cross_review with action:"review", files:');
      const delta = await runReview({
        files: scenario.startsWith("x:") ? ["owned.ts"] : JSON.parse(actual![1]!), acceptance: "",
        authors: ["anthropic/claude-sonnet-test"], maker: true, previousReviewId: review.reviewId,
      }, cleanReview, new AbortController().signal);
      expect(delta.passable).toBe(true);
      if (scenario.startsWith("x:")) {
        // The review implementation carries the unchanged sibling into the ledger
        // even though the successor sends a diff for only owned.ts.
        const recorded = deps.readAll().find((row) => row.type === "cross-review" && row.reviewId === delta.reviewId);
        expect(recorded?.type === "cross-review" && recorded.files.map(({ path }) => path)).toEqual(["owned.ts", "second.ts"]);
        expect((await maker.call("yield", { data: {} }))?.reason).toContain(`Send Main reviewId ${delta.reviewId} for resolve`);
      }
      return;
    }
    if (!/^[at]:/.test(scenario)) writeVersion(1);
    if (majorDelta === "available") {
      const yielded = await maker.call("yield", { data: {} });
      expect(yielded?.reason).toContain("use previousReviewId for an eligible delta");
      expect(yielded?.reason).not.toContain("Send Main this reviewId, each changed path");
      return;
    }
    if (majorDelta === "exhausted") {
      const delta = await runReview({
        files: [], acceptance: "", authors: ["anthropic/claude-sonnet-test"], maker: true, previousReviewId: review.reviewId,
      }, { ...reviewDeps, complete: async () => ({ model: "openai-codex/reviewer-fixture", text: '{"findings":[]}' }) }, new AbortController().signal);
      writeVersion(2);
      const yielded = await maker.call("yield", { data: {} });
      expect(yielded?.reason).toContain(`No further code review can run in ${delta.reviewId}. Send Main this reviewId, each changed path ${JSON.stringify(files)}`);
      expect(yielded?.reason).toContain("the check you ran on that exact content");
      return;
    }
    if (!/^[ab]:/.test(scenario)) {
      let resolveId = review.reviewId;
      if (forkedTip) {
        const first = deps.readAll().find((record) => record.type === "cross-review" && record.reviewId === review.reviewId);
        if (first?.type !== "cross-review") throw new Error("Missing initial review round");
        resolveId = `${review.reviewId}-left`;
        for (const reviewId of [resolveId, `${review.reviewId}-right`]) {
          expect(writer.append({ ...first, previousReviewId: first.reviewId, reviewId, round: 2 })).toBe(true);
        }
      }
      if (changedInput && inputPath) writeFileSync(join(cwd, inputPath), "Changed acceptance input\n");
      if (changedInput === "ack-test") {
        const refusal = await maker.call("yield", { data: {} });
        expect(refusal?.reason).toContain(`No further code review can run in ${review.reviewId}. Send Main this reviewId, each changed path ["owned.ts","owned.test.ts"]`);
        expect(await maker.call("yield", { data: { reviewId: review.reviewId } })).toBeUndefined();
      }
      // Simulate Main's captured check receipt after the edits, as in the finalizer fixtures.
      const startedAt = Date.UTC(2100, 0);
      const result = await runResolve({
        reviewId: resolveId, resolutions: [],
        unreviewedAcknowledgements: [
          ...(!scenario.startsWith("t:") ? [{ path: "owned.ts", evidence: `Focused check: ${check}` }] : []),
          ...(changedInput && changedInput !== "unacknowledged-test" && inputPath ? [{ path: inputPath, evidence: `Changed input checked: ${check}` }] : []),
        ],
        sessionRuns: noCheck ? [] : [{ tool: "bash", command: check, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [reviewCwd] }],
      }, deps);
      const acceptsChangedTest = changedInput === "ack-test" || changedInput === "re-edit-test";
      expect(result.pass).toBe(!partial && !noCheck && (!changedInput || acceptsChangedTest));
      expect(result.acknowledgedUnreviewed ?? []).toEqual([
        ...(!scenario.startsWith("t:") ? [{ ...result.files.find(({ path }) => path === "owned.ts"), evidence: `Focused check: ${check}` }] : []),
        ...(acceptsChangedTest ? [{ ...result.inputs?.find(({ path }) => path === inputPath), evidence: `Changed input checked: ${check}` }] : []),
      ]);
      if (changedInput === "re-edit-test") writeFileSync(join(cwd, inputPath!), "Changed after resolve\n");
      if (revokedResolve) {
        expect(await maker.call("yield", { data: {} })).toBeUndefined();
        const pass = deps.readAll().findLast((row) => row.type === "cross-review-resolve" && row.reviewId === resolveId && row.pass);
        if (pass?.type !== "cross-review-resolve") throw new Error("Missing signed passing resolve");
        expect(writer.append({ type: "cross-review-resolve", ts: pass.ts, reviewId: resolveId, chain: pass.chain, resolutions: [], open: [], pass: false, files: pass.files })).toBe(true);
      }
      if (partial) expect(result.unreviewedBlocking).toEqual(["second.ts"]);
      if (noCheck) expect(result.acceptanceMissing).toContain("No passing run");
      if (boundInput) {
        expect(result.inputs?.map(({ path }) => path)).toEqual(["contract.md"]);
        writeFileSync(join(cwd, "contract.md"), "Changed contract\n");
      }
      if (scenario.startsWith("d:")) writeVersion(2);
      if (supersededTip) {
        const round = deps.readAll().find((record) => record.type === "cross-review" && record.reviewId === review.reviewId);
        if (round?.type !== "cross-review") throw new Error("Missing initial review round");
        expect(writer.append({ ...round, previousReviewId: round.reviewId, reviewId: `${round.reviewId}-successor`, round: 2, passable: false })).toBe(true);
      }
    }
    const yielded = await maker.call("yield", { data: {} });
    if (/^[acn]:/.test(scenario)) expect(yielded).toBeUndefined();
    else if (/^[bdefr]:/.test(scenario)) {
      expect(yielded?.reason).toContain(`No further code review can run in ${review.reviewId}`);
      expect(yielded?.reason).toContain(`each changed path ${JSON.stringify(files)}`);
      expect(yielded?.reason).toContain("yield now with each reviewId");
      expect(await maker.call("yield", { data: { reviewId: review.reviewId } })).toBeUndefined();
    } else if (scenario.startsWith("t:")) {
      expect(yielded?.reason).toContain(`Send Main reviewId ${review.reviewId} for resolve`);
    } else if (changedInput === "re-edit-test" || changedInput === "unacknowledged-test") {
      expect(yielded?.reason).toContain(`No further code review can run in ${review.reviewId}. Send Main this reviewId, each changed path ["owned.ts","owned.test.ts"]`);
    } else {
      expect(yielded?.reason).toContain(`Completion requires a cross_review chain for the current content. Run cross_review with action:"review", files:${JSON.stringify(files)}`);
    }
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
  }
});

test.each(["verified retry", "plain delta", "wrong plan", "missing plan", "wrong parent", "passable attempt",
  "foreign attempt", "forked tip", "foreign successor", "foreign successor with sibling", "earlier delta in same session", "earlier delta in third session"])(
  "Maker mixed-session coverage requires a passing resolve of a verified retry: %s", async (scenario) => {
    const dir = realpathSync(testAgentDir);
    const cwd = join(dir, "repo"), ledger = join(dir, "retry-ledger.jsonl"), parentFile = join(dir, "main.jsonl");
    const previous = process.env.OMP_CROSS_REVIEW_LEDGER;
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    try {
      mkdirSync(cwd);
      git(cwd, "init", "-q");
      const parent = await SessionManager.open(parentFile, dir, undefined, { initialCwd: cwd });
      await harness(cwd, parent).command("strict");
      await parent.ensureOnDisk();
      const child = await SessionManager.open(join(dir, "retry-maker.jsonl"), dir, undefined, { initialCwd: cwd, parentSession: parentFile });
      child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Retry review\nOWNED_PATHS: owned.ts", attribution: "agent", timestamp: Date.now() });
      const maker = harness(cwd, child, true);
      expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
      writeFileSync(join(cwd, "owned.ts"), gatedLines(50));
      writeFileSync(join(cwd, "contract.md"), "Original contract\n");
      const writer = createRoutingLedger(ledger);
      const deps = { exec: spawnExec(), readAll: () => readCrossReviewRecords(ledger), append: writer.append };
      const check = "test -s owned.ts";
      let answer = "clean";
      const reviewDeps: ReviewDeps = {
        ...deps, cwd, sessionId: scenario.startsWith("foreign successor") ? child.getSessionId() : "original-maker",
        snapshotRoot: join(dir, "review"), reviewLedgerPath: ledger,
        complete: async () => { throw new Error("Expected a prepared fixture reviewer"); },
        chooseEffort: async () => "high",
        prepareReviewer: async () => ({
          model: "openai-codex/fixture", effort: "high", fingerprint: "fixture-model",
          complete: async () => {
            if (answer === "fail") throw new ReviewerCallError("timeout", "openai-codex/fixture");
            const findings = answer === "defect"
              ? [{ file: "owned.ts", line: 1, severity: "major", claim: "Wrong value", why: "Fixture expects a correction" }]
              : [];
            return { model: "openai-codex/fixture", text: JSON.stringify({ findings }) };
          },
        }),
      };
      const signal = new AbortController().signal;
      answer = scenario === "verified retry" ? "defect" : "clean";
      const review = await runReview({
        files: ["owned.ts"], acceptance: "Retry fixture", authors: ["anthropic/fixture"], maker: true, inputs: ["contract.md"], checks: [check],
      }, reviewDeps, signal);
      const first = deps.readAll().find((row) => row.type === "cross-review" && row.reviewId === review.reviewId);
      if (first?.type !== "cross-review") throw new Error("Missing first review record");
      let resolveId: string;
      let resolutions: Parameters<typeof runResolve>[0]["resolutions"] = [];
      if (scenario === "verified retry") {
        writeFileSync(join(cwd, "owned.ts"), gatedLines(50, 1));
        answer = "fail";
        const next = { files: [], acceptance: "", authors: [], maker: true, previousReviewId: review.reviewId };
        const failed = await runReview(next, reviewDeps, signal);
        expect(failed.passable).toBe(false);
        answer = "clean";
        const resumed = await runReview(next, { ...reviewDeps, sessionId: child.getSessionId() }, signal);
        expect(resumed).toMatchObject({ round: 2, passable: true, retryOf: failed.reviewId });
        const failedRecord = deps.readAll().find((row) => row.type === "cross-review" && row.reviewId === failed.reviewId);
        const resumedRecord = deps.readAll().find((row) => row.type === "cross-review" && row.reviewId === resumed.reviewId);
        expect(failedRecord).toMatchObject({ passable: false, attempt: { parent: first.reviewId }, planFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect(resumedRecord).toMatchObject({ retryOf: failed.reviewId, planFingerprint: (failedRecord as { planFingerprint: string }).planFingerprint });
        resolveId = resumed.reviewId;
        resolutions = [{ id: review.findings[0]!.id, status: "fixed", evidence: "Value corrected and checked" }];
      } else {
        const earlierDelta = scenario.startsWith("earlier delta");
        const previousReviewId = earlierDelta ? `${first.reviewId}-ordinary-delta` : first.reviewId;
        if (earlierDelta) expect(writer.append({
          ...first, reviewId: previousReviewId, previousReviewId: first.reviewId, round: 2,
          sessionId: scenario === "earlier delta in same session" ? child.getSessionId() : "intermediate-maker",
        })).toBe(true);
        const failed = {
          ...first, reviewId: `${first.reviewId}-failed`, round: earlierDelta ? 3 : 2, passable: scenario === "passable attempt",
          root: scenario === "foreign attempt" ? dir : first.root,
          attempt: { parent: scenario === "wrong parent" ? "other-review" : previousReviewId, cwd, files: ["owned.ts"], inputs: ["contract.md"], references: [] },
          planFingerprint: scenario === "missing plan" ? undefined : "matching-review-plan",
        };
        const tip = {
          ...first, reviewId: `${first.reviewId}-retry`, previousReviewId, round: earlierDelta ? 3 : 2,
          sessionId: scenario.startsWith("foreign successor") ? "foreign-maker" : child.getSessionId(),
          retryOf: scenario === "plain delta" ? undefined : failed.reviewId,
          planFingerprint: scenario === "wrong plan" ? "wrong-plan" : failed.planFingerprint,
        };
        expect(writer.append(failed)).toBe(true);
        expect(writer.append(tip)).toBe(true);
        if (scenario.startsWith("foreign successor")) {
          if (scenario.endsWith("with sibling")) expect(writer.append({
            ...tip, reviewId: `${first.reviewId}-original-sibling`, sessionId: child.getSessionId(), files: [],
          })).toBe(true);
          expect((await maker.call("yield", { data: {} }))?.reason).toContain("Completion requires a cross_review chain");
          return;
        }
        resolveId = tip.reviewId;
      }
      expect((await maker.call("yield", { data: {} }))?.reason).toContain("Completion requires a cross_review chain");
      writeFileSync(join(cwd, "owned.ts"), gatedLines(50, 2));
      // Use the same stable post-edit receipt time as the other resolve fixtures.
      const startedAt = Date.UTC(2100, 0);
      const output = Bun.spawnSync(["bash", "-c", check], { cwd, env: { PATH: process.env.PATH } });
      expect(output.exitCode).toBe(0);
      const pass = await runResolve({
        reviewId: resolveId, resolutions,
        unreviewedAcknowledgements: [{ path: "owned.ts", evidence: `Focused check: ${check}` }],
        sessionRuns: [{ tool: "bash", command: check, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [cwd] }],
      }, deps);
      expect(pass.pass, JSON.stringify(pass)).toBe(true);
      if (scenario === "forked tip") {
        const tip = deps.readAll().find((row) => row.type === "cross-review" && row.reviewId === resolveId);
        if (tip?.type !== "cross-review") throw new Error("Missing final review record");
        expect(writer.append({ ...tip, reviewId: `${first.reviewId}-fork` })).toBe(true);
      }
      const yielded = await maker.call("yield", { data: {} });
      if (scenario !== "verified retry") expect(yielded?.reason).toContain("Completion requires a cross_review chain");
      else {
        expect(yielded).toBeUndefined();
        writeFileSync(join(cwd, "contract.md"), "Stale contract\n");
        expect((await maker.call("yield", { data: {} }))?.reason).toContain("Completion requires a cross_review chain");
      }
    } finally {
      if (previous === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
      else process.env.OMP_CROSS_REVIEW_LEDGER = previous;
    }
  },
);

test.each(["exhausted", "both exhausted", "deltas", "never reviewed", "already resolved"])("Maker split-chain refusal names the next action: %s", async (scenario) => {
  const cwd = join(testAgentDir, "split-review");
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const parentFile = join(testAgentDir, "parent.jsonl");
  const parent = await SessionManager.open(parentFile, testAgentDir, undefined, { initialCwd: cwd });
  await parent.ensureOnDisk();
  const child = await SessionManager.open(join(testAgentDir, "child.jsonl"), testAgentDir, undefined, { initialCwd: cwd, parentSession: parentFile });
  const files = scenario === "never reviewed" ? ["first.ts", "second.ts", "third.ts"] : ["first.ts", "second.ts"];
  child.appendMessage({ role: "user", attribution: "agent", timestamp: Date.now(), content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Split change\nOWNED_PATHS: ${files.join(",")}\n\nHIGH_RISK: yes` });
  const maker = harness(cwd, child, true);
  expect(await maker.call("write", { path: files[0] })).toBeUndefined();
  const ledger = join(testAgentDir, "split-ledger.jsonl");
  const previous = process.env.OMP_CROSS_REVIEW_LEDGER;
  process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
  seedPrecheck(ledger, cwd, files);
  try {
    const writer = createRoutingLedger(ledger);
    const deps = { cwd, sessionId: child.getSessionId(), exec: spawnExec(), snapshotRoot: join(testAgentDir, "review"), readAll: () => readCrossReviewRecords(ledger), append: writer.append };
    const check = "bun test owned.test.ts";
    const review = async (file: string, delta: boolean) => {
      writeFileSync(join(cwd, file), lines(2));
      const result = await runReview({ files: [file], acceptance: "Focus", authors: ["anthropic/claude-sonnet-test"], maker: true, checks: [check], highRisk: true }, {
        ...deps, complete: async () => ({ model: "openai-codex/reviewer-fixture", text: JSON.stringify({ findings: delta ? [{ severity: "major", file, line: 1, claim: "A defect", why: "Fixture opens a delta" }] : [] }) }),
      }, new AbortController().signal);
      expect(result.passable).toBe(true);
      writeFileSync(join(cwd, file), lines(2, 1));
      return result.reviewId;
    };
    const first = await review("first.ts", scenario === "deltas");
    const second = await review("second.ts", scenario !== "already resolved" && scenario !== "both exhausted");
    if (scenario === "never reviewed") writeFileSync(join(cwd, "third.ts"), lines(2));
    if (scenario === "already resolved") {
      const startedAt = Date.UTC(2100, 0);
      const result = await runResolve({ reviewId: first, resolutions: [], unreviewedAcknowledgements: [{ path: "first.ts", evidence: `Focused check: ${check}` }],
        sessionRuns: [{ tool: "bash", command: check, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [cwd] }] }, deps);
      expect(result.pass).toBe(true);
    }
    const reason = (await maker.call("yield", { data: {} }))?.reason;
    if (scenario === "deltas") {
      expect(reason).toContain(`previousReviewId:${JSON.stringify(first)}, files:["first.ts"]`);
      expect(reason).not.toContain("unreviewedAcknowledgements");
    } else if (scenario === "already resolved") {
      expect(reason).not.toContain("first.ts");
      expect(reason).toContain(`No further code review can run in ${second}. Send Main this reviewId, each changed path ["second.ts"]`);
    } else {
      expect(reason).toContain(`No further code review can run in ${first}. Send Main this reviewId, each changed path ["first.ts"]`);
    }
    if (scenario === "both exhausted") {
      expect(reason).toContain(`No further code review can run in ${second}. Send Main this reviewId, each changed path ["second.ts"]`);
      expect((await maker.call("yield", { data: { reviewId: first } }))?.reason).toContain("yield now with each reviewId");
      expect(await maker.call("yield", { data: { reviewIds: [first, second] } })).toBeUndefined();
    } else if (scenario !== "already resolved") expect(reason).toContain(`previousReviewId:${JSON.stringify(second)}, files:["second.ts"]`);
    if (scenario === "never reviewed") expect(reason).toContain(`Run cross_review with action:"review", files:["third.ts"]`);
    if (scenario === "exhausted") {
      const yieldReason = async () => (await maker.call("yield", { data: {} }))?.reason;
      // Naming the chains is not enough while the Maker can still run a review itself.
      expect((await maker.call("yield", { data: { reviewIds: [first, second] } }))?.reason).toContain("follow the listed steps before yielding again");
      const result = await runResolve({ reviewId: first, resolutions: [], sessionRuns: [] }, deps);
      expect(result.pass).toBe(false);
      expect(await yieldReason()).toBe(reason);
      expect(await yieldReason()).toContain("Nothing changed since the previous refusal");
      const round = deps.readAll().find((row) => row.type === "cross-review" && row.reviewId === first);
      if (round?.type !== "cross-review") throw new Error("Missing initial review round");
      expect(writer.append({ ...round, reviewId: `${first}-failed-round`, passable: false })).toBe(true);
      expect(await yieldReason()).toBe(reason);
    }
  } finally {
    if (previous === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previous;
  }
});

test("Maker repeated yield notice resets after an owned edit and is isolated by session manager", async () => {
  const cwd = join(testAgentDir, "repeat-review");
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const parentFile = join(testAgentDir, "parent.jsonl");
  const parent = await SessionManager.open(parentFile, testAgentDir, undefined, { initialCwd: cwd });
  await parent.ensureOnDisk();
  const openMaker = async (file: string) => {
    const child = await SessionManager.open(join(testAgentDir, file), testAgentDir, undefined, { initialCwd: cwd, parentSession: parentFile });
    child.appendMessage({ role: "user", attribution: "agent", timestamp: Date.now(), content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts" });
    return child;
  };
  const first = await openMaker("first.jsonl");
  const second = await openMaker("second.jsonl");
  const maker = harness(cwd, first, true);
  expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
  expect(await harness(cwd, second, true).call("write", { path: "owned.ts" })).toBeUndefined();
  const owned = join(cwd, "owned.ts");
  writeFileSync(owned, gatedLines(50));
  const yieldReason = async (manager: SessionManager) => (await maker.call("yield", { data: {} }, undefined, manager))?.reason;
  const initial = await yieldReason(first);
  expect(initial).toStartWith("[Thin Main] Completion requires a cross_review chain for the current content. Run cross_review");
  expect(await yieldReason(second)).toBe(initial);
  expect(await yieldReason(first)).toContain("Nothing changed since the previous refusal");
  writeFileSync(owned, gatedLines(50, 1));
  expect(await yieldReason(first)).toBe(initial);
  expect(await yieldReason(second)).toBe(initial);
});

test("REVIEW: main hands an ordinary review to Main and leaves publication blocked", async () => {
  const cwd = join(realpathSync(testAgentDir), "main-review");
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const parentFile = join(testAgentDir, "parent.jsonl");
  const parent = await SessionManager.open(parentFile, testAgentDir, undefined, { initialCwd: cwd });
  await parent.ensureOnDisk();
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  const ledger = process.env.OMP_CROSS_REVIEW_LEDGER = join(testAgentDir, "main-review.jsonl");
  const start = async (file: string, flags: string) => {
    const child = await SessionManager.open(join(testAgentDir, `${file}.jsonl`), testAgentDir, undefined, { initialCwd: cwd, parentSession: parentFile });
    child.appendMessage({ role: "user", attribution: "agent", timestamp: Date.now(), content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: ${file}${flags}` });
    const maker = harness(cwd, child, true);
    expect(await maker.call("write", { path: file })).toBeUndefined();
    writeFileSync(join(cwd, file), gatedLines(5));
    return { child, finish: () => maker.call("yield", { data: {} }) };
  };
  try {
    expect(await (await start("brief.ts", "\n\nREVIEW: main")).finish()).toBeUndefined();
    await expect(runGate({ cwd, files: ["brief.ts"], ledgerPath: ledger })).rejects.toThrow("cross-family review required before this commit");
    expect((await (await start("risk.ts", "\n\nHIGH_RISK: yes\nREVIEW: main")).finish())?.reason).toContain("highRisk:true");
    const later = await start("later.ts", "");
    expect((await later.finish())?.reason).toContain("REVIEW: main");
    const send = (child: SessionManager, details: object) => child.appendCustomMessageEntry("irc:incoming", "<irc>", true, { message: "Main reviews the integrated change.\nREVIEW: main", ...details }, "agent");
    send(later.child, { from: "Sibling" });
    expect((await later.finish())?.reason).toContain("REVIEW: main");
    send(later.child, { from: "Main", fromParent: true });
    expect(await later.finish()).toBeUndefined();
    const step = await start("step.ts", "");
    step.child.appendMessage({ role: "user", attribution: "agent", timestamp: Date.now(), content: "Next step.\nREVIEW: main" });
    expect(await step.finish()).toBeUndefined();
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
  }
});

test("isolated worktree Maker skips the review requirement; shared checkout and forged ISOLATED briefs do not", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-iso-")));
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  process.env.OMP_CROSS_REVIEW_LEDGER = join(dir, "ledger.jsonl");
  try {
    const main = join(dir, "work"), iso = join(dir, "iso"), parentFile = join(dir, "main.jsonl");
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    git(main, "worktree", "add", "-q", iso);
    const parent = await SessionManager.open(parentFile, dir, undefined, { initialCwd: main });
    await harness(main, parent).command("on");
    await parent.ensureOnDisk();
    const attempt = async (cwd: string, flag: string, taskId?: string) => {
      const child = await SessionManager.open(join(dir, `${taskId ?? Math.random()}.jsonl`), dir, undefined, {
        initialCwd: cwd, parentSession: parentFile, forkTrigger: taskId ? "task" : undefined,
      });
      child.appendMessage({ role: "user", content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts${flag}`, attribution: "agent", timestamp: Date.now() });
      const maker = harness(cwd, child, true);
      expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
      writeFileSync(join(cwd, "owned.ts"), gatedLines(60));
      return maker.call("yield", { data: {} });
    };
    expect(await attempt(iso, "\nISOLATED: yes")).toBeUndefined();
    expect((await attempt(main, "\nISOLATED: yes"))?.reason).toContain("Completion requires a cross_review chain");
    rmSync(join(main, "owned.ts"));
    expect((await attempt(main, ""))?.reason).toContain("Completion requires a cross_review chain");
    rmSync(join(iso, "owned.ts"));
    expect((await attempt(iso, ""))?.reason).toContain("Completion requires a cross_review chain");

    const detached = join(dir, "m");
    mkdirSync(detached);
    git(detached, "init", "-q");
    const alternates = join(detached, ".git/objects/info/alternates");
    const owner = join(dir, ".omp-isolation-owner.json");
    writeFileSync(alternates, `${join(main, ".git/objects")}\n${join(detached, ".git/objects/info")}\n`);
    writeFileSync(owner, JSON.stringify({ pid: process.pid, id: "Writer" }));
    expect(await attempt(detached, "\nISOLATED: yes\nHIGH_RISK: yes", "Writer")).toBeUndefined();
    rmSync(join(detached, "owned.ts"));
    expect((await attempt(detached, "\nISOLATED: yes", "Other"))?.reason).toContain("Completion requires a cross_review chain");
    rmSync(join(detached, "owned.ts"));
    writeFileSync(owner, JSON.stringify({ pid: process.pid, id: "Foreign" }));
    writeFileSync(alternates, `${join(detached, ".git/objects/info")}\n${join(main, ".git/objects")}\n`);
    expect((await attempt(detached, "\nISOLATED: yes", "Foreign"))?.reason).toContain("Completion requires a cross_review chain");
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["1", "strict"])("env %s: a refused terminal yield reaches the Maker, which reviews and then yields through core", async (mode) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "thin-yield-")));
  const agentDir = join(cwd, ".git", "fixture-agent");
  const ledger = join(agentDir, "ledger.jsonl");
  const previousMode = process.env.OMP_THIN_MAIN;
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  let auth: AuthStorage | undefined;
  try {
    git(cwd, "init", "-q");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    mkdirSync(agentDir);
    auth = await AuthStorage.create(join(agentDir, "agent.db"));
    const registry = new ModelRegistry(auth, join(agentDir, "models.yml"));
    process.env.OMP_THIN_MAIN = mode;
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    const modelId = "claude-thin-yield-fixture";
    const finalData = { outcome: "reviewed" };
    const calls = [
      ["write", { path: "owned.ts", content: gatedLines(50) }],
      ["yield", { data: { outcome: "premature" } }],
      ["yield", { data: { outcome: "premature" } }],
      ["cross_review", { action: "review", files: ["owned.ts"], authors: [`anthropic/${modelId}`], acceptance: "Own change" }],
      ["yield", { data: finalData }],
    ] as const;
    const seen = new Map<string, ToolResultMessage>();
    let turn = 0;
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    registry.registerProvider("anthropic", {
      baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", api: "fixture-thin-yield",
      models: [{ id: modelId, name: modelId, input: ["text"], cost, contextWindow: 128000, maxTokens: 4096 }],
      streamSimple(model, context: Context) {
        for (const message of context.messages) if (message.role === "toolResult") seen.set(message.toolCallId, message);
        const step = calls[turn++];
        const call = step && { type: "toolCall" as const, id: `call-${turn}`, name: step[0], arguments: step[1] };
        const message: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          content: call ? [call] : [], stopReason: call ? "toolUse" : "error",
          ...(!call && { errorMessage: "Unexpected provider turn" }),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost },
        };
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          if (call) {
            stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
            stream.push({ type: "done", reason: "toolUse", message });
          } else stream.push({ type: "error", reason: "error", error: message });
          stream.end();
        });
        return stream;
      },
    });
    const writer = createRoutingLedger(ledger);
    const fixtureReview = (pi: ExtensionAPI) => {
      const z = pi.zod;
      pi.registerTool({
        name: "cross_review", label: "Cross Review", description: "Review the Maker change.",
        approval: "read", loadMode: "essential",
        parameters: z.object({ action: z.string(), files: z.array(z.string()), authors: z.array(z.string()), acceptance: z.string() }) as never,
        async execute(_id, params, signal, _onUpdate, ctx) {
          const proof = await executeCrossReview(params as CrossReviewParams, ctx, signal ?? new AbortController().signal, () => ({
            cwd, sessionId: ctx.sessionManager.getSessionId(), exec: spawnExec(), snapshotRoot: join(agentDir, "review"),
            readAll: () => readCrossReviewRecords(ledger), append: (record) => writer.append(record),
            complete: async () => ({ model: "openai-codex/reviewer-fixture", text: '{"findings":[]}' }),
          }));
          return { content: [{ type: "text", text: JSON.stringify(proof) }], details: proof };
        },
      });
    };
    const result = await runSubagentRunRequest(subagentRunRequest({
      cwd, settings: Settings.isolated({ "tools.approvalMode": "yolo" }), modelRegistry: registry, authStorage: auth,
      eventBus: new EventBus(),
      agent: { name: "maker", source: "user", description: "Scripted Maker", systemPrompt: "Fixture", tools: ["write", "yield", "cross_review"] },
      modelOverride: `anthropic/${modelId}`, outputSchema: {}, description: "Fixture",
      task: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts",
      index: 0, id: "thin-yield-fixture", keepAlive: false, enableLsp: false, enableMCP: false, enableIrc: false,
      taskDepth: 0, sessionFile: null, rules: [], skills: [], contextFiles: [],
      preloadedPreparedExtensions: [thinMain, fixtureReview].map((factory, i) => ({
        path: `<thin-yield-${i}>`, resolvedPath: `<thin-yield-${i}>`, factory, error: null,
      })),
    }));
    expect({ turns: turn, exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ turns: 5, exitCode: 0 });
    const firstYield = seen.get("call-2");
    const repeatYield = seen.get("call-3");
    expect(firstYield?.isError).toBe(true);
    expect(repeatYield?.isError).toBe(true);
    const firstText = firstYield?.content[0];
    const repeatText = repeatYield?.content[0];
    const prefix = "[Thin Main] Completion requires a cross_review chain for the current content.";
    const action = 'Run cross_review with action:"review", files:["owned.ts"]';
    expect(firstText?.type === "text" && firstText.text).toStartWith(`${prefix} ${action}`);
    expect(firstText?.type === "text" && firstText.text).not.toContain("Nothing changed since the previous refusal");
    expect(repeatText?.type === "text" && repeatText.text).toStartWith(`${prefix} ${action}`);
    expect(repeatText?.type === "text" && repeatText.text).toContain("Nothing changed since the previous refusal, so yielding again cannot pass");
    expect(repeatText?.type === "text" && repeatText.text).not.toContain("wait for Main's reply");
    expect(seen.get("call-4")).toMatchObject({ content: [{ type: "text", text: expect.stringContaining('"passable":true') }] });
    expect(result.structuredOutput).toMatchObject({ status: "valid", data: finalData });
  } finally {
    if (previousMode === undefined) delete process.env.OMP_THIN_MAIN;
    else process.env.OMP_THIN_MAIN = previousMode;
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
    auth?.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("default small leaves repository mutations and read-only Git to the underlying tools and guards", async () => {
  const cwd = testAgentDir;
  const main = harness(cwd, await SessionManager.open(join(cwd, "main.jsonl"), cwd));
  for (const [toolName, input] of [
    ["write", { path: ".finalize-checks.json", content: "{}\n" }],
    ["write", { path: "a.ts", content: gatedLines(80) }],
    ["edit", { input: "[a.ts#ABCD]\nCUT 1.=200" }],
    ["bash", { command: "printf x > a.ts" }],
    ["bash", { command: "git log --oneline -3 && git status --short | head && git rev-list --count HEAD" }],
    ["eval", { code: 'Path("a.ts").write_text("x")' }],
    ["ast_edit", {}], ["resolve", {}], ["draft", { output: "outside.md" }], ["lsp", { action: "rename_file" }],
  ] as const) {
    expect(await main.call(toolName, input)).toBeUndefined();
  }
});

test("default small permits a repository write through the real SDK eval bridge", async () => {
  const cwd = join(testAgentDir, "eval-work");
  const path = join(cwd, "eval-evidence.txt");
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  const authStorage = await AuthStorage.create(join(testAgentDir, "auth.db"));
  try {
    const { session } = await createAgentSession({
      cwd, agentDir: testAgentDir, authStorage, sessionManager: SessionManager.inMemory(cwd),
      settings: Settings.isolated({ "models.offline": true, "tools.commands": false, "tools.approvalMode": "yolo", "memory.backend": "off", "skills.enabled": false }),
      enableMCP: false, enableLsp: false, enableIrc: false, disableExtensionDiscovery: true,
      preloadedCustomToolPaths: [], rules: [], skills: [], contextFiles: [], promptTemplates: [], slashCommands: [],
      preloadedPreparedExtensions: [{ path: "<thin-main>", resolvedPath: "<thin-main>", factory: thinMain, error: null }],
      skipPythonPreflight: true, cacheWarming: "off", deferHintCompression: true,
    });
    try {
      const writeTool = session.getToolByName("write")!;
      const direct = await writeTool.execute("direct-evidence", { path: path.replaceAll("\\", "/"), content: "direct" });
      expect(direct.isError).not.toBe(true);
      expect(readFileSync(path, "utf8")).toBe("direct");
      const evalTool = session.getToolByName("eval")!;
      const output = await evalTool.execute("eval-evidence", { language: "js", code: `await tool.write({path: ${JSON.stringify(path.replaceAll("\\", "/"))}, content: "evidence"})` });
      expect(output.isError).not.toBe(true);
      expect(readFileSync(path, "utf8")).toBe("evidence");
    } finally { await session.dispose(); }
  } finally { authStorage.close(); }
});

test("strict Main may clear throwaway files in a temp root outside any worktree, but not repo files or links into one", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-temp-")));
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thin-scratch-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    writeFileSync(join(repo, "keep.txt"), "x");
    writeFileSync(join(scratch, "probe.out"), "x");
    symlinkSync(repo, join(scratch, "link"));
    symlinkSync(join(repo, "keep.txt"), join(scratch, "lnk"));
    symlinkSync(join(repo, "not-created"), join(scratch, "dangling"));
    linkSync(join(repo, "keep.txt"), join(scratch, "alias"));
    writeFileSync(join(repo, "-keep"), "x");
    mkdirSync(join(scratch, "deep/1/2/3/4/5/6/7/r"), { recursive: true });
    git(join(scratch, "deep/1/2/3/4/5/6/7/r"), "init", "-q");
    symlinkSync(join(scratch, "probe.out"), join(repo, "tracked-link"));
    const manager = await SessionManager.open(join(dir, "main.jsonl"), dir, undefined, { initialCwd: repo });
    const main = harness(repo, manager);
    await main.command("strict");
    const blocked = (command: string) => main.call("bash", { command });
    expect(await blocked(`rm -f ${scratch}/probe*`)).toBeUndefined();
    expect(await blocked(`rm ${scratch}/probe.out`)).toBeUndefined();
    expect(await blocked(`touch ${scratch}/new.txt && rm ${scratch}/new.txt`)).toBeUndefined();
    expect(await blocked(`printf x > ${scratch}/note.txt`)).toBeUndefined();
    expect(await blocked(`printf x | tee ${scratch}/note.txt`)).toBeUndefined();
    const tempOutput = `${scratch}/sessions/proj/sample.jsonl`;
    const compound = `mkdir -p ${JSON.stringify(`${scratch}/sessions/proj`)} && truncate -s 300M ${JSON.stringify(tempOutput)} && touch -d '2026-12-01 12:00 UTC' ${JSON.stringify(tempOutput)} && printf '%s\\n' '{"type":"message","value":"a>b;c"}' > ${JSON.stringify(tempOutput)}; ls -lh ${JSON.stringify(tempOutput)}; which strace`;
    expect(await blocked(compound)).toMatchObject({ block: true });
    expect(await main.call("eval", { language: "js", code: `await Bun.write(${JSON.stringify(tempOutput)}, "literal")` })).toMatchObject({ block: true });
    expect(await blocked(`rm -f ${join(repo, "keep.txt")}`)).toMatchObject({ block: true });
    expect(await blocked(`printf x > ${join(repo, "keep.txt")}`)).toMatchObject({ block: true });
    expect(await blocked(`rm ${scratch}/link/keep.txt`)).toMatchObject({ block: true });
    expect(await blocked(`rm -f ${scratch}/link`)).toMatchObject({ block: true });
    expect(await blocked(`printf x > ${scratch}/link/keep.txt`)).toMatchObject({ block: true });
    expect(await blocked(`rm -rf ${dir}`)).toMatchObject({ block: true });
    expect(await blocked(`rm ${scratch}/probe.out; rm ${join(repo, "keep.txt")}`)).toMatchObject({ block: true });
    expect(await blocked(`printf x > ${scratch}/ln*`)).toMatchObject({ block: true });
    expect(await blocked(`printf x | tee ${scratch}/ln*`)).toMatchObject({ block: true });
    expect(await blocked(`touch ${scratch}/dangling`)).toMatchObject({ block: true });
    expect(await blocked(`printf x > ${scratch}/alias`)).toMatchObject({ block: true });
    expect(await blocked(`rm -rf ${dir}/rep*`)).toMatchObject({ block: true });
    expect(await blocked(`printf x >${scratch}/n.txt>${join(repo, "keep.txt")}`)).toMatchObject({ block: true });
    mkdirSync(join(scratch, "emptydir"));
    expect(await blocked(`mkdir ${scratch}/newdir`)).toBeUndefined();
    expect(await blocked(`rmdir ${scratch}/emptydir`)).toBeUndefined();
    expect(await blocked(`shopt -s nocaseglob; rm -rf ${scratch}/probe*`)).toMatchObject({ block: true });
    expect(await blocked(`touch ${scratch}/alias`)).toMatchObject({ block: true });
    expect(await blocked(`rm -rf ${scratch}/[[:alnum:]]*`)).toMatchObject({ block: true });
    expect(await blocked(`rm ${scratch}/probe.out -v`)).toMatchObject({ block: true });
    expect(await blocked(`toString ${scratch}/probe.out`)).toBeUndefined();
    const direct = join(tmpdir(), `thin-direct-${process.pid}.txt`);
    expect(await blocked(`rm -f ${direct}`)).toBeUndefined();
    expect(await blocked(`printf x > ${direct}; rm -f ${direct}`)).toBeUndefined();
    mkdirSync(join(scratch, "bad"));
    writeFileSync(Buffer.concat([Buffer.from(`${scratch}/bad/`), Buffer.from([0xff])]), "x");
    expect(await blocked(`rm -rf ${scratch}/bad`)).toMatchObject({ block: true });
    expect(await blocked(`rm -rf ${scratch}/bad/*`)).toMatchObject({ block: true });
    expect(await blocked(`sh''opt -s nocaseglob; rm -rf ${scratch}/probe*`)).toMatchObject({ block: true });
    expect(await blocked(`rm -rf ${scratch}/deep`)).toMatchObject({ block: true });
    expect(await blocked(`rm -- ${scratch}/probe.out -keep`)).toMatchObject({ block: true });
    expect(await blocked(`rmdir -p ${scratch}/deep`)).toMatchObject({ block: true });
    expect(await blocked(`rm ${join(repo, "tracked-link")}`)).toMatchObject({ block: true });
    expect(await blocked("rm -rf /tmp")).toMatchObject({ block: true });
    expect(await blocked("rm relative.txt")).toMatchObject({ block: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("an unrecognized OMP_THIN_MAIN keeps the default small level instead of off", async () => {
  process.env.OMP_THIN_MAIN = "smal";
  const manager = await SessionManager.open(join(testAgentDir, "unknown.jsonl"), testAgentDir);
  const main = harness(testAgentDir, manager);
  await main.command("status");
  expect(main.notices.at(-1)).toContain("SMALL");
});

