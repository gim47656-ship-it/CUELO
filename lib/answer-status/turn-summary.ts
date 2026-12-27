import { isLocalCommandEntryId, type ConversationRenderItem } from "@/lib/transcript-plan";
import { isTodoToolName, readTrackerPhases, resolveTodoSnapshot, type TodoPhase } from "@/lib/todo-state";
import { extractTurnWrittenFiles, type WrittenFile } from "@/lib/turn-written-files";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, OpenRequestEvidence, ToolCallContent, ToolResultMessage, TrackerTodoRecords } from "@/lib/types";
import { continuesRequest } from "./delivery";
import { requestEvidence, readCheckRun, readCiSuccessHeads, type CheckRun, type CiSuccessHead, type JobNotice, type WorkFlow } from "./work-flow";

/**
 * 끝난 턴 하나의 관측 요약: 실제로 쓴 파일, 실제로 실행한 검사 명령과 그 판정, 그 턴이 띄운 발주.
 * 모델이 답변에 적은 말은 읽지 않는다 — 전부 도구 호출과 그 결과에서 온다.
 */

/** 그 턴의 마지막 todo 목록에서 끝나지 않은 일. 완료·포기한 일은 남은 일이 아니다. */
export interface RemainingTask {
  phase: string;
  content: string;
  status: "pending" | "in_progress" | "blocked";
  blocker: string | null;
}

export interface TurnSummary {
  files: WrittenFile[];
  checks: CheckRun[];
  dispatchCalls: ToolCallContent[];
  /** 그 턴이 마지막으로 보고받은 todo 목록의 남은 일. 턴에 목록을 보고한 todo 호출이 없으면 null. */
  remaining: RemainingTask[] | null;
}

function remainingTasks(phases: readonly TodoPhase[]): RemainingTask[] {
  return phases.flatMap((phase) => phase.tasks.flatMap((task): RemainingTask[] => (
    task.status === "completed" || task.status === "abandoned"
      ? []
      : [{ phase: phase.name, content: task.content, status: task.status, blocker: task.blocker ?? null }]
  )));
}

export function summarizeTurn(
  blocks: AssistantContentBlock[],
  toolResults: Map<string, ToolResultMessage>,
  cwd?: string,
): TurnSummary {
  const checks: CheckRun[] = [];
  const dispatchCalls: ToolCallContent[] = [];
  let lastTodo: TodoPhase[] | null = null;
  for (const block of blocks) {
    if (block.type !== "toolCall") continue;
    if (block.toolName === "task") {
      dispatchCalls.push(block);
      continue;
    }
    if (isTodoToolName(block.toolName)) {
      // 목록을 보고한 결과만 쓴다. 거절·오류·갱신만 한 호출과 결과가 오지 않은 요청은 앞선 목록을 지우지 않는다.
      const snapshot = resolveTodoSnapshot(block, toolResults.get(block.toolCallId));
      if (snapshot.kind === "authoritative") lastTodo = snapshot.phases;
      continue;
    }
    const check = readCheckRun(block, toolResults.get(block.toolCallId));
    if (check) checks.push(check);
  }
  return {
    checks,
    dispatchCalls,
    files: extractTurnWrittenFiles(blocks, toolResults, cwd),
    remaining: lastTodo ? remainingTasks(lastTodo) : null,
  };
}

/** 한 턴의 모든 assistant 블록(작업 로그로 접힌 것 포함), 메시지 순서대로. */
export function collectTurnBlocks(messages: readonly AgentMessage[], from: number, to: number): AssistantContentBlock[] {
  const blocks: AssistantContentBlock[] = [];
  for (let idx = Math.max(0, from); idx < Math.min(messages.length, to); idx++) {
    const message = messages[idx];
    if (message.role === "assistant") blocks.push(...((message as AssistantMessage).content ?? []));
  }
  return blocks;
}

/**
 * 백그라운드 job 완료 통지(async-result custom 메시지)와 그 앞 마지막 도구 호출, 메시지 순서대로. 이 통지는 assistant 블록 밖에
 * 기록되므로 작업 흐름이 백그라운드 실행의 결과를 읽으려면 따로 넘겨야 한다(`deriveWorkFlow`의 `jobNotices`).
 */
export function collectJobNotices(messages: readonly AgentMessage[], from: number, to: number): JobNotice[] {
  const notices: JobNotice[] = [];
  let after: string | null = null;
  for (let idx = Math.max(0, from); idx < Math.min(messages.length, to); idx++) {
    const message = messages[idx];
    if (message.role === "assistant") {
      for (const block of (message as AssistantMessage).content ?? []) if (block.type === "toolCall") after = block.toolCallId;
    } else if (message.role === "custom" && message.customType === "async-result") {
      const text = typeof message.content === "string"
        ? message.content
        : message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
      const { details } = message;
      notices.push({ text, after, ...(details && typeof details === "object" && "jobs" in details ? { jobs: details.jobs } : {}) });
    }
  }
  return notices;
}

/**
 * 그 메시지가 속한 요청을 연 메시지. 실행 중에 끼어든 입력(omp가 `steering: true`를 단 user 메시지), 업데이트·재시작 뒤 하네스가
 * 넣은 재개·통지 메시지, 압축 요약은 새 요청이 아니라 그 앞 요청의 이어짐이다 — 앞 user 메시지로 거슬러 올라간다. 앞에 user
 * 메시지가 없으면 그 요청은 압축이 가린 기록에서 시작했다: -1(대화 앞)이다. 완료 후 요청(follow-up)과 큐 밖 입력은 새 요청을
 * 연다. 재개 통지와 비슷한 말을 쓴 사용자 입력도 새 요청이다.
 */
export function findRequestStart(messages: readonly AgentMessage[], idx: number): number {
  return traceRequestStart(messages, idx, -1, -1);
}

function traceRequestStart(messages: readonly AgentMessage[], idx: number, knownUser: number, knownStart: number): number {
  let start = idx;
  while (start >= 0 && continuesRequest(messages[start])) {
    let previous = start - 1;
    while (previous >= 0 && messages[previous].role !== "user") previous -= 1;
    if (previous === knownUser) return knownStart;
    start = previous;
  }
  return start;
}

/**
 * 요청 범위 [from, to)가 마지막으로 보고받은 todo 목록. 출처는 목록을 보고한 todo 도구 결과와, 도구 결과 없이 tracker가 남긴
 * 기록(`trackerTodos`: eval 안의 `tool.todo` 등)뿐이고 기록된 차례로 나중 것이 답이다. 요청을 연 메시지(`from - 1`) 뒤의 기록은
 * 이 요청 것이고, 다음 요청을 연 메시지(`to`) 뒤의 기록은 아니다. 출력 글·eval 화면 값은 읽지 않는다. 없으면 null.
 */
export function lastRequestTodo(
  messages: readonly AgentMessage[],
  toolResults: ReadonlyMap<string, ToolResultMessage>,
  from: number,
  to: number,
): TodoPhase[] | null {
  const end = Math.min(messages.length, to);
  const resultAt = new Map<string, number>();
  for (let idx = Math.max(0, from); idx < end; idx++) {
    const message = messages[idx];
    if (message.role === "toolResult") resultAt.set(message.toolCallId, idx);
  }
  const reports: { at: number; phases: TodoPhase[] }[] = [];
  for (let idx = Math.max(0, from - 1); idx < end; idx++) {
    const message = messages[idx];
    if (idx >= from && message.role === "assistant") {
      for (const block of (message as AssistantMessage).content ?? []) {
        if (block.type !== "toolCall" || !isTodoToolName(block.toolName)) continue;
        const snapshot = resolveTodoSnapshot(block, toolResults.get(block.toolCallId));
        if (snapshot.kind === "authoritative") reports.push({ at: resultAt.get(block.toolCallId) ?? idx, phases: snapshot.phases });
      }
    }
    // 그 메시지 바로 뒤에 기록된 것이라 같은 자리의 도구 결과보다 나중이다.
    for (const record of (message as AgentMessage & TrackerTodoRecords).trackerTodos ?? []) {
      const phases = readTrackerPhases(record);
      if (phases) reports.push({ at: idx + 0.5, phases });
    }
  }
  let last: { at: number; phases: TodoPhase[] } | null = null;
  for (const report of reports) if (!last || report.at >= last.at) last = report;
  return last ? last.phases : null;
}

/**
 * 요약을 붙일 자리: 각 요청의 마지막 답변. 스티어링으로 나뉜 조각들은 한 요청이라 카드 하나가 그 전체 범위를 요약한다.
 * 아직 진행 중인 마지막 요청(`liveTurnAnchor`가 속한 요청)은 끝난 답변이 아니므로 뺀다. 값은 그 요청의 메시지 범위 [from, to)다.
 */
export function placeTurnSummaries(
  main: readonly ConversationRenderItem[],
  messages: readonly AgentMessage[],
  liveTurnAnchor: number | null,
): Map<number, { from: number; to: number }> {
  const places = new Map<number, { from: number; to: number }>();
  const requestStarts: number[] = [];
  const liveRequest = liveTurnAnchor === null ? null : findRequestStart(messages, liveTurnAnchor);
  const lastAnswerByRequest = new Map<number, number>();
  // Consecutive steering fragments share the whole chain back to the original user.
  let knownUser = -1;
  let knownStart = -1;
  main.forEach((item, position) => {
    if (item.kind === "message" && messages[item.idx]?.role === "user" && !continuesRequest(messages[item.idx])) {
      requestStarts.push(item.idx);
    }
    if (item.kind === "answer") {
      const anchor = item.anchorIdx;
      const start = traceRequestStart(messages, anchor, knownUser, knownStart);
      if (messages[anchor]?.role === "user") {
        knownUser = anchor;
        knownStart = start;
      }
      lastAnswerByRequest.set(start, position);
    }
  });
  // Answers normally follow transcript order. Rewind if a later card refers to an earlier request.
  let next = 0;
  for (const [anchor, position] of lastAnswerByRequest) {
    if (anchor === liveRequest) continue;
    if (next > 0 && requestStarts[next - 1] > anchor) next = 0;
    while (next < requestStarts.length && requestStarts[next] <= anchor) next++;
    places.set(position, { from: anchor + 1, to: requestStarts[next] ?? messages.length });
  }
  return places;
}

/** `to` 앞 기록의 성공한 CI 실행. 비공개 게시 판정이 그 요청보다 앞선 공개 CI 기록을 쓴다. */
export function collectPriorCiHeads(
  messages: readonly AgentMessage[],
  toolResults: ReadonlyMap<string, ToolResultMessage>,
  to: number,
  from = 0,
  into: CiSuccessHead[] = [],
): CiSuccessHead[] {
  for (let idx = Math.max(0, from); idx < Math.min(messages.length, to); idx++) {
    const message = messages[idx];
    if (message.role !== "assistant") continue;
    for (const block of (message as AssistantMessage).content ?? []) {
      if (block.type === "toolCall") into.push(...readCiSuccessHeads(block, toolResults.get(block.toolCallId)));
    }
  }
  return into;
}

/** 턴의 기록된 시각 범위(ms). 기록에 시각이 하나도 없으면 null. */
export interface TurnSpan {
  startedAt: number | null;
  endedAt: number | null;
}

/**
 * 그 턴을 연 사용자 메시지(`from - 1`)부터 범위 끝까지의 기록 시각. 답변은 생성 종료 시각(`completedAt`)도
 * 끝으로 센다 — 요청 시작 시각(`timestamp`)만으로는 마지막 답변이 끝난 때를 모른다.
 */
export function readTurnSpan(messages: readonly AgentMessage[], from: number, to: number): TurnSpan {
  let startedAt: number | null = null;
  let endedAt: number | null = null;
  for (let idx = Math.max(0, from - 1); idx < Math.min(messages.length, to); idx++) {
    const message = messages[idx];
    const times = [message.timestamp, message.role === "assistant" ? (message as AssistantMessage).completedAt : undefined];
    for (const time of times) {
      if (typeof time !== "number" || !Number.isFinite(time)) continue;
      if (startedAt === null || time < startedAt) startedAt = time;
      if (endedAt === null || time > endedAt) endedAt = time;
    }
  }
  return { startedAt, endedAt };
}

export interface FinishedTurnSummary extends TurnSummary {
  span: TurnSpan;
  /** 그 요청의 작업 단계와 회차. 스티어링으로 나뉜 조각을 모두 포함한다. */
  flow: WorkFlow;
  /** 끝난 요청 가운데 가장 나중 것. 그 카드만 처음부터 펼친다. */
  latest: boolean;
}

/** 화면과 서버가 같은 요청 범위를 같은 원 기록으로 판정한다. */
export function summarizeRequest(
  messages: readonly AgentMessage[],
  toolResults: Map<string, ToolResultMessage>,
  from: number,
  to: number,
  cwd?: string,
  priorCiHeads: readonly CiSuccessHead[] = [],
): Omit<FinishedTurnSummary, "latest"> {
  const blocks = collectTurnBlocks(messages, from, to);
  const todo = lastRequestTodo(messages, toolResults, from, to);
  return {
    ...requestEvidence(blocks, toolResults, priorCiHeads, cwd, collectJobNotices(messages, from, to)),
    files: extractTurnWrittenFiles(blocks, toolResults, cwd),
    dispatchCalls: blocks.filter((block): block is ToolCallContent => block.type === "toolCall" && block.toolName === "task"),
    remaining: todo ? remainingTasks(todo) : null,
    span: readTurnSpan(messages, from, to),
  };
}

/**
 * 끝난 요청마다 마지막 답변 자리에 요약을 붙인다. 압축된 요청은 서버가 원 기록 전체로 판정한다.
 * 화면의 요청 끝 ID가 같은 스냅샷만 사용한다. 더 새 기록이 왔으면 새 스냅샷이 올 때까지 그 카드는 보류한다.
 */
export function summarizeFinishedTurns(
  main: readonly ConversationRenderItem[],
  messages: readonly AgentMessage[],
  liveTurnAnchor: number | null,
  toolResults: Map<string, ToolResultMessage>,
  cwd?: string,
  openRequest?: OpenRequestEvidence | null,
  entryIds: readonly string[] = [],
): Map<number, FinishedTurnSummary> {
  const places = placeTurnSummaries(main, messages, liveTurnAnchor);
  let latest = -1;
  for (const position of places.keys()) if (position > latest) latest = position;
  const summaries = new Map<number, FinishedTurnSummary>();
  // 앞선 기록의 공개 CI 성공은 요청 차례로 한 번만 훑어 쌓는다.
  const priorCiHeads: CiSuccessHead[] = [];
  let scanned = 0;
  for (const [position, range] of [...places].sort((a, b) => a[1].from - b[1].from)) {
    collectPriorCiHeads(messages, toolResults, range.from, scanned, priorCiHeads);
    scanned = Math.max(scanned, range.from);
    if (range.from === 0 && openRequest) {
      let lastPersisted = range.to - 1;
      while (lastPersisted >= range.from && isLocalCommandEntryId(entryIds[lastPersisted])) lastPersisted -= 1;
      if (entryIds[lastPersisted] !== openRequest.throughEntryId) continue;
      const dispatchCalls = collectTurnBlocks(messages, range.from, range.to)
        .filter((block): block is ToolCallContent => block.type === "toolCall" && block.toolName === "task");
      // tracker-only changes append no visible entry ID. Their current authoritative list still wins.
      const todo = lastRequestTodo(messages, toolResults, range.from, range.to);
      summaries.set(position, {
        ...openRequest.summary,
        ...(todo ? { remaining: remainingTasks(todo) } : {}),
        dispatchCalls,
        latest: position === latest,
      });
      priorCiHeads.push(...openRequest.ciHeads);
      scanned = range.to;
      continue;
    }
    summaries.set(position, {
      ...summarizeRequest(messages, toolResults, range.from, range.to, cwd, priorCiHeads),
      latest: position === latest,
    });
  }
  return summaries;
}

/** Maker 한 명의 기록된 시작(spawn 결과 시각)과 소요. 모르는 값은 null이다. */
export interface MakerTiming {
  startedAt: number | null;
  durationMs: number | null;
}

/** 턴 시간축 위 막대 자리. 축 길이에 대한 비율(0~1). */
export interface MakerBar {
  offset: number;
  width: number;
}

/**
 * Maker 막대를 한 시간축에 놓는다. 축은 턴의 기록 범위이고, Maker 실행이 그 밖으로 나가면 축을 넓힌다.
 * 시작이나 소요 가운데 하나라도 없으면 그 Maker는 막대가 없다(null) — 추정해 채우지 않는다.
 */
export function layoutMakerBars(span: TurnSpan, timings: readonly MakerTiming[]): (MakerBar | null)[] {
  const runs = timings.map((timing) => (
    timing.startedAt !== null && timing.durationMs !== null
      ? { start: timing.startedAt, end: timing.startedAt + timing.durationMs }
      : null
  ));
  let axisStart = span.startedAt;
  let axisEnd = span.endedAt;
  for (const run of runs) {
    if (!run) continue;
    if (axisStart === null || run.start < axisStart) axisStart = run.start;
    if (axisEnd === null || run.end > axisEnd) axisEnd = run.end;
  }
  const length = axisStart !== null && axisEnd !== null ? axisEnd - axisStart : 0;
  return runs.map((run) => {
    if (!run) return null;
    if (length <= 0 || axisStart === null) return { offset: 0, width: 1 };
    return { offset: (run.start - axisStart) / length, width: (run.end - run.start) / length };
  });
}
