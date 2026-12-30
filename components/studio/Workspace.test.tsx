import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { RefObject } from "react";
import type { StudioAction, StudioFrame } from "@/native/studio/bridge";
import { studioEncoder } from "@/native/studio/bridge";
import { getDraft, clearDraft, keepReturnedDraft, setDraft, persistDraftsForReload } from "@/lib/draft-store";
import { MAX_ATTACHED_IMAGES } from "@/lib/image-attachments";
import { composeDocumentPrompt } from "@/lib/document-attachments";
import { INTERRUPT_RESUME_MESSAGE, UPDATE_FAILURE_HEADLINE, UPDATE_FAILURE_LAST_LINE } from "@/lib/harness-notices";
import { installDom, settle, typeInto } from "@/lib/test-dom";
import type { WebThemeConfig } from "@/lib/settings-api";
import type { ChatInputHandle } from "../ChatInput";
import type { SessionChannel } from "./session";

const dom = installDom();
after(() => dom.restore());
const { createRoot } = await import("react-dom/client");
const { useLayoutEffect, useRef, useState } = await import("react");
const { useSessionNavigation } = await import("../app-shell/session-navigation");
const { setLastOpenSession } = await import("@/lib/workspace-memory");
const { I18nProvider } = await import("@/hooks/useI18n");
const { ChatWindow } = await import("../ChatWindow");
const { usePaneChannels, SessionOwner } = await import("./session");
const { allowedLink, useStudioController } = await import("./Workspace");
const { AttachmentShelf } = await import("./AttachmentShelf");
const { PromptManager } = await import("./PromptManager");
const { ResponsePanels } = await import("./ResponsePanels");
const { conversation, sessionRows } = await import("./projection");
const { turnActivity } = await import("./inspector");
const { SUPER_MODE_HEADER } = await import("@/lib/harness-contracts/super-mode");
const { MAIN_PRESETS } = await import("@/lib/hanse-resource-client");
const { isStudioAction, StudioCanvas } = await import("./Canvas");

// The same browser boundary as the agent-session tests. No request can
// reach a live CUELO host or use production credentials.
const session = { id: "studio-test", cwd: "/fixture", name: "Draft", created: "", modified: "2026-12-27", firstMessage: "hello", path: "", messageCount: 1 };
const sessionList = { key: "test", complete: true, pending: false, error: null,
  sessions: [session, { ...session, id: "other" }, { ...session, id: "hidden", cwd: "/hidden" }],
  refresh: async () => { actions.push("refresh"); } };
const commands: Record<string, unknown>[] = [];
let activityRows: object[] = [];
const changes: URL[] = [];
let patch: Promise<Response> | undefined;
const actions: string[] = [];
const streams = new Set<Stream>();
class Stream {
  static OPEN = 1;
  static CLOSED = 2;
  readyState = Stream.OPEN;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) {
    streams.add(this);
    queueMicrotask(() => this.emit({ type: "connected", sessionId: session.id }));
  }
  emit(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
  close() { this.readyState = Stream.CLOSED; streams.delete(this); }
}

let gate: Promise<void> | undefined;
let rejectNext = false;
let recalled = "restore";
let uncertain = false;
let scratch: Promise<void> | undefined;
let requests = 0;
const localModel = { provider: "local", modelId: "example" };
const otherModel = { provider: "local", modelId: "second" };
let selectedModel = localModel;
let reasoning = "auto";
let cap: string | null = null;
const savedBodies: string[] = [];
const deleted: string[] = [];
let saveGate: Promise<void> | undefined;
let invalidPromptList = false;
let commandListFailed = false;
let searchGate: Promise<void> | undefined;
const searched: string[] = [];
const savedFetch = globalThis.fetch;
const savedSource = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
Object.defineProperty(globalThis, "EventSource", { configurable: true, value: Stream });
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  const path = new URL(String(input), "http://fixture.invalid").pathname;
  if (path === "/api/sessions") return Response.json({ sessions: sessionList.sessions, runningSessionIds: [] });
  if (path === "/api/home") return Response.json({ home: "/fixture" });
  if (path === "/api/git/diff") {
    changes.push(new URL(String(input), "http://fixture.invalid"));
    return patch ?? new Response(null, { status: 403 });
  }
  if (path === "/api/skills") return Response.json({ dormant: ["a"] });
  if (path === "/api/file-index") {
    const url = new URL(String(input), "http://fixture.invalid");
    assert.equal(url.searchParams.get("cwd"), session.cwd);
    const query = url.searchParams.get("q");
    if (!query) return Response.json({ files: ["sample.txt", "my folder/one.txt"], truncated: true });
    searched.push(query);
    await searchGate;
    if (query === "broken") return Response.json({ matches: [{ path: "bad" }] });
    return Response.json({ matches: [{ path: `project/${query}.md`, isDir: false }] });
  }
  if (path === "/api/saved-prompts") {
    if (init?.method === "POST") {
      savedBodies.push(JSON.parse(String(init.body)).body);
      await saveGate;
      return Response.json({ success: true });
    }
    if (invalidPromptList) return Response.json({ prompts: [null] });
    return Response.json({ prompts: deleted.length ? [] : [{ id: "s1", title: "Welcome",
      body: "Project {{project_name}} · {{session_name}} · {{cwd}}\n", createdAt: "2026-01-01", updatedAt: "2026-01-01" }] });
  }
  if (path === "/api/saved-prompts/s1" && init?.method === "DELETE") {
    deleted.push(path);
    return Response.json({ success: true });
  }
  if (path === "/api/worktrees") return Response.json({ projectRoot: "/fixture", isGit: false, worktrees: [] });
  if (path === "/api/settings") return Response.json({});
  if (path === "/api/theme") return Response.json({
    names: { dark: "dark", light: "light" },
    palettes: {
      dark: { name: "dark", colorScheme: "dark", variables: {} },
      light: { name: "light", colorScheme: "light", variables: {} },
    },
  } satisfies WebThemeConfig);
  if (path === "/api/projects") return Response.json({ version: 1, projects: [{ key: "/hidden", hidden: true }, { key: "/fixture", alias: "CUELO test" }] });
  if (path === "/api/models") return Response.json({ models: {}, modelList: [
    { provider: "local", id: "example", name: "Example" }, { provider: "local", id: "second", name: "Alternate model" },
    { provider: "openai-codex", id: MAIN_PRESETS[0].model, name: "Test model" },
  ], thinkingLevels: { "local:example": ["low", "high"] }, roles: [
    { role: "private", name: "Hidden", hidden: true, resolved: localModel },
    { role: "quick", name: "Quick", resolved: otherModel },
  ] });
  if (path === "/api/default-cwd") {
    requests++;
    await scratch;
    return Response.json({ cwd: session.cwd });
  }
  if (path === "/api/agent/new") {
    commands.push(JSON.parse(String(init?.body)));
    return Response.json({ sessionId: "created", cwd: session.cwd, model: { provider: "local", modelId: "second" } });
  }
  if (path === "/api/agent/running") return Response.json({ runningSessionIds: [] });
  if (path === "/api/display-settings") return Response.json({ hideThinkingBlock: true });
  if (path === `/api/sessions/${session.id}/state`) return Response.json({ running: false });
  if (path === `/api/sessions/${session.id}/context`) {
    const branch = new URL(String(input), "http://fixture.invalid").searchParams.get("leafId");
    return Response.json({ context: { messages: [{ role: "user", content: `Branch ${branch}` }], entryIds: [branch] } });
  }
  if (path === `/api/sessions/${session.id}`) return Response.json({
    sessionId: session.id, filePath: "", totalActiveMs: 0,
    tree: ["entry", "alternate"].map(id => ({ entry: { type: "message", id, message: { role: "user", content: `Go to ${id}` } }, children: [] })),
    leafId: "entry", contextUsage: { tokens: 5000, contextWindow: 20000, percent: 25 },
    context: { messages: [{ role: "user", content: "prior" }, ...activityRows], entryIds: ["entry", ...activityRows.map((_, i) => `activity-${i}`)],
      thinkingLevel: reasoning, thinkingCeiling: cap, model: selectedModel },
  });
  if ((path === `/api/agent/${session.id}` || path === "/api/agent/created") && init?.method === "POST") {
    const body = JSON.parse(String(init.body));
    commands.push(body);
    if (body.type === "set_model") selectedModel = { provider: body.provider, modelId: body.modelId };
    if (body.type === "set_thinking_ceiling") cap = body.ceiling;
    if (body.type === "set_thinking_level") reasoning = body.level;
    if (body.type === "get_state") return Response.json({ success: true, data: { fastModeEnabled: false, fastModeActive: false } });
    if (body.type === "get_commands" && commandListFailed) return new Response(null, { status: 503 });
    if (body.type === "get_commands") return Response.json({ success: true, data: { commands: [
      { name: "skill:a", source: "skill" }, { name: "skill:b", source: "skill" },
    ] } });
    if (body.type === "remove_queued_message") return Response.json({ success: true, data: { removed: true } });
    if (body.type === "clear_queue") return Response.json({ success: true, data: { followUp: [{ text: recalled }] } });
    if (body.type === "set_fast_mode") return Response.json({ success: true, data: { enabled: body.enabled, active: body.enabled } });
    if (gate) await gate;
    if (uncertain && body.type === "prompt") throw new TypeError("Synthetic lost response");
    if (rejectNext) {
      rejectNext = false;
      return Response.json({ code: "prompt_rejected", accepted: false, error: "No model selected. Use /login. token=synthetic" }, { status: 409 });
    }
    return Response.json({ success: true, data: {} });
  }
  return new Response(null, { status: 404 });
}) as typeof fetch;
after(() => {
  globalThis.fetch = savedFetch;
  if (savedSource) Object.defineProperty(globalThis, "EventSource", savedSource);
  else Reflect.deleteProperty(globalThis, "EventSource");
  clearDraft(session.id);
});

let controller: ReturnType<typeof useStudioController>;
function Probe({ source, input, options }: { source: SessionChannel; input: RefObject<ChatInputHandle | null>;
  options?: Partial<Parameters<typeof useStudioController>[0]> }) {
  const current = useStudioController({ source, sessionList, session, pending: null, draftCwd: null, activeCwd: session.cwd,
    initialSessionId: null, initialCwdStatus: "idle", skipInitialProjectSelection: true, refreshKey: 0,
    onInitialRestoreDone: () => actions.push("restored"), onCwdChange: cwd => actions.push(`cwd:${cwd}`),
    onOpen: row => actions.push(`open:${row.id}`), onBack: () => actions.push("back"), onNew: (_, cwd) => actions.push(`new:${cwd}`),
    onRecover: () => actions.push("recover"), onBranch: id => { actions.push(`branch:${id}`); },
    onTool: id => actions.push(`tool:${id}`), onBackgroundTaskDone: () => actions.push("ready"),
    unlockAudio: () => actions.push("audio"), chatInputRef: input, dark: false,
    ...options,
  });
  useLayoutEffect(() => { controller = current; });
  return <>
    <output>{current.frame.messages.map(item => item.text).join(" ")}</output>
    {current.media && <AttachmentShelf key={current.media.input.mediaGeneration} {...current.media} sessionId={session.id} />}
    {current.manager && <PromptManager {...current.manager} />}
    {current.panels && <ResponsePanels key={source.key} {...current.panels} />}
  </>;
}
function Harness({ advanced }: { advanced: boolean }) {
  const { primary } = usePaneChannels(1, null);
  const input = useRef<ChatInputHandle>(null);
  const branchRef = useRef<((id: string | null) => void) | null>(null);
  return <I18nProvider>
    <SessionOwner source={primary} session={session} newSessionCwd={null} chatInputRef={input}
      onBranchDataChange={(_tree, _leaf, change) => { branchRef.current = change; }} />
    {advanced ? <ChatWindow source={primary} session={session} newSessionCwd={null} chatInputRef={input} />
      : <Probe source={primary} input={input} options={{ onBranch: id => branchRef.current?.(id) }} />}
  </I18nProvider>;
}
const key = `session:${session.id}`;
const emit = (action: StudioAction) => controller.onAction(action);
const tick = () => settle(() => new Promise(done => setTimeout(done, 0)));

test("a session switch sends the list and tools again only when their contents changed, and always its messages", () => {
  const message = { id: "m", role: "user" as const, text: "same" };
  const row = (key: string, unread = false) => ({ key, title: key, unread });
  const base = { title: "CUELO", active: "a", sessions: [row("a"), row("b")], tools: [{ id: "file", label: "File" }], messages: [message] };
  const encode = studioEncoder();
  const send = (frame: StudioFrame) => JSON.parse(encode(frame));
  assert.equal(send(base).keepSessions, undefined);

  // The controller rebuilds both arrays when the active session changes.
  const switched = send({ ...base, active: "b", sessions: base.sessions.map(item => ({ ...item })), tools: base.tools.map(item => ({ ...item })) });
  assert.deepEqual([switched.keepSessions, switched.sessions, switched.keepTools, switched.tools], [true, [], true, []]);
  assert.equal(switched.keepMessages, undefined);
  assert.deepEqual(switched.messages, [message]);

  const read = send({ ...base, active: "a", sessions: [row("a"), row("b", true)], tools: [] });
  assert.equal(read.keepSessions, undefined);
  assert.equal(read.sessions[1].unread, true);
  assert.deepEqual([read.keepTools, read.tools], [undefined, []]);

  // A dropped optional field and a changed order are both changes.
  assert.equal(send({ ...base, sessions: [{ key: "a", title: "a" }, row("b", true)] }).keepSessions, undefined);
  assert.equal(send({ ...base, sessions: [row("b", true), { key: "a", title: "a" }] }).keepSessions, undefined);
  assert.equal(send({ ...base, sessions: [] }).keepSessions, undefined);
});

test("Studio uses the SDK owner for send, late drafts, streaming, queue, questions, reconnect, stop and an advanced view round trip", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    assert.equal(controller.frame.active, key);
    assert.deepEqual(controller.frame.sessions.map(row => row.key), [key, "session:other"]);
    assert.equal(controller.frame.sessions[0].project, "CUELO test");
    assert.equal(controller.frame.tools.find(tool => tool.id === "resource")?.shortcut, "Ctrl+U");
    assert.equal(controller.frame.steerOnEnter, true);
    assert.equal(controller.frame.canSendFiles, false);
    assert.equal(controller.frame.messages[0].text, "prior");
    assert.equal(controller.frame.canSend, true);
    emit({ type: "open", key: "session:hidden" });
    emit({ type: "open", key: "session:other" });
    emit({ type: "tool", key, id: "unknown" });
    emit({ type: "tool", key, id: "settings" });
    assert.equal(actions.includes("tool:settings"), false, "a picker parent cannot open a protected settings surface");
    emit({ type: "tool", key, id: "full:settings" });
    emit({ type: "draft", key: "session:other", text: "wrong conversation" });
    assert.equal(getDraft(session.id), null);
    assert.equal(actions.includes("open:hidden"), false);
    assert.equal(actions.includes("open:other"), true);
    assert.equal(actions.includes("tool:unknown"), false);
    assert.equal(actions.includes("tool:settings"), true);
    const prompt = { type: "send", key, ticket: "send-1", text: "안녕", queue: false } as const;
    let release!: () => void;
    gate = new Promise(done => { release = done; });
    await settle(async () => {
      emit({ type: "draft", key, text: prompt.text });
      const first = emit(prompt);
      const duplicate = emit(prompt);
      emit({ type: "draft", key, text: "next draft" });
      release();
      assert.deepEqual(await first, { ticket: prompt.ticket, ok: true });
      assert.deepEqual(await duplicate, { ticket: prompt.ticket, ok: true });
    });
    gate = undefined;
    assert.deepEqual(commands.filter(c => c.type === "prompt"), [{ type: "prompt", message: "안녕" }]);
    assert.equal(getDraft(session.id)?.value, "next draft");
    assert.equal(controller.frame.canQueue, true);
    assert.equal(controller.frame.canSteer, true);
    const stream = [...streams].find(s => s.url.includes("view=chat"));
    assert.ok(stream);
    await settle(() => {
      stream.emit({ type: "agent_start" });
      stream.emit({ type: "message_update", message: { role: "assistant", credentialId: 12345,
        content: [{ type: "thinking", thinking: "internal" }, { type: "text", text: "live answer" }] } });
    });
    assert.equal(controller.frame.messages.at(-1)?.text, "live answer");
    assert.match(controller.frame.context ?? "", /^Writing the answer · \/fixture$/);
    assert.doesNotMatch(JSON.stringify(controller.frame), /internal|credentialId/);
    const encode = studioEncoder();
    encode(controller.frame);
    await settle(() => stream.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "live answer continued" }] } }));
    const delta = JSON.parse(encode(controller.frame));
    assert.equal(delta.keepTools, true);
    assert.equal(delta.keepSessions, true);
    assert.deepEqual(delta.tools, []);
    assert.equal(delta.messages.length, 1);
    assert.equal(delta.messages[0].text, "live answer continued");
    await settle(() => stream.emit({ type: "extension_ui_request", id: "insert", method: "set_editor_text", text: "from SDK" }));
    assert.deepEqual(controller.frame.draftPatch, { before: "next draft", after: "next draft from SDK" });
    await settle(() => emit({ type: "draft", key, text: "next draft from SDK" }));
    assert.equal(controller.frame.draftPatch, undefined);
    emit({ type: "draft", key, text: "next draft" });
    await settle(async () => {
      const receipt = await emit({ type: "send", key, ticket: "send-2", text: "next draft", queue: true });
      assert.deepEqual(receipt, { ticket: "send-2", ok: true });
    });
    assert.deepEqual(commands.at(-1), { type: "follow_up", message: "next draft" });
    await settle(async () => {
      emit({ type: "draft", key, text: "interrupt" });
      const receipt = await emit({ type: "send", key, ticket: "send-steer", text: "interrupt", queue: true, steer: true });
      assert.deepEqual(receipt, { ticket: "send-steer", ok: true });
    });
    assert.deepEqual(commands.at(-1), { type: "steer", message: "interrupt" });
    await settle(() => stream.emit({ type: "extension_ui_request", method: "confirm", id: "permission", title: "Allow?", message: "Check" }));
    assert.deepEqual(controller.frame.question?.choices.map(choice => choice.id), ["review"]);
    emit({ type: "answer", key, id: "permission", choice: "allow" });
    assert.equal(commands.some(command => command.type === "extension_ui_response"), false);
    await settle(() => emit({ type: "answer", key, id: "permission", choice: "review" }));
    assert.notEqual(actions.at(-1), "tool:messages");
    assert.match(document.querySelector(".chat-response-surface")?.textContent ?? "", /Allow\?[^]*Check/);
    assert.equal(commands.some(command => command.type === "extension_ui_response"), false);
    await settle(() => stream.emit({ type: "extension_ui_closed", id: "permission" }));
    await settle(() => stream.emit({ type: "extension_ui_request", method: "select", id: "pick", title: "Language", options: ["KO", "EN"] }));
    await settle(() => emit({ type: "answer", key, id: "pick", choice: "option:1" }));
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: "pick", value: "EN" });
    await settle(() => stream.emit({ type: "connected", sessionId: session.id, streaming: true, pendingToolCalls: [] }));
    assert.equal(streams.size, 2, "one entries and one chat connection after retry");
    await settle(() => emit({ type: "stop", key }));
    assert.equal(commands.at(-1)?.type, "abort");
    await settle(() => {
      stream.emit({ type: "agent_settled" });
      stream.emit({ type: "prompt_done" });
    });
    await tick();
    await settle(() => stream.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "late" }] } }));
    assert.equal(controller.frame.messages.some(row => row.text === "late"), false);
    rejectNext = true;
    await settle(async () => {
      emit({ type: "draft", key, text: "keep me" });
      const post = emit({ type: "send", key, text: "keep me", ticket: "send-3", queue: false });
      emit({ type: "draft", key, text: "typed later" });
      const failed = await post;
      assert.equal(failed?.ticket, "send-3");
      assert.equal(failed?.ok, false);
    });
    const recovered = "keep me\n\ntyped later";
    assert.match(controller.frame.error ?? "", /No model selected\. Use \/login/);
    assert.doesNotMatch(controller.frame.error ?? "", /synthetic/);
    assert.equal(getDraft(session.id)?.value, recovered);
    assert.deepEqual(controller.frame.draftPatch, { before: "typed later", after: recovered });
    await settle(() => controller.reconnect());
    assert.equal(controller.frame.draft, recovered);
    assert.equal(controller.frame.draftPatch, undefined);
    await settle(async () => {
      const retry = await emit({ type: "send", key, text: "invalid", ticket: "send-1", queue: true });
      assert.equal(retry?.ok, false, "retry must not pick up a receipt from the previous renderer");
    });
    const before = [...streams];
    await settle(() => root.render(<Harness advanced />));
    assert.equal(document.querySelector("textarea")?.value, recovered);
    assert.deepEqual([...streams], before);
    await settle(() => root.render(<Harness advanced={false} />));
    assert.equal(controller.frame.draft, recovered);
    assert.deepEqual([...streams], before);
    await settle(() => emit({ type: "reload", key }));
    assert.equal(actions.includes("refresh"), true);
  } finally {
    await settle(() => root.unmount());
    document.body.replaceChildren();
  }
  assert.equal(streams.size, 0);
});

test("phone composer can send a file alone and keeps attachment bytes outside the native tree", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO0f/awAAAAASUVORK5CYII=";
  try {
    dom.window.happyDOM.setInnerWidth(390);
    setDraft(session.id, { value: "", images: [{ data, mimeType: "image/png" }], documents: [] });
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    assert.equal(controller.frame.touch, true);
    assert.equal(controller.frame.steerOnEnter, false);
    assert.equal(controller.frame.canSendFiles, true);
    assert.equal(JSON.stringify(controller.frame).includes(data), false);
    await settle(async () => {
      const sent = await emit({ type: "send", key, text: "", ticket: "send-file", queue: false });
      assert.deepEqual(sent, { ticket: "send-file", ok: true });
    });
    assert.deepEqual(commands.at(-1), { type: "prompt", message: "", images: [{ type: "image", data, mimeType: "image/png" }] });
    assert.equal(controller.frame.canSendFiles, false);
    assert.equal(controller.frame.canSteer, true);
    assert.equal(JSON.stringify(controller.frame).includes(data), false);
    assert.equal(getDraft(session.id), null);
  } finally {
    await settle(() => root.unmount());
    dom.window.happyDOM.setInnerWidth(1440);
    document.body.replaceChildren();
    clearDraft(session.id);
  }
});

async function withQuestionStream(check: (stream: Stream) => Promise<void>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    await settle(() => emit({ type: "send", key, ticket: "question-source", text: "ask", queue: false }));
    const stream = [...streams].find(s => s.url.includes("view=chat"));
    assert.ok(stream);
    await check(stream);
  } finally {
    gate = undefined;
    rejectNext = false;
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
}

test("truncated SDK dialog labels stay reviewable; malformed metadata never grants an answer", () =>
  withQuestionStream(async stream => {
    for (const request of [
      { method: "confirm", title: "Confirm", message: "Truncated\ud800" },
      { method: "select", title: "Select\ud800", options: ["First"] },
      { method: "input", title: "Input\udc00" },
    ]) {
      const id = `broken-${request.method}`;
      await settle(() => stream.emit({ type: "extension_ui_request", id, ...request }));
      assert.deepEqual(controller.frame.question?.choices, [{ id: "review", label: "Review request", local: true }]);
      assert.doesNotMatch(JSON.stringify(controller.frame), /\\ud[89a-f][0-9a-f]{2}/i);
      const start = commands.length;
      for (const choice of ["approve", "cancel", "option:0", "input", "review"]) {
        await settle(() => emit({ type: "answer", key, id, choice, ...(choice === "input" ? { text: "forged" } : {}) }));
      }
      assert.equal(controller.panels?.open, true);
      assert.equal(controller.panels?.panel?.id, id);
      assert.ok(document.querySelector(".chat-response-surface"));
      assert.equal(commands.slice(start).some(row => row.type === "extension_ui_response"), false);
      await settle(() => stream.emit({ type: "extension_ui_closed", id }));
      assert.equal(controller.frame.question, null);
    }
  }));

test("Rune submits only complete ordered SDK ask answers; activity carries no input, and failed delivery can retry", () =>
  withQuestionStream(async stream => {
    const id = "qa-colors";
    const questions = [
      { id: "__proto__", question: "QA 질문: 어떤 색을 고를까요?", options: [{ label: "파랑" }, { label: "초록" }], recommended: 0 },
      { id: "constructor", question: "Targets", header: "Platform", multi: true, recommended: 100,
        options: [{ label: "Linux", description: "Primary", preview: "preview" }, { label: "Windows" }] },
    ];
    await settle(() => stream.emit({ type: "extension_ui_request", id, method: "ask", timeout: 120000,
      expiresAt: Date.now() + 120000, questions, internal: "private-data" }));
    const question = controller.frame.question;
    assert.equal(question?.ask?.questions[0].recommended, 0);
    assert.equal(question?.ask?.questions[1].recommended, undefined);
    assert.equal(question?.ask?.questions[1].options[0].preview, "preview");
    assert.equal(question?.ask?.timed, true);
    assert.equal(question?.escapeCancels, true);
    assert.doesNotMatch(JSON.stringify(question), /private-data/);
    const at = commands.length;
    const activity = { type: "answer", choice: "activity", key, id } as const;
    const answers = [{ id: "__proto__", selected: [1] }, { id: "constructor", selected: [1, 0], custom: " macOS " }];
    const submit = { ...activity, choice: "submit", answers };
    assert.equal(isStudioAction({ ...activity, text: "leaked" }), false);
    assert.equal(isStudioAction({ ...submit, answers: [{ id: "a", selected: [0.2] }] }), false);
    await settle(() => {
      emit(activity);
      emit(activity);
      emit({ ...submit, key: "session:other" });
      emit({ ...submit, id: "different" });
      emit({ ...submit, answers: answers.slice(1) });
      emit({ ...submit, answers: [...answers].reverse() });
      for (const selected of [[], [0, 1], [1, 1], [-1], [2]]) {
        emit({ ...submit, answers: [{ id: "__proto__", selected }, answers[1]] });
      }
      emit({ ...submit, answers: [{ ...answers[0], custom: "conflict" }, answers[1]] });
      emit({ ...submit, answers: [answers[0], { ...answers[1], selected: [1, 1] }] });
    });
    assert.deepEqual(commands.slice(at), [{ type: "extension_ui_input", id, data: "activity" }]);
    rejectNext = true;
    await settle(() => { emit(submit); emit(submit); });
    await tick();
    assert.equal(commands.length, at + 2);
    assert.equal(controller.frame.question, question);
    assert.match(controller.frame.error ?? "", /No model selected/);
    assert.doesNotMatch(controller.frame.error ?? "", /synthetic/);
    const expected = { type: "extension_ui_response", id, value: JSON.stringify({ kind: "submit", results: [
      { id: "__proto__", question: questions[0].question, options: ["파랑", "초록"], multi: false, selectedOptions: ["초록"] },
      { id: "constructor", question: "Targets", options: ["Linux", "Windows"], multi: true, selectedOptions: ["Windows", "Linux"], customInput: "macOS" },
    ] }) };
    assert.deepEqual(commands.at(-1), expected);
    let release!: () => void;
    gate = new Promise(done => { release = done; });
    await settle(() => emit(submit));
    await tick();
    await settle(() => emit({ ...activity, choice: "cancel" }));
    assert.equal(commands.length, at + 3);
    assert.deepEqual(commands.at(-1), expected);
    release();
    await tick();
    assert.equal(controller.frame.question, null);
    assert.equal(controller.frame.error, undefined);
  }));

test("Rune input and editor preserve empty and multiline text; obsolete, malformed or expired asks cannot submit", () =>
  withQuestionStream(async stream => {
    const open = (request: object) => settle(() => stream.emit({ type: "extension_ui_request", ...request }));
    const close = (id: string) => settle(() => stream.emit({ type: "extension_ui_closed", id }));
    const input = { type: "answer", key, id: "request", choice: "input", text: "" } as const;
    await open({ method: "input", id: input.id, title: "Path", placeholder: "Target" });
    assert.equal(controller.frame.question?.input?.placeholder, "Target");
    const stale = controller.onAction;
    const at = commands.length;
    await close(input.id);
    await open({ method: "editor", id: input.id, title: "Edit", prefill: "original\nline" });
    assert.equal(controller.frame.question?.input?.prefill, "original\nline");
    assert.equal(controller.frame.question?.input?.multiline, true);
    await settle(() => stale(input));
    assert.equal(commands.length, at);
    await settle(() => emit({ ...input, text: " new\ntext " }));
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: input.id, value: " new\ntext " });
    await open({ method: "input", id: input.id, title: "Optional" });
    await settle(() => emit(input));
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: input.id, value: "" });
    const q = { id: "one", question: "Pick", options: [{ label: "A" }] };
    const ask = { method: "ask", id: "ask", questions: [q] };
    await open({ ...ask, questions: [q, q] });
    assert.equal(controller.frame.question?.ask, undefined);
    await close(ask.id);
    await open({ ...ask, timeout: 100, expiresAt: 1 });
    await settle(() => emit({ type: "answer", key, id: ask.id, choice: "submit", answers: [{ id: "one", selected: [0] }] }));
    assert.equal(commands.length, at + 2);
    await close(ask.id);
    await open(ask);
    await settle(() => emit({ type: "answer", key, id: ask.id, choice: "chat" }));
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: ask.id, value: '{"kind":"chat"}' });
    await open({ method: "input", id: input.id, title: "Optional" });
    await settle(() => emit({ type: "answer", key, id: input.id, choice: "cancel" }));
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: input.id, cancelled: true });
  }));

test("the pinned SDK's multi-ask becomes an ordered Rune form without leaving the active draft", () =>
  withQuestionStream(async stream => {
    const { recoverAskHtml } = await import("@oh-my-pi/pi-coding-agent/tools/ask");
    const { prepareAskForm, validateAskFormSubmission } = await import("@/lib/ask-form/server");
    const html = recoverAskHtml({ questions: [
      { id: "color", question: "QA 첫째: 색?", options: [{ label: "파랑" }, { label: "초록" }] },
      { id: "size", question: "QA 둘째: 크기?", options: [{ label: "작게" }, { label: "크게" }] },
    ] });
    assert.ok(html);
    const prepared = await prepareAskForm(html, { cwd: process.cwd() });
    const id = "sdk-two";
    emit({ type: "draft", key, text: "미전송 초안" });
    await settle(() => stream.emit({ type: "extension_ui_request", method: "form", id, form: prepared.model }));
    const question = controller.frame.question;
    assert.equal(question?.ask?.form, true);
    assert.equal(question?.escapeCancels, false);
    assert.deepEqual(question?.ask?.questions.map(row => row.question), ["QA 첫째: 색?", "QA 둘째: 크기?"]);
    assert.deepEqual(question?.choices.map(choice => choice.id), ["cancel"]);
    assert.equal(controller.panels, null);
    const post = { type: "answer", key, id, choice: "submit" } as const;
    const answers = [{ id: "field-0", selected: [1] }, { id: "field-1", selected: [1] }];
    const at = commands.length;
    await settle(() => {
      emit({ ...post, choice: "approve" });
      emit({ ...post, choice: "chat" });
      emit({ ...post, choice: "activity", answers });
      emit({ ...post, answers: [...answers].reverse() });
      emit({ ...post, answers: answers.slice(1) });
      emit({ ...post, answers: [{ id: "field-0", selected: [0, 1] }, answers[1]] });
    });
    assert.equal(commands.length, at);
    rejectNext = true;
    await settle(() => emit({ ...post, answers }));
    assert.equal(controller.frame.question, question);
    assert.match(controller.frame.error ?? "", /No model selected/);
    assert.doesNotMatch(controller.frame.error ?? "", /synthetic/);
    await settle(() => emit({ ...post, answers }));
    const data = { color: "초록", size: "크게" };
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id, value: JSON.stringify(data) });
    assert.deepEqual(commands.at(-1), commands.at(-2));
    assert.deepEqual(validateAskFormSubmission(prepared, JSON.parse(String(commands.at(-1)?.value))), { data });
    assert.equal(controller.frame.question, null);
    assert.equal(getDraft(session.id)?.value, "미전송 초안");
    assert.equal(controller.frame.active, key);
  }));

test("timed forms use canonical defaults, disabled options, validation, and ordered trailing snapshots", () =>
  withQuestionStream(async stream => {
    const { prepareAskForm, defaultAskFormData, validateAskFormSubmission, parseAskFormActivity, timedOutAskFormData } = await import("@/lib/ask-form/server");
    const { ASK_FORM_ACTIVITY_PREFIX } = await import("@/lib/ask-form/types");
    const html = `<form>
      <input type="hidden" name="scope" value="hidden-value">
      <p>Options</p>
      <label><input type="checkbox" name="targets" value="x" disabled checked>Locked</label>
      <label><input type="checkbox" name="targets" value="a" checked>Primary</label>
      <label><input type="checkbox" name="targets" value="b">Secondary</label>
      <label><input type="checkbox" name="targets" value="z" disabled>Not offered</label>
      <label>Size<select name="size" required><option value="S">Small</option><option value="L" selected>Large</option></select></label>
      <label>Note<textarea name="note" minlength="3" required>initial</textarea></label>
      <label>Limit<input type="number" name="limit" min="1" max="5" value="3"></label>
      <label>Extra<input name="__proto__"></label>
      <label>Notify<input type="checkbox" name="notify" value="yes"></label>
    </form>`;
    const prepared = await prepareAskForm(html, { cwd: process.cwd() });
    const id = "timed";
    await settle(() => stream.emit({ type: "extension_ui_request", id, method: "form", form: prepared.model,
      timeout: 120000, expiresAt: Date.now() + 120000 }));
    const question = controller.frame.question;
    const fields = question?.ask?.questions;
    assert.ok(fields);
    assert.equal(fields.length, 6);
    assert.equal(question.ask?.timed, true);
    assert.doesNotMatch(JSON.stringify(question), /hidden-value/);
    assert.equal(fields[0].multi, true);
    assert.deepEqual(fields[0].initial, [0, 1]);
    assert.equal(fields[0].options[0].disabled, true);
    assert.equal(fields[0].other, true);
    assert.equal(fields[1].select, true);
    assert.equal(fields[1].other, false);
    assert.equal(fields[1].required, true);
    assert.equal(fields[2].multiline, true);
    assert.equal(fields[3].prefill, "3");
    assert.equal(fields[4].required, false);
    const answers = fields.map(row => ({ id: row.id, selected: row.initial ?? [], custom: row.prefill }));
    const action = { type: "answer", key, id, choice: "activity", answers } as const;
    assert.ok(isStudioAction(action));
    const at = commands.length;
    const submit = (index: number, row: { custom?: string; selected?: number[] }) =>
      settle(() => emit({ ...action, choice: "submit", answers: answers.map((answer, i) => i === index ? { ...answer, ...row } : answer) }));
    await submit(0, { selected: [3] });
    await submit(0, { selected: [1, 1] });
    await submit(1, { custom: "unlisted", selected: [] });
    await submit(1, { selected: [] });
    await submit(2, { custom: "x" });
    await submit(3, { custom: "9" });
    assert.equal(commands.length, at);
    assert.match(controller.frame.error ?? "", /Limit.*5/);
    const next = answers.map(row => ({ ...row }));
    next[0] = { id: "field-0", selected: [2, 1, 0], custom: " extra " };
    next[1].selected = [0];
    next[2].custom = "  preserved\nline ";
    next[3].custom = "5";
    next[5].selected = [0];
    await settle(() => {
      emit(action);
      emit({ ...action, answers: next.map(row => row.id === "field-2" ? { ...row, custom: "middle" } : row) });
      emit({ ...action, answers: next });
    });
    assert.equal(commands.length, at + 1);
    const snapshot = (index: number) => {
      const report = commands[index];
      assert.equal(report.type, "extension_ui_input");
      assert.equal(report.id, id);
      assert.ok(String(report.data).startsWith(ASK_FORM_ACTIVITY_PREFIX));
      const parsed = parseAskFormActivity(String(report.data).slice(ASK_FORM_ACTIVITY_PREFIX.length));
      assert.ok(parsed && parsed.editor);
      return parsed;
    };
    const first = snapshot(at);
    assert.equal(first.seq, 1);
    // The SDK's dictionary has no prototype; compare the exact JSON sent to it.
    assert.equal(JSON.stringify(first.snapshot), JSON.stringify(defaultAskFormData(prepared)));
    await settle(() => new Promise(resolve => setTimeout(resolve, 1050)));
    assert.equal(commands.length, at + 2);
    const last = snapshot(at + 1);
    assert.equal(last.editor, first.editor);
    assert.equal(last.seq, 2);
    const data = { scope: "hidden-value", targets: ["a", "b", "extra"], size: "S", note: "  preserved\nline ", limit: 5, ["__proto__"]: "", notify: "yes" };
    assert.deepEqual(last.snapshot, data);
    assert.deepEqual(timedOutAskFormData(prepared, last.snapshot), data);
    assert.deepEqual(validateAskFormSubmission(prepared, data), { data });
    assert.equal(controller.frame.question, question);
    await settle(() => emit({ ...action, choice: "submit", answers: next }));
    assert.deepEqual(JSON.parse(String(commands.at(-1)?.value)), data);
    assert.equal(controller.frame.question, null);
    await settle(() => stream.emit({ type: "extension_ui_request", method: "form", id: "cancel-form", form: prepared.model }));
    await settle(() => emit({ type: "answer", key, id: "cancel-form", choice: "cancel" }));
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: "cancel-form", cancelled: true });
  }));

test("specialist decisions, forms, inbox and custom terminals stay on the same Studio owner", () =>
  withQuestionStream(async stream => {
    const review = async (id: string, request: object) => {
      const at = commands.length;
      await settle(() => stream.emit({ type: "extension_ui_request", id, ...request }));
      assert.equal(controller.frame.question?.choices[0].local, true);
      await settle(() => {
        emit({ type: "answer", key, id, choice: "option:0" });
        emit({ type: "answer", key, id, choice: "approve" });
        emit({ type: "answer", key, id, choice: "review" });
      });
      assert.equal(commands.length, at);
      assert.equal(controller.frame.active, key);
      const panel = document.querySelector<HTMLElement>(".chat-response-surface");
      assert.ok(panel);
      return panel;
    };
    const before = actions.filter(x => x === "tool:messages").length;
    const detailed = await review("details", { method: "select", title: "Choose", options: ["No", "Yes"], optionDetails: [{ description: "Do not allow" }, {}] });
    assert.match(detailed.textContent ?? "", /Do not allow/);
    await settle(() => detailed.querySelector("button")!.click());
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: "details", value: "No" });
    const approval = await review("approval", { method: "confirm", title: "Allow?", message: "Only with consent" });
    assert.equal(document.activeElement, approval.querySelector("button"));
    await settle(() => approval.querySelectorAll("button")[1].click());
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: "approval", confirmed: true });
    const plan = await review("plan", { method: "plan_review", title: "Check plan", planFilePath: "plan.md", planContent: "First step" });
    assert.match(plan.textContent ?? "", /First step/);
    await settle(() => plan.querySelector("button")!.click());
    assert.deepEqual(JSON.parse(String(commands.at(-1)?.value)), { action: "refine", feedback: "" });
    const { prepareAskForm } = await import("@/lib/ask-form/server");
    const { model: form } = await prepareAskForm('<form><table><tr><td>Review</td><td>Context</td></tr></table><label>Name <input name="name" value="original"></label></form>', { cwd: process.cwd() });
    const card = await review("form", { method: "form", form });
    assert.match(card.textContent ?? "", /ReviewContext/);
    assert.equal(card.parentElement?.parentElement?.parentElement?.style.position, "absolute");
    await settle(() => typeInto(card.querySelector("input")!, "answer"));
    const beforeFold = commands.length;
    await settle(() => card.parentElement!.querySelector("button")!.click());
    assert.equal(controller.frame.question?.id, "form");
    await settle(() => emit({ type: "answer", key, id: "form", choice: "review" }));
    assert.equal(commands.length, beforeFold);
    assert.equal(card.querySelector("input")?.value, "answer");
    await settle(() => card.querySelectorAll("button")[1].click());
    assert.deepEqual(JSON.parse(String(commands.at(-1)?.value)), { name: "answer" });
    await settle(() => stream.emit({ type: "extension_ui_request", method: "form", form, id: "background", background: true }));
    await settle(() => document.querySelector<HTMLButtonElement>(".question-inbox-trigger")!.click());
    await settle(() => document.querySelectorAll<HTMLButtonElement>(".question-inbox-panel [data-ask-form] button")[1].click());
    assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: "background", value: '{"name":"original"}' });
    await settle(() => stream.emit({ type: "extension_ui_request", method: "custom", id: "terminal", lines: ["Terminal"] }));
    const field = document.querySelector<HTMLTextAreaElement>('[aria-modal="true"] textarea');
    assert.ok(field);
    await settle(() => typeInto(field, "y"));
    assert.deepEqual(commands.at(-1), { type: "extension_ui_input", id: "terminal", data: "y" });
    await settle(() => stream.emit({ type: "extension_ui_request", method: "custom", id: "terminal", lines: [], closed: true }));
    assert.equal(document.querySelector('[aria-modal="true"]'), null);
    assert.equal(actions.filter(x => x === "tool:messages").length, before);
  }));

test("Rune suggestions use scoped SDK commands, history, ranked files and one-shot prompt management", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const previous = `${SUPER_MODE_HEADER}\n\n+persistent\n\nReview index.ts`;
  activityRows = [{ role: "user", content: previous }, { role: "user", content: INTERRUPT_RESUME_MESSAGE }];
  const request = async (ticket: string, kind: "slash" | "file" | "history" | "prompt", text: string, query: string, start = 0, end = text.length) => {
    await settle(() => {
      emit({ type: "draft", key, text });
      const action = { type: "complete", key, ticket, kind, query, quoted: text.includes('@\"'), start, end } as const;
      assert.ok(isStudioAction(action));
      emit(action);
    });
    await tick();
  };
  const complete = async (...args: Parameters<typeof request>) => {
    await request(...args);
    const [ticket] = args;
    assert.equal(controller.frame.completion?.ticket, ticket);
    return controller.frame.completion!.items;
  };
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    assert.equal(controller.frame.canComplete, true);
    assert.equal(controller.frame.escapeStops, true);
    assert.equal(isStudioAction({ type: "complete", key, kind: "file", query: "x", quoted: false, ticket: "x", start: 4, end: 1 }), false);
    assert.equal(isStudioAction({ type: "pick", key, command: "remove", ticket: "x" }), false);
    commandListFailed = true;
    const unavailable = await complete("offline", "slash", "/", "");
    assert.equal(controller.frame.completion?.retry, true);
    assert.ok(unavailable.some(row => row.insert === "/session "));
    assert.ok(!unavailable.some(row => row.label.startsWith("/skill:")));
    commandListFailed = false;
    const before = commands.filter(row => row.type === "get_commands").length;
    const slash = await complete("slash", "slash", "/", "");
    assert.ok(slash.some(row => row.insert === "/session "));
    assert.deepEqual(slash.filter(row => row.label.startsWith("/skill:")).map(row => row.insert), ["/skill:b ", "/skill:a "]);
    assert.equal((await complete("filter", "slash", "/skill:b", "skill:b"))[0].label, "/skill:b");
    assert.equal(commands.filter(row => row.type === "get_commands").length - before, 1);
    const folder = (await complete("folder", "file", '@\"my\"', "my"))[0];
    assert.equal(folder.insert, '@\"my folder/\"');
    assert.equal(folder.cursor, folder.insert.length - 1);
    let release!: () => void;
    searchGate = new Promise(done => { release = done; });
    assert.equal((await complete("local", "file", "@sam", "sam"))[0].insert, "@sample.txt ");
    await settle(() => new Promise(done => setTimeout(done, 175)));
    assert.equal(searched.at(-1), "sam");
    const dismiss = { type: "dismissFiles", key, ticket: "local" } as const;
    assert.ok(isStudioAction(dismiss));
    assert.equal(isStudioAction({ ...dismiss, ticket: "" }), false);
    await settle(() => emit(dismiss));
    release();
    await tick();
    assert.notEqual(controller.frame.completion?.items[0]?.insert, "@project/sam.md ");
    searchGate = new Promise(done => { release = done; });
    await complete("later", "file", "@sam", "sam");
    await settle(() => new Promise(done => setTimeout(done, 175)));
    const history = await complete("history", "history", "", "");
    assert.deepEqual(history.map(item => item.insert), ["prior", previous]);
    assert.match(history.at(-1)!.label, /\+persistent Review index\.ts$/);
    release();
    await tick();
    assert.equal(controller.frame.completion?.ticket, "history");
    searchGate = undefined;
    await request("error", "file", "@broken", "broken");
    assert.notEqual(controller.frame.completion?.ticket, "error");
    await settle(() => new Promise(done => setTimeout(done, 175)));
    assert.equal(controller.frame.completion?.retry, true);
    assert.equal(controller.frame.completion?.items.length, 0);
    await request("rank", "file", "@deep", "deep");
    await settle(() => emit(dismiss));
    await settle(() => new Promise(done => setTimeout(done, 175)));
    assert.equal(controller.frame.completion?.items[0].insert, "@project/deep.md ");
    invalidPromptList = true;
    assert.deepEqual(await complete("unreadable", "prompt", "//wel", "wel"), []);
    assert.equal(controller.frame.completion?.retry, true);
    invalidPromptList = false;
    const choices = await complete("p1", "prompt", "//wel", "wel");
    assert.equal(choices[0].insert, "Project fixture · Draft · /fixture\n");
    assert.equal(choices.some(row => row.command === "save"), false);
    const prefix = "𠮷 note ";
    const draft = `${prefix}//foo tail`;
    await complete("p2", "prompt", draft, "foo", prefix.length, prefix.length + 5);
    saveGate = new Promise(done => { release = done; });
    const save = { type: "pick", key, command: "save", ticket: "p2" } as const;
    emit({ ...save, key: "session:other" });
    emit({ ...save, ticket: "p1" });
    assert.equal(savedBodies.length, 0);
    emit(save);
    emit(save);
    emit({ type: "draft", key, text: "changed while saving" });
    release();
    await tick();
    assert.deepEqual(savedBodies, [`${prefix} tail`]);
    assert.equal(getDraft(session.id)?.value, "changed while saving");
    saveGate = undefined;
    await complete("p3", "prompt", draft, "foo", prefix.length, prefix.length + 5);
    await settle(() => emit({ ...save, ticket: "p3" }));
    assert.deepEqual(controller.frame.draftPatch, { before: draft, after: `${prefix} tail`, cursor: prefix.length });
    await complete("p4", "prompt", "//", "");
    await settle(() => emit({ type: "pick", key, ticket: "p4", command: "manage" }));
    await tick();
    const del = () => document.querySelector<HTMLButtonElement>('dialog [data-delete-prompt="s1"]')!;
    assert.ok(del());
    await settle(() => del().click());
    assert.equal(deleted.length, 0);
    await settle(() => del().click());
    assert.deepEqual(deleted, ["/api/saved-prompts/s1"]);
    await settle(() => controller.manager?.close());
    assert.equal(document.querySelector("dialog"), null);
  } finally {
    invalidPromptList = false;
    commandListFailed = false;
    activityRows = [];
    saveGate = searchGate = undefined;
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
});

test("queue recall decodes the actual follow_up into editable text and host-owned documents", () =>
  withQuestionStream(async stream => {
    const docs = [
      { name: "example.txt", size: 21, mimeType: "text/plain", text: "document-body-marker" },
      { name: "sound.wav", size: 28, mimeType: "text/plain", text: "File saved at: /hidden/source/sound.wav", attachmentId: `att_${"4".repeat(32)}` },
    ] as const;
    const text = "keep this message";
    setDraft(session.id, { value: text, images: [], documents: [...docs] });
    try {
      await settle(async () => {
        const result = await controller.onAction({ type: "send", key, ticket: "docs", text, queue: true }, () => {});
        assert.equal(result?.ok, true);
      });
      const wire = commands.findLast(row => row.type === "follow_up")?.message;
      assert.equal(wire, composeDocumentPrompt(text, docs));
      assert.equal(typeof wire, "string");
      recalled = String(wire);
      await settle(() => stream.emit({ type: "queue_update", steering: [], followUp: [recalled] }));
      const hidden = /document-body-marker|hidden\/source|File saved at|omp-web-document|Begin attached document|att_4444/;
      assert.doesNotMatch(JSON.stringify(controller.frame), hidden);
      assert.match(controller.frame.queued?.[0] ?? "", /example.txt/);
      emit({ type: "draft", key, text: "newer" });
      await settle(() => emit({ type: "tool", key, id: "recall" }));
      await tick();
      const value = `${text}\n\nnewer`;
      assert.deepEqual(getDraft(session.id), { value, images: [], documents: docs });
      assert.deepEqual(controller.frame.draftPatch, { before: "newer", after: value });
      assert.deepEqual(controller.frame.queued, []);
      assert.doesNotMatch(JSON.stringify(controller.frame), hidden);
      await settle(() => emit({ type: "draft", key, text: value }));
      emit({ type: "draft", key, text: `${value}!` });
      assert.deepEqual(getDraft(session.id)?.documents, docs);
    } finally { recalled = "restore"; }
  }));

for (const path of ["refusal", "recall"]) test(`a queue ${path} during a saved draft swap retains three independent drafts`, () =>
  withQuestionStream(async stream => {
    const image = (n: number) => ({ data: btoa(String.fromCharCode(n)), mimeType: "image/png" });
    const saved = { value: "saved", images: [image(1)], documents: [] };
    const live = { value: "recent", images: [image(2)], documents: [] };
    const incoming = { value: "queued", images: path === "refusal" ? [image(3)] : [],
      documents: [{ name: "queued.txt", size: 8, text: "not-live", mimeType: "text/plain" as const }] };
    let release!: () => void;
    try {
      keepReturnedDraft(session.id, saved);
      let receipt;
      if (path === "refusal") {
        gate = new Promise(done => { release = done; });
        rejectNext = true;
        setDraft(session.id, incoming);
        emit({ type: "draft", key, text: incoming.value });
        receipt = controller.onAction({ type: "send", queue: true, ticket: "queued", key, text: incoming.value }, () => {});
        await tick();
      } else recalled = composeDocumentPrompt(incoming.value, incoming.documents);
      setDraft(session.id, live);
      emit({ type: "draft", key, text: live.value });
      await settle(() => stream.emit({ type: "queue_update", steering: [], followUp: [recalled] }));
      const recover = () => emit({ type: "tool", key, id: controller.frame.tools.find(item => item.id.startsWith("recover:"))!.id });
      await settle(recover);
      const initial = controller.frame.draftPatch;
      assert.deepEqual(initial, { before: live.value, after: saved.value });
      if (path === "refusal") {
        release();
        assert.equal((await receipt)?.ok, false);
      } else await settle(() => emit({ type: "tool", key, id: "recall" }));
      await tick();
      assert.deepEqual(controller.frame.draftPatch, initial, "a later submission cannot replace a pending CAS");
      assert.deepEqual(getDraft(session.id), saved);
      const edit = path === "refusal" ? saved.value : "recent!";
      await settle(() => emit({ type: "draft", key, text: edit }));
      const expected = path === "refusal" ? [saved, live, incoming] : [{ ...live, value: edit }, incoming, saved];
      assert.deepEqual(getDraft(session.id), expected[0]);
      for (const draft of expected.slice(1)) {
        clearDraft(session.id);
        await settle(recover);
        assert.deepEqual(getDraft(session.id), draft);
        await settle(() => emit({ type: "draft", key, text: draft.value }));
      }
      assert.equal(controller.frame.tools.some(item => item.id.startsWith("recover:")), false);
    } finally { release?.(); recalled = "restore"; }
  }));

test("a lost prompt receipt neither refills the editor nor hides the separate recovery action after a reload", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const text = "before browser reload";
  let release!: () => void;
  const start = commands.length;
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    gate = new Promise(done => { release = done; });
    uncertain = true;
    emit({ type: "draft", key, text });
    const receipt = controller.onAction({ type: "send", key, text, ticket: "lost", queue: false }, () => {});
    await tick();
    assert.equal(controller.frame.tools.some(item => item.id.startsWith("recover:")), false);
    assert.deepEqual(persistDraftsForReload(), { ok: true });
    const saved = sessionStorage.getItem("ompweb-drafts-for-reload-v1");
    sessionStorage.removeItem("ompweb-drafts-for-reload-v1");
    release();
    assert.equal((await receipt)?.ok, false);
    await tick();
    assert.equal(getDraft(session.id), null);
    assert.equal(controller.frame.draft, undefined);
    assert.equal(controller.frame.draftPatch, undefined);
    assert.match(controller.frame.error ?? "", /may already have arrived/);
    const tool = controller.frame.recovery?.tool;
    assert.ok(tool && tool.startsWith("recover:"));
    assert.ok(saved && saved.includes(text));
    assert.doesNotMatch(saved, /credentialId|accessToken|activeSessionId|modelId|authorization|\bfixture\.invalid/);
    await settle(() => emit({ type: "tool", key, id: tool }));
    assert.deepEqual(controller.frame.draftPatch, { before: "", after: text });
    await settle(() => emit({ type: "draft", key, text }));
    assert.equal(getDraft(session.id)?.value, text);
    assert.equal(commands.slice(start).filter(command => command.type === "prompt").length, 1);
  } finally {
    release?.();
    uncertain = false;
    gate = undefined;
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
});

for (const outcome of ["unknown", "returned"]) test(`delayed ${outcome} delivery keeps a full newer draft and recovers submitted images without sending`, async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const image = (n: number) => ({ data: btoa(String.fromCharCode(n)), mimeType: "image/png" });
  const first = { value: "original", images: [image(51)], documents: [] };
  const second = { value: "recent", images: Array.from({ length: MAX_ATTACHED_IMAGES }, (_, n) => image(n)), documents: [] };
  let release!: () => void;
  try {
    setDraft(session.id, first);
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    gate = new Promise(done => { release = done; });
    rejectNext = outcome === "returned";
    uncertain = outcome === "unknown";
    const receipt = controller.onAction({ type: "send", ticket: `cap:${outcome}`, key, text: first.value, queue: false }, () => {});
    await tick();
    setDraft(session.id, second);
    emit({ type: "draft", key, text: second.value });
    release();
    assert.equal((await receipt)?.ok, false);
    await tick();
    assert.deepEqual(getDraft(session.id), second);
    const before = commands.length;
    const recover = () => controller.frame.tools.find(item => item.id.startsWith("recover:"))!.id;
    const ticket = recover();
    await settle(() => emit({ type: "tool", key: "session:other", id: ticket }));
    assert.deepEqual(getDraft(session.id), second);
    if (outcome === "unknown") {
      await settle(() => {
        emit({ type: "tool", key, id: ticket });
        emit({ type: "draft", key, text: "recent!" });
      });
      second.value = "recent!";
      assert.deepEqual(getDraft(session.id), second, "a pre-ACK edit still owns the recent attachment set");
      assert.equal(controller.frame.draftPatch, undefined);
      assert.notEqual(recover(), ticket);
    }
    await settle(() => emit({ type: "tool", key, id: recover() }));
    assert.deepEqual(getDraft(session.id), first);
    await settle(() => emit({ type: "draft", key, text: first.value }));
    await settle(() => emit({ type: "tool", key, id: ticket }));
    assert.deepEqual(getDraft(session.id), first);
    clearDraft(session.id);
    await settle(() => emit({ type: "tool", key, id: recover() }));
    assert.deepEqual(getDraft(session.id), second);
    assert.equal(commands.slice(before).some(row => row.type === "prompt"), false);
  } finally {
    release?.();
    uncertain = rejectNext = false;
    gate = undefined;
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
});

test("shell execution and queue removal use the original SDK bodies, not a stale row offset", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    for (const [ticket, text] of [["shell", "!pwd"], ["excluded", "!!pwd"]]) {
      await settle(async () => {
        emit({ type: "draft", key, text });
        assert.equal((await emit({ type: "send", ticket, text, key, queue: false }))?.ok, true);
      });
      assert.deepEqual(commands.findLast(row => row.type === "bash"), { type: "bash", command: "pwd", excludeFromContext: ticket === "excluded" });
    }
    await settle(async () => {
      emit({ type: "draft", key, text: "run" });
      assert.equal((await emit({ type: "send", ticket: "run", text: "run", key, queue: false }))?.ok, true);
    });
    assert.equal(controller.frame.canQueue, true);
    const stream = [...streams].find(s => s.url.includes("view=chat"));
    assert.ok(stream);
    const queue = (text: string) => settle(() => stream.emit({ type: "queue_update", steering: [text], followUp: ["restore"] }));
    const remove = () => controller.frame.tools.find(tool => tool.id.startsWith("remove:") && tool.id.includes(":steering:"))!.id;
    await queue("old");
    const old = remove();
    await queue("now");
    const before = commands.length;
    emit({ type: "tool", key, id: old });
    assert.equal(commands.length, before);
    await settle(() => emit({ type: "tool", key, id: remove() }));
    assert.deepEqual(commands.at(-1), { type: "remove_queued_message", message: "now", queue: "steering" });
    assert.deepEqual(controller.frame.queued, ["restore"]);
    await settle(() => emit({ type: "tool", key, id: "recall" }));
    assert.equal(commands.at(-1)?.type, "clear_queue");
    assert.equal(getDraft(session.id)?.value, "restore");
    assert.deepEqual(controller.frame.queued, []);
  } finally {
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
});

for (const prefix of ["!", "!!"]) test(`failed shell ${prefix}echo test reports failure and recovers the command through the live workspace`, async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const text = `${prefix}echo test`;
  const ticket = `shell:${prefix}`;
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    const start = commands.length;
    rejectNext = true;
    let claims = 0;
    emit({ type: "draft", key, text });
    const receipt = await controller.onAction({ type: "send", key, ticket, text, queue: false }, () => { claims++; });
    await tick();
    assert.equal(claims, 1);
    assert.deepEqual(commands.slice(start).find(row => row.type === "bash"), { type: "bash", command: "echo test", excludeFromContext: prefix === "!!" });
    assert.match(controller.frame.error ?? "", /No model selected/);
    assert.deepEqual({ ok: receipt?.ok, text: getDraft(session.id)?.value, patch: controller.frame.draftPatch },
      { ok: false, text, patch: { before: "", after: text } });
    emit({ type: "draft", key, text: `${text}2` });
    assert.equal(getDraft(session.id)?.value, `${text}2`);
  } finally {
    rejectNext = false;
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
});

test("invalid commands and links are not treated as SDK actions", () => {
  const frame: StudioFrame = { title: "CUELO", active: key, sessions: [], tools: [], messages: [{ id: "m", role: "assistant", text: "[link](https://example.org/doc)" }] };
  assert.equal(allowedLink(frame, "https://example.org/doc"), true);
  const destination = "https://en.wikipedia.org/wiki/Rust_(language)";
  frame.messages[0].text += ` [x](${destination})`;
  assert.equal(allowedLink(frame, destination), true);
  for (const fragment of [destination.slice(0, -1), destination.slice(0, -10), destination + ")", destination + "/extra"]) {
    assert.equal(allowedLink(frame, fragment), false);
  }
  assert.equal(allowedLink({ ...frame, messages: [] }, destination), false);
  for (const url of ["https://example.org", "https://fake.test/", "javascript:alert(1)", "https://x:y@example.org/doc"]) assert.equal(allowedLink(frame, url), false);
  for (const bad of [null, {}, { type: "send", key, text: 1, queue: false, ticket: "x" }, { type: "tool", key, id: {} }, { type: "approve", key }]) assert.equal(isStudioAction(bad), false);
  const send = { type: "send", key, text: "x", steer: true, queue: true, ticket: "x" };
  assert.equal(isStudioAction(send), true);
  assert.equal(isStudioAction({ ...send, queue: false }), false);
  assert.equal(isStudioAction({ ...send, steer: "false" }), false);
});

test("a missing Rune module shows retry and working workspace actions, without leaving a host behind", async () => {
  const base = document.head.appendChild(document.createElement("base"));
  base.href = "about:blank";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let opened = 0;
  let resets = 0;
  try {
    await settle(() => root.render(<StudioCanvas frame={{ title: "CUELO", active: null, messages: [], sessions: [], tools: [] }}
      onAction={() => { throw Error("unmounted renderer"); }} reconnect={() => { resets++; }} openWorkspace={() => { opened++; }} />));
    await tick();
    assert.ok(document.querySelector('[role="alert"]'));
    assert.equal(document.querySelectorAll(".studio-host").length, 0);
    const [retry, workspace] = document.querySelectorAll<HTMLButtonElement>(".studio-start button");
    await settle(() => retry.click());
    await tick();
    assert.equal(resets, 1);
    assert.ok(document.querySelector('[role="alert"]'));
    const latest = document.querySelectorAll<HTMLButtonElement>(".studio-start button");
    assert.equal(latest[1].textContent, workspace.textContent);
    await settle(() => latest[1].click());
    assert.equal(opened, 1);
  } finally {
    await settle(() => root.unmount());
    document.body.replaceChildren();
    base.remove();
  }
});

test("Rune controls route only visible model, branch, role, preset and reasoning choices to the live SDK", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  // First mount removes legacy inline colors. Serve the palette from CSS as the app does.
  const theme = document.createElement("style");
  theme.textContent = `:root { --bg:#ab0000; --bg-panel:#ab0001; --bg-raised:#ab0002; --bg-hover:#ab0003;
    --text:#ab0004; --text-muted:#ab0005; --danger:#ab0006; --accent:#ab0007; }`;
  document.head.appendChild(theme);
  const invoke = (id: string) => settle(() => emit({ type: "tool", key, id }));
  const option = (group: string, label: string) => {
    const row = controller.frame.tools.find(tool => tool.group === group && tool.label === label);
    assert.ok(row, `${group}/${label}`);
    return row;
  };
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    assert.equal(controller.frame.palette?.canvas, "#ab0000");
    assert.equal(controller.frame.palette?.rail, "#ab0001");
    assert.equal(controller.frame.accent, "#ab0007");
    assert.equal(controller.frame.usage?.fraction, .25);
    assert.equal(controller.frame.sessions[0].projectKey, "/fixture");
    assert.ok(controller.frame.inspector?.some(section => section.rows.some(row => row.tool === "thinking")));
    assert.equal(option("model", "Example").chosen, true);
    await invoke("fast");
    assert.deepEqual(commands.at(-1), { type: "set_fast_mode", enabled: true });
    assert.equal(controller.frame.tools.find(tool => tool.id === "fast")?.chosen, true);
    assert.equal(option("branches", "Go to entry").chosen, true);
    const before = commands.length;
    await invoke("model");
    await invoke("branch:not-present");
    await invoke("role:private");
    await invoke("thinking:auto:max");
    await invoke('model:["other","example"]');
    assert.equal(commands.length, before);
    await invoke(option("thinking", "auto ≤ high").id);
    assert.deepEqual(commands.slice(before), [{ type: "set_thinking_ceiling", ceiling: "high" }, { type: "set_thinking_level", level: "auto" }]);
    assert.equal(controller.frame.mode, "auto ≤ high");
    await invoke(option("thinking", "low").id);
    assert.deepEqual(commands.slice(-2), [{ type: "set_thinking_ceiling", ceiling: null }, { type: "set_thinking_level", level: "low" }]);
    await invoke(option("branches", "Go to alternate").id);
    assert.equal(controller.frame.messages[0].text, "Branch alternate");
    assert.deepEqual(commands.at(-1), { type: "navigate_tree", targetId: "alternate" });
    const stale = controller.onAction;
    await invoke(option("model", "Alternate model").id);
    assert.deepEqual(commands.at(-1), { type: "set_model", ...otherModel });
    const next = commands.length;
    await settle(() => stale({ type: "tool", key, id: "role:quick" }));
    assert.equal(commands.length, next);
    await invoke("role:quick");
    assert.deepEqual(commands.at(-1), { type: "set_role_model", role: "quick" });
    const preset = MAIN_PRESETS[1];
    await invoke(option("presets", preset.alias).id);
    assert.deepEqual(commands.at(-1), { type: "set_model", provider: preset.provider, modelId: preset.model, thinkingLevel: "auto", oauthPosition: preset.oauthPosition });
    assert.doesNotMatch(JSON.stringify(controller.frame), /oauthPosition|credentialId|role:private/);
    await invoke("super");
    assert.match(controller.frame.mode ?? "", /Super mode/);
    await settle(async () => {
      await emit({ type: "send", key, text: "one prompt", ticket: "super", queue: false });
    });
    assert.equal(commands.at(-1)?.message, `${SUPER_MODE_HEADER}\n\none prompt`);
    assert.doesNotMatch(controller.frame.mode ?? "", /Super mode/);
    assert.doesNotMatch(JSON.stringify(controller.frame.messages), /슈퍼모드/);
    const at = commands.length;
    await invoke("role:quick");
    await invoke("fast");
    await invoke("branch:entry");
    assert.equal(commands.length, at);
  } finally {
    selectedModel = localModel;
    reasoning = "auto";
    cap = null;
    await settle(() => root.unmount());
    theme.remove();
    document.body.replaceChildren();
  }
});

test("file selection remains in the Rune conversation, using original draft extraction and removal", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    const file = new File(["fixture text"], "example.txt", { type: "text/plain" });
    const attach = async () => {
      await settle(() => {
        emit({ type: "tool", key, id: "attach" });
        controller.acceptFiles([file]);
      });
      await tick();
      assert.equal(controller.frame.canSendFiles, true);
      assert.equal(getDraft(session.id)?.documents[0].text, "fixture text");
      assert.doesNotMatch(JSON.stringify(controller.frame), /fixture text/);
      assert.ok(document.querySelector('[role="listitem"]'));
    };
    await attach();
    await settle(() => document.querySelector<HTMLButtonElement>('[role="listitem"] button')!.click());
    assert.equal(controller.frame.canSendFiles, false);
    await attach();
    rejectNext = true;
    await settle(async () => {
      emit({ type: "draft", key, text: "rejected" });
      const result = await emit({ type: "send", key, text: "rejected", ticket: "reject-file", queue: false });
      assert.equal(result?.ok, false);
    });
    assert.equal(controller.frame.canSendFiles, true);
    assert.equal(getDraft(session.id)?.documents[0].text, "fixture text");
    assert.equal(document.querySelectorAll('[role="listitem"]').length, 1);
    assert.doesNotMatch(JSON.stringify(controller.frame), /fixture text|synthetic/);
    await settle(() => emit({ type: "send", key, text: "read it", ticket: "with-file", queue: false }));
    assert.match(String(commands.at(-1)?.message), /fixture text/);
    assert.equal(getDraft(session.id), null);
    assert.equal(document.querySelector('[role="listitem"]'), null);
  } finally {
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
});

test("parallel Rune sends take only their own drafts at dispatch, not on preflight failure or a late receipt", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const taken: string[] = [];
  const start = commands.length;
  const send = (ticket: string, text: string, queue: boolean, steer = false) =>
    controller.onAction({ type: "send", key, ticket, text, queue, steer }, () => {
      assert.equal(getDraft(session.id), null);
      assert.equal(commands.slice(start).some(command => command.message === text), false);
      taken.push(ticket);
    });
  let release!: () => void;
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    gate = new Promise(done => { release = done; });
    emit({ type: "draft", key, text: "first" });
    assert.equal((await send("stale", "previous", false))?.ok, false);
    assert.deepEqual(taken, []);
    assert.equal(getDraft(session.id)?.value, "first");
    const first = send("one", "first", false);
    await tick();
    assert.equal(controller.frame.canQueue, true);
    emit({ type: "draft", key, text: "second" });
    const second = send("two", "second", true, true);
    emit({ type: "draft", key, text: "third" });
    const third = send("three", "third", true);
    emit({ type: "draft", key, text: "first" });
    await tick();
    assert.deepEqual(taken, ["one", "two", "three"]);
    assert.deepEqual(commands.slice(start).filter(item => item.message).map(item => [item.type, item.message]),
      [["prompt", "first"], ["steer", "second"], ["follow_up", "third"]]);
    release();
    assert.deepEqual((await Promise.all([first, second, third])).map(receipt => receipt?.ok), [true, true, true]);
    assert.equal(getDraft(session.id)?.value, "first");
  } finally {
    release?.();
    gate = undefined;
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
});

test("Rune inspector navigation retains drafts, pages history, guards changed-file previews and closes pending reads", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const tool = (id: string) => settle(() => emit({ type: "tool", key, id }));
  const frame = () => controller.frame;
  const text = () => JSON.stringify(frame().inspector);
  const names = ["done.md", ".env.ts", "credentials.txt", "../outside.ts", "failed.ts", "accessToken.ts", "privateKey.ts", "node_modules/dependency.ts"];
  activityRows = [{ role: "assistant", provider: "qa", model: "test", content: [
    { type: "thinking", thinking: "hidden notes" },
    ...names.map((path, i) => ({ type: "toolCall", toolName: "write", toolCallId: `w${i}`, input: { path, content: "private draft" } })),
  ] }, ...names.map((_, i) => ({ role: "toolResult", toolName: "write", toolCallId: `w${i}`, isError: i === 4, content: [] })),
  ...Array.from({ length: 14 }, (_, n) => ({ role: "toolResult", toolName: `call${n}`, toolCallId: `read${n}`,
    content: [{ type: "text", text: "not a public log" }] }))];
  const start = actions.length;
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    assert.match(frame().context ?? "", /^Edit done · \/fixture$/);
    emit({ type: "draft", key, text: "in progress" });
    await tool("projects");
    assert.match(text(), /CUELO test/);
    await tool("sessionInfo");
    assert.match(text(), /Session info/);
    await tool("log");
    assert.match(text(), /call13/);
    assert.doesNotMatch(text(), /not a public log|hidden notes|private draft/);
    await tool("panel:next");
    assert.doesNotMatch(text(), /call13/);
    assert.match(text(), /call0/);
    await tool("panel:previous");
    assert.match(text(), /call13/);
    await tool("preview");
    assert.match(text(), /done.md/);
    assert.doesNotMatch(JSON.stringify([frame().tools, frame().inspector]), /\.env|credentials|outside\.ts|failed\.ts|fixture\/done|accessToken|privateKey|dependency\.ts/);
    const open = frame().tools.find(item => item.id.startsWith("change:"))!.id;
    await tool("change:0:888");
    await tool("preview:/fixture/.env");
    assert.equal(changes.length, 0);
    await tool(open);
    await tick();
    assert.match(text(), /Preview unavailable/);
    assert.equal(changes[0].searchParams.get("path"), "/fixture/done.md");
    patch = Promise.resolve(Response.json({ supported: true, patch: "@@ -1 +1 @@\n-old\n+API_KEY=private-value" }));
    await tool("panel:retry");
    await tick();
    assert.match(text(), /Preview unavailable/);
    assert.doesNotMatch(text(), /private-value/);
    let release!: (response: Response) => void;
    patch = new Promise(done => { release = done; });
    await tool("panel:retry");
    assert.match(text(), /Loading changes/);
    await tool("panel:back");
    release(Response.json({ supported: true, patch: "@@ -1 +1 @@\n+obsolete" }));
    await tick();
    assert.doesNotMatch(text(), /obsolete/);
    assert.match(text(), /Changes this turn/);
    patch = Promise.resolve(Response.json({ supported: true,
      patch: "diff --git a/internal b/internal\n@@ -1 +1,40 @@\n" + Array.from({ length: 40 }, (_, i) => `+visible line ${i}`).join("\n") }));
    await tool(open);
    await tick();
    assert.equal(frame().inspector?.[0].block?.kind, "diff");
    assert.match(text(), /visible line 0/);
    assert.doesNotMatch(text(), /visible line 39|diff --git/);
    await tool("panel:next");
    assert.match(text(), /visible line 39/);
    assert.equal(getDraft(session.id)?.value, "in progress");
    assert.equal(actions.slice(start).some(item => item.startsWith("tool:")), false);
    const selected = frame().tools.find(item => item.id.startsWith("full:file:"))!.id;
    await tool(selected);
    assert.equal(actions.at(-1), "tool:openFile");
    await tool("panel:back");
    const count = actions.length;
    await tool(selected);
    assert.equal(actions.length, count);
    await tool("files");
    assert.equal(actions.at(-1), "tool:files");
    await tool("process");
    assert.equal(actions.at(-1), "tool:process");
    await tool("full:sessionInfo");
    assert.equal(actions.at(-1), "tool:sessionInfo");
  } finally {
    activityRows = [];
    patch = undefined;
    await settle(() => root.unmount());
    clearDraft(session.id);
    document.body.replaceChildren();
  }
});

test("Rune appearance selections use the existing reversible local stores and leave specialist settings explicit", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const tool = (id: string) => settle(() => emit({ type: "tool", key, id }));
  const choices = () => controller.frame.tools.filter(item => item.group === "settings");
  try {
    await settle(() => root.render(<Harness advanced={false} />));
    await tick();
    const prior = choices().find(item => item.id.startsWith("theme:") && item.chosen)!;
    const language = choices().find(item => item.id.startsWith("locale:") && item.chosen)!;
    const next = choices().find(item => item.id.startsWith("locale:") && !item.chosen)!;
    const graphite = choices().find(item => item.id.startsWith("graphite:"))!;
    const start = actions.length;
    await tool("theme:dark");
    assert.equal(localStorage.getItem("pi-theme"), "dark");
    assert.equal(choices().find(item => item.id === "theme:dark")?.chosen, true);
    await tool(graphite.id);
    const changed = choices().find(item => item.id.startsWith("graphite:"))!;
    assert.notEqual(changed.chosen, graphite.chosen);
    await tool(changed.id);
    await tool(next.id);
    assert.equal(document.documentElement.lang, next.id.slice(7));
    await tool(language.id);
    await tool(prior.id);
    assert.equal(choices().find(item => item.id === prior.id)?.chosen, true);
    assert.equal(actions.slice(start).some(item => item.startsWith("tool:")), false);
    await tool("full:settings");
    assert.equal(actions.at(-1), "tool:settings");
  } finally {
    await settle(() => root.unmount());
    document.body.replaceChildren();
  }
});

test("restart instructions remain readable while only human requests enter question navigation", () => {
  const notice = `${UPDATE_FAILURE_HEADLINE}\nrequestId=r stageHash=h\n${UPDATE_FAILURE_LAST_LINE}`;
  const { rows } = conversation([
    { role: "user", content: [{ type: "text", text: INTERRUPT_RESUME_MESSAGE }] },
    { role: "user", content: notice },
    { role: "user", content: `${notice}\nStop now` },
    { role: "user", content: "[자동 재개] 직접 적은 내용" },
    { role: "user", content: [{ type: "text", text: INTERRUPT_RESUME_MESSAGE },
      { type: "image", source: { type: "url", url: "test.png" } }] },
  ], ["resume", "failed", "reply", "typed", "image"], false, false, false, false);
  assert.deepEqual(rows.map(row => row.role), ["system", "system", "user", "user", "user"]);
  assert.equal(rows[0].text, INTERRUPT_RESUME_MESSAGE);
  assert.ok(rows[0].foldPreview);
  assert.equal(rows[1].foldPreview, undefined);
  assert.equal(rows[2].text, `${notice}\nStop now`);
  assert.equal(rows[4].detail, "image:0");
  const frame = { title: "CUELO", active: "one", sessions: [], tools: [], messages: rows };
  const encode = studioEncoder();
  encode(frame);
  const update = JSON.parse(encode({ ...frame, messages: [{ ...rows[0], foldPreview: "수정" }, ...rows.slice(1)] }));
  assert.equal(update.messages[0].foldPreview, "수정");
});

test("question labels follow the typed request without changing copied text or retaining an obsolete label", () => {
  const text = `${SUPER_MODE_HEADER}\n\n+persistent\n\nReview index.ts`;
  const document = composeDocumentPrompt("Read this", [{ name: "notes.txt", mimeType: "text/plain", size: 7, text: "private" }]);
  const { rows } = conversation([
    { role: "user", content: text, timestamp: 1 },
    { role: "user", content: document, timestamp: 2 },
    { role: "user", content: "[자율 진행] personal note", timestamp: 3 },
  ], ["one", "two", "three"], false, false, false, false);
  assert.equal(rows[0].questionPreview, "Review index.ts");
  assert.equal(rows[0].text, "+persistent\n\nReview index.ts");
  assert.equal(rows[1].questionPreview, "Read this");
  assert.equal(rows[1].text, "Read this\n\nAttached: notes.txt");
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.equal(rows[2].text, "[자율 진행] personal note");
  const frame = { title: "CUELO", active: "one", sessions: [], tools: [], messages: rows };
  const encode = studioEncoder();
  encode(frame);
  const update = JSON.parse(encode({ ...frame, messages: [rows[0], { ...rows[1], questionPreview: "Revised" }, rows[2]] }));
  assert.equal(update.keepMessages, 1);
  assert.equal(update.messages[0].questionPreview, "Revised");
});

test("provider errors remain actionable; only successful file writes appear as previews; project aliases do not merge paths", () => {
  const error = conversation([{ role: "assistant", model: "demo", provider: "qa", stopReason: "error", content: [],
    errorMessage: "400 QA-400 token=private-value user@example.org" }], ["fail"], false, false, false, false);
  assert.match(error.rows[0].text, /400 QA-400/);
  assert.doesNotMatch(error.rows[0].text, /private-value|user@example/);
  const activity = turnActivity([
    { role: "assistant", provider: "qa", model: "demo", content: [
      { type: "toolCall", toolName: "write", toolCallId: "1", input: { path: "done.md", content: "private data" } },
      { type: "toolCall", toolName: "write", toolCallId: "2", input: { path: "failed.md" } },
    ] },
    { role: "toolResult", toolCallId: "1", toolName: "write", content: [] },
    { role: "toolResult", toolCallId: "2", toolName: "write", isError: true, content: [] },
  ], session.cwd, false);
  assert.deepEqual(activity.files, ["/fixture/done.md"]);
  assert.equal(activity.log[0].value, "Failed");
  assert.doesNotMatch(JSON.stringify(activity), /private data/);
  const launched = turnActivity([
    { role: "toolResult", toolCallId: "bg", toolName: "bash", details: { exitCode: 0, backgroundJobs: [{ observeOnly: true, label: "private data" }] }, content: [] },
  ], session.cwd, false);
  assert.equal(launched.log[0].value, "Backgrounded");
  assert.doesNotMatch(JSON.stringify(launched), /private data/);
  const rows = sessionRows([{ ...session, cwd: "/one/dir" }, { ...session, id: "two", cwd: "/two/dir" }], {
    runningSessionIds: new Set(), waitingSessionIds: new Set(), pinnedSessionIds: new Set(), unreadSessionIds: new Set(),
  }, new Map());
  assert.equal(rows[0].project, rows[1].project);
  assert.notEqual(rows[0].projectKey, rows[1].projectKey);
});

const initialNavigation = { requestedCwd: null, sessionId: null };
function Launcher() {
  const [refreshKey, setRefreshKey] = useState(0);
  const [advanced, setAdvanced] = useState(false);
  const input = useRef<ChatInputHandle>(null);
  const record = () => { actions.push("navigation"); };
  const nav = useSessionNavigation({ initialNavigation, refreshKey, setRefreshKey, isCompactWorkspace: false, setCompactDrawerOpen: record,
    requestComposerFocus: record, setActiveTopPanel: record, dispatchWorkspaceLayout: record, selectFileProject: record });
  const { primary } = usePaneChannels(nav.sessionKey, null);
  const pane = { session: nav.selectedSession, newSessionCwd: nav.newSessionCwd, source: primary, chatInputRef: input };
  return <>
    {(pane.session || pane.newSessionCwd) && <SessionOwner key={nav.sessionKey} {...pane} onSessionCreated={nav.handleSessionCreated} />}
    {advanced ? <>
      <button id="back" onClick={() => setAdvanced(false)}>Back</button>
      <ChatWindow {...pane} />
    </> : <Probe source={primary} input={input} options={{
      session: nav.selectedSession, pending: nav.pendingSession, draftCwd: nav.newSessionCwd, activeCwd: nav.activeCwd,
      onCwdChange: nav.handleCwdChange, onNew: nav.handleNewSession, onOpen: nav.handleSelectSession, onBack: nav.showInbox,
      onTool: id => { primary.requestModelPicker(id === "pickModel"); setAdvanced(true); },
    }} />}
  </>;
}

test("scratch launch cancels on navigation, shares the selected model with the new SDK session and promotes edits made during submit", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  setLastOpenSession(session.cwd, session.id);
  try {
    await settle(() => root.render(<I18nProvider><Launcher /></I18nProvider>));
    await tick();
    assert.equal(controller.frame.active, null);
    const stale = controller.onAction;
    let abandon!: () => void;
    scratch = new Promise(done => { abandon = done; });
    await settle(() => {
      emit({ type: "new", key: "" });
      emit({ type: "new", key: "" });
    });
    assert.equal(requests, 1);
    await settle(() => emit({ type: "open", key }));
    await tick();
    await settle(() => abandon());
    scratch = undefined;
    assert.equal(controller.frame.active, key);
    await settle(() => stale({ type: "open", key: "session:other" }));
    assert.equal(controller.frame.active, key);
    await settle(() => emit({ type: "back", key }));
    assert.equal(controller.frame.active, null);
    await settle(() => root.render(<I18nProvider><Launcher key="fresh" /></I18nProvider>));
    await settle(() => emit({ type: "new", key: "" }));
    await tick();
    const draft = String(controller.frame.active);
    assert.match(draft, /^draft:/);
    assert.equal(requests, 2);
    assert.equal(controller.frame.canSend, true);
    await settle(() => {
      emit({ type: "draft", key: draft, text: "first" });
      emit({ type: "tool", key: draft, id: "pickModel" });
    });
    const option = [...document.querySelectorAll("button")].find(button => button.textContent.trim() === "Alternate model");
    assert.ok(option, "active picker should open directly");
    await settle(() => option.click());
    await settle(() => document.querySelector<HTMLButtonElement>("#back")!.click());
    assert.equal(controller.frame.model, "second");
    assert.equal(controller.frame.draft, "first");
    const choose = async (group: string, label: string) => {
      const item = controller.frame.tools.find(row => row.group === group && row.label === label);
      assert.ok(item);
      await settle(() => emit({ type: "tool", key: draft, id: item.id }));
    };
    const preset = MAIN_PRESETS[1];
    await choose("presets", preset.alias);
    assert.equal(controller.frame.tools.some(item => item.group === "model" && item.label === "Example"), false);
    assert.equal(controller.frame.tools.some(item => item.id === "role:quick"), false);
    assert.equal(controller.frame.tools.find(item => item.group === "presets" && item.chosen)?.label, preset.alias);
    assert.equal(controller.frame.model, preset.model);
    await choose("thinking", "auto ≤ high");
    assert.match(controller.frame.mode ?? "", /auto ≤ high/);
    let release!: () => void;
    gate = new Promise(done => { release = done; });
    const start = commands.length;
    await settle(async () => {
      const post = emit({ type: "send", key: draft, text: "first", ticket: "promote", queue: false });
      emit({ type: "draft", key: draft, text: "second draft" });
      release();
      assert.deepEqual(await post, { ticket: "promote", ok: true });
    });
    gate = undefined;
    await tick();
    assert.equal(controller.frame.active, "session:created");
    assert.equal(controller.frame.draft, "second draft");
    assert.equal(getDraft(`new:${session.cwd}`), null);
    assert.equal(getDraft("created")?.value, "second draft");
    const posted = commands.slice(start);
    assert.equal(posted[0].type, "ensure_session");
    assert.equal(posted[0].cwd, session.cwd);
    assert.equal(posted[0].modelId, preset.model);
    assert.equal(posted[0].provider, preset.provider);
    assert.equal(posted[0].oauthPosition, preset.oauthPosition);
    assert.equal(posted[0].thinkingLevel, "auto");
    assert.deepEqual(posted[1], { type: "set_thinking_ceiling", ceiling: "high" });
    assert.ok(posted[0].createRequestId);
    assert.deepEqual(posted.filter(item => item.type === "prompt"), [{ type: "prompt", message: "first" }]);
    const staleSend = await emit({ type: "send", key: draft, text: "old", ticket: "stale", queue: false });
    assert.equal(staleSend?.ok, false);
    assert.equal(staleSend?.ticket, "stale");
  } finally {
    await settle(() => root.unmount());
    clearDraft("created");
    clearDraft(`new:${session.cwd}`);
    document.body.replaceChildren();
  }
  assert.equal(streams.size, 0);
});

test("AppShell restores a session URL and shares one owner through workspace recovery and return", async () => {
  const { SearchParamsContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime");
  const { default: Home } = await import("@/app/page");
  // happy-dom has no FontFaceSet. The workspace measures inspector glyphs once fonts settle.
  Object.defineProperty(document, "fonts", { value: { ready: Promise.resolve() }, configurable: true });
  const base = document.head.appendChild(document.createElement("base"));
  base.href = "about:blank";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    clearDraft(session.id);
    await settle(() => root.render(<SearchParamsContext.Provider value={new URLSearchParams({ session: session.id })}>
      <Home />
    </SearchParamsContext.Provider>));
    await tick();
    assert.ok(document.querySelector(".studio-start[role=alert]"));
    assert.equal(document.querySelector(".workspace-shell"), null);
    assert.equal(streams.size, 1);
    const [entries] = streams;
    assert.match(entries.url, /studio-test\/events\?entries=1/);
    await settle(() => document.querySelector<HTMLButtonElement>(".studio-start button:last-child")!.click());
    // Wait for the on-demand transcript mount rather than counting timer turns.
    const deadline = performance.now() + 1500;
    while (!document.querySelector(".chat-composer-textarea") && performance.now() < deadline) await tick();
    assert.equal(document.querySelector(".studio-island"), null);
    assert.match(document.querySelector(".workspace-shell")?.textContent ?? "", /prior/);
    const field = document.querySelector<HTMLTextAreaElement>(".chat-composer-textarea");
    assert.ok(field);
    await settle(() => typeInto(field, "preserve across renderers"));
    assert.equal(getDraft(session.id)?.value, "preserve across renderers");
    await settle(() => document.querySelector<HTMLButtonElement>(".studio-return button")!.click());
    await tick();
    assert.ok(document.querySelector(".studio-island"));
    assert.equal(document.querySelector(".workspace-shell"), null);
    assert.equal(getDraft(session.id)?.value, "preserve across renderers");
    assert.equal(streams.size, 1);
    assert.ok(streams.has(entries), "opening the workspace must not reconnect the transcript");
  } finally {
    await settle(() => root.unmount());
    document.body.replaceChildren();
    base.remove();
    Reflect.deleteProperty(document, "fonts");
  }
  assert.equal(streams.size, 0);
});
