import { expect, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { supportsCodexPersistent } from "@oh-my-pi/pi-catalog/model-thinking";
import { applyModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-patch";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildResponsesDeltaInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { prepareSuperModeSubmission } from "../../../../../components/chat-input/super-mode";
import superPersistent from "../super-persistent";

const marked = prepareSuperModeSubmission("+persistent\n완료 조건까지 검증", true).message;
const model = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.3-astra" };
const direct = { provider: "openai", api: "openai-responses", id: model.id, baseUrl: "https://api.openai.com/v1" };
const apiRequest = prepareSuperModeSubmission("verify", true, "openai").message;
const base = { model: model.id, input: [], reasoning: { effort: "high", summary: "auto" }, tools: [{ type: "function", name: "read" }] };

// The public mirror omits the installed model overrides.
const profile = new URL("../../models.yml", import.meta.url);
test.skipIf(!existsSync(profile))("Astra profile preserves one-turn Persistent without overriding a provider denial", async () => {
  const astra = getBundledModel("openai-codex", model.id);
  const { providers } = Bun.YAML.parse(await Bun.file(profile).text());
  const override = providers[astra.provider].modelOverrides[astra.id];
  const configured = applyModelOverride(astra, override);
  expect(configured.contextWindow).toBe(500_000);
  expect(supportsCodexPersistent(configured)).toBe(true);
  expect(configured.thinking?.effortMap?.persistent).toBe("disabled");
  const denied = applyModelOverride({ ...astra, supportsPersistentThinking: false }, override);
  expect(supportsCodexPersistent(denied)).toBe(false);
  expect(denied.thinking?.efforts).not.toContain("persistent");
});

function harness(kind = "main", selected = model) {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  const notices: string[] = [];
  const ctx = { agent: { kind }, model: selected, ui: { notify: (text: string) => notices.push(text) } };
  superPersistent({ on(name: string, handler: Handler) { handlers.set(name, handler); } } as ExtensionAPI);
  const emit = (name: string, event = {}) => handlers.get(name)!(event, ctx);
  return { emit, notices, start(text = marked, source = "rpc") {
    emit("input", { text, source });
    emit("before_agent_start", { prompt: text, reason: "prompt" });
  }, request(fields = {}) { return emit("before_provider_request", { payload: { ...base, ...fields } }); },
  send(fields = {}) {
    const payload = this.request(fields);
    if (payload) handlers.get("message_end")?.({ message: { role: "assistant", stopReason: "toolUse" } }, ctx);
    return payload;
  } };
}

test("the direct API extension leaves Codex requests untouched with or without a clock", () => {
  const h = harness();
  h.start();
  expect(h.send()).toBeUndefined();
  expect(h.send({ tools: [{ type: "clock" }] })).toBeUndefined();
  expect(h.notices).toEqual([]);
});

const hosted = { tools: [...base.tools, { type: "clock" }] };

test("direct Astra Super Mode opts in for one request including linked tool calls", () => {
  const h = harness("main", direct);
  h.start(apiRequest);
  const expected = { ...base, reasoning: { summary: "auto", experimental: { persistent: { deadline: "24h" } } }, tools: [...base.tools, { type: "clock" }] };
  expect(h.send(hosted)).toEqual(expected);
  const delta = { previous_response_id: "resp_1", input: [{ type: "function_call_output", output: "ok", call_id: "c" }] };
  expect(h.send({ ...delta, tools: expected.tools })).toEqual({ ...expected, ...delta });
  const replay = { input: [{ type: "reasoning_deadline", deadline: new Date(Date.now() + 60000).toISOString() }, ...delta.input] };
  expect(h.send({ ...hosted, ...replay })).toEqual({ ...expected, ...replay });
  expect(base.reasoning.effort).toBe("high");
  expect(base.tools).toHaveLength(1);
  expect(h.send(hosted)).toBeUndefined();
  expect(h.notices).toHaveLength(1);
  expect(h.send({ ...hosted, ...delta })).toBeUndefined();
});

test("direct API rejects partial headers, child runs and mismatched request formats", () => {
  for (const text of [apiRequest.replace("ask", "ASK"), apiRequest.replace("verify", " "),
    apiRequest.replace("+persistent openai", "+persistent openai?")]) {
    const h = harness("main", direct);
    h.start(text);
    expect(h.send(hosted)).toBeUndefined();
  }
  const child = harness("sub", direct);
  child.start(apiRequest);
  expect(child.send(hosted)).toBeUndefined();
  const h = harness("main", direct);
  h.start(apiRequest);
  expect(h.send({ ...hosted, model: "gpt-6-astra" })).toBeUndefined();
  h.start(apiRequest);
  expect(h.send({ ...hosted, truncation: "auto" })).toBeUndefined();
});

test("cancel, new request, session switch and real steering clear the selection", () => {
  for (const event of ["agent_end", "session_shutdown", "session_switch", "input", "message_start"]) {
    const h = harness("main", direct); h.start(apiRequest);
    h.emit("message_start", { message: { role: "user", steering: true, synthetic: true } });
    expect(h.send(hosted)).toHaveProperty("reasoning.experimental.persistent.deadline", "24h");
    h.emit(event, { source: "rpc", text: "next", message: { role: "user", steering: true } });
    expect(h.send({ ...hosted, previous_response_id: "resp_1" })).toBeUndefined();
  }
});

test("a provider failure the session retries by itself keeps the selection; the run's end does not", () => {
  const failed = { message: { role: "assistant", stopReason: "error" } };
  const persistent = ["reasoning.experimental.persistent.deadline", "24h"] as const;
  const h = harness("main", direct);
  h.start(apiRequest);
  expect(h.request(hosted)).toHaveProperty(...persistent);
  h.emit("message_end", failed);
  h.emit("agent_end", { willContinue: true });
  expect(h.send(hosted)).toHaveProperty(...persistent); // Nothing was answered yet, so there is no deadline to carry over.
  const linked = { ...hosted, previous_response_id: "resp_1" };
  expect(h.request(linked)).toHaveProperty(...persistent);
  h.emit("message_end", failed);
  h.emit("agent_end", { willContinue: true });
  expect(h.send(linked)).toHaveProperty(...persistent);
  expect(h.notices).toEqual([]);
  h.emit("agent_end");
  expect(h.send(linked)).toBeUndefined();
  h.start(apiRequest);
  h.send(hosted);
  h.emit("agent_end", { willContinue: true, awaitingAsyncWork: true });
  expect(h.send(linked)).toBeUndefined();
});

test("direct API requires its own explicit selection on the official endpoint", () => {
  for (const text of [marked, prepareSuperModeSubmission(apiRequest, false).message,
    prepareSuperModeSubmission(apiRequest, true).message, prepareSuperModeSubmission("+persistent openai\n\nwork", true).message]) {
    const h = harness("main", direct);
    h.start(text);
    expect(h.send(hosted)).toBeUndefined();
  }
  for (const other of [model, { ...direct, provider: "proxy" }, { ...direct, id: "other" }, { ...direct, api: "openai-completions" },
    ...["", "http://api.openai.com/v1", "https://api.openai.com.example/v1", "https://api.openai.com/v1/proxy"].map(baseUrl => ({ ...direct, baseUrl }))]) {
    const h = harness("main", other);
    h.start(apiRequest);
    expect(h.send()).toBeUndefined();
    expect(h.notices).toHaveLength(1);
  }
  const changed = { ...direct };
  const h = harness("main", changed);
  h.start(apiRequest);
  changed.baseUrl = "https://proxy.example";
  expect(h.send()).toBeUndefined();
  changed.baseUrl = direct.baseUrl;
  expect(h.send()).toBeUndefined();
  h.start(apiRequest);
  expect(h.send(hosted)).toHaveProperty("tools", hosted.tools);
  expect(h.send({ previous_response_id: "resp", input: [{ type: "configuration_update", reasoning: base.reasoning }] })).toBeUndefined();
  h.start(apiRequest);
  expect(h.send()).toHaveProperty("tools", hosted.tools);
  expect(h.send({ previous_response_id: " " })).toBeUndefined();
  h.start(apiRequest);
  expect(h.send({ store: false, include: ["message.output_text.logprobs"] })).toHaveProperty("include", ["message.output_text.logprobs", "reasoning.encrypted_content"]);
  const old = { type: "reasoning_deadline", deadline: new Date(Date.now() + 60000).toISOString() };
  expect(h.send({ input: [old, { role: "user", content: "new task" }] })).toBeUndefined();
  h.start(apiRequest);
  expect(h.send()).toHaveProperty("tools", hosted.tools);
  expect(h.send({ input: [old, { ...old, deadline: "invalid" }] })).toBeUndefined();
  for (const source of ["interactive", "extension"]) {
    h.start(apiRequest, source);
    expect(h.send()).toBeUndefined();
  }
});

test("SDK: direct Responses carries the hosted clock and native deadline; Codex never acquires it", async () => {
  const cwd = process.cwd();
  const loaded = await loadExtensions([import.meta.resolveSync("../super-persistent.ts")], cwd);
  expect(loaded.errors).toEqual([]);
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, SessionManager.inMemory(cwd), {} as never);
  runner.onError(error => { throw new Error(error.error); });
  const capabilities = {
    identity: { class: "gpt" }, input: ["text"], reasoning: true,
    compat: { supportsReasoningSummary: true, supportsReasoningEffort: true, officialEndpoint: true, includeEncryptedReasoning: true },
    thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh", "max"], requiresEffort: true },
  };
  const api = { ...capabilities, ...direct } as Parameters<typeof buildParams>[0];
  const codex = { ...capabilities, ...model } as Parameters<typeof buildTransformedCodexRequestBody>[0];
  let current = api as typeof api | typeof codex;
  runner.initialize(loaded.runtime, { getModel: () => current } as never);
  const start = async (text: string) => {
    await runner.emitInput(text, undefined, "rpc");
    await runner.emitBeforeAgentStart(text, undefined, []);
  };
  const context = (content: string) => ({
    messages: [{ role: "user" as const, content, timestamp: Date.now() }],
    tools: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }],
  });
  const build = (content: string) => buildParams(api, context(content), { reasoning: "high" }, undefined).params;
  const t0 = Date.now();
  try {
    setSystemTime(t0);
    await start(apiRequest);
    const original = build(apiRequest);
    expect(original.reasoning?.effort).toBe("high");
    const initial = await runner.emitBeforeProviderRequest(original, api);
    const expectedTools = [...original.tools!, { type: "clock" }];
    expect(initial).toHaveProperty("tools", expectedTools);
    expect(initial).toHaveProperty("reasoning.experimental.persistent.deadline", "24h");
    expect(initial).not.toHaveProperty("reasoning.effort");
    expect(initial).toHaveProperty("include", ["reasoning.encrypted_content"]);
    expect(original.tools).toHaveLength(1);
    const deadline = { type: "reasoning_deadline", deadline: new Date(t0 + 86_400_000).toISOString(), reason: "activated" };
    const items = [deadline, { type: "clock_call", call_id: "c" }, { type: "clock_call_output", call_id: "c" },
      { type: "function_call", name: "read", arguments: "{}", call_id: "call_1" }];
    const history = context(apiRequest);
    const replay = buildParams(api, { ...history, messages: [...history.messages, {
      role: "assistant", provider: api.provider, api: api.api, model: api.id, timestamp: t0,
      providerPayload: createOpenAIResponsesHistoryPayload(api.provider, items),
      content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }], stopReason: "toolUse",
    } as never, {
      role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: t0,
    }] }, { reasoning: "high" }, undefined).params;
    expect(replay.input).toContainEqual(deadline);
    expect(replay.input).toContainEqual(items[1]);
    expect(replay.input).toContainEqual(items[2]);
    expect(await runner.emitBeforeProviderRequest(replay, api)).toHaveProperty("tools", expectedTools);
    setSystemTime(t0 + 86_399_999);
    const delta = buildResponsesDeltaInput(original, items, replay);
    expect(delta).toMatchObject([{ type: "function_call_output", call_id: "call_1" }]);
    const linked = { ...original, previous_response_id: "resp_1", input: delta };
    expect(await runner.emitBeforeProviderRequest(linked, api)).toHaveProperty("tools", expectedTools);
    setSystemTime(t0 + 86_400_000);
    expect(await runner.emitBeforeProviderRequest(linked, api)).toEqual(linked);
    await start(apiRequest);
    expect(await runner.emitBeforeProviderRequest(original, api)).toHaveProperty("tools", expectedTools);
    await start("ordinary");
    const ordinary = build("ordinary");
    expect(await runner.emitBeforeProviderRequest(ordinary, api)).toEqual(ordinary);
    current = codex;
    await start(marked);
    const wire = await buildTransformedCodexRequestBody(codex, context(marked), { reasoning: "high" });
    expect(wire.tools).toMatchObject([{ type: "function", name: "read" }]);
    expect(await runner.emitBeforeProviderRequest(wire, codex)).toEqual(wire);
  } finally {
    setSystemTime();
    runner.disposeFileFallbacks();
  }
});
