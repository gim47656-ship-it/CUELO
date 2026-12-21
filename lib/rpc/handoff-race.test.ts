import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionLike } from "../omp-types";
import { AgentSessionWrapper } from "./wrapper";

type WrapperEventBus = ConstructorParameters<typeof AgentSessionWrapper>[1];
const eventBus = { on: () => () => {} } as unknown as WrapperEventBus;

let root = "";
let previousRoot: string | undefined;
beforeEach(() => {
  // notifyRunningChange writes a runtime receipt; keep it out of the real runtime directory.
  root = mkdtempSync(join(tmpdir(), "cuelo-handoff-race-"));
  previousRoot = process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = root;
});
afterEach(() => {
  if (previousRoot === undefined) delete process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  else process.env.CUELO_EXTERNAL_UPDATE_ROOT = previousRoot;
  rmSync(root, { recursive: true, force: true });
});

interface FakeCalls { prompts: string[]; compacts: string[]; bash: string[]; disposed: number }

/**
 * The SDK surface these paths touch. `session_shutdown` handlers stay pending until the test
 * releases them, which holds a shutdown in the window between its start and `destroy()`.
 */
function fakeSession(overrides: Record<string, unknown> = {}) {
  const calls: FakeCalls = { prompts: [], compacts: [], bash: [], disposed: 0 };
  const shutdownHooks = Promise.withResolvers<void>();
  const inputHook = Promise.withResolvers<undefined>();
  let holdInput = false;
  const inner = {
    sessionId: "race-session",
    sessionFile: "/tmp/cuelo-race-session.jsonl",
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    configuredThinkingLevel: () => undefined,
    model: undefined,
    agent: { state: {} },
    queuedMessageCount: 0,
    sessionManager: { getEntries: () => [], getBranch: () => [] },
    getContextUsage: () => undefined,
    getQueuedMessages: () => ({ steering: [], followUp: [] }),
    getTodoPhases: () => [],
    isFastModeEnabled: () => false,
    isFastModeActive: () => false,
    extensionRunner: {
      hasHandlers: (event: string) => event === "input" && holdInput,
      emitInput: () => inputHook.promise,
      emit: async (event: { type: string }) => {
        if (event.type === "session_shutdown") await shutdownHooks.promise;
      },
    },
    prompt: async (message: string, opts?: { onPromptAdmitted?: () => void }) => {
      calls.prompts.push(message);
      opts?.onPromptAdmitted?.();
      return true;
    },
    compact: async (instructions?: string) => {
      calls.compacts.push(instructions ?? "");
      return { document: "handoff context" };
    },
    executeBash: async (command: string) => {
      calls.bash.push(command);
      return { output: "", exitCode: 0, cancelled: false, truncated: false };
    },
    abort: async () => {},
    abortBash: () => {},
    dispose: async () => { calls.disposed += 1; },
    ...overrides,
  };
  const wrapper = new AgentSessionWrapper(inner as unknown as AgentSessionLike, eventBus);
  return {
    wrapper,
    calls,
    releaseShutdown: () => shutdownHooks.resolve(),
    holdGenuineInput: () => { holdInput = true; },
    releaseInput: () => inputHook.resolve(undefined),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("work sent while a shutdown awaits session_shutdown hooks is refused, not started on a session about to be disposed", async () => {
  const { wrapper, calls, releaseShutdown } = fakeSession();
  // Idle expiry, Plugin Lab restart and fork reach shutdown() without beginClose().
  const stopping = wrapper.shutdown("idle");
  await flush();
  expect(wrapper.isAlive()).toBe(true);
  expect(wrapper.isSafelyIdle()).toBe(false);

  await expect(wrapper.send({ type: "prompt", message: "late" })).rejects.toThrow("Session is closing");
  await expect(wrapper.send({ type: "handoff", customInstructions: "late" })).rejects.toThrow("Session is closing");
  await expect(wrapper.send({ type: "bash", command: "echo late" })).rejects.toThrow("Session is closing");
  expect(calls).toEqual({ prompts: [], compacts: [], bash: [], disposed: 0 });

  releaseShutdown();
  await stopping;
  expect(wrapper.isAlive()).toBe(false);
  expect(calls.disposed).toBe(1);
});

test("a genuine prompt still in its input hook when shutdown starts opens no model turn", async () => {
  const { wrapper, calls, releaseShutdown, holdGenuineInput, releaseInput } = fakeSession();
  holdGenuineInput();
  const prompt = wrapper.send({ type: "prompt", message: "typed before the shutdown" });
  await flush();
  const stopping = wrapper.shutdown("idle");
  await flush();
  releaseInput();
  await expect(prompt).rejects.toThrow("Session is closing");
  expect(calls.prompts).toEqual([]);
  releaseShutdown();
  await stopping;
});

test("normal handoff compacts in place, keeps serving, and leaves later work admitted", async () => {
  const { wrapper, calls, releaseShutdown } = fakeSession();
  expect(await wrapper.send({ type: "handoff", customInstructions: "focus" })).toEqual({ cancelled: false });
  expect(calls.compacts).toEqual(["focus"]);
  expect(wrapper.isAlive()).toBe(true);
  expect(wrapper.isRunning()).toBe(false);
  expect(wrapper.isSafelyIdle()).toBe(true);
  await wrapper.send({ type: "prompt", message: "after handoff" });
  expect(calls.prompts).toEqual(["after handoff"]);
  releaseShutdown();
  await wrapper.shutdown("test-end");
});

test("a shutdown during a running handoff disposes the session and the handoff settles without a running flag", async () => {
  const handoffDone = Promise.withResolvers<{ document: string }>();
  const { wrapper, calls, releaseShutdown } = fakeSession({ compact: () => handoffDone.promise });
  const handoff = wrapper.send({ type: "handoff" });
  await flush();
  expect(wrapper.isRunning()).toBe(true);
  await expect(wrapper.send({ type: "navigate_tree", targetId: "x" })).rejects.toThrow("handoff is in progress");

  // A direct shutdown (no beginClose) is not a close reservation: an idle-only reservation still sees the running handoff.
  const stopping = wrapper.shutdown("plugin-lab-restart");
  await flush();
  expect(wrapper.beginClose({ onlyWhenIdle: true })).toBe(false);
  releaseShutdown();
  await stopping;
  expect(wrapper.isAlive()).toBe(false);
  expect(calls.disposed).toBe(1);
  // The SDK discards a summary whose session was disposed; the wrapper passes that refusal on.
  handoffDone.reject(new Error("Conversation changed while compacting; discarded the summary"));
  await expect(handoff).rejects.toThrow("discarded the summary");
  expect(wrapper.isRunning()).toBe(false);
});
