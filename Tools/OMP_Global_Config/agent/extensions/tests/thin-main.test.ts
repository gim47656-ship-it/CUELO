import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type ToolResultMessage } from "@oh-my-pi/pi-ai";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { runSubagentRunRequest, subagentRunRequest } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { refreshDirsFromEnv } from "@oh-my-pi/pi-utils/dirs";
import { createTaskGuardState, reserveTaskCall } from "../command-guard/task-guard";
import { executeCrossReview, type CrossReviewParams } from "../cross-review";
import thinMain from "../thin-main";
import { ReviewerCallError, runResolve, runReview, spawnExec, type ReviewDeps } from "../lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousThinMain = process.env.OMP_THIN_MAIN;
const previousVerifierPolicy = process.env.OMP_VERIFIER_POLICY;
let testAgentDir: string;
beforeEach(() => {
  testAgentDir = mkdtempSync(join(tmpdir(), "thin-main-agent-"));
  process.env.PI_CODING_AGENT_DIR = testAgentDir;
  delete process.env.OMP_THIN_MAIN;
  delete process.env.OMP_VERIFIER_POLICY;
  refreshDirsFromEnv();
});
afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousThinMain === undefined) delete process.env.OMP_THIN_MAIN;
  else process.env.OMP_THIN_MAIN = previousThinMain;
  if (previousVerifierPolicy === undefined) delete process.env.OMP_VERIFIER_POLICY;
  else process.env.OMP_VERIFIER_POLICY = previousVerifierPolicy;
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
  let startHook!: (event: { systemPrompt: string[] }, ctx: ExtensionContext) => { systemPrompt: string[] } | undefined;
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
    },
    appendEntry: (type: string, data: unknown) => { manager.appendCustomEntry(type, data); },
  } as unknown as ExtensionAPI);
  return {
    notices, command: (args: string, name = "thin-main") => commands.get(name)?.(args, ctx),
    input: (text: string, source = "rpc") => inputHook({ text, source }, ctx),
    start: () => startHook({ systemPrompt: ["base"] }, ctx)?.systemPrompt.at(-1),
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

test("Main OFF is unchanged; ON uses the current diff and persists across disk reload", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-main-")));
  try {
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    const path = join(cwd, "demo.ts");
    const transcript = join(dir, "main.jsonl");
    const manager = await SessionManager.open(transcript, dir, undefined, { initialCwd: cwd });
    const main = harness(cwd, manager);
    await main.command("off");
    writeFileSync(path, lines(50));
    expect(await main.call("edit", { path: "demo.ts" })).toBeUndefined();
    expect(await main.input("/thin-main on", "extension")).toBeUndefined();
    expect(await main.call("edit", { path: "demo.ts" })).toBeUndefined();
    expect(await main.input("/thin-main on")).toEqual({ action: "handled" });
    expect(main.notices.at(-1)).toContain("ON");
    writeFileSync(path, lines(49));
    expect(await main.call("edit", { path: "demo.ts" })).toBeUndefined();
    writeFileSync(path, lines(50));
    expect((await main.call("write", { path: "demo.ts" }))?.reason).toContain("Dispatch a Maker");
    expect((await main.call("ast_edit"))?.block).toBe(true);
    expect((await main.call("resolve"))?.block).toBe(true);
    expect((await main.call("bash", { command: "printf x > demo.ts" }))?.block).toBe(true);
    expect((await main.call("eval", { code: 'Path("demo.ts").write_text("x")' }))?.block).toBe(true);
    expect(await main.call("bash", { command: "git diff --stat && bun test scoped.test.ts" })).toBeUndefined();
    for (const command of ["git status --short 2>/dev/null", "git status --short 2>&1", "awk '$1 > 5' sample", "bun test scoped.test.ts | tee log"]) {
      expect(await main.call("bash", { command })).toBeUndefined();
    }
    expect((await main.call("bash", { command: "printf x | tee demo.ts" }))?.block).toBe(true);
    expect(await main.call("write", { path: "agent://maker" })).toBeUndefined();
    expect(await main.call("git_finalize")).toBeUndefined();
    await manager.ensureOnDisk();
    const reopened = await SessionManager.open(transcript, dir, undefined, { throwIfMissing: true });
    const reloaded = harness(cwd, reopened);
    expect((await reloaded.call("edit"))?.block).toBe(true);
    await reloaded.command("off");
    expect(await reloaded.call("edit")).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
    expect(await main.input("/thin-main strict")).toEqual({ action: "handled" });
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
    for (const term of ["STRICT", "ordered steps", "NORMAL_DEEPSEEK", "NORMAL_SONNET", "HARD_CODE_SOL", "NORMAL_SOL", "HARD_ASTRA", "NORMAL_ASTRA", "NORMAL_OPUS", "OWNED_PATHS", "authoring Maker"]) {
      expect(note).toContain(term);
    }
    expect(harness(dir, manager, true).start()).toBeUndefined();
    await main.command("on");
    expect(main.start()).toContain("Thin Main is ON.");
    expect(main.start()).not.toContain("NORMAL_ASTRA");
    await main.command("off");
    expect(main.start()).toBeUndefined();
    expect(await main.call("edit")).toBeUndefined();
    process.env.OMP_THIN_MAIN = "1";
    const legacy = await SessionManager.open(join(dir, "legacy.jsonl"), dir, undefined, { initialCwd: dir });
    expect(harness(dir, legacy).start()).toContain("Thin Main is ON.");
  } finally {
    if (prior === undefined) delete process.env.OMP_THIN_MAIN;
    else process.env.OMP_THIN_MAIN = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Verifier selector overrides Main guidance only, persists, and rejects unknown commands", async () => {
  const file = join(testAgentDir, "verifier-main.jsonl");
  const manager = await SessionManager.open(file, testAgentDir);
  const main = harness(testAgentDir, manager);
  const gated = main.start()!;
  const hash = (note: string) => createHash("sha256").update(note).digest("hex");
  // SMALL follows the 2026-12-02 decision; STRICT and ON retain their frozen guidance.
  expect(hash(gated)).toBe("902cd1bfa70cc4149f1eee78ab253f6a4e3d03fc2e289dd5b1b4bef2f177d858");
  await main.command("strict");
  expect(hash(main.start()!)).toBe("2e2c63fd9e43f14660822d67526cdee77587e5014b2523de94af0332625b87fb");
  await main.command("on");
  expect(hash(main.start()!)).toBe("e00b54e3f2a49d7b1634a33e23b2700073a73b3e5ac47de1a95cce1a775e22f0");
  await main.command("small");
  expect(gated).toContain("Also dispatch a separate Verifier:");
  process.env.OMP_VERIFIER_POLICY = "conditional";
  const conditional = main.start()!;
  for (const word of ["unverified acceptance condition", "integration risk", "HIGH_RISK: yes", "trust-boundary", "external side effect", "compatibility-breaking"]) {
    expect(conditional).toContain(word);
  }
  expect(harness(testAgentDir, manager, true).start()).toBeUndefined();
  expect(await harness(testAgentDir, manager, true).input("/verifier-policy gated")).toBeUndefined();
  expect(await main.input("/verifier-policy gated", "extension")).toBeUndefined();
  expect(await main.input("/verifier-policy gated")).toEqual({ action: "handled" });
  expect(main.start()).toBe(gated);
  await main.command("unknown", "verifier-policy");
  expect(main.notices.at(-1)).toContain("Usage:");
  expect(main.start()).toBe(gated);
  const reopened = await SessionManager.open(file, testAgentDir, undefined, { throwIfMissing: true });
  expect(harness(testAgentDir, reopened).start()).toBe(gated);
  await main.command("on");
  await main.command("conditional", "verifier-policy");
  expect(main.start()).toContain("unverified acceptance condition");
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

test("Maker inherits default strict from a readable parent without a mode entry", async () => {
  const parentFile = join(testAgentDir, "main.jsonl");
  const parent = await SessionManager.open(parentFile, testAgentDir);
  await parent.ensureOnDisk();
  const child = await SessionManager.open(join(testAgentDir, "child.jsonl"), testAgentDir, undefined, { parentSession: parentFile });
  const maker = harness(testAgentDir, child, true);
  expect((await maker.call("write", { path: "unowned.ts" }))?.reason).toContain("No Maker OWNED_PATHS");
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

test("Maker marker and declared high-risk activate the same gate below the size threshold", async () => {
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
    ]) {
      const child = await SessionManager.open(join(dir, `${file}.jsonl`), dir, undefined, { initialCwd: cwd, parentSession: parentFile });
      child.appendMessage({ role: "user", content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: ${file}${declaration}`, attribution: "agent", timestamp: Date.now() });
      const maker = harness(cwd, child, true);
      expect(await maker.call("read")).toBeUndefined();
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
    child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts,preexisting.ts", attribution: "agent", timestamp: Date.now() });
    const ledger = join(dir, "ledger.jsonl");
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    writeFileSync(join(cwd, "preexisting.ts"), lines(55));
    const maker = harness(cwd, child, true);
    expect(await maker.call("read")).toBeUndefined();
    expect(await maker.call("write", { path: "owned.ts" })).toBeUndefined();
    writeFileSync(join(cwd, "sibling.ts"), lines(60));
    expect(await maker.call("yield", { data: {} })).toBeUndefined();
    const owned = join(cwd, "owned.ts");
    writeFileSync(owned, lines(50));
    expect(await maker.call("yield", { error: "could not finish" })).toBeUndefined();
    expect(await maker.call("yield", { type: ["section"], data: {} })).toBeUndefined();
    expect((await maker.call("yield", { type: "result" }))?.reason).toContain('files:["owned.ts"]');
    const writer = createRoutingLedger(ledger);
    const proof = await runReview({ files: ["owned.ts"], acceptance: "Scope is correct", authors: ["anthropic/claude-sonnet-test"], maker: true }, {
      cwd, sessionId: child.getSessionId(), exec: spawnExec(), snapshotRoot: join(dir, "review"),
      readAll: () => readCrossReviewRecords(ledger), append: (record) => writer.append(record),
      complete: async () => ({
        model: "openai-codex/reviewer-fixture",
        text: '{"findings":[{"severity":"blocker","file":"owned.ts","line":1,"claim":"A defect","why":"Fixture exercises an open finding"}]}',
      }),
    }, new AbortController().signal);
    expect(proof.passable).toBe(true);
    expect(proof.findings).toMatchObject([{ severity: "blocker", file: "owned.ts" }]);
    expect(await maker.call("yield", { data: {} })).toBeUndefined();
    writeFileSync(owned, lines(50, 1));
    expect((await maker.call("yield", { data: {} }))?.reason).toContain('Run cross_review with action:"review"');
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
    rmSync(dir, { recursive: true, force: true });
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
  ["w: an already covered file still supplies the delta", { majorDelta: "available", changedInput: "unacknowledged-test" }],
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
    if (scenario.startsWith("v:")) writeFileSync(join(cwd, "owned.ts"), lines(50, 1));
    const maker = harness(cwd, child, true);
    expect(await maker.call("read")).toBeUndefined();
    const writeVersion = (offset: number) => {
      for (const root of new Set([cwd, reviewCwd])) {
        files.forEach((file, index) => writeFileSync(join(root, file), lines(50, offset + index * 100)));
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
      writeFileSync(join(cwd, "owned.ts"), lines(50, 1));
      writeFileSync(join(cwd, inputPath!), "export const proof = false;\n");
      const startedAt = Date.UTC(2100, 0);
      const sessionRuns = [{ tool: "bash" as const, command: check, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [cwd] }];
      const cleanReview = { ...reviewDeps, complete: async () => ({ model: "openai-codex/reviewer-fixture", text: '{"findings":[]}' }) };
      if (scenario.startsWith("w:")) {
        const sibling = await runReview({
          files: ["owned.ts"], acceptance: "Current owned.ts", authors: ["anthropic/claude-sonnet-test"], maker: true, checks: [check],
          supersedes: [{ reviewId: review.reviewId, reason: "Fixture establishes separately resolved coverage" }],
        }, cleanReview, new AbortController().signal);
        expect((await runResolve({ reviewId: sibling.reviewId, resolutions: [], sessionRuns }, deps)).pass).toBe(true);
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
        expect((await maker.call("yield", { data: {} }))?.reason).toContain("wait for Main's reply (agent message)");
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
      expect(yielded?.reason).toContain("resolve with unreviewedAcknowledgements. Yield again after Main records a pass.");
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
      expect(await maker.call("read")).toBeUndefined();
      writeFileSync(join(cwd, "owned.ts"), lines(50));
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
        writeFileSync(join(cwd, "owned.ts"), lines(50, 1));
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
      writeFileSync(join(cwd, "owned.ts"), lines(50, 2));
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
  expect(await maker.call("read")).toBeUndefined();
  const ledger = join(testAgentDir, "split-ledger.jsonl");
  const previous = process.env.OMP_CROSS_REVIEW_LEDGER;
  process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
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
    if (scenario === "both exhausted") expect(reason).toContain(`No further code review can run in ${second}. Send Main this reviewId, each changed path ["second.ts"]`);
    else if (scenario !== "already resolved") expect(reason).toContain(`previousReviewId:${JSON.stringify(second)}, files:["second.ts"]`);
    if (scenario === "never reviewed") expect(reason).toContain(`Run cross_review with action:"review", files:["third.ts"]`);
    if (scenario === "exhausted") {
      const yieldReason = async () => (await maker.call("yield", { data: {} }))?.reason;
      expect(await yieldReason()).toContain("wait for Main's reply (agent message)");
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
  expect(await maker.call("read")).toBeUndefined();
  expect(await harness(cwd, second, true).call("read")).toBeUndefined();
  const owned = join(cwd, "owned.ts");
  writeFileSync(owned, lines(50));
  const yieldReason = async (manager: SessionManager) => (await maker.call("yield", { data: {} }, undefined, manager))?.reason;
  const initial = await yieldReason(first);
  expect(initial).toStartWith("[Thin Main] Completion requires a cross_review chain for the current content. Run cross_review");
  expect(await yieldReason(second)).toBe(initial);
  expect(await yieldReason(first)).toContain("Nothing changed since the previous refusal");
  writeFileSync(owned, lines(50, 1));
  expect(await yieldReason(first)).toBe(initial);
  expect(await yieldReason(second)).toBe(initial);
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
    const attempt = async (cwd: string, flag: string) => {
      const child = await SessionManager.open(join(dir, `c${Math.random()}.jsonl`), dir, undefined, { initialCwd: cwd, parentSession: parentFile });
      child.appendMessage({ role: "user", content: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts${flag}`, attribution: "agent", timestamp: Date.now() });
      const maker = harness(cwd, child, true);
      expect(await maker.call("read")).toBeUndefined();
      writeFileSync(join(cwd, "owned.ts"), lines(60));
      return maker.call("yield", { data: {} });
    };
    expect(await attempt(iso, "\nISOLATED: yes")).toBeUndefined();
    expect((await attempt(main, "\nISOLATED: yes"))?.reason).toContain("Completion requires a cross_review chain");
    rmSync(join(main, "owned.ts"));
    expect((await attempt(main, ""))?.reason).toContain("Completion requires a cross_review chain");
    rmSync(join(iso, "owned.ts"));
    expect((await attempt(iso, ""))?.reason).toContain("Completion requires a cross_review chain");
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
      ["write", { path: "owned.ts", content: lines(50) }],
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

test("default SMALL: Main edits docs and tiny code directly; larger, gated and shell writes go to a Maker; off and strict still work", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-small-")));
  try {
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    const manager = await SessionManager.open(join(dir, "main.jsonl"), dir, undefined, { initialCwd: cwd });
    const main = harness(cwd, manager);
    await main.command("status");
    expect(main.notices.at(-1)).toBe("Thin Main is SMALL for this session.");
    expect(main.start()).toContain("Thin Main is SMALL");
    expect(main.start()).toContain("fewer than 3 gated files and fewer than 50 changed gated lines");
    const edit = (path: string, body = "PUT 1.=1:\n+x") => main.call("edit", { input: `[${path}#ABCD]\n${body}` });
    // (a) docs, CHANGELOG, HANDOFF and version bumps without any size limit
    for (const path of ["CHANGELOG.md", "HANDOFF.md", "doc/history/x.json"]) {
      expect(await main.call("write", { path, content: lines(80) })).toBeUndefined();
    }
    expect(await edit("README.md", lines(80))).toBeUndefined();
    writeFileSync(join(cwd, "package.json"), '{ "version": "1.0.0" }\n');
    git(cwd, "add", "package.json");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    writeFileSync(join(cwd, "package.json"), '{ "version": "1.0.1" }\n');
    expect(await main.call("write", { path: "package.json", content: '{ "version": "1.0.2" }\n' })).toBeUndefined();
    git(cwd, "add", "package.json");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "bump");
    // (b) small non-gated code
    writeFileSync(join(cwd, "a.ts"), lines(10));
    expect(await main.call("write", { path: "a.ts", content: lines(10) })).toBeUndefined();
    writeFileSync(join(cwd, "b.ts"), lines(5));
    expect(await main.call("write", { path: "b.ts", content: lines(5) })).toBeUndefined();
    // The third gated file and the 50th gated line require review; tests do not count.
    expect(await main.call("write", { path: "c.test.ts", content: lines(80) })).toBeUndefined();
    writeFileSync(join(cwd, "c.test.ts"), lines(80));
    expect(await main.call("write", { path: "a.ts", content: lines(44) })).toBeUndefined();
    expect((await main.call("write", { path: "a.ts", content: lines(45) }))?.reason).toContain("50 changed gated lines");
    expect((await main.call("write", { path: "c.ts", content: lines(1) }))?.reason).toContain("3 gated files");
    expect((await main.call("write", { path: "a.ts", content: "const k = process.kill(1);\n" }))?.reason).toContain("gate marker");
    for (const [tool, input] of [["bash", { command: "printf x > a.ts" }], ["eval", { code: 'Path("a.ts").write_text("x")' }], ["ast_edit", {}], ["resolve", {}]] as const) {
      expect(await main.call(tool, input)).toMatchObject({ block: true, reason: expect.stringContaining("Dispatch a Maker") });
    }
    expect(await main.call("edit", { input: "PUT 1.=1:\n+x" })).toMatchObject({ block: true });
    expect((await main.call("lsp", { action: "rename_file" }))?.block).toBe(true);
    expect(await main.call("draft", { output: "r.md" })).toBeUndefined();
    expect(await main.call("draft", { output: "doc/history/x.draft.md" })).toBeUndefined();
    expect((await main.call("draft", { output: "b.ts" }))?.block).toBe(true);
    mkdirSync(join(cwd, "srcdir"), { recursive: true });
    mkdirSync(join(cwd, "doc"), { recursive: true });
    symlinkSync(join(cwd, "srcdir"), join(cwd, "doc", "link"), "dir");
    expect((await main.call("draft", { output: "doc/link/new.ts" }))?.block).toBe(true);
    symlinkSync(join(cwd, "absent-in-tree-or-out"), join(cwd, "report.md"));
    expect((await main.call("draft", { output: "report.md" }))?.reason).toContain("dangling symbolic link");
    symlinkSync(join(cwd, "absent-dir"), join(cwd, "missing-link"), "dir");
    expect((await main.call("draft", { output: "missing-link/../r.md" }))?.block).toBe(true);
    const away = realpathSync(mkdtempSync(join(tmpdir(), "thin-draft-away-")));
    symlinkSync(away, join(cwd, "away"), "dir");
    expect((await main.call("draft", { output: "away/r.md" }))?.reason).toContain("outside the repository worktree");
    expect((await main.call("draft", { output: "missing-link/r.md" }))?.reason).toContain("dangling symbolic link");
    rmSync(away, { recursive: true, force: true });
    rmSync(join(cwd, "away"));
    for (const padded of [` ${join(cwd, "doc", "x.md")}`, "r.md ", " doc/x.md"]) {
      expect((await main.call("draft", { output: padded }))?.reason).toContain("whitespace");
    }
    expect(await main.call("draft", { output: "r.md" })).toBeUndefined(); // an unrelated dangling entry must not block a valid doc draft
    rmSync(join(cwd, "missing-link"));
    rmSync(join(cwd, "report.md"));
    expect((await main.call("draft", { output: "../outside.md" }))?.block).toBe(true);
    expect((await main.call("edit", { input: "[a.ts#ABCD]\nCUT 1.=200" }))?.reason).toContain("cross-review size threshold");
    expect((await main.call("write", { path: "a.ts", content: "x" }))?.block).toBe(undefined);
    const a16 = lines(16);
    writeFileSync(join(cwd, "a.ts"), a16);
    git(cwd, "add", "a.ts");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a16");
    expect(await main.call("write", { path: "a.ts", content: a16.replace("v0 = 0", "v0 = 9") })).toBeUndefined();
    writeFileSync(join(cwd, "m.ts"), "const k = process.kill(1);\nconst z = 1;\n");
    git(cwd, "add", "m.ts");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "m");
    expect((await main.call("edit", { input: "[m.ts#ABCD]\nCUT 1.=1" }))?.reason).toContain("gate marker");
    expect(await main.call("git_finalize")).toBeUndefined();
    expect(await main.call("write", { path: "local://note.md" })).toBeUndefined();
    // already-gated uncommitted code stops further code edits
    writeFileSync(join(cwd, "a.ts"), lines(60));
    expect((await main.call("write", { path: "a.ts", content: "x" }))?.block).toBe(true);
    // (d) strict and off keep their meaning
    await main.command("strict");
    expect((await main.call("write", { path: "README.md", content: "x" }))?.block).toBe(true);
    await main.command("off");
    expect(await main.call("write", { path: "c.ts", content: lines(90) })).toBeUndefined();
    await main.command("small");
    expect(main.notices.at(-1)).toBe("Thin Main is SMALL for this session.");
    process.env.OMP_THIN_MAIN = "off";
    const fresh = harness(cwd, await SessionManager.open(join(dir, "fresh.jsonl"), dir, undefined, { initialCwd: cwd }));
    expect(await fresh.call("write", { path: "c.ts", content: lines(90) })).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SMALL ignores hashline patch wrappers without changing target or line checks", async () => {
  const cwd = join(testAgentDir, "work");
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  const main = harness(cwd, await SessionManager.open(join(testAgentDir, "main.jsonl"), testAgentDir, undefined, { initialCwd: cwd }));
  const edit = (input: string) => main.call("edit", { input });
  const wrap = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
  const readme = "[README.md#ABCD]\nPUT 1.=1:\n+Hello";
  const code = (count: number) => `[a.ts#ABCD]\nPUT >1:\n${lines(count).trimEnd().replace(/^/gm, "+")}`;
  writeFileSync(join(cwd, "a.ts"), "// existing\n");
  git(cwd, "add", "a.ts");
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");

  expect(await edit(wrap(readme))).toBeUndefined();
  expect(await edit(wrap(code(49)))).toBeUndefined();
  expect((await edit(wrap(code(50))))?.reason).toContain("50 changed gated lines");
  expect((await edit(wrap("[a.ts#ABCD]\nPUT >1:\n+const k = process.kill(1);")))?.reason).toContain("gate marker");
  expect((await edit(wrap(`*** Begin Patch unexpected\n${readme}`)))?.reason).toContain("The edit target path could not be determined");
  expect(await edit(readme)).toBeUndefined();
  expect(await edit(code(49))).toBeUndefined();
  expect((await edit(code(50)))?.reason).toContain("50 changed gated lines");
});

test("SMALL outside a Git worktree allows docs but refuses code writes", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-small-nogit-")));
  try {
    const main = harness(dir, await SessionManager.open(join(dir, "main.jsonl"), dir, undefined, { initialCwd: dir }));
    expect(await main.call("write", { path: "note.md", content: "x" })).toBeUndefined();
    expect((await main.call("write", { path: "a.ts", content: "x" }))?.block).toBe(true);
    // A publication candidate exports GIT_DIR; the probes must still locate the repository from cwd only.
    // The candidate run also uses a Korean git locale, whose "not a git repository" text the guard must not depend on.
    const prior = process.env.GIT_DIR;
    const locale = { LC_ALL: process.env.LC_ALL, LANGUAGE: process.env.LANGUAGE };
    process.env.GIT_DIR = ".git";
    process.env.LC_ALL = "ko_KR.UTF-8";
    process.env.LANGUAGE = "ko";
    try {
      expect(await main.call("write", { path: "note.md", content: "x" })).toBeUndefined();
      expect((await main.call("write", { path: "a.ts", content: "x" }))?.reason).toContain("outside a readable Git worktree");
    } finally {
      if (prior === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prior;
      for (const [name, value] of Object.entries(locale)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SMALL refuses shell sinks inside the worktree (R1-ANT-1, R1-OAI-1) and keeps outside sinks and read-only commands", async () => {
  const quote = (path: string) => JSON.stringify(path.split("\\").join("/"));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-small-sink-")));
  try {
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    const main = harness(cwd, await SessionManager.open(join(dir, "main.jsonl"), dir, undefined, { initialCwd: cwd }));
    const external = quote(join(dir, "outside.log"));
    for (const command of ["echo x > out.log", "printf x | tee verification.log", "echo x >> notes.txt", "echo x >| a.log", `echo x > ${quote(join(cwd, "abs.log"))}`, "echo x > ../work/back.log", "echo x > $HOME/x", "touch a.ts", `bun test x | tee ${external}`]) {
      expect(await main.call("bash", { command })).toMatchObject({ block: true, reason: expect.stringContaining("Dispatch a Maker") });
    }
    const posix = process.platform === "win32" ? [] : ["echo x > /tmp/thin-small-sink.txt"];
    for (const command of [`echo x > ${external}`, ...posix, "git status 2>&1 >/dev/null", "bun test x", "git diff --stat"]) {
      expect(await main.call("bash", { command })).toBeUndefined();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SMALL admits worktree-neutral Git in a literal temp recipe", async () => {
  const cwd = join(testAgentDir, "repo");
  mkdirSync(cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_ALLOW_PROTOCOL: "file" };
  for (const key of Object.keys(env)) {
    if (key === "BASH_ENV" || key === "ENV" || key.startsWith("BASH_FUNC_") || (key.startsWith("GIT_") && key !== "GIT_ALLOW_PROTOCOL")) delete env[key];
  }
  const fixtureGit = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env });
  expect(fixtureGit("init", "-q").exitCode).toBe(0);
  expect(fixtureGit("remote", "add", "origin", cwd).exitCode).toBe(0);
  mkdirSync(join(cwd, "mirror.git"));
  expect(fixtureGit("init", "--bare", "-q", "mirror.git").exitCode).toBe(0);
  expect(fixtureGit("config", "remote.mirror.git.fetch", "+refs/heads/*:refs/remotes/mirror/*").exitCode).toBe(0);
  const main = harness(cwd, await SessionManager.open(join(testAgentDir, "main.jsonl"), testAgentDir, undefined, { initialCwd: cwd }));
  const run = (command: string) => main.call("bash", { command });
  const temp = JSON.stringify(join(testAgentDir, "egoclean.ts").replaceAll("\\", "/"));
  const recipe = `cat <<'EOF' > ${temp}\nconst value = "$quoted";\nEOF\ncat ${temp} | head -n 1 && git fetch -q origin`;
  expect(await run(recipe)).toBeUndefined();
  const redirectFirst = (path: string, redirect = ">") => `cat ${redirect} ${path} <<'EOF'\nconst value = "$quoted";\nEOF`;
  for (const path of [temp, ...(process.platform === "win32" ? [] : ["/tmp/egoclean.ts"])]) {
    expect(await run(redirectFirst(path))).toBeUndefined();
    expect(await run(`${redirectFirst(path)}\ngit fetch -q origin`)).toBeUndefined();
    expect(await run(redirectFirst(path, ">>"))).toBeUndefined();
  }
  expect(await run(redirectFirst("repo-write.ts"))).toMatchObject({ block: true });
  expect(await run(redirectFirst(temp).replace("'EOF'", "EOF"))).toMatchObject({ block: true });
  expect(await run(redirectFirst(temp).replace(" <<", " > repo-write.ts <<"))).toMatchObject({ block: true });
  expect(await run(`cat > ${temp} <<'EOF'\nEOF\r\nplain data\nEOF`)).toBeUndefined();
  for (const command of ["bun test x && git status", "git log --oneline | grep fix", "git log --author=me", "cd sub && git log"]) {
    expect(await run(command)).toBeUndefined();
  }
  for (const command of [
    "git fetch -q origin", "git ls-remote --heads origin", "git log -1 --oneline", "git status --short",
    "git show --stat HEAD", "git diff --stat", "git -C . rev-parse --show-toplevel",
    "git --no-pager log -3", "git -C . --no-pager log", "git --no-pager -C . log",
    "git fetch https://example.test/org/repo.git --quiet main", "git fetch ssh://git@example.test:2222/repo --tags",
    "git fetch git@example.test:org/repo.git --no-tags", "git fetch origin --prune main",
    "git fetch 'git@[2001:db8::1]:org/repo.git' --quiet",
  ]) {
    expect(await run(command)).toBeUndefined();
    expect(await run(`printf x | tee ${temp} && ${command}`)).toBeUndefined();
  }
  for (const command of [
    "git commit -m x", "git checkout main", "git reset --hard", "git stash",
    "git branch -a", "git grep fix", "git blame x",
    "git status && env git branch -D x", "command git branch -a", "nice git branch -a", "time git branch -a",
    "GIT_OPTIONAL_LOCKS=0 git branch -a", "/usr/bin/git branch -a", "g'i't branch -a",
    "git -c alias.x=status x", "git --git-dir=.git status", "git --work-tree=. status", "git --exec-path=/tmp status",
    "git fetch --upload-pack=bad origin", "git fetch -u origin", "git fetch --update-head-ok origin",
    "git fetch --recurse-submodules origin", "git fetch origin HEAD:refs/heads/main", "git ls-remote --upload-pack=bad origin",
    "git fetch https://example.test/repo HEAD:main", "git fetch origin git@example.test:branch",
    "git fetch ext::sh", "git fetch fd::1", "git fetch file:///tmp/repo", "git fetch ./repo",
    "git fetch user@host::repo", "git fetch https://example.test/repo --upload-pack=bad", "git fetch main:main",
    "git fetch mirror.git", "git fetch origin tag v1", "git -C mirror.git fetch origin",
    "git -C mirror.git/.. fetch origin", "cd mirror.git && git fetch origin",
    "builtin cd mirror.git && git fetch origin", "command cd mirror.git && git fetch origin",
    "git log --output=out", "git show -o out", "git diff --ext-diff", "git diff --textconv", "git diff --no-index a b",
  ]) {
    expect(await run(command)).toMatchObject({ block: true });
    expect(await run(`printf x | tee ${temp} && ${command}`)).toMatchObject({ block: true });
  }
  expect(await main.call("bash", { cwd: join(cwd, "mirror.git"), command: "git fetch origin" })).toMatchObject({ block: true });
  if (process.platform !== "win32") {
    expect(fixtureGit("-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "base").exitCode).toBe(0);
    appendFileSync(join(cwd, ".git", "info", "exclude"), "\n/mirror.git/\n");
    const localRecipe = `${redirectFirst(temp)}\ncat ${temp} | head -n 1 && git fetch origin -q`;
    expect(await run(localRecipe)).toBeUndefined();
    expect(Bun.spawnSync(["bash", "-c", localRecipe], { cwd, env }).exitCode).toBe(0);
    expect(readFileSync(JSON.parse(temp), "utf8")).toBe('const value = "$quoted";\n');
    const status = fixtureGit("status", "--porcelain");
    expect(status.exitCode).toBe(0);
    expect(status.stdout.toString()).toBe("");
  }
  expect(await run(recipe.replace(temp, "repo-write.ts"))).toMatchObject({ block: true });
  expect(await run(recipe.replace("'EOF'", "EOF"))).toMatchObject({ block: true });
});


test("SMALL accepts only literal temp evidence destinations in shell and eval", async () => {
  const root = realpathSync(testAgentDir);
  const cwd = `${root.replaceAll("\\", "/")}/repo`, scratch = `${root.replaceAll("\\", "/")}/vo-probe`;
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  mkdirSync(scratch);
  symlinkSync(cwd, join(scratch, "repo-link"), "junction");
  const main = harness(cwd, await SessionManager.open(join(root, "main.jsonl"), root, undefined, { initialCwd: cwd }));
  const x = `${scratch}/sessions/proj`, a = `${x}/sample.jsonl`, b = `${x}/copy.jsonl`;
  const q = (path: string) => JSON.stringify(path);
  const tempHint = process.platform === "win32" ? "literal drive-absolute path" : "literal /tmp path";
  const report = `mkdir -p ${q(x)} && truncate -s 300M ${q(a)} && touch -d '2026-12-01 12:00 UTC' ${q(a)} && printf '%s\\n' '{"type":"message","value":"a>b;c"}' > ${q(a)} && : > ${q(`${scratch}/ledger.jsonl`)}; ls -lh ${q(a)}; which strace`;
  const copyFrom = `${scratch}/from.jsonl`, copyTo = `${scratch}/to.jsonl`;
  writeFileSync(copyFrom, "first");
  for (const command of [
    report,
    `mkdir -p ${q(`${scratch}/literal`)} && truncate --size=32 ${q(`${scratch}/literal/data`)} && touch --date='yesterday' ${q(`${scratch}/literal/data`)}`,
    `cp ${q(copyFrom)} ${q(copyTo)} && mv ${q(copyTo)} ${q(copyFrom)} && rm -f ${q(copyFrom)}`,
    `cat /home/user/read-only.jsonl > ${q(`${scratch}/quoted file`)}`,
    `printf '%s' x | tee -a -- ${q(a)} ${q(b)}`,
  ]) expect(await main.call("bash", { command })).toBeUndefined();
  for (const path of [x, a, b, copyTo, `${scratch}/ledger.jsonl`, `${scratch}/quoted file`, `${scratch}/literal`]) {
    expect(existsSync(path)).toBe(false);
  }
  expect(readFileSync(copyFrom, "utf8")).toBe("first");
  for (const command of [
    'D=$(mktemp -d /tmp/vo-probe.XXXXXX); mkdir -p "$D/proj" && : > "$D/ledger.jsonl"',
    'truncate -s 300M "$S/proj/probe.jsonl"', ": > /tmp/../home/user/repo/x",
    `${report}; : > ${cwd}/repo-write.txt`, `cp ${a} ${cwd}/repo-write.txt`, `mv ${cwd}/repo-write.txt ${a}`,
    `: > ${scratch}/repo-link/escape`, `printf x | tee ${scratch}/repo-link/escape`,
    `: > ${scratch}/n.txt>${cwd}/repo-write.txt`, `: > ${scratch}/*`,
    `ls ${scratch} | xargs rm > ${a}`, `find ${scratch} -delete`, `unknown-writer ${cwd} > ${a}`,
    `rm /dev/null`, `: <> ${cwd}/repo-write.txt`, `: >& ${cwd}/repo-write.txt`, ": >&12-not-a-fd",
    `bun test --update-snapshots | tee ${a}`, `: > ${a}; bun test evidence.test.ts; : > ${b}`,
    `truncate -s * ${a}`, `touch -d ? ${a}`, `mkdir ${scratch}/newdir && mv ${scratch}/newdir ${scratch}/moved`,
    `rm ${copyFrom} && mkdir -p ${copyFrom}/child && mv ${copyFrom} ${copyTo}`,
    `printf '%n' 'PATH' > ${a}`,
  ]) expect(await main.call("bash", { command })).toMatchObject({ block: true, reason: expect.stringContaining(tempHint) });
  const alias = `${root.replaceAll("\\", "/")}/literal-temp-alias`;
  symlinkSync(scratch, alias, "junction");
  const tempKeys = ["TMPDIR", "TMP", "TEMP"];
  const saved = tempKeys.map((key) => process.env[key]);
  try {
    for (const key of tempKeys) process.env[key] = alias;
    expect(await main.call("bash", { command: `: > ${q(`${alias}/proof.txt`)}` })).toBeUndefined();
    expect(await main.call("bash", { command: `rm ${q(copyFrom)} && mkdir -p ${q(`${alias}/from.jsonl/child`)} && mv ${q(copyFrom)} ${q(copyTo)}` })).toMatchObject({ block: true });
    if (process.platform === "win32") {
      expect(await main.call("bash", { command: `: > ${q(`${alias.replace("literal-temp-alias", "LITERAL-TEMP-ALIAS")}/proof.txt`)}` })).toMatchObject({ block: true });
    }
  } finally {
    for (const [index, key] of tempKeys.entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
  }
  for (const [language, code] of [
    ["js", `await Bun.write(${JSON.stringify(a)}, "literal")`],
    ["js", `await write(${JSON.stringify(a)}, "literal")`],
    ["js", `await tool.write({path: ${JSON.stringify(a)}, content: "literal"})`],
    ["py", `Path(${JSON.stringify(a)}).write_text("literal")`],
  ]) expect(await main.call("eval", { language, code })).toBeUndefined();
  for (const code of ['await Bun.write(destination, "literal")', `await Bun.write("${scratch}/repo-link/escape", "literal")`,
    `await Bun.write("${a}", "literal"); await Bun.write("${cwd}/write", "bad")`, 'write(destination, "literal")']) {
    expect(await main.call("eval", { language: "js", code })).toMatchObject({ block: true, reason: expect.stringContaining(tempHint) });
  }
  await main.command("strict");
  expect(await main.call("bash", { command: report })).toMatchObject({ block: true });
  expect(await main.call("eval", { language: "js", code: `await Bun.write("${a}", "literal")` })).toMatchObject({ block: true });
});

test.each([
  ["keeps directory creation separate from file transfers", true],
  ["rejects a transfer from an absent source", false],
] as const)("SMALL %s", async (_title, createsDirectory) => {
  const root = realpathSync(testAgentDir);
  const main = harness(root, await SessionManager.open(join(root, "main.jsonl"), root, undefined, { initialCwd: root }));
  const q = (name: string) => JSON.stringify(join(root, name).replaceAll("\\", "/"));
  const transfer = `cp ${q("source.txt")} ${q("copy.txt")}`;
  if (createsDirectory) writeFileSync(join(root, "source.txt"), "evidence");
  const command = createsDirectory ? `mkdir ${q("new-dir")} && ${transfer}` : transfer;
  expect(await main.call("bash", { command })).toMatchObject({ block: true });
  if (createsDirectory) expect(await main.call("bash", { command: transfer })).toBeUndefined();
});

test("SMALL rechecks a bridged write after its temp target changes", async () => {
  const root = realpathSync(testAgentDir);
  const main = harness(root, await SessionManager.open(join(root, "main.jsonl"), root, undefined, { initialCwd: root }));
  const scratch = join(root, "scratch"), other = join(root, "other");
  mkdirSync(scratch);
  mkdirSync(other);
  const path = join(scratch, "evidence.ts").replaceAll("\\", "/");
  const input = { path, content: "evidence" };
  expect(await main.call("eval", { language: "js", code: `await tool.write({path: ${JSON.stringify(path)}, content: "evidence"})` })).toBeUndefined();
  expect(await main.call("write", input, "mock-call")).toBeUndefined();
  symlinkSync(other, path, "junction");
  expect(await main.call("write", input, "mock-call")).toMatchObject({ block: true });
});

test("SMALL runs a literal temp write through a real SDK eval bridge", async () => {
  const cwd = join(testAgentDir, "eval-work");
  const path = join(testAgentDir, "eval-evidence.txt");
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

test("SMALL doc allowance needs a realpath inside the worktree (R1-OAI-3)", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-small-doc-")));
  try {
    const cwd = join(dir, "work");
    const other = join(dir, "other");
    mkdirSync(cwd);
    mkdirSync(other);
    git(cwd, "init", "-q");
    git(other, "init", "-q");
    symlinkSync(other, join(cwd, "notes"));
    appendFileSync(join(cwd, ".git", "info", "exclude"), "notes\n");
    const main = harness(cwd, await SessionManager.open(join(dir, "main.jsonl"), dir, undefined, { initialCwd: cwd }));
    expect(await main.call("write", { path: "HANDOFF.md", content: "x" })).toBeUndefined();
    const aliased = join(dir, "repo-alias");
    symlinkSync(cwd, aliased, "junction");
    const aliasMain = harness(aliased, await SessionManager.open(join(dir, "alias.jsonl"), dir, undefined, { initialCwd: aliased }));
    expect(await aliasMain.call("write", { path: "HANDOFF.md", content: "x" })).toBeUndefined();
    for (const path of ["notes/HANDOFF.md", "../other/README.md"]) {
      expect(await main.call("write", { path, content: "x" })).toMatchObject({ block: true, reason: expect.stringContaining("outside the repository worktree") });
    }
    expect(await main.call("edit", { input: "[../other/README.md#ABCD]\nPUT 1.=1:\n+x" })).toMatchObject({ block: true });
    const scratch = join(dir, "egoclean.ts").replaceAll("\\", "/");
    expect(await main.call("write", { path: scratch, content: lines(80) })).toBeUndefined();
    writeFileSync(scratch, "x");
    expect(await main.call("edit", { input: `[${scratch}#ABCD]\nPUT 1.=1:\n+y` })).toBeUndefined();
    expect(await main.call("edit", { input: `[${scratch}#ABCD]\nMV ${join(cwd, "escaped.ts")}` })).toMatchObject({ block: true });
    symlinkSync(scratch, join(dir, "link"));
    linkSync(scratch, join(dir, "hardlink"));
    for (const path of [join(dir, "link"), join(dir, "hardlink"), scratch, dir, join(other, "README.md")]) {
      expect(await main.call("write", { path, content: "x" })).toMatchObject({ block: true });
      expect(await main.call("edit", { input: `[${path}#ABCD]\nPUT 1.=1:\n+x` })).toMatchObject({ block: true });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SMALL refuses a Main edit of .finalize-checks.json (R1-ANT-2) and charges a rewrite of a dirty file conservatively (R1-OAI-2)", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-small-gate-")));
  try {
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    const main = harness(cwd, await SessionManager.open(join(dir, "main.jsonl"), dir, undefined, { initialCwd: cwd }));
    expect(await main.call("write", { path: ".finalize-checks.json", content: "{}\n" })).toMatchObject({ block: true, reason: expect.stringContaining("root check configuration") });
    expect(await main.call("edit", { input: "[.finalize-checks.json#ABCD]\nPUT 1.=1:\n+{}" })).toMatchObject({ block: true });
    // 17 dirty lines rewritten with 17 different ones: dirty diff 17 + removed 17 + added 17 = 51.
    writeFileSync(join(cwd, "d.ts"), lines(17));
    expect((await main.call("write", { path: "d.ts", content: lines(17, 100) }))?.reason).toContain("51 changed gated lines");
    // A same-size rewrite that stays within the limit is allowed.
    expect(await main.call("write", { path: "d.ts", content: lines(5, 100) })).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.each(["strict", "small"])("%s: Main may clear throwaway files in a temp root outside any worktree, but not repo files or links into one", async (level) => {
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
    await main.command(level);
    const blocked = (command: string) => main.call("bash", { command });
    if (level === "strict") expect(await blocked(`rm -f ${scratch}/probe*`)).toBeUndefined();
    else expect(await blocked(`rm -f ${scratch}/probe*`)).toMatchObject({ block: true });
    expect(await blocked(`rm ${scratch}/probe.out`)).toBeUndefined();
    expect(await blocked(`touch ${scratch}/new.txt && rm ${scratch}/new.txt`)).toBeUndefined();
    expect(await blocked(`printf x > ${scratch}/note.txt`)).toBeUndefined();
    expect(await blocked(`printf x | tee ${scratch}/note.txt`)).toBeUndefined();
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

test("routing rules keep small work with Main and do not send it to a Maker", () => {
  const rules = join(import.meta.dir, "..", "..", "rules");
  const workflow = readFileSync(join(rules, "agent-workflow.md"), "utf8");
  const guard = readFileSync(join(rules, "task-guard.md"), "utf8");
  for (const text of [workflow, guard]) expect(text).not.toContain("작은 일도 Maker에게 맡긴다");
  expect(workflow).toContain("Main 직접 처리 기준을 넘는 일은 Maker에게 맡긴다");
  expect(guard).toContain("Main 직접 처리 기준 안의 작은 작업은 Main이 직접 하고");
  expect(guard).not.toContain("- Maker 수는 Main이 판단해 정한다. 한도는 천장이지 목표가 아니고 남은 자리는 발주 근거가 아니다. 작은 작업과");
});

test("SMALL refuses draft outside a Git worktree", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-draft-nogit-")));
  try {
    const manager = await SessionManager.open(join(dir, "main.jsonl"), dir, undefined, { initialCwd: dir });
    const main = harness(dir, manager);
    await main.command("small");
    expect((await main.call("draft", { output: "report.md" }))?.block).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SMALL draft judges a worktree whose directory name ends in a space", async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "thin-draft-space-")));
  const repo = join(parent, "repo ");
  const sibling = join(parent, "repo");
  try {
    try { mkdirSync(repo); } catch { return; } // filesystem refuses trailing-space names
    mkdirSync(sibling);
    git(repo, "init", "-q");
    const manager = await SessionManager.open(join(parent, "main.jsonl"), repo, undefined, { initialCwd: repo });
    const main = harness(repo, manager);
    await main.command("small");
    expect(await main.call("draft", { output: join(repo, "r.md") })).toBeUndefined();
    expect((await main.call("draft", { output: join(sibling, "r.md") }))?.reason).toContain("outside the repository worktree");
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
