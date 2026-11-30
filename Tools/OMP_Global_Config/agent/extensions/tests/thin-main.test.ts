import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type ToolResultMessage } from "@oh-my-pi/pi-ai";
import { AuthStorage, ModelRegistry, SessionManager, Settings, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { runSubagentRunRequest, subagentRunRequest } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { executeCrossReview, type CrossReviewParams } from "../cross-review";
import thinMain from "../thin-main";
import { runReview, spawnExec } from "../lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function harness(cwd: string, manager: SessionManager, maker = false) {
  let command!: (args: string, ctx: ExtensionContext) => Promise<void>;
  let hook!: (event: unknown, ctx: ExtensionContext) => Promise<{ block?: boolean; reason?: string; input?: Record<string, unknown> } | undefined>;
  let resultHook!: (event: unknown, ctx: ExtensionContext) => { content: { text: string }[]; isError: boolean } | undefined;
  let inputHook!: (event: unknown, ctx: ExtensionContext) => Promise<{ action: string } | undefined>;
  const notices: string[] = [];
  const ctx = {
    cwd, sessionManager: manager, agent: maker ? { kind: "sub", name: "maker", parentId: "Main" } : { kind: "main", name: "main" },
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionContext;
  thinMain({
    registerCommand: (_name: string, value: { handler: typeof command }) => { command = value.handler; },
    on: (name: string, callback: never) => {
      if (name === "tool_call") hook = callback;
      if (name === "tool_result") resultHook = callback;
      if (name === "input") inputHook = callback;
    },
    appendEntry: (type: string, data: unknown) => { manager.appendCustomEntry(type, data); },
  } as unknown as ExtensionAPI);
  return {
    notices, command: (args: string) => command(args, ctx),
    input: (text: string, source = "rpc") => inputHook({ text, source }, ctx),
    async call(toolName: string, input: unknown = {}) {
      const event = { toolName, toolCallId: "mock-call", input };
      const result = await hook(event, ctx);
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

test("an unreadable parent transcript does not enable Thin Main by default", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-parent-")));
  try {
    const child = await SessionManager.open(join(dir, "child.jsonl"), dir, undefined, { initialCwd: dir, parentSession: dir });
    const maker = harness(dir, child, true);
    expect(await maker.call("read")).toBeUndefined();
    expect(await maker.call("read")).toBeUndefined();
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

test("Maker gates its own current bytes, inherits parent mode, and accepts an actual review record", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "thin-maker-")));
  const previousLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  try {
    const cwd = join(dir, "work"), parentFile = join(dir, "main.jsonl"), childFile = join(dir, "maker.jsonl");
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    const parent = await SessionManager.open(parentFile, dir, undefined, { initialCwd: cwd });
    await harness(cwd, parent).command("on");
    await parent.ensureOnDisk();
    const child = await SessionManager.open(childFile, dir, undefined, { initialCwd: cwd, parentSession: parentFile });
    child.appendMessage({ role: "user", content: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Own change\nOWNED_PATHS: owned.ts,preexisting.ts", attribution: "agent", timestamp: Date.now() });
    const ledger = join(dir, "ledger.jsonl");
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    writeFileSync(join(cwd, "preexisting.ts"), lines(55));
    const maker = harness(cwd, child, true);
    expect(await maker.call("read")).toBeUndefined();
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
    expect((await maker.call("yield", { data: {} }))?.reason).toContain("Completion requires a cross_review chain");
  } finally {
    if (previousLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = previousLedger;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused terminal yield reaches the Maker, which reviews and then yields through core", async () => {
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
    process.env.OMP_THIN_MAIN = "1";
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    const modelId = "claude-thin-yield-fixture";
    const finalData = { outcome: "reviewed" };
    const calls = [
      ["write", { path: "owned.ts", content: lines(50) }],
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
    expect({ turns: turn, exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ turns: 4, exitCode: 0 });
    expect(seen.get("call-2")).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining('[Thin Main] Completion requires a cross_review chain for the current content. Run cross_review with action:"review", files:["owned.ts"]') }],
    });
    expect(seen.get("call-2")?.content[0]).not.toMatchObject({ text: expect.stringContaining("unsupported root field") });
    expect(seen.get("call-3")).toMatchObject({ content: [{ type: "text", text: expect.stringContaining('"passable":true') }] });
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
