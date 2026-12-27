/** 실제 코어 세션의 끝 이벤트로 실패 판정과 폰 알림을 확인한다. 모델 응답(streamFn)과 알림 발송만 대역이다. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, createAssistantMessageEventStream, type AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { startPushWakes } from "../push-wakes";
import { startNewRpcSession } from "../rpc-manager";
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
}

/** Runs one prompt. The model gives `answers` in order, the last one repeating; "hang" never ends by itself. */
async function run(answers: (AssistantMessage | "hang")[], { capped, abort, queued, resumed }: RunOptions = {}) {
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
  agent.streamFn = (_model, _context, options) => {
    const next = answers[Math.min(requests++, answers.length - 1)];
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
  expect(await run([answer("length", [text, call])])).toMatchObject({ lastRole: "toolResult", ...failed });
  expect(await run([answer("error", [], "invalid_request_error: bad request")])).toMatchObject({ requests: 1, ...failed });
  expect(await run([answer("error", [text, call], "invalid_request_error: bad request")])).toMatchObject(failed);
  expect(await run([answer("toolUse", [call]), answer("length")])).toMatchObject({ requests: 2, ...failed });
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
