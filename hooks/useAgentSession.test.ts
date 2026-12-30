import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readOpenRequest } from "../lib/answer-status/open-request";
import { clearDraft, getDraft, nextDraftRecovery, recoverDraft } from "../lib/draft-store";
import { summarizeFinishedTurns } from "../lib/answer-status/turn-summary";
import { buildTranscriptRenderPlan, partitionTranscriptPlan } from "../lib/transcript-plan";
import { confirmUpdateResume } from "../lib/update-maintenance-client";
import type { AgentMessage, SessionContext, SessionInfo } from "../lib/types";
import { holdTestTimers } from "../lib/test-timers";
import type { ExtensionUiDialogRequest } from "./agent-session/types";
import { mergeSessionSnapshotEvent, useAgentSession } from "./useAgentSession";

type UseAgentSessionModule = typeof import("./useAgentSession");
type AgentSessionHook = ReturnType<typeof useAgentSession>;
type AgentSessionOptions = Parameters<typeof useAgentSession>[0];
type AgentEventInput = Parameters<NonNullable<AgentSessionHook["handleAgentEventRef"]["current"]>>[0];
/** 가짜 React 칸. 훅이 무엇을 담든 하네스는 내용을 모르므로 unknown 으로 둔다. */
type Reducer = (state: unknown, action: unknown) => unknown;
type Updater = (value: unknown) => unknown;

type SessionData = NonNullable<AgentSessionOptions["initialData"]>;
type FixtureOptions = Omit<AgentSessionOptions, "session" | "chatInputRef"> & {
  session: Pick<SessionInfo, "id" | "name" | "cwd"> | null;
  chatInputRef?: AgentSessionOptions["chatInputRef"] | {
    current: { restoreSubmission: (text: string, images?: unknown, documents?: unknown, key?: string) => void } | null;
  };
};

/**
 * 시험이 채우는 필드만 실제 옵션 타입에서 이어받아 검사하고, 읽지 않는 필드(SessionInfo 의 path·created·modified·messageCount·
 * firstMessage, ChatInputHandle 의 restoreSubmission 외 멤버)는 비워 둔 채 한 번만 형변환한다.
 */
function fixtureOptions(options: FixtureOptions): AgentSessionOptions {
  return options as unknown as AgentSessionOptions;
}

/** 렌더된 훅의 SSE 이벤트 처리기에 이벤트를 직접 넣는다. */
type AssistantMessageFixture = Omit<Extract<AgentMessage, { role: "assistant" }>, "model" | "provider">;

/** 요청 증거 추적은 model·provider 를 읽지 않으므로 시험 데이터는 두 필드 없이 쓰고 여기서 한 번만 형변환한다. */
function withoutModel(message: AssistantMessageFixture): AgentMessage {
  return message as AgentMessage;
}

interface LiveStateFlags {
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  isHandoffRunning?: boolean;
  pendingToolCalls?: string[];
  thinkingLevel?: string;
  configuredThinkingLevel?: string;
}
interface LiveStateReply { running: boolean; state?: LiveStateFlags }
interface WakeReply { wake: boolean; requestId?: string; stageHash?: string; sessionId?: string; reason?: string }

function sendEvent(hook: AgentSessionHook, event: AgentEventInput) {
  const handle = hook.handleAgentEventRef.current;
  assert.ok(handle, "agent event handler is mounted");
  handle(event);
}

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const agentSessionDir = new URL("./agent-session/", import.meta.url);
const agentSessionSources = await Promise.all((await readdir(agentSessionDir))
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map(async (name) => [name, await readFile(new URL(name, agentSessionDir), "utf8")]));

// The facade composes hooks/agent-session/*; every module goes through the same rewrite so all
// of them bind to the harness's fake React and absolute "@/" targets.
async function writeHarnessSubject(subjectPath: string, rewrite: (text: string) => string) {
  await writeFile(subjectPath, rewrite(source));
  const moduleDir = join(dirname(subjectPath), "agent-session");
  await mkdir(moduleDir, { recursive: true });
  for (const [name, text] of agentSessionSources) await writeFile(join(moduleDir, name), rewrite(text));
}


test("applies a session snapshot once, preserves optimistic input, and isolates sessions", () => {
  const persistedUser: AgentMessage = { role: "user", content: "질문", timestamp: 1 };
  const reply: AgentMessage = {
    role: "assistant",
    content: [{ type: "text", text: "다른 답변" }],
    provider: "anthropic",
    model: "claude-opus-5-5",
    stopReason: "stop",
    timestamp: 2,
  };
  const optimistic: AgentMessage = { role: "user", content: "아직 저장 전", timestamp: 3 };
  const event = {
    type: "session_snapshot",
    sessionId: "session-a",
    entryId: "reply-1",
    context: {
      messages: [persistedUser, reply],
      entryIds: ["user-1", "reply-1"],
    },
  };

  assert.equal(
    mergeSessionSnapshotEvent(event, "session-b", "user-1", [persistedUser], ["user-1"]),
    null,
    "다른 세션 frame은 섞이지 않는다",
  );
  const merged = mergeSessionSnapshotEvent(
    event,
    "session-a",
    "user-1",
    [persistedUser, optimistic],
    ["user-1"],
  );
  assert.deepEqual(merged, {
    entryId: "reply-1",
    messages: [persistedUser, reply, optimistic],
    entryIds: ["user-1", "reply-1"],
    compactedWork: null,
  });
  const hidden = { messages: [{ role: "user", content: "", timestamp: 0 }], todoPhases: null };
  assert.equal(
    mergeSessionSnapshotEvent(
      { ...event, entryId: "reply-1b", context: { ...event.context, compactedWork: hidden } },
      "session-a",
      "user-1",
      [persistedUser],
      ["user-1"],
    )!.compactedWork,
    hidden,
    "snapshot의 압축 이전 작업 기록은 같은 frame의 messages와 함께 채택한다",
  );
  assert.equal(
    mergeSessionSnapshotEvent(event, "session-a", "reply-1", merged.messages, merged.entryIds),
    null,
    "같은 stable entryId를 재전달해도 중복 표시하지 않는다",
  );
  const sameText: AgentMessage = { role: "user", content: "같은 문장", timestamp: 4 };
  const duplicateIntent = mergeSessionSnapshotEvent(
    {
      ...event,
      entryId: "reply-2",
      context: {
        messages: [sameText, reply],
        entryIds: ["user-2", "reply-2"],
      },
    },
    "session-a",
    "user-2",
    [sameText, { ...sameText, timestamp: 5 }],
    ["user-2"],
  );
  assert.equal(
    duplicateIntent!.messages.filter((message) => message.role === "user").length,
    2,
    "정본에 한 번만 있는 같은 문장의 낙관적 두 번째 전송은 합치지 않는다",
  );
});

test("preserves a distinct execution message when merging a persisted snapshot", () => {
  const persisted: AgentMessage = { role: "bashExecution", command: "first", output: "one", exitCode: 0 };
  const pending: AgentMessage = { role: "bashExecution", command: "second", output: "two", exitCode: 0 };
  const merged = mergeSessionSnapshotEvent({
    type: "session_snapshot",
    sessionId: "session-a",
    entryId: "bash-1",
    context: { messages: [persisted], entryIds: ["bash-1"] },
  }, "session-a", null, [pending], []);
  assert.deepEqual(merged!.messages, [persisted, pending]);
});

test("server close events remove only the matching dialog and delivery state", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cuelo-hook-"));
  const fakeReactPath = join(directory, "react.mjs");
  const harnessSubjectPath = join(directory, "useAgentSession.ts");
  const harnessKey = "__ompUseAgentSessionHarness";
  await writeFile(fakeReactPath, `
const harness = globalThis.${harnessKey};
export const useState = (...args) => harness.useState(...args);
export const useReducer = (...args) => harness.useReducer(...args);
export const useRef = (...args) => harness.useRef(...args);
export const useCallback = (callback) => callback;
export const useMemo = (factory) => factory();
export const useEffect = () => {};
export const useLayoutEffect = () => {};
`);
  const fakeReactUrl = pathToFileURL(fakeReactPath).href;
  const sourceRoot = new URL("../", import.meta.url);
  await writeHarnessSubject(harnessSubjectPath, (text) => text
    .replace('from "react";', `from ${JSON.stringify(fakeReactUrl)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => (
      `from ${JSON.stringify(new URL(path, sourceRoot).href)};`
    )));
  const originalHarness: unknown = Reflect.get(globalThis, harnessKey);
  const originalFetch = globalThis.fetch;
  const releaseTimers = holdTestTimers();
  t.after(async () => {
    releaseTimers();
    if (originalHarness === undefined) Reflect.deleteProperty(globalThis, harnessKey);
    else Reflect.set(globalThis, harnessKey, originalHarness);
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  });

  const state: unknown[] = [];
  const reducers: unknown[] = [];
  const refs: { current: unknown }[] = [];
  let stateIndex = 0;
  let reducerIndex = 0;
  let refIndex = 0;
  const harness = {
    useState(initial: unknown) {
      const index = stateIndex++;
      if (!(index in state)) state[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [state[index], (value: unknown) => {
        state[index] = typeof value === "function" ? (value as Updater)(state[index]) : value;
      }];
    },
    useReducer(reducer: Reducer, initial: unknown) {
      const index = reducerIndex++;
      if (!(index in reducers)) reducers[index] = initial;
      return [reducers[index], (action: unknown) => {
        reducers[index] = reducer(reducers[index], action);
      }];
    },
    useRef(initial: unknown) {
      const index = refIndex++;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
  };
  Reflect.set(globalThis, harnessKey, harness);

  const { useAgentSession: harnessedAgentSession } = await import(harnessSubjectPath) as UseAgentSessionModule;
  const sessionData: SessionData = {
    sessionId: "session-id",
    filePath: "/tmp/session.jsonl",
    totalActiveMs: 0,
    tree: [],
    leafId: null,
    context: {
      messages: [],
      entryIds: [],
      thinkingLevel: "off",
      model: null,
    },
  };
  const renderSession = () => {
    stateIndex = 0;
    reducerIndex = 0;
    refIndex = 0;
    return harnessedAgentSession(fixtureOptions({
      session: { id: "session-id", name: "Test", cwd: "/tmp" },
      newSessionCwd: null,
      initialData: sessionData,
    }));
  };
  const finishResponses: (() => void)[] = [];
  globalThis.fetch = (async () => {
    await new Promise<void>((resolve) => {
      finishResponses.push(resolve);
    });
    return new Response(
      JSON.stringify({ success: true, data: null }),
      { headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;

  let hook = renderSession();
  const oldRequest: ExtensionUiDialogRequest = {
    type: "extension_ui_request",
    id: "old-dialog",
    method: "ask",
    questions: [{ id: "direction", question: "Continue?", options: [{ label: "Continue" }] }],
  };
  const newRequest = { ...oldRequest, id: "new-dialog" };
  sendEvent(hook, oldRequest);
  hook = renderSession();
  assert.equal(hook.extensionDialog!.id, oldRequest.id);

  const response = hook.respondToExtensionUi(oldRequest, { value: JSON.stringify({ kind: "chat" }) });
  hook = renderSession();
  assert.deepEqual(hook.extensionResponse, { id: oldRequest.id, status: "sending" });
  sendEvent(hook, newRequest);
  hook = renderSession();
  assert.equal(hook.extensionDialog!.id, newRequest.id);

  sendEvent(hook, { type: "extension_ui_closed", id: oldRequest.id });
  hook = renderSession();
  assert.equal(hook.extensionDialog!.id, newRequest.id);
  assert.equal(hook.extensionResponse, null);
  sendEvent(hook, { type: "connected", pendingExtensionUiIds: [newRequest.id] });
  sendEvent(hook, { ...newRequest, replayed: true });
  hook = renderSession();
  assert.equal(hook.extensionDialog, newRequest, "replaying a pending ID must not reset edited fields");

  const newerResponse = hook.respondToExtensionUi(newRequest, { value: JSON.stringify({ kind: "chat" }) });
  finishResponses[0]!();
  await response;
  hook = renderSession();
  assert.deepEqual(hook.extensionResponse, { id: newRequest.id, status: "sending" });

  const nextRequest = { ...newRequest, id: "ask-during-disconnect", replayed: true };
  sendEvent(hook, { type: "connected", pendingExtensionUiIds: [newRequest.id, nextRequest.id] });
  sendEvent(hook, nextRequest);
  hook = renderSession();
  assert.equal(hook.extensionDialog, newRequest, "a newer replay must not take over a still-pending card");
  assert.deepEqual(hook.extensionResponse, { id: newRequest.id, status: "sending" });
  sendEvent(hook, { type: "extension_ui_closed", id: newRequest.id });
  hook = renderSession();
  assert.equal(hook.extensionDialog, nextRequest, "the deferred card appears after the visible request settles");
  sendEvent(hook, { type: "connected", pendingExtensionUiIds: [] });
  hook = renderSession();
  assert.equal(hook.extensionDialog, null, "a reconnect clears a dialog closed while away");
  assert.equal(hook.extensionResponse, null);
  const inbox = { type: "extension_ui_request", method: "form", id: "inbox", background: true, form: { fields: [], sections: [] } };
  sendEvent(hook, inbox);
  sendEvent(hook, newRequest);
  sendEvent(hook, { ...inbox, replayed: true });
  hook = renderSession();
  assert.deepEqual(hook.inboxQuestions, [inbox]);
  assert.equal(hook.extensionDialog, newRequest);
  sendEvent(hook, { type: "connected", pendingExtensionUiIds: [inbox.id] });
  hook = renderSession();
  assert.equal(hook.extensionDialog, null);
  assert.equal(hook.inboxQuestions[0], inbox);
  sendEvent(hook, { type: "extension_ui_closed", id: inbox.id });
  hook = renderSession();
  assert.deepEqual(hook.inboxQuestions, []);
  const customRequest = {
    type: "extension_ui_request",
    id: "custom-dialog",
    method: "custom",
    lines: ["Custom content"],
  };
  sendEvent(hook, customRequest);
  hook = renderSession();
  assert.equal(hook.extensionCustomUi!.id, customRequest.id);
  sendEvent(hook, { ...customRequest, lines: [], closed: true });
  hook = renderSession();
  assert.equal(hook.extensionCustomUi, null);

  const completed = {
    role: "assistant",
    content: [{ type: "text", text: "먼저 끝난 답" }],
    provider: "openai-codex",
    model: "gpt",
    stopReason: "stop",
    timestamp: 10,
  };
  const laterReply = {
    role: "assistant",
    content: [{ type: "text", text: "연이어 도착한 다른 답" }],
    provider: "anthropic",
    model: "claude-opus-5-5",
    stopReason: "stop",
    timestamp: 11,
  };
  sendEvent(hook, { type: "agent_start" });
  sendEvent(hook, { type: "message_end", message: completed });
  sendEvent(hook, {
    type: "session_snapshot",
    sessionId: "session-id",
    entryId: "later-1",
    context: {
      messages: [completed, laterReply],
      entryIds: ["assistant-1", "later-1"],
    },
  });
  hook = renderSession();
  assert.deepEqual(
    hook.messages,
    [completed, laterReply],
    "같은 render 사이의 message_end를 snapshot이 stale closure로 잃지 않는다",
  );

  const streaming = {
    role: "assistant",
    content: [{ type: "text", text: "진행 중" }],
    provider: "openai-codex",
    model: "gpt",
    timestamp: 12,
  };
  sendEvent(hook, { type: "agent_start" });
  sendEvent(hook, { type: "message_update", message: streaming });
  sendEvent(hook, {
    type: "session_snapshot",
    sessionId: "session-id",
    entryId: "later-2",
    context: {
      messages: [completed, laterReply],
      entryIds: ["assistant-1", "later-2"],
    },
  });
  hook = renderSession();
  assert.equal(hook.streamState.isStreaming, true);
  assert.deepEqual(
    hook.streamState.streamingMessage,
    streaming,
    "외부 reply snapshot은 기존 streaming bubble 상태를 건드리지 않는다",
  );


  for (const finishResponse of finishResponses) finishResponse();
  await newerResponse;
});

// 이미지 입력의 전달 상태를 실제 훅으로 렌더한다. fetch·EventSource만 대역이고 provider·서버 호출은 없다.
// effect는 돌리지 않으므로 큐 관측(queue effect)은 entries에 반영되지 않고, 화면 행은 큐와 entries를 합친 결과다.
async function createImageDeliveryHarness(t: TestContext, name: string) {
  const directory = await mkdtemp(join(tmpdir(), `cuelo-hook-${name}-`));
  const fakeReactPath = join(directory, "react.mjs");
  const harnessSubjectPath = join(directory, "useAgentSession.ts");
  const harnessKey = `__ompUseAgentSessionImageHarness_${name}`;
  await writeFile(fakeReactPath, `
const harness = globalThis[${JSON.stringify(harnessKey)}];
export const useState = (...args) => harness.useState(...args);
export const useReducer = (...args) => harness.useReducer(...args);
export const useRef = (...args) => harness.useRef(...args);
export const useCallback = (callback) => callback;
export const useMemo = (factory) => factory();
export const useEffect = () => {};
export const useLayoutEffect = () => {};
`);
  const sourceRoot = new URL("../", import.meta.url);
  await writeHarnessSubject(harnessSubjectPath, (text) => text
    .replace('from "react";', `from ${JSON.stringify(pathToFileURL(fakeReactPath).href)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => `from ${JSON.stringify(new URL(path, sourceRoot).href)};`));
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;
  const releaseTimers = holdTestTimers();
  t.after(async () => {
    releaseTimers();
    Reflect.deleteProperty(globalThis, harnessKey);
    globalThis.fetch = originalFetch;
    if (originalEventSource === undefined) Reflect.deleteProperty(globalThis, "EventSource");
    else globalThis.EventSource = originalEventSource;
    await rm(directory, { recursive: true, force: true });
  });

  const cells: { state: unknown[]; reducers: unknown[]; refs: { current: unknown }[] } = { state: [], reducers: [], refs: [] };
  const cursor = { state: 0, reducers: 0, refs: 0 };
  Reflect.set(globalThis, harnessKey, {
    useState(initial: unknown) {
      const index = cursor.state++;
      if (!(index in cells.state)) cells.state[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [cells.state[index], (value: unknown) => {
        cells.state[index] = typeof value === "function" ? (value as Updater)(cells.state[index]) : value;
      }];
    },
    useReducer(reducer: Reducer, initial: unknown) {
      const index = cursor.reducers++;
      if (!(index in cells.reducers)) cells.reducers[index] = initial;
      return [cells.reducers[index], (action: unknown) => { cells.reducers[index] = reducer(cells.reducers[index], action); }];
    },
    useRef(initial: unknown) {
      const index = cursor.refs++;
      if (!(index in cells.refs)) cells.refs[index] = { current: initial };
      return cells.refs[index];
    },
  });
  const commands: { type?: string; [key: string]: unknown }[] = [];
  globalThis.fetch = (async (_input: URL | RequestInfo, init: RequestInit = {}) => {
    const body = (init.body ? JSON.parse(init.body as string) : {}) as { type?: string; [key: string]: unknown };
    commands.push(body);
    return new Response(JSON.stringify({ success: true, data: body.type === "remove_queued_message" ? { removed: true } : null }), {
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  class ConnectedEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    readyState: number;
    onmessage?: (message: { data: string }) => void;
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "connected" }) }));
    }
    close() {}
  }
  globalThis.EventSource = ConnectedEventSource as unknown as typeof EventSource;
  const { useAgentSession: harnessedAgentSession } = await import(harnessSubjectPath) as UseAgentSessionModule;
  const renderImageSession = () => {
    cursor.state = 0;
    cursor.reducers = 0;
    cursor.refs = 0;
    return harnessedAgentSession(fixtureOptions({
      session: { id: "session-id", name: "Test", cwd: "/tmp" },
      newSessionCwd: null,
      initialData: {
        sessionId: "session-id",
        filePath: "/tmp/session.jsonl",
        totalActiveMs: 0,
        tree: [],
        leafId: null,
        context: { messages: [], entryIds: [], thinkingLevel: "off", model: null },
      },
    }));
  };
  return { commands, render: renderImageSession };
}

const screenshot = { data: "AQID", mimeType: "image/png", previewUrl: "blob:test" };

// omp는 글 없이 이미지만 보낸 입력을 큐에 "[Image]"로 보고하고, 거둠은 보낸 원문("")으로 맞춘다.
// 거둠이 성공하면 queue_update가 오기 전에도(SSE 미수신) 입력창 위에 유령 "[Image]" 행이 남지 않아야 한다.
test("withdrawing a screenshot-only steer clears its [Image] queue row before any queue_update", async (t) => {
  const { commands, render } = await createImageDeliveryHarness(t, "remove-image");
  let hook = render();
  await hook.handleSteer("", [screenshot]);
  hook = render();
  sendEvent(hook, { type: "queue_update", steering: ["[Image]"], followUp: [] });
  hook = render();
  assert.deepEqual(hook.queuedMessages.steering, ["[Image]"]);

  await hook.handleRemoveQueuedMessage("steering", "");
  hook = render();
  assert.deepEqual(commands.find((command) => command.type === "remove_queued_message"), {
    type: "remove_queued_message",
    message: "",
    queue: "steering",
  });
  assert.deepEqual(hook.queuedMessages.steering, []);
  assert.deepEqual(hook.deliveryRows.map((row) => row.text), []);
});

// 이번 실행을 시작한 prompt의 user 이벤트는 omp가 이미지를 다시 인코딩해 낙관적 메시지와 키가 달라져도 큐 입력의
// 전달 근거가 아니다. 같은 글·이미지 수로 대기 중인 follow-up을 대신 끝내면 관측 없는 delivered가 된다.
test("the prompt that starts a run never settles a waiting screenshot follow-up", async (t) => {
  const { commands, render } = await createImageDeliveryHarness(t, "optimistic-prompt");
  let hook = render();
  await hook.handleFollowUp("", [screenshot]);
  hook = render();
  await hook.handleSend("", [screenshot]);
  hook = render();
  assert.deepEqual(commands.filter((command) => command.type === "follow_up" || command.type === "prompt").map((command) => command.type), [
    "follow_up",
    "prompt",
  ]);

  sendEvent(hook, {
    type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "" }, { type: "image", data: "UkVTSVpFRA==", mimeType: "image/png" }], timestamp: 2 },
  });
  hook = render();
  assert.deepEqual(hook.deliveryRows.map((row) => [row.kind, row.images, row.stage]), [["followUp", 1, "accepted"]]);
});

test("distinguishes an ambiguous transport failure from an explicit maintenance rejection", async (t) => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const releaseTimers = holdTestTimers();
  t.after(() => {
    releaseTimers();
    if (originalEventSource === undefined) Reflect.deleteProperty(globalThis, "EventSource");
    else globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  });

  class FakeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;

    url: string;
    readyState: number;
    onmessage: ((message: { data: string }) => void) | null;
    onerror: (() => void) | null;

    constructor(url: string) {
      this.url = url;
      this.readyState = FakeEventSource.CONNECTING;
      this.onmessage = null;
      this.onerror = null;
      eventSources.push(this);
    }

    emit(event: AgentEventInput) {
      if (event.type === "connected") this.readyState = FakeEventSource.OPEN;
      this.onmessage?.({ data: JSON.stringify(event) });
    }

    close() {
      this.readyState = FakeEventSource.CLOSED;
    }
  }

  const eventSources: FakeEventSource[] = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  console.error = () => {};

  const sessionData: SessionData = {
    sessionId: "session-id",
    filePath: "/tmp/session.jsonl",
    totalActiveMs: 0,
    tree: [],
    leafId: null,
    context: {
      messages: [],
      entryIds: [],
      thinkingLevel: "off",
      model: null,
    },
  };
  const promptBodies: { message?: string; images?: unknown; [key: string]: unknown }[] = [];
  let maintenanceRejectionsRemaining = 1;
  globalThis.fetch = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = String(input);
    if (init.method === "POST") {
      const body = JSON.parse(init.body as string) as { message?: string; [key: string]: unknown };
      promptBodies.push(body);
      if (body.message === "inspect this") throw new TypeError("connection reset after dispatch");
      if (body.message === "blocked by maintenance" && maintenanceRejectionsRemaining > 0) {
        maintenanceRejectionsRemaining -= 1;
        return new Response(
          JSON.stringify({
            error: "CUELO update CUTOVER",
            code: "update_draining",
            accepted: false,
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ success: true, data: null }),
        { headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/sessions/session-id?")) {
      return new Response(
        JSON.stringify(sessionData),
        { headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;

  let hook!: AgentSessionHook;
  let restores = 0;
  const completions: unknown[] = [];
  const chatInputRef = { current: { restoreSubmission: () => { restores += 1; } } };
  function Harness({ capture }: { capture: (value: AgentSessionHook) => void }) {
    capture(useAgentSession(fixtureOptions({
      session: { id: "session-id", name: "Test", cwd: "/tmp" },
      newSessionCwd: null,
      initialData: sessionData,
      chatInputRef,
      onAgentEnd: (completion: unknown) => {
        completions.push(completion);
      },
    })));
    return null;
  }
  renderToStaticMarkup(React.createElement(Harness, { capture: (value) => { hook = value; } }));

  const firstSend = hook.handleSend(
    "inspect this",
    [{ data: "AQID", mimeType: "image/png", previewUrl: "blob:test" }],
  );
  assert.equal(eventSources.length, 1);
  eventSources[0].emit({ type: "connected" });
  // An ambiguous transport failure must keep the composer's attachments protected.
  assert.equal(await firstSend, "unknown");

  assert.equal(promptBodies.length, 1);
  assert.deepEqual(promptBodies[0].images, [
    { type: "image", data: "AQID", mimeType: "image/png" },
  ]);
  assert.equal(restores, 0);

  assert.equal(await hook.handleSend("must not dispatch while unsettled"), "unknown");
  assert.equal(promptBodies.length, 1);

  sendEvent(hook, { type: "prompt_done" });
  assert.equal(await hook.handleSend("send this next"), "accepted");

  assert.deepEqual(promptBodies.map(({ message }) => message), [
    "inspect this",
    "send this next",
  ]);
  assert.deepEqual(completions, [{ outcome: "unknown", sessionId: "session-id" }]);
  sendEvent(hook, { type: "prompt_error", errorMessage: "provider failed" });
  sendEvent(hook, { type: "prompt_done" });
  assert.deepEqual(completions[1], { outcome: "failed", sessionId: "session-id" });

  assert.equal(await hook.handleSend("blocked by maintenance"), "returned");
  assert.equal(restores, 1);

  const retry = hook.handleSend("blocked by maintenance");
  assert.equal(eventSources.length, 2);
  eventSources[1].emit({ type: "connected" });
  assert.equal(await retry, "accepted");
  assert.deepEqual(promptBodies.map(({ message }) => message), [
    "inspect this",
    "send this next",
    "blocked by maintenance",
    "blocked by maintenance",
  ]);
  sendEvent(hook, { type: "prompt_error", errorMessage: "retrying" });
  sendEvent(hook, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "recovered" }],
      provider: "openai-codex",
      model: "gpt",
      credentialId: 8,
      stopReason: "stop",
    },
  });
  sendEvent(hook, { type: "prompt_done" });
  assert.deepEqual(completions[2], {
    outcome: "completed",
    sessionId: "session-id",
    provider: "openai-codex",
    model: "gpt",
    credentialId: 8,
  });
});

/**
 * 실제 훅을 effect까지 돌리는 최소 React 대역. 상태가 바뀌면 microtask에서 다시 그리고, deps가
 * 바뀐 effect만 cleanup 뒤 다시 실행한다. effect가 붙인 listener로만 드러나는 동작을 브라우저
 * 없이 확인하는 데 쓴다.
 */
interface EffectSlot {
  value?: unknown;
  set?: Updater;
  reducer?: Reducer;
  dispatch?: (action: unknown) => void;
  deps?: unknown;
  current?: unknown;
  effect?: boolean;
  cleanup?: () => void;
}

function createEffectRenderer() {
  let cells: EffectSlot[] = [];
  let cursor = 0;
  let pending: (() => void)[] = [];
  let render: (() => void) | null = null;
  let scheduled = false;
  const sameDeps = (previous: unknown, next: unknown) => Array.isArray(previous) && Array.isArray(next)
    && previous.length === next.length && previous.every((value, index) => Object.is(value, (next as unknown[])[index]));
  const schedule = () => {
    if (scheduled || !render) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      render?.();
    });
  };
  const cell = (create: () => EffectSlot) => {
    const index = cursor++;
    if (!(index in cells)) cells[index] = create();
    return cells[index] as EffectSlot;
  };
  const react = {
    useState(initial: unknown) {
      const state = cell(() => ({ value: typeof initial === "function" ? (initial as () => unknown)() : initial }));
      state.set ??= (next: unknown) => {
        const value = typeof next === "function" ? (next as Updater)(state.value) : next;
        if (Object.is(value, state.value)) return;
        state.value = value;
        schedule();
      };
      return [state.value, state.set];
    },
    useReducer(reducer: Reducer, initial: unknown) {
      const state = cell(() => ({ value: initial }));
      state.reducer = reducer;
      state.dispatch ??= (action: unknown) => {
        const value = (state.reducer as Reducer)(state.value, action);
        if (Object.is(value, state.value)) return;
        state.value = value;
        schedule();
      };
      return [state.value, state.dispatch];
    },
    useRef: (initial: unknown) => cell(() => ({ current: initial })),
    useCallback(callback: unknown, deps: unknown) {
      const memo = cell(() => ({}));
      if (!sameDeps(memo.deps, deps)) Object.assign(memo, { value: callback, deps });
      return memo.value;
    },
    useMemo(factory: () => unknown, deps: unknown) {
      const memo = cell(() => ({}));
      if (!sameDeps(memo.deps, deps)) Object.assign(memo, { value: factory(), deps });
      return memo.value;
    },
    useEffect(effect: () => unknown, deps?: unknown[]) {
      const slot = cell(() => ({ effect: true }));
      if (deps !== undefined && sameDeps(slot.deps, deps)) return;
      slot.deps = deps;
      pending.push(() => {
        slot.cleanup?.();
        const cleanup = effect();
        slot.cleanup = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
      });
    },
  };
  return {
    react,
    mount(renderComponent: () => void) {
      render = () => {
        cursor = 0;
        pending = [];
        renderComponent();
        const effects = pending;
        pending = [];
        for (const run of effects) run();
      };
      render();
    },
    rerender: () => render?.(),
    unmount() {
      render = null;
      for (const slot of cells) if (slot?.effect) slot.cleanup?.();
      cells = [];
    },
  };
}

// 2026-09-23 사용자 관측: Wake로 세션은 재개됐는데 보고 있던 탭에는 응답이 안 떠 F5가 필요했다.
// 복귀 화면은 idle transcript를 읽은 뒤 붙고, Wake run은 그 뒤 서버에서 시작된다.
// 평소 30~70ms지만 CI 러너가 느린 순간(옆 테스트까지 70~125배 느려진 run 36149916815)에는 기본 5초를
// 넘겼다. 시간이 지나면 t.after가 돌지 않아 바꿔 둔 window가 남고 useAudio 테스트까지 연달아 깨지므로
// 제한을 넉넉히 둔다.
test("서버에서 시작된 run을 유휴 화면이 새로고침 없이 한 번만 보여 준다 (업데이트 복귀·grace 뒤 후속 run)", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cuelo-hook-wake-"));
  const rendererKey = "__ompUseAgentSessionEffectRenderer";
  const fakeReactPath = join(directory, "react.mjs");
  await writeFile(fakeReactPath, [
    `const react = () => globalThis.${rendererKey}.react;`,
    ...["useState", "useReducer", "useRef", "useCallback", "useMemo", "useEffect"]
      .map((name) => `export const ${name} = (...args) => react().${name}(...args);`),
    "export const useLayoutEffect = (...args) => react().useEffect(...args);",
  ].join("\n"));
  const sourceRoot = new URL("../", import.meta.url);
  const subjectPath = join(directory, "useAgentSession.ts");
  await writeHarnessSubject(subjectPath, (text) => text
    .replace('from "react";', `from ${JSON.stringify(pathToFileURL(fakeReactPath).href)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => `from ${JSON.stringify(new URL(path, sourceRoot).href)};`));
  const { useAgentSession: harnessedAgentSession } = await import(subjectPath) as UseAgentSessionModule;

  const globalKeys = ["window", "document", "sessionStorage", "EventSource", "fetch", "setTimeout", "setInterval", rendererKey];
  const originals: Record<string, unknown> = Object.fromEntries(globalKeys.map((key) => [key, Reflect.get(globalThis, key)]));
  t.after(async () => {
    for (const key of globalKeys) {
      if (originals[key] === undefined) Reflect.deleteProperty(globalThis, key);
      else Reflect.set(globalThis, key, originals[key]);
    }
    await rm(directory, { recursive: true, force: true });
  });
  globalThis.setTimeout = ((callback: (...callbackArgs: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = (originals.setTimeout as typeof setTimeout)(callback, ms, ...args);
    timer.unref?.();
    return timer;
  }) as unknown as typeof setTimeout;
  globalThis.setInterval = ((callback: (...callbackArgs: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = (originals.setInterval as typeof setInterval)(callback, ms, ...args);
    timer.unref?.();
    return timer;
  }) as unknown as typeof setInterval;
  class FakeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    url: string;
    readyState: number;
    onmessage: ((message: { data: string }) => void) | null;
    onerror: (() => void) | null;
    constructor(url: string) {
      this.url = url;
      this.readyState = 0;
      this.onmessage = null;
      this.onerror = null;
      sources.push(this);
    }
    emit(event: AgentEventInput) {
      if (event.type === "connected") this.readyState = 1;
      this.onmessage?.({ data: JSON.stringify(event) });
    }
    close() {
      this.readyState = 2;
    }
  }
  const sources: FakeEventSource[] = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/", search: "", hash: "" } }) as unknown as Window & typeof globalThis;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", title: "" }) as unknown as Document;
  const storage = new Map<string, string>();
  globalThis.sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: unknown) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
  } as unknown as Storage;

  const sessionData = (id: string, messages: AgentMessage[]): SessionData => ({
    sessionId: id,
    filePath: `/tmp/${id}.jsonl`,
    totalActiveMs: 0,
    tree: [],
    leafId: messages.length ? `${id}-${messages.length}` : null,
    context: { messages, entryIds: messages.map((_message: AgentMessage, index: number) => `${id}-${index + 1}`), thinkingLevel: "off", model: null },
  });
  const liveState = (flags: LiveStateFlags = {}) => ({
    running: true,
    state: { isStreaming: false, isPromptRunning: false, isBashRunning: false, isCompacting: false, isHandoffRunning: false, ...flags },
  });
  // 서버 대역: 세션별 현재 transcript·상태, 한 번만 먼저 돌려줄 오래된 transcript, 응답을 붙잡는 gate.
  const server: { transcripts: Map<string, AgentMessage[]>; staleTranscripts: Map<string, AgentMessage[][]>; gates: Map<string, Promise<void>>; states: Map<string, LiveStateReply>; wake: WakeReply | null } = { transcripts: new Map(), staleTranscripts: new Map(), gates: new Map(), states: new Map(), wake: null };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = String(input);
    if (init.method === "POST" && url === "/api/update-maintenance") {
      return json({ schemaVersion: 2, resumed: true, wake: server.wake });
    }
    const transcript = url.match(/^\/api\/sessions\/([^/?]+)\?deferThinking=1&deferMedia=1(?:&omitBashTrace=1(?:&brief=1)?)?$/);
    if (transcript) {
      const id = decodeURIComponent(transcript[1]);
      // confirmUpdateResume의 세션 신원 확인은 no-store로 온다. 화면의 transcript 읽기만 붙잡는다.
      if (init.cache === "no-store") return json(sessionData(id, server.transcripts.get(id) ?? []));
      await server.gates.get(id);
      return json(sessionData(id, server.staleTranscripts.get(id)?.shift() ?? server.transcripts.get(id) ?? []));
    }
    const state = url.match(/^\/api\/(?:sessions\/([^/?]+)\/state|agent\/([^/?]+)(?:\?view=context)?)$/);
    if (state) return json(server.states.get(decodeURIComponent(state[1] ?? state[2])) ?? { running: false });
    return json({ error: "not found" }, 404);
  }) as unknown as typeof fetch;

  const renderer = createEffectRenderer();
  Reflect.set(globalThis, rendererKey, renderer);
  const completions: unknown[] = [];
  let props: AgentSessionOptions;
  let hook!: AgentSessionHook;
  const sessionProps = (id: string, messages: AgentMessage[]) => fixtureOptions({
    session: { id, name: "Test", cwd: "/tmp" },
    newSessionCwd: null,
    initialData: sessionData(id, messages),
    onAgentEnd: (completion: unknown) => completions.push(completion),
  });
  const mount = (id: string, messages: AgentMessage[]) => {
    props = sessionProps(id, messages);
    renderer.mount(() => {
      hook = harnessedAgentSession(props);
    });
  };
  const settle = async () => {
    for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const requestId = "a".repeat(32);
  const stageHash = "b".repeat(64);
  const intentFor = (sessionId: string): Parameters<typeof confirmUpdateResume>[0] => ({
    schemaVersion: 2, requestId, stageHash, clientId: "client_wake_hook_00000000", sessionId, resumeUrl: `/?session=${sessionId}`,
  });
  const SESSION = "11111111-2222-4333-8444-555555555555";
  const OTHER_SESSION = "99999999-8888-4777-8666-555555555555";
  const mainStream = (id: string) => sources.find((source) => source.url === `/api/agent/${id}/events?view=chat`);
  const history: AgentMessage[] = [
    { role: "user", content: "업데이트 해 줘", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "업데이트를 시작했어요" }], provider: "openai-codex", model: "gpt", stopReason: "stop", timestamp: 2 },
  ];
  const wakePrompt: AgentMessage = { role: "user", content: "[하네스 통지] 업데이트가 끝나 이 세션이 재개됐습니다.", timestamp: 3 };
  const wakeReply: AgentMessage = {
    role: "assistant", content: [{ type: "text", text: "업데이트 뒤 하던 일을 이어 갈게요" }], provider: "openai-codex", model: "gpt", stopReason: "stop", timestamp: 4,
  };

  // 1) 복귀 확인 응답이 올 때 Wake는 실행 중이다: 그 run에 붙어 스트림으로 끝까지 따라간다.
  server.transcripts.set(SESSION, history);
  server.states.set(SESSION, { running: false });
  mount(SESSION, history);
  await settle();
  assert.equal(hook.agentRunning, false);
  const suspended = sources.at(-1)!;
  assert.equal(new URL(suspended.url, "http://localhost").searchParams.get("knownEntry"), `${SESSION}-2`);
  suspended.emit({ type: "connected" });
  window.dispatchEvent(new CustomEvent("cuelo:connection-restored", { detail: { runningSessionIds: [] } }));
  await settle();
  assert.equal(suspended.readyState, 2, "복귀하면 열린 채 멈춘 스트림을 교체한다");
  assert.equal(sources.at(-1)?.url, suspended.url);
  assert.deepEqual(hook.messages, history);
  server.transcripts.set(SESSION, [...history, wakePrompt]);
  server.states.set(SESSION, liveState({ isPromptRunning: true }));
  server.wake = { wake: true, requestId, stageHash, sessionId: SESSION };
  await confirmUpdateResume(intentFor(SESSION));
  await settle();
  assert.equal(hook.agentRunning, true, "F5·탭 전환·추가 입력 없이 서버에서 시작된 Wake run에 붙는다");
  const stream = mainStream(SESSION);
  assert.ok(stream, "그 세션의 주 이벤트 스트림을 연다");
  stream.emit({ type: "connected", sessionId: SESSION });
  stream.emit({ type: "agent_start" });
  stream.emit({ type: "message_update", message: { ...wakeReply, content: [{ type: "text", text: "업데이트 뒤" }], stopReason: undefined } });
  await settle();
  assert.equal(hook.streamState.isStreaming, true);
  server.transcripts.set(SESSION, [...history, wakePrompt, wakeReply]);
  server.states.set(SESSION, liveState());
  stream.emit({ type: "message_end", message: wakeReply });
  stream.emit({ type: "agent_end", isTerminal: true });
  stream.emit({ type: "prompt_done" });
  await settle();
  assert.deepEqual(hook.messages, [...history, wakePrompt, wakeReply], "Wake 응답이 한 번만 보인다");
  assert.equal(hook.agentRunning, false);
  assert.equal(completions.length, 1);
  renderer.unmount();

  // 2) 두 번째 복귀 탭(already-claimed): 짧은 Wake가 확인 전에 끝났다. 붙기 전에 읽은 transcript는
  //    끝나기 직전 것이고, 이어진 상태 읽기는 idle을 본다.
  sources.length = 0;
  const shortReply: AgentMessage = { ...wakeReply, content: [{ type: "text", text: "짧게 끝난 Wake 응답" }], timestamp: 5 };
  server.transcripts.set(SESSION, history);
  server.states.set(SESSION, { running: false });
  mount(SESSION, history);
  await settle();
  server.staleTranscripts.set(SESSION, [[...history, wakePrompt]]);
  server.transcripts.set(SESSION, [...history, wakePrompt, shortReply]);
  server.states.set(SESSION, liveState());
  server.wake = { wake: false, reason: "already-claimed" };
  await confirmUpdateResume(intentFor(SESSION));
  await settle();
  assert.deepEqual(hook.messages, [...history, wakePrompt, shortReply], "이미 끝난 짧은 Wake 응답도 놓치지 않고 한 번만 보인다");
  assert.equal(hook.agentRunning, false);
  assert.equal(mainStream(SESSION), undefined, "끝난 run에는 스트림을 붙이지 않는다");
  renderer.unmount();

  // 3) 신호 뒤 이전 세션의 읽기가 늦게 끝나는 사이 다른 세션으로 옮겼다: 새 화면을 덮지 않는다.
  sources.length = 0;
  const otherHistory: AgentMessage[] = [{ role: "user", content: "다른 세션의 대화", timestamp: 1 }];
  server.transcripts.set(SESSION, history);
  server.states.set(SESSION, { running: false });
  server.transcripts.set(OTHER_SESSION, otherHistory);
  server.states.set(OTHER_SESSION, { running: false });
  mount(SESSION, history);
  await settle();
  let releaseLateRead!: () => void;
  server.gates.set(SESSION, new Promise<void>((resolve) => {
    releaseLateRead = resolve;
  }));
  server.transcripts.set(SESSION, [...history, wakePrompt, wakeReply]);
  server.states.set(SESSION, liveState({ isPromptRunning: true }));
  server.wake = { wake: true, requestId, stageHash, sessionId: SESSION };
  await confirmUpdateResume(intentFor(SESSION));
  props = sessionProps(OTHER_SESSION, otherHistory);
  renderer.rerender();
  await settle();
  releaseLateRead();
  await settle();
  await confirmUpdateResume(intentFor(SESSION));
  await settle();
  assert.deepEqual(hook.messages, otherHistory, "이전 세션의 늦은 Wake 응답이 새 세션 화면을 덮지 않는다");
  assert.equal(hook.agentRunning, false);
  assert.equal(mainStream(SESSION), undefined);
  renderer.unmount();

  // 2026-09-26 사용자 관측: 턴이 끝나고(스티커가 뜬 뒤) 서버가 이어서 시작한 run이 F5 전까지 안 보였다.
  // 주 스트림은 idle grace 뒤 닫히고, 선택된 화면에 남는 것은 entries 스트림뿐이다.
  const entriesStream = (id: string) => sources.find((source) => source.url.startsWith(`/api/agent/${id}/events?entries=1`));
  const openEntriesStream = (id: string) => {
    const stream = entriesStream(id);
    assert.ok(stream, "entries stream is open");
    return stream;
  };
  const mainStreams = (id: string) => sources.filter((source) => source.url === `/api/agent/${id}/events?view=chat`);
  const followPrompt: AgentMessage = { role: "user", content: "[백그라운드 결과] 작업이 끝났습니다.", timestamp: 6 };
  const followReply: AgentMessage = {
    role: "assistant", content: [{ type: "text", text: "결과를 받아 이어서 정리할게요" }], provider: "openai-codex", model: "gpt", stopReason: "stop", timestamp: 7,
  };

  // 4) 오래 도는 후속 run: 그 run에 붙고, 같은 시작 신호가 더 와도 주 스트림은 하나다.
  sources.length = 0;
  server.wake = null;
  server.transcripts.set(SESSION, history);
  server.states.set(SESSION, { running: false });
  mount(SESSION, history);
  await settle();
  const entries = entriesStream(SESSION);
  assert.ok(entries, "선택된 화면은 entries 스트림을 열어 둔다");
  assert.equal(mainStreams(SESSION).length, 0, "유휴 화면에는 주 스트림이 없다");
  server.transcripts.set(SESSION, [...history, followPrompt]);
  server.states.set(SESSION, liveState({ isStreaming: true }));
  entries.emit({ type: "connected", sessionId: SESSION });
  entries.emit({ type: "agent_start" });
  entries.emit({ type: "agent_start" });
  await settle();
  assert.equal(hook.agentRunning, true, "F5 없이 서버가 시작한 후속 run에 붙는다");
  assert.equal(mainStreams(SESSION).length, 1, "겹친 시작 신호가 주 스트림을 두 번 열지 않는다");
  entries.emit({ type: "agent_start" });
  await settle();
  assert.equal(mainStreams(SESSION).length, 1, "이미 붙은 run의 시작 신호는 무시한다");
  const follow = mainStreams(SESSION)[0];
  follow.emit({ type: "connected", sessionId: SESSION });
  server.transcripts.set(SESSION, [...history, followPrompt, followReply]);
  server.states.set(SESSION, liveState());
  follow.emit({ type: "message_end", message: followReply });
  follow.emit({ type: "agent_end" });
  follow.emit({ type: "agent_settled" });
  follow.emit({ type: "prompt_done" });
  await settle();
  assert.deepEqual(hook.messages, [...history, followPrompt, followReply], "후속 응답이 한 번만 보인다");
  assert.equal(hook.agentRunning, false);
  renderer.unmount();

  // 5) 짧은 후속 run: 붙기 전에 끝났다. 먼저 읽힌 transcript가 끝나기 전 것이어도 끝난 내용을 보인다.
  sources.length = 0;
  const shortFollow: AgentMessage = { ...followReply, content: [{ type: "text", text: "짧게 끝난 후속 응답" }], timestamp: 8 };
  server.transcripts.set(SESSION, history);
  server.states.set(SESSION, { running: false });
  mount(SESSION, history);
  await settle();
  server.staleTranscripts.set(SESSION, [[...history, followPrompt]]);
  server.transcripts.set(SESSION, [...history, followPrompt, shortFollow]);
  server.states.set(SESSION, liveState());
  openEntriesStream(SESSION).emit({ type: "agent_start" });
  await settle();
  assert.deepEqual(hook.messages, [...history, followPrompt, shortFollow], "이미 끝난 짧은 후속 응답도 F5 없이 보인다");
  assert.equal(hook.agentRunning, false);
  assert.equal(mainStreams(SESSION).length, 0, "끝난 run에는 주 스트림을 붙이지 않는다");
  renderer.unmount();

  // 6) 다른 세션으로 옮긴 뒤 이전 세션의 늦은 시작 신호는 새 화면을 건드리지 않는다.
  sources.length = 0;
  server.transcripts.set(SESSION, history);
  server.states.set(SESSION, { running: false });
  server.transcripts.set(OTHER_SESSION, otherHistory);
  server.states.set(OTHER_SESSION, { running: false });
  mount(SESSION, history);
  await settle();
  const previousEntries = entriesStream(SESSION);
  assert.ok(previousEntries, "entries stream is open");
  props = sessionProps(OTHER_SESSION, otherHistory);
  renderer.rerender();
  await settle();
  assert.equal(previousEntries.readyState, 2, "화면을 옮기면 이전 세션의 entries 스트림을 닫는다");
  server.transcripts.set(SESSION, [...history, followPrompt]);
  server.states.set(SESSION, liveState({ isStreaming: true }));
  previousEntries.emit({ type: "agent_start" });
  await settle();
  assert.deepEqual(hook.messages, otherHistory, "이전 세션의 run이 새 세션 화면을 덮지 않는다");
  assert.equal(hook.agentRunning, false);
  assert.equal(mainStreams(SESSION).length, 0);
  renderer.unmount();

  // 7) 프로젝트를 바꿨다 돌아오면 미리 읽은 값 없이 열린다. 보관한 대화는 바로 보이고 다시 내려받지 않는다.
  sources.length = 0;
  server.states.set(SESSION, { running: false });
  const plainFetch = globalThis.fetch;
  const reads: (string | null)[] = [];
  let served = history;
  globalThis.fetch = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    if (!String(input).startsWith(`/api/sessions/${SESSION}?`)) return plainFetch(input, init);
    const etag = `W/"${served.length}"`;
    const asked = new Headers(init.headers).get("if-none-match");
    reads.push(asked);
    return asked === etag ? new Response(null, { status: 304 }) : new Response(JSON.stringify(sessionData(SESSION, served)), { headers: { etag } });
  }) as unknown as typeof fetch;
  const reopen = async () => {
    reads.length = 0;
    props = { ...sessionProps(SESSION, history), initialData: null };
    renderer.mount(() => {
      hook = harnessedAgentSession(props);
    });
    await settle();
    renderer.unmount();
  };
  await reopen();
  await reopen();
  assert.deepEqual(reads, ['W/"2"'], "보관한 대화는 확인 요청 한 번으로 끝난다");
  assert.deepEqual(hook.messages, history);
  served = [...history, followPrompt];
  await reopen();
  assert.deepEqual(reads, ['W/"2"']);
  assert.deepEqual(hook.messages, served, "그사이 바뀐 답은 새로 받아 보인다");
});

// 2026-09-26: 마지막 응답의 message_end를 놓친 턴은 prompt_done·agent_settled가 세션 재로드를 기다리지
// 않고 판정해 "unknown"(캐릭터 큐 대신 중립음)이 됐다. 재로드 뒤 이 run이 남긴 응답으로 한 번만 알린다.
test("message_end를 놓친 턴은 재로드된 이 run의 응답으로 한 번만 완료를 알린다", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cuelo-hook-completion-"));
  const rendererKey = "__ompUseAgentSessionEffectRenderer";
  const fakeReactPath = join(directory, "react.mjs");
  await writeFile(fakeReactPath, [
    `const react = () => globalThis.${rendererKey}.react;`,
    ...["useState", "useReducer", "useRef", "useCallback", "useMemo", "useEffect"]
      .map((name) => `export const ${name} = (...args) => react().${name}(...args);`),
    "export const useLayoutEffect = (...args) => react().useEffect(...args);",
  ].join("\n"));
  const sourceRoot = new URL("../", import.meta.url);
  const subjectPath = join(directory, "useAgentSession.ts");
  await writeHarnessSubject(subjectPath, (text) => text
    .replace('from "react";', `from ${JSON.stringify(pathToFileURL(fakeReactPath).href)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => `from ${JSON.stringify(new URL(path, sourceRoot).href)};`)
    .replace(/await import\("@\/([^"]+)"\)/g, (_match: string, path: string) => `await import(${JSON.stringify(new URL(`${path}.ts`, sourceRoot).href)})`));
  const { useAgentSession: harnessedAgentSession } = await import(subjectPath) as UseAgentSessionModule;

  const globalKeys = ["window", "document", "sessionStorage", "EventSource", "fetch", "setTimeout", "setInterval", rendererKey];
  const originals: Record<string, unknown> = Object.fromEntries(globalKeys.map((key) => [key, Reflect.get(globalThis, key)]));
  t.after(async () => {
    for (const key of globalKeys) {
      if (originals[key] === undefined) Reflect.deleteProperty(globalThis, key);
      else Reflect.set(globalThis, key, originals[key]);
    }
    await rm(directory, { recursive: true, force: true });
  });
  globalThis.setTimeout = ((callback: (...callbackArgs: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = (originals.setTimeout as typeof setTimeout)(callback, ms, ...args);
    timer.unref?.();
    return timer;
  }) as unknown as typeof setTimeout;
  globalThis.setInterval = ((callback: (...callbackArgs: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = (originals.setInterval as typeof setInterval)(callback, ms, ...args);
    timer.unref?.();
    return timer;
  }) as unknown as typeof setInterval;
  class FakeEventSource {
    url: string;
    readyState: number;
    onmessage?: (message: { data: string }) => void;
    constructor(url: string) {
      this.url = url;
      this.readyState = 0;
      sources.push(this);
    }
    emit(event: AgentEventInput) {
      if (event.type === "connected") this.readyState = 1;
      this.onmessage?.({ data: JSON.stringify(event) });
    }
    close() {
      this.readyState = 2;
    }
  }
  const sources: FakeEventSource[] = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/", search: "", hash: "" } }) as unknown as Window & typeof globalThis;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", title: "" }) as unknown as Document;
  const storage = new Map<string, string>();
  globalThis.sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: unknown) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
  } as unknown as Storage;

  const SESSION = "11111111-2222-4333-8444-555555555555";
  const OTHER_SESSION = "99999999-8888-4777-8666-555555555555";
  const sessionData = (id: string, messages: AgentMessage[]): SessionData => ({
    sessionId: id,
    filePath: `/tmp/${id}.jsonl`,
    totalActiveMs: 0,
    tree: [],
    leafId: messages.length ? `${id}-${messages.length}` : null,
    context: { messages, entryIds: messages.map((_message: AgentMessage, index: number) => `${id}-${index + 1}`), thinkingLevel: "off", model: null },
  });
  const server: { transcript: AgentMessage[]; state: LiveStateReply; gate: Promise<void> | null; failReload: boolean; slashOutput: unknown[] } = { transcript: [], state: { running: false }, gate: null, failReload: false, slashOutput: [] };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = String(input);
    const transcript = url.match(/^\/api\/sessions\/([^/?]+)\?deferThinking=1&deferMedia=1(?:&omitBashTrace=1(?:&brief=1)?)?$/);
    if (transcript) {
      const id = decodeURIComponent(transcript[1]);
      await server.gate;
      if (server.failReload) return json({ error: "reload failed" }, 500);
      return json(sessionData(id, id === SESSION ? server.transcript : []));
    }
    if (init.method === "POST" && url === `/api/agent/${SESSION}`) {
      const command = JSON.parse(init.body as string) as { type: string };
      if (command.type === "execute_slash_command") return json({ success: true, data: { handled: true, output: server.slashOutput } });
      return json({ success: true, data: command.type === "get_tools" ? [] : {} });
    }
    if (/^\/api\/(?:sessions\/[^/?]+\/state|agent\/[^/?]+(?:\?view=context)?)$/.test(url)) return json(server.state);
    return json({ success: true, data: {} });
  }) as unknown as typeof fetch;

  const renderer = createEffectRenderer();
  Reflect.set(globalThis, rendererKey, renderer);
  const settle = async () => {
    for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const running = (flags: LiveStateFlags) => ({
    running: true,
    state: { isStreaming: false, isPromptRunning: false, isBashRunning: false, isCompacting: false, isHandoffRunning: false, ...flags },
  });
  const user: AgentMessage = { role: "user", content: "폰에서 눌러 봐", timestamp: 1 };
  // 의도적으로 정규화 전 코어 표기(id/name/arguments)다. 타입과 다른 모양이 이 시험의 대상이다.
  const toolTurn = {
    role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }],
    provider: "anthropic", model: "claude-opus-5-5", credentialId: 11, stopReason: "toolUse", timestamp: 2,
  } as unknown as AgentMessage;
  const toolResult: AgentMessage = { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 };
  const finalReply: AgentMessage = {
    role: "assistant", content: [{ type: "text", text: "확인했어요." }],
    provider: "anthropic", model: "claude-opus-5-5", credentialId: 11, stopReason: "stop", timestamp: 4,
  };
  const MIO_DONE = { outcome: "completed", sessionId: SESSION, provider: "anthropic", model: "claude-opus-5-5", credentialId: 11 };

  let props!: AgentSessionOptions;
  let hook!: AgentSessionHook;
  let completions!: unknown[];
  const mount = (transcript: AgentMessage[], state: LiveStateReply) => {
    sources.length = 0;
    completions = [];
    server.transcript = transcript;
    server.state = state;
    props = fixtureOptions({
      session: { id: SESSION, name: "Test", cwd: "/tmp" },
      newSessionCwd: null,
      initialData: sessionData(SESSION, transcript),
      onAgentEnd: (completion: unknown) => completions.push(completion),
    });
    renderer.mount(() => {
      hook = harnessedAgentSession(props);
    });
  };
  const mainStream = () => sources.find((source) => source.url === `/api/agent/${SESSION}/events?view=chat`);
  const openMainStream = () => {
    const stream = mainStream();
    assert.ok(stream, "main stream is open");
    return stream;
  };
  // 탭이 실행 중인 run에 붙은 뒤 마지막 응답의 조각만 받고 message_end는 받지 못한다.
  const adoptAndStreamWithoutEnd = async (state: LiveStateReply) => {
    mount([user, toolTurn, toolResult], state);
    await settle();
    assert.equal(hook.agentRunning, true);
    openMainStream().emit({ type: "connected", sessionId: SESSION });
    openMainStream().emit({ type: "message_update", message: { ...finalReply, stopReason: undefined } });
    await settle();
  };

  // 1) 새로고침 중 이어받은 prompt run: prompt_done이 판정한다.
  await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
  server.transcript = [user, toolTurn, toolResult, finalReply];
  server.state = { running: false };
  for (const type of ["agent_end", "agent_settled", "prompt_done"]) openMainStream().emit({ type });
  await settle();
  assert.deepEqual(completions, [MIO_DONE], "이어받은 prompt run");
  renderer.unmount();

  // On cancellation prompt_done can beat the SDK's terminal frame. No
  // agent_settled follows in OMP 19.8.12 or 19.8.14.
  await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
  openMainStream().emit({ type: "agent_end", isTerminal: false });
  await settle();
  assert.equal(hook.agentRunning, true);
  openMainStream().emit({ type: "agent_start" });
  server.state = { running: false };
  openMainStream().emit({ type: "prompt_done" });
  openMainStream().emit({ type: "agent_end", isTerminal: true });
  await settle();
  assert.equal(hook.agentRunning, false);
  assert.equal(completions.length, 1);
  renderer.unmount();

  // 2) 서버가 시작한 run(prompt_done 없음): agent_settled가 판정한다.
  await adoptAndStreamWithoutEnd(running({ isStreaming: true }));
  server.transcript = [user, toolTurn, toolResult, finalReply];
  server.state = { running: false };
  for (const type of ["agent_end", "agent_settled"]) openMainStream().emit({ type });
  await settle();
  assert.deepEqual(completions, [MIO_DONE], "서버가 시작한 run");
  renderer.unmount();

  // 3) run 중 탭 로컬 명령 결과가 끼어든 뒤 정상 응답이 온다. 로컬 결과는 이 run의 응답을 가리지 않는다.
  await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
  server.slashOutput = ["Fast mode is on."];
  assert.deepEqual(await hook.handleBuiltinSlashCommand("/fast status"), { handled: true });
  assert.equal(hook.messages.at(-1)!.role, "custom", "로컬 명령 결과가 대화에 붙는다");
  server.transcript = [user, toolTurn, toolResult, finalReply];
  server.state = { running: false };
  for (const type of ["agent_end", "agent_settled", "prompt_done"]) openMainStream().emit({ type });
  await settle();
  assert.equal(hook.messages.filter((message) => message.role === "custom").length, 1, "재로드 뒤에도 로컬 결과는 한 번 남는다");
  assert.deepEqual(completions, [MIO_DONE], "로컬 명령 결과 뒤 정상 응답");
  renderer.unmount();

  // A local command must not hide the completed compacted request before any reload.
  mount([finalReply], { running: false });
  await settle();
  const snapshot = readOpenRequest([
    { entryId: "hidden-user", message: user },
    { entryId: "hidden-write", message: withoutModel({ role: "assistant", content: [{ type: "toolCall", toolCallId: "write", toolName: "write", input: { path: "src/a.ts" } }] }) },
    { entryId: "hidden-result", message: { role: "toolResult", toolCallId: "write", toolName: "write", content: [{ type: "text", text: "ok" }], isError: false } },
  ], [{ entryId: `${SESSION}-1`, message: finalReply }], "/tmp");
  const visibleFiles = () => {
    const { main } = partitionTranscriptPlan(hook.messages, buildTranscriptRenderPlan(hook.messages));
    return [...summarizeFinishedTurns(main, hook.messages, null, new Map(), "/tmp", snapshot, hook.entryIds).values()]
      .flatMap((summary) => summary.files.map((file) => file.filePath));
  };
  assert.deepEqual(visibleFiles(), ["/tmp/src/a.ts"]);
  for (const output of ["No MCP servers configured.", "Fast mode is on."]) {
    server.slashOutput = [output];
    await hook.handleBuiltinSlashCommand("/fast status");
    await settle();
    assert.deepEqual(visibleFiles(), ["/tmp/src/a.ts"], "local command output preserves the completed request card immediately");
  }
  renderer.unmount();

  // 4) 응답 없이 끝나는 명령 run: 지난 턴의 응답으로 완료를 판정하지 않는다.
  mount([user, toolTurn, toolResult, finalReply], { running: false });
  await settle();
  const send = hook.handleSend("/fast status");
  openMainStream().emit({ type: "connected", sessionId: SESSION });
  await send;
  openMainStream().emit({ type: "prompt_done" });
  await settle();
  assert.deepEqual(completions, [{ outcome: "unknown", sessionId: SESSION }], "응답 없는 명령 run");
  renderer.unmount();

  // 5) 재로드가 실패하면 처음 판정으로 한 번 알린다.
  await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
  server.failReload = true;
  server.state = { running: false };
  for (const type of ["agent_end", "agent_settled", "prompt_done"]) openMainStream().emit({ type });
  await settle();
  server.failReload = false;
  assert.deepEqual(completions, [{ outcome: "unknown", sessionId: SESSION }], "재로드 실패");
  renderer.unmount();

  // 6) 재로드를 기다리는 사이 새 run이 시작되면 늦은 재판정이 그 run의 값을 읽지 않는다.
  await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
  let release!: () => void;
  server.gate = new Promise<void>((resolve) => { release = resolve; });
  server.transcript = [user, toolTurn, toolResult, finalReply];
  server.state = { running: false };
  for (const type of ["agent_end", "agent_settled", "prompt_done"]) openMainStream().emit({ type });
  await settle();
  assert.deepEqual(completions, [], "재로드 전에는 알리지 않는다");
  const nextReply: AgentMessage = { ...finalReply, content: [{ type: "text", text: "다음 run" }], timestamp: 5 };
  openMainStream().emit({ type: "agent_start" });
  openMainStream().emit({ type: "message_end", message: nextReply });
  server.gate = null;
  release();
  await settle();
  assert.deepEqual(completions, [{ outcome: "unknown", sessionId: SESSION }], "새 run 시작");
  renderer.unmount();

  // 7) 재로드를 기다리는 사이 다른 세션으로 옮기면 처음 판정을 원래 세션으로 한 번 알린다.
  await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
  server.gate = new Promise((resolve) => { release = resolve; });
  server.transcript = [user, toolTurn, toolResult, finalReply];
  server.state = { running: false };
  for (const type of ["agent_end", "agent_settled", "prompt_done"]) openMainStream().emit({ type });
  await settle();
  props = fixtureOptions({ ...props, session: { id: OTHER_SESSION, name: "Other", cwd: "/tmp" }, initialData: sessionData(OTHER_SESSION, []) });
  renderer.rerender();
  await settle();
  server.gate = null;
  release();
  await settle();
  assert.deepEqual(completions, [{ outcome: "unknown", sessionId: SESSION }], "세션 전환");
  renderer.unmount();

  // 8) 마지막 응답 뒤 거절된 추가 입력은 알리되 이어진 run의 정상 완료를 실패로 바꾸지 않는다. 실제 실패는 그대로 실패다.
  for (const [error, outcome] of [[{ runContinues: true }, "completed"], [{ runContinues: false }, "failed"], [{}, "failed"]] as const) {
    await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
    openMainStream().emit({ type: "message_end", message: finalReply });
    openMainStream().emit({ type: "prompt_error", errorMessage: "input rejected", ...error });
    server.transcript = [user, toolTurn, toolResult, finalReply];
    server.state = { running: false };
    for (const type of ["agent_end", "agent_settled", "prompt_done"]) openMainStream().emit({ type });
    await settle();
    assert.deepEqual(completions, [{ ...MIO_DONE, outcome }], JSON.stringify(error));
    assert.ok(hook.notices.some((notice) => notice.message === "input rejected"), "오류 알림은 항상 보인다");
    renderer.unmount();
  }

  // 9) 화면의 응답 뒤에 놓친 것이 있을 수 있는데 서버 기록을 확인하지 못하면 완료로 알리지 않는다. 한 번은 알린다.
  const NOT_CONFIRMED = [{ ...MIO_DONE, outcome: "unknown" }];
  for (const blocked of ["재로드 실패", "상태 조회 뒤 재로드 실패", "새 run 시작", "세션 전환"]) {
    await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
    openMainStream().emit({ type: "message_end", message: finalReply });
    openMainStream().emit({ type: "connected", sessionId: SESSION });
    server.state = { running: false };
    server.failReload = blocked.endsWith("재로드 실패");
    if (!server.failReload) server.gate = new Promise((resolve) => { release = resolve; });
    if (blocked.startsWith("상태 조회")) window.dispatchEvent(new CustomEvent("cuelo:connection-restored", { detail: {} }));
    else for (const type of ["agent_end", "agent_settled", "prompt_done"]) openMainStream().emit({ type });
    await settle();
    if (blocked === "새 run 시작") openMainStream().emit({ type: "agent_start" });
    if (blocked === "세션 전환") {
      props = fixtureOptions({ ...props, session: { id: OTHER_SESSION, name: "Other", cwd: "/tmp" }, initialData: sessionData(OTHER_SESSION, []) });
      renderer.rerender();
    }
    await settle();
    if (server.gate) release();
    server.gate = null;
    await settle();
    server.failReload = false;
    assert.deepEqual(completions, NOT_CONFIRMED, blocked);
    renderer.unmount();
  }

  // 10) 이벤트로 받은 마지막 응답이 run의 끝이 아니거나 잘렸으면 완료로 알리지 않는다. `events`는 받은 것, `saved`는 서버 기록이다.
  const cutReply: AgentMessage = { ...finalReply, stopReason: "length" };
  const failedReply: AgentMessage = { ...finalReply, content: [], stopReason: "error", errorMessage: "overloaded" };
  const abortedReply: AgentMessage = { ...finalReply, stopReason: "aborted" };
  const followUp: AgentMessage = { role: "user", content: "이것도 해 줘", timestamp: 5 };
  const secondReply: AgentMessage = { ...finalReply, content: [{ type: "text", text: "그것도 했어요." }], timestamp: 6 };
  const notice: AgentMessage = { role: "custom", customType: "autolearn-saved", content: "saved", display: true, timestamp: 7 };
  const said = (message: AgentMessage): AgentEventInput => ({ type: "message_end", message });
  const streaming: AgentEventInput = { type: "message_update", message: { ...finalReply, stopReason: undefined } };
  const reconnected: AgentEventInput = { type: "connected", sessionId: SESSION };
  const base = [user, toolTurn, toolResult];
  const cases: [string, AgentEventInput[], AgentMessage[], string][] = [
    ["정상 종료", [said(finalReply)], [...base, finalReply], "completed"],
    ["잘린 응답", [said(cutReply)], [...base, cutReply], "failed"],
    ["잘린 응답의 message_end 유실", [], [...base, cutReply], "failed"],
    ["오류", [said(failedReply)], [...base, failedReply], "failed"],
    ["사용자 중지", [said(abortedReply)], [...base, abortedReply], "aborted"],
    ["도구 요청만 받고 뒤의 정상 응답 유실", [said(toolTurn), said(toolResult)], [...base, toolTurn, toolResult, finalReply], "completed"],
    ["도구 요청만 받고 뒤의 실패 유실", [said(toolTurn), said(toolResult)], [...base, toolTurn, toolResult, cutReply], "failed"],
    ["도구 결과에서 끊긴 run", [said(toolTurn), said(toolResult)], [...base, toolTurn, toolResult], "unknown"],
    ["도구 단계의 확장 오류", [said(toolTurn), { type: "extension_error", error: "hook broke" }], [...base, toolTurn, toolResult, finalReply], "completed"],
    ["재시도 응답의 끝 유실", [said(failedReply), streaming], [...base, finalReply], "completed"],
    ["답한 뒤 넣은 글이 답을 못 받음", [said(finalReply), said(followUp)], [...base, finalReply, followUp], "unknown"],
    ["답한 뒤 넣은 글의 실패 유실", [said(finalReply), said(followUp)], [...base, finalReply, followUp, cutReply], "failed"],
    ["재연결 사이 뒤 응답의 실패 유실", [said(finalReply), reconnected], [...base, finalReply, followUp, cutReply], "failed"],
    ["재연결 사이 새 응답 없음", [said(finalReply), reconnected], [...base, finalReply, notice], "completed"],
    ["마지막 응답 뒤의 알림", [], [...base, finalReply, notice], "completed"],
    ["이어진 두 응답", [said(finalReply), said(followUp), said(secondReply)], [...base, finalReply, followUp, secondReply], "completed"],
  ];
  for (const [name, events, saved, outcome] of cases) {
    // prompt_done을 받는 길과, 끝 이벤트를 모두 놓쳐 상태 조회로 끝을 아는 길.
    for (const ending of ["events", "poll"]) {
      await adoptAndStreamWithoutEnd(running({ isStreaming: true, isPromptRunning: true }));
      for (const event of events) openMainStream().emit(event);
      server.transcript = saved;
      server.state = { running: false };
      if (ending === "events") for (const type of ["agent_end", "agent_settled", "prompt_done"]) openMainStream().emit({ type });
      else window.dispatchEvent(new CustomEvent("cuelo:connection-restored", { detail: {} }));
      await settle();
      assert.deepEqual(completions.map((completion) => (completion as { outcome: string }).outcome), [outcome], `${name} (${ending})`);
      renderer.unmount();
    }
  }
});

// 새 세션(session=null)에서 실제 훅을 렌더하고 fetch/EventSource만 대역으로 쓴다. provider·서버 호출 없음.
// `ceilingHook`으로 set_thinking_ceiling 응답을 지연/실패시키고, console.error는 모아 두었다가 단언한다.
interface NewSessionCall {
  url: string;
  type?: string;
  message?: string;
  ceiling?: unknown;
  cwd?: unknown;
  provider?: unknown;
  modelId?: unknown;
  autoWorktree?: unknown;
  [key: string]: unknown;
}

interface NewSessionFixture {
  calls: NewSessionCall[];
  errors: string[];
  created: number;
  restores: number;
  /** 각 복원이 돌아간 초안 키. */
  restoreKeys: (string | undefined)[];
  closeComposer: () => void;
  /** 모델 외 세션 명령의 응답을 바꾼다. 없으면 성공. */
  commandHook: (body: NewSessionCall) => Promise<Response | undefined>;
  ceilingHook: (ceiling?: unknown) => Promise<unknown>;
  createdModel: { provider: string; modelId: string } | null;
  createHook: (body: NewSessionCall) => Promise<unknown>;
  modelHook: (body: NewSessionCall) => Promise<unknown>;
  readonly hook: AgentSessionHook;
  kinds: () => string[];
}

function createNewSessionFixture(t: TestContext, options: Partial<Omit<AgentSessionOptions, "session" | "chatInputRef">> = {}) {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const releaseTimers = holdTestTimers();
  t.after(() => {
    releaseTimers();
    if (originalEventSource === undefined) Reflect.deleteProperty(globalThis, "EventSource");
    else globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  });
  const errors: string[] = [];
  console.error = (message: unknown) => { errors.push(String(message)); };
  class ConnectedEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    readyState: number;
    onmessage?: (message: { data: string }) => void;
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "connected" }) }));
    }
    close() {}
  }
  globalThis.EventSource = ConnectedEventSource as unknown as typeof EventSource;
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  let rendered: AgentSessionHook | undefined;
  const fixture: NewSessionFixture = {
    calls: [],
    errors,
    created: 0,
    restores: 0,
    restoreKeys: [],
    closeComposer: () => { chatInputRef.current = null; },
    commandHook: async () => undefined,
    // 기본은 즉시 성공. 지연은 promise를 돌려주고 실패는 throw한다.
    ceilingHook: async () => {},
    // 생성 응답이 돌려주는 모델과 생성·set_model 응답은 시험이 바꾼다. 기본은 모델 없는 즉시 성공.
    createdModel: null,
    createHook: async () => {},
    modelHook: async () => {},
    get hook() {
      assert.ok(rendered, "hook was captured by the first render");
      return rendered;
    },
    kinds: () => fixture.calls.map((call) => call.type === "prompt"
      ? `prompt:${call.message}`
      : call.type === "set_thinking_ceiling" ? `ceiling:${call.ceiling}` : String(call.type)),
  };
  globalThis.fetch = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    if (init.method !== "POST") return json({ context: { messages: [], entryIds: [] }, tree: [], leafId: null });
    const body = JSON.parse(init.body as string) as Omit<NewSessionCall, "url">;
    fixture.calls.push({ url: String(input), ...body });
    if (String(input) === "/api/agent/new") {
      fixture.created += 1;
      await fixture.createHook({ url: String(input), ...body });
      return json({ sessionId: "made", ...(fixture.createdModel ? { model: fixture.createdModel } : {}) });
    }
    if (body.type === "set_model") await fixture.modelHook({ url: String(input), ...body });
    if (body.type === "set_thinking_ceiling") await fixture.ceilingHook(body.ceiling);
    const replaced = await fixture.commandHook({ url: String(input), ...body });
    if (replaced) return replaced;
    if (body.type === "get_commands") return json({ success: true, data: { commands: [] } });
    return json({ success: true, data: body.type === "get_tools" ? [] : null });
  }) as unknown as typeof fetch;
  const composer = { restoreSubmission: (_text: string, _images?: unknown, _documents?: unknown, key?: string) => {
    fixture.restores += 1;
    fixture.restoreKeys.push(key);
  } };
  const chatInputRef: { current: typeof composer | null } = { current: composer };
  function Harness({ capture }: { capture: (value: AgentSessionHook) => void }) {
    capture(useAgentSession(fixtureOptions({
      session: null,
      newSessionCwd: "/tmp/new-project",
      ...options,
      chatInputRef,
    })));
    return null;
  }
  renderToStaticMarkup(React.createElement(Harness, { capture: (value) => { rendered = value; } }));
  assert.ok(rendered, "hook was captured by the first render");
  return fixture;
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) await settle();
  assert.ok(predicate(), "기다리던 조건이 만족되지 않았다");
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const connectionFailure = () => { throw new TypeError("connection failed before reaching server"); };

const rejectedPrompt = () => new Response(
  JSON.stringify({ error: "busy", code: "update_draining", accepted: false }),
  { status: 503, headers: { "Content-Type": "application/json" } },
);

test("a new chat's unsent first message returns to that chat's draft, not to the hidden session id", async (t) => {
  const f = createNewSessionFixture(t);
  f.commandHook = async (body) => body.type === "prompt" ? rejectedPrompt() : undefined;
  assert.equal(await f.hook.handleSend("first"), "returned");
  assert.equal(f.created, 1);
  assert.deepEqual(f.restoreKeys, ["new:/tmp/new-project"]);
});

test("a failed session creation returns the message to the new chat's draft, not whichever chat is open", async (t) => {
  const f = createNewSessionFixture(t);
  f.createHook = async () => connectionFailure();
  assert.equal(await f.hook.handleSend("first"), "returned");
  assert.deepEqual(f.restoreKeys, ["new:/tmp/new-project"]);
});

test("an unsent message is kept in its draft when no composer is on screen", async (t) => {
  const f = createNewSessionFixture(t);
  f.createHook = async () => connectionFailure();
  clearDraft("new:/tmp/new-project");
  t.after(() => clearDraft("new:/tmp/new-project"));
  f.closeComposer();
  assert.equal(await f.hook.handleSend("first"), "returned");
  assert.equal(getDraft("new:/tmp/new-project")?.value, "first");
});

test("a rejected shell command goes back only into its own empty draft", async (t) => {
  const key = "new:/tmp/new-project";
  const f = createNewSessionFixture(t);
  f.commandHook = async (body) => body.type === "bash" ? rejectedPrompt() : undefined;
  clearDraft(key);
  t.after(() => clearDraft(key));
  f.closeComposer();
  assert.equal(await f.hook.handleSend("!ls"), "returned");
  assert.equal(getDraft(key)?.value, "!ls");
  assert.equal(await f.hook.handleSend("!!pwd"), "returned");
  assert.equal(getDraft(key)?.value, "!ls", "unsent text is not merged or replaced");
  assert.deepEqual(f.kinds().filter((kind) => kind === "bash"), ["bash", "bash"], "nothing is sent again");
  const ticket = nextDraftRecovery(key);
  assert.ok(ticket);
  clearDraft(key);
  assert.equal(recoverDraft(key, ticket), true);
  assert.equal(getDraft(key)?.value, "!!pwd");
});

test("a failed shell session creation returns the command even with no composer", async (t) => {
  const key = "new:/tmp/new-project";
  const f = createNewSessionFixture(t);
  f.createHook = async () => connectionFailure();
  f.closeComposer();
  clearDraft(key);
  t.after(() => clearDraft(key));
  assert.equal(await f.hook.handleSend("!!pwd"), "returned");
  assert.equal(getDraft(key)?.value, "!!pwd");
  assert.equal(f.kinds().includes("bash"), false);
});

test("a rejected follow-up returns to the draft shown when the rejection arrives", async (t) => {
  const f = createNewSessionFixture(t, { onSessionCreated: () => {} });
  const gate = deferred();
  f.commandHook = async (body) => {
    if (body.type !== "follow_up") return undefined;
    if (body.message === "late") await gate.promise;
    return rejectedPrompt();
  };
  await f.hook.ensureNewSession();
  // Not promoted yet: the composer still shows the new-chat draft.
  assert.equal(await f.hook.handleFollowUp("early"), "returned");
  const late = f.hook.handleFollowUp("late");
  assert.equal(await f.hook.handleSend("first"), "accepted");
  gate.resolve();
  assert.equal(await late, "returned");
  assert.deepEqual(f.restoreKeys, ["new:/tmp/new-project", "made"]);
});

test("a failed session creation keeps the tool choice made while waiting", async (t) => {
  const selections: string[] = [];
  const f = createNewSessionFixture(t, { setToolPreset: preset => selections.push(preset) });
  const gate = deferred();
  f.createHook = async () => { await gate.promise; connectionFailure(); };
  const creation = f.hook.ensureNewSession();
  await until(() => f.created === 1);
  const change = f.hook.handleToolPresetChange("none");
  gate.resolve();
  await assert.rejects(creation, /connection failed/);
  await change;
  assert.deepEqual(selections, ["none"]);
  assert.deepEqual(f.kinds(), ["ensure_session"]);
});

test("새 세션의 첫 추론 상한 적용이 실패하면 prompt 없이 멈추고 다음 전송이 같은 세션에 상한을 다시 건다", async (t) => {
  const f = createNewSessionFixture(t);
  let failures = 1;
  f.ceilingHook = async () => { if (failures-- > 0) connectionFailure(); };

  await f.hook.handleThinkingLevelChange("auto", "high");
  await f.hook.handleSend("first");
  assert.deepEqual(f.kinds(), ["ensure_session", "ceiling:high"], "상한 실패 뒤 prompt는 나가지 않는다");
  assert.equal(f.restores, 1);
  assert.deepEqual(f.errors, ["Failed to send message:"]);

  await f.hook.handleSend("second");
  assert.deepEqual(f.kinds(), ["ensure_session", "ceiling:high", "ceiling:high", "prompt:second"]);
  assert.equal(f.created, 1, "세션은 한 번만 만든다");
  assert.ok(f.calls.filter((call) => call.url !== "/api/agent/new").every((call) => call.url === "/api/agent/made"));

  const before = f.calls.length;
  assert.equal(await f.hook.ensureNewSession(), "made");
  assert.equal(f.calls.length, before, "적용이 끝난 세션에는 상한을 다시 걸지 않는다");
});

test("upkeep creation forces a worktree only on its creating POST", async (t) => {
  const upkeep = createNewSessionFixture(t, { newSessionAutoWorktree: true });
  await upkeep.hook.ensureNewSession();
  await upkeep.hook.ensureNewSession();
  assert.equal(upkeep.created, 1);
  assert.equal(upkeep.calls[0].autoWorktree, true);
  assert.equal(upkeep.calls[0].cwd, "/tmp/new-project");
});

test("a later ordinary draft at the same cwd does not inherit upkeep worktree selection", async (t) => {
  const ordinary = createNewSessionFixture(t);
  await ordinary.hook.ensureNewSession();
  assert.equal(ordinary.calls[0].cwd, "/tmp/new-project");
  assert.equal(Object.hasOwn(ordinary.calls[0], "autoWorktree"), false);
});

test("진행 중인 상한 적용을 동시 호출이 앞질러 세션 ID를 받지 못한다", async (t) => {
  const f = createNewSessionFixture(t);
  const gate = deferred();
  f.ceilingHook = () => gate.promise;
  await f.hook.handleThinkingLevelChange("auto", "low");
  const first = f.hook.ensureNewSession();
  await until(() => f.kinds().includes("ceiling:low"));
  let secondDone = false;
  const second = f.hook.ensureNewSession().then((id) => { secondDone = true; return id; });
  await settle();
  assert.equal(secondDone, false, "상한 적용이 끝나기 전에는 돌려주지 않는다");
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), ["made", "made"]);
  assert.deepEqual(f.kinds(), ["ensure_session", "ceiling:low"], "상한은 한 번만 건다");
});

test("상한을 고르지 않은 새 세션은 상한 명령 없이 prompt를 보낸다", async (t) => {
  const f = createNewSessionFixture(t);
  await f.hook.handleSend("hello");
  assert.deepEqual(f.kinds(), ["ensure_session", "prompt:hello"]);
  assert.deepEqual(f.errors, []);
});

test("상한 적용이 실패한 세션에서 사용자가 상한을 바꾸면 최신 선택이 적용되고 그 뒤 전송은 다시 걸지 않는다", async (t) => {
  const f = createNewSessionFixture(t);
  let failures = 1;
  f.ceilingHook = async () => { if (failures-- > 0) connectionFailure(); };
  await f.hook.handleThinkingLevelChange("auto", "high");
  await f.hook.handleSend("first");
  assert.deepEqual(f.kinds(), ["ensure_session", "ceiling:high"]);

  await f.hook.handleThinkingLevelChange("auto", "low");
  assert.deepEqual(f.kinds().slice(2), ["ceiling:low", "set_thinking_level"]);
  await f.hook.handleSend("second");
  assert.deepEqual(f.kinds().slice(4), ["prompt:second"], "이미 적용된 상한은 다시 걸지 않는다");
});

test("첫 상한 요청이 나가는 사이 사용자가 상한을 해제하면 해제가 마지막에 적용되고 실패하면 다음 전송이 다시 시도한다", async (t) => {
  const f = createNewSessionFixture(t);
  const gate = deferred();
  let nullFailures = 1;
  f.ceilingHook = async (ceiling) => {
    if (ceiling === "high") await gate.promise;
    else if (ceiling === null && nullFailures-- > 0) connectionFailure();
  };
  await f.hook.handleThinkingLevelChange("auto", "high");
  const creating = f.hook.ensureNewSession();
  await until(() => f.kinds().includes("ceiling:high"));
  const clearing = f.hook.handleThinkingLevelChange("auto", null);
  await settle();
  assert.deepEqual(f.kinds(), ["ensure_session", "ceiling:high"], "해제는 진행 중인 요청 뒤로 직렬화된다");
  gate.resolve();
  await creating.catch(() => {});
  await clearing;
  assert.deepEqual(f.kinds().slice(0, 3), ["ensure_session", "ceiling:high", "ceiling:null"]);
  assert.deepEqual(f.errors, ["Failed to set thinking level:"], "최신 선택(해제)의 실패가 성공으로 가려지지 않는다");

  await f.hook.handleSend("after");
  assert.deepEqual(f.kinds().filter((kind) => kind !== "set_thinking_level").slice(3), ["ceiling:null", "prompt:after"]);
  assert.equal(f.created, 1);
});

test("첫 상한 요청이 나가는 사이 해제가 성공하면 prompt 전에 상한을 더 걸지 않는다", async (t) => {
  const f = createNewSessionFixture(t);
  const gate = deferred();
  f.ceilingHook = async (ceiling) => { if (ceiling === "high") await gate.promise; };
  await f.hook.handleThinkingLevelChange("auto", "high");
  const creating = f.hook.ensureNewSession();
  await until(() => f.kinds().includes("ceiling:high"));
  const clearing = f.hook.handleThinkingLevelChange("auto", null);
  gate.resolve();
  await Promise.all([creating, clearing]);
  assert.deepEqual(f.kinds().filter((kind) => kind !== "set_thinking_level"), ["ensure_session", "ceiling:high", "ceiling:null"]);
  await f.hook.handleSend("go");
  assert.deepEqual(f.kinds().slice(-1), ["prompt:go"]);
  assert.equal(f.kinds().filter((kind) => kind.startsWith("ceiling:")).length, 2);
  assert.deepEqual(f.errors, []);
});

test("상한 적용이 남은 세션에서는 내장 슬래시 명령도 상한을 다시 건 뒤 진행한다", async (t) => {
  const f = createNewSessionFixture(t);
  let failures = 1;
  f.ceilingHook = async () => { if (failures-- > 0) connectionFailure(); };
  await f.hook.handleThinkingLevelChange("auto", "high");
  await f.hook.handleSend("first");
  assert.deepEqual(f.kinds(), ["ensure_session", "ceiling:high"]);
  await f.hook.handleBuiltinSlashCommand("/session").catch(() => {});
  assert.deepEqual(f.kinds().slice(0, 3), ["ensure_session", "ceiling:high", "ceiling:high"], "내장 명령이 미완 상한을 우회하지 못한다");
});

test("/copy does not write or offer a late answer after a newer copy or a session switch", async t => {
  const selected: string[] = [];
  const f = createNewSessionFixture(t, { onCopyBlocked: text => { selected.push(text); return true; } });
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writes: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    async writeText(text: string) { writes.push(text); throw new DOMException("Denied", "NotAllowedError"); },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  });
  const old = deferred();
  const other = deferred();
  let reads = 0;
  f.commandHook = async body => {
    if (body.type !== "get_last_assistant_text") return;
    const answer = ++reads;
    if (answer === 1) await old.promise;
    if (answer === 3) await other.promise;
    return Response.json({ success: true, data: { text: `answer ${answer}` } });
  };
  const first = f.hook.handleBuiltinSlashCommand("/copy");
  await until(() => reads === 1);
  assert.deepEqual(await f.hook.handleBuiltinSlashCommand("/copy"), { handled: true });
  old.resolve();
  await first;
  const third = f.hook.handleBuiltinSlashCommand("/copy");
  await until(() => reads === 3);
  f.hook.sessionIdRef.current = "another";
  other.resolve();
  await third;
  assert.deepEqual(writes, ["answer 2"]);
  assert.deepEqual(selected, ["answer 2"]);
});

// Fast 번개: 값은 그 세션·모델의 것으로만 보이고, 읽는 사이 대상이 바뀌면 옛 값을 뒤집어 쓰지 않는다.
test("Fast 상태는 세션·모델에 묶이고, 상태를 읽는 사이 모델·세션이 바뀌면 바꾸지 않는다", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cuelo-hook-fast-"));
  const rendererKey = "__ompUseAgentSessionEffectRenderer";
  const fakeReactPath = join(directory, "react.mjs");
  await writeFile(fakeReactPath, [
    `const react = () => globalThis.${rendererKey}.react;`,
    ...["useState", "useReducer", "useRef", "useCallback", "useMemo", "useEffect"]
      .map((name) => `export const ${name} = (...args) => react().${name}(...args);`),
    "export const useLayoutEffect = (...args) => react().useEffect(...args);",
  ].join("\n"));
  const sourceRoot = new URL("../", import.meta.url);
  const subjectPath = join(directory, "useAgentSession.ts");
  await writeHarnessSubject(subjectPath, (text) => text
    .replace('from "react";', `from ${JSON.stringify(pathToFileURL(fakeReactPath).href)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => `from ${JSON.stringify(new URL(path, sourceRoot).href)};`));
  const { useAgentSession: harnessedAgentSession } = await import(subjectPath) as UseAgentSessionModule;

  const globalKeys = ["window", "document", "sessionStorage", "EventSource", "fetch", rendererKey];
  const originals: Record<string, unknown> = Object.fromEntries(globalKeys.map((key) => [key, Reflect.get(globalThis, key)]));
  t.after(async () => {
    for (const key of globalKeys) {
      if (originals[key] === undefined) Reflect.deleteProperty(globalThis, key);
      else Reflect.set(globalThis, key, originals[key]);
    }
    await rm(directory, { recursive: true, force: true });
  });
  class IdleEventSource { readyState: number; constructor() { this.readyState = 0; } close() { this.readyState = 2; } }
  globalThis.EventSource = IdleEventSource as unknown as typeof EventSource;
  globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/", search: "", hash: "" } }) as unknown as Window & typeof globalThis;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", title: "" }) as unknown as Document;
  globalThis.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage;

  const MODEL_A = { provider: "anthropic", modelId: "claude-a" };
  const MODEL_B = { provider: "openai-codex", modelId: "gpt-b" };
  // 서버 대역: 세션별 모델과 모델별 Fast 값. `gates`가 그 명령 응답을 붙잡는다.
  const server: {
    models: Map<string, { provider: string; modelId: string }>;
    fast: Map<string, { enabled: boolean; active: boolean }>;
    running: Map<string, boolean>;
    gates: Record<string, Promise<void> | undefined>;
    commands: string[];
    /** `GET /api/agent/<id>` 호출. 세션을 열 때는 `/state`가 Fast 값까지 싣으므로 없어야 한다. */
    agentGets: string[];
    unsupported?: boolean;
    /** `/state` 읽기가 실패하는 세션. 이때는 `GET /api/agent/<id>`로 한 번 읽는다. */
    stateFails?: Set<string>;
  } = { models: new Map(), fast: new Map(), running: new Map(), gates: {}, commands: [], agentGets: [] };
  const fastOf = (id: string) => server.fast.get(`${id}|${server.models.get(id)!.provider}`) ?? { enabled: false, active: false };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  const sessionData = (id: string): SessionData => ({
    sessionId: id, filePath: `/tmp/${id}.jsonl`, totalActiveMs: 0, tree: [], leafId: null,
    context: { messages: [], entryIds: [], thinkingLevel: "off", model: server.models.get(id) ?? null },
  });
  globalThis.fetch = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = String(input);
    const transcript = url.match(/^\/api\/sessions\/([^/?]+)\?/);
    if (transcript) return json(sessionData(decodeURIComponent(transcript[1])));
    const live = url.match(/^\/api\/(?:sessions\/([^/?]+)\/state|agent\/([^/?]+)(?:\?view=context)?)$/);
    if (!live) return json({ error: "not found" }, 404);
    const id = decodeURIComponent(live[1] ?? live[2]);
    const state = (): { fastModeEnabled: boolean; fastModeActive: boolean } => ({ fastModeEnabled: fastOf(id).enabled, fastModeActive: fastOf(id).active });
    if (init.method !== "POST") {
      if (live[2]) server.agentGets.push(id);
      await server.gates.get;
      if (live[1] && server.stateFails?.has(id)) return json({ error: "boom" }, 500);
      return json(server.running.get(id) ? { running: true, state: state() } : { running: false });
    }
    const command = JSON.parse(init.body as string) as { type: string; enabled: boolean; provider: string; modelId: string };
    server.commands.push(`${id}:${command.type}${command.type === "set_fast_mode" ? `:${command.enabled}` : ""}`);
    if (command.type === "get_state") {
      await server.gates.get_state;
      return json({ success: true, data: state() });
    }
    if (command.type === "set_model") {
      server.models.set(id, { provider: command.provider, modelId: command.modelId });
      return json({ success: true, data: null });
    }
    if (command.type === "set_fast_mode") {
      if (server.unsupported) return json({ error: "Fast mode is unavailable for the current model." }, 500);
      server.fast.set(`${id}|${server.models.get(id)!.provider}`, { enabled: command.enabled, active: command.enabled });
      return json({ success: true, data: fastOf(id) });
    }
    return json({ success: true, data: null });
  }) as unknown as typeof fetch;

  const renderer = createEffectRenderer();
  Reflect.set(globalThis, rendererKey, renderer);
  let props!: AgentSessionOptions;
  let hook!: AgentSessionHook;
  const show = (id: string) => {
    props = fixtureOptions({ session: { id, name: "Test", cwd: "/tmp" }, newSessionCwd: null, initialData: sessionData(id) });
    renderer.rerender();
  };
  const settle = async () => {
    for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const fastCommands = () => server.commands.filter((command) => command.includes("set_fast_mode"));

  // 1) 실행 중인 세션은 모델 A의 실제 값을 보인다. 모델을 B로 바꾸면 B 값을 읽기 전까지 A 값을 보이지 않는다.
  server.models.set("s1", MODEL_A);
  server.running.set("s1", true);
  server.fast.set("s1|anthropic", { enabled: true, active: true });
  props = fixtureOptions({ session: { id: "s1", name: "Test", cwd: "/tmp" }, newSessionCwd: null, initialData: sessionData("s1") });
  renderer.mount(() => { hook = harnessedAgentSession(props); });
  await settle();
  assert.deepEqual(hook.fastMode, { enabled: true, active: true });
  assert.deepEqual(server.agentGets, [], "세션을 열 때 Fast 값은 `/state`에서 받고 따로 읽지 않는다");
  const heldRead = deferred();
  server.gates.get = heldRead.promise;
  const switching = hook.handleModelChange(MODEL_B.provider, MODEL_B.modelId);
  await settle();
  assert.equal(hook.fastMode, null, "모델이 바뀐 뒤에는 옛 모델의 켜짐을 보이지 않는다");
  heldRead.resolve();
  await switching;
  await settle();
  assert.deepEqual(hook.fastMode, { enabled: false, active: false }, "새 모델의 실제 값을 읽어 보인다");
  server.gates.get = undefined;

  // 2) 실행 중이 아닌 세션은 모름이다. 누르면 실제 값을 읽는데, 그사이 모델이 바뀌면 아무것도 바꾸지 않는다.
  server.models.set("s2", MODEL_A);
  server.fast.set("s2|anthropic", { enabled: true, active: true });
  show("s2");
  await settle();
  assert.equal(hook.fastMode, null, "실행 중이 아닌 세션은 꺼짐으로 단정하지 않는다");
  assert.deepEqual(server.agentGets, ["s1"], "쉬는 세션을 열 때도 따로 읽지 않는다 — 모델 변경 뒤 한 번만 읽었다");
  const heldState = deferred();
  server.gates.get_state = heldState.promise;
  const toggling = hook.handleFastModeToggle();
  await settle();
  await hook.handleModelChange(MODEL_B.provider, MODEL_B.modelId);
  await settle();
  heldState.resolve();
  await toggling;
  await settle();
  assert.deepEqual(fastCommands(), [], "읽는 사이 모델이 바뀌면 옛 모델 값으로 뒤집지 않는다");
  assert.deepEqual(server.fast.get("s2|anthropic"), { enabled: true, active: true });

  // 3) 같은 지연 중 세션이 바뀌어도 바꾸지 않는다.
  server.models.set("s3", MODEL_A);
  show("s3");
  await settle();
  const heldAgain = deferred();
  server.gates.get_state = heldAgain.promise;
  const toggleOld = hook.handleFastModeToggle();
  await settle();
  server.models.set("s4", MODEL_A);
  show("s4");
  await settle();
  heldAgain.resolve();
  await toggleOld;
  await settle();
  assert.deepEqual(fastCommands(), [], "다른 세션으로 옮긴 뒤에는 옛 세션을 바꾸지 않는다");
  assert.equal(hook.fastMode, null);
  server.gates.get_state = undefined;

  // 4) 모름에서 누르면 저장돼 있던 켜짐을 읽고 끈다. 미지원 모델 켜기는 안내하고 켜지 않는다.
  server.fast.set("s4|anthropic", { enabled: true, active: true });
  await hook.handleFastModeToggle();
  await settle();
  assert.deepEqual(fastCommands(), ["s4:set_fast_mode:false"]);
  assert.deepEqual(hook.fastMode, { enabled: false, active: false });
  server.unsupported = true;
  await hook.handleFastModeToggle();
  await settle();
  assert.deepEqual(hook.fastMode, { enabled: false, active: false }, "거절된 켜기는 켜짐으로 보이지 않는다");
  assert.ok(hook.notices.some((notice) => notice.type === "error" && /unavailable/.test(notice.message)), "미지원 안내를 남긴다");

  // 5) 새 대화 화면에 갔다가 같은 세션을 다시 열어도 그때의 `/state`로 새로 받고 따로 읽지 않는다.
  server.unsupported = false;
  props = fixtureOptions({ session: null, newSessionCwd: "/tmp" });
  renderer.rerender();
  await settle();
  server.running.set("s4", true);
  server.fast.set("s4|anthropic", { enabled: true, active: true });
  const getsBeforeReopen = server.agentGets.length;
  show("s4");
  await settle();
  assert.deepEqual(hook.fastMode, { enabled: true, active: true }, "다시 연 세션은 그때의 `/state` 값을 보인다");
  assert.equal(server.agentGets.length, getsBeforeReopen, "다시 열 때도 따로 읽지 않는다");

  // 6) 여는 `/state` 읽기가 실패하면 Fast는 따로 한 번 읽는다.
  server.models.set("s5", MODEL_A);
  server.running.set("s5", true);
  server.fast.set("s5|anthropic", { enabled: true, active: false });
  server.stateFails = new Set(["s5"]);
  show("s5");
  await settle();
  assert.deepEqual(server.agentGets.slice(getsBeforeReopen), ["s5"], "실패하면 한 번만 따로 읽는다");
  assert.deepEqual(hook.fastMode, { enabled: true, active: false });
  renderer.unmount();
});

// 같은 세션에서 분기를 A→B로 빠르게 바꾸면 늦게 온 A 응답이 B 화면(본문·압축 이전 작업)을 덮지 않는다.
test("분기 전환 중 늦게 도착한 이전 분기 context는 현재 분기 화면을 덮지 않는다", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cuelo-hook-branch-"));
  const rendererKey = "__ompUseAgentSessionEffectRenderer";
  const fakeReactPath = join(directory, "react.mjs");
  await writeFile(fakeReactPath, [
    `const react = () => globalThis.${rendererKey}.react;`,
    ...["useState", "useReducer", "useRef", "useCallback", "useMemo", "useEffect"]
      .map((name) => `export const ${name} = (...args) => react().${name}(...args);`),
    "export const useLayoutEffect = (...args) => react().useEffect(...args);",
  ].join("\n"));
  const sourceRoot = new URL("../", import.meta.url);
  const subjectPath = join(directory, "useAgentSession.ts");
  await writeHarnessSubject(subjectPath, (text) => text
    .replace('from "react";', `from ${JSON.stringify(pathToFileURL(fakeReactPath).href)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => `from ${JSON.stringify(new URL(path, sourceRoot).href)};`));
  const { useAgentSession: harnessedAgentSession } = await import(subjectPath) as UseAgentSessionModule;

  const globalKeys = ["window", "document", "sessionStorage", "EventSource", "fetch", rendererKey];
  const originals: Record<string, unknown> = Object.fromEntries(globalKeys.map((key) => [key, Reflect.get(globalThis, key)]));
  t.after(async () => {
    for (const key of globalKeys) {
      if (originals[key] === undefined) Reflect.deleteProperty(globalThis, key);
      else Reflect.set(globalThis, key, originals[key]);
    }
    await rm(directory, { recursive: true, force: true });
  });
  class IdleEventSource { readyState: number; constructor() { this.readyState = 0; } close() { this.readyState = 2; } }
  globalThis.EventSource = IdleEventSource as unknown as typeof EventSource;
  globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/", search: "", hash: "" } }) as unknown as Window & typeof globalThis;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", title: "" }) as unknown as Document;
  globalThis.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage;

  const branch = (leaf: string): Pick<SessionContext, "messages" | "entryIds" | "compactedWork"> => ({
    messages: [{ role: "user", content: `branch ${leaf}`, timestamp: 1 }],
    entryIds: [`${leaf}-1`],
    compactedWork: { messages: [{ role: "user", content: "", timestamp: 0 }], todoPhases: [{ name: leaf, tasks: [] }] },
  });
  const gates = new Map<string, Promise<void>>();
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: URL | RequestInfo) => {
    const url = String(input);
    const context = url.match(/\/context\?.*leafId=([^&]+)/);
    if (context) {
      const leaf = decodeURIComponent(context[1]);
      await gates.get(leaf);
      return json({ context: branch(leaf) });
    }
    if (/^\/api\/(?:sessions\/[^/?]+\/state|agent\/[^/?]+(?:\?view=context)?)$/.test(url)) return json({ running: false });
    return json({ success: true, data: null });
  }) as unknown as typeof fetch;

  const renderer = createEffectRenderer();
  Reflect.set(globalThis, rendererKey, renderer);
  const initialData: SessionData = { sessionId: "s1", filePath: "/tmp/s1.jsonl", totalActiveMs: 0, tree: [], leafId: null, context: { messages: [], entryIds: [], thinkingLevel: "off", model: null } };
  let changeLeaf!: (leafId: string | null) => void | Promise<void>;
  const props = fixtureOptions({ session: { id: "s1", name: "Test", cwd: "/tmp" }, newSessionCwd: null, initialData, onBranchDataChange: (_tree, _leaf, change) => { changeLeaf = change; } });
  let hook!: AgentSessionHook;
  renderer.mount(() => { hook = harnessedAgentSession(props); });
  const settle = async () => {
    for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();

  const lateA = deferred();
  gates.set("A", lateA.promise);
  const toA = changeLeaf("A");
  await settle();
  await changeLeaf("B");
  await settle();
  lateA.resolve();
  await toA;
  await settle();
  assert.deepEqual(hook.messages, branch("B").messages, "본문은 마지막으로 고른 분기 것이다");
  assert.deepEqual(hook.compactedWork, branch("B").compactedWork, "압축 이전 작업도 같은 분기 것이다");
  renderer.unmount();
});

test("대화 복귀 중 전체본 읽기가 실패해도 보이던 대화를 지우지 않고, 서버가 다시 답하면 읽으며, 떠나면 받던 것을 끊는다", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cuelo-hook-return-"));
  const rendererKey = "__ompUseAgentSessionEffectRenderer";
  const fakeReactPath = join(directory, "react.mjs");
  await writeFile(fakeReactPath, [
    `const react = () => globalThis.${rendererKey}.react;`,
    ...["useState", "useReducer", "useRef", "useCallback", "useMemo", "useEffect"]
      .map((name) => `export const ${name} = (...args) => react().${name}(...args);`),
    "export const useLayoutEffect = (...args) => react().useEffect(...args);",
  ].join("\n"));
  const sourceRoot = new URL("../", import.meta.url);
  const subjectPath = join(directory, "useAgentSession.ts");
  await writeHarnessSubject(subjectPath, (text) => text
    .replace('from "react";', `from ${JSON.stringify(pathToFileURL(fakeReactPath).href)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => `from ${JSON.stringify(new URL(path, sourceRoot).href)};`));
  const { useAgentSession: harnessedAgentSession } = await import(subjectPath) as UseAgentSessionModule;

  const globalKeys = ["window", "document", "sessionStorage", "EventSource", "fetch", rendererKey];
  const originals: Record<string, unknown> = Object.fromEntries(globalKeys.map((key) => [key, Reflect.get(globalThis, key)]));
  t.after(async () => {
    for (const key of globalKeys) {
      if (originals[key] === undefined) Reflect.deleteProperty(globalThis, key);
      else Reflect.set(globalThis, key, originals[key]);
    }
    await rm(directory, { recursive: true, force: true });
  });
  const sources: IdleEventSource[] = [];
  class IdleEventSource {
    readyState = 0;
    onmessage: ((message: { data: string }) => void) | null = null;
    constructor() { sources.push(this); }
    close() { this.readyState = 2; }
  }
  globalThis.EventSource = IdleEventSource as unknown as typeof EventSource;
  globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/", search: "", hash: "" } }) as unknown as Window & typeof globalThis;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", title: "" }) as unknown as Document;
  globalThis.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage;

  const transcript = (text: string, brief?: boolean): SessionData => ({
    sessionId: "s1", filePath: "/tmp/s1.jsonl", totalActiveMs: 0, tree: [], leafId: "e1",
    context: { messages: [{ role: "user", content: text, timestamp: 1 }], entryIds: ["e1"], thinkingLevel: "off", model: null, ...(brief ? { brief } : {}) },
  });
  let online = false;
  let hold = false;
  let running = false;
  let asked = 0;
  const signals: (AbortSignal | null | undefined)[] = [];
  globalThis.fetch = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith("/api/sessions/s1?")) {
      signals.push(init.signal);
      if (hold) return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
      return online ? Response.json(transcript("full")) : new Response(null, { status: 503 });
    }
    if (url === "/api/agent/s1" && !init.method) asked += 1;
    if (/\/state$|^\/api\/agent\//.test(url)) return Response.json({ running });
    return Response.json({ success: true, data: null });
  }) as unknown as typeof fetch;

  const renderer = createEffectRenderer();
  Reflect.set(globalThis, rendererKey, renderer);
  const settle = async () => {
    for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  let hook!: AgentSessionHook;
  const open = async (initialData: AgentSessionOptions["initialData"]) => {
    sources.length = 0;
    const props = fixtureOptions({ session: { id: "s1", name: "Test", cwd: "/tmp" }, newSessionCwd: null, initialData });
    renderer.mount(() => { hook = harnessedAgentSession(props); });
    await settle();
  };
  const connect = async () => {
    sources[0].onmessage?.({ data: JSON.stringify({ type: "connected", sessionId: "s1" }) });
    await settle();
  };
  const seed = { ...transcript("shown", true), preload: { state: Promise.resolve({ running: false }), stale: true } };

  await open(null);
  assert.match(hook.error ?? "", /503/, "보여 줄 것이 없을 때만 오류 화면이다");
  online = true;
  await connect();
  assert.equal(hook.error, null, "새로고침 없이 오류 화면에서 돌아온다");
  assert.deepEqual(hook.messages, transcript("full").context.messages);
  renderer.unmount();

  online = false;
  await open(seed);
  assert.equal(hook.error, null, "보이던 대화와 입력창을 오류 화면으로 바꾸지 않는다");
  assert.deepEqual(hook.messages, transcript("shown").context.messages);
  await connect();
  assert.deepEqual(hook.messages, transcript("shown").context.messages, "다시 실패해도 그대로 둔다");
  online = true;
  const reads = signals.length + 1;
  await connect();
  assert.deepEqual(hook.messages, transcript("full").context.messages, "서버가 답하면 전체본으로 바꾼다");
  await connect();
  assert.equal(signals.length, reads, "복구는 한 번만 받고, 다 읽은 뒤의 재연결은 다시 받지 않는다");
  renderer.unmount();

  hold = true;
  await open(seed);
  const leaving = signals.at(-1);
  assert.equal(leaving?.aborted, false);
  renderer.unmount();
  assert.equal(leaving?.aborted, true, "떠난 대화의 전체본은 더 받지 않는다");
  await settle();

  // 접수된 실행이 아직 응답을 내지 않은 대화를 열었다가 바로 떠난다. 완료는 세션 목록이 알린다.
  hold = false;
  running = true;
  const ended: unknown[] = [];
  const props = fixtureOptions({
    session: { id: "s1", name: "Test", cwd: "/tmp" }, newSessionCwd: null, onAgentEnd: (result: unknown) => ended.push(result),
    initialData: { ...transcript("shown"), preload: { state: Promise.resolve({ running: true, state: { isPromptRunning: true } }), stale: false } } as AgentSessionOptions["initialData"],
  });
  renderer.mount(() => { hook = harnessedAgentSession(props); });
  await settle();
  assert.equal(hook.agentRunning, true);
  renderer.unmount();
  asked = 0;
  running = false;
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(asked, 0, "떠난 대화의 실행은 더 묻지 않는다");
  assert.deepEqual(ended, [], "완료를 두 번 알리지 않는다");
});

// 실제 사고: 세션 파일에는 Auto가 처음 해석되기 전까지 thinking_level_change가 없어 context가 기본 "off"를 준다.
// 실행 중 live state가 high/xhigh + Auto였는데 transcript 재읽기가 그 "off"로 입력창을 덮었고, 코어의
// thinking_level_changed 이벤트는 처리되지 않아 Auto 해석 변화도 따라오지 않았다.
test("실행 중 세션의 실제 추론 강도는 transcript 재읽기나 기본 off에 덮이지 않고 SSE 변화를 따른다", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cuelo-hook-thinking-live-"));
  const rendererKey = "__ompUseAgentSessionEffectRenderer";
  const fakeReactPath = join(directory, "react.mjs");
  await writeFile(fakeReactPath, [
    `const react = () => globalThis.${rendererKey}.react;`,
    ...["useState", "useReducer", "useRef", "useCallback", "useMemo", "useEffect"]
      .map((name) => `export const ${name} = (...args) => react().${name}(...args);`),
    "export const useLayoutEffect = (...args) => react().useEffect(...args);",
  ].join("\n"));
  const sourceRoot = new URL("../", import.meta.url);
  const subjectPath = join(directory, "useAgentSession.ts");
  await writeHarnessSubject(subjectPath, (text) => text
    .replace('from "react";', `from ${JSON.stringify(pathToFileURL(fakeReactPath).href)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => `from ${JSON.stringify(new URL(path, sourceRoot).href)};`));
  const { useAgentSession: harnessedAgentSession } = await import(subjectPath) as UseAgentSessionModule;

  const globalKeys = ["window", "document", "sessionStorage", "EventSource", "fetch", rendererKey];
  const originals: Record<string, unknown> = Object.fromEntries(globalKeys.map((key) => [key, Reflect.get(globalThis, key)]));
  t.after(async () => {
    for (const key of globalKeys) {
      if (originals[key] === undefined) Reflect.deleteProperty(globalThis, key);
      else Reflect.set(globalThis, key, originals[key]);
    }
    await rm(directory, { recursive: true, force: true });
  });
  class RecordingEventSource {
    url: string;
    readyState: number;
    onmessage?: (message: { data: string }) => void;
    constructor(url: string) { this.url = url; this.readyState = 0; sources.push(this); }
    close() { this.readyState = 2; }
  }
  const sources: RecordingEventSource[] = [];
  globalThis.EventSource = RecordingEventSource as unknown as typeof EventSource;
  globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/", search: "", hash: "" } }) as unknown as Window & typeof globalThis;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", title: "" }) as unknown as Document;
  globalThis.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage;

  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  // 파일 context는 기본 off. live state만 실제 값을 안다.
  const server: { live: { thinkingLevel: string; configuredThinkingLevel: string }; running: boolean; gate?: Promise<void> } = { live: { thinkingLevel: "high", configuredThinkingLevel: "auto" }, running: true };
  const sessionData = (id: string): SessionData => ({
    sessionId: id, filePath: `/tmp/${id}.jsonl`, totalActiveMs: 0, tree: [], leafId: null,
    context: { messages: [], entryIds: [], thinkingLevel: "off", model: null },
  });
  globalThis.fetch = (async (input: URL | RequestInfo) => {
    const url = String(input);
    const transcript = url.match(/^\/api\/sessions\/([^/?]+)\?/);
    if (transcript) return json(sessionData(decodeURIComponent(transcript[1])));
    if (/^\/api\/(?:sessions\/[^/?]+\/state|agent\/[^/?]+(?:\?view=context)?)$/.test(url)) {
      // 요청 시점의 스냅샷을 잡고, gate가 있으면 응답만 늦춘다.
      const body = server.running
        ? { running: true, state: { isStreaming: true, isPromptRunning: true, isBashRunning: false, isCompacting: false, isHandoffRunning: false, extensionStatuses: [], ...server.live } }
        : { running: false };
      await server.gate;
      return json(body);
    }
    return json({ error: "not found" }, 404);
  }) as unknown as typeof fetch;

  const renderer = createEffectRenderer();
  Reflect.set(globalThis, rendererKey, renderer);
  let hook!: AgentSessionHook;
  const props = fixtureOptions({ session: { id: "think-1", name: "Test", cwd: "/tmp" }, newSessionCwd: null, initialData: sessionData("think-1") });
  renderer.mount(() => { hook = harnessedAgentSession(props); });
  await settle();
  assert.equal(hook.thinkingLevel, "auto", "선택은 Auto");
  assert.equal(hook.effectiveThinkingLevel, "high", "실제 강도는 high");

  // 1) 실행 중 transcript 재읽기(message_end/agent_end/재연결)가 기본 off로 덮지 않는다.
  await hook.refreshLiveTranscript("think-1");
  await settle();
  assert.equal(hook.thinkingLevel, "auto");
  assert.equal(hook.effectiveThinkingLevel, "high", "파일에 기록이 없다는 이유로 off가 되지 않는다");

  // 2) 코어 thinking_level_changed: Auto 해석 변화는 새로고침 없이 실제 강도를 갱신하고 선택(Auto)은 유지한다.
  const events = sources.findLast((source) => !source.url.includes("entries=1"));
  assert.ok(events?.onmessage, "실행 중 세션은 이벤트 스트림에 연결된다");
  server.live = { thinkingLevel: "xhigh", configuredThinkingLevel: "auto" };
  events.onmessage({ data: JSON.stringify({ type: "thinking_level_changed", thinkingLevel: "xhigh", configured: "auto", resolved: "xhigh" }) });
  await settle();
  assert.equal(hook.thinkingLevel, "auto");
  assert.equal(hook.effectiveThinkingLevel, "xhigh");

  // 이벤트를 놓쳤어도(재연결 틈) 재읽기는 live의 최신 실제 강도를 따른다.
  server.live = { thinkingLevel: "medium", configuredThinkingLevel: "auto" };
  await hook.refreshLiveTranscript("think-1");
  await settle();
  assert.equal(hook.thinkingLevel, "auto");
  assert.equal(hook.effectiveThinkingLevel, "medium");
  server.live = { thinkingLevel: "xhigh", configuredThinkingLevel: "auto" };

  // 읽기를 시작한 뒤(high 스냅샷) 더 새로운 이벤트(xhigh)가 먼저 오고 옛 응답이 늦게 도착해도 되돌리지 않는다.
  server.live = { thinkingLevel: "high", configuredThinkingLevel: "auto" };
  const gate = deferred();
  server.gate = gate.promise;
  const lateRead = hook.refreshLiveTranscript("think-1");
  await settle();
  events.onmessage({ data: JSON.stringify({ type: "thinking_level_changed", thinkingLevel: "xhigh", configured: "auto", resolved: "xhigh" }) });
  await settle();
  server.gate = undefined;
  gate.resolve();
  await lateRead;
  await settle();
  assert.equal(hook.effectiveThinkingLevel, "xhigh", "늦게 도착한 옛 high 응답이 최신 이벤트를 되돌리지 않는다");

  // 3) 사용자가 구체 값을 고르면 그 값이 선택이자 실제 값이다 (configured 없는 이벤트).
  server.live = { thinkingLevel: "low", configuredThinkingLevel: "low" };
  events.onmessage({ data: JSON.stringify({ type: "thinking_level_changed", thinkingLevel: "low" }) });
  await settle();
  assert.equal(hook.thinkingLevel, "low");
  assert.equal(hook.effectiveThinkingLevel, "low");
  await hook.refreshLiveTranscript("think-1");
  await settle();
  assert.equal(hook.thinkingLevel, "low", "수동 선택도 재읽기에 덮이지 않는다");

  const pending = deferred(); server.gate = pending.promise;
  events.onmessage({ data: JSON.stringify({ type: "agent_end" }) });
  await settle();
  events.onmessage({ data: JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "fixture-status", statusText: "다음 단계 진행" }) });
  await settle();
  assert.equal(hook.extensionStatuses[0]?.text, "다음 단계 진행");
  server.gate = undefined; pending.resolve();
  await settle();
  assert.equal(hook.extensionStatuses[0]?.text, "다음 단계 진행", "늦은 조회 응답이 확장 상태를 지우지 않는다");
  // 4) 실행이 끝난 세션(live 없음)은 기존대로 파일 context가 정본이다.
  server.running = false;
  await hook.refreshLiveTranscript("think-1");
  await settle();
  assert.equal(hook.thinkingLevel, "off");
  renderer.unmount();
});

const FABLE = { provider: "anthropic", modelId: "claude-fable-5-2" };
const OPUS = { provider: "anthropic", modelId: "claude-opus-5-5" };
const modelOf = (call: NewSessionCall | undefined) => ({ provider: call!.provider, modelId: call!.modelId });

test("새 세션에서 고른 모델은 생성 본문에 실려 가고, 세션이 그대로 그 모델로 시작하면 set_model은 나가지 않는다", async (t) => {
  const f = createNewSessionFixture(t);
  f.createdModel = FABLE;
  await f.hook.handleModelChange(FABLE.provider, FABLE.modelId);
  await f.hook.handleSend("hello");
  assert.deepEqual(modelOf(f.calls.find((call) => call.url === "/api/agent/new")), FABLE);
  assert.deepEqual(f.kinds(), ["ensure_session", "prompt:hello"]);
});

test("아무것도 고르지 않은 새 세션은 모델을 보내지 않고 설정 기본값으로 시작한다", async (t) => {
  const f = createNewSessionFixture(t);
  f.createdModel = OPUS;
  await f.hook.handleSend("hello");
  const created = f.calls.find((call) => call.url === "/api/agent/new");
  assert.ok(created);
  assert.equal("provider" in created || "modelId" in created, false);
  assert.deepEqual(f.kinds(), ["ensure_session", "prompt:hello"], "고른 모델이 없으면 set_model도 없다");
});

test("서버가 고른 모델과 다른 모델로 세션을 만들어도 첫 prompt 전에 고른 모델을 건다", async (t) => {
  const f = createNewSessionFixture(t);
  f.createdModel = OPUS;
  await f.hook.handleModelChange(FABLE.provider, FABLE.modelId);
  await f.hook.handleSend("hello");
  assert.deepEqual(f.kinds(), ["ensure_session", "set_model", "prompt:hello"]);
  assert.deepEqual(modelOf(f.calls.find((call) => call.type === "set_model")), FABLE);
});

test("세션이 먼저 만들어진 뒤 모델을 골라도 set_model은 한 번만 나가고 첫 prompt보다 앞선다", async (t) => {
  const f = createNewSessionFixture(t);
  f.createdModel = OPUS;
  await f.hook.loadSlashCommands();
  await f.hook.handleModelChange(FABLE.provider, FABLE.modelId);
  await f.hook.handleSend("hello");
  assert.deepEqual(f.kinds().filter((kind) => kind === "set_model"), ["set_model"]);
  assert.ok(f.kinds().indexOf("set_model") < f.kinds().indexOf("prompt:hello"), f.kinds().join(","));
});

test("세션을 만드는 중에 고른 모델도 첫 prompt 전에 한 번만 적용된다", async (t) => {
  const f = createNewSessionFixture(t);
  f.createdModel = OPUS;
  const gate = deferred();
  f.createHook = () => gate.promise;
  const sending = f.hook.handleSend("hello");
  await until(() => f.created === 1);
  const picking = f.hook.handleModelChange(FABLE.provider, FABLE.modelId);
  gate.resolve();
  await Promise.all([sending, picking]);
  assert.deepEqual(f.kinds().filter((kind) => kind === "set_model"), ["set_model"]);
  assert.ok(f.kinds().indexOf("set_model") < f.kinds().indexOf("prompt:hello"), f.kinds().join(","));
});

test("고른 모델을 세션에 걸지 못하면 prompt를 보내지 않고, 다음 전송이 다시 건다", async (t) => {
  const f = createNewSessionFixture(t);
  f.createdModel = OPUS;
  let failures = 1;
  f.modelHook = async () => { if (failures-- > 0) connectionFailure(); };
  await f.hook.handleModelChange(FABLE.provider, FABLE.modelId);
  await f.hook.handleSend("first");
  assert.equal(f.kinds().includes("prompt:first"), false, "다른 모델에서 첫 prompt가 나가면 안 된다");
  assert.equal(f.restores, 1);
  await f.hook.handleSend("second");
  assert.deepEqual(f.kinds().filter((kind) => kind === "prompt:second"), ["prompt:second"]);
  assert.deepEqual(f.kinds().filter((kind) => kind === "set_model").length, 2, "실패한 모델 변경은 다음 전송이 다시 건다");
  assert.ok(f.kinds().lastIndexOf("set_model") < f.kinds().indexOf("prompt:second"));
});
