import assert from "node:assert/strict";
import test from "node:test";
import { createMessageUpdateCoalescer, toToolProgressEvent } from "../../../lib/rpc-manager";

type AgentEvent = Parameters<typeof toToolProgressEvent>[0];


test("agent SSE coalesces cumulative message updates and flushes before ordered events", async () => {
  const emitted: AgentEvent[] = [];
  const coalescer = createMessageUpdateCoalescer((event) => emitted.push(event));

  coalescer.push({ type: "message_update", message: { id: "first" } });
  coalescer.push({ type: "message_update", message: { id: "latest" } });
  assert.deepEqual(emitted, []);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(emitted, [{ type: "message_update", message: { id: "latest" } }]);

  coalescer.push({ type: "message_update", message: { id: "before-end" } });
  coalescer.push({ type: "message_end", message: { id: "complete" } });
  assert.deepEqual(emitted.slice(1), [
    { type: "message_update", message: { id: "before-end" } },
    { type: "message_end", message: { id: "complete" } },
  ]);

  coalescer.push({ type: "message_update", message: { id: "dropped" } });
  coalescer.close();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(emitted.length, 3);
});

test("agent SSE holds only the newest updates while the client is behind, and never holds ordered events", async () => {
  const emitted: AgentEvent[] = [];
  let backlogged = true;
  const coalescer = createMessageUpdateCoalescer((event) => emitted.push(event), undefined, () => backlogged);
  const update = (id: string): AgentEvent => ({ type: "message_update", message: { id } });

  coalescer.push(update("stale"));
  await new Promise((resolve) => setTimeout(resolve, 80));
  coalescer.push(update("newest"));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(emitted, []);
  backlogged = false;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(emitted, [update("newest")]);

  backlogged = true;
  coalescer.push(update("before-end"));
  coalescer.push({ type: "message_end" });
  assert.deepEqual(emitted.slice(1), [update("before-end"), { type: "message_end" }]);
  coalescer.push(update("closed"));
  coalescer.close();
  backlogged = false;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(emitted.length, 3);
});


test("tool progress reaches the client as one compact line without args or cumulative output", () => {
  const output = Array.from({ length: 2000 }, (_, index) => `line ${index}`).join("\n");
  assert.deepEqual(
    toToolProgressEvent({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", args: { command: "x".repeat(10_000) }, partialResult: { content: [{ type: "text", text: `${output}\n\n` }], details: { output } } }),
    { type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", text: "line 1999" },
  );
  const blocks = [
    { type: "text", text: "first\r\n   last line  \r\n \n" },
    { type: "image", data: "not progress" },
    { type: "text", text: "\t\n  " },
  ];
  assert.equal(toToolProgressEvent({ type: "tool_execution_update", toolCallId: "c", partialResult: { content: blocks } })?.text, "last line");
  const long = toToolProgressEvent({ type: "tool_execution_update", toolCallId: "call-2", toolName: "cross_review", partialResult: { content: [{ type: "text", text: "w".repeat(1000) }] } });
  const longText = long?.text;
  if (typeof longText !== "string") assert.fail("tool progress carries text");
  assert.equal(longText.length, 240);
  // A terminal-card update carries only details: nothing to show, so nothing is sent.
  assert.equal(toToolProgressEvent({ type: "tool_execution_update", toolCallId: "call-3", toolName: "bash", partialResult: { content: [], details: { terminalId: "t" } } }), null);
});

test("agent SSE keeps only the latest progress per tool and flushes it before the tool's end", () => {
  const emitted: AgentEvent[] = [];
  const coalescer = createMessageUpdateCoalescer((event) => emitted.push(event));
  const progress = (toolCallId: string, text: string): AgentEvent => ({ type: "tool_execution_update", toolCallId, toolName: "cross_review", text });

  coalescer.push(progress("a", "a waiting"));
  coalescer.push(progress("b", "b waiting"));
  coalescer.push(progress("a", "a answered"));
  assert.deepEqual(emitted, []);
  coalescer.flush();
  assert.deepEqual(emitted, [progress("b", "b waiting"), progress("a", "a answered")]);

  coalescer.push(progress("b", "b timed out"));
  coalescer.push({ type: "tool_execution_end", toolCallId: "b" });
  assert.deepEqual(emitted.slice(2), [progress("b", "b timed out"), { type: "tool_execution_end", toolCallId: "b" }]);

  coalescer.push(progress("a", "dropped"));
  coalescer.close();
  coalescer.flush();
  assert.equal(emitted.length, 4);
});


