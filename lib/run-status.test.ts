import assert from "node:assert/strict";
import test from "node:test";
import { readOpenRequest } from "./answer-status/open-request";
import { collectTurnBlocks } from "./answer-status/turn-summary";
import { formatElapsed, isTurnRunning, latestToolCallId, readRunActivity, readTurnProgress, type RunActivityInput } from "./run-status";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, ToolCallContent, ToolResultMessage } from "./types";

const call = (toolCallId: string, toolName: string, input: Record<string, unknown> = {}): ToolCallContent => ({ type: "toolCall", toolCallId, toolName, input });
const assistant = (timestamp: number, ...content: AssistantContentBlock[]) => ({ role: "assistant", model: "m", provider: "p", timestamp, content }) as AssistantMessage;
const result = (toolCallId: string, toolName: string): ToolResultMessage => ({ role: "toolResult", toolCallId, toolName, isError: false, content: [{ type: "text", text: "ok" }] });
const user = (timestamp: number): AgentMessage => ({ role: "user", content: "work", timestamp });
const running = (...names: string[]): RunActivityInput["phase"] => ({ kind: "running_tools", tools: names.map((name, id) => ({ id: `${id}`, name, args: {} })) });

const read = (input: Partial<RunActivityInput>) => readRunActivity({
  agentRunning: true, bashRunning: false, isCompacting: false, compactionReason: null, questionOpen: false, retrying: false,
  activeSubagents: 0, phase: { kind: "waiting_model" }, streaming: null, messages: [], toolResults: new Map(), ...input,
});

test("an idle session has no activity, whatever is left on screen", () => {
  assert.equal(read({ agentRunning: false, phase: null }), null);
  assert.equal(read({ agentRunning: false, phase: null, questionOpen: true, messages: [assistant(1, call("a", "bash"))] }), null);
});

test("names the action in progress", () => {
  assert.deepEqual(read({ phase: running("bash", "read") }), { kind: "tools", names: ["bash", "read"] });
  assert.deepEqual(read({ phase: null, streaming: [{ type: "thinking", thinking: "…" }] }), { kind: "thinking" });
  assert.deepEqual(read({ phase: null, streaming: [{ type: "thinking", thinking: "…" }, { type: "text", text: "답" }] }), { kind: "answering" });
  assert.deepEqual(read({ phase: null, streaming: [call("a", "write")] }), { kind: "preparing", name: "write" });
  assert.deepEqual(read({ phase: { kind: "running_command" } }), { kind: "command" });
  assert.deepEqual(read({}), { kind: "waitingModel" });
  assert.deepEqual(read({ retrying: true }), { kind: "retrying" });
  const answered = { ...assistant(2, { type: "text", text: "끝" }), stopReason: "stop" } as AssistantMessage;
  assert.deepEqual(read({ messages: [user(1), answered] }), { kind: "finishing" });
  assert.deepEqual(read({ messages: [user(1), answered, user(3)] }), { kind: "waitingModel" });
});

test("says finishing only for an answer that completed the run", () => {
  const text = { type: "text" as const, text: "끝" };
  const ended = (ending: Partial<AssistantMessage>, ...content: AssistantContentBlock[]) => ({ ...assistant(2, ...content), ...ending }) as AssistantMessage;
  const paused = ended({ stopReason: "stop", stopDetails: { type: "pause_turn" } } as Partial<AssistantMessage>, text);
  for (const unfinished of [paused, ended({}, text)]) {
    assert.deepEqual(read({ messages: [user(1), unfinished] }), { kind: "waitingModel" });
  }
  for (const ending of [{ stopReason: "stop", errorMessage: "broke" }, { stopReason: "length" }, { stopReason: "error" }] as const) {
    const messages = [user(1), ended(ending, text)];
    assert.deepEqual(read({ messages }), { kind: "failed" });
    // What the run does next takes the line over the failure.
    assert.deepEqual(read({ messages, retrying: true }), { kind: "retrying" });
    assert.deepEqual(read({ messages, isCompacting: true }), { kind: "compacting", reason: null });
    assert.deepEqual(read({ messages, phase: running("bash") }), { kind: "tools", names: ["bash"] });
    assert.deepEqual(read({ messages, phase: null, streaming: [text] }), { kind: "answering" });
    assert.deepEqual(read({ messages: [...messages, user(3)] }), { kind: "waitingModel" });
  }
  // Cursor runs its tools inside the answer and their results follow it.
  const ranTools = [user(1), ended({ stopReason: "stop" }, call("a", "bash"), text), result("a", "bash")];
  const toolResults = new Map([["a", result("a", "bash")]]);
  assert.deepEqual(read({ messages: ranTools, toolResults }), { kind: "finishing" });
  assert.deepEqual(read({ messages: ranTools, toolResults, retrying: true }), { kind: "retrying" });
  assert.deepEqual(read({ messages: ranTools.slice(0, 2) }), { kind: "tools", names: ["bash"] });
  // A call without a closing answer still has to be followed up.
  assert.deepEqual(read({ messages: [user(1), ended({ stopReason: "stop" }, text, call("a", "bash")), result("a", "bash")], toolResults }), { kind: "waitingModel" });
});

test("a shell command or compaction started beside running subagents is not the earlier request", () => {
  const idle = { agentRunning: false, bashRunning: false, isCompacting: false, activeSubagents: 1 };
  assert.equal(isTurnRunning(idle), true);
  assert.equal(isTurnRunning({ ...idle, bashRunning: true }), false);
  assert.equal(isTurnRunning({ ...idle, isCompacting: true }), false);
  assert.equal(isTurnRunning({ ...idle, agentRunning: true, isCompacting: true }), true);
});

test("a question and a compaction take the line over the tool they interrupt", () => {
  assert.deepEqual(read({ phase: running("bash"), questionOpen: true }), { kind: "question" });
  assert.deepEqual(read({ phase: running("ask") }), { kind: "question" });
  assert.deepEqual(read({ phase: running("bash"), isCompacting: true, compactionReason: "threshold" }), { kind: "compacting", reason: "threshold" });
  assert.deepEqual(read({ agentRunning: false, phase: null, isCompacting: true }), { kind: "compacting", reason: null });
});

test("subagents show while the main turn waits for them and after it ended", () => {
  assert.deepEqual(read({ phase: running("wait"), activeSubagents: 2 }), { kind: "subagents", count: 2 });
  assert.deepEqual(read({ phase: running("wait") }), { kind: "tools", names: ["wait"] });
  assert.deepEqual(read({ phase: running("task", "bash"), activeSubagents: 2 }), { kind: "tools", names: ["task", "bash"] });
  assert.deepEqual(read({ agentRunning: false, phase: null, activeSubagents: 1 }), { kind: "subagents", count: 1 });
  assert.deepEqual(read({ agentRunning: false, phase: null, bashRunning: true }), { kind: "command" });
});

test("a view reloaded in the middle of a tool names it from the transcript", () => {
  const messages = [user(1), assistant(2, call("a", "read"), call("b", "bash")), result("a", "read")];
  assert.deepEqual(read({ messages, toolResults: new Map([["a", result("a", "read")]]) }), { kind: "tools", names: ["bash"] });
  // An unanswered call of an earlier, stopped answer is not running now.
  assert.deepEqual(read({ messages: [...messages, user(5)] }), { kind: "waitingModel" });
});

test("counts the request, and keeps its start and totals across a compaction", () => {
  const write = (id: string, path: string) => call(id, "write", { path, content: "x" });
  const hidden: AgentMessage[] = [user(1_000), assistant(2_000, write("a", "/repo/a.ts"), call("b", "read", { path: "/repo/a.ts" })), result("a", "write"), result("b", "read")];
  const shown: AgentMessage[] = [assistant(9_000, write("c", "/repo/a.ts"), write("d", "/repo/d.ts")), result("c", "write"), result("d", "write")];
  const files = [{ filePath: "/repo/a.ts" }, { filePath: "/repo/d.ts" }];

  const all = [...hidden, ...shown];
  assert.deepEqual(readTurnProgress(all, 0, collectTurnBlocks(all, 1, all.length), files, null), { startedAt: 1_000, toolCalls: 4, files: 2 });

  const items = (messages: AgentMessage[], prefix: string) => messages.map((message, idx) => ({ message, entryId: `${prefix}${idx}` }));
  const evidence = readOpenRequest(items(hidden, "h"), items(shown, "s"), "/repo");
  assert.ok(evidence);
  const blocks = collectTurnBlocks(shown, 0, shown.length);
  assert.deepEqual(readTurnProgress(shown, -1, blocks, files, evidence), { startedAt: 1_000, toolCalls: 4, files: 2 });
  // The next request opened on screen: nothing of the compacted one counts.
  const next = [...shown, user(20_000)];
  assert.deepEqual(readTurnProgress(next, 3, [], [], evidence), { startedAt: 20_000, toolCalls: 0, files: 0 });
});

test("opens the log at the running call, else the newest one", () => {
  const blocks = [call("a", "read"), call("b", "bash")];
  assert.equal(latestToolCallId(running("bash", "read"), undefined, blocks), "1");
  assert.equal(latestToolCallId(null, [call("c", "edit")], blocks), "c");
  assert.equal(latestToolCallId(null, undefined, blocks), "b");
  assert.equal(latestToolCallId(null, undefined, []), null);
});

test("formats elapsed time as a clock", () => {
  assert.deepEqual([-500, 7_900, 192_000, 3_725_000].map(formatElapsed), ["0:00", "0:07", "3:12", "1:02:05"]);
});
