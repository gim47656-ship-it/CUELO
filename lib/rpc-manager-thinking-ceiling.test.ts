import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionLike } from "./omp-types";
import { AgentSessionWrapper, restoreThinkingCeiling } from "./rpc-manager";
import { buildSessionContext } from "./session-reader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "./types";

/** Every member optional, nested members included; function members keep their real parameters (checked) while results are the fake's own behaviour. */
type DeepPartial<T> = T extends (...args: infer A) => unknown
  ? (...args: A) => unknown
  : T extends readonly (infer E)[]
    ? DeepPartial<E>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> | T[K] }
      : T;

type EventBus = ConstructorParameters<typeof AgentSessionWrapper>[1];

/**
 * The app reads session entries in their on-disk form, typed by its own wire types, and omp's in-memory entry type is not assignable to them.
 * Cross the same boundary the app crosses: serialise the real entries the way the JSONL file holds them, then read them back.
 */
const wireEntries = (manager: SessionManager) => JSON.parse(JSON.stringify(manager.getEntries())) as SessionEntry[];


// 실제 SessionManager(메모리)에 쓰고, 모델 문맥은 omp 자신의 buildSessionContext로 본다.
function createSession(extra: DeepPartial<AgentSessionLike> = {}) {
  const sessionManager = SessionManager.inMemory(process.cwd());
  sessionManager.appendMessage({ role: "user", content: "안녕", timestamp: Date.now() });
  const ceilingCalls: unknown[][] = [];
  const inner: DeepPartial<AgentSessionLike> & { thinkingLevelCeiling?: AgentSessionLike["thinkingLevelCeiling"] } = {
    sessionId: sessionManager.getSessionId(),
    sessionManager,
    thinkingLevelCeiling: undefined,
    setThinkingLevelCeiling(ceiling, record) {
      ceilingCalls.push([ceiling, record]);
      inner.thinkingLevelCeiling = ceiling;
    },
    ...extra,
  };
  const eventBus = { on: () => () => {}, off: () => {}, emit: () => {} } as DeepPartial<EventBus> as EventBus;
  return { wrapper: new AgentSessionWrapper(inner as AgentSessionLike, eventBus), inner, sessionManager, ceilingCalls };
}

const ceilingEntries = (sessionManager: SessionManager) =>
  sessionManager.getEntries().filter((entry): entry is Extract<typeof entry, { type: "custom" }> => entry.type === "custom" && entry.customType === "cuelo-thinking-ceiling");

test("set_thinking_ceiling applies the ceiling and records a custom entry the model never sees", async () => {
  const { wrapper, sessionManager, ceilingCalls } = createSession();

  await wrapper.send({ type: "set_thinking_ceiling", ceiling: "high" });

  assert.deepEqual(ceilingCalls, [["high", undefined]]);
  assert.deepEqual(ceilingEntries(sessionManager).map((entry) => entry.data), [{ ceiling: "high" }]);
  const modelContext = JSON.stringify(sessionManager.buildSessionContext().messages);
  assert.equal(modelContext.includes("cuelo-thinking-ceiling"), false);
  assert.equal(sessionManager.buildSessionContext().messages.length, 1);
  // 화면 transcript에도 메시지로 나오지 않고, 상한으로만 읽힌다.
  const shown = buildSessionContext(wireEntries(sessionManager), sessionManager.getLeafId());
  assert.equal(shown.messages.length, 1);
  assert.equal(shown.thinkingCeiling, "high");
});

test("a restart restores the latest ceiling without writing to the session", async () => {
  const { wrapper, sessionManager } = createSession();
  await wrapper.send({ type: "set_thinking_ceiling", ceiling: "low" });
  await wrapper.send({ type: "set_thinking_ceiling", ceiling: "medium" });
  const entriesBefore = sessionManager.getEntries().length;

  const restoredCalls: unknown[] = [];
  restoreThinkingCeiling({
    sessionManager,
    setThinkingLevelCeiling: (ceiling, record) => restoredCalls.push([ceiling, record]),
  });

  assert.deepEqual(restoredCalls, [["medium", false]]);
  assert.equal(sessionManager.getEntries().length, entriesBefore);
});

test("clearing the ceiling records null and a restart restores nothing", async () => {
  const { wrapper, sessionManager, ceilingCalls } = createSession();
  await wrapper.send({ type: "set_thinking_ceiling", ceiling: "xhigh" });
  await wrapper.send({ type: "set_thinking_ceiling", ceiling: null });

  assert.deepEqual(ceilingCalls.at(-1), [undefined, undefined]);
  assert.deepEqual(ceilingEntries(sessionManager).map((entry) => entry.data), [{ ceiling: "xhigh" }, { ceiling: null }]);
  assert.equal(buildSessionContext(wireEntries(sessionManager), sessionManager.getLeafId()).thinkingCeiling, null);

  const restoredCalls: unknown[] = [];
  restoreThinkingCeiling({ sessionManager, setThinkingLevelCeiling: (...args) => restoredCalls.push(args) });
  assert.deepEqual(restoredCalls, []);
});

test("an unchanged ceiling is applied again but not recorded twice", async () => {
  const { wrapper, sessionManager, ceilingCalls } = createSession();
  await wrapper.send({ type: "set_thinking_ceiling", ceiling: "high" });
  await wrapper.send({ type: "set_thinking_ceiling", ceiling: "high" });
  // 기록이 없는 세션에서 해제는 이미 해제 상태라 기록하지 않는다.
  const fresh = createSession();
  await fresh.wrapper.send({ type: "set_thinking_ceiling", ceiling: null });

  assert.equal(ceilingCalls.length, 2);
  assert.equal(ceilingEntries(sessionManager).length, 1);
  assert.equal(ceilingEntries(fresh.sessionManager).length, 0);
});

test("an invalid ceiling is rejected before anything changes", async () => {
  const { wrapper, sessionManager, ceilingCalls } = createSession();

  await assert.rejects(wrapper.send({ type: "set_thinking_ceiling", ceiling: "turbo" }), /Invalid thinking ceiling/);

  assert.deepEqual(ceilingCalls, []);
  assert.equal(ceilingEntries(sessionManager).length, 0);
});

test("get_state reports the session ceiling", async () => {
  const { wrapper } = createSession({
    isStreaming: false,
    isBashRunning: false,
    isCompacting: false,
    queuedMessageCount: 0,
    getQueuedMessages: () => ({ steering: [], followUp: [] }),
    getContextUsage: () => undefined,
    agent: { state: { thinkingLevel: "medium" } },
    configuredThinkingLevel: () => "auto",
    getTodoPhases: () => [],
    isFastModeEnabled: () => false,
    isFastModeActive: () => false,
  });

  assert.equal(((await wrapper.send({ type: "get_state" })) as { thinkingCeiling: unknown }).thinkingCeiling, null);
  await wrapper.send({ type: "set_thinking_ceiling", ceiling: "medium" });
  assert.equal(((await wrapper.send({ type: "get_state" })) as { thinkingCeiling: unknown }).thinkingCeiling, "medium");
});
