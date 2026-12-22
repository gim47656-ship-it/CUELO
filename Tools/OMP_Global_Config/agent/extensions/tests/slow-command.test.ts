import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createSlowCommand } from "../slow-command";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

function harness(kind = "main", model = "claude-opus-5-6") {
  const handlers: Record<string, Handler[]> = {};
  const sent: unknown[] = [];
  let clock = 0;
  createSlowCommand(() => clock)({
    on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
    sendMessage: (_message: unknown, options: unknown) => { sent.push(options); },
  } as unknown as ExtensionAPI);
  const ctx = { agent: { kind }, model: { id: model }, isIdle: () => false, sessionManager: { getSessionId: () => "s" } };
  const emit = (name: string, event = {}) => { for (const handler of handlers[name] ?? []) handler(event, ctx); };
  emit("session_start");
  emit("agent_start");
  let id = 0;
  return {
    sent,
    emit,
    tick(seconds: number) { clock += seconds * 1000; },
    run(seconds: number, toolName = "bash") {
      const toolCallId = `t${id++}`;
      emit("tool_call", { toolName, toolCallId });
      clock += seconds * 1000;
      emit("tool_result", { toolName, toolCallId });
    },
  };
}

test("a slow command reminds at its own result, at most once a minute", () => {
  const h = harness();
  h.run(15);
  expect(h.sent).toEqual([]);
  h.run(16);
  expect(h.sent).toEqual([{ deliverAs: "aside" }]);
  h.run(30);
  expect(h.sent).toHaveLength(1);
  h.run(31);
  expect(h.sent).toHaveLength(2);
});

test("reminders held behind a running wait arrive as one", () => {
  const h = harness();
  for (const [toolCallId, toolName] of [["w", "wait"], ["a", "bash"], ["b", "bash"]]) h.emit("tool_call", { toolCallId, toolName });
  h.tick(16);
  h.emit("tool_result", { toolCallId: "a", toolName: "bash" });
  h.tick(64);
  h.emit("tool_result", { toolCallId: "b", toolName: "bash" });
  expect(h.sent).toEqual([]);
  h.tick(10);
  h.emit("tool_result", { toolCallId: "w", toolName: "wait" });
  expect(h.sent).toEqual([{ deliverAs: "aside" }]);
});

test("waits, Makers and other models are left alone", () => {
  const wait = harness();
  wait.run(300, "wait");
  const maker = harness("sub");
  maker.run(300);
  const other = harness("main", "gpt-6.3-astra");
  other.run(300);
  expect([wait.sent, maker.sent, other.sent]).toEqual([[], [], []]);
});
