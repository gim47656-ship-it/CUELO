import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { spawn } from "node:child_process";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import { AsyncJobManager, ASYNC_JOB_MANAGER_SHUTDOWN_REASON } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { GET } from "../app/api/agent/[id]/events/route";
import { GET as getAgentState, POST as postAgentCommand } from "../app/api/agent/[id]/route";
import { prepareSuperModeSubmission } from "../components/chat-input/super-mode";
import type { ExtensionAskDialogQuestion } from "./types";
import { updateUnansweredQuestions } from "./unanswered-questions";
import { startPushWakes } from "./push-wakes";
import { buildSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";

type SkillArg = Parameters<typeof buildSkillPromptMessage>[0];
type SkillInput = Parameters<typeof buildSkillPromptMessage>[1];
interface SkillMessage {
  attribution: string;
  details: { name: string; args: string };
  content: { text: string }[];
}
import type { AgentSessionLike } from "./omp-types";
import { AgentSessionWrapper, beginGuardedSessionDeletion, resolveForkEntryId, startNewRpcSession } from "./rpc-manager";
import { clearImage } from "./harness-contracts/company-mask";

/** Unwraps a value the original test dereferenced directly: a missing value fails the test instead of passing silently. */
function must<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`);
  return value;
}


type StartedSession = Awaited<ReturnType<typeof startNewRpcSession>>;
/** Every member optional, nested members included; function members keep their real parameters (checked) while results are the fake's own behaviour. */
type DeepPartial<T> = T extends (...args: infer A) => unknown
  ? (...args: A) => unknown
  : T extends readonly (infer E)[]
    ? DeepPartial<E>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> | T[K] }
      : T;

type AgentSessionEvent = Parameters<Parameters<AgentSessionLike["subscribe"]>[0]>[0];
type PromptOpts = NonNullable<Parameters<AgentSessionLike["prompt"]>[1]>;
type CompactOpts = NonNullable<Parameters<AgentSessionLike["compact"]>[1]>;

/** The wrapper must hand every prompt an admission callback; the fakes fire it the way the core does. */
function admit(opts: PromptOpts | undefined): void {
  assert.ok(opts?.onPromptAdmitted);
  opts.onPromptAdmitted();
}

type WrapperEventBus = ConstructorParameters<typeof AgentSessionWrapper>[1];

// The fakes below implement only the members each test exercises.
function makeEventBus() {
  return { on: () => () => {} } as DeepPartial<WrapperEventBus> as WrapperEventBus; // the registry only subscribes
}

/** What a browser client receives for an extension dialog request. */
interface UiEvent {
  id: string;
  method?: string;
  closed?: boolean;
  timeout?: number;
  expiresAt: number;
  background?: boolean;
  options?: unknown;
  optionDetails?: unknown;
  form: { cards: { name: string }[]; fields: { name: string }[]; hidden?: unknown };
}

/** The extension UI context the wrapper hands to extensions; the real type marks every dialog optional. */
interface UiContext {
  askDialog(questions: unknown, options?: Record<string, unknown>): Promise<unknown>;
  formDialog(html: string, options?: Record<string, unknown>): Promise<{ timedOut?: boolean } | undefined>;
  confirm(title: string, message: string): Promise<unknown>;
  select(title: string, options: (string | { label: string; description?: string })[]): Promise<string | undefined>;
  postInboxForm(html: string, name: string, format: (args: { data: unknown }) => unknown): Promise<unknown>;
}

/** `createExtensionUiContext` is private on the wrapper; the tests drive it the way an extension would. */
const uiContextOf = (wrapper: AgentSessionWrapper) => wrapper["createExtensionUiContext"]() as UiContext;

const sendReply = async (wrapper: AgentSessionWrapper, command: Record<string, unknown>) =>
  (await wrapper.send(command)) as Record<string, unknown>;
interface SubagentCard {
  status: string;
  index: number;
  agent: string;
  agentSource: string;
  parentToolCallId: string;
  assignment: string;
}

/** `pendingUiRequests` is private on the wrapper; one test inspects the deadline it tracks. */
const pendingRequestOf = (wrapper: AgentSessionWrapper, id: string) => wrapper["pendingUiRequests"].get(id);

/** The form data object carries no prototype, as the wrapper builds it. */
const nullPrototype = (values: Record<string, unknown>): Record<string, unknown> =>
  Object.assign(Object.create(null) as Record<string, unknown>, values);

/** The deadline a pending dialog request tracks; only some request kinds carry one. */
function expiresAtOf(event: NonNullable<ReturnType<typeof pendingRequestOf>>): unknown {
  return "expiresAt" in event ? event.expiresAt : undefined;
}

const getState = (wrapper: AgentSessionWrapper) => sendReply(wrapper, { type: "get_state" });

// asyncJobManager is a core member outside the AgentSessionLike contract.
function makeInner(overrides: DeepPartial<AgentSessionLike> & { asyncJobManager?: unknown } = {}): AgentSessionLike & { isCompacting: boolean } {
  return Object.assign({
    sessionId: "old-session",
    sessionFile: "/tmp/cuelo-old-session.jsonl",
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    configuredThinkingLevel: () => undefined,
    model: undefined,
    agent: { state: {} },
    extensionRunner: undefined,
    queuedMessageCount: 0,
    getContextUsage: () => undefined,
    getQueuedMessages: () => ({ steering: [], followUp: [] }),
    getTodoPhases: () => [],
    isFastModeEnabled: () => false,
    isFastModeActive: () => false,
    abort: async () => {},
    abortBash: () => {},
    dispose: async () => {},
  }, overrides) as unknown as AgentSessionLike & { isCompacting: boolean };
}

test("clear_queue preserves queued steering images for composer recall", async () => {
  const image = { type: "image", data: "AQID", mimeType: "image/png" };
  const restored = {
    steering: [{ text: "inspect this", images: [image] }],
    followUp: [{ text: "then continue" }],
  };
  const wrapper = new AgentSessionWrapper(
    makeInner({ clearQueue: () => restored }),
    makeEventBus(),
  );

  assert.deepEqual(await wrapper.send({ type: "clear_queue" }), restored);
});

test("web MCP reauthentication stays consumed without touching credentials or starting a prompt", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "cuelo-web-reauth-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({
    mcpServers: { "cuelo-reauth-refusal-fixture": { type: "http", url: "http://127.0.0.1:9/mcp" } },
  }));
  let credentialReads = 0;
  const wrapper = new AgentSessionWrapper(makeInner({
    sessionManager: { getCwd: () => cwd },
    settings: Settings.isolated({ "mcp.enableProjectConfig": true }),
    modelRegistry: {
      get authStorage(): never {
        credentialReads += 1;
        throw new Error("The web client must not enter the OAuth flow");
      },
    },
  }), makeEventBus());
  t.after(() => wrapper.destroy());

  for (const message of [
    "/mcp reauth cuelo-reauth-refusal-fixture",
    "/mcp:REAUTH cuelo-reauth-refusal-fixture",
  ]) {
    const result = await sendReply(wrapper, { type: "execute_slash_command", message });
    assert.equal(result.handled, true);
    assert.equal(result.prompt, undefined);
  }
  for (const message of [
    " /mcp reauth cuelo-reauth-refusal-fixture",
    "/MCP reauth cuelo-reauth-refusal-fixture",
    "\t/mcp reauth cuelo-reauth-refusal-fixture",
  ]) {
    const result = await sendReply(wrapper, { type: "execute_slash_command", message });
    assert.equal(result.prompt, undefined);
  }
  assert.equal(credentialReads, 0);
});

test("concurrent auto turns respect the current session and model ceilings", async (t) => {
  const allowed = Reflect.get(globalThis, Symbol.for("cuelo.webAutoMax"));
  const run = async (ceiling: "xhigh" | "max" | undefined) => {
    let result: boolean | undefined;
    const wrapper = new AgentSessionWrapper(makeInner({
      model: { provider: "fixture", id: "test" },
      settings: Settings.isolated({ "providers.autoThinkingMaxEffort": "max" }),
      thinkingLevelCeiling: ceiling,
      sessionManager: { getEntries: () => [] },
      prompt: async () => {
        await Promise.resolve();
        result = allowed("fixture", "test");
        assert.equal(allowed("fixture", "other"), false);
      },
    }), makeEventBus());
    t.after(() => wrapper.destroy());
    await wrapper.send({ type: "prompt", message: "test" });
    return result;
  };
  assert.deepEqual(await Promise.all([run("xhigh"), run(undefined), run("max")]), [false, true, true]);
  assert.equal(allowed("fixture", "test"), false);
});

test("only a genuine, marked Codex Astra prompt opts into native persistent reasoning", async (t) => {
  const marked = prepareSuperModeSubmission("work", true, "openai-codex").message;
  const calls: boolean[] = [];
  const model = { provider: "openai-codex", id: "gpt-6.3-astra" };
  let replacement: string | undefined;
  const wrapper = new AgentSessionWrapper(makeInner({
    model, sessionManager: { getEntries: () => [] },
    extensionRunner: { hasHandlers: (event: string) => event === "input", emitInput: async () => ({ text: replacement }) },
    prompt: async (_: string, options?: { codexPersistent?: boolean }) => { calls.push(options?.codexPersistent === true); return true; },
  }), makeEventBus());
  t.after(() => { wrapper.destroy(); });
  const send = (message: string, streamingBehavior?: string, internal = false) =>
    wrapper.send({ type: "prompt", message, streamingBehavior }, internal);
  await send(marked);
  await send("ordinary");
  await send(prepareSuperModeSubmission("+persistent\r\nwork", true).message);
  assert.deepEqual(calls.splice(0), [true, false, true]);
  for (const task of ["+persistent\nwork", prepareSuperModeSubmission(marked, false).message,
    marked.replace("+persistent", "example\n+persistent"), marked.replace("work", " "),
    marked.replace("ask", "ASK"), marked.replace("+persistent", "+persistent?"),
    prepareSuperModeSubmission("work", true, "openai").message]) await send(task);
  await send(marked, "steer");
  await send(marked, "followUp");
  await send(marked, undefined, true);
  replacement = marked;
  await send("ordinary");
  replacement = "ordinary";
  await send(marked);
  replacement = undefined;
  model.provider = "openai";
  await send(marked);
  assert.deepEqual(calls, Array(13).fill(false));
});

test("first-turn memory searches the task without changing the prompt or a quoted super-mode example", async (t) => {
  const task = "교차 검토 실패 후 재시도 방법";
  const examples = [
    prepareSuperModeSubmission(task, true).message,
    prepareSuperModeSubmission(task, true, "openai").message,
    prepareSuperModeSubmission(task, true, "openai-codex").message,
    prepareSuperModeSubmission(`+persistent \r\n${task}`, true).message,
  ];
  const literal = prepareSuperModeSubmission(examples[0], false).message;
  const other = ["ordinary", literal, examples[0].replace("ask", "ASK"), examples[0].replace("격리 빌드", "격리 TEST"), "+persistent\nplain"];
  const sent: string[] = [], queries: string[] = [];
  const state = { beforeAgentStartPrompt: async (query: string) => { queries.push(query); } };
  const inner = makeInner({
    sessionManager: { getEntries: () => [] },
    prompt: async (message: string) => {
      sent.push(message);
      await state.beforeAgentStartPrompt(message);
    },
  });
  const wrapper = new AgentSessionWrapper(Object.assign(inner, { getMnemopiSessionState: () => state }), makeEventBus());
  t.after(() => wrapper.destroy("recall-test"));
  for (const message of [...examples, ...other]) await wrapper.send({ type: "prompt", message });
  const empty = prepareSuperModeSubmission("", true).message;
  await wrapper.send({ type: "prompt", message: empty });
  assert.deepEqual(sent, [...examples, ...other, empty]);
  assert.deepEqual(queries, [...examples.map(() => task), ...other, ""]);
});

test("queued success and failure leave the main turn busy, even if a listener disconnects", async (t) => {
  const turn = Promise.withResolvers<boolean>();
  const wrapper = new AgentSessionWrapper(makeInner({
    sessionManager: { getEntries: () => [] },
    prompt: (_message, opts) => {
      if (opts?.streamingBehavior === "steer") return Promise.resolve(true);
      if (opts?.streamingBehavior === "followUp") return Promise.reject(new Error("queue rejected"));
      return turn.promise;
    },
  }), makeEventBus());
  t.after(() => wrapper.destroy("queued-prompt-test"));
  const events: string[] = [];
  const detach = wrapper.onEvent(() => {
    detach();
    throw new Error("controller closed");
  });
  wrapper.onEvent(event => events.push(event.type));
  await wrapper.send({ type: "prompt", message: "main" });
  for (const streamingBehavior of ["steer", "followUp"]) {
    await wrapper.send({ type: "prompt", message: "queued", streamingBehavior });
    assert.equal((await getState(wrapper)).isPromptRunning, true);
    assert.equal(wrapper.isRunning(), true);
    assert.equal(wrapper.isSafelyIdle(), false);
    for (const type of ["handoff", "bash"]) await assert.rejects(wrapper.send({ type }), /session is busy/);
  }
  assert.deepEqual(events, ["prompt_error"]);
  turn.resolve(true);
  await turn.promise;
  assert.equal((await getState(wrapper)).isPromptRunning, false);
  assert.deepEqual(events, ["prompt_error", "prompt_done"]);
});

test("only a failure of the run itself wakes phones as an error, not a rejected side input", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cuelo-side-input-"));
  const previousRoot = process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  const previousSessions = globalThis.__ompSessions;
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = root;
  let turn = Promise.withResolvers<boolean>();
  let aside = Promise.withResolvers<boolean>();
  let emit: (event: AgentSessionEvent) => void = () => {};
  const missing = join(root, "gone");
  const wrapper = new AgentSessionWrapper(makeInner({
    sessionManager: { getEntries: () => [] },
    skillsSettings: { enableSkillCommands: true },
    skills: [{ name: "gone", description: "Removed after it was listed", filePath: join(missing, "SKILL.md"), baseDir: missing }],
    buildUserSkillPrompt: async (skill: SkillArg, input: SkillInput) => buildSkillPromptMessage(skill, input, "user"),
    subscribe: (listener: typeof emit) => { emit = listener; return () => {}; },
    prompt: (_message: string, options?: PromptOpts) => {
      if (options?.streamingBehavior === "aside") { admit(options); return aside.promise; }
      if (options?.streamingBehavior) return Promise.reject(new Error("queue rejected"));
      return turn.promise;
    },
  }), makeEventBus());
  globalThis.__ompSessions = new Map([["old-session", wrapper]]);
  wrapper.start();
  const wakes: string[] = [];
  const stop = startPushWakes({ settleMs: 5, intervalMs: 0, send: async (_, kind) => { wakes.push(kind); } });
  t.after(() => {
    stop();
    wrapper.destroy("side-input-test");
    globalThis.__ompSessions = previousSessions;
    if (previousRoot === undefined) delete process.env.CUELO_EXTERNAL_UPDATE_ROOT;
    else process.env.CUELO_EXTERNAL_UPDATE_ROOT = previousRoot;
    rmSync(root, { recursive: true, force: true });
  });
  const errors: unknown[] = [];
  wrapper.onEvent(event => { if (event.type === "prompt_error") errors.push(event.errorMessage); });
  const wakesAfter = async (step: () => unknown) => {
    await step();
    await delay(25);
    return wakes.splice(0);
  };

  // The second input is a skill whose file is gone, so the core's own loader rejects it.
  for (const [streamingBehavior, message] of [["steer", "queued"], ["followUp", "/skill:gone"]]) {
    assert.deepEqual(await wakesAfter(() => wrapper.send({ type: "prompt", message: "main" })), []);
    assert.deepEqual(await wakesAfter(() => wrapper.send({ type: "prompt", message, streamingBehavior })), []);
    assert.deepEqual(await wakesAfter(() => turn.resolve(true)), ["finished"]);
    turn = Promise.withResolvers<boolean>();
  }
  await wrapper.send({ type: "prompt", message: "main" });
  await wrapper.admitQuestionAnswer("answer");
  assert.deepEqual(await wakesAfter(() => aside.reject(new Error("answer lost"))), []);
  assert.deepEqual(await wakesAfter(() => turn.resolve(true)), ["finished"]);
  assert.equal(errors.length, 3);
  assert.equal(errors[0], "queue rejected");
  assert.match(String(errors[1]), /ENOENT/);
  assert.equal(errors[2], "answer lost");

  // With no run to carry on, the rejected input is all that was asked for.
  assert.deepEqual(await wakesAfter(() => wrapper.send({ type: "prompt", message: "late", streamingBehavior: "steer" })), ["error"]);
  aside = Promise.withResolvers<boolean>();
  await wrapper.admitQuestionAnswer("answer");
  assert.deepEqual(await wakesAfter(() => aside.reject(new Error("answer failed"))), ["error"]);

  turn = Promise.withResolvers<boolean>();
  await wrapper.send({ type: "prompt", message: "main" });
  assert.deepEqual(await wakesAfter(() => turn.reject(new Error("prompt failed"))), ["error"]);
  turn = Promise.withResolvers<boolean>();
  await wrapper.send({ type: "prompt", message: "main" });
  const failedAnswer = [{ role: "assistant", stopReason: "error" }];
  assert.deepEqual(await wakesAfter(() => emit({ type: "agent_end", isTerminal: false, messages: failedAnswer } as unknown as AgentSessionEvent)), []);
  assert.deepEqual(await wakesAfter(() => {
    emit({ type: "agent_end", messages: failedAnswer } as unknown as AgentSessionEvent);
    turn.resolve(true);
  }), ["error"]);
});

test("a run the user stopped is not reported as finished, but the run a queued input opens after it is", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cuelo-run-ending-"));
  const previousRoot = process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  const previousSessions = globalThis.__ompSessions;
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = root;
  let turn = Promise.withResolvers<boolean>();
  let listener: (event: AgentSessionEvent) => void = () => {};
  const emit = (event: object) => listener(event as AgentSessionEvent);
  const end = (stopReason: string) => emit({ type: "agent_end", messages: [{ role: "assistant", stopReason }] });
  const inner = makeInner({
    sessionManager: { getEntries: () => [], getSessionFile: () => undefined },
    subscribe: (next: typeof listener) => { listener = next; return () => {}; },
    prompt: () => turn.promise,
    abort: async () => { end("aborted"); turn.resolve(true); },
    executeBash: async () => {
      Object.assign(inner, { isBashRunning: true });
      await delay(1);
      Object.assign(inner, { isBashRunning: false });
      return {};
    },
  });
  const wrapper = new AgentSessionWrapper(inner, makeEventBus());
  globalThis.__ompSessions = new Map([["old-session", wrapper]]);
  wrapper.start();
  const wakes: string[] = [];
  const stop = startPushWakes({ settleMs: 5, intervalMs: 0, send: async (_, kind) => { wakes.push(kind); } });
  t.after(() => {
    stop();
    wrapper.destroy("run-ending-test");
    globalThis.__ompSessions = previousSessions;
    if (previousRoot === undefined) delete process.env.CUELO_EXTERNAL_UPDATE_ROOT;
    else process.env.CUELO_EXTERNAL_UPDATE_ROOT = previousRoot;
    rmSync(root, { recursive: true, force: true });
  });
  const wakesAfter = async (step: () => unknown) => {
    await step();
    await delay(25);
    return wakes.splice(0);
  };
  const start = async () => {
    turn = Promise.withResolvers<boolean>();
    await wrapper.send({ type: "prompt", message: "main" });
    emit({ type: "agent_start" });
  };
  const finish = () => { end("stop"); turn.resolve(true); };

  await start();
  assert.deepEqual(await wakesAfter(() => wrapper.send({ type: "abort" })), []);
  assert.deepEqual(await wakesAfter(() => wrapper.send({ type: "bash", command: "true" })), ["finished"]);
  await start();
  assert.deepEqual(await wakesAfter(finish), ["finished"]);

  // The core delivers a queued input as soon as the stopped loop ends, so the session never looks idle.
  await start();
  Object.assign(inner, { isStreaming: true });
  assert.deepEqual(await wakesAfter(async () => { await wrapper.send({ type: "abort" }); emit({ type: "agent_start" }); }), []);
  Object.assign(inner, { isStreaming: false });
  assert.deepEqual(await wakesAfter(finish), ["finished"]);

  // A session closed under its run did not finish it.
  await start();
  assert.deepEqual(await wakesAfter(() => {
    globalThis.__ompSessions!.delete("old-session");
    wrapper.destroy("run-ending-test");
  }), []);
});

test("a corrupted image rejection leaves the next text prompt dispatchable", async () => {
  const prompts: { message: unknown; options: unknown }[] = [];
  const events: string[] = [];
  const wrapper = new AgentSessionWrapper(
    makeInner({
      sessionManager: { getEntries: () => [] },
      prompt: async (message: unknown, options: unknown) => {
        prompts.push({ message, options });
      },
    }),
    makeEventBus(),
  );
  wrapper.onEvent((event) => events.push(event.type));

  await assert.rejects(
    wrapper.send({
      type: "prompt",
      message: "",
      images: [{ type: "image", data: "AQI", mimeType: "image/png" }],
    }),
    /valid base64 image data/,
  );
  assert.equal(prompts.length, 0);
  assert.equal((await getState(wrapper)).isPromptRunning, false);

  await wrapper.send({ type: "prompt", message: "send this next" });
  await Promise.resolve();

  assert.deepEqual(prompts, [{
    message: "send this next",
    options: { userInitiated: true },
  }]);
  assert.equal((await getState(wrapper)).isPromptRunning, false);
  assert.deepEqual(events.filter((type) => type === "prompt_done"), ["prompt_done"]);
});

test("dispatches an advertised skill as a user-attributed custom prompt with queued images", async () => {
  const calls: [string, ...unknown[]][] = [];
  const userSkillBuilds: string[] = [];
  const image = { type: "image", data: "AQID", mimeType: "image/png" };
  // Company mode on this PC would try to mask the three-byte fixture and refuse the message.
  clearImage(image.data);
  const skillFile = new URL("./fixtures/slash-skill/SKILL.md", import.meta.url);
  let dispatched = undefined as (() => void) | undefined;
  const dispatchedPromise = new Promise<void>((resolve) => { dispatched = resolve; });
  const wrapper = new AgentSessionWrapper(
    makeInner({
      sessionManager: { getEntries: () => [] },
      skillsSettings: { enableSkillCommands: true },
      skills: [{
        name: "slash-fixture",
        description: "Focused test skill",
        filePath: fileURLToPath(skillFile),
        baseDir: fileURLToPath(new URL("./fixtures/slash-skill/", import.meta.url)),
      }],
      // The session's own builder authorizes model tags in the arguments (18.13.0); the fake delegates to the core renderer and counts the call.
      buildUserSkillPrompt: async (skill: SkillArg, input: SkillInput) => { userSkillBuilds.push(skill.name); return buildSkillPromptMessage(skill, input, "user"); },
      prompt: async (...args: unknown[]) => { calls.push(["plain", ...args]); },
      promptCustomMessage: async (message: unknown, options: unknown) => {
        calls.push(["skill", message, options]);
        must(dispatched)();
        return true;
      },
    }),
    makeEventBus(),
  );
  await wrapper.send({
    type: "prompt",
    message: "/skill:slash-fixture verify",
    images: [image],
    streamingBehavior: "steer",
  });
  await dispatchedPromise;
  assert.equal(calls.length, 1);
  assert.deepEqual(userSkillBuilds, ["slash-fixture"]);
  const [, message, options] = calls[0] as [string, SkillMessage, unknown];
  assert.equal(message.attribution, "user");
  assert.equal(message.details.name, "slash-fixture");
  assert.equal(message.details.args, "verify");
  assert.match(message.content[0].text, /Inspect the supplied argument and attached image together/);
  assert.deepEqual(message.content[1], image);
  assert.deepEqual(options, { streamingBehavior: "steer", queueChipText: "/skill:slash-fixture verify" });
});

test("aborting an extension ask closes only its browser request and leaves the session running", async () => {
  let sessionAborts = 0;
  const wrapper = new AgentSessionWrapper(
    makeInner({
      abort: async () => {
        sessionAborts += 1;
      },
    }),
    makeEventBus(),
  );
  const events: UiEvent[] = [];
  wrapper.onEvent((event) => events.push(event as unknown as UiEvent));
  const context = uiContextOf(wrapper);
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const questions = [{
    id: "direction",
    question: "Continue?",
    options: [{ label: "Continue" }],
  }];

  const first = context.askDialog(questions, { signal: firstAbort.signal });
  const second = context.askDialog(questions, { signal: secondAbort.signal });
  const [firstRequest, secondRequest] = events;
  assert.equal(firstRequest.method, "ask");
  assert.equal(secondRequest.method, "ask");
  assert.notEqual(firstRequest.id, secondRequest.id);

  firstAbort.abort();
  assert.equal(await first, undefined);
  assert.deepEqual(events[2], { ...firstRequest, closed: true });
  assert.equal(events[2].id, firstRequest.id);
  assert.notEqual(events[2].id, secondRequest.id);
  assert.equal(sessionAborts, 0);

  const replayed: UiEvent[] = [];
  wrapper.onEvent((event) => replayed.push(event as unknown as UiEvent));
  assert.deepEqual(replayed, [secondRequest]);

  secondAbort.abort();
  assert.equal(await second, undefined);
});

test("chat receives one complete tool result and no replay data; other subscribers keep the full events", async (t) => {
  const id = "transport-fixture";
  const usage = { tokens: 3000, contextWindow: 6000, percent: 50 };
  const wrapper = new AgentSessionWrapper(makeInner({ sessionId: id, getContextUsage: () => usage }), makeEventBus());
  const previous = globalThis.__ompSessions;
  globalThis.__ompSessions = new Map([[id, wrapper]]);
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    wrapper.destroy();
    globalThis.__ompSessions = previous;
  });
  const req = (suffix: string) => new Request(`http://localhost/api/agent/${id}${suffix}`, {
    headers: { host: "localhost" }, signal: abort.signal,
  });
  const params = { params: Promise.resolve({ id }) };
  const full = await (await getAgentState(req(""), params)).json();
  assert.equal(full.state.sessionId, id);
  assert.deepEqual(full.state.contextUsage, usage);
  assert.deepEqual(await (await getAgentState(req("?view=context"), params)).json(), { running: true, state: { contextUsage: usage } });

  const chat = await GET(req("/events?view=chat"), params);
  const original = await GET(req("/events"), params);
  const end = { type: "tool_execution_end", toolCallId: "c", toolName: "bash", isError: true };
  const result = { content: [{ type: "text", text: "failed" }], details: { exitCode: 1 } };
  const message = { role: "toolResult", toolCallId: "c", ...result, isError: true };
  const answer = { role: "assistant", content: [{ type: "text", text: "retry", textSignature: "signature" }], providerPayload: "opaque" };
  const events = [
    { ...end, result }, { type: "message_start", message }, { type: "message_end", message },
    { type: "message_end", message: answer },
  ];
  for (const event of events) wrapper["emit"](event);
  abort.abort();
  const frames = async (res: Response) => (await res.text()).trim().split("\n\n").slice(1).map((line) => JSON.parse(line.slice(6)));
  assert.deepEqual(await frames(chat), [
    end, { type: "message_end", message },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "retry" }] } },
  ]);
  assert.deepEqual(await frames(original), events);
});

test("chat reconnect restores only current calls, structured wait progress and the partial reply", async (t) => {
  const id = "progress-reconnect";
  const job = { id: "bg_1", status: "running", intent: "Checking\nbuild", label: "command", resultText: "output" };
  const update = { type: "tool_execution_update", toolName: "wait", toolCallId: "w", args: { x: 1 },
    partialResult: { content: [{ type: "text", text: "" }], details: { op: "wait", jobs: [job] } } };
  const wrapper = new AgentSessionWrapper(makeInner({
    sessionId: id, isStreaming: true,
    agent: { state: { pendingToolCalls: new Set(["w", "b"]),
      streamMessage: { role: "assistant", content: [{ type: "text", text: "partial", textSignature: "opaque" }] } } },
    messages: [{ role: "assistant", content: [{ type: "toolCall", id: "b", name: "bash", arguments: {} }] }],
    activeToolExecutionUpdates: () => [update, { ...update, toolCallId: "ended" }],
  }), makeEventBus());
  const previous = globalThis.__ompSessions;
  globalThis.__ompSessions = new Map([[id, wrapper]]);
  const abort = new AbortController();
  t.after(() => { abort.abort(); wrapper.destroy(); globalThis.__ompSessions = previous; });
  const res = await GET(new Request(`http://localhost/api/agent/${id}/events?view=chat`, {
    headers: { host: "localhost" }, signal: abort.signal,
  }), { params: Promise.resolve({ id }) });
  abort.abort();
  const frames = (await res.text()).trim().split("\n\n").map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(frames[0].pendingToolCalls, ["w", "b"]);
  assert.deepEqual(frames.slice(1), [
    { type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } },
    { type: "tool_execution_start", toolCallId: "w", toolName: "wait" },
    { type: "tool_execution_update", toolCallId: "w", toolName: "wait", text: "bg_1: running · Checking build" },
    { type: "tool_execution_start", toolCallId: "b", toolName: "bash" },
  ]);
});

test("an accepted ask closes by ID on both streams and reconnect only replays the newest pending dialog", async (t) => {
  const id = "ask-sync-fixture";
  const wrapper = new AgentSessionWrapper(makeInner({ sessionId: id }), makeEventBus());
  const previous = globalThis.__ompSessions;
  globalThis.__ompSessions = new Map([[id, wrapper]]);
  t.after(() => {
    wrapper.destroy();
    globalThis.__ompSessions = previous;
  });
  const open = async () => {
    const abort = new AbortController();
    t.after(() => abort.abort());
    const response = await GET(new Request(`http://localhost/api/agent/${id}/events`, {
      headers: { host: "localhost" },
      signal: abort.signal,
    }), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 200);
    const body = response.body;
    assert.ok(body);
    const reader = body.getReader();
    const decoder = new TextDecoder();
    return {
      next: async (): Promise<UiEvent> => JSON.parse(decoder.decode((await reader.read()).value).slice(6)),
      close: () => abort.abort(),
    };
  };
  const home = await open();
  const phone = await open();
  const snapshot = (...pendingExtensionUiIds: string[]): { type: "connected"; sessionId: string; pendingExtensionUiIds: string[] } => ({ type: "connected", sessionId: id, pendingExtensionUiIds });
  assert.deepEqual(await home.next(), snapshot());
  assert.deepEqual(await phone.next(), snapshot());
  const context = uiContextOf(wrapper);
  const first = context.askDialog(timedQuestions);
  const second = context.askDialog(timedQuestions);
  const firstRequest = await phone.next();
  const secondRequest = await phone.next();
  assert.deepEqual(await home.next(), firstRequest);
  assert.deepEqual(await home.next(), secondRequest);

  home.close();
  const reconnected = await open();
  assert.deepEqual(await reconnected.next(), snapshot(firstRequest.id, secondRequest.id));
  assert.deepEqual(await reconnected.next(), { ...secondRequest, replayed: true });
  const submitted = {
    kind: "submit",
    results: [{ id: timedQuestions[0].id, customInput: "private answer" }],
  };
  const command = { type: "extension_ui_response", id: firstRequest.id, value: JSON.stringify(submitted) };

  await wrapper.send(command);
  assert.deepEqual(await first, submitted);
  const closed = { type: "extension_ui_closed", id: firstRequest.id };
  assert.deepEqual(await phone.next(), closed);
  assert.deepEqual(await reconnected.next(), closed);
  reconnected.close();

  await wrapper.send(command);
  assert.deepEqual(wrapper.getPendingExtensionUiIds(), [secondRequest.id]);
  await wrapper.send({ type: command.type, id: secondRequest.id, cancelled: true });
  assert.equal(await second, undefined);
  assert.deepEqual(await phone.next(), { type: "extension_ui_closed", id: secondRequest.id });
  const missedClosure = await open();
  assert.deepEqual(await missedClosure.next(), snapshot());
});

const timedQuestions: ExtensionAskDialogQuestion[] = [{
  id: "storage",
  question: "Database?",
  options: [{ label: "SQLite" }, { label: "Postgres" }],
  recommended: 1,
}];
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a timed ask that nobody answers settles with its recommendation and closes the browser request", async () => {
  const wrapper = new AgentSessionWrapper(makeInner(), makeEventBus());
  const events: UiEvent[] = [];
  wrapper.onEvent((event) => events.push(event as unknown as UiEvent));
  const context = uiContextOf(wrapper);

  const answer = context.askDialog(timedQuestions, { timeout: 40 });
  const [request] = events;
  assert.equal(request.timeout, 40);
  assert.deepEqual(await answer, {
    kind: "submit",
    results: [{
      id: "storage",
      question: "Database?",
      options: ["SQLite", "Postgres"],
      multi: false,
      selectedOptions: ["Postgres"],
      timedOut: true,
    }],
  });
  assert.deepEqual(events.at(-1), { ...request, closed: true });
  const replayed: UiEvent[] = [];
  wrapper.onEvent((event) => replayed.push(event as unknown as UiEvent));
  assert.deepEqual(replayed, []);

  // A late browser answer for the closed request is ignored.
  await wrapper.send({ type: "extension_ui_response", id: request.id, value: "{}" });
});

test("choosing or typing in a timed ask restarts its wait so the recommendation never overwrites the answer", async () => {
  const wrapper = new AgentSessionWrapper(makeInner(), makeEventBus());
  const events: UiEvent[] = [];
  wrapper.onEvent((event) => events.push(event as unknown as UiEvent));
  const context = uiContextOf(wrapper);

  let settled = false;
  // 여유를 150ms 이상 둔다(11-02 공개 CI: 80ms 제한에 50ms+50ms 대기는 느린 러너에서 첫 대기 중 마감이 지나 실패했다).
  const answer = context.askDialog(timedQuestions, { timeout: 1000 }).then((value) => {
    settled = true;
    return value;
  });
  const [request] = events;
  await delay(300);
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: "activity" });
  await delay(850);
  assert.equal(settled, false, "the original deadline passed but activity extended it");
  assert.equal(events.length, 1, "activity does not re-send the request to the browser");
  const replayed: UiEvent[] = [];
  wrapper.onEvent((event) => replayed.push(event as unknown as UiEvent));
  assert.equal(replayed[0].id, request.id);
  assert.ok(replayed[0].expiresAt > request.expiresAt, "a reconnect replay carries the extended deadline");

  const submitted = { kind: "submit", results: [{ id: "storage", question: "Database?", options: ["SQLite", "Postgres"], multi: false, selectedOptions: ["SQLite"] }] };
  await wrapper.send({ type: "extension_ui_response", id: request.id, value: JSON.stringify(submitted) });
  assert.deepEqual(await answer, submitted);
  await delay(400);
  assert.equal(events.some((event) => event.closed), false, "the cleared timer never fires after the answer");
});

test("an ask without a valid recommendation still cancels at its deadline and ignores activity when untimed", async () => {
  const wrapper = new AgentSessionWrapper(makeInner(), makeEventBus());
  const events: UiEvent[] = [];
  wrapper.onEvent((event) => events.push(event as unknown as UiEvent));
  const context = uiContextOf(wrapper);

  const noRecommendation = [{ ...timedQuestions[0], recommended: undefined }];
  assert.equal(await context.askDialog(noRecommendation, { timeout: 20 }), undefined);
  assert.equal(must(events.at(-1)).closed, true);

  const untimed = context.askDialog(timedQuestions, {});
  const request = events.at(-1);
  assert.ok(request);
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: "activity" });
  await wrapper.send({ type: "extension_ui_response", id: request.id, cancelled: true });
  assert.equal(await untimed, undefined);
});

const FORM_HTML = `<form>
<p>Which database?</p>
<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
<label><input type="radio" name="db" value="pg"> Postgres</label>
<label>Replicas <input type="number" name="replicas" min="1" max="9" value="3" required></label>
<input type="hidden" name="ticket" value="T-1">
</form>`;
const FORM_DEFAULTS = { ticket: "T-1", db: "sqlite", replicas: 3 };
const FORM_ACTIVITY = "activity:form:";

function makeFormWrapper(archiveDir?: string) {
  const wrapper = new AgentSessionWrapper(
    makeInner({ sessionManager: { getCwd: () => process.cwd() } }),
    makeEventBus(), undefined, undefined, archiveDir,
  );
  const events: UiEvent[] = [];
  wrapper.onEvent((event) => events.push(event as unknown as UiEvent));
  return { wrapper, events, context: uiContextOf(wrapper) };
}

const DECK_HTML = `<form><booldeck>
  <card name="a">How about this one?</card>
  <card name="b">And this one?</card>
  <card name="c">The optional example?</card>
</booldeck></form>`;

test("a web deck sends cards, rejects a mistyped verdict, and forwards explicit yes/no answers", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  await assert.rejects(context.formDialog(DECK_HTML.replace('name="b"', 'name="a"'), {}), /uniquely named cards/);
  assert.equal(events.length, 0, "a definition rejected by the host is not emitted");
  const answer = context.formDialog(DECK_HTML, {});
  while (events.length === 0) await delay(5);
  const [request] = events;
  assert.deepEqual(request.form.cards.map(card => card.name), ["a", "b", "c"]);
  const response = { type: "extension_ui_response", id: request.id };
  await assert.rejects(wrapper.send({ ...response, value: '{"a":"yes"}' }), /a: wrong value/);
  assert.deepEqual(wrapper.getPendingExtensionUiIds(), [request.id]);
  await wrapper.send({ ...response, value: '{"a":true,"b":false,"unknown":true}' });
  assert.deepEqual(await answer, { data: { a: true, b: false } });
});

test("an ordered timed-deck snapshot keeps a false verdict and leaves other cards unanswered", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  const answer = context.formDialog(DECK_HTML, { timeout: 200 });
  while (events.length === 0) await delay(5);
  const [request] = events;
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: `${FORM_ACTIVITY}v2:tab:2:{"b":false}` });
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: `${FORM_ACTIVITY}v2:tab:1:{"a":true,"b":true}` });
  assert.deepEqual(await answer, { data: { b: false }, timedOut: true });
});

test("ask archive tracks interruptions, timeout, cancellation, dismiss and close but drops accepted answers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-archive-events-"));
  try {
    const wrapper = new AgentSessionWrapper(makeInner({
      sessionManager: { getCwd: () => dir }, prompt: async (_: unknown, opts?: PromptOpts) => { admit(opts); return true; },
    }), makeEventBus(), undefined, undefined, dir);
    const ui = uiContextOf(wrapper);
    const records = () => updateUnansweredQuestions(undefined, dir);
    const controller = new AbortController();
    const skip = ui.formDialog(FORM_HTML, { askToolCallId: "skip", signal: controller.signal, askInterrupted: () => true });
    while (!wrapper.getPendingExtensionUiIds().length) await delay(1);
    controller.abort(); await skip;
    const timeout = await ui.formDialog(FORM_HTML, { askToolCallId: "auto", timeout: 5 });
    assert.equal(must(timeout).timedOut, true);
    for (const [name, fields] of [["cancel", { cancelled: true }], ["done", { value: JSON.stringify(FORM_DEFAULTS) }]] as [string, Record<string, unknown>][]) {
      const form = ui.formDialog(FORM_HTML, { askToolCallId: name });
      while (!wrapper.getPendingExtensionUiIds().length) await delay(1);
      await wrapper.send({ type: "extension_ui_response", id: wrapper.getPendingExtensionUiIds()[0], ...fields });
      await form;
    }
    await ui.postInboxForm(FORM_HTML, "dismiss", () => []);
    await wrapper.send({ type: "extension_ui_response", id: wrapper.getPendingExtensionUiIds()[0], cancelled: true });
    await ui.postInboxForm(FORM_HTML, "close", () => []);
    wrapper.destroy("archive-test");
    assert.deepEqual(records().map(r => [r.toolCallId, r.reason]), [["skip","interrupted"],["auto","timeout"],["cancel","cancelled"],["dismiss","dismissed"],["close","session-closed"]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unwritable archive cannot strand a blocking ask or permit duplicate inbox delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "cuelo-archive-disk-"));
  const dir = join(root, "profile"), saved = join(root, "saved");
  let calls = 0;
  const wrapper = new AgentSessionWrapper(makeInner({ sessionManager: { getCwd: () => root },
    prompt: async (_: unknown, opts?: PromptOpts) => { calls++; admit(opts); return true; } }), makeEventBus(), undefined, undefined, dir);
  try {
    const ui = uiContextOf(wrapper);
    const ac = new AbortController();
    const blocking = ui.formDialog(FORM_HTML, { askToolCallId: "blocked", signal: ac.signal });
    while (!wrapper.getPendingExtensionUiIds().length) await delay(1);
    await ui.postInboxForm(FORM_HTML, "background", async () => [{ type: "text", text: "answer" }]);
    const [, id] = wrapper.getPendingExtensionUiIds();
    renameSync(dir, saved); writeFileSync(dir, "not a directory");
    ac.abort(); assert.equal(await blocking, undefined);
    const cmd = { type: "extension_ui_response", id, value: JSON.stringify(FORM_DEFAULTS) };
    await wrapper.send(cmd); await wrapper.send(cmd); assert.equal(calls, 1);
    const another = ui.formDialog(FORM_HTML, { askToolCallId: "disk-down", timeout: 5 });
    assert.equal(must(await another).timedOut, true);
    assert.deepEqual(wrapper.getPendingExtensionUiIds(), []);
    rmSync(dir); renameSync(saved, dir);
    assert.deepEqual(updateUnansweredQuestions(undefined, dir).map(q => [q.toolCallId, q.reason]), [["blocked","cancelled"]]);
  } finally { wrapper.destroy("archive-disk-test"); rmSync(root, { recursive: true, force: true }); }
});

test("inbox forms stay answerable beside blocking dialogs without keeping the model busy", async () => {
  const prompts: { text: string; options: PromptOpts | undefined }[] = [];
  const turn = Promise.withResolvers();
  const wrapper = new AgentSessionWrapper(makeInner({
    sessionManager: { getCwd: () => process.cwd() },
    prompt: (text: string, options?: PromptOpts) => { prompts.push({ text, options }); admit(options); return turn.promise; },
  }), makeEventBus());
  const ui = uiContextOf(wrapper);
  const format = async ({ data }: { data: unknown }) => [{ type: "text", text: JSON.stringify(data) }];
  await assert.rejects(ui.postInboxForm('<form><label>Approve deployment?<input name="a"></label></form>', "bad", format), /blocking ask/);
  await assert.rejects(ui.postInboxForm('<form><booldeck><card name="a">Approve deployment?</card></booldeck></form>', "bad-deck", format), /blocking ask/);
  await ui.postInboxForm(DECK_HTML, "first", format);
  await ui.postInboxForm(FORM_HTML, "second", format);
  assert.equal(wrapper.isWaitingForUser(), false);
  assert.equal(wrapper.isRunning(), false);
  const blocking = ui.confirm("Confirm", "Approve?");
  const replay: UiEvent[] = [];
  wrapper.onEvent(event => replay.push(event as unknown as UiEvent))();
  assert.deepEqual(replay.map(e => [e.method, !!e.background]), [["form", true], ["form", true], ["confirm", false]]);
  const response = { type: "extension_ui_response", id: replay[0].id, value: '{"a":true,"b":false}' };
  await assert.rejects(wrapper.send({ ...response, value: "bad" }), /Invalid answers/);
  await Promise.all([wrapper.send(response), wrapper.send(response)]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].text, /first: the user's answer \(not approval\)/);
  assert.match(prompts[0].text, /\{"a":true,"b":false\}/);
  assert.equal(must(prompts[0].options).streamingBehavior, "aside");
  assert.deepEqual(wrapper.getPendingExtensionUiIds(), replay.slice(1).map(e => e.id));
  await wrapper.send({ type: "extension_ui_response", id: replay[2].id, confirmed: true });
  assert.equal(await blocking, true);
  turn.resolve(true);
});

test("a select with described options reaches clients as labels and is answered by label", async () => {
  const wrapper = new AgentSessionWrapper(makeInner({}), makeEventBus());
  const ui = uiContextOf(wrapper);
  const requests: UiEvent[] = [];
  wrapper.onEvent(event => requests.push(event as unknown as UiEvent));
  const described = ui.select("Allow text tool calls?", [{ label: "Keep off", description: "Refuse such calls." }, "Enable"]);
  assert.deepEqual(requests[0].options, ["Keep off", "Enable"]);
  assert.deepEqual(requests[0].optionDetails, [{ description: "Refuse such calls." }, {}]);
  await wrapper.send({ type: "extension_ui_response", id: requests[0].id, value: "Keep off" });
  assert.equal(await described, "Keep off");
  const plain = ui.select("Pick", ["A"]);
  const second = must(requests.at(-1));
  assert.equal("optionDetails" in second, false);
  await wrapper.send({ type: "extension_ui_response", id: second.id, value: "A" });
  assert.equal(await plain, "A");
});

test("formDialog shows the form as data and resolves the validated answers", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  const answer = context.formDialog(FORM_HTML, {});
  while (events.length === 0) await delay(5);
  const [request] = events;
  assert.equal(request.method, "form");
  assert.equal(request.timeout, undefined);
  assert.deepEqual(request.form.fields.map((field) => field.name), ["db", "replicas"]);
  assert.deepEqual(request.form.hidden, [["ticket", "T-1"]]);
  assert.equal(JSON.stringify(request).includes("<form"), false, "the browser never receives the agent's markup");

  const picked = { db: "pg", replicas: 5, ticket: "ignored" };
  await wrapper.send({ type: "extension_ui_response", id: request.id, value: JSON.stringify(picked) });
  assert.deepEqual(await answer, { data: { ticket: "T-1", db: "pg", replicas: 5 } });
});

test("formDialog refuses answers that break the form's rules and keeps waiting for a valid one", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  const answer = context.formDialog(FORM_HTML, {});
  while (events.length === 0) await delay(5);
  const [request] = events;

  await assert.rejects(
    wrapper.send({ type: "extension_ui_response", id: request.id, value: JSON.stringify({ db: "pg", replicas: 42 }) }),
    /replicas: Must be at most 9/,
  );
  await assert.rejects(wrapper.send({ type: "extension_ui_response", id: request.id, value: "not json" }), /Invalid answers/);
  const replayed: UiEvent[] = [];
  wrapper.onEvent((event) => replayed.push(event as unknown as UiEvent));
  assert.equal(replayed[0]?.id, request.id, "the request is still pending");
  assert.deepEqual(events, [request], "a rejected response broadcasts no closure");

  await wrapper.send({ type: "extension_ui_response", id: request.id, value: JSON.stringify({ db: "sqlite", replicas: 2 }) });
  assert.deepEqual(await answer, { data: { ticket: "T-1", db: "sqlite", replicas: 2 } });
  assert.deepEqual(events.at(-1), { type: "extension_ui_closed", id: request.id });
});

test("cancelling a form resolves undefined, and an aborted signal closes the card", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  const cancelled = context.formDialog(FORM_HTML, {});
  while (events.length === 0) await delay(5);
  const cancelledRequest = events[0];
  await wrapper.send({ type: "extension_ui_response", id: cancelledRequest.id, cancelled: true });
  assert.equal(await cancelled, undefined);
  assert.deepEqual(events.at(-1), { type: "extension_ui_closed", id: cancelledRequest.id });

  const abort = new AbortController();
  const aborted = context.formDialog(FORM_HTML, { signal: abort.signal });
  while (events.length < 3) await delay(5);
  const abortedRequest = events[2];
  abort.abort();
  assert.equal(await aborted, undefined);
  assert.deepEqual(events.at(-1), { ...abortedRequest, closed: true });
  const replayed: UiEvent[] = [];
  wrapper.onEvent((event) => replayed.push(event as unknown as UiEvent));
  assert.deepEqual(replayed, []);

  const already = new AbortController();
  already.abort();
  const before = events.length;
  assert.equal(await context.formDialog(FORM_HTML, { signal: already.signal }), undefined);
  assert.equal(events.length, before, "an already-aborted call never shows a card");
});

test("a timed form submits the latest reported values with timedOut when nobody answers", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  const answer = context.formDialog(FORM_HTML, { timeout: 1000 });
  while (events.length === 0) await delay(5);
  const [request] = events;
  assert.equal(request.timeout, 1000);

  await delay(300);
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: FORM_ACTIVITY + JSON.stringify({ db: "pg", replicas: 4 }) });
  await delay(300);
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: FORM_ACTIVITY + JSON.stringify({ db: "pg", replicas: 6 }) });
  assert.deepEqual(await answer, { data: { ticket: "T-1", db: "pg", replicas: 6 }, timedOut: true });
  assert.deepEqual(events.at(-1), { ...request, closed: true });
});

test("a timed form nobody touched, or whose snapshot breaks the rules, submits the defaults", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  const untouched = await context.formDialog(FORM_HTML, { timeout: 30 });
  assert.deepEqual(untouched, { data: nullPrototype(FORM_DEFAULTS), timedOut: true });

  const invalid = context.formDialog(FORM_HTML, { timeout: 150 });
  while (events.length < 2) await delay(5);
  await wrapper.send({ type: "extension_ui_input", id: events[1].id, data: FORM_ACTIVITY + JSON.stringify({ db: "pg", replicas: 99 }) });
  assert.deepEqual(await invalid, { data: nullPrototype(FORM_DEFAULTS), timedOut: true });
});

// Ordered activity: `activity:form:v2:<editor>:<seq>:<values JSON>`, one editor id per open card.
const orderedActivity = (editor: string, seq: number, values: unknown) => `${FORM_ACTIVITY}v2:${editor}:${seq}:${JSON.stringify(values)}`;

test("a timed form keeps the newest edit when an older report from the same card arrives late (#83)", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  const answer = context.formDialog(FORM_HTML, { timeout: 600 });
  while (events.length === 0) await delay(5);
  const [request] = events;

  await wrapper.send({ type: "extension_ui_input", id: request.id, data: orderedActivity("tab-a", 2, { db: "pg", replicas: 6 }) });
  const acceptedExpiry = expiresAtOf(must(pendingRequestOf(wrapper, request.id)));
  await delay(50);
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: orderedActivity("tab-a", 1, { db: "pg", replicas: 4 }) });
  assert.equal(expiresAtOf(must(pendingRequestOf(wrapper, request.id))), acceptedExpiry, "a stale report does not extend the wait");
  // A report in the old format after an ordered one cannot roll the values back either.
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: FORM_ACTIVITY + JSON.stringify({ db: "sqlite", replicas: 1 }) });
  assert.deepEqual(await answer, { data: { ticket: "T-1", db: "pg", replicas: 6 }, timedOut: true });
});

test("a timed form open in two tabs submits the values of the tab edited last", async () => {
  const { wrapper, events, context } = makeFormWrapper();
  const answer = context.formDialog(FORM_HTML, { timeout: 600 });
  while (events.length === 0) await delay(5);
  const [request] = events;

  await wrapper.send({ type: "extension_ui_input", id: request.id, data: orderedActivity("tab-a", 5, { db: "pg", replicas: 6 }) });
  // A second tab (or the same card after a reload) starts its own count at 1 and still counts as newer.
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: orderedActivity("tab-b", 1, { db: "sqlite", replicas: 2 }) });
  await wrapper.send({ type: "extension_ui_input", id: request.id, data: orderedActivity("tab-a", 4, { db: "pg", replicas: 8 }) });
  assert.deepEqual(await answer, { data: { ticket: "T-1", db: "sqlite", replicas: 2 }, timedOut: true });
});

test("latest-session fork resolution is atomic and preserves explicit tree targets", () => {
  const branch = [
    { id: "user-old", type: "message", message: { role: "user" } },
    { id: "assistant", type: "message", message: { role: "assistant" } },
    { id: "custom", type: "custom" },
    { id: "user-latest", type: "message", message: { role: "user" } },
  ];

  assert.equal(resolveForkEntryId(branch), "user-latest");
  assert.equal(resolveForkEntryId(branch, "explicit-entry"), "explicit-entry");
  assert.equal(resolveForkEntryId([{ id: "assistant", type: "message", message: { role: "assistant" } }]), undefined);
});

test("RPC handoff reports distinct running state and rejects concurrent mutations", async () => {
  let finishHandoff = undefined as (() => void) | undefined;
  const inner = makeInner({
    compact: () => new Promise<never>((_, reject) => {
      finishHandoff = () => reject(new CompactionCancelledError());
    }),
  });
  const wrapper = new AgentSessionWrapper(inner, makeEventBus());
  const handoff = wrapper.send({ type: "handoff", customInstructions: "focus" });
  await Promise.resolve();

  const state = await getState(wrapper);
  assert.equal(state.isHandoffRunning, true);
  assert.equal(state.isCompacting, false);
  await assert.rejects(
    wrapper.send({ type: "fork" }),
    /Cannot modify the session while a handoff is in progress/,
  );
  await assert.rejects(
    wrapper.send({ type: "handoff" }),
    /Cannot modify the session while a handoff is in progress/,
  );

  must(finishHandoff)();
  assert.deepEqual(await handoff, { cancelled: true });
  assert.equal(wrapper.isAlive(), true);
  wrapper.destroy();
});

test("get_state reports how long the compaction in flight has run so a reopened tab keeps counting", async () => {
  let listener = undefined as ((event: AgentSessionEvent) => void) | undefined;
  // The wrapper still understands compaction_start/compaction_end, which omp's current event type no longer lists.
  const emitCompaction = (event: { type: "auto_compaction_start" | "compaction_start" | "compaction_end"; reason?: string }) =>
    must(listener)(event as unknown as AgentSessionEvent);
  const inner = makeInner({
    sessionManager: { getEntries: () => [] },
    subscribe: (fn: (event: AgentSessionEvent) => void) => {
      listener = fn;
      return () => {};
    },
  });
  const wrapper = new AgentSessionWrapper(inner, makeEventBus());
  wrapper.start();
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    emitCompaction({ type: "auto_compaction_start", reason: "threshold" });
    inner.isCompacting = true;
    now += 42_000;
    // A bare compaction_start of the same run must not restart the clock or drop the trigger.
    emitCompaction({ type: "compaction_start" });
    now += 3_000;
    assert.deepEqual((await getState(wrapper)).compaction, { elapsedMs: 45_000, reason: "threshold" });

    emitCompaction({ type: "compaction_end" });
    inner.isCompacting = false;
    assert.equal((await getState(wrapper)).compaction, null);

    emitCompaction({ type: "compaction_start" });
    inner.isCompacting = true;
    now += 5_000;
    assert.deepEqual((await getState(wrapper)).compaction, { elapsedMs: 5_000, reason: null });
  } finally {
    Date.now = realNow;
    wrapper.destroy();
  }
});

test("RPC handoff compacts in place and keeps the session serving", async () => {
  let receivedInstructions: string | undefined;
  const inner = makeInner({
    compact: async (instructions?: string, options?: CompactOpts) => {
      assert.equal(must(options).mode, "handoff");
      receivedInstructions = instructions;
      return { document: "handoff context" };
    },
  });
  const wrapper = new AgentSessionWrapper(inner, makeEventBus());

  // omp 18 commits the handoff document as this session's compaction entry
  // instead of minting a replacement, so there is no id to hand back and the
  // wrapper must survive to keep serving the same session.
  assert.deepEqual(
    await wrapper.send({ type: "handoff", customInstructions: "focus exactly here" }),
    { cancelled: false },
  );

  assert.equal(receivedInstructions, "focus exactly here");
  assert.equal(inner.sessionId, "old-session");
  assert.equal(inner.sessionFile, "/tmp/cuelo-old-session.jsonl");
  assert.equal(wrapper.isAlive(), true);
  wrapper.destroy();
});

test("drain stop cancels a running background task job as a shutdown, waits for its process to exit, and delivers nothing", async () => {
  const delivered: string[] = [];
  const manager = new AsyncJobManager({ maxRunningJobs: 4, onJobComplete: async (jobId: string) => { delivered.push(jobId); } });
  const started = Promise.withResolvers();
  let childPid = 0;
  // task child job과 같은 계약: job signal이 abort되면 그 안에서 돌던 프로세스가 끝나야 job이 끝난다.
  let abortReason: unknown;
  const jobId = manager.register("task", "ScalpExitBacktest", async ({ signal }) => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    assert.ok(child.pid);
    childPid = child.pid;
    const exited = Promise.withResolvers();
    child.once("exit", exited.resolve);
    signal.addEventListener("abort", () => { abortReason = signal.reason; child.kill(); }, { once: true });
    started.resolve();
    await exited.promise;
    return "child finished";
  });
  await started.promise;
  const wrapper = new AgentSessionWrapper(makeInner({ asyncJobManager: manager }), makeEventBus());

  assert.deepEqual(await wrapper.stopForDrain(Date.now() + 5_000), { held: [] });
  assert.equal(must(manager.getJob(jobId)).status, "cancelled");
  // 이 이유여야 코어 실행기가 task child를 tombstone 없이 park해 재시작 뒤 되살릴 수 있다.
  assert.equal(abortReason, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
  assert.throws(() => process.kill(childPid, 0), /ESRCH/);
  // 취소된 job은 결과를 배달하지 않아 drain된 세션의 턴을 다시 깨우지 않는다.
  const settle = Promise.withResolvers();
  setTimeout(settle.resolve, 50);
  await settle.promise;
  assert.deepEqual(delivered, []);
  wrapper.destroy();
  await manager.dispose({ timeoutMs: 1_000 });
});

test("drain stop names a job that ignores cancellation at the deadline", async () => {
  const manager = new AsyncJobManager({ maxRunningJobs: 4 });
  const stuck = Promise.withResolvers<string>();
  manager.register("task", "stuck-child", () => stuck.promise);
  const wrapper = new AgentSessionWrapper(makeInner({ asyncJobManager: manager }), makeEventBus());

  const startedAt = Date.now();
  assert.deepEqual(await wrapper.stopForDrain(Date.now() + 200), { held: ["jobs"] });
  assert.ok(Date.now() - startedAt < 2_000);

  stuck.resolve("late");
  wrapper.destroy();
  await manager.dispose({ timeoutMs: 1_000 });
});

test("drain stop aborts a subagent again when it is still running after its first abort, and leaves nothing behind", async () => {
  const bus = new EventBus();
  const wrapper = new AgentSessionWrapper(makeInner(), bus);
  const frame = { id: "DrainMaker", index: 0, agent: "maker", agentSource: "bundled", description: "측정" };
  bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...frame, status: "started" });
  let aborts = 0;
  // The first abort ends a turn whose queued message has already started the next one.
  const session = { agent: {}, abort: async () => {
    if (++aborts === 2) bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...frame, status: "aborted" });
  } };
  const registry = AgentRegistry.global();
  registry.register({ id: frame.id, displayName: "maker", kind: "sub", session } as unknown as Parameters<typeof registry.register>[0]);
  try {
    assert.equal(wrapper.isRunning(), true);
    assert.deepEqual(await wrapper.stopForDrain(Date.now() + 5_000), { held: [] });
    assert.equal(aborts, 2);
    assert.equal(wrapper.isRunning(), false);
  } finally {
    registry.unregister(frame.id);
    wrapper.destroy();
  }
});

test("get_subagents keeps a parked Maker's card identity when a cold revive wakes it in the same process", async () => {
  const bus = new EventBus();
  const wrapper = new AgentSessionWrapper(makeInner(), bus);
  const listed = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const [card] = (await sendReply(wrapper, { type: "get_subagents" })).subagents as SubagentCard[];
    return card;
  };
  const sessionFile = "/tmp/cuelo-old-session/Maker.jsonl";
  const dispatch = { id: "Maker", index: 2, agent: "maker", agentSource: "bundled", sessionFile, parentToolCallId: "toolu_A" };
  const title = "TASK_TITLE: 카드 유지 확인\n본문";
  bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...dispatch, description: "측정", status: "started" });
  bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { ...dispatch, task: title, assignment: title, progress: { id: "Maker", status: "running" } });
  bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...dispatch, description: "측정", status: "completed" });
  // persisted-revive.ts의 wake 턴 프레임: dispatch tool call·index·description 없이 자식 id를 agent로 싣는다.
  const cold = { id: "Maker", index: 0, agent: "Maker", agentSource: "user", sessionFile };
  bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...cold, status: "started" });
  bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { ...cold, task: "이어서 하세요", progress: { id: "Maker", status: "running" } });

  const running = await listed();
  assert.equal(running.status, "running");
  assert.deepEqual(
    [running.index, running.agent, running.agentSource, running.parentToolCallId, running.assignment],
    [2, "maker", "bundled", "toolu_A", title],
  );

  bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...cold, status: "completed" });
  const settled = await listed();
  assert.equal(settled.status, "completed");
  assert.deepEqual([settled.index, settled.agent, settled.parentToolCallId], [2, "maker", "toolu_A"]);
  wrapper.destroy();
});

test("a resent create request gets the session its first attempt started instead of starting another", async (t) => {
  const previous = globalThis.__ompNewSessionRequests;
  t.after(() => { globalThis.__ompNewSessionRequests = previous; });
  // 서버는 첫 시도로 세션을 만들었지만 클라이언트가 응답을 받지 못한 상황이다.
  const created = { session: { isAlive: () => true }, realSessionId: "created-before-response-lost" } as unknown as StartedSession;
  let finishStart = undefined as ((started: StartedSession) => void) | undefined;
  const starting = new Promise<StartedSession>((resolve) => { finishStart = resolve; });
  globalThis.__ompNewSessionRequests = new Map([["create-1", { starting, expiresAt: Date.now() + 60_000 }]]);
  const locksBefore = [...(globalThis.__ompStartLocks?.keys() ?? [])];

  // 첫 시도가 아직 시작 중일 때 온 재전송도, 끝난 뒤 온 재전송도 같은 세션을 받는다.
  const resentWhileStarting = startNewRpcSession("create-1", "/tmp");
  must(finishStart)(created);
  assert.equal(await resentWhileStarting, created);
  assert.equal(await startNewRpcSession("create-1", "/tmp"), created);
  assert.deepEqual([...(globalThis.__ompStartLocks?.keys() ?? [])], locksBefore);
});

// 입력 hook마다 따로 풀 수 있는 gate를 두고, 삭제 예약이 이 래퍼를 찾도록 registry에 올린다.
function makeGatedInputSession(t: TestContext, sessionId: string) {
  const prompts: unknown[] = [];
  const inputs: { text: string; gate: PromiseWithResolvers<unknown> }[] = [];
  const wrapper = new AgentSessionWrapper(makeInner({
    sessionId,
    sessionManager: { getEntries: () => [] },
    extensionRunner: {
      hasHandlers: (event: string) => event === "input",
      emitInput: (text: string) => {
        const gate = Promise.withResolvers();
        inputs.push({ text, gate });
        return gate.promise;
      },
    },
    prompt: async (message: unknown) => { prompts.push(message); },
  }), makeEventBus());
  const previous = globalThis.__ompSessions;
  globalThis.__ompSessions = new Map([[sessionId, wrapper]]);
  t.after(() => {
    wrapper.destroy();
    globalThis.__ompSessions = previous;
  });
  return { wrapper, prompts, inputs };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a rejected input hook wakes as an error only if no real turn took over", async (t) => {
  const { wrapper, inputs, prompts } = makeGatedInputSession(t, "hook-outcome");
  const wakes: string[] = [];
  const events: string[] = [];
  wrapper.onEvent(event => events.push(event.type));
  const stop = startPushWakes({ settleMs: 1, intervalMs: 0, send: async (_, kind) => { wakes.push(kind); } });
  t.after(stop);
  const send = (message: string) => wrapper.send({ type: "prompt", message });
  const reject = async (request: Promise<unknown>, index: number) => {
    inputs[index].gate.reject(new Error("rejected in input"));
    await assert.rejects(request, /rejected in input/);
    await delay(15);
    return wakes.splice(0);
  };

  const standalone = send("request");
  await settle();
  assert.deepEqual(await reject(standalone, 0), ["error"]);
  assert.equal(wrapper.runEnding, "failed");
  assert.deepEqual(prompts, []);
  assert.deepEqual(events, []); // The HTTP rejection already carries the error.

  const cancelled = send("stopped");
  await settle();
  await wrapper.send({ type: "abort" });
  assert.deepEqual(await reject(cancelled, 1), []);
  assert.equal(wrapper.runEnding, "stopped");

  const slow = send("slow hook");
  const winner = send("won");
  await settle();
  inputs[3].gate.resolve(undefined);
  await winner;
  await settle();
  assert.deepEqual(await reject(slow, 2), ["finished"]);
  assert.equal(wrapper.runEnding, null);
  assert.deepEqual(prompts, ["won"]);
  assert.deepEqual(events, ["prompt_done"]);

  const stale = send("still preparing");
  await settle();
  await wrapper.send({ type: "abort" });
  const failedRetry = send("retry rejected");
  await settle();
  assert.deepEqual(await reject(failedRetry, 5), []);
  inputs[4].gate.resolve(undefined);
  await assert.rejects(stale, /cancelled before dispatch/);
  await delay(15);
  assert.deepEqual(wakes.splice(0), ["error"]);

  const failedFirst = send("rejected first");
  const valid = send("still valid");
  await settle();
  assert.deepEqual(await reject(failedFirst, 6), []);
  inputs[7].gate.resolve(undefined);
  await valid;
  await delay(15);
  assert.deepEqual(wakes, ["finished"]);
  assert.equal(wrapper.runEnding, null);
  assert.deepEqual(prompts, ["won", "still valid"]);
  assert.deepEqual(events, ["prompt_done", "prompt_done"]);
});

test("stop during an input hook refuses the HTTP prompt and leaves the next send usable", async (t) => {
  const id = "stopped-input";
  const { wrapper, prompts, inputs } = makeGatedInputSession(t, id);
  const events: string[] = [];
  wrapper.onEvent(event => events.push(event.type));
  const pending = postAgentCommand(new Request(`http://127.0.0.1:30141/api/agent/${id}`, {
    method: "POST",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
    body: JSON.stringify({ type: "prompt", message: "stop this" }),
  }), { params: Promise.resolve({ id }) });
  await settle();
  assert.equal(inputs[0].text, "stop this");
  assert.equal(wrapper.isRunning(), true);
  assert.equal(wrapper.isPromptRunning, true);
  assert.equal((await getState(wrapper)).isPromptRunning, true);
  for (const type of ["handoff", "bash"]) await assert.rejects(wrapper.send({ type }), /session is busy/);
  await assert.rejects(wrapper.sendInternalPrompt("wake while preparing"), /session is busy/);
  await wrapper.send({ type: "abort" });
  inputs[0].gate.resolve({ text: "transformed" });
  const response = await pending;
  assert.equal(response.ok, false);
  assert.deepEqual(await response.json(), { error: "Input cancelled before dispatch", code: "prompt_rejected", accepted: false });
  assert.equal(wrapper.runEnding, "stopped");
  assert.equal(wrapper.isRunning(), false);
  assert.equal((await getState(wrapper)).isPromptRunning, false);
  assert.deepEqual(prompts, []);
  assert.deepEqual(events, []);

  const next = wrapper.send({ type: "prompt", message: "new request" });
  await settle();
  inputs[1].gate.resolve(undefined);
  await next;
  assert.deepEqual(prompts, ["new request"]);
  assert.deepEqual(events, ["prompt_done"]);
  assert.equal(wrapper.runEnding, null);
  assert.equal(wrapper.isSafelyIdle(), true);
});

test("only one competing input reaches the SDK, even if a slower hook outlives that turn", async (t) => {
  const { wrapper, inputs, prompts } = makeGatedInputSession(t, "competing-inputs");
  const turn = Promise.withResolvers<boolean>();
  wrapper.inner.prompt = (message) => {
    prompts.push(message);
    return turn.promise;
  };
  const send = (message: string) => wrapper.send({ type: "prompt", message });
  const slow = send("slow hook");
  const winner = send("ready first");
  const late = send("last hook");
  await settle();
  inputs[1].gate.resolve(undefined);
  await winner;
  inputs[0].gate.resolve(undefined);
  await assert.rejects(slow, /session is busy/);
  await assert.rejects(send("while running"), /session is busy/);
  await assert.rejects(wrapper.sendInternalPrompt("late resume"), /session is busy/);
  assert.equal(inputs.length, 3);
  assert.equal((await getState(wrapper)).isPromptRunning, true);
  turn.resolve(true);
  await settle();
  inputs[2].gate.resolve(undefined);
  await assert.rejects(late, /session is busy/);
  assert.deepEqual(prompts, ["ready first"]);
  assert.equal(wrapper.isRunning(), false);
  assert.equal((await getState(wrapper)).isPromptRunning, false);

  const resume = Promise.withResolvers<boolean>();
  wrapper.inner.prompt = () => resume.promise;
  await wrapper.sendInternalPrompt("resume");
  await assert.rejects(send("during resume"), /session is busy/);
  assert.equal(wrapper.isPromptRunning, true);
  resume.reject(new Error("resume failed"));
  await settle();
  assert.equal(wrapper.isSafelyIdle(), true);
});

test("stopping a skill while it is being built opens no late custom turn", async (t) => {
  const building = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const wrapper = new AgentSessionWrapper(makeInner({
    sessionManager: { getEntries: () => [] },
    skillsSettings: { enableSkillCommands: true },
    skills: [{
      name: "slash-fixture", description: "Focused test skill",
      filePath: fileURLToPath(new URL("./fixtures/slash-skill/SKILL.md", import.meta.url)),
      baseDir: fileURLToPath(new URL("./fixtures/slash-skill/", import.meta.url)),
    }],
    buildUserSkillPrompt: async (skill: SkillArg, input: SkillInput) => {
      building.resolve();
      await release.promise;
      return buildSkillPromptMessage(skill, input, "user");
    },
    promptCustomMessage: async () => { calls++; return true; },
  }), makeEventBus());
  t.after(() => wrapper.destroy("stopped-skill"));
  const command = { type: "prompt", message: "/skill:slash-fixture verify" };
  const pending = wrapper.send(command);
  await building.promise;
  assert.equal(wrapper.isPromptRunning, true);
  await wrapper.send({ type: "abort" });
  release.resolve();
  await assert.rejects(pending, /cancelled before dispatch/);
  assert.equal(calls, 0);
  assert.equal(wrapper.isRunning(), false);
  await wrapper.send(command);
  assert.equal(calls, 1);
});

test("idle expiry keeps stopped user queues, but not hidden SDK notices", async (t) => {
  const queue = { steering: [] as string[], followUp: [] as string[] };
  const wrapper = new AgentSessionWrapper(makeInner({
    queuedMessageCount: 1,
    getQueuedMessages: () => queue,
    sessionManager: { getEntries: () => [] },
  }), makeEventBus());
  t.after(() => wrapper.destroy("idle-queue"));
  await wrapper.send({ type: "abort" });
  for (const key of ["steering", "followUp"] as const) {
    queue[key].push(`saved ${key}`);
    assert.equal(wrapper.isRunning(), false);
    assert.equal(wrapper.isSafelyIdle(), false);
    wrapper["expireIfIdle"]();
    await settle();
    assert.equal(wrapper.isAlive(), true);
    assert.deepEqual((await getState(wrapper)).queuedMessages, queue);
    queue[key].pop();
  }
  wrapper["expireIfIdle"]();
  await settle();
  assert.equal(wrapper.isAlive(), false);
});

test("an accepted prompt still in its input hook counts as running, so idle-only deletion cannot take it", async (t) => {
  const { wrapper, prompts, inputs } = makeGatedInputSession(t, "admitted-session");
  const consumed = wrapper.send({ type: "prompt", message: "consumed by an extension" });
  const dispatched = wrapper.send({ type: "prompt", message: "run this" });
  await settle();
  assert.equal(inputs.length, 2);
  assert.equal(wrapper.isRunning(), true);
  assert.equal(beginGuardedSessionDeletion("admitted-session", { onlyWhenIdle: true }).reserved, false);

  // 겹친 입력 하나가 끝나도 다른 입력이 아직 전처리 중이면 세션은 실행 중이다.
  inputs[0].gate.resolve({ handled: true });
  assert.equal(await consumed, null);
  assert.equal(wrapper.isRunning(), true);

  inputs[1].gate.resolve(undefined);
  assert.equal(await dispatched, null);
  await settle();
  assert.deepEqual(prompts, ["run this"]);
  assert.equal(wrapper.isRunning(), false);
});

test("a forced close during the input hook dispatches no late prompt, and every non-dispatch exit releases the admission", async (t) => {
  const { wrapper, prompts, inputs } = makeGatedInputSession(t, "closing-session");
  const late = wrapper.send({ type: "prompt", message: "too late" });
  await settle();
  const deletion = beginGuardedSessionDeletion("closing-session");
  assert.equal(deletion.reserved, true);
  inputs[0].gate.resolve(undefined);
  await assert.rejects(late, /Session is closing/);
  deletion.release();
  assert.equal(wrapper.isRunning(), false);

  const failed = wrapper.send({ type: "prompt", message: "hook fails" });
  const emptied = wrapper.send({ type: "prompt", message: "hook empties" });
  await settle();
  inputs[1].gate.reject(new Error("input hook failed"));
  inputs[2].gate.resolve({ text: "   " });
  await assert.rejects(failed, /input hook failed/);
  assert.equal(await emptied, null);
  assert.equal(wrapper.isRunning(), false);
  const idle = beginGuardedSessionDeletion("closing-session", { onlyWhenIdle: true });
  assert.equal(idle.reserved, true);
  idle.release();
  assert.deepEqual(prompts, []);
});
