import type { AgentPhase } from "@/hooks/agent-session/types";
import { readTurnSpan } from "./answer-status/turn-summary";
import { countToolCallBlocks } from "./message-display";
import { answerOutcome } from "./run-outcome";
import type { WrittenFile } from "./turn-written-files";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, OpenRequestEvidence, ToolCallContent, ToolResultMessage } from "./types";

/** What a session is doing right now, for the one-line status bar above the composer. */
export type RunActivity =
  | { kind: "question" }
  | { kind: "compacting"; reason: string | null }
  | { kind: "subagents"; count: number }
  | { kind: "tools"; names: string[] }
  /** The model is still writing this call's arguments. */
  | { kind: "preparing"; name: string }
  /** `finishing`, `failed`: the answer completed or failed and the run is settling; no model call is known to be pending. */
  | { kind: "thinking" | "answering" | "command" | "retrying" | "waitingModel" | "finishing" | "failed" };

export interface RunActivityInput {
  agentRunning: boolean;
  /** A shell command the user ran with `!`, or one restored after a reload. */
  bashRunning: boolean;
  isCompacting: boolean;
  compactionReason: string | null;
  /** A blocking question is on screen. */
  questionOpen: boolean;
  retrying: boolean;
  /** Subagents pending or running; they can outlive the turn that started them. */
  activeSubagents: number;
  phase: AgentPhase;
  /** Blocks of the assistant message still streaming. */
  streaming: readonly AssistantContentBlock[] | null;
  messages: readonly AgentMessage[];
  toolResults: ReadonlyMap<string, ToolResultMessage>;
}

const isToolCall = (block: AssistantContentBlock): block is ToolCallContent => block.type === "toolCall";

/** The newest assistant message, unless something other than its own tool results came after it. */
function trailingAnswer(messages: readonly AgentMessage[]): AssistantMessage | null {
  let idx = messages.length - 1;
  while (idx >= 0 && messages[idx].role === "toolResult") idx -= 1;
  const last = messages[idx];
  return last?.role === "assistant" ? last as AssistantMessage : null;
}

/**
 * Whether the bar speaks for a request, so its time and totals apply. A shell command or a compaction the
 * user starts after the answer is its own work, even while that request's subagents are still running.
 */
export function isTurnRunning({ agentRunning, bashRunning, isCompacting, activeSubagents }: Pick<RunActivityInput, "agentRunning" | "bashRunning" | "isCompacting" | "activeSubagents">): boolean {
  return agentRunning || (activeSubagents > 0 && !bashRunning && !isCompacting);
}

/** The action to name in the status bar; null when the session is idle and the bar is gone. */
export function readRunActivity(input: RunActivityInput): RunActivity | null {
  const { agentRunning, bashRunning, isCompacting, activeSubagents, phase } = input;
  if (!agentRunning && !bashRunning && !isCompacting && activeSubagents === 0) return null;
  if (input.questionOpen) return { kind: "question" };
  if (isCompacting) return { kind: "compacting", reason: input.compactionReason };
  if (!agentRunning) return bashRunning ? { kind: "command" } : { kind: "subagents", count: activeSubagents };

  if (phase?.kind === "running_command") return { kind: "command" };
  const block = input.streaming?.at(-1);
  if (block) {
    if (block.type === "toolCall") return { kind: "preparing", name: block.toolName };
    return { kind: block.type === "thinking" ? "thinking" : "answering" };
  }
  // A reloaded view learns that the run is live but gets no start event for a tool already in flight, so
  // the calls of the newest answer that have no result yet are what names it.
  const answer = trailingAnswer(input.messages);
  const names = phase?.kind === "running_tools"
    ? phase.tools.map((tool) => tool.name)
    : (answer?.content ?? []).filter(isToolCall).filter((call) => !input.toolResults.has(call.toolCallId)).map((call) => call.toolName);
  if (names.includes("ask")) return { kind: "question" };
  // `task` and `wait` only hold the turn open; the work is the subagents'.
  if (activeSubagents > 0 && names.length > 0 && names.every((name) => name === "task" || name === "wait")) {
    return { kind: "subagents", count: activeSubagents };
  }
  if (names.length > 0) return { kind: "tools", names };
  if (input.retrying) return { kind: "retrying" };
  const outcome = answer && answerOutcome(answer);
  return { kind: outcome === "completed" ? "finishing" : outcome === "failed" ? "failed" : "waitingModel" };
}

export interface TurnProgress {
  startedAt: number | null;
  toolCalls: number;
  files: number;
}

/**
 * Start time, tool calls and changed files of the newest request. `start` is the message that opened it, or
 * -1 when a compaction hid that message; the server's reading of the hidden part then completes the numbers.
 */
export function readTurnProgress(
  messages: readonly AgentMessage[],
  start: number,
  blocks: AssistantContentBlock[],
  files: readonly WrittenFile[],
  openRequest: OpenRequestEvidence | null,
): TurnProgress {
  const hidden = start < 0 ? openRequest : null;
  const paths = new Set([...(hidden?.summary.files ?? []), ...files].map((file) => file.filePath));
  return {
    startedAt: hidden?.summary.span.startedAt ?? readTurnSpan(messages, start + 1, messages.length).startedAt,
    toolCalls: countToolCallBlocks(blocks) + (hidden?.hiddenToolCalls ?? 0),
    files: paths.size,
  };
}

/** The tool call the work log should open at: the one running, else the newest of the request. */
export function latestToolCallId(
  phase: AgentPhase,
  streaming: readonly AssistantContentBlock[] | undefined,
  blocks: readonly AssistantContentBlock[],
): string | null {
  const running = phase?.kind === "running_tools" ? phase.tools.at(-1)?.id : undefined;
  return running ?? streaming?.findLast(isToolCall)?.toolCallId ?? blocks.findLast(isToolCall)?.toolCallId ?? null;
}

/** `m:ss`, or `h:mm:ss` from an hour on. A clock ahead of the server's reads as zero, never negative. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const seconds = String(total % 60).padStart(2, "0");
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}
