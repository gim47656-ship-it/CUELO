import { describe, expect, test } from "bun:test";
import { buildTranscriptRenderPlan, partitionTranscriptPlan } from "./transcript-plan";
import { planTranscriptTurns, toolRunKind } from "./tool-run-summary";
import type { InterimNotesMode } from "./transcript-display";
import type { AgentMessage, ToolResultMessage } from "./types";

const T0 = 1_000_000;

function user(text: string, at: number): AgentMessage {
  return { role: "user", content: text, timestamp: at } as AgentMessage;
}

function assistant(at: number, content: unknown[], model = "claude-opus-5-5"): AgentMessage {
  return { role: "assistant", provider: "anthropic", model, content, timestamp: at, completedAt: at, stopReason: "stop" } as unknown as AgentMessage;
}

function call(id: string, toolName: string) {
  return { type: "toolCall", toolCallId: id, toolName, input: {} };
}

function text(value: string) {
  return { type: "text", text: value };
}

function result(id: string, at: number, isError = false): AgentMessage {
  return { role: "toolResult", toolCallId: id, content: [], timestamp: at, isError } as AgentMessage;
}

function layoutOf(messages: AgentMessage[], { running = false, interimNotes = "fold" as InterimNotesMode } = {}) {
  const plan = buildTranscriptRenderPlan(messages, { sessionBusy: running });
  const { main, process } = partitionTranscriptPlan(messages, plan);
  const toolResults = new Map<string, ToolResultMessage>();
  for (const message of messages) if (message.role === "toolResult") toolResults.set((message as ToolResultMessage).toolCallId, message as ToolResultMessage);
  return { main, layout: planTranscriptTurns({ messages, main, process, toolResults, running, interimNotes }) };
}

/** 5 tools (find 2, grep 1, read 2) and 3 interim notes before the answer, 11 s in all. */
function fiveToolTurn(start = T0, model2 = "claude-opus-5-5"): AgentMessage[] {
  return [
    user("q", start),
    assistant(start + 1000, [text("먼저 폴더 구조부터 확인할게요."), call("a", "find")]),
    result("a", start + 1500),
    assistant(start + 2000, [text("add를 쓰는 곳을 검색해 볼게요."), call("b", "grep"), call("c", "find")]),
    result("b", start + 2500),
    result("c", start + 3000),
    assistant(start + 4000, [text("두 파일을 읽어 호출 흐름을 확인할게요."), call("d", "read"), call("e", "read")]),
    result("d", start + 4500),
    result("e", start + 5000),
    assistant(start + 11000, [text("add 함수는 src/math.ts에서 두 숫자를 더합니다.")], model2),
  ];
}

describe("planTranscriptTurns", () => {
  test("a plain answer without tools makes no group", () => {
    const { layout } = layoutOf([user("q", T0), assistant(T0 + 3000, [text("answer")])]);
    expect(layout.groups).toHaveLength(0);
    expect([...layout.headerAt]).toEqual([1]);
    expect(layout.footerAt.get(1)).toEqual({ elapsedMs: 3000, endedAt: T0 + 3000 });
  });

  test("5 tools and 3 interim notes fold into one group before the answer", () => {
    const { main, layout } = layoutOf(fiveToolTurn());
    expect(layout.groups).toHaveLength(1);
    const group = layout.groups[0];
    expect(group.toolCount).toBe(5);
    expect(group.kinds).toEqual([{ kind: "fileSearch", count: 2 }, { kind: "codeSearch", count: 1 }, { kind: "fileRead", count: 2 }]);
    expect(group.noteCount).toBe(3);
    expect(group.failedCount).toBe(0);
    expect(group.elapsedMs).toBe(5000);
    const finalPosition = main.length - 1;
    expect(group.foldedPositions).not.toContain(finalPosition);
    expect(group.at).toEqual({ position: finalPosition, place: "before" });
    expect(group.members.map((member) => member.kind)).toEqual(["note", "step", "note", "step", "note", "step"]);
    expect(group.members.every((member) => member.kind !== "step" || member.pinned.length === 0)).toBe(true);
    // One model header: above the line, none on the answer.
    expect(group.header).toBe(true);
    expect(layout.headerAt.size).toBe(0);
    expect(layout.footerAt.get(finalPosition)?.elapsedMs).toBe(11000);
  });

  test("a failed tool call is counted and pinned", () => {
    const messages = fiveToolTurn();
    messages[4] = result("b", T0 + 2500, true);
    const group = layoutOf(messages).layout.groups[0];
    expect(group.failedCount).toBe(1);
    const pinned = group.members.flatMap((member) => (member.kind === "step" ? member.pinned.map((block) => block.toolCallId) : []));
    expect(pinned).toEqual(["b"]);
  });

  test("a question awaiting an answer in a running turn stays pinned", () => {
    const messages = [
      user("q", T0),
      assistant(T0 + 1000, [call("a", "read")]),
      result("a", T0 + 1500),
      assistant(T0 + 2000, [text("어느 쪽으로 할까요?"), call("q1", "ask")]),
    ];
    const { layout } = layoutOf(messages, { running: true });
    const group = layout.groups[0];
    expect(group.running).toBe(true);
    const pinned = group.members.flatMap((member) => (member.kind === "step" ? member.pinned.map((block) => block.toolName) : []));
    expect(pinned).toEqual(["ask"]);
  });

  test("a running turn shows the line after its latest item with the running tool pinned and no footer", () => {
    const messages = fiveToolTurn().slice(0, 8);
    const { main, layout } = layoutOf(messages, { running: true });
    const group = layout.groups[0];
    expect(group.running).toBe(true);
    expect(group.toolCount).toBe(5);
    // Every narration so far is followed by tool calls, so all of it folds.
    expect(group.noteCount).toBe(3);
    expect(group.at).toEqual({ position: main.length - 1, place: "after" });
    const pinned = group.members.flatMap((member) => (member.kind === "step" ? member.pinned.map((block) => block.toolCallId) : []));
    expect(pinned).toEqual(["e"]);
    expect(layout.footerAt.size).toBe(0);
  });

  test("a model change mid-turn shows the header again", () => {
    const { main, layout } = layoutOf(fiveToolTurn(T0, "gpt-5.5"));
    expect(layout.groups[0].header).toBe(true);
    expect([...layout.headerAt]).toEqual([main.length - 1]);
  });

  test("interim notes \"show\" keeps narration in the conversation and groups only tool rows", () => {
    const { main, layout } = layoutOf(fiveToolTurn(), { interimNotes: "show" });
    const group = layout.groups[0];
    expect(group.noteCount).toBe(0);
    expect(layout.folded.size).toBe(0);
    expect(group.members.every((member) => member.kind === "step")).toBe(true);
    expect(group.at).toEqual({ position: main.length - 1, place: "before" });
    // The first narration opens the turn's output, so the header goes there.
    expect(group.header).toBe(false);
    expect([...layout.headerAt]).toEqual([1]);
  });

  test("two consecutive turns each get their own group and header", () => {
    const messages = [...fiveToolTurn(T0), ...fiveToolTurn(T0 + 60_000)];
    const { layout } = layoutOf(messages);
    expect(layout.groups.map((group) => group.turn)).toEqual([0, 10]);
    expect(layout.groups.every((group) => group.header && group.toolCount === 5 && group.noteCount === 3)).toBe(true);
    expect(layout.footerAt.size).toBe(2);
  });

  test("tool names map to the summary kinds", () => {
    expect(["find", "grep", "read", "edit", "write", "bash", "web_search", "task", "todo"].map(toolRunKind))
      .toEqual(["fileSearch", "codeSearch", "fileRead", "edit", "edit", "command", "codeSearch", "delegation", "other"]);
  });
});
