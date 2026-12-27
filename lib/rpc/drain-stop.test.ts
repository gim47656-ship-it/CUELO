/**
 * 업데이트 정지를 실제 코어 세션으로 확인한다. 모델 응답(streamFn)만 대역이다. 세션이 멈추지 않던 상태(대기 메시지, 활성 목표,
 * 보관함 질문, 신호를 받지 않는 대화상자, background job)를 한 세션에 모두 겹쳐 두고, 정지·ack·새 서버의 복원을 이어서 본다.
 */
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, createAssistantMessageEventStream, type AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { ExtensionUiContextLike } from "../omp-types";
import { startNewRpcSession, startRpcSession, type AgentSessionWrapper } from "../rpc-manager";
import { handleInterruptRequest, resumeInterruptedSessions } from "../update-interrupt";

const requestId = "d".repeat(32);
const interruptId = `update-${requestId}`;
const model = getBundledModel("anthropic", "claude-sonnet-5-5")!;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  // 하나가 실패해도 나머지를 끝까지 되돌린다. 남기면 다음 시험이 이 시험의 agent 폴더를 쓴다.
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors[0];
});

// The provider boundary replaces undecodable images with a text notice. Check the actual delivered bytes.
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==";

function user(text: string, image = false): AgentMessage {
  return {
    role: "user", timestamp: Date.now(), content: [
      { type: "text", text }, ...(image ? [{ type: "image" as const, data: pixel, mimeType: "image/png" }] : []),
    ],
  };
}

function assistant(stopReason: "stop" | "aborted" = "stop"): AssistantMessage {
  return {
    role: "assistant", content: [{ type: "text", text: "fixture reply" }], api: model.api, provider: model.provider, model: model.id,
    stopReason, timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function setEnv(name: string, value: string): void {
  const previous = process.env[name];
  process.env[name] = value;
  cleanups.push(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}

async function openServer(restartRoot?: string) {
  const root = restartRoot ?? mkdtempSync(join(tmpdir(), "cuelo-drain-stop-"));
  if (!restartRoot) cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  for (const path of [agentDir, cwd, join(root, "interrupts"), join(root, "requests"), join(root, "results"), join(root, "maintenance", requestId)]) mkdirSync(path, { recursive: true });
  setEnv("CUELO_EXTERNAL_UPDATE_ROOT", root);
  // 코어는 agent 폴더를 시작할 때 한 번 정한다. 환경 변수만 바꾸면 시험 세션이 실제 `~/.omp/agent/sessions`에 쌓인다.
  const previousAgentDir = getAgentDir();
  setAgentDir(agentDir);
  cleanups.push(() => setAgentDir(previousAgentDir));
  const authStorage = await AuthStorage.create(join(agentDir, "agent.db"));
  authStorage.keys.setRuntime("anthropic", "fixture-key-no-network");
  const settings = Settings.isolated({ "memory.backend": "off", "tools.commands": false, "skills.enabled": false, "includeWorkspaceTree": false });
  const previousRuntime = globalThis.__ompRuntimePromise;
  const previousSessions = globalThis.__ompSessions;
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings, authStorage, modelRegistry: new ModelRegistry(authStorage, join(agentDir, "models.yml")) });
  globalThis.__ompSessions = new Map();
  cleanups.push(async () => {
    for (const session of globalThis.__ompSessions?.values() ?? []) await session.shutdown("test");
    globalThis.__ompRuntimePromise = previousRuntime;
    globalThis.__ompSessions = previousSessions;
    globalThis.__cueloUpdateTurnFence = undefined;
    authStorage.close();
  });
  const write = (path: string, value: object) => writeFileSync(join(root, path), JSON.stringify(value));
  if (!restartRoot) {
    write(`requests/${requestId}.json`, {
      schemaVersion: 2, requestId, maintenanceDirectory: join(root, "maintenance", requestId),
      resultPath: join(root, "results", `${requestId}.json`), transactionReceiptPath: join(root, "transactions", `${requestId}.json`),
    });
    write(`maintenance/${requestId}/command.json`, { schemaVersion: 2, requestId, stageHash: "e".repeat(64), phase: "DRAINING", revision: 1 });
    write("active.json", { schemaVersion: 2, requestId });
  }
  return {
    root, cwd, write,
    pending: () => JSON.parse(readFileSync(join(root, "interrupts", "pending-resume.json"), "utf8")),
    hasPending: () => existsSync(join(root, "interrupts", "pending-resume.json")),
    interrupt: async (targetSessionIds: string[], ackWaitMs: number) => {
      write("interrupts/request.json", { schemaVersion: 1, id: interruptId, reason: "update-drain-timeout", atUtc: new Date().toISOString(), targetSessionIds, ackWaitMs });
      const startedAt = Date.now();
      expect(await handleInterruptRequest(new Set(), new Set())).toBe(true);
      return { ms: Date.now() - startedAt, ...JSON.parse(readFileSync(join(root, "interrupts", `${interruptId}.ack.json`), "utf8")) };
    },
  };
}

const agentOf = (session: AgentSessionWrapper) => session.inner.agent as unknown as Agent;
const jobsOf = (session: AgentSessionWrapper) => (session.inner as unknown as { asyncJobManager: AsyncJobManager }).asyncJobManager;

/** 첫 요청은 abort될 때까지 응답하지 않고, 그 뒤 요청은 바로 끝난다. */
function longTurn(session: AgentSessionWrapper) {
  const requests: string[] = [];
  const running = Promise.withResolvers<void>();
  agentOf(session).streamFn = (_model, context, options) => {
    requests.push(JSON.stringify(context.messages));
    const stream = createAssistantMessageEventStream();
    if (requests.length > 1) {
      stream.push({ type: "done", reason: "stop", message: assistant() });
      return stream;
    }
    stream.push({ type: "start", partial: assistant() });
    options?.signal?.addEventListener("abort", () => stream.push({ type: "error", reason: "aborted", error: assistant("aborted") }));
    running.resolve();
    return stream;
  };
  return { requests, running: running.promise };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !check(); i++) await Bun.sleep(20);
  expect(check()).toBe(true);
}

function recordRequests(session: AgentSessionWrapper): string[] {
  const requests: string[] = [];
  agentOf(session).streamFn = (_model, context) => {
    requests.push(JSON.stringify(context.messages));
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: assistant() });
    return stream;
  };
  return requests;
}

const texts = (messages: readonly AgentMessage[]) => messages.map((message) =>
  "content" in message && Array.isArray(message.content) ? message.content.map((part) => part.type === "text" ? part.text : part.type).join("+") : "");

test("a running session with a queue, a goal, a dialog, an inbox form and background work stops, and the next server restores it", async () => {
  const server = await openServer();
  const { session, realSessionId: sessionId } = await startNewRpcSession(undefined, server.cwd);
  let ui: ExtensionUiContextLike | undefined;
  session.bindToolUiContext((context) => { ui = context; });
  const turn = longTurn(session);
  expect(await session.send({ type: "goal", args: "ship the fix" })).toMatchObject({ status: { status: "active" } });
  await session.send({ type: "prompt", message: "long work" });
  await turn.running;

  agentOf(session).steer(user("steer one"));
  agentOf(session).steer(user("steer two", true));
  agentOf(session).followUp(user("follow up"));
  let respawned = 0;
  const register = (label: string) => jobsOf(session).register("bash", label, ({ signal }) => {
    const ended = Promise.withResolvers<string>();
    // 멈추는 도중 새 작업을 띄우는 child를 흉내 낸다. 한 번만 보고 끝내면 이 작업이 남는다.
    signal.addEventListener("abort", () => {
      if (respawned++ === 0) register("respawned");
      ended.resolve("stopped");
    });
    return ended.promise;
  });
  register("background");
  const dialog = ui!.select("signal-less dialog", ["a", "b"]);
  await ui!.postInboxForm!("<form><label>Name <input name=\"name\"></label></form>", "ask-1", async () => []);
  expect(session.isWaitingForUser()).toBe(true);

  const ack = await server.interrupt([sessionId], 60_000);
  expect(ack).toMatchObject({ aborted: [sessionId], unsettled: [], failed: [] });
  expect(ack.forced).toBeUndefined();
  expect(ack.ms).toBeLessThan(5_000);
  expect(await dialog).toBeUndefined();
  expect(session.isRunning()).toBe(false);
  expect(jobsOf(session).getRunningJobs()).toEqual([]);
  expect(respawned).toBe(2);
  // steer가 남아 있으면 코어는 abort 직후 새 턴을 연다. 차단 때문에 열리지 않고 메시지도 소비되지 않는다.
  await Bun.sleep(300);
  expect(turn.requests).toHaveLength(1);
  const saved = server.pending();
  expect(saved.sessionIds).toEqual([sessionId]);
  expect(texts(saved.drain[sessionId].steering)).toEqual(["steer one", "steer two+image"]);
  expect(texts(saved.drain[sessionId].followUp)).toEqual(["follow up"]);
  expect(saved.drain[sessionId].goal).toBe(true);

  // 새 서버: 메모리는 비었고 목록은 다른 프로세스가 썼으며 업데이트는 끝났다.
  const file = session.sessionFile;
  await session.shutdown("test");
  globalThis.__ompSessions!.clear();
  globalThis.__cueloUpdateTurnFence = undefined;
  server.write("interrupts/pending-resume.json", { ...saved, writerPid: 1 });
  server.write(`results/${requestId}.json`, { status: "succeeded" });
  const { session: next } = await startRpcSession(sessionId, file, undefined);
  const requests = recordRequests(next);
  expect(await resumeInterruptedSessions()).toEqual([sessionId]);
  expect(server.hasPending()).toBe(false);
  expect(next.inner.getGoalModeState?.()).toMatchObject({ enabled: true, goal: { status: "active", objective: "ship the fix" } });
  await until(() => requests.some((request) => request.includes("follow up")));
  const seen = requests.find((request) => request.includes("follow up"))!;
  const order = ["steer one", "steer two", "follow up"].map((text) => seen.indexOf(text));
  expect(order.every((at) => at > 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(seen.split("steer one")).toHaveLength(2);
  expect(seen.split(pixel)).toHaveLength(2);
}, { timeout: 30_000 });

test("a newer user turn stopped before the resume tick stays stopped, with the unsent queue available", async () => {
  const server = await openServer();
  const { session, realSessionId: sessionId } = await startNewRpcSession(undefined, server.cwd);
  const first = longTurn(session);
  await session.send({ type: "goal", args: "previous work" });
  await session.send({ type: "prompt", message: "start the task" });
  await first.running;
  agentOf(session).followUp(user("keep for later", true));
  const ack = await server.interrupt([sessionId], 60_000);
  expect(ack.aborted).toEqual([sessionId]);
  const file = session.sessionFile;
  await session.shutdown("test");
  globalThis.__ompSessions!.clear();
  globalThis.__cueloUpdateTurnFence = undefined;
  server.write("interrupts/pending-resume.json", { ...server.pending(), writerPid: 1 });
  server.write(`results/${requestId}.json`, { status: "succeeded" });

  const { session: next } = await startRpcSession(sessionId, file, undefined);
  const manual = longTurn(next);
  await next.send({ type: "prompt", message: "a different request before automatic recovery" });
  await manual.running;
  await next.send({ type: "abort" });
  await until(() => !next.isRunning());
  expect(await resumeInterruptedSessions()).toEqual([]);
  expect(manual.requests).toHaveLength(1);
  expect(next.inner.getGoalModeState?.()?.goal.status).toBe("paused");
  expect(texts(agentOf(next).peekFollowUpQueue())).toEqual(["keep for later+image"]);
  expect(server.hasPending()).toBe(false);
}, { timeout: 30_000 });

const restartCase = "a new drain supersedes an earlier abrupt stop and a refused goal restore remains retryable across restart";
test(restartCase, async () => {
  const restart = process.env.CUELO_DRAIN_READER;
  if (!restart) {
    const server = await openServer();
    const { session, realSessionId: sessionId } = await startNewRpcSession(undefined, server.cwd);
    // 이전 서버의 급사 복구가 대기 중인데, 사용자가 먼저 새 턴을 열었다.
    server.write("interrupts/pending-resume.json", {
      schemaVersion: 1, writerPid: 1, requestId: "abrupt-previous", sessionIds: [sessionId], abruptSessionIds: [sessionId],
    });
    const turn = longTurn(session);
    await session.send({ type: "goal", args: "finish the handoff" });
    await session.send({ type: "prompt", message: "resumed by the operator" });
    await turn.running;
    agentOf(session).steer(user("queued change", true));
    agentOf(session).followUp(user("queued check"));
    expect(await server.interrupt([sessionId], 60_000)).toMatchObject({ aborted: [sessionId], failed: [] });
    const file = session.sessionFile;
    await session.shutdown("test");
    server.write(`results/${requestId}.json`, { status: "succeeded" });
    const result = execFileSync(process.execPath, ["test", import.meta.path, "-t", restartCase], {
      env: { ...process.env, HOME: server.root, USERPROFILE: server.root, PI_CODING_AGENT_DIR: join(server.root, "agent"),
        CUELO_DRAIN_READER: JSON.stringify({ root: server.root, sessionId, file }) },
      encoding: "utf8", timeout: 20_000,
    });
    expect(result).toContain("restored after refusal");
    return;
  }

  const { root, sessionId, file } = JSON.parse(restart);
  const server = await openServer(root);
  expect(server.pending().writerPid).not.toBe(process.pid);
  const { session } = await startRpcSession(sessionId, file, undefined);
  const requests = recordRequests(session);
  // 계획 검토 중에는 /goal resume이 예외가 아니라 오류 결과를 돌려준다.
  session.inner.setPlanModeState?.({ enabled: true, planFilePath: join(server.cwd, "plan.md") });
  expect(await resumeInterruptedSessions()).toEqual([]);
  expect(requests).toHaveLength(0);
  expect(session.inner.getGoalModeState?.()?.goal.status).toBe("paused");
  expect(server.hasPending()).toBe(true);
  const pending = server.pending();
  expect(pending.failures[0].sessionId).toBe(sessionId);
  expect(texts(pending.drain[sessionId].steering)).toEqual(["queued change+image"]);
  expect(texts(pending.drain[sessionId].followUp)).toEqual(["queued check"]);
  session.inner.setPlanModeState?.(undefined);
  expect(await resumeInterruptedSessions()).toEqual([sessionId]);
  expect(await resumeInterruptedSessions()).toEqual([]);
  expect(server.hasPending()).toBe(false);
  expect(session.inner.getGoalModeState?.()).toMatchObject({ enabled: true, goal: { status: "active", objective: "finish the handoff" } });
  await until(() => requests.some((request) => request.includes("queued check")));
  const seen = requests.find((request) => request.includes("queued check"))!;
  expect(seen).toContain("업데이트·재시작");
  expect(seen.indexOf("queued change")).toBeLessThan(seen.indexOf("queued check"));
  for (const text of ["queued change", "queued check"]) expect(seen.split(text)).toHaveLength(2);
  expect(seen.split(pixel)).toHaveLength(2);
  console.log("restored after refusal");
}, { timeout: 30_000 });

test("work that never stops is reported as forced before the updater gives up, and the session is still carried over", async () => {
  const server = await openServer();
  const { session, realSessionId: sessionId } = await startNewRpcSession(undefined, server.cwd);
  const stuck = Promise.withResolvers<string>();
  jobsOf(session).register("bash", "ignores cancellation", () => stuck.promise);
  const turn = longTurn(session);
  await session.send({ type: "prompt", message: "long work" });
  await turn.running;

  const ack = await server.interrupt([sessionId], 3_500);
  expect(ack.ms).toBeGreaterThanOrEqual(1_400);
  expect(ack.ms).toBeLessThan(3_500);
  expect(ack).toMatchObject({ aborted: [sessionId], forced: [sessionId], unsettled: [] });
  expect(ack.failed[0].error).toContain("jobs");
  expect(server.pending().sessionIds).toEqual([sessionId]);
  stuck.resolve("late");
}, { timeout: 30_000 });

test("a finished target's blocking dialog is closed, and an older saved queue goes ahead of newer messages", async () => {
  const server = await openServer();
  const { session, realSessionId: sessionId } = await startNewRpcSession(undefined, server.cwd);
  let ui: ExtensionUiContextLike | undefined;
  session.bindToolUiContext((context) => { ui = context; });
  const dialog = ui!.select("signal-less dialog", ["a", "b"]);
  agentOf(session).steer(user("newer"));
  server.write("interrupts/pending-resume.json", {
    schemaVersion: 1, writerPid: 1, requestId: "earlier", sessionIds: [sessionId], updatedAtUtc: new Date().toISOString(),
    drain: { [sessionId]: { steering: [user("older")] } },
  });
  const ack = await server.interrupt([sessionId], 60_000);
  expect(ack).toMatchObject({ settled: [sessionId], failed: [], unsettled: [] });
  expect(await dialog).toBeUndefined();
  expect(session.isWaitingForUser()).toBe(false);
  expect(texts(server.pending().drain[sessionId].steering)).toEqual(["older", "newer"]);
}, { timeout: 30_000 });

test("an idle session's dialog closes although only another session was running, and the idle session is not woken later", async () => {
  const server = await openServer();
  const { session: idle, realSessionId: idleId } = await startNewRpcSession(undefined, server.cwd);
  let ui: ExtensionUiContextLike | undefined;
  idle.bindToolUiContext((context) => { ui = context; });
  const dialog = ui!.select("signal-less dialog", ["a", "b"]);
  const { session, realSessionId: sessionId } = await startNewRpcSession(undefined, server.cwd);
  const turn = longTurn(session);
  await session.send({ type: "prompt", message: "long work" });
  await turn.running;

  const ack = await server.interrupt([sessionId], 60_000);
  expect(ack).toMatchObject({ aborted: [sessionId], settled: [idleId], failed: [], unsettled: [] });
  expect(idle.isWaitingForUser()).toBe(false);
  expect(await dialog).toBeUndefined();
  expect(server.pending().sessionIds).toEqual([sessionId]);
}, { timeout: 30_000 });

test("a turn that tries to open after the request is written is refused, and its session is still carried over with its queue", async () => {
  const server = await openServer();
  const { session, realSessionId: sessionId } = await startNewRpcSession(undefined, server.cwd);
  const turn = longTurn(session);
  agentOf(session).followUp(user("queued work"));
  expect(session.willContinue()).toBe(false);
  server.write("interrupts/request.json", {
    schemaVersion: 1, id: interruptId, reason: "update-drain-timeout", atUtc: new Date().toISOString(), targetSessionIds: [], ackWaitMs: 60_000,
  });
  await expect(agentOf(session).continue()).rejects.toThrow("DRAINING");

  const ack = await server.interrupt([], 60_000);
  expect(ack).toMatchObject({ aborted: [sessionId], failed: [], unsettled: [] });
  expect(turn.requests).toEqual([]);
  expect(server.pending().sessionIds).toEqual([sessionId]);
  expect(texts(server.pending().drain[sessionId].followUp)).toEqual(["queued work"]);
}, { timeout: 30_000 });

test("a session between two goal turns is stopped and carried over although it is not running", async () => {
  const server = await openServer();
  const { session, realSessionId: sessionId } = await startNewRpcSession(undefined, server.cwd);
  let requests = 0;
  agentOf(session).streamFn = () => {
    requests += 1;
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: assistant() });
    return stream;
  };
  await session.send({ type: "goal", args: "keep going" });
  await session.send({ type: "prompt", message: "first step" });
  await until(() => !session.isRunning() && session.willContinue());
  const before = requests;
  const ack = await server.interrupt([], 60_000);
  expect(ack).toMatchObject({ aborted: [sessionId], unsettled: [] });
  await Bun.sleep(1_000);
  expect(requests).toBe(before);
  expect(server.pending().drain[sessionId]).toEqual({ goal: true });
}, { timeout: 30_000 });

test("a goal turn refused by an update that fails before the server reads the request goes on by itself", async () => {
  const server = await openServer();
  const { session } = await startNewRpcSession(undefined, server.cwd);
  let requests = 0;
  agentOf(session).streamFn = () => {
    requests += 1;
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: assistant() });
    return stream;
  };
  await session.send({ type: "goal", args: "keep going" });
  await session.send({ type: "prompt", message: "first step" });
  await until(() => !session.isRunning() && session.willContinue());
  server.write("interrupts/request.json", {
    schemaVersion: 1, id: interruptId, reason: "update-drain-timeout", atUtc: new Date().toISOString(), targetSessionIds: [], ackWaitMs: 60_000,
  });
  await until(() => session.awaitsRefusedTurn);
  const before = requests;
  server.write(`results/${requestId}.json`, { schemaVersion: 2, requestId, status: "failed", phase: "FAILED", success: false, error: "drain failed" });
  expect(await handleInterruptRequest(new Set(), new Set())).toBe(false);
  expect(server.hasPending()).toBe(false);
  // 깨운 턴 하나와, 그 뒤 목표가 스스로 이어 간 턴.
  await until(() => requests >= before + 2);
  expect(session.awaitsRefusedTurn).toBe(false);
}, { timeout: 30_000 });
