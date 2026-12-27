import { answerOutcome, type AnswerEnding } from "../run-outcome";
import { SessionContext } from "../types";

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * How `event` ends a run that did not finish, or null when it does not end one or the run finished.
 * - `failed`: the prompt could not run, or the last answer is a provider error, was cut off, or still waited for a
 *   next step (a cost cap stops a run after a tool result), or the last input got no answer.
 * - `stopped`: the last answer was aborted, by the user or by anything else.
 * A rejected input added to a run that goes on (`runContinues`) does not end it.
 */
export function runEndingOf(event: AgentEvent): "failed" | "stopped" | null {
  if (event.type === "prompt_error") return event.runContinues === true ? null : "failed";
  if (event.type !== "agent_end" || event.isTerminal === false || !Array.isArray(event.messages)) return null;
  // Tool results and notices can follow the answer. An end without any conversation tells nothing.
  const last = (event.messages as (AnswerEnding & { role?: string })[]).findLast(({ role }) => role === "assistant" || role === "user");
  if (!last) return null;
  const outcome = last.role === "user" ? "unknown" : answerOutcome(last);
  if (outcome === "completed") return null;
  return outcome === "aborted" ? "stopped" : "failed";
}

export type EventListener = (event: AgentEvent) => void;

export interface MessageUpdateCoalescer {
  push(event: AgentEvent): void;
  flush(): void;
  close(): void;
}

export interface SessionSnapshotEvent extends AgentEvent {
  type: "session_snapshot";
  sessionId: string;
  entryId: string;
  context: SessionContext;
}

export interface EventSubscriptionOptions {
  /** 열린 대화가 이 listener를 소유하는 동안 유휴 wrapper를 유지한다. */
  keepAlive?: boolean;
}

const MESSAGE_UPDATE_FRAME_MS = 33;

/** 도구 진행 한 줄의 상한. 화면은 실행 중 카드에 한 줄만 보이므로 bash처럼 누적 출력을 보내는 도구도 이만큼만 나른다. */
const TOOL_PROGRESS_MAX_CHARS = 240;

// wait reports job changes in details, with an empty text block. Never forward the
// command (label/step), widget, or accumulated output to the progress strip.
function waitProgress(details: unknown): string {
  const data = details as { op?: unknown; jobs?: unknown } | undefined;
  if (data?.op !== "wait" || !Array.isArray(data.jobs)) return "";
  const lines: string[] = [];
  for (const job of data.jobs) {
    if (typeof job?.id !== "string" || !job.id || !["running", "completed", "failed", "cancelled"].includes(job.status)) continue;
    const stage = job.stage || job.intent;
    const percent = job.status === "running" && Number.isFinite(job.completionPercent)
      && job.completionPercent >= 0 && job.completionPercent <= 100 ? ` ${job.completionPercent}%` : "";
    const note = typeof stage === "string" ? stage.slice(0, TOOL_PROGRESS_MAX_CHARS).trim() : "";
    lines.push(`${job.id}: ${job.status}${percent}${note ? ` · ${note}` : ""}`);
    if (lines.length === 3) break;
  }
  return lines.join(" / ").replace(/\s+/g, " ");
}

/**
 * core의 tool_execution_update(args 전체와 누적 partialResult를 싣는다)를 화면용 진행 한 줄로 줄인다. 글 내용의 마지막
 * 비지 않은 줄만 남기고, 글이 없으면(bash 터미널 카드처럼 details만 있는 갱신) 보내지 않는다.
 */
export function toToolProgressEvent(event: AgentEvent): AgentEvent | null {
  if (typeof event.toolCallId !== "string") return null;
  const partial = event.partialResult as { content?: unknown; details?: unknown } | undefined;
  const content = Array.isArray(partial?.content) ? partial.content : [];
  let line = "";
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i];
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    const text = block.text.trimEnd();
    if (!text) continue;
    line = text.slice(text.lastIndexOf("\n") + 1).trimStart();
    break;
  }
  if (!line && event.toolName === "wait") line = waitProgress(partial?.details);
  return line ? {
    type: "tool_execution_update",
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    text: line.length > TOOL_PROGRESS_MAX_CHARS ? `${line.slice(0, TOOL_PROGRESS_MAX_CHARS - 1)}…` : line,
  } : null;
}

/**
 * `isBacklogged` reports that earlier frames are still unread. Updates are cumulative, so on a slow
 * link only the newest one waits here instead of every superseded copy filling the stream's queue.
 */
export function createMessageUpdateCoalescer(emit: EventListener, onFailure?: () => void, isBacklogged?: () => boolean): MessageUpdateCoalescer {
  let pendingUpdate: AgentEvent | null = null;
  // 도구마다 마지막 진행만 남긴다. 다른 이벤트(tool_execution_end 포함) 앞에서 먼저 내보내 순서를 지킨다.
  const pendingTools = new Map<string, AgentEvent>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const deliver = (event: AgentEvent) => {
    if (closed) return;
    try { emit(event); } catch (error) {
      close();
      onFailure?.();
      console.error("[pi-web] event delivery failed", error);
    }
  };

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (closed) return;
    const event = pendingUpdate;
    pendingUpdate = null;
    if (event) deliver(event);
    const tools = [...pendingTools.values()];
    pendingTools.clear();
    for (const tool of tools) deliver(tool);
  };

  const schedule = () => {
    timer = setTimeout(() => {
      timer = undefined;
      if (isBacklogged?.()) schedule();
      else flush();
    }, MESSAGE_UPDATE_FRAME_MS);
  };

  const push = (event: AgentEvent) => {
    if (closed) return;
    if (event.type === "message_update" || (event.type === "tool_execution_update" && typeof event.toolCallId === "string")) {
      if (event.type === "message_update") pendingUpdate = event;
      else {
        pendingTools.delete(event.toolCallId as string);
        pendingTools.set(event.toolCallId as string, event);
      }
      if (!timer) schedule();
      return;
    }
    flush();
    deliver(event);
  };

  const close = () => {
    closed = true;
    pendingUpdate = null;
    pendingTools.clear();
    clearTimeout(timer);
    timer = undefined;
  };

  return { push, flush, close };
}

export const RUNNING_STATE_EVENT_TYPES = new Set([
  "agent_start",
  "agent_end",
  "agent_pause",
  "agent_settled",
  "auto_compaction_start",
  "auto_compaction_end",
  "compaction_start",
  "compaction_end",
]);

export const IDLE_RESET_EVENT_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "auto_compaction_end",
  "compaction_end",
]);
