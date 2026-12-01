// 런타임 import는 상대 경로다 — 서버의 session-reader도 이 모듈로 가려진 기록을 줄인다.
import {
  readExplicitTaskTitle,
  resolveSubagentModelMeta,
  resolveSubagentTaskPresentation,
  type MergedSubagentRecord,
  type SubagentModelMeta,
} from "../hanse-subagent-client";
import { isGroupAnchor, type ConversationRenderItem } from "../transcript-plan";
import { toolNonSuccess } from "../tool-outcome";
import { readSpawnBrief, readSpawnSteps } from "../../Tools/OMP_Global_Config/agent/extensions/lib/spawn-brief.mjs";
import type {
  AgentMessage,
  AssistantMessage,
  CustomMessage,
  SubagentSnapshot,
  SubagentStatus,
  ToolCallContent,
  ToolResultMessage,
} from "@/lib/types";

/**
 * Main 세션 기록에서 읽는 서브에이전트 발주 원장.
 *
 * - 발주: `task` 도구 호출과 그 결과. 결과가 오류면 spawn이 없었으므로 Maker로 세지 않는다.
 * - Maker 실행 상태: 실시간 스냅샷(`parentToolCallId`), 그다음 같은 세션의 `wait` 결과
 *   `details.jobs[]`(type `task`)와 `async-result` 통지의 `<task-result status>`.
 * - Main 판정: 같은 세션의 성공한 `routing_verdict` 결과 `details.record`. 그 assignmentId는
 *   `<sessionId>#<task toolCallId>#<tasks index>`라 발주와 그대로 맞물린다. 판정이 없으면
 *   "검수 미기록"이고 통과가 아니다.
 *
 * 모델 산문은 읽지 않는다.
 */

export type MainVerdict = "accepted" | "rework" | "held";

export interface VerdictRecord {
  verdict: MainVerdict;
  attempt: number | null;
  reason: string | null;
  /** 세션 메시지 순서. 마지막 판정이 현재 판정이다. */
  order: number;
  /** 판정 결과가 기록된 시각(ms). 옛 기록처럼 시각이 없으면 null. */
  at: number | null;
}

export interface ObservedRun {
  status: SubagentStatus;
  order: number;
}

export interface DispatchMember {
  /** `<task toolCallId>#<index>` — assignmentId의 세션 뒤 부분. */
  key: string;
  toolCallId: string;
  index: number;
  agentId: string;
  agent: string | null;
  /** 발주 원문. 여러 단계면 모두 포함한다. */
  task: string;
  /** 단계별 발주의 제목은 첫 단계에서만 읽는다. 없으면 null, 옛 문자열 발주에는 이 키가 없다. */
  stepTitle?: string | null;
  /** 발주 원문 TASK_GUARD의 WORK_CLASS. 원문에 없으면 null — 제목이나 산문에서 짐작하지 않는다. */
  workClass: WorkClass | null;
  /** 이 호출의 spawn 결과가 왔는가. 없으면 아직 발주 중이다. */
  spawned: boolean;
}

/** TASK_GUARD의 WORK_CLASS가 허용하는 값(rule task-guard). */
export const WORK_CLASSES = ["feature", "maintenance", "diagnostic"] as const;
export type WorkClass = (typeof WORK_CLASSES)[number];

const GUARD_FIELD = /^[\t ]*([A-Z_]+)[\t ]*:[\t ]*(.*?)[\t ]*$/;

/**
 * 발주 원문의 TASK_GUARD 블록에서 WORK_CLASS를 읽는다. `TASK_GUARD:` 줄 바로 뒤에 빈 줄 없이 이어진 `필드: 값` 줄만
 * 블록이다 — 블록 밖이나 다른 필드 값 안의 같은 글자는 읽지 않는다. 허용 값이 아니면 null.
 */
export function readWorkClass(task: unknown): WorkClass | null {
  if (typeof task !== "string") return null;
  const lines = task.split(/\r?\n/);
  const marker = lines.findIndex((line) => /^\s*TASK_GUARD\s*:\s*$/.test(line));
  if (marker < 0) return null;
  for (let index = marker + 1; index < lines.length; index += 1) {
    const field = GUARD_FIELD.exec(lines[index]);
    if (!field) break;
    if (field[1] !== "WORK_CLASS") continue;
    const value = field[2].toLowerCase();
    return (WORK_CLASSES as readonly string[]).includes(value) ? value as WorkClass : null;
  }
  return null;
}

export interface DispatchLedger {
  verdicts: ReadonlyMap<string, readonly VerdictRecord[]>;
  runs: ReadonlyMap<string, ObservedRun>;
  /** agentId별 가장 최근 발주 key. parentToolCallId 없는 옛 스냅샷을 그 발주에만 붙인다. */
  latestByAgent: ReadonlyMap<string, string>;
  /** 발주 key별 spawn 결과가 기록된 시각(ms). 비동기 Maker 작업은 이 결과와 함께 시작된다. */
  spawnedAt: ReadonlyMap<string, number>;
  /**
   * 발주 안에서 끝난 서로 다른 작업의 누적 실행 시간. 같은 작업의 wait 결과와 완료 통지는 한 번만 센다.
   */
  durations: ReadonlyMap<string, number>;
  /** 같은 wait 스냅샷에서 동시에 running으로 관측된 발주 쌍. 종료 뒤에도 관측 사실은 남는다. */
  parallelWith: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * 발주 key별 가장 늦게 시작한 것으로 관측된 실행의 시작 시각(ms): running으로 관측된 `wait` 작업의 `결과 시각 − durationMs`.
   * 다시 깨운 실행은 그 깨운 때부터 경과를 다시 센다. 끝난 작업의 소요나 경과 없는 기록은 시작을 알려 주지 않아 쓰지 않는다.
   */
  runStartedAt: ReadonlyMap<string, number>;
}

export const EMPTY_DISPATCH_LEDGER: DispatchLedger = {
  verdicts: new Map(),
  runs: new Map(),
  latestByAgent: new Map(),
  spawnedAt: new Map(),
  durations: new Map(),
  parallelWith: new Map(),
  runStartedAt: new Map(),
};

/** 기록에 실린 task 입력·결과·판정·wait 결과의 모양. 쓰는 필드만 `typeof`로 확인해 읽는다. */
interface TaskEntryShape { index?: unknown; id?: unknown; name?: unknown; agent?: unknown; task?: unknown; steps?: unknown }
interface VerdictRecordShape { verdict?: unknown; assignmentId?: unknown; attempt?: unknown; reason?: unknown }
interface WaitJobShape { type?: unknown; id?: unknown; jobId?: unknown; agentId?: unknown; agentUrlId?: unknown; status?: unknown; durationMs?: unknown }

/** 배열이면 그 안의 객체 항목만, 아니면 빈 배열. 기록 필드는 런타임에 모양이 보장되지 않는다. */
function objectEntries<T>(value: unknown): T[] {
  return Array.isArray(value) ? value.filter((entry): entry is T => typeof entry === "object" && entry !== null) : [];
}

function dispatchInputItems(input: ToolCallContent["input"] | null | undefined): TaskEntryShape[] {
  if (Array.isArray(input?.tasks)) return objectEntries<TaskEntryShape>(input.tasks);
  return input && readSpawnSteps(input) ? [input] : [];
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** 작업 기록의 durationMs. 끝난 작업이면 소요, 실행 중이면 그때까지의 경과다. 숫자가 아니면 null. */
function jobDuration(job: WaitJobShape): number | null {
  return typeof job.durationMs === "number" && Number.isFinite(job.durationMs) && job.durationMs >= 0 ? job.durationMs : null;
}

function normalizeStatus(value: unknown): SubagentStatus | null {
  switch (value) {
    case "pending":
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "completed":
    case "success":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "aborted":
    case "cancelled":
    case "canceled":
      return "aborted";
    default:
      return null;
  }
}

function contentText(content: ToolResultMessage["content"] | CustomMessage["content"]): string {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

/**
 * 한 `task` 호출이 띄운 Maker들. 결과가 오류(가드 거절 등)면 null — 띄운 Maker가 없다.
 * 결과가 아직 없으면 입력의 tasks로 "발주 중" 항목을 만든다.
 */
export function readDispatchMembers(call: ToolCallContent, result: ToolResultMessage | undefined): DispatchMember[] | null {
  if (toolNonSuccess(result)) return null;
  const inputTasks = dispatchInputItems(call.input);
  const progress = objectEntries<TaskEntryShape>((result?.details as { progress?: unknown } | undefined)?.progress);
  const count = Math.max(inputTasks.length, progress.length);
  const members: DispatchMember[] = [];
  for (let index = 0; index < count; index++) {
    const positional = progress[index];
    const spawn = progress.find((entry) => entry.index === index)
      ?? (positional?.index === undefined ? positional : undefined);
    const input = inputTasks[index];
    const agentId = readString(spawn?.id) ?? readString(input?.name);
    if (!agentId) continue;
    const steps = readSpawnSteps(input);
    members.push({
      key: `${call.toolCallId}#${index}`,
      toolCallId: call.toolCallId,
      index,
      agentId,
      agent: readString(spawn?.agent) ?? readString(input?.agent),
      task: steps?.join("\n\n") ?? readString(spawn?.task) ?? readString(input?.task) ?? "",
      ...(steps ? { stepTitle: readExplicitTaskTitle(steps[0]) } : {}),
      workClass: steps ? readWorkClass(steps[0]) : readWorkClass(input?.task) ?? readWorkClass(spawn?.task),
      spawned: Boolean(result),
    });
  }
  return members;
}

/** 성공한 `routing_verdict` 결과의 판정 레코드. details에 없으면 결과 본문 JSON(`ok: true`)에서 읽는다. */
function readVerdictShape(result: ToolResultMessage): VerdictRecordShape | null {
  if (toolNonSuccess(result)) return null;
  let record = (result.details as { record?: VerdictRecordShape } | undefined)?.record;
  if (typeof record !== "object" || record === null) {
    try {
      const parsed = JSON.parse(contentText(result.content)) as { ok?: unknown; record?: VerdictRecordShape } | null;
      record = parsed?.ok === true ? parsed.record : undefined;
    } catch {
      return null;
    }
  }
  return typeof record === "object" && record !== null ? record : null;
}

function readVerdict(result: ToolResultMessage): { key: string; record: Omit<VerdictRecord, "order" | "at"> } | null {
  const record = readVerdictShape(result);
  if (!record) return null;
  const verdict = record.verdict;
  if (verdict !== "accepted" && verdict !== "rework" && verdict !== "held") return null;
  const assignmentId = readString(record.assignmentId);
  const parts = assignmentId?.split("#") ?? [];
  // <sessionId>#<toolCallId>#<index>; toolCallId 안에는 `#`가 없다.
  if (parts.length < 3) return null;
  const index = parts[parts.length - 1];
  const toolCallId = parts.slice(1, -1).join("#");
  if (!/^\d+$/.test(index) || !toolCallId) return null;
  return {
    key: `${toolCallId}#${index}`,
    record: {
      verdict,
      attempt: typeof record.attempt === "number" ? record.attempt : null,
      reason: readString(record.reason),
    },
  };
}

const TASK_RESULT_TAG = /<task-result\b([^>]*)>/g;
const TAG_ATTRIBUTE = /(\w+)="([^"]*)"/g;

/**
 * 발주 원문 대신 남길 메타데이터 줄. 카드 제목은 `readExplicitTaskTitle`만, 업무 종류는 `readWorkClass`만 읽으므로
 * 원문과 같은 제목·종류가 나온다. 원문에 없는 줄은 만들지 않는다.
 */
function titleLine(task: unknown): string {
  const title = typeof task === "string" ? readExplicitTaskTitle(task) : null;
  const workClass = readWorkClass(task);
  const lines = workClass ? ["TASK_GUARD:", `WORK_CLASS: ${workClass}`] : [];
  if (title) lines.push(`TASK_TITLE: ${title}`);
  return lines.join("\n");
}

/**
 * 압축이 가린 기록 한 건을 원장·발주 카드가 읽는 최소 모양으로 줄인다(`CompactedWork.messages`).
 * user는 본문 없는 턴 경계 마커, assistant는 `task` 호출만(원문은 WORK_CLASS·TASK_TITLE 메타데이터 줄만), 결과는 원장이
 * 읽는 필드만 남긴다. 이 원장이 읽지 않는 기록이면 null.
 */
export function reduceDispatchRecord(message: AgentMessage): AgentMessage | null {
  switch (message.role) {
    case "user":
      return { role: "user", content: "", timestamp: message.timestamp };
    case "assistant": {
      const calls = (message.content ?? [])
        .filter((block): block is ToolCallContent => block.type === "toolCall" && block.toolName === "task")
        .map((call): ToolCallContent => ({
          type: "toolCall",
          toolCallId: call.toolCallId,
          toolName: "task",
          input: {
            tasks: dispatchInputItems(call.input).map((item) => {
              const title = titleLine(readSpawnBrief(item));
              return {
                name: item.name,
                agent: item.agent,
                ...(readSpawnSteps(item) ? { steps: [title || "TASK_GUARD:"] } : { task: title }),
              };
            }),
          },
        }));
      if (calls.length === 0) return null;
      return { role: "assistant", content: calls, model: message.model, provider: message.provider, timestamp: message.timestamp };
    }
    case "toolResult": {
      const base = { role: "toolResult" as const, toolCallId: message.toolCallId, toolName: message.toolName, content: [], timestamp: message.timestamp };
      if (message.toolName === "task") {
        if (message.isError) return { ...base, isError: true };
        if (toolNonSuccess(message)) return { ...base, details: message.details };
        const progress = objectEntries<TaskEntryShape>((message.details as { progress?: unknown } | undefined)?.progress)
          .map((entry) => ({ index: entry.index, id: entry.id, agent: entry.agent, task: titleLine(entry.task) }));
        return { ...base, details: { progress } };
      }
      if (message.toolName === "routing_verdict") {
        if (!readVerdict(message)) return null;
        const record = readVerdictShape(message)!;
        return { ...base, details: { record: { verdict: record.verdict, assignmentId: record.assignmentId, attempt: record.attempt, reason: record.reason } } };
      }
      if (message.toolName === "wait") {
        const jobs = objectEntries<WaitJobShape>((message.details as { jobs?: unknown } | undefined)?.jobs)
          .filter((job) => job.type === "task")
          .map((job) => ({ type: job.type, id: job.id, ...(job.agentUrlId ? { agentUrlId: job.agentUrlId } : {}), status: job.status, ...(job.durationMs === undefined ? {} : { durationMs: job.durationMs }) }));
        return jobs.length > 0 ? { ...base, details: { jobs } } : null;
      }
      return null;
    }
    case "custom": {
      if (message.customType !== "async-result") return null;
      const tags = [...contentText(message.content).matchAll(TASK_RESULT_TAG)].map((match) => match[0]);
      const jobs = objectEntries<WaitJobShape>((message.details as { jobs?: unknown } | undefined)?.jobs)
        .filter(job => job.type === "task")
        .map(({ jobId, agentId, type, status, durationMs }) => ({ jobId, agentId, type, status, durationMs }));
      return tags.length > 0 || jobs.length > 0
        ? { role: "custom", customType: "async-result", display: false, content: tags.join("\n"), ...(jobs.length ? { details: { jobs } } : {}), timestamp: message.timestamp }
        : null;
    }
    default:
      return null;
  }
}

/** 가려진 기록을 화면 기록 앞에 잇는다 — 원장은 이 순서로 읽는다. 가려진 기록이 없으면 화면 기록 그대로. */
export function withCompactedWork(
  compacted: readonly AgentMessage[] | null | undefined,
  messages: readonly AgentMessage[],
): readonly AgentMessage[] {
  return compacted && compacted.length > 0 ? [...compacted, ...messages] : messages;
}

export function buildDispatchLedger(
  messages: readonly AgentMessage[],
  toolResults: ReadonlyMap<string, ToolResultMessage>,
): DispatchLedger {
  const verdicts = new Map<string, VerdictRecord[]>();
  const runs = new Map<string, ObservedRun>();
  const latestByAgent = new Map<string, string>();
  const spawnedAt = new Map<string, number>();
  const durations = new Map<string, number>();
  const parallelWith = new Map<string, Set<string>>();
  const runStartedAt = new Map<string, number>();

  const observe = (agentId: string, status: SubagentStatus | null, order: number) => {
    const key = latestByAgent.get(agentId);
    if (!key || !status) return;
    runs.set(key, { status, order });
  };
  // 실행 중 작업의 durationMs는 그 시점까지의 경과라 소요가 아니다. 끝난 기록만 받는다.
  const terminalSeen = new Map<string, Set<string>>();
  const missingDuration = new Set<string>();
  const observeDuration = (job: WaitJobShape, agentId: string | null) => {
    const key = agentId ? latestByAgent.get(agentId) : undefined;
    const status = normalizeStatus(job.status);
    const jobId = readString(job.jobId) ?? readString(job.id);
    if (!key || !jobId || missingDuration.has(key) || (status !== "completed" && status !== "failed" && status !== "aborted")) return;
    let seen = terminalSeen.get(key);
    if (!seen) terminalSeen.set(key, seen = new Set());
    if (seen.has(jobId)) return;
    seen.add(jobId);
    const duration = jobDuration(job);
    if (duration === null) { missingDuration.add(key); durations.delete(key); }
    else durations.set(key, (durations.get(key) ?? 0) + duration);
  };
  // 실행 중 작업의 경과는 그 실행의 시작을 알려 준다. 끝난 작업의 소요는 결과 시각과 끝난 시각이 달라 시작을 알려 주지 않는다.
  const observeRunStart = (job: WaitJobShape, agentId: string | null, at: number | undefined) => {
    const key = agentId ? latestByAgent.get(agentId) : undefined;
    const elapsed = jobDuration(job);
    if (!key || typeof at !== "number" || elapsed === null || normalizeStatus(job.status) !== "running") return;
    runStartedAt.set(key, Math.max(runStartedAt.get(key) ?? -Infinity, at - elapsed));
  };

  messages.forEach((message, order) => {
    if (message.role === "assistant") {
      for (const block of (message as AssistantMessage).content ?? []) {
        if (block.type !== "toolCall" || block.toolName !== "task") continue;
        const result = toolResults.get(block.toolCallId);
        if (!result) continue;
        for (const member of readDispatchMembers(block, result) ?? []) {
          latestByAgent.set(member.agentId, member.key);
          if (typeof result.timestamp === "number") spawnedAt.set(member.key, result.timestamp);
        }
      }
      return;
    }
    if (message.role === "toolResult") {
      if (message.toolName === "routing_verdict") {
        const read = readVerdict(message);
        if (!read) return;
        const list = verdicts.get(read.key) ?? [];
        list.push({ ...read.record, order, at: typeof message.timestamp === "number" ? message.timestamp : null });
        verdicts.set(read.key, list);
        return;
      }
      if (message.toolName === "wait") {
        const running = new Set<string>();
        for (const job of objectEntries<WaitJobShape>((message.details as { jobs?: unknown } | undefined)?.jobs)) {
          if (job.type !== "task") continue;
          const agentId = readString(job.agentUrlId) ?? readString(job.agentId) ?? readString(job.id);
          if (agentId) observe(agentId, normalizeStatus(job.status), order);
          observeDuration(job, agentId);
          observeRunStart(job, agentId, message.timestamp);
          if (agentId && normalizeStatus(job.status) === "running") {
            const key = latestByAgent.get(agentId);
            if (key) running.add(key);
          }
        }
        for (const key of running) {
          for (const other of running) {
            if (key === other) continue;
            let peers = parallelWith.get(key);
            if (!peers) parallelWith.set(key, peers = new Set());
            peers.add(other);
          }
        }
      }
      return;
    }
    if (message.role === "custom" && message.customType === "async-result") {
      for (const tag of contentText(message.content).matchAll(TASK_RESULT_TAG)) {
        const attributes = Object.fromEntries([...tag[1].matchAll(TAG_ATTRIBUTE)].map((match) => [match[1], match[2]]));
        if (attributes.id) observe(attributes.id, normalizeStatus(attributes.status), order);
      }
      for (const job of objectEntries<WaitJobShape>((message.details as { jobs?: unknown } | undefined)?.jobs)) {
        if (job.type !== "task") continue;
        const agentId = readString(job.agentId) ?? readString(job.jobId);
        if (agentId) observe(agentId, normalizeStatus(job.status), order);
        observeDuration(job, agentId);
      }
    }
  });

  return { verdicts, runs, latestByAgent, spawnedAt, durations, parallelWith, runStartedAt };
}

export type MakerRunState = "dispatching" | "pending" | "running" | "completed" | "failed" | "aborted" | "unobserved";

export interface MakerPresentation {
  member: DispatchMember;
  title: string;
  explicitTitle: boolean;
  stage: string | null;
  model: SubagentModelMeta | null;
  run: MakerRunState;
  /** 실행 상태의 출처. 미관측이면 null. */
  runSource: "live" | "record" | null;
  /** 지금 실행의 Main 판정. 마지막 판정보다 뒤에 시작한 실행이 관측되면 null이다(그 판정은 `priorVerdict`). */
  verdict: VerdictRecord | null;
  /**
   * 지금 실행보다 앞선 실행에 내린 마지막 판정. 판정 뒤에 시작한 실행이 시각과 함께 관측될 때만 채운다 —
   * 시각을 모르면 판정은 지금 판정으로 남는다.
   */
  priorVerdict: VerdictRecord | null;
  /**
   * `priorVerdict`가 있을 때 지금 실행의 TASK_TITLE: 그 실행을 깨운 메시지(`progress.task`)에 제 줄로 적힌 제목.
   * 없으면 null — 화면은 지금 실행의 제목이 기록되지 않았다고 말하고, `title`은 첫 발주의 제목으로 남는다.
   */
  runTitle: string | null;
  /** 실제 동시 실행 스냅샷에 함께 등장한 발주 key. 발주 시각·소요로 추정하지 않는다. */
  observedParallelWith?: ReadonlySet<string>;
}

/**
 * 이 발주의 실행이 가장 늦게 시작한 것으로 관측된 시각(ms): Main wait의 running 작업과, 실행 중 스냅샷의
 * `마지막 보고 시각 − 경과`. 끝난 스냅샷의 경과는 마지막 진행 보고 시점 값이라 시작이 아니다. 관측이 없으면 null.
 */
function observedRunStart(key: string, live: SubagentSnapshot | undefined, ledger: DispatchLedger): number | null {
  const recorded = ledger.runStartedAt.get(key) ?? null;
  const elapsed = live?.progress?.durationMs;
  const active = live && (live.status === "pending" || live.status === "running");
  const fromLive = active && typeof elapsed === "number" && live.lastUpdate > 0 ? live.lastUpdate - elapsed : null;
  if (recorded === null) return fromLive;
  return fromLive === null ? recorded : Math.max(recorded, fromLive);
}

/** 이 발주에 속한 실시간 스냅샷. parentToolCallId가 있으면 그것으로만 잇는다. */
export function findLiveSnapshot(
  member: DispatchMember,
  subagents: readonly SubagentSnapshot[],
  ledger: DispatchLedger,
): SubagentSnapshot | undefined {
  return subagents.find((snapshot) => (
    snapshot.parentToolCallId
      ? snapshot.parentToolCallId === member.toolCallId && snapshot.id === member.agentId
      : snapshot.id === member.agentId && ledger.latestByAgent.get(member.agentId) === member.key
  ));
}

export function presentMaker(
  member: DispatchMember,
  subagents: readonly SubagentSnapshot[],
  ledger: DispatchLedger,
): MakerPresentation {
  const live = findLiveSnapshot(member, subagents, ledger);
  // 실시간 스냅샷이 발주 원문을 싣지 않았으면 spawn 결과의 원문을 assignment로 채운다. 스냅샷이 없으면 그 원문만
  // 같은 레코드 모양으로 넘겨 안정 제목 규칙(resolveSubagentTaskPresentation)을 그대로 쓴다.
  const record: MergedSubagentRecord = live
    ? { key: member.key, identity: "live", live: live.assignment ? live : { ...live, assignment: member.task } }
    : {
        key: member.key,
        identity: "live",
        live: {
          id: member.agentId,
          index: member.index,
          agent: member.agent ?? "",
          agentSource: "user",
          status: "unknown",
          task: member.task,
          lastUpdate: 0,
        },
      };
  const presentation = resolveSubagentTaskPresentation(record);
  const observed = ledger.runs.get(member.key);
  let run: MakerRunState;
  let runSource: MakerPresentation["runSource"] = null;
  if (live && live.status !== "unknown") {
    run = live.status;
    runSource = "live";
  } else if (observed && observed.status !== "unknown") {
    run = observed.status;
    runSource = "record";
  } else {
    run = member.spawned ? "unobserved" : "dispatching";
  }
  const verdicts = ledger.verdicts.get(member.key);
  const latest = verdicts && verdicts.length > 0 ? verdicts[verdicts.length - 1] : null;
  const latestAt = latest?.at ?? null;
  const runStart = latestAt === null ? null : observedRunStart(member.key, live, ledger);
  const earlier = latestAt !== null && runStart !== null && runStart > latestAt;
  return {
    member,
    title: member.stepTitle === undefined ? presentation.title : member.stepTitle ?? "담당 업무 미확인",
    explicitTitle: member.stepTitle === undefined ? presentation.explicitTitle : member.stepTitle !== null,
    stage: live ? presentation.stage : null,
    model: live ? resolveSubagentModelMeta(record) : null,
    run,
    runSource,
    verdict: earlier ? null : latest,
    priorVerdict: earlier ? latest : null,
    runTitle: earlier ? readExplicitTaskTitle(live?.progress?.task) : null,
    observedParallelWith: ledger.parallelWith.get(member.key),
  };
}

/**
 * 이 발주 항목을 정확히 띄운 실시간 스냅샷. 상세 패널로 건너갈 때만 쓴다 — 표시용 `findLiveSnapshot`과 달리
 * parentToolCallId가 없는 스냅샷을 agent 이름으로 잇지 않는다. 없으면 이 시도의 상세는 열 수 없다.
 */
export function findExactLiveSnapshot(
  member: DispatchMember,
  subagents: readonly SubagentSnapshot[],
): SubagentSnapshot | undefined {
  return subagents.find((snapshot) => snapshot.parentToolCallId === member.toolCallId && snapshot.id === member.agentId);
}

export interface MakerAttempt {
  /** 판정 기록의 시도 번호. 옛 기록처럼 번호가 없으면 null — 순서로 번호를 지어내지 않는다. */
  attempt: number | null;
  verdict: MainVerdict;
  reason: string | null;
}

/**
 * 한 assignment(원장 key)에 기록된 시도를 시도 번호 순으로. 같은 시도에 판정이 여러 번 남았으면 마지막
 * 판정이 그 시도의 판정이다. 판정이 없으면 빈 배열 — 판정이 남지 않은 시도는 지어내지 않는다.
 * FINDING_ID 재발주가 새 task 호출로 열렸어도 판정은 첫 발주의 assignment key에 쌓이므로 여기 모인다.
 */
export function listMakerAttempts(member: DispatchMember, ledger: DispatchLedger): MakerAttempt[] {
  const records = [...(ledger.verdicts.get(member.key) ?? [])].sort((a, b) => a.order - b.order);
  const numbered = new Map<number, MakerAttempt>();
  const unnumbered: MakerAttempt[] = [];
  for (const record of records) {
    const entry: MakerAttempt = { attempt: record.attempt, verdict: record.verdict, reason: record.reason };
    if (record.attempt === null) unnumbered.push(entry);
    else numbered.set(record.attempt, entry);
  }
  return [...unnumbered, ...[...numbered.values()].sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0))];
}

export interface DispatchSlot {
  calls: ToolCallContent[];
  /** 답변 본문 기준 카드 자리: 도구 호출이 답변 뒤면 "after", 앞이면 "before". */
  placement: "before" | "after";
}

type AnswerEntry = { item: Extract<ConversationRenderItem, { kind: "answer" }>; position: number };

function taskCalls(message: AgentMessage): ToolCallContent[] {
  if (message.role !== "assistant") return [];
  return (message as AssistantMessage).content?.filter(
    (block): block is ToolCallContent => block.type === "toolCall" && block.toolName === "task",
  ) ?? [];
}

/**
 * 가려진 발주의 자리. 가려진 마지막 턴(마지막 user 경계 뒤)이 압축을 넘어 이어지면 — 화면 첫 user보다
 * 앞에 답변이 있으면 — 그 첫 답변에 붙는다. 나머지(통째로 가려진 턴, 이어지는 답변이 아직 없는 턴)는
 * 화면의 compaction 메시지 지점에 모인다. 한 호출은 둘 중 한 곳에만 간다.
 */
function splitCompactedCalls(
  main: readonly ConversationRenderItem[],
  messages: readonly AgentMessage[],
  compacted: readonly AgentMessage[],
): { continuing: { position: number; calls: ToolCallContent[] } | null; atCompaction: ToolCallContent[] } {
  let lastBoundary = -1;
  compacted.forEach((message, idx) => {
    if (message.role === "user") lastBoundary = idx;
  });
  const older = compacted.slice(0, lastBoundary + 1).flatMap(taskCalls);
  const lastTurn = compacted.slice(lastBoundary + 1).flatMap(taskCalls);
  const firstUser = messages.findIndex((message) => message.role === "user");
  const continuingAt = lastTurn.length === 0
    ? -1
    : main.findIndex((item) => item.kind === "answer" && (firstUser === -1 || item.idx < firstUser));
  if (continuingAt === -1) return { continuing: null, atCompaction: [...older, ...lastTurn] };
  return { continuing: { position: continuingAt, calls: lastTurn }, atCompaction: older };
}

/**
 * 각 `task` 호출을 같은 턴의 답변 하나에 붙인다. 작업 로그로 접힌 호출 자리에 가장 가까운 답변 —
 * 그 호출 앞(같은 메시지 포함)의 마지막 답변 뒤, 없으면 그 뒤 첫 답변 앞이다. 그 턴에 답변이
 * 없으면 붙일 자리가 없다(작업 로그와 상세 패널에는 그대로 남는다).
 *
 * 턴은 user 메시지가 열고, 턴 중간의 압축은 compaction 요약이 이어 연다. 끝난 턴의 답변은 그 요약을,
 * 아직 도는 꼬리는 마지막 user를 anchor로 들고 있으므로 둘 다 같은 턴으로 본다.
 * `compacted`(`CompactedWork.messages`)의 가려진 마지막 턴 발주는 이어지는 첫 답변 앞에 붙는다.
 */
export function placeDispatchCards(
  main: readonly ConversationRenderItem[],
  messages: readonly AgentMessage[],
  compacted: readonly AgentMessage[] = [],
): Map<number, DispatchSlot> {
  const slots = new Map<number, DispatchSlot>();
  const answers = main
    .map((item, position) => ({ item, position }))
    .filter((entry): entry is AnswerEntry => entry.item.kind === "answer");
  if (answers.length === 0) return slots;

  let lastUser = -1;
  let lastAnchor = -1;
  messages.forEach((message, idx) => {
    const calls = taskCalls(message);
    if (calls.length > 0) {
      const turnAnswers = answers.filter((entry) => entry.item.anchorIdx === lastUser || entry.item.anchorIdx === lastAnchor);
      const before = turnAnswers.filter((entry) => entry.item.idx <= idx).pop();
      const target = before ?? turnAnswers.find((entry) => entry.item.idx > idx);
      if (target) {
        const slot = slots.get(target.position);
        if (slot) slot.calls.push(...calls);
        else slots.set(target.position, { calls: [...calls], placement: before ? "after" : "before" });
      }
    }
    if (message.role === "user") lastUser = idx;
    if (isGroupAnchor(message)) lastAnchor = idx;
  });

  const { continuing } = splitCompactedCalls(main, messages, compacted);
  if (continuing) {
    const slot = slots.get(continuing.position);
    if (slot) slot.calls.unshift(...continuing.calls);
    else slots.set(continuing.position, { calls: continuing.calls, placement: "before" });
  }
  return slots;
}

export interface CompactedDispatchPlacement {
  /** 기존 발주 카드를 이 대화 항목(`main` 위치) 바로 앞에 그린다. `main.length`면 마지막 항목 뒤다. */
  position: number;
  calls: ToolCallContent[];
}

/**
 * 붙을 답변이 없는 가려진 발주(`placeDispatchCards`가 받지 않은 것)를 화면의 compaction 메시지
 * 지점에 모은다 — 그 메시지 뒤 첫 대화 항목 앞, 없으면 대화 끝. 가짜 메시지를 만들지 않는다.
 */
export function placeCompactedDispatch(
  main: readonly ConversationRenderItem[],
  messages: readonly AgentMessage[],
  compacted: readonly AgentMessage[] = [],
): CompactedDispatchPlacement | null {
  const { atCompaction } = splitCompactedCalls(main, messages, compacted);
  if (atCompaction.length === 0) return null;
  let compactionIdx = -1;
  messages.forEach((message, idx) => {
    if (message.role === "custom" && message.customType === "compaction") compactionIdx = idx;
  });
  const after = main.findIndex((item) => item.idx > compactionIdx);
  const position = after === -1 ? main.length : after;
  return { position, calls: atCompaction };
}
