import type { AgentMessage } from "@/lib/types";
import type { TodoPhase } from "@/lib/todo-state";
import { clearToolProgress, toolProgressKey } from "@/hooks/useToolProgress";
import { isLocalCommandEntryId } from "@/lib/transcript-plan";
import type { StreamingState, StreamAction, CompactCommandResult, AgentStateResponse, QueuedMessages, FastModeState, CompactionClock, NoticeItem, NoticeState, NoticeAction, CompactResultInfo, AgentCompletionOutcome, EventStreamConnectionStatus, AttachedImage } from "./types";

export function streamReducer(state: StreamingState, action: StreamAction): StreamingState {
  switch (action.type) {
    case "start":
      return { isStreaming: true, streamingMessage: null };
    case "update":
      return { isStreaming: true, streamingMessage: action.message };
    case "end":
    case "reset":
      return { isStreaming: false, streamingMessage: null };
    default:
      return state;
  }
}

export function normalizeQueuedMessages(q?: { steering?: string[]; followUp?: string[] } | null): QueuedMessages {
  return { steering: q?.steering ?? [], followUp: q?.followUp ?? [] };
}

export function readFastModeState(state: AgentStateResponse | undefined): FastModeState | undefined {
  if (!state || typeof state.fastModeEnabled !== "boolean") return undefined;
  return { enabled: state.fastModeEnabled, active: state.fastModeActive === true };
}

/**
 * Re-anchors the compaction banner to the server's start so a reopened or reconciled tab
 * keeps counting instead of restarting at zero. The earlier start wins; without a server
 * clock the current one is kept and the isCompacting effect owns clearing it.
 */
export function adoptServerCompaction(state: AgentStateResponse | undefined) {
  return (current: CompactionClock | null): CompactionClock | null => {
    const server = state?.isCompacting ? state.compaction : null;
    if (!server) return current;
    const startedAt = Date.now() - server.elapsedMs;
    return {
      startedAt: current ? Math.min(current.startedAt, startedAt) : startedAt,
      reason: current?.reason ?? server.reason,
    };
  };
}

/**
 * Whether two tracker lists say the same thing, so a re-reported list of identical tasks (a state
 * snapshot of an unchanged todo, or a `todo_changed` for a phase the reader is not looking at)
 * never re-renders the transcript around the strip.
 */
export function sameTodoPhases(left: TodoPhase[], right: TodoPhase[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!a || !b || a.name !== b.name || a.tasks.length !== b.tasks.length) return false;
    for (let t = 0; t < a.tasks.length; t += 1) {
      const x = a.tasks[t];
      const y = b.tasks[t];
      if (!x || !y || x.content !== y.content || x.status !== y.status || x.blocker !== y.blocker) return false;
      if ((x.dependsOn?.length ?? 0) !== (y.dependsOn?.length ?? 0) || x.dependsOn?.some((content, index) => content !== y.dependsOn?.[index])) return false;
    }
  }
  return true;
}

/** 끝난 assistant 메시지 하나가 알려 주는 턴 결과. */
export function completionOutcomeFor(message: { stopReason?: string; errorMessage?: string }): AgentCompletionOutcome {
  if (message.stopReason === "aborted") return "aborted";
  if (message.stopReason === "error" || message.errorMessage) return "failed";
  return message.stopReason ? "completed" : "unknown";
}

/** 탭 로컬 명령 결과를 건너뛴 마지막 기록 메시지와 그 id. 라이브로 붙어 아직 id가 없으면 null이다. */
export function lastTranscriptMessage(
  messages: readonly AgentMessage[],
  entryIds: readonly string[],
): { message: AgentMessage; entryId: string | null } | null {
  for (let idx = messages.length - 1; idx >= 0; idx--) {
    const entryId = entryIds[idx] ?? null;
    if (isLocalCommandEntryId(entryId ?? undefined)) continue;
    return { message: messages[idx], entryId };
  }
  return null;
}

export const PROGRAMMATIC_SCROLL_IGNORE_MS = 700;
export const USER_SCROLL_INTENT_MS = 1200;
export const AUTO_FOLLOW_BOTTOM_THRESHOLD_PX = 72;
export const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
export const PROMPT_SETTLE_POLL_MS = 600;
export const PROMPT_SETTLE_MAX_MS = 20_000;
export const EVENT_STREAM_IDLE_GRACE_MS = 30_000;
export const AGENT_STATE_RECONCILE_MS = 15_000;
export const CONTEXT_USAGE_REFRESH_MS = 1000;
export const BASH_STATE_RECONCILE_MS = 1_000;
export const EVENT_STREAM_CONNECT_TIMEOUT_MS = 5_000;
export const MAX_NOTICES = 5;
export const NOTICE_VISIBLE_MS = 5000;
export const NOTICE_EXIT_ANIMATION_MS = 180;
export const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Space", "Spacebar"]);

export class EventStreamConnectionError extends Error {
  constructor(public readonly status: Exclude<EventStreamConnectionStatus, "connected">) {
    super(status === "timeout"
      ? "Timed out connecting to the agent event stream. Please try again."
      : "Failed to connect to the agent event stream. Please try again.");
    this.name = "EventStreamConnectionError";
  }
}

export function createClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function markOldestNoticeExiting(notices: NoticeItem[]): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting);
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

export function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  let nextPending = pending;
  while (nextPending.length > 0 && nextVisible.length < MAX_NOTICES) {
    const [next, ...rest] = nextPending;
    nextVisible = [...nextVisible, next];
    nextPending = rest;
  }
  if (nextPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    nextVisible = markOldestNoticeExiting(nextVisible);
  }
  return { visible: nextVisible, pending: nextPending };
}

export function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      if (state.visible.some((notice) => notice.exiting) || state.visible.length >= MAX_NOTICES) {
        return {
          visible: state.visible.some((notice) => notice.exiting)
            ? state.visible
            : markOldestNoticeExiting(state.visible),
          pending: [...state.pending, action.notice],
        };
      }
      return { ...state, visible: [...state.visible, action.notice] };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}

export function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export function toDraftImages(images?: AttachedImage[]): Array<{ data: string; mimeType: string }> | undefined {
  return images?.map(({ data, mimeType }) => ({ data, mimeType }));
}

/** 실행이 멈추면 이 훅이 시작을 본 도구 호출의 진행 줄을 등록한 키 그대로 모두 지운다. 세션이 바뀐 뒤 남은 옛 세션 키도 함께다. */
export function releaseToolProgress(keys: Set<string>): void {
  clearToolProgress(keys);
  keys.clear();
}

/**
 * 새로 고치거나 다시 붙은 화면은 이미 시작된 호출의 tool_execution_start를 받지 못한다. 서버가 지금 실행 중이라고 한 호출
 * (SDK pendingToolCalls)만 그 세션 키로 등록해 이어지는 진행을 받는다. 끝난 호출·모르는 id·다른 세션은 들어오지 않는다.
 */
export function registerRestoredToolProgress(keys: Set<string>, sessionId: string, toolCallIds: readonly string[] | undefined): void {
  for (const id of toolCallIds ?? []) {
    const key = toolProgressKey(sessionId, id);
    if (key) keys.add(key);
  }
}
