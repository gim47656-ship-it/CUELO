/** 실제 코어 세션의 끝 이벤트로 실패 판정과 폰 알림을 확인한다. 모델 응답(streamFn)과 알림 발송만 대역이다. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, createAssistantMessageEventStream, type AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type AgentSession, ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { startPushWakes } from "../push-wakes";
import { getRpcSession, startNewRpcSession, startRpcSession } from "../rpc-manager";
import type { ExtensionUiContextLike } from "../omp-types";
import { runEndingOf, type AgentEvent } from "./events";
import { notifyRunningChange, subscribeRunningChange } from "./registry";

// The first session of a process loads every tool, which takes seconds on a busy machine.
setDefaultTimeout(60_000);

const model = getBundledModel("anthropic", "claude-sonnet-5-5")!;
const root = mkdtempSync(join(tmpdir(), "cuelo-run-end-"));
const agentDir = join(root, "agent");
const previous = { agentDir: getAgentDir(), runtime: globalThis.__ompRuntimePromise, sessions: globalThis.__ompSessions, update: process.env.CUELO_EXTERNAL_UPDATE_ROOT };
const MARKER = "marker";
let authStorage: AuthStorage;

beforeAll(async () => {
  for (const path of [agentDir, join(root, "project"), join(root, "update")]) mkdirSync(path);
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = join(root, "update");
  setAgentDir(agentDir);
  authStorage = await AuthStorage.create(join(agentDir, "agent.db"));
  authStorage.keys.setRuntime("anthropic", "fixture-key-no-network");
  const settings = Settings.isolated({
    "memory.backend": "off", "tools.commands": false, "skills.enabled": false, "includeWorkspaceTree": false, "retry.baseDelayMs": 1,
  });
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings, authStorage, modelRegistry: new ModelRegistry(authStorage, join(agentDir, "models.yml")) });
  globalThis.__ompSessions = new Map();
});

afterAll(async () => {
  for (const session of globalThis.__ompSessions?.values() ?? []) await session.shutdown("test");
  globalThis.__ompRuntimePromise = previous.runtime;
  globalThis.__ompSessions = previous.sessions;
  authStorage.close();
  setAgentDir(previous.agentDir);
  if (previous.update === undefined) delete process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  else process.env.CUELO_EXTERNAL_UPDATE_ROOT = previous.update;
  rmSync(root, { recursive: true, force: true });
});

const text = { type: "text" as const, text: "fixture reply" };
const call = { type: "toolCall" as const, id: "call-1", name: "no_such_tool", arguments: {} };

function answer(stopReason: AssistantMessage["stopReason"], content: AssistantMessage["content"] = [text], errorMessage?: string): AssistantMessage {
  return {
    role: "assistant", content, api: model.api, provider: model.provider, model: model.id, stopReason, timestamp: Date.now(),
    ...(errorMessage && { errorMessage }),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

interface RunOptions {
  /** Refuse every request after the first through the gate the core's cost cap uses. */
  capped?: boolean;
  /** Who aborts the run, once a "hang" answer or a tool has started: the user's stop, or something calling the core itself. */
  abort?: "user" | "core";
  /** Leave a message for the run while its first answer is being made. */
  queued?: "steer" | "follow_up";
  /** Send another prompt once the first run is over. */
  resumed?: boolean;
  restoreAt?: number;
}

/** Runs one prompt. The model gives `answers` in order, the last one repeating; "hang" never ends by itself. */
async function run(answers: (AssistantMessage | "hang")[], { capped, abort, queued, resumed, restoreAt }: RunOptions = {}) {
  const { session, realSessionId } = await startNewRpcSession(undefined, join(root, "project"));
  const agent = session.inner.agent as unknown as Agent;
  const wakes: string[] = [];
  const flushed = Promise.withResolvers<void>();
  const stopWakes = startPushWakes({
    settleMs: 20, intervalMs: 0, retryMs: [], send: async (id, kind) => {
      if (id === realSessionId) wakes.push(kind);
      else if (id === MARKER) flushed.resolve();
    },
  });
  const abortRun = () => setTimeout(() => {
    if (abort === "user") void session.send({ type: "abort" });
    else agent.abort("internal");
  });
  const ends: AgentEvent[] = [];
  let requests = 0;
  let promptDone = false;
  const over = Promise.withResolvers<void>();
  const checkOver = () => {
    if (!promptDone || session.isRunning()) return;
    if (!resumed) return over.resolve();
    promptDone = resumed = false;
    setTimeout(() => void session.send({ type: "prompt", message: "go on" }));
  };
  const stopWatching = subscribeRunningChange(checkOver);
  session.onEvent((event) => {
    if (event.type === "agent_end") ends.push(event);
    if (event.type === "prompt_done") promptDone = true;
    if (abort && event.type === "tool_execution_start") abortRun();
  });
  if (capped) agent.addBeforeModelCall(() => requests > 0 ? { stop: true, reason: "cost cap" } : undefined);
  let sawInput = false;
  let sawTool = false;
  agent.streamFn = (_model, context, options) => {
    const tail = context.messages.at(-1);
    if (tail?.role === "user" && JSON.stringify(tail.content).includes("new direction")) sawInput = true;
    if (tail?.role === "toolResult" && !tail.isError && JSON.stringify(tail.content).includes("real-tool-ok")) sawTool = true;
    const next = answers[Math.min(requests++, answers.length - 1)];
    if (restoreAt === requests) session.restoreDrainQueue({ steering: [{
      role: "custom", customType: "skill-prompt", display: true, attribution: "user", content: "new direction", timestamp: Date.now(),
    }] });
    const sent = queued && requests === 1 ? session.send({ type: queued, message: "and this" }) : Promise.resolve();
    const stream = createAssistantMessageEventStream();
    if (next === "hang") {
      stream.push({ type: "start", partial: answer("stop") });
      options?.signal?.addEventListener("abort", () => stream.push({ type: "error", reason: "aborted", error: answer("aborted") }));
      // A stop cancels a message still on its way into the queue.
      if (abort) void sent.then(abortRun);
    } else if (next.stopReason === "error" || next.stopReason === "aborted") {
      stream.push({ type: "error", reason: next.stopReason, error: { ...next, timestamp: Date.now() } });
    } else {
      stream.push({ type: "done", reason: next.stopReason, message: { ...next, timestamp: Date.now() } });
    }
    return stream;
  };
  try {
    await session.send({ type: "prompt", message: "work" });
    await over.promise;
    // A wake for a session that finishes after this one is sent after every wake this one is due.
    for (const running of [true, false]) {
      globalThis.__ompSessions!.set(MARKER, {
        sessionId: MARKER, isAlive: () => true, isRunning: () => running, isWaitingForUser: () => false, runEnding: null, getPendingUiRequests: () => [],
      } as never);
      notifyRunningChange();
    }
    await flushed.promise;
    return {
      sawInput, sawTool,
      wakes, requests, runEnding: session.runEnding, endings: ends.map(runEndingOf),
      lastRole: (ends.at(-1)?.messages as { role: string }[]).at(-1)?.role,
    };
  } finally {
    globalThis.__ompSessions!.delete(MARKER);
    stopWatching();
    stopWakes();
    await session.shutdown("test");
  }
}

const finished = { runEnding: null, wakes: ["finished"] };
const failed = { runEnding: "failed", wakes: ["error"] };
const stopped = { runEnding: "stopped", wakes: [] };

test("a run that ends with an answer is finished, also after a tool step or a retried error", async () => {
  expect(await run([answer("stop")])).toMatchObject({ endings: [null], ...finished });
  expect(await run([answer("toolUse", [call]), answer("stop")])).toMatchObject({ requests: 2, endings: [null], ...finished });
  expect(await run([answer("error", [], "overloaded_error: Overloaded"), answer("stop")])).toMatchObject({ requests: 2, endings: [null], ...finished });
});

test("a run whose last answer was cut off or failed is a failure, also when it still asked for a tool", async () => {
  expect(await run([answer("length")])).toMatchObject({ requests: 1, ...failed });
  expect(await run([answer("length", [text, call])])).toMatchObject({ requests: 4, lastRole: "toolResult", ...failed });
  expect(await run([answer("error", [], "invalid_request_error: bad request")])).toMatchObject({ requests: 1, ...failed });
  expect(await run([answer("error", [text, call], "invalid_request_error: bad request")])).toMatchObject(failed);
  expect(await run([answer("toolUse", [call]), answer("length")])).toMatchObject({ requests: 2, ...failed });
});

test("a batch of cut calls spends one continuation, and a final answer can use the third retry", async () => {
  const cut = answer("length", [call, { ...call, id: "another" }]);
  expect(await run([cut, cut, cut, answer("stop")])).toMatchObject({ requests: 4, ...finished });
  expect(await run([cut, cut, cut, cut, answer("stop")])).toMatchObject({ requests: 4, ...failed });
});

test("executed tools, queued user input and a new run each reopen the cutoff budget", async () => {
  const cut = answer("length", [text, call]);
  const stop = answer("stop");
  writeFileSync(join(root, "project", "progress.txt"), "real-tool-ok");
  const read = answer("toolUse", [{ ...call, id: "read-1", name: "read", arguments: { path: "progress.txt" } }]);
  expect(await run([cut, cut, cut, read, cut, cut, cut, stop])).toMatchObject({ requests: 8, sawTool: true, ...finished });
  expect(await run([cut, cut, cut, cut, cut, cut, stop], { restoreAt: 3 })).toMatchObject({ requests: 7, sawInput: true, ...finished });
  expect(await run([cut, cut, cut, cut, stop], { resumed: true })).toMatchObject({ requests: 5, endings: ["failed", null], runEnding: null });
});

test("duplicate inbox submissions share formatting and cannot reopen a closed session", async () => {
  const { session } = await startNewRpcSession(undefined, join(root, "project"));
  const ready = Promise.withResolvers<ExtensionUiContextLike>();
  session.bindToolUiContext(ui => ready.resolve(ui));
  const ui = await ready.promise;
  if (!ui.postInboxForm) throw new Error("Missing inbox action");
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const events: AgentEvent[] = [];
  let formats = 0;
  const off = session.onEvent(event => events.push(event));
  try {
    await ui.postInboxForm('<form><label>Color<input name="color" value="blue"></label></form>', "color", async () => {
      formats++;
      entered.resolve();
      await finish.promise;
      return [{ type: "text", text: "blue" }];
    });
    const [id] = session.getPendingExtensionUiIds();
    const reply = { type: "extension_ui_response", id, value: '{"color":"blue"}' };
    const first = session.send(reply);
    await entered.promise;
    const second = session.send(reply);
    expect(session.isWaitingForUser()).toBe(false);
    await session.shutdown("closed-during-inbox-format");
    finish.resolve();
    const responses = await Promise.allSettled([first, second]);
    expect(responses.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(formats).toBe(1);
    expect(events.filter(e => e.type === "extension_ui_closed" && e.id === id)).toHaveLength(1);
    expect(events.some(e => e.type === "agent_start")).toBe(false);
    expect(session.getPendingExtensionUiIds()).toEqual([]);
  } finally {
    finish.resolve();
    off();
    await session.shutdown("test");
  }
});

test("a restored plan requires explicit approval, even after replay and a stale reply", async () => {
  const cwd = join(root, "project");
  const first = await startNewRpcSession(undefined, cwd);
  await first.session.waitUntilReady();
  const manager = first.session.inner.sessionManager;
  writeFileSync(join(cwd, "review-plan.md"), "# Release plan\n\nInspect the local fixture.");
  manager.appendModeChange("plan", { planFilePath: "review-plan.md", workflow: "sequential" });
  await manager.ensureOnDisk();
  const file = first.session.sessionFile;
  await first.session.shutdown("test-reopen");
  const { session } = await startRpcSession(first.realSessionId, file, cwd);
  try {
    await session.waitUntilReady();
    const sdk = session.inner as AgentSession;
    expect(sdk.getPlanModeState()?.enabled).toBe(true);
    const propose = sdk.peekPlanProposalHandler();
    if (!propose) throw new Error("Missing review handler");
    let last: string | undefined;
    for (const value of ["malformed", '{"action":"refine","feedback":"revise"}', '{"action":"approve"}']) {
      const opened = Promise.withResolvers<string>();
      const off = session.onEvent(event => {
        if (event.type === "extension_ui_request" && event.method === "plan_review") opened.resolve(String(event.id));
      });
      const review = propose("Release plan");
      const id = await Promise.race([opened.promise, review.then(() => { throw new Error("No review dialog"); })]);
      off();
      expect(session.isWaitingForUser()).toBe(true);
      const replay: AgentEvent[] = [];
      session.onEvent(event => replay.push(event))();
      expect(replay.some(event => event.id === id && event.method === "plan_review")).toBe(true);
      if (last) await session.send({ type: "extension_ui_response", id: last, value: '{"action":"approve"}' });
      expect(session.getPendingExtensionUiIds()).toEqual([id]);
      await session.send({ type: "extension_ui_response", id, value });
      await review;
      expect(session.isWaitingForUser()).toBe(false);
      expect(!!sdk.getPlanModeState()?.enabled).toBe(!value.includes("approve"));
      last = id;
    }
    expect(sdk.getPlanReferencePath()).toBe("review-plan.md");
    expect(sdk.peekPlanProposalHandler()).toBeUndefined();
    expect(sdk.sessionManager.getEntries().findLast(e => e.type === "mode_change")?.mode).toBe("none");
  } finally { await session.shutdown("test"); }
});

test("terminal subagent eviction preserves every live child, ordering and reused task identities", async () => {
  const { session } = await startNewRpcSession(undefined, join(root, "project"));
  try {
    await session.waitUntilReady();
    const registry = session["subagents"];
    const worker = (index: number, id = `worker-${index}`) => ({
      id, index, agent: id, agentSource: "bundled" as const, parentToolCallId: `dispatch-${id}`,
    });
    const read = async () => {
      const result = await session.send({ type: "get_subagents" }) as { subagents: { id: string; status: string }[] };
      return result.subagents;
    };
    for (let i = 0; i < 130; i++) registry.handleLifecycle({ ...worker(i), status: "started" });
    expect((await read()).length).toBe(130);
    for (let i = 0; i < 130; i++) registry.handleLifecycle({ ...worker(i), status: "completed" });
    const settled = await read();
    expect(settled).toHaveLength(128);
    expect(settled.some(row => row.id === "worker-0" || row.id === "worker-1")).toBe(false);
    for (const id of ["z", "a"]) registry.handleLifecycle({ ...worker(1, id), status: "started" });
    const current = await read();
    expect(current).toHaveLength(128);
    expect(current.slice(0, 2).map(row => row.id)).toEqual(["a", "z"]);
    registry.handleLifecycle({ ...worker(1, "a"), status: "failed" });
    registry.handleLifecycle({ ...worker(7, "a"), agent: "replacement", parentToolCallId: "new-owner", status: "started" });
    expect((await read())[1]).toMatchObject({ id: "a", agent: "replacement", parentToolCallId: "new-owner", status: "running" });
  } finally { await session.shutdown("test"); }
});

const admissionPlugin = join(agentDir, "cuelo-plugins", "admission");
function installInputPlugin() {
  mkdirSync(admissionPlugin, { recursive: true });
  writeFileSync(join(admissionPlugin, "plugin.json"), JSON.stringify({
    id: "admission", name: "Admission", description: "Hold one input", createdAt: "2026-12-01T00:00:00Z", extension: "index.ts",
  }));
  writeFileSync(join(admissionPlugin, "index.ts"), `export default function(pi) {
    pi.on("input", async (event, ctx) => {
      if (event.text !== "consume") return;
      await ctx.ui.confirm("Consume", "Hold this input");
      return { handled: true };
    });
  }`);
}

async function openSkillSession() {
  const path = join(agentDir, "skills", "admission-test");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), "---\nname: admission-test\ndescription: Observe admission\n---\n\nQueued skill body.\n");
  const prior = globalThis.__ompRuntimePromise;
  const settings = Settings.isolated({
    "tools.commands": false, "memory.backend": "off", "includeWorkspaceTree": false,
    "skills.enabled": true, "skills.enableSkillCommands": true, "skills.customDirectories": [join(agentDir, "skills")],
  });
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings, authStorage, modelRegistry: new ModelRegistry(authStorage, join(agentDir, "models.yml")) });
  try {
    const { session } = await startNewRpcSession(undefined, join(root, "project"));
    await session.waitUntilReady();
    const sdk = session.inner as AgentSession;
    expect(sdk.skills.some(skill => skill.name === "admission-test")).toBe(true);
    // Hold only the async file preparation; dispatch through the SDK's actual builder and model loop.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const build = sdk.buildUserSkillPrompt.bind(sdk);
    sdk.buildUserSkillPrompt = async (...args) => {
      entered.resolve();
      await release.promise;
      return build(...args);
    };
    return { session, sdk, entered, release };
  } finally {
    globalThis.__ompRuntimePromise = prior;
  }
}

test("a queued skill keeps the saved session through Lab reload until its SDK turn settles", async () => {
  const { session, sdk, entered, release } = await openSkillSession();
  const first = Promise.withResolvers<ReturnType<typeof createAssistantMessageEventStream>>();
  const mainDone = Promise.withResolvers<void>();
  const skillDone = Promise.withResolvers<void>();
  const events: AgentEvent[] = [];
  const requests: string[] = [];
  const off = session.onEvent(event => {
    events.push(event);
    if (event.type === "prompt_done") mainDone.resolve();
  });
  const unwatch = subscribeRunningChange(() => {
    if (requests.length >= 2 && session.isSafelyIdle()) skillDone.resolve();
  });
  sdk.agent.streamFn = (_, context) => {
    const stream = createAssistantMessageEventStream();
    requests.push(JSON.stringify(context.messages));
    if (requests.length === 1) first.resolve(stream);
    else stream.push({ type: "done", reason: "stop", message: answer("stop") });
    return stream;
  };
  try {
    await session.send({ type: "prompt", message: "main turn" });
    const firstStream = await first.promise;
    await session.send({ type: "prompt", message: "/skill:admission-test queued", streamingBehavior: "followUp" });
    await entered.promise;
    firstStream.push({ type: "done", reason: "stop", message: answer("stop") });
    await mainDone.promise;
    await sdk.sessionManager.flush();
    expect(session.isPromptRunning).toBe(false);
    expect(sdk.isStreaming).toBe(false);
    installInputPlugin();
    await expect(session.send({ type: "reload" })).rejects.toThrow("need an idle session");
    expect(session.isSafelyIdle()).toBe(false);
    expect(session.beginClose({ onlyWhenIdle: true })).toBe(false);
    session["expireIfIdle"]();
    release.resolve();
    await skillDone.promise;
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("Queued skill body.");
    expect(events.filter(event => event.type === "prompt_error")).toHaveLength(0);
    expect(await session.send({ type: "reload" })).toEqual({ success: true, restarted: true });
    expect(session.isAlive()).toBe(false);
    expect(getRpcSession(session.sessionId)?.isAlive()).toBe(true);
  } finally {
    off();
    unwatch();
    release.resolve();
    await getRpcSession(session.sessionId)?.shutdown("test");
    rmSync(admissionPlugin, { recursive: true, force: true });
  }
});

test("abort releases an acknowledged skill without delivering it after a newer prompt", async () => {
  const { session, sdk, entered, release } = await openSkillSession();
  const requests: string[] = [];
  const errors: unknown[] = [];
  const cancelled = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const off = session.onEvent(event => {
    if (event.type === "prompt_error") { errors.push(event.errorMessage); cancelled.resolve(); }
    if (event.type === "prompt_done") finished.resolve();
  });
  sdk.agent.streamFn = (_, context) => {
    const stream = createAssistantMessageEventStream();
    requests.push(JSON.stringify(context.messages));
    stream.push({ type: "done", reason: "stop", message: answer("stop") });
    return stream;
  };
  try {
    await session.send({ type: "prompt", message: "/skill:admission-test stale", streamingBehavior: "steer" });
    await entered.promise;
    expect(session.willContinue()).toBe(true);
    await session.send({ type: "abort" });
    await session.send({ type: "prompt", message: "independent retry" });
    await finished.promise;
    release.resolve();
    await cancelled.promise;
    expect(errors).toEqual(["Input cancelled before dispatch"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("independent retry");
    expect(requests[0]).not.toContain("Queued skill body.");
    expect(session.runEnding).toBeNull();
    expect(session.willContinue()).toBe(false);
    expect(session.isSafelyIdle()).toBe(true);
  } finally {
    off();
    release.resolve();
    await session.shutdown("test");
  }
});

test("a deferred prompt rejection only reports failure when the consuming peer leaves no running child", async () => {
  installInputPlugin();
  try {
    for (const running of [true, false]) {
      const { session, sdk, entered, release } = await openSkillSession();
      const failures: string[] = [];
      const unwatch = subscribeRunningChange(id => { if (id === session.sessionId) failures.push(id); });
      const dialog = Promise.withResolvers<string>();
      const off = session.onEvent(event => {
        if (event.type === "extension_ui_request" && event.method === "confirm") dialog.resolve(String(event.id));
      });
      sdk.agent.streamFn = () => { throw new Error("Neither input should reach the provider"); };
      try {
        if (running) session["subagents"].handleLifecycle({
          id: "child", index: 0, agent: "maker", agentSource: "bundled", status: "started",
        });
        const rejected = session.send({ type: "prompt", message: "/skill:admission-test reject" });
        await entered.promise;
        const consumed = session.send({ type: "prompt", message: "consume" });
        const id = await dialog.promise;
        release.reject(new Error("skill rejected"));
        await expect(rejected).rejects.toThrow("skill rejected");
        expect(failures).toEqual([]);
        await session.send({ type: "extension_ui_response", id, confirmed: true });
        await consumed;
        expect(session.isRunning()).toBe(running);
        expect(failures).toEqual(running ? [] : [session.sessionId]);
        expect(session.runEnding).toBe(running ? null : "failed");
      } finally {
        release.resolve();
        unwatch();
        off();
        await session.shutdown("test");
      }
    }
  } finally { rmSync(admissionPlugin, { recursive: true, force: true }); }
});

test("a run stopped after a tool result, before the model could answer it, is a failure", async () => {
  expect(await run([answer("toolUse", [call])], { capped: true })).toMatchObject({ requests: 1, lastRole: "toolResult", ...failed });
  expect(await run([answer("stop")], { capped: true })).toMatchObject({ requests: 1, ...finished });
});

test("a queued message is judged by its answer, whichever run takes it", async () => {
  expect(await run([answer("stop"), answer("stop")], { queued: "follow_up" })).toMatchObject({ requests: 2, ...finished });
  expect(await run(["hang", answer("stop")], { queued: "steer" })).toMatchObject({ requests: 2, ...finished });
  // The user's stop leaves the message queued until the next prompt, whose run is judged on its own.
  expect(await run(["hang", answer("stop")], { queued: "follow_up", abort: "user" })).toMatchObject({ requests: 1, ...stopped });
  expect(await run(["hang", answer("stop")], { queued: "follow_up", abort: "user", resumed: true })).toMatchObject({ requests: 3, endings: ["stopped", null], ...finished });
  // Taken into the run but refused before the model saw it.
  expect(await run([answer("stop")], { queued: "follow_up", capped: true })).toMatchObject({ requests: 1, lastRole: "user", ...failed });
});

test("an aborted run is neither finished nor failed, whoever aborted it", async () => {
  const slow = { ...call, name: "bash", arguments: { command: "sleep 5" } };
  for (const abort of ["user", "core"] as const) {
    expect(await run(["hang"], { abort })).toMatchObject(stopped);
    expect(await run([answer("toolUse", [slow])], { abort })).toMatchObject({ requests: 1, ...stopped });
  }
  expect(await run([answer("toolUse", [slow])], { abort: "user", capped: true })).toMatchObject({ requests: 1, ...stopped });
});

test("what first cut a run short stands until the next run starts", async () => {
  const { session } = await startNewRpcSession(undefined, join(root, "project"));
  const failures: unknown[] = [];
  const stopWatching = subscribeRunningChange((failedSessionId) => { if (failedSessionId) failures.push(failedSessionId); });
  const end = (stopReason: string) => session["emit"]({ type: "agent_end", messages: [{ role: "assistant", stopReason }] });
  try {
    session["emit"]({ type: "prompt_error", errorMessage: "broke" });
    end("aborted");
    expect([session.runEnding, failures.length]).toEqual(["failed", 1]);
    session.runEnding = "stopped";
    end("error");
    expect([session.runEnding, failures.length]).toEqual(["stopped", 1]);
  } finally {
    stopWatching();
    await session.shutdown("test");
  }
});

test("only the end of the run decides, and only by its own last answer", () => {
  const cut = { role: "assistant", stopReason: "length" };
  const done = { role: "assistant", stopReason: "stop" };
  expect(runEndingOf({ type: "agent_end", messages: [cut] })).toBe("failed");
  expect(runEndingOf({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] })).toBe("stopped");
  expect(runEndingOf({ type: "agent_end", isTerminal: false, messages: [cut] })).toBeNull();
  expect(runEndingOf({ type: "agent_pause", messages: [cut] })).toBeNull();
  expect(runEndingOf({ type: "agent_end", messages: [done, { role: "user" }] })).toBe("failed");
  expect(runEndingOf({ type: "agent_end", messages: [{ role: "user" }, done, { role: "custom" }] })).toBeNull();
  expect(runEndingOf({ type: "agent_end", messages: [] })).toBeNull();
  expect(runEndingOf({ type: "prompt_error" })).toBe("failed");
  expect(runEndingOf({ type: "prompt_error", runContinues: true })).toBeNull();
});
