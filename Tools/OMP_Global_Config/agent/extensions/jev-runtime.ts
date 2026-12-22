
import type { AsyncJobSnapshot, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { extractGuardBlock, parseOwnedPaths, readGuardField } from "./command-guard/task-guard";
import { CLAUDE_HIGH_MAKER_WARN_ABOVE, EXPENSIVE_MAKER_WARN_ABOVE, expensiveMakerOverflow, registerMakerRouting, workspaceOf, type Owner } from "./lib/maker-routing";
import { createQuietDelivery } from "./lib/quiet-delivery";
import { registerStartRejectFallback } from "./lib/start-reject-fallback";
import { onSessionLifecycle } from "./lib/session-identity";
import { readSpawnBrief, readSpawnSteps } from "./lib/spawn-brief.mjs";
import { LiveServices } from "./lib/turn-jobs";
import { didNotSucceed } from "./lib/tool-outcome";
import { assignTaskResultBlocks, createRoutingLedger, DEFAULT_LEDGER_PATH, deriveRevisionRelation, openHeldVerdicts, pickReportRevision, revisionRelationDiagnostic, scopedAttempts, type AttemptIdentity, type DispatchOwnership, type DispatchRecord, type OutcomeRecord, type RevisionRelation, type VerdictRecord } from "./lib/routing-ledger";
import {
  advanceTodoProgressState,
  assessTodoProgress,
  captureTodoBindings,
  createTodoProgressState,
  readPersistedTodoProgress,
  readTaskProgressMetadata,
  readTerminalValidation,
  readTodoSnapshot,
  type BoundTodoSnapshotItem,
  type TaskProgressMetadata,
  type TerminalValidationItem,
  type TodoProgressState,
} from "./lib/task-progress";

// Task admission is deterministic. This extension also observes execution,
// records attempts and verdicts, and delivers existing lifecycle advisories.

interface JudgeSettingsLike {
  getModelRoles(): Readonly<Record<string, string>>;
}

type FindScopedSettingsFn = (cwd?: string) => JudgeSettingsLike | undefined;

/** Runtime seams for isolated dispatch and cancellation tests. */
export interface JevRuntimeDeps {
  findScopedSettings?: FindScopedSettingsFn;
  /** 발주 이력 JSON Lines 경로. 테스트는 임시 경로를 주입한다. 기본은 실행 프로필 agent 루트다. */
  ledgerPath?: string;
  scheduleCancelPoll?: (callback: () => void, delayMs: number) => () => void;
}

// ---------------------------------------------------------------------------
// 정본 설정 키 — 값은 Settings에서 읽고 상수로 복제하지 않는다.
// ---------------------------------------------------------------------------

const ADVISORY_CUSTOM_TYPE = "jev-runtime-advisory";




// ---------------------------------------------------------------------------
// TASK_GUARD 메타데이터 추출 — 본문은 judge에 보내지 않고 필드만 읽는다.
// ---------------------------------------------------------------------------

interface TaskGuardMeta {
  purpose?: string;
  ownedPaths: string[];
  progress: TaskProgressMetadata;
}

function extractTaskGuardMeta(task: string): TaskGuardMeta {
  const block = extractGuardBlock(task)?.block ?? "";
  return {
    purpose: readGuardField(block, "PURPOSE")?.toLowerCase(),
    ownedPaths: parseOwnedPaths(readGuardField(block, "OWNED_PATHS")),
    progress: readTaskProgressMetadata(task),
  };
}

/** 원 요청·명시 조향의 대화 위치. 발췌는 싣지 않는다(2026-10-28: pre-review 알림 588K자 중 발췌가 337K자였다). */
interface ReviewRequest {
  original: string;
  steering: string[];
  omittedSteering: number;
}

interface ReviewOrigin {
  request?: ReviewRequest;
  conversationSource?: string;
  briefSource: string;
}

interface SpawnedTaskMeta {
  /** tasks[] 배열 위치 — tool_result progress row의 index와 대응한다. */
  index: number;
  name?: string;
  agent?: string;
  guard: TaskGuardMeta;
  /** Spawn 시점의 exact TodoTracker incarnation. 늦은 결과는 이 identity로 구별한다. */
  todoBindings: ReadonlyMap<string, number>;
  /** Spawn 시점에 캡처한 발주 identity. settle outcome은 name 조회가 아니라 이 값으로 잇는다. */
  identity?: AttemptIdentity;
  /** spawn progress row의 canonical child id(= agent:// target). */
  agentId?: string;
  /** 그 spawn이 등록된 async jobId. details가 단일 spawn의 jobId를 줄 때만 채운다. */
  jobId?: string;
  /** core spawn의 격리 요청(항목 값 우선, 없으면 상위 값). */
  workspace: DispatchOwnership["workspace"];
  reviewOrigin?: ReviewOrigin;
}

function extractSpawnedTasks(
  input: Record<string, unknown>,
  currentTodos: readonly BoundTodoSnapshotItem[],
): SpawnedTaskMeta[] {
  const items: unknown[] = Array.isArray(input.tasks) ? input.tasks : [input];
  const tasks: SpawnedTaskMeta[] = [];
  for (const [index, raw] of items.entries()) {
    const task = readSpawnBrief(raw);
    if (task === undefined) continue;
    const item = raw as Record<string, unknown>;
    const guard = extractTaskGuardMeta(task);
    tasks.push({
      index,
      ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
      ...(typeof item.agent === "string" && item.agent.trim()
        ? { agent: item.agent.trim().toLowerCase() }
        : {}),
      guard,
      todoBindings: captureTodoBindings(guard.progress, currentTodos),
      workspace: workspaceOf(input, item),
    });
  }
  return tasks;
}

function textContent(content: unknown): string {
  return Array.isArray(content)
    ? content
        .flatMap((part) =>
          part && typeof part === "object" && "type" in part && part.type === "text" &&
          "text" in part && typeof part.text === "string"
            ? [part.text]
            : [],
        )
        .join("\n")
    : typeof content === "string"
      ? content
      : "";
}

// 정리 대상과 자기 명령의 경로 leaf 또는 glob prefix만 비교한다. 범용 자연어 유사성은 차단 근거가 아니다.
function cleanupTargets(command: string): string[] {
  const artifactCleanup = command.split(/[;&|\r\n]+/u).some((segment) =>
    /^\s*(?:(?:powershell|pwsh)(?:\.exe)?\b.*?-File\s+)?["']?(?:\S*[/\\])?deploy-live\.ps1\b/iu.test(segment)
    && /-CleanupArtifacts\b/iu.test(segment) && /-ConfirmCleanup\b/iu.test(segment));
  if (artifactCleanup) return [".cuelo-", ".omp-web-"];
  const targets: string[] = [];
  for (const segment of command.split(/[;&|\r\n]+/u)) {
    const invocation = /^\s*(?:(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b.*?-Command\s+["']?\s*|cmd(?:\.exe)?\s+\/c\s+)?(rm|Remove-Item|rd|rmdir)\b/iu.exec(segment);
    if (!invocation) continue;
    const verb = invocation[1]!.toLowerCase();
    const args = segment.slice(invocation[0].length).match(/"[^"]*"|'[^']*'|[^\s]+/gu)
      ?.map((token) => token.replace(/^['"]|['"]$/gu, "")) ?? [];
    const recursive = verb === "remove-item" || verb === "rd" || verb === "rmdir"
      || args.some((arg) => /^-[a-z]*r[a-z]*$/iu.test(arg));
    if (!recursive) continue;
    const pathFlag = args.findIndex((arg) => /^-(?:LiteralPath|Path)$/iu.test(arg));
    const paths = pathFlag >= 0 ? [args[pathFlag + 1]] : args.filter((arg) => !/^(?:-|\/[sq]\b)/iu.test(arg));
    for (const path of paths) {
      const leaf = path?.replace(/\\/gu, "/").replace(/\/+$/u, "").split("/").at(-1)?.split(/[*?[]/u)[0]?.toLowerCase();
      if (leaf && leaf.length >= 3) targets.push(leaf);
    }
  }
  return targets;
}

function jobMentionsTarget(command: string, target: string): boolean {
  if (target === ".cuelo-" || target === ".omp-web-") {
    return new RegExp(`(?:^|[^\\w.-])\\${target}(?:\\*|(?:stage|rollback)-)`, "iu").test(command);
  }
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  if (new RegExp(`(?:^|[^\\w.-])${escaped}(?=$|[^\\w.-])`, "iu").test(command)) return true;
  // 진행 중인 du -sh .cuelo-stage-*처럼 명령 쪽이 더 넓은 glob인 경우.
  for (const match of command.matchAll(/(?:^|[^\w.-])([\w.-]+)\*/gu)) {
    const prefix = match[1]?.toLowerCase();
    if (prefix && prefix.length >= 3 && target.startsWith(prefix)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// settled task job 추출 — async-result와 `wait`·`read proc://`의 details jobs[] 공통.
// ---------------------------------------------------------------------------


interface SettledJobMeta {
  jobId: string;
  /** canonical child id(= agent:// target). settled job이 싣지 않으면 undefined이며 추측으로 채우지 않는다. */
  agentId?: string;
  label?: string;
  durationMs?: number;
  /** 실제 async job terminal 상태. 관측한 값이 completed|failed|cancelled일 때만 있고, 없으면 미상이다(성공으로 추정하지 않는다). */
  status?: OutcomeRecord["status"];
  schemaStatus?: string;
  hasData: boolean;
  /** data.validation 맵에서 state가 unverified/pending 계열인 항목 수. */
  unverifiedCount?: number;
  /** data.unresolved 배열 길이. */
  unresolvedCount?: number;
  validationRows?: number;
  unresolvedNote?: boolean;
  hasError: boolean;
  terminalRevision?: string;
  /** 정산 job 행(core job snapshot)의 resolvedModel. 실행 끝에 실제로 응답한 모델이며 없으면 미관측이다. */
  resolvedModel?: string;
  validation: Record<string, TerminalValidationItem>;
}

interface TerminalReportMeta {
  revision?: string;
  validation: Record<string, TerminalValidationItem>;
  validationRows?: number;
  unresolvedNote?: boolean;
  /** 보고의 unresolved 배열 길이. schema.data든 완결된 본문 JSON이든 같은 규칙으로 읽는다. */
  unresolvedCount?: number;
}

interface ReviewStructuralReport {
  jobId: string;
  evidenceLocators: string[];
  validationRows?: number;
  unresolvedNote?: boolean;
  schemaStatus: string | null;
  hasData: boolean;
  unverifiedCount: number | null;
  unresolvedCount: number | null;
  hasError: boolean;
  terminalRevisionPresent: boolean;
  todoCoverageObserved: boolean;
  todoMetadataValid: boolean | null;
  todoTaskTitleValid: boolean | null;
  todoExpectedCount: number | null;
  todoCurrentMissingCount: number | null;
  todoDuplicateCurrentCount: number | null;
  todoStaleBindingCount: number | null;
  todoUnboundBindingCount: number | null;
  todoValidationCoveredCount: number | null;
  todoValidationMetCount: number | null;
  todoValidationEvidenceMissingCount: number | null;
  todoValidationWaitingCount: number | null;
  todoReadyForMainAcceptanceCount: number | null;
  todoMainAcceptedCount: number | null;
  todoUnattributedCompletedCount: number | null;
  todoPartialCompletion: boolean | null;
  todoReworkLinked: boolean | null;
}

interface StructuralCountObservation {
  locator: string;
  value: number | null;
}


function readTerminalReport(data: unknown, resultText: string): TerminalReportMeta {
  let record: Record<string, unknown> | undefined;
  let trimmed = "";
  if (data && typeof data === "object" && !Array.isArray(data)) {
    record = data as Record<string, unknown>;
  } else {
    const envelope =
      /<output>\s*([\s\S]*?)\s*<\/output>/i.exec(resultText)?.[1] ??
      /<preview\b[^>]*>\s*([\s\S]*?)\s*<\/preview>/i.exec(resultText)?.[1] ??
      resultText;
    trimmed = envelope.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) record = parsed as Record<string, unknown>;
    } catch {
      // 5KB 초과 task preview는 JSON 뒷부분이 잘릴 수 있다. 완결된 revision만 복구한다.
    }
  }
  // schema.data든 완결된 본문 JSON이든 같은 규칙으로 읽는다(#21).
  if (record) {
    return {
      ...(pickReportRevision(record) ? { revision: pickReportRevision(record) } : {}),
      validation: readTerminalValidation(record),
      // A list has no exact acceptance keys. Point to the original rows for
      // inspection without inventing bindings or marking TODOs as verified.
      ...(Array.isArray(record.validation) && record.validation.length ? { validationRows: record.validation.length } : {}),
      ...(Array.isArray(record.unresolved) ? { unresolvedCount: record.unresolved.length }
        : typeof record.unresolved === "string" && record.unresolved.trim() ? { unresolvedNote: true } : {}),
    };
  }
  const revisionMatch = /"revision"\s*:\s*("(?:\\.|[^"\\])*")/.exec(trimmed);
  let revision: string | undefined;
  if (revisionMatch?.[1]) {
    try {
      const parsed = JSON.parse(revisionMatch[1]);
      if (typeof parsed === "string" && parsed.trim()) revision = parsed.trim();
    } catch {
      // 잘린 JSON string은 revision 증거로 쓰지 않는다.
    }
  }
  return {
    ...(revision ? { revision } : {}),
    validation: {},
  };
}

function readSettledTaskJobs(
  details: unknown,
  content?: unknown,
  completionFor?: (jobId: string, completion: unknown) => { output?: string; agentId?: string; ignore?: boolean },
): SettledJobMeta[] {
  const jobs = (details as { jobs?: unknown } | undefined)?.jobs;
  if (!Array.isArray(jobs)) return [];
  const resultBlocks = [...textContent(content).matchAll(/<task-result\b[\s\S]*?<\/task-result>/gi)]
    .map((match) => match[0]);
  // 한 알림에 블록 없는 재개 job이 섞이면 순서 짝짓기가 어긋난다. 블록 id를 jobId·agentId·label과 맞춘다.
  const blockByJob = assignTaskResultBlocks(resultBlocks, jobs.flatMap((job) => {
    const record = job && typeof job === "object" ? job as Record<string, unknown> : undefined;
    if (!record || (record.type !== undefined && record.type !== "task") || record.status === "running" || record.status === "pending") return [];
    const jobId = typeof record.jobId === "string" ? record.jobId : typeof record.id === "string" ? record.id : undefined;
    return jobId ? [{ jobId, ...(typeof record.agentId === "string" ? { agentId: record.agentId } : {}), ...(typeof record.label === "string" ? { label: record.label } : {}) }] : [];
  }));
  const settled: SettledJobMeta[] = [];
  let resultBlockIndex = 0;
  for (const job of jobs) {
    if (!job || typeof job !== "object") continue;
    const record = job as Record<string, unknown>;
    if (record.type !== undefined && record.type !== "task") continue;
    if (record.status === "running" || record.status === "pending") continue;
    const jobId =
      typeof record.jobId === "string"
        ? record.jobId
        : typeof record.id === "string"
          ? record.id
          : undefined;
    if (!jobId) continue;
    const schema = (record.schema ?? record.structured) as Record<string, unknown> | undefined;
    const data = schema?.data;
    const resultText =
      typeof record.resultText === "string"
        ? record.resultText
        : blockByJob[resultBlockIndex] ?? (jobs.length === 1 ? textContent(content) : "");
    resultBlockIndex += 1;
    const completion = completionFor?.(jobId, record.completion);
    if (completion?.ignore) continue;
    const terminal = readTerminalReport(data, completion?.output ?? resultText);
    const meta: SettledJobMeta = {
      jobId,
      ...(completion?.agentId ? { agentId: completion.agentId } : typeof record.agentId === "string" && record.agentId ? { agentId: record.agentId } : {}),
      ...(typeof record.label === "string" ? { label: record.label } : {}),
      ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
      ...(record.status === "completed" || record.status === "failed" || record.status === "cancelled" ? { status: record.status } : {}),
      ...(typeof schema?.status === "string" ? { schemaStatus: schema.status } : {}),
      hasData: data !== undefined,
      hasError: typeof schema?.error === "string" || record.status === "failed",
      ...(terminal.revision ? { terminalRevision: terminal.revision } : {}),
      ...(typeof record.resolvedModel === "string" && record.resolvedModel.trim() ? { resolvedModel: record.resolvedModel.trim() } : {}),
      validation: terminal.validation,
      validationRows: terminal.validationRows,
      unresolvedNote: terminal.unresolvedNote,
    };
    const validationEntries = Object.values(terminal.validation);
    if (validationEntries.length > 0) {
      meta.unverifiedCount = validationEntries.filter(
        (entry) => entry.state !== "met" || !entry.evidencePresent,
      ).length;
    }
    if (terminal.unresolvedCount !== undefined) meta.unresolvedCount = terminal.unresolvedCount;
    settled.push(meta);
  }
  return settled;
}
/** 이 task 호출 안에서 끝난 child 하나의 terminal 관측. core SingleResult(details.results[])에서만 읽는다. */
interface InlineTaskResult {
  /** SingleResult.id = canonical child id(= agent:// target). */
  agentId: string;
  status: OutcomeRecord["status"];
  durationMs?: number;
  terminalRevision?: string;
  /** SingleResult.resolvedModel·resolvedModelIsFallback. 실제로 응답한 모델과 그것이 대체 체인의 결과인지다. */
  resolvedModel?: string;
  resolvedModelIsFallback?: boolean;
}

/**
 * task tool_result의 results[]는 이 호출 안에서 실행을 마친 child다(async.enabled=false·blocking agent·실행 뒤 단계 실패의 salvage).
 * async 발주 영수증의 results는 비어 있다. SingleResult.index가 tasks[] 위치이고 없으면 배열 위치를 쓴다.
 * 상태는 core async job과 같은 규칙이다: aborted·exitCode≠0·error는 failed(core가 그 job을 failed로 끝낸다), schema error도 async
 * 정산처럼 failed이고, 나머지만 completed다. results가 있다는 것만으로 성공으로 보지 않는다.
 */
function readInlineResults(results: unknown): Map<number, InlineTaskResult> {
  const inline = new Map<number, InlineTaskResult>();
  if (!Array.isArray(results)) return inline;
  for (const [position, row] of results.entries()) {
    if (!row || typeof row !== "object") continue;
    const record = row as { index?: unknown; id?: unknown; exitCode?: unknown; error?: unknown; aborted?: unknown; output?: unknown; durationMs?: unknown; structuredOutput?: unknown; resolvedModel?: unknown; resolvedModelIsFallback?: unknown };
    if (typeof record.id !== "string" || !record.id) continue;
    const structured = record.structuredOutput && typeof record.structuredOutput === "object"
      ? record.structuredOutput as { data?: unknown; error?: unknown }
      : undefined;
    const failed = record.aborted === true || record.exitCode !== 0 || typeof record.error === "string" || typeof structured?.error === "string";
    const terminal = readTerminalReport(structured?.data, typeof record.output === "string" ? record.output : "");
    inline.set(typeof record.index === "number" ? record.index : position, {
      agentId: record.id,
      status: failed ? "failed" : "completed",
      ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
      ...(terminal.revision ? { terminalRevision: terminal.revision } : {}),
      ...(typeof record.resolvedModel === "string" && record.resolvedModel.trim() ? { resolvedModel: record.resolvedModel.trim() } : {}),
      ...(typeof record.resolvedModelIsFallback === "boolean" ? { resolvedModelIsFallback: record.resolvedModelIsFallback } : {}),
    });
  }
  return inline;
}
function renderStructuralCount(
  label: string,
  observations: StructuralCountObservation[],
): string {
  if (observations.length === 0) return `${label}=해당 없음`;
  const observed = observations.filter((entry) => entry.value !== null);
  const unobserved = observations.filter((entry) => entry.value === null);
  if (observed.length === 0) {
    return `${label}=미관측(${unobserved.length}건:${unobserved.map((entry) => entry.locator).join(",")})`;
  }
  const total = observed.reduce((sum, entry) => sum + (entry.value ?? 0), 0);
  const unobservedSuffix = unobserved.length > 0
    ? `+미관측(${unobserved.length}건:${unobserved.map((entry) => entry.locator).join(",")})`
    : "";
  return `${label}=${total}${unobservedSuffix}`;
}

function summarizeStructuralReports(reports: ReviewStructuralReport[]) {
  return {
    details: reports.map((report) => {
      let normalCount = 0;
      const problem: Record<string, unknown> = {};
      const unobserved: string[] = [];
      const recordCount = (key: string, value: number | null, positiveIsProblem: boolean): void => {
        if (value === null) {
          unobserved.push(key);
        } else if (positiveIsProblem && value > 0) {
          problem[key] = value;
        } else {
          normalCount += 1;
        }
      };

      if (report.schemaStatus === null) unobserved.push("schemaStatus");
      else if (report.schemaStatus === "valid") normalCount += 1;
      else problem.schemaStatus = report.schemaStatus;
      if (report.hasData) normalCount += 1;
      else problem.hasData = false;
      if (report.hasError) problem.hasError = true;
      else normalCount += 1;
      if (report.terminalRevisionPresent) normalCount += 1;
      else problem.terminalRevisionPresent = false;
      recordCount("unverifiedCount", report.unverifiedCount, true);
      recordCount("unresolvedCount", report.unresolvedCount, true);
      normalCount += 1;

      if (report.todoCoverageObserved) {
        if (report.todoMetadataValid === null) unobserved.push("todoMetadataValid");
        else if (report.todoMetadataValid) normalCount += 1;
        else problem.todoMetadataValid = false;
        if (report.todoTaskTitleValid === null) unobserved.push("todoTaskTitleValid");
        else if (report.todoTaskTitleValid) normalCount += 1;
        else problem.todoTaskTitleValid = false;
        const todoIssueCountKeys = [
          "todoCurrentMissingCount",
          "todoDuplicateCurrentCount",
          "todoStaleBindingCount",
          "todoUnboundBindingCount",
          "todoValidationEvidenceMissingCount",
          "todoValidationWaitingCount",
          "todoUnattributedCompletedCount",
        ] as const;
        for (const key of todoIssueCountKeys) recordCount(key, report[key], true);
        const todoInformationalCountKeys = [
          "todoExpectedCount",
          "todoValidationCoveredCount",
          "todoValidationMetCount",
          "todoReadyForMainAcceptanceCount",
          "todoMainAcceptedCount",
        ] as const;
        for (const key of todoInformationalCountKeys) recordCount(key, report[key], false);
        if (report.todoPartialCompletion === null) unobserved.push("todoPartialCompletion");
        else if (report.todoPartialCompletion) problem.todoPartialCompletion = true;
        else normalCount += 1;
        if (report.todoReworkLinked === null) unobserved.push("todoReworkLinked");
        else normalCount += 1;
      }

      // 빈 칸은 싣지 않는다: 문제·미관측·증거가 없는 보고는 locator와 normalCount만 남는다.
      return {
        locator: report.jobId,
        normalCount,
        ...(report.validationRows ? { inspect: `validation[0..${report.validationRows - 1}] (unmapped)` } : {}),
        ...(report.unresolvedNote ? { inspectUnresolved: "unresolved (text, count unknown)" } : {}),
        ...(Object.keys(problem).length > 0 ? { problem } : {}),
        ...(unobserved.length > 0 ? { unobserved } : {}),
        ...(report.evidenceLocators.length > 0 ? { evidenceLocators: report.evidenceLocators } : {}),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// advisory 렌더링
// ---------------------------------------------------------------------------

function renderAdvisory(placement: string, note: string): string {
  return `[JevRuntime:${placement}] ${note}`;
}

/** 원 요청 위치 한 줄. 이 session을 가리키는 접두는 한 번만 적는다. */
function renderReviewSources(rows: readonly string[], sessionId: string): string {
  const prefix = `session:${sessionId}/`;
  const text = rows.join("; ");
  return sessionId && text.includes(prefix) ? `원 요청 위치(session:${sessionId}): ${text.replaceAll(prefix, "")}` : `원 요청 위치: ${text}`;
}

// ---------------------------------------------------------------------------
// 미회신 조향 체크포인트 — known maker의 편집 전 체크포인트(`irc:incoming` 관측)를 받은 뒤
// Main이 그 Maker에게 `write agent://<id>`로 답하지 않은 채 다시
// wait하면 알린다. Maker는 답이 올 때까지 트리거 편집만 보류하고 독립 작업을 계속한다.
// 18.3.0 `write agent://`는 replyTo를 싣지 못하므로 수신 뒤 같은 Maker로 가는 첫 DM을 답으로 본다.
// 2026-09-24 실측: 대규모 위임에서 미회신 체크포인트 2통이 Maker를 합계 510초 멈췄다.
// ---------------------------------------------------------------------------

const CHECKPOINT_LOCATION = /(?:^|\n)\s*(?:위치|LOCATION)\s*:/;
const CHECKPOINT_INVARIANTS = /(?:^|\n)\s*(?:불변식|INVARIANTS)\s*:/;
const AGENT_URL = /^agent:\/\/([^/?#]+)$/;
const PROC_KILL_URL = /^proc:\/\/([^/?#]+)\/kill$/;

/**
 * IRC의 `irc:incoming` 관측(details.message)이 체크포인트 형식이면 {id, from}을 돌려준다.
 * 코어 18.19.0은 wait 결과가 아니라 별도 user turn으로 전달한다. wake relay는 Maker의 DM이 아니라 제외한다.
 */
function readIncomingCheckpoint(record: unknown): { id: string; from: string } | undefined {
  if (!record || typeof record !== "object") return undefined;
  const { id, from, message, wakeRelay } = record as Record<string, unknown>;
  if (wakeRelay === true || typeof id !== "string" || typeof from !== "string") return undefined;
  const text = typeof message === "string" ? message : "";
  return CHECKPOINT_LOCATION.test(text) && CHECKPOINT_INVARIANTS.test(text) ? { id, from } : undefined;
}

/** 모양을 모르는 레코드의 한 필드. 값 검증은 호출부가 한다. */
function fieldOf(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;
}

export function createJevRuntime(deps: JevRuntimeDeps = {}) {
  return function jevRuntime(pi: ExtensionAPI): void {
    /** toolCallId → spawn된 task 메타. pre-dispatch 중복 판정의 기존 maker 목록. */
    const liveMakers = new Map<string, SpawnedTaskMeta[]>();
    /** jobId → {callId, taskIndex}. settle 시 해당 child만 liveMakers에서 닫는다. */
    const jobIndex = new Map<string, { callId: string; taskIndex: number }>();
    /**
     * 완료/parked 뒤에도 같은 session에서 `write agent://` 대상으로 식별할 수 있었던 maker. 표시 이름은 별도 task 호출에서 재사용되고
     * core가 실제 child를 Fix·Fix-2처럼 구분하므로, 키는 이름이 아니라 그 spawn(assignment)이다. 각 child의 소유 경로·identity를 따로 보존한다.
     */
    const knownMakers = new Map<string, SpawnedTaskMeta>();
    /** 이미 판정한 경계. */
    const judgedReviews = new Set<string>();
    /** Session-scoped attempt notices survive same-session reloads independently of settlement. */
    const advisedReviews = new Set<string>();
    /** 같은 실행의 startTime이 확인된 경우 session 복귀 후에도 재전달을 구분한다. */
    const advisedReviewRuns = new Set<string>();
    /** 수신했지만 그 뒤 같은 Maker에게 아직 답하지 않은 체크포인트: sender → messageId. */
    const pendingCheckpoints = new Map<string, string>();
    /** 미회신 advisory를 이미 낸 체크포인트 id. */
    const advisedCheckpoints = new Set<string>();

    /** canonical agentId가 정확히 같은 child가 우선이다. 일치하는 agentId가 없을 때만 표시 이름으로 가장 최근 child를 찾는다. */
    function knownMakerForTarget(target: string): SpawnedTaskMeta | undefined {
      let byName: SpawnedTaskMeta | undefined;
      for (const owner of knownMakers.values()) {
        if (owner.agentId === target) return owner;
        if (owner.name === target) byName = owner;
      }
      return byName;
    }

    function noteCheckpoint(record: unknown): void {
      const checkpoint = readIncomingCheckpoint(record);
      if (checkpoint && knownMakerForTarget(checkpoint.from)) {
        pendingCheckpoints.set(checkpoint.from, checkpoint.id);
      }
    }
    /** TASK_TITLE/TODO_TASKS consumer state: TodoTracker incarnation과 explicit Main `done` receipt. */
    let todoProgressState: TodoProgressState = createTodoProgressState();
    /** 같은 owner+frozen revision의 TODO coverage는 한 번만 판정한다. */
    const reviewedTodoRevisions = new Set<string>();
    /** 원래 bash tool_call 명령과 성공한 비동기 결과 id 또는 서비스 이름의 연결. */
    const pendingBashCommands = new Map<string, string>();
    const bashJobs = new Map<string, string>();
    const bashServices = new LiveServices();
    const scheduleCancelPoll = deps.scheduleCancelPoll ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });

    // Local session context only: never persist private prompts in the routing ledger.
    let currentReviewRequest: ReviewRequest | undefined;
    let reviewMessageSequence = 0;
    const pendingReviewOrigins = new Map<string, ReviewOrigin>();
    // task 호출이 시작된 시각. inline child의 실제 시작 시각의 상한이다.
    const taskCallStarts = new Map<string, number>();

    function captureReviewRequest(message: { timestamp?: number; steering?: boolean }, ctx: ExtensionContext): void {
      const item = `session:${ctx.sessionManager.getSessionId()}/message:${message.timestamp ?? `observed-${++reviewMessageSequence}`}`;
      if (message.steering && currentReviewRequest) {
        currentReviewRequest.steering.push(item);
        if (currentReviewRequest.steering.length > 4) {
          currentReviewRequest.steering.shift();
          currentReviewRequest.omittedSteering += 1;
        }
      } else {
        currentReviewRequest = { original: item, steering: [], omittedSteering: 0 };
      }
    }
    const baseLedger = createRoutingLedger(deps.ledgerPath ?? DEFAULT_LEDGER_PATH, (error) => {
      pi.logger.warn("jev-runtime: routing ledger 기록 실패(발주는 계속)", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    // 시작 거절은 별도 원장 행이다. 새 child를 띄우지 않는다.
    const startReject = registerStartRejectFallback(pi, {
      record: (record) => { baseLedger.append(record); },
    });
    // spawn으로 실제 관측된 attempt. routing_verdict는 여기 있는 identity만 받는다.
    // 상태를 함께 두어 실행 중 attempt를 완료로 오인하지 않게 하고, session_start에서 원장 scoped 기록으로 복원한다.
    // ownership은 그 attempt dispatch의 소유 계약(과거 row는 null=미상), restored는 session_start 원장 복원 계열이다.
    // sourceRevision은 그 attempt의 terminal report가 실제로 낸 revision이며, 관측하지 못했으면 null(미상)이다. 추정으로 채우지 않는다.
    type ObservedAttempt = AttemptIdentity & {
      name: string;
      status: "running" | OutcomeRecord["status"];
      ownership: DispatchOwnership | null;
      restored: boolean;
      sourceRevision: string | null;
      hasVerdict?: true;
      verdictReminded?: true;
    };
    const observedAttempts = new Map<string, ObservedAttempt>();
    /** outcome을 이미 기록한 attempt. 같은 attempt를 두 번 소비하지 않는다. */
    const settledAttempts = new Set<string>();
    /** settle로 이미 소비한 async jobId. 채널(via)과 무관하게 중복 소비하지 않는다. */
    const consumedJobs = new Set<string>();
    /**
     * terminal status를 싣지 못한 관측으로 정산을 보류한 job: jobId → 그 attempt와 그 실행의 시작 시각. 첫 관측의 dedupe가 뒤이은
     * wait·`read proc://`의 권위 status 관측을 막지 않게 한다. 같은 실행 근거(snapshot row 시작 시각 일치)가 있을 때만 그 attempt에
     * outcome을 한 번 남긴다. core는 evict 뒤 같은 jobId를 재사용하므로 jobId만으로 옛 attempt에 status를 붙이지 않는다.
     */
    const statusPending = new Map<string, { attemptId: string; runStart?: number; terminalRevision?: string; durationMs?: number; resolvedModel?: string }>();
    /** attempt 실행의 시작 시각: spawn·재개 binding 때 core snapshot의 exact jobId row에서 본 값. 같은 실행 판정의 근거다. */
    const runStarts = new Map<string, number>();
    /** 끝났지만 terminal status를 관측하지 못한 attempt. 실행 중이 아니므로 REWORK 재개를 연다. outcome은 미상으로 남는다. */
    const unobservedEnds = new Set<string>();
    /**
     * 성공한 `write proc://<jobId>/kill` receipt가 가리킨 실행 중 attempt: jobId → attempt와 그 실행의 시작 시각.
     * core cancel은 abort 요청 직후 반환하고 cancelled job은 async-result를 보내지 않는다. receipt는 종료가 아니므로, 같은 실행의
     * snapshot row가 cancelled이고 endTime이 생긴 뒤에만 owner 경계에서 cancelled로 정산한다. 그 전에는 owner 보호를 유지한다.
     */
    const pendingCancels = new Map<string, { attemptId: string; runStart: number }>();
    /** 취소 요청 row를 다시 보는 다음 관측 timer. pendingCancels가 비거나 세션이 바뀌면 취소한다. */
    let cancelPoll: (() => void) | undefined;
    /** 세션 전환·종료마다 올린다. 이전 세대의 늦은 timer callback은 새 세션의 상태를 건드리지 않는다. */
    let cancelPollGeneration = 0;
    const CANCEL_OBSERVATION_MS = 2_000;
    /** 명시 REWORK 전송이 성공해 열린 재개 attempt. agentId → 그 전송 직후 관측한 정확한 새 jobId와 전송 시각. */
    const resumeByAgent = new Map<string, { attemptId: string; jobId: string; sentAt: number }>();
    /** 전송별 snapshot을 보존해 같은 actor로 겹친 DM도 서로의 기준선을 덮지 않는다. */
    const preWriteJobs = new Map<string, { known: Set<string>; sentAt: number }>();
    /** 성공한 REWORK receipt. 새 job이 실제 snapshot에 나타나기 전에는 attempt를 만들지 않는다. */
    const pendingResume = new Map<string, { priorJobs: ReadonlySet<string>; sourceAttemptId: string; sentAt: number }>();
    /** 재사용 jobId로 온 재개 실행 중 이미 검수한 실행(`jobId@startTime`). 같은 실행은 채널과 무관하게 한 번만 본다. */
    const judgedResumeRuns = new Set<string>();
    const VERDICTS = ["accepted", "rework", "held"] as const;
    type VerdictInput = {
      /** 생략하면 현재 session이고, 주면 현재 session과 같아야 한다. */
      sessionId?: string;
      /** 생략하면 관측된 attempt의 assignment이고, 주면 그 값과 같아야 한다. */
      assignmentId?: string;
      attemptId: string; verdict: string;
      reason: string; revision?: string; integratedFrom?: string; evidenceLocators?: string[]; appliedLessons?: string[];
    };
    /**
     * Main 명시 수용 판정 기록. advisory 원장에 한 줄 append할 뿐 gate도 LLM 호출도 아니다.
     * 잘못된 identity나 근거 부족, 저장 실패는 조용히 성공으로 넘기지 않고 오류로 돌려준다.
     */
    function recordVerdict(request: VerdictInput, ctxSessionId: string):
      | { ok: true; record: VerdictRecord }
      | { ok: false; error: string; knownAttemptIds: string[] } {
      const attemptId = request.attemptId.trim();
      const sessionId = (request.sessionId ?? "").trim() || ctxSessionId.trim();
      const assignmentId = (request.assignmentId ?? "").trim() || observedAttempts.get(attemptId)?.assignmentId || "";
      const reason = request.reason.trim();
      const revision = (request.revision ?? "").trim();
      const evidenceLocators = (request.evidenceLocators ?? []).map((value) => value.trim()).filter(Boolean);
      const appliedLessons = [...new Set((request.appliedLessons ?? []).map((value) => value.trim()).filter(Boolean))];
      const integratedFrom = (request.integratedFrom ?? "").trim();
      if (!attemptId) {
        return { ok: false, error: "attemptId가 필요합니다. task의 spawn advisory에 있는 실제 attemptId를 쓰세요.", knownAttemptIds: [] };
      }
      // 요청 값만 믿지 않고 실제 현재 session과 대조한다.
      if (sessionId !== ctxSessionId.trim()) {
        return { ok: false, error: "요청 sessionId가 현재 session과 다릅니다. 이 session에서 관측된 attempt만 판정할 수 있습니다.", knownAttemptIds: [] };
      }
      if (!(VERDICTS as readonly string[]).includes(request.verdict)) {
        return { ok: false, error: `verdict는 accepted|rework|held 중 하나여야 합니다. 받은 값: ${request.verdict || "<없음>"}`, knownAttemptIds: [] };
      }
      const observed = observedAttempts.get(attemptId);
      if (!observed || observed.sessionId !== sessionId || observed.assignmentId !== assignmentId) {
        return {
          ok: false,
          error: "이 session에서 spawn으로 관측된 attempt가 아닙니다(stale identity이거나 아직 spawn되지 않은 prepared attempt). spawn/pre-review advisory의 실제 attemptId를 쓰세요.",
          knownAttemptIds: [...observedAttempts.values()].map((entry) => entry.attemptId),
        };
      }
      if (!reason) return { ok: false, error: "판정 근거 reason이 필요합니다.", knownAttemptIds: [] };
      if (request.verdict !== "held" && (!revision || evidenceLocators.length === 0)) {
        return { ok: false, error: `${request.verdict} 판정에는 비어 있지 않은 revision과 evidenceLocators 최소 1개가 필요합니다.`, knownAttemptIds: [] };
      }
      // 수용은 완료를 실제로 관측한 attempt에만 유효하다.
      if (request.verdict === "accepted" && observed.status !== "completed") {
        return { ok: false, error: `accepted는 완료가 관측된 attempt에만 쓸 수 있습니다. 현재 실행 상태: ${observed.status}`, knownAttemptIds: [] };
      }
      // 원 revision과 검수 revision의 관계는 advisory 기록이다. 다르거나 미상이어도 막지 않고, 조용히 같은 결과로 취급하지 않도록
      // 관계와 진단을 남긴다. integratedFrom은 Main의 명시 연결 주장일 뿐이며 실제 검수 근거는 reason·evidenceLocators가 담당한다.
      const sourceRevision = observed.sourceRevision;
      const relation = deriveRevisionRelation({ sourceRevision, revision, integratedFrom });
      const revisionRelation: RevisionRelation = relation.relation;
      const diagnostic = revisionRelationDiagnostic(relation, { sourceRevision, revision, integratedFrom, attempt: observed.attempt });
      const record: VerdictRecord = {
        type: "verdict",
        ts: new Date().toISOString(),
        sessionId: observed.sessionId,
        assignmentId: observed.assignmentId,
        attempt: observed.attempt,
        attemptId: observed.attemptId,
        agentId: observed.agentId,
        jobId: observed.jobId,
        verdict: request.verdict as VerdictRecord["verdict"],
        revision: revision || null,
        sourceRevision,
        revisionRelation,
        revisionRelationCause: relation.cause,
        ...(integratedFrom ? { integratedFrom } : {}),
        evidenceLocators,
        reason,
        ...(appliedLessons.length > 0 ? { appliedLessons } : {}),
      };
      if (!baseLedger.append(record)) {
        return { ok: false, error: "원장 기록에 실패했습니다(저장 오류). 판정은 남지 않았습니다.", knownAttemptIds: [] };
      }
      observed.hasVerdict = true;
      return { ok: true, record, ...(diagnostic ? { diagnostic } : {}) };
    }
    const routing = registerMakerRouting({
      ledger: baseLedger,
      owners: (ctx) => {
        // 취소 요청 뒤 실제로 끝난 실행은 추가 조회 없이 여기서 cancelled로 정산해 그 child만 owner에서 해제한다.
        // 같은 경계의 running 판정도 이 snapshot을 그대로 쓴다.
        const snapshot = snapshotWithPendingCancels(ctx);
        reconcileEndedCancels(snapshot);
        // active는 그 child 자체로 판정한다. 같은 표시 이름의 다른 child가 실행 중이라는 이유로 끝난 child를 잠그지 않는다.
        const activeTasks = [...liveMakers.values()].flat();
        const liveTasks = new Set(activeTasks);
        // 원장 running은 프로세스 재시작으로 끝나지 못한 row일 수 있다. core async snapshot에 지금 실행 중인
        // job이 있을 때만 active로 보아, 끝난·죽은 attempt가 영구 잠금이 되지 않게 한다.
        const running = snapshot?.running ?? [];
        // 완료로 live 목록에서 닫힌 known maker도 REWORK·후속 지시로 다시 실행 중이면 같은 소유 경로의 writer다.
        // 그 canonical agentId(또는 이 runtime이 관측한 그 agent attempt의 jobId)가 지금 실행 중일 때만 active다.
        const runningJobs = new Set(running.map((job) => job.id));
        const runningAgents = new Set(running.flatMap((job) => typeof job.agentId === "string" && job.agentId ? [job.agentId] : []));
        for (const entry of observedAttempts.values()) {
          if (entry.agentId && entry.jobId !== "" && runningJobs.has(entry.jobId)) runningAgents.add(entry.agentId);
        }
        // core는 cancel 즉시 그 job을 running에서 뺀다. 취소 요청 뒤 아직 끝나지 않은 실행(재개·REWORK 포함)은 계속 writer다.
        for (const [jobId, pending] of pendingCancels) {
          runningJobs.add(jobId);
          const agentId = observedAttempts.get(pending.attemptId)?.agentId;
          if (agentId) runningAgents.add(agentId);
        }
        // Only writers with a live child or resumed run can block a new dispatch.
        const owners: Owner[] = [...knownMakers.values()].filter((task) => !startReject.failedChild(task.agentId)
          && (liveTasks.has(task) || Boolean(task.agentId && runningAgents.has(task.agentId)))).map((task) => ({
          name: task.name ?? null,
          ownedPaths: task.guard.ownedPaths,
          active: true,
          workspace: task.workspace,
        }));
        for (const task of activeTasks) {
          if (task.name) continue;
          owners.push({
            name: null,
            ownedPaths: task.guard.ownedPaths,
            active: true,
            workspace: task.workspace,
          });
        }
        // reload 전 spawn은 원장 복원 attempt로만 남는다. 복원 attempt는 이 runtime이 spawn한 child와 같은 child가 아니다.
        // assignment별 최신 attempt 하나만 owner로 두어 재작업이 소유를 중복 주장하지 않게 한다.
        const restored = new Map<string, ObservedAttempt>();
        for (const entry of observedAttempts.values()) {
          if (entry.restored) restored.set(entry.assignmentId, entry);
        }
        for (const entry of restored.values()) {
          // 원장 status가 아니라 실제 snapshot이 권위다. 완료로 복원된 owner도 REWORK·후속 지시로 그 canonical agent의 job이
          // 지금 실행 중이면 active이고, running row라도 snapshot에 없으면 inactive다.
          const active = Boolean(entry.agentId && runningAgents.has(entry.agentId)) || (entry.jobId !== "" && runningJobs.has(entry.jobId));
          if (!active || startReject.failedChild(entry.agentId)) continue;
          owners.push({
            name: entry.name || null,
            ownedPaths: entry.ownership?.ownedPaths ?? [],
            workspace: entry.ownership?.workspace,
            active: true,
            ownershipUnknown: !entry.ownership,
          });
        }
        return owners;
      },
      // legacy-pi loader가 host SDK specifier를 재작성하므로 미러의 static runtime import는 불가하다.
      settings: async (ctx) => deps.findScopedSettings?.(ctx.cwd) ??
        (await import("@oh-my-pi/pi-coding-agent/config/settings")).findScopedSettings(ctx.cwd),
    });

    // Maker's restricted tools do not include this Main-only verdict input.
    // It uses the identity observed and recorded when task spawned.
    if (pi.registerTool) {
      const z = pi.zod;
      pi.registerTool({
        // 수용 기록 때만 쓰므로 시작 프롬프트에는 명령 목록으로만 제공한다.
        name: "routing_verdict", label: "Routing Verdict", loadMode: "discoverable", approval: "read",
        description: "Main 전용 발주 수용 판정 기록(advisory). 실행 상태와 분리해 accepted, rework, held만 남기며 gate도 LLM 호출도 아니다. identity는 task의 spawn/pre-review advisory에 있는 실제 attemptId다. sessionId와 assignmentId는 생략할 수 있고, 주면 현재 session과 그 attempt의 값과 같아야 한다. accepted와 rework는 비어 있지 않은 revision과 evidenceLocators 최소 1개, reason이 필요하고 held는 revision과 evidence를 생략할 수 있다. accepted는 완료가 관측된 attempt에만 쓸 수 있다. revision은 Main이 실제로 검수한 revision이다. 원장은 그 attempt의 terminal report revision(sourceRevision, 미관측이면 null)과의 관계를 same, integrated, mismatch, unknown으로 함께 남기고, mismatch와 unknown이면 기록한 뒤 diagnostic으로 알린다. 통합 뒤 새 revision을 검수했다면 선택 integratedFrom에 이 attempt의 원 revision을 적어 연결을 명시한다. integratedFrom은 연결 주장일 뿐이며 검수 근거는 reason과 evidenceLocators가 담당한다. 선택 appliedLessons에는 그 attempt가 실제로 적용한 교훈의 기억 id(`<memories>`, recall, learn 결과의 `id:`)를 넣으며, 적용 근거는 evidenceLocators로 남긴다. spawn으로 관측되지 않은 attempt, stale identity, 현재 session이 아닌 identity는 기록하지 않고 오류와 알려진 attemptId 목록으로 알린다.",
        parameters: z.object({
          sessionId: z.string().optional(),
          assignmentId: z.string().optional(),
          attemptId: z.string(),
          verdict: z.string(),
          reason: z.string(),
          revision: z.string().optional(),
          integratedFrom: z.string().optional(),
          evidenceLocators: z.array(z.string()).optional(),
          appliedLessons: z.array(z.string()).optional(),
        }) as never,
        async execute(_id: unknown, params: unknown, _signal: unknown, _onUpdate: unknown, ctx: ExtensionContext) {
          const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
          const result = recordVerdict(params as VerdictInput, typeof sessionId === "string" ? sessionId : "");
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        },
      });
    }

    // wait를 끊거나 끝난 턴을 다시 열지 않는다(2026-11-16, 7일 표본에서 wait 끊김 16). 다음 모델 호출 전에는 닿는다.
    // The unanswered checkpoint can interrupt wait so the Maker receives a decision.
    const quiet = createQuietDelivery(pi);
    const WAIT_ENDING_PLACEMENT = "pre-wait-unanswered-checkpoint";
    function sendAdvisory(placement: string, content: string): void {
      const message = { customType: ADVISORY_CUSTOM_TYPE, content, display: false, attribution: "agent" as const };
      if (placement === WAIT_ENDING_PLACEMENT) pi.sendMessage(message, { deliverAs: "aside" });
      else quiet(message);
    }

    /** settled job의 child만 live 목록에서 닫는다. 같은 call의 sibling은 유지한다. */
    function closeSettledMakers(jobIds: readonly string[]): void {
      for (const jobId of jobIds) {
        const ref = jobIndex.get(jobId);
        if (!ref) continue;
        jobIndex.delete(jobId);
        const tasks = liveMakers.get(ref.callId);
        if (!tasks) continue;
        const remaining = tasks.filter((task) => task.index !== ref.taskIndex);
        if (remaining.length > 0) liveMakers.set(ref.callId, remaining);
        else liveMakers.delete(ref.callId);
      }
    }
    /**
     * attempt 하나의 실행 상태를 원장에 한 번 남기고 관측 상태를 맞춘다. 정산 jobId를 durable outcome에 남겨 reload 뒤에도 중복 소비를 막는다.
     * 실행 상태일 뿐 품질 판정이 아니다. sourceRevision은 Maker terminal report가 낸 원 revision을 관측한 경우에만 남긴다.
     * resolvedModel·resolvedModelIsFallback도 core 결과가 실어 보낸 경우에만 남긴다(발주 모델로 채우지 않는다).
     */
    function appendOutcome(identity: AttemptIdentity, jobId: string, status: OutcomeRecord["status"], durationMs: number | undefined, terminalRevision: string | undefined, resolved: { model?: string; isFallback?: boolean } = {}): ObservedAttempt | undefined {
      statusPending.delete(jobId);
      pendingCancels.delete(jobId);
      unobservedEnds.delete(identity.attemptId);
      // inline으로 끝난 attempt는 async jobId가 없다(빈 값). 중복 소비는 attempt 기준(settledAttempts)으로 막는다.
      if (jobId) consumedJobs.add(jobId);
      settledAttempts.add(identity.attemptId);
      baseLedger.append({
        type: "outcome",
        ts: new Date().toISOString(),
        sessionId: identity.sessionId,
        assignmentId: identity.assignmentId,
        attempt: identity.attempt,
        attemptId: identity.attemptId,
        agentId: identity.agentId,
        jobId,
        status,
        durationSec: durationMs === undefined ? null : Math.round(durationMs / 1000),
        ...(terminalRevision ? { sourceRevision: terminalRevision } : {}),
        ...(resolved.model ? { resolvedModel: resolved.model } : {}),
        ...(resolved.isFallback !== undefined ? { resolvedModelIsFallback: resolved.isFallback } : {}),
      });
      const observed = observedAttempts.get(identity.attemptId);
      if (observed) {
        observed.status = status;
        observed.sourceRevision = terminalRevision ?? null;
      }
      return observed;
    }
    /**
     * 취소 대기 job이 있을 때만 그 jobId들의 exact row를 함께 청한다. 표시용 recent(기본 5개) 창 밖으로 밀린 같은 owner의 실행도
     * 종료 근거를 볼 수 있게 한다. 대기가 없으면 기본 snapshot 그대로다.
     */
    function snapshotWithPendingCancels(ctx: ExtensionContext, jobIds: readonly string[] = [...pendingCancels.keys()]): AsyncJobSnapshot | null | undefined {
      return jobIds.length > 0 ? ctx.getAsyncJobSnapshot?.({ jobIds }) : ctx.getAsyncJobSnapshot?.();
    }
    /**
     * 취소 요청한 실행의 실제 종료 여부. 같은 jobId·같은 실행(startTime 일치)의 core row가 cancelled이고 endTime이 있을 때만
     * 끝난 것이다. exact row(`jobs`)를 주는 host는 그것만 근거로 쓰고, 주지 않는 host는 running·recent에서만 찾는다.
     * row가 없거나(evict·다른 owner) 다른 실행이면 판단하지 않는다(종료로 추정하지 않고 보호를 유지한다).
     */
    function cancelEndedRow(jobId: string, snapshot: AsyncJobSnapshot | null | undefined): { startTime: number; endTime: number } | undefined {
      const pending = pendingCancels.get(jobId);
      if (!pending) return undefined;
      const rows = snapshot?.jobs ?? [...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])];
      const row = rows.find((entry) => entry.id === jobId);
      if (!row || row.startTime !== pending.runStart || row.status !== "cancelled" || typeof row.endTime !== "number") return undefined;
      return { startTime: row.startTime, endTime: row.endTime };
    }
    /** owner·admission 경계: 취소 요청 뒤 실제로 끝난 실행만 cancelled로 한 번 정산하고 그 child만 live owner에서 닫는다. */
    function reconcileEndedCancels(snapshot: AsyncJobSnapshot | null | undefined): void {
      for (const [jobId, pending] of [...pendingCancels]) {
        const ended = cancelEndedRow(jobId, snapshot);
        if (!ended) continue;
        const observed = observedAttempts.get(pending.attemptId);
        if (!observed || settledAttempts.has(pending.attemptId)) {
          pendingCancels.delete(jobId);
          continue;
        }
        appendOutcome(observed, jobId, "cancelled", ended.endTime - ended.startTime, undefined);
        // 같은 실행의 뒤 wait·read proc:// 관측은 이미 정산한 결과다.
        judgedReviews.add(jobId);
        if (resumeByAgent.get(observed.agentId)?.attemptId === pending.attemptId) resumeByAgent.delete(observed.agentId);
        closeSettledMakers([jobId]);
      }
    }
    /**
     * 성공한 proc kill receipt가 가리킨 실행 중 Maker attempt를 종료 대기로 둔다. attempt는 그 jobId의 live spawn, 재개 binding,
     * 실행 중 관측 attempt 순으로 찾는다. 실행 시작 시각은 spawn·재개 때 기록한 값이 정본이고, 없으면 지금 exact row의 값을 쓴다.
     * 기록한 시작 시각과 지금 row가 다르면 다른 실행이므로 두지 않는다. 시작 시각을 모르면 같은 실행을 확인할 수 없어 두지 않는다.
     */
    function noteCancelRequested(jobId: string, ctx: ExtensionContext): void {
      const ref = jobIndex.get(jobId);
      const spawned = ref ? liveMakers.get(ref.callId)?.find((task) => task.index === ref.taskIndex) : undefined;
      const attemptId = spawned?.identity?.attemptId
        ?? [...resumeByAgent.values()].find((binding) => binding.jobId === jobId)?.attemptId
        ?? [...observedAttempts.values()].filter((entry) => entry.status === "running" && entry.jobId === jobId).at(-1)?.attemptId;
      if (!attemptId || settledAttempts.has(attemptId) || observedAttempts.get(attemptId)?.status !== "running") return;
      const rowStart = snapshotRunStart(jobId, ctx);
      const recorded = runStarts.get(attemptId);
      const runStart = recorded ?? rowStart;
      if (runStart === undefined || (rowStart !== undefined && rowStart !== runStart)) return;
      pendingCancels.set(jobId, { attemptId, runStart });
      armCancelPoll(ctx);
    }
    function resetCancelPoll(): void {
      cancelPoll?.();
      cancelPoll = undefined;
      cancelPollGeneration += 1;
    }
    /**
     * 취소 요청이 남은 동안만 exact row를 local snapshot으로 다시 본다. core는 body가 끝난 row를 5분 뒤 evict하므로 그 전에 endTime을
     * 보지 못하면 종료를 증명할 수 없고, 그 경우 보호는 세션 전환 전까지 유지된다. 종료 근거는 같은 실행 row의 cancelled+endTime뿐이며
     * 경과 시간·row 부재는 근거가 아니다. 더 볼 row가 없는(evict·다른 실행·다른 owner) 요청은 보호를 유지한 채 관측만 멈추고,
     * exact row(`jobs`)를 주지 않는 host는 관측하지 않는다.
     */
    function armCancelPoll(ctx: ExtensionContext): void {
      if (cancelPoll || pendingCancels.size === 0) return;
      const generation = cancelPollGeneration;
      cancelPoll = scheduleCancelPoll(() => {
        cancelPoll = undefined;
        if (generation !== cancelPollGeneration) return;
        const snapshot = snapshotWithPendingCancels(ctx);
        const rows = snapshot?.jobs;
        if (!rows) return;
        reconcileEndedCancels(snapshot);
        const observable = [...pendingCancels].some(([jobId, pending]) => {
          const row = rows.find((entry) => entry.id === jobId);
          return row !== undefined && row.startTime === pending.runStart && row.endTime === undefined;
        });
        if (observable) armCancelPoll(ctx);
      }, CANCEL_OBSERVATION_MS);
    }
    /**
     * core는 task job을 `id: agentId`로 등록하고 소비된 row를 곧 evict하므로 재개(IRC wake) 실행이 같은 jobId를 다시 받는다.
     * async-result에는 agentId도 없다. 그래서 agentId는 현재 snapshot row(id 정확 일치)에서만 읽고, 열린 REWORK receipt의
     * 전송 시각 이후 시작된 row만 재개 실행(resumeKey)으로 본다. row가 없거나(evict) 전송 전 row면 재개가 아니다.
     */
    function settledRun(job: SettledJobMeta, ctx: ExtensionContext): { agentId?: string; resumeKey?: string } {
      const snapshot = ctx.getAsyncJobSnapshot?.();
      const row = [...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])].find((entry) => entry.id === job.jobId);
      const agentId = job.agentId ?? row?.agentId;
      if (!row || !agentId || row.agentId !== agentId || typeof row.startTime !== "number") return { agentId };
      const sentAt = pendingResume.get(agentId)?.sentAt ?? resumeByAgent.get(agentId)?.sentAt;
      return sentAt !== undefined && row.startTime >= sentAt
        ? { agentId, resumeKey: `${job.jobId}@${row.startTime}` }
        : { agentId };
    }
    /** 이 jobId의 현재 core snapshot row 시작 시각. core가 같은 jobId를 재사용해도 실행마다 다르다. */
    function snapshotRunStart(jobId: string, ctx: ExtensionContext): number | undefined {
      const snapshot = ctx.getAsyncJobSnapshot?.();
      const row = [...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])].find((entry) => entry.id === jobId);
      return typeof row?.startTime === "number" ? row.startTime : undefined;
    }
    /**
     * 그 실행의 실제 terminal 상태. 관측 결과의 status가 정본이다. 없으면 core snapshot의 exact jobId settled row를 쓰되,
     * 그 attempt 실행의 시작 시각(runStart)과 row 시작 시각이 같을 때만 같은 실행으로 본다. 아니면 undefined이며 완료로 추정하지 않는다.
     */
    function settledStatus(job: SettledJobMeta, ctx: ExtensionContext, runStart: number | undefined): OutcomeRecord["status"] | undefined {
      if (job.status) return job.status;
      const row = ctx.getAsyncJobSnapshot?.()?.recent?.find((entry) => entry.id === job.jobId);
      if (!row || runStart === undefined || row.startTime !== runStart || (row.type !== undefined && row.type !== "task")) return undefined;
      return row.status === "completed" || row.status === "failed" || row.status === "cancelled" ? row.status : undefined;
    }
    /** Only the producer's immutable completion for an observed exact attempt may replace its preview. */
    function readReviewJobs(details: unknown, content: unknown, ctx: ExtensionContext): SettledJobMeta[] {
      return readSettledTaskJobs(details, content, (jobId, value) => {
        if (!value || typeof value !== "object") return {};
        const completion = value as { agentId?: unknown; startTime?: unknown; output?: unknown };
        const ref = jobIndex.get(jobId);
        const spawned = ref ? liveMakers.get(ref.callId)?.find((task) => task.index === ref.taskIndex) : undefined;
        const pending = typeof completion.agentId === "string" ? pendingResume.get(completion.agentId) : undefined;
        if (!spawned && pending && observedAttempts.has(pending.sourceAttemptId)) {
          const snapshot = ctx.getAsyncJobSnapshot?.();
          const rows = [...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])];
          const row = rows.find((entry) => entry.id === jobId);
          const candidates = new Set(rows
            .filter((entry) => entry.agentId === completion.agentId &&
              (entry.startTime >= pending.sentAt || (!pending.priorJobs.has(entry.id) && !consumedJobs.has(entry.id))))
            .map((entry) => entry.id));
          if (candidates.size !== 1 || !candidates.has(jobId)) return { ignore: true };
          if (!row || row.agentId !== completion.agentId || row.startTime !== completion.startTime || row.startTime < pending.sentAt) return { ignore: true };
          return typeof completion.output === "string" ? { output: completion.output, agentId: row.agentId } : {};
        }
        const attempt = spawned?.identity ?? [...observedAttempts.values()].findLast((entry) =>
          entry.jobId === jobId && entry.status === "running");
        const start = attempt ? runStarts.get(attempt.attemptId) : undefined;
        if (!attempt || start === undefined) return {};
        // A queued old result must not consume the new run's review/outcome dedupe slot.
        if (completion.agentId !== attempt.agentId || completion.startTime !== start) return { ignore: true };
        return typeof completion.output === "string" ? { output: completion.output, agentId: attempt.agentId } : {};
      });
    }
    /**
     * 처음 보는 jobId이거나, 재사용 jobId라도 아직 검수하지 않은 재개 실행이면 검수 대상이다.
     * status 미상으로 정산을 보류한 job은 권위 status 관측이 오면 한 번 더 통과시킨다. 어느 실행의 관측인지는 runPreReview가 가린다.
     */
    function takeUnjudged(jobs: SettledJobMeta[], ctx: ExtensionContext): SettledJobMeta[] {
      return jobs.filter((job) => {
        // 취소 요청한 실행은 실제로 끝나기 전 wait·read proc://가 cancelled를 보여 줘도 정산하지 않는다(owner 보호 유지).
        // 끝난 뒤의 관측은 아직 owner 경계에서 정산되지 않았으면 통과시켜 같은 실행을 한 번 정산한다.
        if (pendingCancels.has(job.jobId)) {
          // admission과 같은 exact 근거로만 판정한다. 명시 read가 recent 창 밖 실행을 볼 때도 마찬가지다.
          if (!cancelEndedRow(job.jobId, snapshotWithPendingCancels(ctx, [job.jobId]))) return false;
          judgedReviews.add(job.jobId);
          return true;
        }
        if (!judgedReviews.has(job.jobId)) {
          judgedReviews.add(job.jobId);
          const { resumeKey } = settledRun(job, ctx);
          if (resumeKey) judgedResumeRuns.add(resumeKey);
          return true;
        }
        const { resumeKey } = settledRun(job, ctx);
        if (resumeKey && !judgedResumeRuns.has(resumeKey)) {
          judgedResumeRuns.add(resumeKey);
          return true;
        }
        const pending = statusPending.get(job.jobId);
        return pending !== undefined && settledStatus(job, ctx, pending.runStart) !== undefined;
      });
    }
    async function runPreReview(
      ctx: ExtensionContext,
      via: "async-result" | "wait" | "read proc://",
      settled: SettledJobMeta[],
    ): Promise<void> {
      const identityNotes: string[] = [];
      const reviewSources: string[] = [];
      const reports = settled.map((job): ReviewStructuralReport | null => {
        const ref = jobIndex.get(job.jobId);
        const spawned = ref
          ? liveMakers.get(ref.callId)?.find((task) => task.index === ref.taskIndex)
          : undefined;
        const todoMetadata = spawned?.guard.progress;
        // 재개 바인딩은 그 전송 직후 관측한 정확한 새 jobId에만 소비된다. 다른 job(늦은 원 실행·stale)은 소비하지 않는다.
        // 이미 소비한 jobId의 재사용은 전송 뒤 시작된 snapshot row(resumeKey)일 때만 새 실행으로 본다.
        const run = settledRun(job, ctx);
        const agentId = run.agentId;
        const newRun = !consumedJobs.has(job.jobId) || run.resumeKey !== undefined;
        const binding = agentId ? resumeByAgent.get(agentId) : undefined;
        let resumeAttemptId = binding && binding.jobId === job.jobId && newRun ? binding.attemptId : undefined;
        // status 미상으로 보류한 attempt는 같은 실행 근거가 있을 때만 이 관측으로 정산한다: 보류 때 기록한 그 attempt 실행의
        // 시작 시각과 지금 이 jobId snapshot row의 시작 시각이 같아야 한다. core는 evict 뒤 같은 jobId를 새 실행에 다시 쓴다.
        const pendingEntry = statusPending.get(job.jobId);
        const rowStart = snapshotRunStart(job.jobId, ctx);
        const deferred = !resumeAttemptId && pendingEntry?.runStart !== undefined && rowStart === pendingEntry.runStart
          ? pendingEntry : undefined;
        // 늦은 이벤트 자체를 새 실행으로 간주하지 않는다. 현재 snapshot에서 확인한 유일한 새 job만 잇는다.
        if (!resumeAttemptId && agentId && !spawned?.identity && newRun && !deferred) {
          const pending = pendingResume.get(agentId);
          const source = pending ? observedAttempts.get(pending.sourceAttemptId) : undefined;
          const snapshot = pending ? ctx.getAsyncJobSnapshot?.() : undefined;
          const candidates = new Set([...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])]
            .filter((entry) => entry.agentId === agentId && (
              (typeof entry.startTime === "number" && entry.startTime >= pending!.sentAt)
              || (!pending!.priorJobs.has(entry.id) && !consumedJobs.has(entry.id))))
            .map((entry) => entry.id));
          if (pending && source && candidates.size === 1 && candidates.has(job.jobId)) {
            const attempt = source.attempt + 1;
            const identity: AttemptIdentity = {
              sessionId: source.sessionId,
              assignmentId: source.assignmentId,
              attempt,
              attemptId: `${source.assignmentId}#a${attempt}`,
              agentId,
              jobId: job.jobId,
            };
            const sourceDispatch = baseLedger.read(source.sessionId)
              .filter((record): record is DispatchRecord => record.type === "dispatch" && record.attemptId === source.attemptId)
              .at(-1);
            baseLedger.append({
              type: "dispatch",
              ts: new Date().toISOString(),
              ...identity,
              name: source.name,
              workClass: sourceDispatch?.workClass ?? null,
              focus: sourceDispatch?.focus ?? null,
              recommendedProfile: sourceDispatch?.recommendedProfile ?? null,
              recommendedModel: sourceDispatch?.recommendedModel ?? null,
              recommendedEffort: sourceDispatch?.recommendedEffort ?? null,
              chosenProfile: sourceDispatch?.chosenProfile ?? null,
              chosenModel: sourceDispatch?.chosenModel ?? "",
              chosenEffort: sourceDispatch?.chosenEffort ?? "",
              routingReason: sourceDispatch?.routingReason ?? false,
              routingReasonText: sourceDispatch?.routingReasonText ?? null,
              workClassConfidence: sourceDispatch?.workClassConfidence ?? null,
              workClassProbabilities: sourceDispatch?.workClassProbabilities ?? null,
              purpose: "rework",
              // 재개 attempt는 원 attempt의 소유 계약과 필수 스킬 기대값을 그대로 잇는다. 미상이면 필드를 만들지 않는다.
              ...(source.ownership ? { ownership: source.ownership } : {}),
              ...(sourceDispatch?.requiredSkills ? { requiredSkills: sourceDispatch.requiredSkills } : {}),
            });
            observedAttempts.set(identity.attemptId, { ...identity, name: source.name, status: "running", ownership: source.ownership, restored: source.restored, sourceRevision: null });
            if (rowStart !== undefined) runStarts.set(identity.attemptId, rowStart);
            pendingResume.delete(agentId);
            resumeAttemptId = identity.attemptId;
          }
        }
        // session_start에서 복원한 in-flight dispatch도 실제 jobId·agentId로 정산한다. 재개 binding이 자기 실행에 우선하고,
        // 같은 실행으로 확인된 보류 attempt가 그다음이다. 같은 실행 근거가 없는 보류 attempt에는 이 관측의 status를 붙이지 않는다.
        const identity = resumeAttemptId ? observedAttempts.get(resumeAttemptId)
          : deferred ? observedAttempts.get(deferred.attemptId)
          : spawned?.identity ?? [...observedAttempts.values()].find((entry) =>
            entry.status === "running" && entry.jobId === job.jobId && entry.agentId === agentId
            && entry.attemptId !== pendingEntry?.attemptId);
        const owner = spawned ?? (identity ? knownMakers.get(identity.assignmentId) : undefined);
        const origin = owner?.reviewOrigin;
        const request = origin?.request;
        const steering = request && request.steering.length > 0
          ? ` steering=${request.steering.join(",")}${request.omittedSteering > 0 ? `(+${request.omittedSteering} 생략)` : ""}`
          : "";
        const identityNoteCount = identityNotes.length;
        // 이 jobId의 다른 실행 row가 보이면 옛 보류는 더는 정산할 수 없다. 그 attempt의 outcome은 미상으로 남는다.
        if (pendingEntry && !deferred && rowStart !== undefined && rowStart !== pendingEntry.runStart) statusPending.delete(job.jobId);
        // 채널과 무관하게 이미 소비한 jobId는 다시 처리하지 않고, 같은 attempt도 한 번만 소비한다.
        if (identity && (deferred !== undefined || !consumedJobs.has(job.jobId) || resumeAttemptId !== undefined) && !settledAttempts.has(identity.attemptId)
          && (spawned?.agent === undefined || spawned.agent === "maker")) {
          if (resumeAttemptId && agentId) resumeByAgent.delete(agentId);
          const runStart = runStarts.get(identity.attemptId);
          const terminal = settledStatus(job, ctx, runStart);
          // schema.error는 status가 없어도 실패다. 그 밖에는 관측한 terminal 상태만 쓰고 status 부재를 완료로 읽지 않는다.
          const status: OutcomeRecord["status"] | undefined = terminal === "cancelled" ? "cancelled"
            : job.hasError || terminal === "failed" ? "failed"
              : terminal === "completed" ? "completed" : undefined;
          const terminalRevision = job.terminalRevision ?? deferred?.terminalRevision;
          const durationMs = job.durationMs ?? deferred?.durationMs;
          const resolvedModel = job.resolvedModel ?? deferred?.resolvedModel;
          if (!status) {
            statusPending.set(job.jobId, { attemptId: identity.attemptId, ...(runStart !== undefined ? { runStart } : {}), terminalRevision, durationMs, ...(resolvedModel ? { resolvedModel } : {}) });
            unobservedEnds.add(identity.attemptId);
            identityNotes.push(`${spawned?.name ?? job.label ?? job.jobId} attemptId=${identity.attemptId} terminal status 미관측: outcome 보류(완료로 추정하지 않음), 같은 실행으로 확인된 wait·read proc:// 관측으로만 정산`);
          } else {
            const observed = appendOutcome(identity, job.jobId, status, durationMs, terminalRevision, { model: resolvedModel });
            identityNotes.push(`${spawned?.name ?? observed?.name ?? job.label ?? job.jobId} attemptId=${identity.attemptId}`);
          }
        }
        const reviewKey = identity ? JSON.stringify([identity.sessionId, identity.attemptId]) : undefined;
        const runKey = rowStart === undefined ? undefined : JSON.stringify([ctx.sessionManager?.getSessionId?.(), job.jobId, rowStart]);
        if ((reviewKey && advisedReviews.has(reviewKey)) || (runKey && advisedReviewRuns.has(runKey))) {
          identityNotes.length = identityNoteCount;
          return null;
        }
        if (reviewKey) advisedReviews.add(reviewKey);
        if (identity && runKey) advisedReviewRuns.add(runKey);
        reviewSources.push(`${job.jobId} request=${request?.original ?? "미관측"}${steering} brief=${origin?.briefSource ?? "미관측"}${origin?.conversationSource ? ` conversation=${origin.conversationSource}` : ""}`);
        const todoRevisionKey = spawned && job.terminalRevision
          ? `${spawned.name ?? job.jobId}:${job.terminalRevision}`
          : undefined;
        const todoCoverageObserved = Boolean(
          todoMetadata &&
          (todoMetadata.taskTitleFieldPresent || todoMetadata.todoTasksFieldPresent) &&
          (!todoRevisionKey || !reviewedTodoRevisions.has(todoRevisionKey))
        );
        if (todoCoverageObserved && todoRevisionKey) reviewedTodoRevisions.add(todoRevisionKey);
        const todoAssessment = todoCoverageObserved && todoMetadata
          ? assessTodoProgress({
              metadata: todoMetadata,
              currentTodos: todoProgressState.currentTodos,
              todoBindings: spawned?.todoBindings ?? new Map<string, number>(),
              validation: job.validation,
              acceptedTodoBindingIds: todoProgressState.acceptedTodoBindingIds,
              revision: job.terminalRevision,
              terminalError: job.hasError,
              unresolvedCount: job.unresolvedCount,
              purpose: spawned?.guard.purpose,
            })
          : undefined;
        return {
          jobId: job.jobId,
          validationRows: job.validationRows,
          unresolvedNote: job.unresolvedNote,
          evidenceLocators: [...new Set(
            Object.values(job.validation).flatMap((item) => item.evidenceLocators),
          )],
          schemaStatus: job.schemaStatus ?? null,
          hasData: job.hasData,
          unverifiedCount: job.unverifiedCount ?? null,
          unresolvedCount: job.unresolvedCount ?? null,
          hasError: job.hasError,
          terminalRevisionPresent: Boolean(job.terminalRevision),
          todoCoverageObserved,
          todoMetadataValid: todoAssessment?.metadataValid ?? null,
          todoTaskTitleValid: todoMetadata?.taskTitleValid ?? null,
          todoExpectedCount: todoAssessment?.expectedCount ?? null,
          todoCurrentMissingCount: todoAssessment?.currentMissingCount ?? null,
          todoDuplicateCurrentCount: todoAssessment?.duplicateCurrentCount ?? null,
          todoStaleBindingCount: todoAssessment?.staleBindingCount ?? null,
          todoUnboundBindingCount: todoAssessment?.unboundBindingCount ?? null,
          todoValidationCoveredCount: todoAssessment?.validationCoveredCount ?? null,
          todoValidationMetCount: todoAssessment?.validationMetCount ?? null,
          todoValidationEvidenceMissingCount: todoAssessment?.validationEvidenceMissingCount ?? null,
          todoValidationWaitingCount: todoAssessment?.validationWaitingCount ?? null,
          todoReadyForMainAcceptanceCount: todoAssessment?.readyForMainAcceptanceCount ?? null,
          todoMainAcceptedCount: todoAssessment?.mainAcceptedCount ?? null,
          todoUnattributedCompletedCount: todoAssessment?.unattributedCompletedCount ?? null,
          todoPartialCompletion: todoAssessment?.partialCompletion ?? null,
          todoReworkLinked: todoAssessment?.reworkLinked ?? null,
        };
      }).filter((report): report is ReviewStructuralReport => report !== null);
      closeSettledMakers(settled.map((job) => job.jobId));
      if (reports.length === 0) return;
      const todoGapObservations = reports.flatMap((report): StructuralCountObservation[] => {
        if (!report.todoCoverageObserved) return [];
        const issueCounts = [
          report.todoCurrentMissingCount,
          report.todoDuplicateCurrentCount,
          report.todoStaleBindingCount,
          report.todoUnboundBindingCount,
          report.todoValidationEvidenceMissingCount,
          report.todoValidationWaitingCount,
          report.todoUnattributedCompletedCount,
        ];
        const value = report.todoMetadataValid === null || issueCounts.some((count) => count === null)
          ? null
          : (report.todoMetadataValid ? 0 : 1) +
            issueCounts.reduce((sum, count) => sum + (count as number), 0);
        return [{ locator: report.jobId, value }];
      });
      const todoReadyObservations = reports.flatMap((report): StructuralCountObservation[] =>
        report.todoCoverageObserved
          ? [{ locator: report.jobId, value: report.todoReadyForMainAcceptanceCount }]
          : []
      );
      const unverifiedObservations = reports.map((report) => ({
        locator: report.jobId,
        value: report.unverifiedCount,
      }));
      const unresolvedObservations = reports.map((report) => ({
        locator: report.jobId,
        value: report.unresolvedCount,
      }));
      const structuralSummary = summarizeStructuralReports(reports);
      sendAdvisory(
        "pre-review",
        renderAdvisory(
          "pre-review",
          `via=${via}, reports=${reports.length}, ${renderStructuralCount("unverified", unverifiedObservations)}, ${renderStructuralCount("unresolved", unresolvedObservations)}, ${renderStructuralCount("TODO gap", todoGapObservations)}, ${renderStructuralCount("Main 수용 후보", todoReadyObservations)}; JEV 판정 없음(자동 수용·TODO 완료 아님): 수용·의미 대조는 Main이 원 요청 원문으로 한다.${identityNotes.length > 0 ? ` identity: ${identityNotes.join("; ")}.` : ""} ${renderReviewSources(reviewSources, ctx.sessionManager?.getSessionId?.() ?? "")}. structuralSummary=${JSON.stringify(structuralSummary)}`,
        ),
      );
    }


    // Reload keeps live owners and cancellation polling while restoring the durable TODO snapshot.
    onSessionLifecycle(pi, { reload: (ctx) => {
      todoProgressState = readPersistedTodoProgress(ctx.sessionManager.getBranch());
    }, start: (ctx) => {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      // 이 session의 durable scoped dispatch·outcome·verdict로 관측 목록을 복원한다.
      // reload 뒤에도 held→입력→명시수용과 재개 후 수용이 이어진다. name-only 기록은 identity가 없어 빠진다.
      observedAttempts.clear();
      settledAttempts.clear();
      consumedJobs.clear();
      pendingCancels.clear();
      statusPending.clear();
      runStarts.clear();
      unobservedEnds.clear();
      resumeByAgent.clear();
      preWriteJobs.clear();
      pendingResume.clear();
      const sessionRecords = typeof sessionId === "string" ? baseLedger.read(sessionId) : [];
      for (const entry of scopedAttempts(sessionRecords, typeof sessionId === "string" ? sessionId : "")) {
        observedAttempts.set(entry.identity.attemptId, { ...entry.identity, name: entry.name, status: entry.status, ownership: entry.ownership, restored: true, sourceRevision: entry.sourceRevision, hasVerdict: entry.hasVerdict });
        if (entry.status !== "running") settledAttempts.add(entry.identity.attemptId);
      }
      // Restore job deduplication from durable outcomes.
      for (const record of sessionRecords) {
        if (record.type === "outcome" && record.jobId) consumedJobs.add(record.jobId);
      }
      liveMakers.clear();
      jobIndex.clear();
      knownMakers.clear();
      routing.reset();
      judgedReviews.clear();
      judgedResumeRuns.clear();
      pendingCheckpoints.clear();
      advisedCheckpoints.clear();
      pendingBashCommands.clear();
      bashJobs.clear();
      bashServices.clear();
      todoProgressState = readPersistedTodoProgress(ctx.sessionManager.getBranch());
      reviewedTodoRevisions.clear();
      resetCancelPoll();
      currentReviewRequest = undefined;
      reviewMessageSequence = 0;
      pendingReviewOrigins.clear();
      taskCallStarts.clear();
    } });
    pi.on("session_shutdown", resetCancelPoll);
    pi.on("input", (event) => {
      if (event.source === "interactive" || event.source === "rpc") routing.releaseContractLock();
    });

    pi.on("message_start", async (event, ctx) => {
      const message = event.message as {
        role?: string;
        customType?: string;
        content?: unknown;
        details?: unknown;
        synthetic?: boolean;
        attribution?: string;
        steering?: boolean;
        timestamp?: number;
      };
      if (message.synthetic === true) return;
      // 자기 advisory는 재귀하지 않는다.
      if (message.customType === ADVISORY_CUSTOM_TYPE) return;
      // A human steering message clears the inherited Task Guard deliverable.
      if (message.role === "user") {
        if (message.attribution === "agent") return;
        captureReviewRequest(message, ctx);
        if (message.steering === true) routing.releaseContractLock();
        return;
      }
      if (message.role === "custom" && message.customType === "collab-prompt" && message.attribution === "user") {
        captureReviewRequest({ ...message, steering: true }, ctx);
        return;
      }
      // Maker가 `write agent://Main`으로 보낸 DM은 `irc:incoming` custom 메시지로 주입된다.
      if (message.role === "custom" && message.customType === "irc:incoming") {
        noteCheckpoint(message.details);
        return;
      }
      // pre-review: async-result 자동 전달이 Main에 도착하는 가장 이른 경계.
      // async-result는 attribution:"agent"로 오므로 attribution 필터보다 먼저 본다.
      if (message.role !== "custom" || message.customType !== "async-result") return;
      const settled = takeUnjudged(readReviewJobs(message.details, message.content, ctx), ctx);
      if (settled.length === 0) return;
      await runPreReview(
        ctx,
        "async-result",
        settled,
      );
    });

    /** Do not manually redispatch while the same child is replaying with a fallback model. */
    function replayingDuplicate(input: Record<string, unknown>): string | undefined {
      const replaying = startReject.replaying();
      if (replaying.size === 0) return undefined;
      const items = (Array.isArray(input.tasks) ? input.tasks : [input]) as Record<string, unknown>[];
      for (const item of items) {
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (!name) continue;
        const childId = replaying.has(name) ? name : knownMakerForTarget(name)?.agentId;
        const model = childId ? replaying.get(childId) : undefined;
        if (childId && model) {
          return `'${name}'은 같은 child(${childId})가 ${model}로 작업을 이어가는 중입니다. Automatic fallback is active; Main must not redispatch manually. 그 child의 결과를 기다리세요.`;
        }
      }
      return undefined;
    }

    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName === "task") taskCallStarts.set(event.toolCallId, Date.now());
      if (event.toolName === "git_finalize" || (event.toolName === "cross_review" && event.input.action === "resolve")) {
        const sessionId = ctx.sessionManager.getSessionId();
        const missing = [...observedAttempts.values()].filter((entry) =>
          entry.sessionId === sessionId && entry.status === "completed" && !entry.hasVerdict && !entry.verdictReminded);
        if (missing.length) {
          const ids = missing.map((entry) => `attemptId=${entry.attemptId}`).join("; ");
          sendAdvisory("pending-verdict", renderAdvisory("pending-verdict",
            `완료 후 판정이 없는 작업 ${missing.length}건: ${ids}. Main이 검수한 뒤 routing_verdict로 accepted, rework, held 중 하나를 기록한다.`));
          for (const entry of missing) entry.verdictReminded = true;
        }
      }
      if (event.toolName === "task") {
        const input = event.input as Record<string, unknown>;
        const duplicate = replayingDuplicate(input);
        if (duplicate) return { block: true, reason: duplicate };
        pendingReviewOrigins.set(event.toolCallId, {
          request: currentReviewRequest,
          conversationSource: ctx.sessionManager.getSessionFile?.(),
          briefSource: `session:${ctx.sessionManager.getSessionId()}/tool-call:${event.toolCallId}`,
        });
        const result = await routing.beforeTask(input, ctx, event.toolCallId);
        if (result?.block) {
          pendingReviewOrigins.delete(event.toolCallId);
          return result;
        }
        return result;
      }

      if (event.toolName === "wait") {
        const unadvised = [...pendingCheckpoints].filter(([, id]) => !advisedCheckpoints.has(id));
        if (unadvised.length > 0) {
          for (const [, id] of unadvised) advisedCheckpoints.add(id);
          sendAdvisory(
            "pre-wait-unanswered-checkpoint",
            renderAdvisory(
              "pre-wait-unanswered-checkpoint",
              `미회신 편집 전 체크포인트 ${unadvised.length}건: ${unadvised.map(([from, id]) => `${from}(id=${id})`).join(", ")}. 해당 Maker는 답이 올 때까지 트리거 편집을 보류한다. 다시 기다리기 전에 각 Maker에게 write agent://<Maker>로 한 줄(approved·retarget·scope)을 답한다.`,
            ),
          );
        }
      }

      if (event.toolName === "bash") {
        const input = event.input as Record<string, unknown>;
        const command = typeof input.command === "string" ? input.command : "";
        const targets = cleanupTargets(command);
        if (targets.length > 0) {
          const running = new Set((ctx.getAsyncJobSnapshot?.()?.running ?? [])
            .filter((job) => job.type === "bash" && job.status === "running").map((job) => job.id));
          for (const [id, jobCommand] of bashJobs) {
            if (!running.has(id)) {
              bashJobs.delete(id);
              continue;
            }
            if (targets.some((target) => jobMentionsTarget(jobCommand, target))) {
              return { block: true, reason: `자기 실행 중 bash job ${id}의 명령에 정리 대상이 들어 있습니다. 먼저 그 job을 끝내거나 write proc://${id}/kill하라. 정리 호출은 실행하지 않았습니다.` };
            }
          }
          for (const [name, serviceCommand] of bashServices.entries()) {
            if (targets.some((target) => jobMentionsTarget(serviceCommand, target))) {
              return { block: true, reason: `자기 실행 중 bash 서비스 ${name}의 명령에 정리 대상이 들어 있습니다. 먼저 그 job을 끝내거나 write proc://${name}/kill하라. 정리 호출은 실행하지 않았습니다.` };
            }
          }
        }
        pendingBashCommands.set(event.toolCallId, command);
      }

      if (event.toolName === "write") {
        const input = event.input as Record<string, unknown>;
        const path = typeof input.path === "string" ? input.path.trim() : "";
        const target = AGENT_URL.exec(path)?.[1] ?? "";
        if (target && /(?:^|\n)\s*REWORK\s+task_id=\S+/i.test(String(input.content ?? ""))) {
          // 전송 전에 그 actor의 running/recent jobId를 캡처한다. 재개 새 job은 이 집합과의 차집합에서만 고른다.
          const snapshot = ctx.getAsyncJobSnapshot?.();
          const known = new Set<string>();
          for (const job of [...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])]) {
            const record = job as { id?: unknown; agentId?: unknown };
            if (typeof record.id !== "string" || !record.id) continue;
            if (record.agentId === target) known.add(record.id);
          }
          for (const entry of observedAttempts.values()) {
            if (entry.agentId === target && entry.jobId) known.add(entry.jobId);
          }
          preWriteJobs.set(event.toolCallId, { known, sentAt: Date.now() });
        }
        if (target) pendingCheckpoints.delete(target);
      }
    });

    // core는 실행한 호출·block·승인 거부·abort·skip 모두에 tool_execution_end를 낸다. 하류 guard 거절처럼 tool_result가 없는
    // task 호출의 예약은 여기서 그 호출 것만 푼다. spawn 성공은 tool_result(wrapper 안)가 먼저 끝나 이미 owner로 넘어갔다.
    pi.on("tool_execution_end", (event) => {
      if (event.toolName === "task") routing.releaseCall(event.toolCallId);
    });

    pi.on("tool_result", async (event, ctx) => {
      const unsuccessful = didNotSucceed(event);
      if (event.toolName === "bash") {
        const command = pendingBashCommands.get(event.toolCallId);
        pendingBashCommands.delete(event.toolCallId);
        if (!unsuccessful && command !== undefined) {
          const async = fieldOf(event.details, "async");
          const jobId = fieldOf(async, "jobId");
          if (fieldOf(async, "state") === "running" && typeof jobId === "string" && jobId) {
            bashJobs.set(jobId, command);
          }
          bashServices.observe(event, command);
        }
      }
      if ((event.toolName === "read" || event.toolName === "write") && !unsuccessful) {
        const path = fieldOf(event.input, "path");
        if (typeof path === "string" && /^proc:\/\//u.test(path)) {
          bashServices.observe(event);
          const proc = fieldOf(event.details, "proc");
          const cancelled = fieldOf(proc, "cancelled");
          const killedJobId = event.toolName === "write" ? PROC_KILL_URL.exec(path.trim())?.[1] : undefined;
          if (Array.isArray(cancelled)) {
            for (const item of cancelled) {
              const id = fieldOf(item, "id");
              if (typeof id === "string") bashJobs.delete(id);
              // 이 호출이 직접 취소한 실행 중 Maker attempt만 종료 대기로 둔다. 거부(already_completed 등)·다른 job·read 관측은 대상이 아니다.
              if (id === killedJobId && fieldOf(item, "status") === "cancelled") noteCancelRequested(id, ctx);
            }
          }
        }
      }
      // 명시 REWORK의 write 전송이 실제로 성공했고 그 agentId의 이전 attempt가 끝났을 때만 같은 assignment의 새 재개를 연다.
      // 실행 중 attempt에 대한 DM은 그 attempt의 조향이므로 새 attempt를 만들지 않는다. 두 번째 DM도 바인딩을 덮지 않는다.
      const beforeWrite = event.toolName === "write" ? preWriteJobs.get(event.toolCallId) : undefined;
      if (event.toolName === "write") preWriteJobs.delete(event.toolCallId);
      if (event.toolName === "write" && !unsuccessful) {
        const input = event.input as Record<string, unknown>;
        const targetAgentId = AGENT_URL.exec(typeof input.path === "string" ? input.path.trim() : "")?.[1] ?? "";
        const message = typeof input.content === "string" ? input.content : "";
        const previous = targetAgentId
          ? [...observedAttempts.values()].filter((entry) => entry.agentId === targetAgentId).at(-1)
          : undefined;
        // status를 관측하지 못하고 끝난 attempt도 실행 중이 아니다. 재개는 그 attempt의 outcome을 추정하지 않고 새 attempt로 연다.
        if (targetAgentId && previous && /(?:^|\n)\s*REWORK\s+task_id=\S+/i.test(message)
          && (previous.status !== "running" || unobservedEnds.has(previous.attemptId))
          && !resumeByAgent.has(targetAgentId) && !pendingResume.has(targetAgentId) && beforeWrite) {
          // 성공 receipt와 전송 전 snapshot이 있는 경우에만 실제 새 job을 바인딩한다.
          const { known: prior, sentAt } = beforeWrite;
          const snapshot = ctx.getAsyncJobSnapshot?.();
          const fresh = [...new Set([...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])]
            .flatMap((job) => {
              const record = job as { id?: unknown; agentId?: unknown; startTime?: unknown };
              if (typeof record.id !== "string" || !record.id) return [];
              // 전송 전 집합의 id라도 전송 뒤 시작된 row면 같은 id를 재사용한 새 실행이다.
              if (prior.has(record.id) && !(typeof record.startTime === "number" && record.startTime >= sentAt)) return [];
              // 관측된 canonical agentId가 정확히 같은 job만 후보다. agentId 없는 낯선 job은 승격하지 않는다.
              if (record.agentId !== targetAgentId) return [];
              return [record.id];
            }))];
          if (fresh.length === 1) {
            const attempt = previous.attempt + 1;
            const identity: AttemptIdentity = {
              sessionId: previous.sessionId,
              assignmentId: previous.assignmentId,
              attempt,
              attemptId: `${previous.assignmentId}#a${attempt}`,
              agentId: targetAgentId,
              jobId: fresh[0]!,
            };
          // 원 attempt의 dispatch metadata를 정확한 identity로 복사해 재작업 attempt가 같은 모델·effort 관측을 유지한다.
          const source = baseLedger.read(previous.sessionId)
            .filter((record): record is DispatchRecord => record.type === "dispatch" && record.attemptId === previous.attemptId)
            .at(-1);
          baseLedger.append({
            type: "dispatch",
            ts: new Date().toISOString(),
            ...identity,
            name: previous.name,
            workClass: source?.workClass ?? null,
            focus: source?.focus ?? null,
            recommendedProfile: source?.recommendedProfile ?? null,
            recommendedModel: source?.recommendedModel ?? null,
            recommendedEffort: source?.recommendedEffort ?? null,
            chosenProfile: source?.chosenProfile ?? null,
            chosenModel: source?.chosenModel ?? "",
            chosenEffort: source?.chosenEffort ?? "",
            routingReason: source?.routingReason ?? false,
            routingReasonText: source?.routingReasonText ?? null,
            workClassConfidence: source?.workClassConfidence ?? null,
            workClassProbabilities: source?.workClassProbabilities ?? null,
            purpose: "rework",
            // 지연 바인딩과 같이 원 attempt의 소유 계약과 필수 스킬 기대값을 잇는다. 빠지면 재작업 attempt의 [skill-read]가 기대 세트 없이 나간다.
            ...(previous.ownership ? { ownership: previous.ownership } : {}),
            ...(source?.requiredSkills ? { requiredSkills: source.requiredSkills } : {}),
          });
          observedAttempts.set(identity.attemptId, { ...identity, name: previous.name, status: "running", ownership: previous.ownership, restored: previous.restored, sourceRevision: null });
          const freshStart = snapshotRunStart(fresh[0]!, ctx);
          if (freshStart !== undefined) runStarts.set(identity.attemptId, freshStart);
          // 바인딩에 전송 직후 관측한 정확한 새 jobId를 둔다. 다른 job이 먼저 정산돼도 이 attempt를 소비하지 않는다.
          resumeByAgent.set(targetAgentId, { attemptId: identity.attemptId, jobId: fresh[0]!, sentAt });
          sendAdvisory(
            "rework-attempt",
            renderAdvisory(
              "rework-attempt",
              `REWORK write 전송 성공으로 같은 assignment의 새 attempt를 열었다: agentId=${targetAgentId} jobId=${fresh[0]!} attemptId=${identity.attemptId}. 그 실행의 settle이 이 attempt에 연결된다.`,
            ),
          );
          } else if (fresh.length === 0) {
            // 새 job이 아직 스냅샷에 없다. 성공 receipt를 보관하고 다음 기존 관측(settle)에서 실제 새 job을 묶는다.
            pendingResume.set(targetAgentId, { priorJobs: prior, sourceAttemptId: previous.attemptId, sentAt });
          }
        }
      }

      // task 호출은 pre-dispatch 경계가 따로 있으므로 재시도 문맥을 세우지 않는다.
      if (event.toolName === "task") {
        const callStart = taskCallStarts.get(event.toolCallId);
        taskCallStarts.delete(event.toolCallId);
        const reviewOrigin = pendingReviewOrigins.get(event.toolCallId);
        pendingReviewOrigins.delete(event.toolCallId);
        const details = event.details as { progress?: unknown; async?: { jobId?: unknown }; results?: unknown } | undefined;
        // 이 호출 안에서 실행을 마친 child(SingleResult). 실행 뒤 단계에서 실패한 child는 core가 error를 채운 결과를 isError와 함께 싣는다.
        const inlineResults = readInlineResults(details?.results);
        if (unsuccessful && inlineResults.size === 0) {
          // spawn하지 못한 task 실행 오류. 이 호출의 예약만 푼다.
          routing.releaseCall(event.toolCallId);
          return;
        }
        // task spawn 성공: 여기서 live maker로 등록한다. tool_call 시점에 등록하면
        // 다른 guard의 block으로 spawn이 없는데도 phantom maker가 남는다.
        // 실제 attempt identity는 이 spawn의 task 호출 id·index·session으로, canonical child id는 progress row 또는 inline 결과에서 캡처한다.
        const sessionId = (ctx.sessionManager?.getSessionId?.() ?? "").trim();
        // progress row의 index가 tasks[] 위치와 대응한다(AgentProgress.index). row.id가 canonical child id(= agent:// target)다.
        const progressAgentIds = new Map<number, string>();
        const failedRows = new Set<number>();
        if (Array.isArray(details?.progress)) {
          for (const [position, row] of details.progress.entries()) {
            if (!row || typeof row !== "object") continue;
            const record = row as { id?: unknown; index?: unknown; status?: unknown };
            if (typeof record.id !== "string" || !record.id) continue;
            const index = typeof record.index === "number" ? record.index : position;
            progressAgentIds.set(index, record.id);
            if (record.status === "failed") failedRows.add(index);
          }
        }
        const spawned = extractSpawnedTasks(event.input, todoProgressState.currentTodos);
        for (const task of spawned) {
          if (reviewOrigin) {
            const input = event.input;
            const itemPath = Array.isArray(input.tasks) ? `tasks/${task.index}` : readSpawnSteps(input) ? "steps" : "task";
            task.reviewOrigin = { ...reviewOrigin, briefSource: `${reviewOrigin.briefSource}/${itemPath}` };
          }
        }
        // 실제 wire: 각 spawn의 jobId는 ctx snapshot의 exact agentId 대응에서만 얻는다(없으면 미관측).
        const snapshot = ctx.getAsyncJobSnapshot?.();
        const jobByAgent = new Map<string, string>();
        for (const job of [...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])]) {
          const record = job as { id?: unknown; agentId?: unknown };
          if (typeof record.id === "string" && record.id && typeof record.agentId === "string" && record.agentId) {
            jobByAgent.set(record.agentId, record.id);
          }
        }
        // details.async.jobId는 batch primary 하나뿐이며 그 actor로 snapshot에서 확인될 때만, 단일 spawn일 때만 쓴다.
        const primaryJobId = typeof details?.async?.jobId === "string" ? details.async.jobId : "";
        const ids = new Map<number, { agentId: string; jobId: string }>();
        for (const task of spawned) {
          const inline = inlineResults.get(task.index);
          if (inline) {
            // inline child에는 async job이 없다. jobId를 지어내지 않는다.
            ids.set(task.index, { agentId: inline.agentId, jobId: "" });
            continue;
          }
          const agentId = progressAgentIds.get(task.index) ?? "";
          const jobId = (agentId ? jobByAgent.get(agentId) : undefined) ?? (spawned.length === 1 ? primaryJobId : "");
          ids.set(task.index, { agentId, jobId });
          // 관측된 모든 spawn jobId를 settle 연결 대상으로 등록한다(첫 child만 등록하지 않는다).
          if (jobId) jobIndex.set(jobId, { callId: event.toolCallId, taskIndex: task.index });
        }
        // async 발주 영수증(progress·async)에서는 core가 child job을 등록한 뒤 반환하므로 시작한 child의 job은 snapshot에 있다.
        // schedule에 실패한 child는 progress가 failed이고 job이 없다. 둘 다일 때만 시작하지 않은 child로 보고 owner에서 뺀다.
        // snapshot 부재만으로는 빼지 않는다. 영수증이 없는 결과는 inline 실행이다(task/index.ts): results[]에 있는 child만 시작했고,
        // 빈 results는 하나도 시작하지 못한 것이다. results[]에 있는 child는 어느 경우든 실제로 실행을 마쳤다.
        const asyncReceipt = Array.isArray(details?.progress) || details?.async !== undefined;
        const inlineOnly = !asyncReceipt && Array.isArray(details?.results);
        const started = spawned.filter((task) => inlineResults.has(task.index)
          || (!inlineOnly && !(failedRows.has(task.index) && !ids.get(task.index)?.jobId)));
        // 원장·관측 attempt는 이 판정을 먼저 따른다. 시작하지 못한 child는 미리 할당된 output id가 있어도 child id를 비워
        // 미관측 감사 행으로만 남긴다(원장은 child id가 있어야 실행 attempt로 센다). tasks[] index는 그대로 둔다(#22).
        const startedIndexes = new Set(started.map((task) => task.index));
        for (const task of spawned) if (!startedIndexes.has(task.index)) ids.set(task.index, { agentId: "", jobId: "" });
        // 병렬 결과에는 개별 완료 시각이 없다. 먼저 끝난 child의 응답도 포함하도록 tool_call부터 센다.
        const settledAt = Date.now();
        const batch = spawned.length > 1;
        const startedAt = new Map<number, string>();
        for (const [taskIndex, inline] of inlineResults) {
          const duration = inline.durationMs;
          const start = batch && callStart !== undefined ? callStart
            : duration !== undefined && Number.isFinite(duration) && duration >= 0 && duration <= settledAt
              ? settledAt - duration : callStart;
          if (start !== undefined) startedAt.set(taskIndex, new Date(start).toISOString());
        }
        const dispatched = routing.noteSpawned(event.input, sessionId, event.toolCallId, ids, startedAt);
        // 2026-12-11 벤치: 조용히 :auto로 바뀐 :high를 Main이 오류로 보고 같은 Maker를 최대 5번 다시 냈다.
        const droppedEfforts = routing.takeDroppedEfforts(event.toolCallId);
        const effortNote = droppedEfforts.length === 0
          ? ""
          : droppedEfforts.every((entry) => entry.endsWith("→:auto"))
            ? ` 요청한 강도(${droppedEfforts.join("; ")})는 설계대로 :auto로 바뀌어 발주됐다(강도는 판별기가 고른다). 오류가 아니니 같은 일을 다시 발주하지 않는다.`
            : ` 요청한 강도(${droppedEfforts.join("; ")})는 프로필 계약대로 확정 강도로 보정되어 발주됐다. 오류가 아니니 같은 일을 다시 발주하지 않는다.`;
        const identities: string[] = [];
        const live: SpawnedTaskMeta[] = [];
        for (const task of started) {
          const inline = inlineResults.get(task.index);
          // 끝난 inline child는 live owner가 아니다. 다시 실행 중인지는 그 canonical agentId의 실제 job으로만 본다.
          if (!inline) live.push(task);
          const entry = dispatched.get(task.index);
          if (!entry || !entry.identity.sessionId) continue;
          const { identity, ownership } = entry;
          task.identity = identity;
          if (identity.agentId) task.agentId = identity.agentId;
          if (identity.jobId) task.jobId = identity.jobId;
          observedAttempts.set(identity.attemptId, { ...identity, name: task.name ?? "", status: "running", ownership, restored: false, sourceRevision: null });
          const spawnStart = identity.jobId ? snapshotRunStart(identity.jobId, ctx) : undefined;
          if (spawnStart !== undefined) runStarts.set(identity.attemptId, spawnStart);
          // inline 결과는 그 attempt의 terminal 관측이다. async 정산과 같은 함수로 그 attempt 하나에만 outcome을 남긴다(수용은 Main 명시 판정).
          if (inline && (task.agent === undefined || task.agent === "maker")) {
            appendOutcome(identity, "", inline.status, inline.durationMs, inline.terminalRevision, { model: inline.resolvedModel, isFallback: inline.resolvedModelIsFallback });
          }
          // agentId와 jobId는 발주 이름과 다르거나 관측되지 않았을 때만 적는다. 판정 identity는 attemptId 하나다.
          const label = task.name ?? "<unnamed>";
          const agentNote = identity.agentId === label ? "" : ` agentId=${identity.agentId || "<unobserved>"}`;
          const jobNote = identity.jobId === label ? "" : ` jobId=${identity.jobId || "<unobserved>"}`;
          identities.push(`${label}${agentNote}${jobNote} attemptId=${identity.attemptId}${inline ? ` inline=${inline.status}` : ""}`);
        }
        if (identities.length > 0) {
          // 보류(held)도 기록된 판정이라 최종 정산을 통과한다. 같은 일을 새 발주로 다시 맡기면 옛 보류가 끝난 일 위에 남는다
          // (2026-10-18 PanelLane held → PanelView 수용). 새 발주가 잡히는 이 자리에서 열린 보류를 함께 보여 준다.
          // 인자 없는 read()는 마지막 1MiB만 읽어 앞선 발주를 놓친다. 이 session 기록 전체를 읽는다.
          const sessionRecords = baseLedger.read(sessionId);
          const openHeld = openHeldVerdicts(sessionRecords, sessionId)
            .map((entry) => `${entry.name || "<unnamed>"} attemptId=${entry.identity.attemptId}`);
          const heldNote = openHeld.length > 0
            ? ` 이 session에서 마지막 판정이 보류(held)로 남은 발주 ${openHeld.length}건: ${openHeld.join("; ")}. 이 발주가 그 일을 대신하거나 이어받으면 옛 attempt를 근거와 함께 rework 또는 accepted로 닫는다. 보류 이유가 그대로면 최종 답변에 열린 보류로 밝힌다.`
            : "";
          const expensive = expensiveMakerOverflow(sessionRecords, sessionId);
          const expensiveNote = expensive === null
            ? ""
            : ` 이 session의 고비용 Maker 발주가 상한을 넘었다: ${expensive.exceeded.map((side) => side === "astra"
              ? `Astra ${expensive.astra}회(상한 ${EXPENSIVE_MAKER_WARN_ABOVE}회)`
              : `Opus·Fable ${expensive.claude}회(상한 ${CLAUDE_HIGH_MAKER_WARN_ABOVE}회)`).join(", ")}. 막지 않지만 이번 답변에서 사용자에게 횟수와 이유를 알리고, 남은 일은 Main이 직접 처리하거나 NORMAL_SONNET, LIGHT_SONNET 등 더 가벼운 후보로 발주한다.`;
          sendAdvisory(
            "spawn-identity",
            renderAdvisory(
              "spawn-identity",
              `발주 identity(agentId·jobId는 이름과 다를 때만 표기): ${identities.join("; ")}. routing_verdict에는 이 attemptId를 쓴다.${effortNote}${heldNote}${expensiveNote}`,
            ),
          );
        }
        liveMakers.set(event.toolCallId, live);
        for (const task of started) {
          // 별도 호출이 같은 이름을 다시 써도 앞 child를 덮지 않는다. 키는 그 spawn identity다.
          if (task.name && (task.agent === undefined || task.agent === "maker")) {
            knownMakers.set(task.identity?.assignmentId ?? `${event.toolCallId}#${task.index}`, task);
          }
        }
        return;
      }

      if (event.toolName === "todo" && !unsuccessful) {
        const snapshot = readTodoSnapshot(event.details);
        if (snapshot) {
          todoProgressState = advanceTodoProgressState(
            todoProgressState,
            snapshot,
            event.input,
            event.details,
          );
        }
      }

      // pre-review: `wait`·`read proc://`가 auto-delivery보다 먼저 settled 결과를 보여 준 경계.
      if (unsuccessful) return;
      let via: "wait" | "read proc://";
      let jobDetails: unknown;
      if (event.toolName === "wait") {
        via = "wait";
        jobDetails = event.details;
      } else if (event.toolName === "read" && /^proc:\/\//.test(String(fieldOf(event.input, "path") ?? ""))) {
        const proc = fieldOf(event.details, "proc");
        const job = fieldOf(proc, "job");
        via = "read proc://";
        jobDetails = job ? { jobs: [job] } : proc;
      } else {
        return;
      }
      const settled = takeUnjudged(readReviewJobs(jobDetails, event.content, ctx), ctx);
      if (settled.length === 0) return;
      await runPreReview(
        ctx,
        via,
        settled,
      );
    });
  };
}

export default createJevRuntime();
