/**
 * Run X-Ray / Experiment Lab 읽기 전용 집계.
 *
 * 새로 계측하지 않고 `~/.omp/stats.db`(읽기 전용)와 세션 JSONL에 이미 쌓인
 * 기록만 읽는다. 기록에 없는 값은 비워두고 "미측정"으로 표시하며 추정하지 않는다.
 *
 * - DB는 파일이 없으면 빈 결과를 돌려주고, 열 때는 호출마다 읽기 전용으로 열고 `finally`에서 닫는다.
 *   다른 프로세스가 잠근 동안은 실패 대신 기다린다(`STATS_BUSY_TIMEOUT_MS`).
 * - transcript와 갱신 기록은 비동기로 읽어 큰 파일이 서버 이벤트 루프를 막지 않게 한다.
 * - `session_file`은 Windows 절대경로(백슬래시)다.
 * - run 경계는 부모 transcript와 정확히 일치하는 `user_messages` 행이다.
 * - 공백 coverage의 요청 구간은 `[timestamp, timestamp + (duration ?? 0)]`이다.
 */

import type { Database } from "bun:sqlite";
import { RunBatch, failureKind, messageWindows, roleSegments, sortedCoverage, type StatsMessage } from "./native/workload";
import { openStatsDb, PARENT_TRANSCRIPT_RE } from "./annual-stats";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb } from "@oh-my-pi/omp-stats/db";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { toolNonSuccess, type ToolNonSuccess } from "./tool-outcome";
import { readSpawnBrief } from "./harness-contracts/spawn-brief.mjs";
import {
  EXPERIMENT_DEFAULT_SESSIONS,
  EXPERIMENT_MAX_SESSIONS,
  HARNESS_UNKNOWN_FILTER,
  RUN_LIST_DEFAULT_LIMIT,
  RUN_LIST_MAX_LIMIT,
  RUN_ROLE_KINDS,
  RUN_ROLE_PURPOSES,
  RUN_UNMEASURED_REASONS,
  type ExperimentConfig,
  type ExperimentConfigRole,
  type ExperimentGroupBy,
  type ExperimentHarnessCount,
  type ExperimentResponse,
  type ExperimentScope,
  type RunBottleneck,
  type RunDetail,
  type RunSummary,
  type RunListResponse,
  type RunRoleKind,
  type RunRolePurpose,
  type RunUnmeasuredReason,
} from "./run-xray-types";

export class RunXrayError extends Error {
  constructor(
    message: string,
    readonly status: number = 500,
  ) {
    super(message);
    this.name = "RunXrayError";
  }
}

// ---------------------------------------------------------------------------
// 순수 함수 (DB·FS 접근 없음)
// ---------------------------------------------------------------------------

/**
 * 겹치는 구간을 합집합으로 계산하고 창 밖은 잘라낸 뒤 전체 길이를 돌려준다.
 * 끝점이 맞닿은 구간은 이어진 것으로 본다.
 */
export function unionCoverageMs(
  intervals: ReadonlyArray<readonly [number, number]>,
  windowStart: number,
  windowEnd: number,
): number {
  if (!(windowEnd > windowStart)) return 0;
  const ordered = intervals.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
  return sortedCoverage(ordered, windowStart, windowEnd);
}

/**
 * 큰 것부터 최대 3개를 고른다. 동률은 id 오름차순으로 잘라 결정성을 보장한다.
 *
 * `relative`는 **뽑힌 것 중 1위 대비** 비율이라 막대 길이 말고는 의미가 없다. 생성시간을
 * 경과시간으로 나누지 않는다: 역할은 병렬로 돌아 합이 경과를 넘고, 그런 값에 막대나
 * 백분율을 붙이면 "경과의 일부"라는 없는 관계를 만들어낸다. 경과와 생성시간은 화면에서도
 * 나란히만 둔다.
 */
export function pickBottlenecks(
  roleBusy: ReadonlyArray<{ id: string; ms: number }>,
  unmeasuredMs: number,
): RunBottleneck[] {
  const candidates: Array<{ kind: RunBottleneck["kind"]; id: string; ms: number }> = roleBusy.map(
    (role) => ({ kind: "role-busy" as const, id: role.id, ms: role.ms }),
  );
  if (unmeasuredMs > 0) {
    candidates.push({ kind: "unmeasured-gap", id: "unmeasured", ms: unmeasuredMs });
  }
  candidates.sort((a, b) => b.ms - a.ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const top = candidates.slice(0, 3);
  const largest = top[0]?.ms ?? 0;
  return top.map((candidate) => ({
    kind: candidate.kind,
    id: candidate.id,
    ms: candidate.ms,
    relative: largest > 0 ? candidate.ms / largest : 0,
  }));
}

/**
 * 역할별 (kind, 관측 model 집합, 관측 effort 집합)을 만들고 같은 조합을 `count`로 합친다.
 *
 * 한 역할이 model 하나·effort 하나(또는 effort 미기록)만 관측했으면 그 값이 곧 구성이다(`pairing:
 * "single"`). 서명 문자열은 `kind=model:effort`이고 effort가 없으면 `null`·서명에서는 `?`다.
 * 둘 이상 관측했으면 첫 관측값을 대표로 쓰지 않는다. 대표값만 쓰면 첫 값이 같은 단일 run과 혼합 run이
 * 같은 구성으로 합쳐진다. 대신 정렬한 집합을 `{a,b}`로 적고 `pairing: "unknown"`으로 표시한다.
 * 관측 배열은 요청별 (model, effort) 짝도, 순서도 담지 않으므로 같은 집합의 두 혼합 run이 같은
 * 조건에서 돌았다고 말할 수 없다. 이 값은 "같은 집합을 관측했다"는 뜻일 뿐이다.
 * `main`은 항상 하나이므로 개수 표기를 붙이지 않고, 나머지 역할은 항상 ` xN`을 붙인다.
 *
 * `signature`는 화면용 라벨이고 묶음 키는 `identity`다. 라벨은 모델 ID 문자열을 이어 붙이므로
 * 이름에 따라 겹칠 수 있지만, `identity`는 구조(JSON)라 겹치지 않는다.
 */
export function buildConfigSignature(
  roles: ReadonlyArray<{ kind: RunRoleKind; models: string[]; efforts: string[] }>,
): { signature: string; identity: string; roles: ExperimentConfigRole[] } {
  const grouped = new Map<string, ExperimentConfigRole>();
  for (const role of roles) {
    const models = [...new Set(role.models)].sort();
    const efforts = [...new Set(role.efforts)].sort();
    const model = setLabel(models) ?? "?";
    const effort = setLabel(efforts);
    const key = JSON.stringify([role.kind, models, efforts]);
    const existing = grouped.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      grouped.set(key, {
        kind: role.kind,
        model,
        effort,
        count: 1,
        models,
        efforts,
        pairing: models.length > 1 || efforts.length > 1 ? "unknown" : "single",
      });
    }
  }
  const sorted = [...grouped.entries()].sort(([leftKey, a], [rightKey, b]) => {
    const byKind = RUN_ROLE_KINDS.indexOf(a.kind) - RUN_ROLE_KINDS.indexOf(b.kind);
    if (byKind !== 0) return byKind;
    if (a.model !== b.model) return a.model < b.model ? -1 : 1;
    const leftEffort = a.effort ?? "?";
    const rightEffort = b.effort ?? "?";
    if (leftEffort !== rightEffort) return leftEffort < rightEffort ? -1 : 1;
    // 표시 라벨이 같아도(모델 ID `{a,b}` 대 집합 {a,b}) 구조 키로 순서를 정해 입력 순서와 무관하게 한다.
    return leftKey === rightKey ? 0 : leftKey < rightKey ? -1 : 1;
  }).map(([, role]) => role);
  const signature = sorted
    .map((role) => `${role.kind === "main" ? "main" : `${role.kind} x${role.count}`}=${role.model}:${role.effort ?? "?"}`)
    .join("|");
  const identity = JSON.stringify(sorted.map((role) => [role.kind, role.models, role.efforts, role.count]));
  return { signature, identity, roles: sorted };
}

/** 관측값 집합의 라벨. 없으면 `null`, 하나면 그 값, 둘 이상이면 `{a,b}`. */
function setLabel(values: string[]): string | null {
  if (values.length === 0) return null;
  return values.length === 1 ? values[0] : `{${values.join(",")}}`;
}

/** CUELO WSL 갱신 기록에서 하네스 revision을 정하는 데 쓰는 줄 하나. */
export interface HarnessDeployEvent {
  at: number;
  kind: "start" | "ready" | "rolled-back" | "rollback-failed";
  /** `start`는 갱신 전에 돌던 revision, 나머지는 그 시각부터 도는 revision. 알 수 없으면 `null`. */
  revision: string | null;
}

/** `from`부터 다음 구간 시작 전까지 설치돼 있던 revision. `null`은 unknown이다. */
export interface HarnessSegment {
  from: number;
  revision: string | null;
}

const DEPLOY_LINE_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) (START old=(\S*)|READY ([0-9a-f]{40})|ROLLED_BACK ([0-9a-f]{40})|ROLLBACK_FAILED)(?:\s|$)/;
const REVISION_RE = /^[0-9a-f]{40}$/;

/**
 * 갱신 스크립트(`Tools/CUELO_Setup/linux/update.sh`)가 `say`로 남긴 줄만 읽는다. 형식은
 * `<UTC ISO 초> <단계> ...`이며 빌드 출력처럼 다른 줄은 건너뛴다. 미리 빌드 실패(`FAIL prebuild`)는
 * 실행 중인 버전을 바꾸지 않으므로 사건이 아니다.
 */
export function parseHarnessDeployLog(text: string): HarnessDeployEvent[] {
  const events: HarnessDeployEvent[] = [];
  for (const line of text.split("\n")) {
    const match = DEPLOY_LINE_RE.exec(line);
    if (!match) continue;
    const at = Date.parse(match[1]);
    if (!Number.isFinite(at)) continue;
    if (match[3] !== undefined) {
      events.push({ at, kind: "start", revision: REVISION_RE.test(match[3]) ? match[3] : null });
    } else if (match[4] !== undefined) {
      events.push({ at, kind: "ready", revision: match[4] });
    } else if (match[5] !== undefined) {
      events.push({ at, kind: "rolled-back", revision: match[5] });
    } else {
      events.push({ at, kind: "rollback-failed", revision: null });
    }
  }
  return events;
}

/**
 * 갱신 사건을 시간 구간으로 바꾼다.
 * - 첫 사건 이전은 구간이 없어 unknown이다.
 * - `READY`·`ROLLED_BACK`은 그 시각부터 해당 revision, `ROLLBACK_FAILED`는 그 시각부터 unknown이다.
 * - `START old=X`는 그 순간 X가 돌고 있었다는 증거다. 직전 구간의 revision과 다르면 기록 밖에서
 *   버전이 바뀐 것이므로, 바뀐 시각을 모르는 직전 구간 전체를 unknown으로 내리고 X를 START부터 잇는다.
 */
export function buildHarnessTimeline(events: readonly HarnessDeployEvent[]): HarnessSegment[] {
  const ordered = [...events].sort((a, b) => a.at - b.at);
  const segments: HarnessSegment[] = [];
  for (const event of ordered) {
    const last = segments.at(-1);
    if (event.kind === "start") {
      if (last && last.revision === event.revision) continue;
      if (last) last.revision = null;
      segments.push({ from: event.at, revision: event.revision });
      continue;
    }
    if (last && last.revision === event.revision) continue;
    segments.push({ from: event.at, revision: event.revision });
  }
  return segments;
}

/** `at`에 설치돼 있던 revision. 구간 시작 시각과 같으면 그 구간이다. */
export function harnessRevisionAt(timeline: readonly HarnessSegment[], at: number): string | null {
  let revision: string | null = null;
  for (const segment of timeline) {
    if (segment.from > at) break;
    revision = segment.revision;
  }
  return revision;
}

/** run들의 revision별 수. 가장 최근에 시작된 run의 revision이 먼저 온다. */
export function countHarnesses(
  runs: ReadonlyArray<{ harnessRevision: string | null; startedAt: number }>,
): ExperimentHarnessCount[] {
  const counts = new Map<string | null, { runCount: number; lastSeenAt: number }>();
  for (const run of runs) {
    const entry = counts.get(run.harnessRevision) ?? { runCount: 0, lastSeenAt: run.startedAt };
    entry.runCount += 1;
    entry.lastSeenAt = Math.max(entry.lastSeenAt, run.startedAt);
    counts.set(run.harnessRevision, entry);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1].lastSeenAt - a[1].lastSeenAt)
    .map(([revision, entry]) => ({ revision, runCount: entry.runCount }));
}

/** 빈 배열이면 0, 짝수면 두 중앙값의 평균. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function extractPurpose(taskText: string): RunRolePurpose | null {
  for (const line of taskText.split("\n")) {
    const match = /^\s*PURPOSE:\s*(\S+)\s*$/.exec(line);
    if (match) {
      return (RUN_ROLE_PURPOSES as readonly string[]).includes(match[1])
        ? (match[1] as RunRolePurpose)
        : null;
    }
  }
  return null;
}

const TASK_CALL_NAME = /"name"\s*:\s*"task"/;

/**
 * 부모 JSONL 라인에서 `task` 도구 호출을 찾아 `tasks[].name` →
 * `{agent, purpose}` 맵을 만든다. `purpose`는 `steps[0]` 또는 옛 `task`의
 * `PURPOSE:` 줄에서 `primary|rework|review`만 인정하고 그 외/부재는 `null`이다.
 * 같은 이름이 여러 번 나오면 마지막 호출이 이긴다.
 */
export function parseTaskRoleMap(
  lines: Iterable<string>,
): Map<string, { agent: string; purpose: RunRolePurpose | null }> {
  const map = new Map<string, { agent: string; purpose: RunRolePurpose | null }>();
  for (const line of lines) {
    if (!TASK_CALL_NAME.test(line)) continue;
    let root: unknown;
    try {
      root = JSON.parse(line);
    } catch {
      continue;
    }
    const content = (root as { message?: { content?: unknown } } | null)?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const call = block as { type?: unknown; name?: unknown; arguments?: unknown };
      if (call.type !== "toolCall" || call.name !== "task") continue;
      const args = call.arguments as { tasks?: unknown } | null;
      for (const item of Array.isArray(args?.tasks) ? args.tasks : [args]) {
        if (!item || typeof item !== "object") continue;
        const entry = item as { name?: unknown; agent?: unknown };
        if (typeof entry.name !== "string" || !entry.name) continue;
        const name = entry.name.endsWith(".jsonl") ? entry.name.slice(0, -".jsonl".length) : entry.name;
        const brief = readSpawnBrief(item);
        map.set(name, {
          agent: typeof entry.agent === "string" ? entry.agent : "",
          purpose: brief === undefined ? null : extractPurpose(brief),
        });
      }
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// transcript JSONL 스캐너 (문자열 prefilter + 모듈 스코프 캐시)
// ---------------------------------------------------------------------------

interface EffortMark {
  at: number;
  level: string;
}

interface TranscriptScan {
  /** 사용자 메시지 id → 공백 정규화 후 120자로 자른 첫 텍스트 블록. */
  titles: Map<string, string>;
  /** `thinkingLevel` 변경 타임라인(발생 순서). */
  effortTimeline: EffortMark[];
  /** 부모의 `task` 호출에서 뽑은 자식 이름 → 역할 맵. */
  roleMap: Map<string, { agent: string; purpose: RunRolePurpose | null }>;
  /**
   * 대화 밖 보조 호출(`model_usage`) entry id → 목적·role. stats.db는 이 행을 대화 응답과 같은
   * `messages` 표에 넣고 구분 열을 남기지 않으므로 transcript의 id로만 가려낸다.
   */
  helperEntries: Map<string, { purpose: string; role: string | null }>;
  /** Tool result ID to transcript-derived failure, refusal, or script error. */
  toolErrors: Map<string, ToolErrorKind | ToolNonSuccess>;
}

export type ToolErrorKind = "failed" | "noMatch" | "cancelled";

/**
 * 오류로 기록된 도구 결과를 가른다. 보수적으로, 근거가 분명한 것만 `cancelled`·`noMatch`로 두고
 * 나머지는 모두 `failed`다.
 */
export function classifyToolError(toolName: string, command: string | null, text: string): ToolErrorKind {
  return failureKind(toolName, command, text);
}

function emptyScan(): TranscriptScan {
  return { titles: new Map(), effortTimeline: [], roleMap: new Map(), helperEntries: new Map(), toolErrors: new Map() };
}

/** 스캔 캐시 상한. 오래된 것부터 버린다. */
const TRANSCRIPT_CACHE_MAX = 128;
const transcriptCache = new Map<string, TranscriptScan>();

async function scanTranscriptFile(file: string): Promise<TranscriptScan> {
  let stamp = "";
  try {
    const info = await stat(file);
    stamp = `${file}:${info.mtimeMs}:${info.size}`;
  } catch {
    // 기록에 없는 transcript는 비워두고 "미측정"으로 표시한다.
    return emptyScan();
  }
  const hit = transcriptCache.get(stamp);
  if (hit) {
    transcriptCache.delete(stamp);
    transcriptCache.set(stamp, hit);
    return hit;
  }
  const scan = await readTranscriptFile(file);
  transcriptCache.set(stamp, scan);
  while (transcriptCache.size > TRANSCRIPT_CACHE_MAX) {
    const oldest = transcriptCache.keys().next();
    if (oldest.done) break;
    transcriptCache.delete(oldest.value);
  }
  return scan;
}

/** assistant 줄의 `bash` toolCall 블록에서 toolCallId → command를 모은다. */
function collectBashCommands(line: string, out: Map<string, string>): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  const record = parsed as { message?: { content?: unknown } };
  const content = record.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const call = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: { command?: unknown } };
    if (call.type === "toolCall" && call.name === "bash" && typeof call.id === "string" && typeof call.arguments?.command === "string") {
      out.set(call.id, call.arguments.command);
    }
  }
}

function classifyToolErrors(errorLines: string[], bashCommands: Map<string, string>): Map<string, ToolErrorKind | ToolNonSuccess> {
  const result = new Map<string, ToolErrorKind | ToolNonSuccess>();
  for (const line of errorLines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const record = parsed as { type?: unknown; message?: { role?: unknown; toolCallId?: unknown; toolName?: unknown; isError?: unknown; details?: unknown; content?: unknown } } | null;
    const message = record?.message;
    if (record?.type !== "message" || message?.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    const outcome = toolNonSuccess(message);
    if (!outcome) continue;
    if (outcome !== "failed") {
      result.set(message.toolCallId, outcome);
      continue;
    }
    const texts: string[] = [];
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== "object") continue;
        const textBlock = block as { type?: unknown; text?: unknown };
        if (textBlock.type === "text" && typeof textBlock.text === "string") texts.push(textBlock.text);
      }
    }
    const text = texts.join("\n");
    const toolName = typeof message.toolName === "string" ? message.toolName : "";
    result.set(message.toolCallId, classifyToolError(toolName, bashCommands.get(message.toolCallId) ?? null, text));
  }
  return result;
}

async function readTranscriptFile(file: string): Promise<TranscriptScan> {
  const scan = emptyScan();
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return scan;
  }
  const taskLines: string[] = [];
  const errorLines: string[] = [];
  const bashCommands = new Map<string, string>();
  const bashLines: string[] = [];
  // Decode only records with a potential metadata field. Keep the lookahead
  // inside one JSONL row; an unterminated last record is still a candidate.
  const candidate = /"(?:user|refused|scriptError|thinking_level_change|model_usage)"|"name"[^\S\n]*:[^\S\n]*"(?:bash|task)"|"isError"[^\S\n]*:[^\S\n]*true/g;
  while (candidate.test(raw)) {
    const start = raw.lastIndexOf("\n", candidate.lastIndex - 1) + 1;
    const end = raw.indexOf("\n", candidate.lastIndex);
    const line = raw.slice(start, end < 0 ? raw.length : end);
    candidate.lastIndex = end < 0 ? raw.length : end + 1;
    if (line.startsWith('{"type":"thinking_level_change"')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const record = parsed as { thinkingLevel?: unknown; timestamp?: unknown };
      const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
      if (typeof record.thinkingLevel === "string" && record.thinkingLevel && Number.isFinite(at)) {
        scan.effortTimeline.push({ at, level: record.thinkingLevel });
      }
    } else if (line.startsWith('{"type":"model_usage"')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const record = parsed as { id?: unknown; purpose?: unknown; role?: unknown };
      if (typeof record.id !== "string" || !record.id) continue;
      scan.helperEntries.set(record.id, {
        purpose: typeof record.purpose === "string" && record.purpose ? record.purpose : "?",
        role: typeof record.role === "string" && record.role ? record.role : null,
      });
    } else if (line.startsWith('{"type":"model_change"') || line.startsWith('{"type":"session"')) {
      continue;
    } else if (!/"type"\s*:\s*"message"/.test(line)) {
      continue;
    } else if (/"role"\s*:\s*"toolResult"/.test(line) && (/"isError"\s*:\s*true/.test(line) || line.includes('"refused"') || line.includes('"scriptError"'))) {
      errorLines.push(line);
    } else if (/"role"\s*:\s*"user"/.test(line)) {
      let record: { type?: unknown; id?: unknown; message?: { role?: unknown; content?: unknown } } | null;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record?.type !== "message" || record.message?.role !== "user" || typeof record.id !== "string") continue;
      const content = record.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string") {
          scan.titles.set(record.id, block.text.replace(/\s+/g, " ").trim().slice(0, 120));
          break;
        }
      }
    } else {
      if (TASK_CALL_NAME.test(line)) taskLines.push(line);
      if (/"type"\s*:\s*"toolCall"/.test(line) && /"name"\s*:\s*"bash"/.test(line)) bashLines.push(line);
    }
  }
  if (errorLines.length) for (const line of bashLines) collectBashCommands(line, bashCommands);
  scan.toolErrors = classifyToolErrors(errorLines, bashCommands);
  scan.roleMap = parseTaskRoleMap(taskLines);
  return scan;
}

// ---------------------------------------------------------------------------
// stats.db 읽기 (호출마다 열고 finally에서 닫는다)
// ---------------------------------------------------------------------------

interface ToolCallRow {
  session_file: string;
  tool_name: string;
  timestamp: number;
  is_error: number | null;
  tool_call_id: string;
}

interface UserRow {
  entry_id: string;
  timestamp: number;
}


/** 갱신 기록 파일별 파싱 결과. 끝난 갱신의 기록은 바뀌지 않으므로 크기·수정 시각이 같으면 다시 읽지 않는다. */
const deployLogCache = new Map<string, { size: number; mtimeMs: number; events: HarnessDeployEvent[] }>();
const DEPLOY_LOG_NAME_RE = /^\d{8}T\d{6}Z\.log$/;

/**
 * 이 PC의 WSL 갱신 기록(`~/.omp/wsl-update/<UTC>.log`)으로 하네스 시간선을 만든다. 폴더가 없거나
 * 읽지 못하면 빈 시간선이며, 그러면 모든 run이 unknown이다.
 */
async function loadHarnessTimeline(): Promise<HarnessSegment[]> {
  const dir = join(homedir(), ".omp", "wsl-update");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => DEPLOY_LOG_NAME_RE.test(name)).sort();
  } catch {
    return [];
  }
  const events: HarnessDeployEvent[] = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      const info = await stat(path);
      const cached = deployLogCache.get(path);
      if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
        events.push(...cached.events);
        continue;
      }
      const parsed = parseHarnessDeployLog(await readFile(path, "utf8"));
      deployLogCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, events: parsed });
      events.push(...parsed);
    } catch {
      // 읽는 도중 사라진 파일은 건너뛴다. 그 구간은 다음 START의 old 대조로 unknown이 된다.
    }
  }
  return buildHarnessTimeline(events);
}

let statsSync: Promise<void> | null = null;

/**
 * 읽기 전에 세션 JSONL을 `stats.db`로 증분 동기화한다. 코어는 `/usage`·`omp stats`를 열 때만
 * 동기화하므로, 이것 없이는 그 뒤에 진행된 세션이 효율 탭에서 "기록 없음"으로 보인다.
 * 바뀐 파일만 읽고(`file_offsets`), 동시 요청은 진행 중인 한 번을 같이 기다린다. 실패하면
 * 이미 쌓인 기록으로 계속 보여준다.
 */
export function syncStatsDb(): Promise<void> {
  statsSync ??= (async () => {
    try {
      await syncAllSessions({ workers: 1 });
    } finally {
      closeDb();
    }
  })()
    .catch((error: unknown) => {
      console.warn("[run-xray] stats sync failed; serving existing stats.db", error);
    })
    .finally(() => {
      statsSync = null;
    });
  return statsSync;
}


/**
 * basename이 `_<sessionId>.jsonl`로 끝나는 부모 transcript를 찾는다.
 * LIKE 패턴에 쓰는 sessionId는 `%`/`_`/`\`를 escape하고 `ESCAPE` 절을 쓴다.
 */
function resolveParentSessionFile(db: Database, sessionId: string): string | null {
  const pattern = `%\\_${sessionId.replace(/[\\%_]/g, (char) => `\\${char}`)}.jsonl`;
  // 파일마다 행이 수백~수천 개라 `LIKE '%…'`는 messages 인덱스 전체(수십만 행)를 훑는다. 고유 session_file만
  // 인덱스에서 하나씩 건너뛰며(loose index scan) 뽑아 같은 LIKE에 건다. 대상 집합은 messages와
  // user_messages의 고유 session_file 합집합 그대로다.
  const rows = db
    .query<{ session_file: string }, [string, string]>(
      `WITH RECURSIVE
         m(f) AS (
           SELECT MIN(session_file) FROM messages
           UNION ALL
           SELECT (SELECT MIN(session_file) FROM messages WHERE session_file > m.f) FROM m WHERE m.f IS NOT NULL
         ),
         u(f) AS (
           SELECT MIN(session_file) FROM user_messages
           UNION ALL
           SELECT (SELECT MIN(session_file) FROM user_messages WHERE session_file > u.f) FROM u WHERE u.f IS NOT NULL
         )
       SELECT f AS session_file FROM m WHERE f LIKE ? ESCAPE '\\'
       UNION
       SELECT f AS session_file FROM u WHERE f LIKE ? ESCAPE '\\'`,
    )
    .all(pattern, pattern);
  const suffix = `_${sessionId}.jsonl`;
  const parents = rows
    .map((row) => row.session_file)
    .filter((file) => (file.split(/[\\/]/).pop() ?? file).endsWith(suffix))
    .sort();
  return parents[0] ?? null;
}

interface SessionData {
  sessionId: string;
  parentFile: string;
  childFiles: string[];
  users: UserRow[];
  messages: StatsMessage[];
  first: number;
  end: number;
  priorEnd: number;
  lastTool: number;
  detail: boolean;
  toolCalls: ToolCallRow[];
  parentScan: TranscriptScan;
  childScans: Map<string, TranscriptScan>;
}

async function loadSessionDataByParent(db: Database, sessionId: string, parentFile: string, selection?: string | number): Promise<SessionData> {
  const stem = parentFile.slice(0, -".jsonl".length);
  // 자식 transcript는 `<stem>\` 또는 `<stem>/`로 시작하는 파일이다. `session_file`은 BINARY(UTF-8) 비교라
  // 같은 접두사 문자열은 `[접두사, 다음 문자)` 구간 하나이고(`/`→`0`, `\`→`]`는 바로 다음 바이트),
  // 구간 조회는 `idx_messages_session`을 타서 messages 전체를 훑지 않는다. LIKE는 ASCII 대소문자를
  // 가리지 않아 messages 전체 인덱스를 읽어야 했다. 아래 startsWith 검사는 그대로 두어 판정 계약을 지킨다.
  const childRows = db
    .query<{ session_file: string }, [string, string, string, string]>(
      `SELECT DISTINCT session_file FROM messages
       WHERE (session_file >= ? AND session_file < ?) OR (session_file >= ? AND session_file < ?)
       ORDER BY session_file ASC`,
    )
    .all(`${stem}\\`, `${stem}]`, `${stem}/`, `${stem}0`);
  const childFiles = childRows
    .map((row) => row.session_file)
    .filter(
      (file) => file !== parentFile && (file.startsWith(`${stem}\\`) || file.startsWith(`${stem}/`)),
    );
  const users = db
    .query<UserRow, [string]>(
      `SELECT entry_id, timestamp FROM user_messages
       WHERE session_file = ? ORDER BY timestamp ASC, entry_id ASC`,
    )
    .all(parentFile);
  const files = [parentFile, ...childFiles];
  const placeholders = files.map(() => "?").join(",");
  // Only detail needs tool rows, per-kind tokens and TTFT. The list needs
  // the last observed tool timestamp, not every call in every earlier run.
  const detail = typeof selection === "string";
  const first = detail ? users.findIndex(user => user.entry_id === selection)
    : typeof selection === "number" ? Math.max(0, users.length - selection) : 0;
  if (first < 0) throw new RunXrayError("기록을 찾을 수 없습니다.", 404);
  const end = detail ? first + 1 : users.length;
  let filter = `session_file IN (${placeholders})`;
  const args: (string | number)[] = [...files];
  let priorEnd = -Infinity;
  if (first > 0) {
    const from = users[first].timestamp;
    // The last window can include the end of a long, earlier request even
    // though that request's cost and coverage belong to the earlier run.
    if (end === users.length) {
      priorEnd = db.query<{ at: number | null }, (string | number)[]>(
        `SELECT MAX(CAST(timestamp AS REAL) + COALESCE(duration, 0)) AS at FROM messages WHERE ${filter} AND timestamp < ?`,
      ).get(...files, from)?.at ?? -Infinity;
    }
    filter += " AND timestamp >= ?";
    args.push(from);
  }
  if (end < users.length) {
    filter += " AND timestamp < ?";
    args.push(users[end].timestamp);
  }
  const messages = db.query<StatsMessage, (string | number)[]>(
    `SELECT session_file, entry_id, model, provider, timestamp, duration, stop_reason, total_tokens, cost_total, cost_unpriced
       ${detail ? ", ttft, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens" : ""}
       FROM messages WHERE ${filter} ORDER BY timestamp ASC, id ASC`,
  ).all(...args);
  const toolCalls = detail ? db.query<ToolCallRow, (string | number)[]>(
    `SELECT session_file, tool_call_id, tool_name, timestamp, is_error FROM tool_calls WHERE ${filter}`,
  ).all(...args) : [];
  const lastTool = detail ? -Infinity : db.query<{ at: number | null }, (string | number)[]>(
    `SELECT MAX(timestamp) AS at FROM tool_calls WHERE ${filter}`,
  ).get(...args)?.at ?? -Infinity;
  const parentScan = await scanTranscriptFile(parentFile);
  const childScans = new Map<string, TranscriptScan>();
  for (const file of childFiles) {
    childScans.set(file, await scanTranscriptFile(file));
  }
  return { sessionId, parentFile, childFiles, users, first, end, detail, priorEnd, lastTool, messages, toolCalls, parentScan, childScans };
}

function roleNameOf(childFile: string): string {
  const base = childFile.split(/[\\/]/).pop() ?? childFile;
  return base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
}

type Observation = RunSummary & { unmeasured: RunUnmeasuredReason[]; rework: boolean };

/**
 * 세션 전체 또는 지정한 run 하나를 만든다. run i의 창은 `[u[i].timestamp, u[i+1].timestamp)`이며
 * 마지막 run의 끝은 관측된 요청 종료 시각과 도구 기록 시각의 최댓값이다.
 * 다음 사용자 요청까지의 창은 사용자 유휴를 포함하며 작업 완료 시간과 다르다.
 */
function buildSessionRuns(data: SessionData, harness: readonly HarnessSegment[]) {
  const { first, end, users } = data;
  if (!users.length) return [];
  const batch = new RunBatch(users[users.length - 1].timestamp, data.lastTool, data.priorEnd);
  // The last window's end is the maximum of all request endpoints and
  // tool times by construction, so no last-window interval needs clipping.
  const windows = users.slice(first, end).map((user, i) =>
    batch.window(user.timestamp, users[first + i + 1]?.timestamp ?? Infinity));
  const destinations = messageWindows(windows, data.messages);
  for (let i = 0; i < data.messages.length; i++) {
    const row = data.messages[i];
    const parent = row.session_file === data.parentFile;
    const scan = parent ? data.parentScan : data.childScans.get(row.session_file);
    batch.message(windows[destinations[i]], row, parent, scan?.helperEntries.get(row.entry_id), data.detail);
  }
  // Detailed calls were selected with the same window predicate in SQLite.
  for (const row of data.toolCalls) {
    const scan = row.session_file === data.parentFile ? data.parentScan : data.childScans.get(row.session_file);
    batch.tool(windows[0], row.session_file, row.timestamp, row.tool_name, row.is_error, scan?.toolErrors.get(row.tool_call_id));
  }
  batch.closeWindows(windows, end < users.length);
  const { roleMap, effortTimeline } = data.parentScan;
  batch.attribute(windows, data.parentFile, "main", true, roleMap, effortTimeline);
  for (const [file, scan] of data.childScans) {
    batch.attribute(windows, file, roleNameOf(file), false, roleMap, scan.effortTimeline);
  }
  batch.flush();
  return windows.map((run, i) => {
    const index = first + i;
    const user = users[index];
    const { unmeasured, unmeasuredMs, ...summary } = run.clock.summary();
    const { labels, roles } = roleSegments(run, data.detail);
    const built = buildConfigSignature(labels);
    const row: RunSummary = {
      runId: `${data.sessionId}:${user.entry_id}`,
      sessionId: data.sessionId,
      entryId: user.entry_id,
      index: index + 1,
      title: data.parentScan.titles.get(user.entry_id) ?? null,
      ...summary,
      configSignature: built.signature,
      harnessRevision: harnessRevisionAt(harness, user.timestamp),
    };
    const detail: RunDetail | undefined = data.detail ? {
      ...row, roles, unmeasured, unmeasuredMs,
      bottlenecks: pickBottlenecks(roles.map(role => ({ id: role.id, ms: role.busyMs })), unmeasuredMs),
      toolTotals: batch.toolTotals(run),
    } : undefined;
    return { row, unmeasured, detail, built, rework: labels.some(role => role.purpose === "rework") };
  });
}

function unionUnmeasured(details: ReadonlyArray<{ unmeasured: RunUnmeasuredReason[] }>): RunUnmeasuredReason[] {
  const seen = new Set<RunUnmeasuredReason>();
  for (const detail of details) {
    for (const reason of detail.unmeasured) seen.add(reason);
  }
  return RUN_UNMEASURED_REASONS.filter((reason) => seen.has(reason));
}

// ---------------------------------------------------------------------------
// 공개 API (라우트에서 호출)
// ---------------------------------------------------------------------------

/** `GET /api/runs` — 최신 run이 먼저 온다. */
export async function listRuns(sessionId: string, limit: number = RUN_LIST_DEFAULT_LIMIT): Promise<RunListResponse> {
  if (!sessionId.trim()) throw new RunXrayError("sessionId가 필요합니다.", 400);
  const clamped = Math.min(Math.max(Math.floor(limit), 1), RUN_LIST_MAX_LIMIT);
  const db = await openStatsDb();
  if (!db) return { sessionId, runs: [], unmeasured: [] };
  try {
    const parentFile = resolveParentSessionFile(db, sessionId);
    if (!parentFile) return { sessionId, runs: [], unmeasured: [] };
    const data = await loadSessionDataByParent(db, sessionId, parentFile, clamped || undefined);
    const picked = buildSessionRuns(data, await loadHarnessTimeline()).reverse().slice(0, clamped);
    return {
      sessionId,
      runs: picked.map(result => result.row),
      unmeasured: unionUnmeasured(picked),
    };
  } finally {
    db.close();
  }
}

/**
 * `runId`(URL 조각)를 `sessionId`·`entryId`로 나눈다. `${sessionId}:${entryId}` 모양이 아니면 400이다.
 * `/api/runs/<runId>` 하위 라우트가 모두 같은 규칙을 쓴다.
 */
export function parseRunId(raw: string): { sessionId: string; entryId: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new RunXrayError("runId 형식이 올바르지 않습니다.", 400);
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) throw new RunXrayError("runId 형식이 올바르지 않습니다.", 400);
  const sessionId = decoded.slice(0, separator);
  const entryId = decoded.slice(separator + 1);
  if (!sessionId.trim() || !entryId.trim()) throw new RunXrayError("runId 형식이 올바르지 않습니다.", 400);
  return { sessionId, entryId };
}

/** run 하나가 기록된 transcript 위치. "모델이 본 것" 보기가 이 파일들만 읽는다. */
export interface RunTranscriptLocation {
  detail: RunDetail;
  parentFile: string;
  /** 역할 id(`RunRoleSegment.id`) → 자식 transcript. 이 run에 요청을 남긴 자식만 담는다. */
  childFiles: Map<string, string>;
  /** 이 세션의 모든 run 시작 항목 id. 부모 transcript에서 run 경계를 찾는 데 쓴다. */
  runEntryIds: Set<string>;
  /** 이 run 창 `[windowStart, windowEnd)`. 마지막 run이면 `windowEnd`는 `null`(상한 없음). */
  windowStart: number;
  windowEnd: number | null;
}

/** `GET /api/runs/<runId>` — 없으면 404. */
export async function getRunDetail(sessionId: string, entryId: string): Promise<RunDetail> {
  return (await locateRunTranscripts(sessionId, entryId)).detail;
}

/** run의 상세와 transcript 위치. 없으면 404. */
export async function locateRunTranscripts(sessionId: string, entryId: string): Promise<RunTranscriptLocation> {
  if (!sessionId.trim() || !entryId.trim()) {
    throw new RunXrayError("runId 형식이 올바르지 않습니다.", 400);
  }
  const db = await openStatsDb();
  if (!db) throw new RunXrayError("기록을 찾을 수 없습니다.", 404);
  try {
    const parentFile = resolveParentSessionFile(db, sessionId);
    if (!parentFile) throw new RunXrayError("기록을 찾을 수 없습니다.", 404);
    const data = await loadSessionDataByParent(db, sessionId, parentFile, entryId);
    const index = data.first;
    const [{ detail }] = buildSessionRuns(data, await loadHarnessTimeline());
    if (!detail) throw new RunXrayError("기록을 찾을 수 없습니다.", 404);
    const roleIds = new Set(detail.roles.map((role) => role.id));
    const childFiles = new Map<string, string>();
    for (const file of data.childFiles) {
      const roleName = roleNameOf(file);
      if (roleIds.has(roleName)) childFiles.set(roleName, file);
    }
    return {
      detail,
      parentFile,
      childFiles,
      runEntryIds: new Set(data.users.map((user) => user.entry_id)),
      windowStart: detail.startedAt,
      windowEnd: data.users[index + 1]?.timestamp ?? null,
    };
  } finally {
    db.close();
  }
}

/**
 * `GET /api/experiments` — 구성을 `configSignature`로 묶어 비교한다.
 * `scope`가 `attributed`면 역할을 하나라도 확정하지 못한 run을 그룹화 전에 뺀다.
 * `groupBy`가 `harness`면 같은 구성을 하네스 revision별로 나눈다(기본 `config`는 기존 묶음 그대로).
 * `harness`(40자 revision 또는 `unknown`)를 주면 그 revision의 run만 센다. 선택지(`harnesses`)는
 * 범위 필터 뒤·하네스 필터 전 run으로 만든다.
 */
export async function listExperiments(
  folder: string | null,
  sessionLimit: number = EXPERIMENT_DEFAULT_SESSIONS,
  scope: ExperimentScope = "all",
  groupBy: ExperimentGroupBy = "config",
  harness: string | null = null,
): Promise<ExperimentResponse> {
  const clamped = Math.min(Math.max(Math.floor(sessionLimit), 1), EXPERIMENT_MAX_SESSIONS);
  const db = await openStatsDb();
  if (!db) {
    return {
      folder,
      folders: [],
      scope,
      configs: [],
      runCount: 0,
      sessionCount: 0,
      excludedRunCount: 0,
      groupBy,
      harness,
      harnesses: [],
      unmeasured: [],
    };
  }
  try {
    // 선택지는 messages에 나온 폴더와 user_messages에 나온 폴더의 합집합이다.
    // 아직 모델 응답이 없어 messages에 행이 없는 세션의 폴더도 빠뜨리지 않는다.
    // 순서는 run 수(사용자 요청 수) 많은 순이다.
    const folders = db
      .query<{ folder: string }, []>(
        `SELECT f.folder AS folder FROM (
           SELECT folder FROM messages GROUP BY folder
           UNION
           SELECT folder FROM user_messages GROUP BY folder
         ) f LEFT JOIN user_messages u ON u.folder = f.folder
         GROUP BY f.folder ORDER BY COUNT(u.entry_id) DESC, f.folder ASC`,
      )
      .all()
      .map((row) => row.folder);
    // 부모 후보는 user_messages의 고유 session_file이다. user_messages와 messages를 바로 조인하면
    // (요청 수 × 응답 수)만큼 행이 불어나므로, 고유 파일마다 가장 늦은 응답 시각을 인덱스로 한 번씩만 읽는다.
    // 마지막 응답 시각이 같거나 없는 세션의 순서는 이전 GROUP BY가 내던 session_file 오름차순으로 못박는다.
    // DISTINCT의 방출 순서는 쿼리 계획에 달려 있어, 이 보조 키가 없으면 계획이 바뀔 때 동률의 순서가 달라진다.
    const parentRows = folder
      ? db
          .query<{ session_file: string }, [string]>(
            `SELECT u.session_file AS session_file
             FROM (SELECT DISTINCT session_file FROM user_messages WHERE folder = ?) u
             ORDER BY (SELECT MAX(timestamp) FROM messages WHERE session_file = u.session_file) DESC, u.session_file COLLATE BINARY ASC`,
          )
          .all(folder)
      : db
          .query<{ session_file: string }, []>(
            `SELECT u.session_file AS session_file
             FROM (SELECT DISTINCT session_file FROM user_messages) u
             ORDER BY (SELECT MAX(timestamp) FROM messages WHERE session_file = u.session_file) DESC, u.session_file COLLATE BINARY ASC`,
          )
          .all();
    // 자식 transcript를 먼저 버리고 나서 개수를 센다. 먼저 자르면 최근 세션이
    // 자식 행에 밀려 빠진다.
    const picked = parentRows
      .map((row) => row.session_file)
      .filter((file) => PARENT_TRANSCRIPT_RE.test(file))
      .slice(0, clamped);

    const grouped = new Map<string, { signature: string; roles: ExperimentConfigRole[]; runs: Observation[] }>();
    const harnessTimeline = await loadHarnessTimeline();
    const scopedRuns: Observation[] = [];
    // `attributed`는 역할 판정이 끝난 run만 남긴다. 제외 수를 세어 두면 화면이
    // "무엇을 빼고 센 값인지"를 숫자로 말할 수 있다.
    let sessionCount = 0;
    let excludedRunCount = 0;
    for (const parentFile of picked) {
      // 부모 transcript 경로에서 sessionId를 복원한다(`<ts>_<sessionId>.jsonl`).
      const base = parentFile.split(/[\\/]/).pop() ?? parentFile;
      const sessionId = base.endsWith(".jsonl")
        ? base.slice(0, -".jsonl".length).split("_").slice(1).join("_")
        : "";
      const details = buildSessionRuns(await loadSessionDataByParent(db, sessionId, parentFile), harnessTimeline);
      let contributed = false;
      for (const { row, built, unmeasured, rework } of details) {
        // 역할이 없거나 확정하지 못한 run은 비교할 역할 체계가 없다. 그룹화 전에 뺀다.
        if (scope === "attributed" && (built.roles.length === 0 || unmeasured.includes("role-unattributed"))) {
          excludedRunCount += 1;
          continue;
        }
        const detail: Observation = { ...row, unmeasured, rework };
        scopedRuns.push(detail);
        if (harness !== null
          && (harness === HARNESS_UNKNOWN_FILTER ? detail.harnessRevision !== null : detail.harnessRevision !== harness)) {
          continue;
        }
        contributed = true;
        // 묶음 키는 표시용 서명 문자열이 아니라 구조 identity다. 혼합 run은 단일 run과 합쳐지지 않는다.
        const key = groupBy === "harness"
          ? JSON.stringify([built.identity, detail.harnessRevision])
          : built.identity;
        const existing = grouped.get(key);
        if (existing) {
          existing.runs.push(detail);
        } else {
          grouped.set(key, { signature: detail.configSignature, roles: built.roles, runs: [detail] });
        }
      }
      if (contributed) sessionCount += 1;
    }

    const configs: ExperimentConfig[] = [...grouped.values()].map((group) => {
      const runs = group.runs;
      const wallClocks = runs.map((run) => run.wallClockMs);
      const busies = runs.map((run) => run.busyMs);
      const tokens = runs.map((run) => run.totalTokens);
      const costs = runs.map((run) => run.estimatedCostUsd);
      const starts = runs.map((run) => run.startedAt);
      return {
        signature: group.signature,
        roles: group.roles,
        runCount: runs.length,
        medianWallClockMs: median(wallClocks),
        medianBusyMs: median(busies),
        medianTotalTokens: median(tokens),
        medianEstimatedCostUsd: median(costs),
        totalEstimatedCostUsd: costs.reduce((sum, value) => sum + value, 0),
        unpricedRuns: runs.filter((run) => run.unpricedRequests > 0).length,
        untimedRuns: runs.filter(run => run.unmeasured.includes("busy-unrecorded")).length,
        reworkRuns: runs.filter(run => run.rework).length,
        errorRuns: runs.filter((run) => run.outcome === "error").length,
        childRunsAvg: runs.reduce((sum, run) => sum + run.childCount, 0) / runs.length,
        firstSeenAt: Math.min(...starts),
        lastSeenAt: Math.max(...starts),
        harnesses: countHarnesses(runs),
      };
    });
    if (groupBy === "harness") {
      // 같은 구성의 하네스별 묶음을 나란히 둔다. 구성 순서는 기본 보기와 같은 규칙(run 수, 최근 사용)이고
      // 그 안에서는 최근 하네스가 먼저 온다.
      const bySignature = new Map<string, { runCount: number; lastSeenAt: number }>();
      for (const config of configs) {
        const total = bySignature.get(config.signature) ?? { runCount: 0, lastSeenAt: config.lastSeenAt };
        total.runCount += config.runCount;
        total.lastSeenAt = Math.max(total.lastSeenAt, config.lastSeenAt);
        bySignature.set(config.signature, total);
      }
      configs.sort((a, b) => {
        const left = bySignature.get(a.signature) ?? { runCount: a.runCount, lastSeenAt: a.lastSeenAt };
        const right = bySignature.get(b.signature) ?? { runCount: b.runCount, lastSeenAt: b.lastSeenAt };
        return right.runCount - left.runCount
          || right.lastSeenAt - left.lastSeenAt
          || (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0)
          || b.lastSeenAt - a.lastSeenAt;
      });
    } else {
      configs.sort((a, b) => b.runCount - a.runCount || b.lastSeenAt - a.lastSeenAt);
    }

    const allRuns = [...grouped.values()].flatMap((group) => group.runs);
    return {
      folder,
      folders,
      scope,
      configs,
      runCount: allRuns.length,
      sessionCount,
      excludedRunCount,
      groupBy,
      harness,
      harnesses: countHarnesses(scopedRuns),
      unmeasured: unionUnmeasured(allRuns),
    };
  } finally {
    db.close();
  }
}
