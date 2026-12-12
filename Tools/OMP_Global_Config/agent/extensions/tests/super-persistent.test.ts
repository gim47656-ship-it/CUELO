import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { prepareSuperModeSubmission } from "../../../../../components/chat-input/super-mode";
import superPersistent from "../super-persistent";

const marked = prepareSuperModeSubmission("+persistent\n완료 조건까지 검증", true).message;
const model = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.3-astra" };
const base = { model: model.id, input: [], reasoning: { effort: "high", summary: "auto" }, tools: [{ type: "function", name: "read" }] };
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
  }, send(fields = {}) { return emit("before_provider_request", { payload: { ...base, ...fields } }); } };
}

test("Codex without a hosted clock keeps ordinary reasoning and warns once", () => {
  const h = harness();
  h.start();
  expect(h.send()).toBeUndefined();
  expect(h.send({ previous_response_id: "resp_1" })).toBeUndefined();
  expect(h.notices).toHaveLength(1);
  expect(h.notices[0]).toContain("clock");
  expect(base.reasoning).toEqual({ effort: "high", summary: "auto" });
  expect(base.tools).toEqual([{ type: "function", name: "read" }]);
});

const hosted = { tools: [...base.tools, { type: "clock" }] };

test("Astra Super Mode opts in for one request including linked tool calls", () => {
  const h = harness();
  h.start();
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

test("no opt-in from ordinary, pasted, partial, queued or non-main requests", () => {
  for (const text of ["+persistent\nwork", prepareSuperModeSubmission(marked, false).message, marked.replace("+persistent", "example\n+persistent"), marked.replace("+persistent", "+persistent?"), marked.replace("ask", "ASK"), marked.split("+persistent")[0] + "+persistent\n "]) {
    const h = harness(); h.start(text); expect(h.send(hosted)).toBeUndefined();
  }
  for (const source of ["interactive", "extension"]) {
    const h = harness(); h.start(marked, source); expect(h.send(hosted)).toBeUndefined();
  }
  const child = harness("sub"); child.start(); expect(child.send(hosted)).toBeUndefined();
  const other = harness("main", { ...model, provider: "other" }); other.start(); expect(other.send(hosted)).toBeUndefined();
  const h = harness(); h.start(); expect(h.send({ ...hosted, model: "gpt-6-astra" })).toBeUndefined();
  h.start(); expect(h.send({ ...hosted, truncation: "auto" })).toBeUndefined();
});

test("cancel, new request, session switch and real steering clear the selection", () => {
  for (const event of ["agent_end", "session_shutdown", "session_switch", "input", "message_start"]) {
    const h = harness(); h.start();
    h.emit("message_start", { message: { role: "user", steering: true, synthetic: true } });
    expect(h.send(hosted)).toHaveProperty("reasoning.experimental.persistent.deadline", "24h");
    h.emit(event, { source: "rpc", text: "next", message: { role: "user", steering: true } });
    expect(h.send({ ...hosted, previous_response_id: "resp_1" })).toBeUndefined();
  }
});
