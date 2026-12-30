import { readExitCode } from "@/lib/tool-exit-code";
import { toolNonSuccess } from "@/lib/tool-outcome";
import { isEditToolName, isWriteToolName } from "@/lib/tool-names";
import { isScratchOnlyWrite, readTouchedPaths } from "@/lib/turn-written-files";
import { resolveLocalFilePath } from "@/lib/file-links";
import { getRelativeFilePath } from "@/lib/file-paths";
import type { AssistantContentBlock, ToolCallContent, ToolResultMessage } from "@/lib/types";
import { reduceFlow, RunEvidence, shellEvidence, type FlowEntry, type ShellEvidence } from "@/lib/native/evidence";
import { ReleaseEvidence } from "./release-evidence";

/**
 * 한 턴의 작업 흐름: 조사 → 수정 → 검사 → 교차리뷰 → 커밋·푸시 → CI → 배포 단계마다 무슨 일이 있었는지,
 * 실패나 지적으로 수정에 되돌아온 횟수(회차), 그리고 진행 중인 턴의 다음 차례 단계. 전부 도구 호출과 그 결과에서 읽는다 —
 * 모델이 답변에 적은 말은 읽지 않는다.
 */

export const WORK_STAGES = ["investigate", "edit", "check", "review", "commit", "ci", "deploy"] as const;
export type WorkStage = (typeof WORK_STAGES)[number];

/** 검사 명령 낱말에서 읽는 검사 이름. 화면은 한국어 이름을 보이고 원래 명령은 펼쳐야 보인다. */
export type CheckLabel = "typecheck" | "lint" | "test" | "build" | "verify" | "smoke";

/**
 * 셸 명령의 판정. 셸이 0으로 끝났어도 판정 명령의 종료 코드가 셸 종료 코드까지 그대로 오지 않으면
 * (`| tail`, `; echo`, `|| true`, `&`, 바로 돌아오는 systemd-run …) 통과가 아니라 판정 미확인(unverified)이다.
 */
export type CheckState = "passed" | "unverified" | "failed" | "unobserved";

/**
 * 판정 미확인·결과 미관측의 까닭. 기록에서 읽은 사실만 담는다.
 * - `masked`: 셸은 0으로 끝났지만 판정 명령 뒤의 명령(파이프·`;`·`||`·`&` …)이 그 종료 코드를 가릴 수 있다.
 * - `syntax`: 셸이 해석하는 치환·묶음·펼침(`$(…)`·백틱·`( )`·`{ }`·`!`)이 있어 종료 코드를 따지지 않았다.
 * - `optional`: `--if-present`로 돌려, 스크립트가 없어도 0으로 끝난다.
 * - `compound`: 여러 단계를 한 명령으로 돌렸고 명령 전체가 실패했다.
 * - `noExit`: 결과는 있지만 종료 코드가 기록되지 않았다. `noResult`: 결과 기록이 없다. `interrupted`: 끝나기 전에 끊겼다.
 * - `noCompletion`: 백그라운드 job으로 넘어간 뒤 그 job의 완료 기록이 없다(흐름에서만 안다).
 */
export type UnknownReason = "masked" | "syntax" | "optional" | "compound" | "noExit" | "noResult" | "noCompletion" | "interrupted";

type CommandStage = "check" | "ci" | "deploy";
/** bash 명령 하나가 닿을 수 있는 단계: 검사·CI·배포와, 직접 실행한 커밋·푸시(`git commit`·`git push`). */
type JudgedStage = CommandStage | "commit";

/**
 * 명령 하나가 검사·커밋·CI·배포 가운데 둘 이상에 걸친 것. 셸 종료 코드는 명령 전체의 결과 하나뿐이라, 0이 아니면 명령이
 * 실패했다는 것만 알고 어느 단계의 명령이 실패했는지는 모른다(`failed`). 그때 단계마다의 판정은 미확인이다.
 */
export interface CompoundCommand {
  /** 이 명령이 닿은 단계, 단계 차례. */
  stages: JudgedStage[];
  /** 명령 전체가 실패로 끝났는지: 0이 아닌 종료 코드, 또는 종료 코드 없이 오류로 끝난 호출. */
  failed: boolean;
}

export interface CheckRun {
  toolCallId: string;
  command: string;
  state: CheckState;
  /** 결과에 기록된 종료 코드. 없으면 null. */
  exitCode: number | null;
  /** 명령 낱말에서 읽은 검사 이름, 나온 차례대로. 못 읽었으면 빈 배열. */
  labels: CheckLabel[];
  /** 검사와 CI·배포를 한 명령으로 실행했을 때만 있다. */
  compound?: CompoundCommand;
  /** 판정 미확인·결과 미관측일 때 그 까닭. */
  reason?: UnknownReason;
  refused?: true;
}

function readBashCommand(block: ToolCallContent | null | undefined): string | null {
  if (!block || typeof block !== "object" || block.toolName !== "bash" || !block.input || typeof block.input !== "object" || Array.isArray(block.input)) return null;
  const command = typeof block.input.command === "string" ? block.input.command.trim() : "";
  return command || null;
}

function recordedExit(result: ToolResultMessage): number | null {
  // A malformed transcript may have neither a numeric code nor SDK blocks.
  // Never manufacture an exit footer by discarding corrupt content.
  const code = (result.details as { exitCode?: unknown } | undefined)?.exitCode;
  if (typeof code === "number") return code;
  if (!Array.isArray(result.content) || result.content.some((part) => !part || typeof part !== "object")) return null;
  return readExitCode(result);
}

/** Only pass output to Rust if it can contain a status witness. Most
 * transcripts have much more output than command text. */
function judgeCommand(command: string, recorded: ToolResultMessage | undefined, detail = false): ShellEvidence {
  const skipped = harnessSkip(recorded);
  const result = skipped ? undefined : recorded;
  const failure = toolNonSuccess(result);
  const exitCode = result && failure !== "refused" && failure !== "scriptError" ? recordedExit(result) : null;
  const status = failure === "scriptError" ? 6 : failure === "refused" ? 5
    : failure === "failed" || (exitCode !== null && exitCode !== 0) ? 4
    : exitCode !== null ? 3 : result ? 2 : skipped === "interrupted" ? 1 : 0;
  const output = result && status < 5 && command.includes("$") && (command.includes("?") || command.includes("P")) ? resultText(result) : "";
  const evidence = shellEvidence(command, output, status, exitCode, detail);
  if (skipped === "notRun") evidence.verdicts = [];
  return evidence;
}

/** bash 호출 하나를 검사로 읽는다. 검사 명령이 없으면 null. CI·배포와 한 명령이면 `compound`가 붙는다. */
export function readCheckRun(block: ToolCallContent | null | undefined, result: ToolResultMessage | undefined): CheckRun | null {
  const command = readBashCommand(block);
  return command === null || !block ? null : checkRun(block, command, judgeCommand(command, result));
}

function checkRun(block: ToolCallContent, command: string, analysis: ShellEvidence): CheckRun | null {
  const judged = analysis.verdicts[0];
  if (judged?.stage !== "check") return null;
  return {
    toolCallId: block.toolCallId,
    command,
    state: judged.state,
    exitCode: judged.exitCode,
    labels: judged.labels,
    ...(judged.compound ? { compound: judged.compound } : {}),
    ...(judged.reason ? { reason: judged.reason } : {}),
    ...(judged.refused ? { refused: true } : {}),
  };
}

/* ---------- 단계 사건 ---------- */

/** 단계 사건 하나의 결과. 진행 중(running)은 아직 끝나지 않은 턴에서 결과가 오지 않은 호출이다. */
export type StepOutcome = "running" | "done" | CheckState;

interface StepCore {
  toolCallId: string;
  /** 이 사건이 일어난 회차(1부터). */
  attempt: number;
  outcome: StepOutcome;
  refused?: true;
  scriptError?: true;
  /**
   * 통과·완료로 끝났지만 그 뒤에 성공한 직접 수정이 있었다. 결과는 사실이지만 마지막 수정본을 보증하지 않는다.
   * 문서만 고친 수정도 예외가 아니다.
   */
  stale?: true;
}

export interface PlainStep extends StepCore {
  stage: "investigate" | "edit";
  /** 발주(task). 결과가 와도 맡긴 수정이 끝났다는 뜻은 아니어서 회차를 늘리지 않는다. */
  dispatch?: boolean;
  /**
   * 작업 기록(`isWorkRecordFile`)만 고친 수정. 앞선 커밋의 CI·배포 결과는 그대로 그 커밋의 사실이라 수정 전 결과로 돌리지
   * 않는다. 검사·리뷰는 다른 수정처럼 수정 전 결과가 된다.
   */
  recordOnly?: true;
}

/** 검사·CI·배포: 실행한 bash 명령과 기록된 종료 코드. 검사 이름은 검사 단계에서만 읽는다. */
export interface CommandStep extends StepCore {
  stage: CommandStage;
  command: string;
  /** 압축된 요청의 명령 본문을 생략해도 같은 검사끼리 묶기 위한 요청 안의 식별자. 명령과 실행 폴더(`cwd`)로 정한다. */
  commandKey?: string;
  /**
   * 검사가 실행된 폴더(`runDirectory`). 같은 명령이라도 폴더가 다르면 다른 검사다. 검사 단계에만 있고, 압축된 요약에서는
   * `commandKey`에 담긴 뒤 지운다.
   */
  cwd?: string;
  exitCode: number | null;
  labels: CheckLabel[];
  /** 여러 단계에 걸친 명령이면 그 단계들과 명령 전체의 실패 여부. 같은 호출이 단계마다 사건 하나씩 남긴다. */
  compound?: CompoundCommand;
  /**
   * 이 호출의 셸 종료 코드가 아닌 기록으로 판정했으면 그 기록 한 줄: 판정 명령 뒤 echo가 찍은 종료 코드(`exit=0`), 백그라운드
   * job의 완료 기록(`bg_3 · Command exited with code 0`), 배포 로그의 결과 줄(`READY 94661c1`), 커밋에 이어진 CI 실행 기록.
   */
  evidence?: string;
  /**
   * 기다린 실행의 결과를 CI 판정에서 뺐으면 그 결과와 까닭: 기록상 다른 커밋(`commit`, 앞 7자리)의 실행이었거나, CI 조회와
   * 한 명령에서 기다린 실행이 모두 게시 실행(`publish`)이었거나, 같은 명령이 본 그 실행이 통과도 실패도 아닌
   * conclusion(`unjudged`, skipped 등)으로 끝났다.
   */
  otherRun?: { kind: "commit"; sha: string; outcome: "passed" | "failed" } | { kind: "publish"; outcome: "passed" | "failed" } | { kind: "unjudged"; conclusion: string };
  /** 검사 사건이 판정 미확인·결과 미관측이면 그 까닭(`UnknownReason`). */
  reason?: UnknownReason;
}

/**
 * 교차리뷰: review는 받은 지적 수, resolve는 남은 지적 수. 결과를 못 읽었으면 null. `unusable`은 리뷰어 답을 쓸 수
 * 없었던 review(호출 실패·파싱 불가, `passable:false`)다 — 지적이 0건이어도 리뷰가 성립하지 않았으므로 판정 미확인이다.
 */
export interface ReviewStep extends StepCore {
  stage: "review";
  action: "review" | "resolve";
  findings: number | null;
  unusable?: true;
}

/**
 * 커밋·푸시: 결과에 기록된 커밋. `docsOnly`는 넘긴 파일이 모두 문서인 성공한 커밋이다. 문서는 확장자가 `.md`·`.mdx`·
 * `.markdown`·`.txt`이거나 `doc`·`docs` 폴더 아래(대소문자 무시)에 있는 파일이다 — 작업 기록의 evidence JSON도 문서다.
 */
export interface CommitStep extends StepCore {
  stage: "commit";
  commit: string | null;
  docsOnly: boolean;
  /** 커밋 메시지 첫 줄. 공개 미러의 CI 실행을 제목으로 잇는 데만 쓴다. 기록에 없으면 없다. */
  title?: string;
}

const DOC_FILE = /\.(?:md|mdx|markdown|txt)$/i;
const DOC_FOLDER = /^docs?$/i;

function isDocFile(file: string): boolean {
  return DOC_FILE.test(file) || file.split(/[\\/]/).slice(0, -1).some((segment) => DOC_FOLDER.test(segment));
}

/**
 * 실행에 쓰이지 않는 작업 기록: `doc/history/` 아래, 그 기록만 연결한 색인 변경과 `HANDOFF.md`.
 * 그 밖의 문서는 빌드·실행 입력일 수 있다.
 */
function isWorkRecordFile(file: string, cwd: string | undefined, diff: unknown): boolean {
  // 위로 올라가는 원 경로는 정규화해서 작업 기록으로 승격하지 않는다.
  if (file.split(/[\\/]/).includes("..")) return false;
  const base = cwd ? resolveLocalFilePath(cwd) ?? cwd : undefined;
  const own = getRelativeFilePath(resolveLocalFilePath(file, cwd) ?? file, base);
  // 작업 폴더 밖이거나, 절대 경로를 상대화할 폴더를 모르면 기록이라고 단정하지 않는다.
  if (/^[\\/]/.test(own) || /^[a-zA-Z]:[\\/]/.test(own)) return false;
  const segments = own.split(/[\\/]/).filter((segment) => segment !== "" && segment !== ".");
  if (segments.join("/") === "doc/README.md" && typeof diff === "string") {
    const changed = diff.split("\n").filter(line => /^[+-]/.test(line));
    return changed.length > 0 && changed.every(line => /^[+-]\d+\|-\s+[^|]*\]\(history\/[^()]+\)$/.test(line));
  }
  return segments.at(-1) === "HANDOFF.md"
    || (segments[0] === "doc" && segments[1] === "history" && segments.length > 2);
}

/** 고친 경로를 모두 알고(지운 파일 포함) 그것이 모두 작업 기록인 쓰기·수정. */
function isRecordOnlyEdit(block: ToolCallContent, result: ToolResultMessage | undefined, cwd: string | undefined): boolean {
  if (!result || !(isWriteToolName(block.toolName) || isEditToolName(block.toolName))) return false;
  const paths = readTouchedPaths(block.input, result);
  const diff = paths.length === 1 ? (result.details as { diff?: unknown } | undefined)?.diff : undefined;
  return paths.length > 0 && paths.every((path) => isWorkRecordFile(path, cwd, diff));
}

export type WorkStep = PlainStep | CommandStep | ReviewStep | CommitStep;

const INVESTIGATE_TOOLS: Record<string, true> = {
  read: true, grep: true, glob: true, find: true, ls: true, skim: true, web_search: true, fetch: true, ast_grep: true, lsp: true, recall: true, reflect: true,
};
/** tool-names 판별에 걸리지 않는 수정 도구. */
const EDIT_TOOLS: Record<string, true> = { multiedit: true, notebookedit: true, draft: true };
const LSP_EDIT_ACTIONS: Record<string, true> = { rename: true, rename_file: true };

function isEditCall(block: ToolCallContent, name: string): boolean {
  if (name === "task" || Object.hasOwn(EDIT_TOOLS, name)) return true;
  if (name === "lsp") return typeof block.input.action === "string" && Object.hasOwn(LSP_EDIT_ACTIONS, block.input.action);
  if (!isWriteToolName(block.toolName) && !isEditToolName(block.toolName)) return false;
  // `agent://Main`처럼 스킴이 붙은 대상에 쓰는 것은 파일 수정이 아니다(turn-written-files와 같은 기준).
  const target = block.input.file_path ?? block.input.path;
  return typeof target !== "string" || /^[a-zA-Z]:[\\/]/.test(target) || !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(target);
}

/** 작업용 임시 경로에만 쓴 쓰기·수정(`isScratchOnlyWrite`). 고친 결과가 아니라 조사의 산출물이다. */
function isScratchWrite(block: ToolCallContent, result: ToolResultMessage | undefined, cwd: string | undefined): boolean {
  return (isWriteToolName(block.toolName) || isEditToolName(block.toolName)) && isScratchOnlyWrite(block.input, result, cwd);
}

function readShellSteps(block: ToolCallContent, recorded: ToolResultMessage | undefined, live: boolean, cwd: string | undefined,
  command: string, analysis: ShellEvidence): WorkStep[] {
    const core = { toolCallId: block.toolCallId, attempt: 0 };
    const pending = live ? "running" : "unobserved";
    const job = readBackgroundJob(recorded);
    return analysis.verdicts.map((judged): WorkStep => {
      if (judged.stage === "commit") {
        const outcome = recorded ? (judged.state === "unobserved" && showsGitWrites(analysis.writes, recorded) ? "done" : COMMIT_OUTCOME[judged.state]) : pending;
        return { ...core, stage: "commit", ...(outcome === "done" ? readGitCommit(recorded) : { commit: null }), docsOnly: false, outcome,
          ...(judged.refused ? { refused: true } : {}),
        };
      }
      const own = judged.evidence ?? (job && judged.exitCode !== null ? `Command exited with code ${judged.exitCode}` : undefined);
      const evidence = own && job ? `${job.jobId} · ${own}` : own;
      const outcome: StepOutcome = recorded ? judged.state : pending;
      // 까닭은 검사 단계에만 붙인다. CI·배포는 뒤에서 다른 기록으로 판정이 바뀔 수 있다.
      const reason = judged.stage === "check" && outcome === judged.state ? judged.reason : undefined;
      return {
        ...core,
        stage: judged.stage,
        command,
        ...(judged.stage === "check" ? { cwd: runDirectory(block.input, cwd, block.toolCallId) } : {}),
        exitCode: judged.exitCode,
        labels: judged.labels,
        outcome,
        ...(judged.refused ? { refused: true } : {}),
        ...(judged.compound ? { compound: judged.compound } : {}),
        ...(evidence ? { evidence } : {}),
        ...(reason ? { reason } : {}),
      };
    });
}

function readStep(block: ToolCallContent, recorded: ToolResultMessage | undefined, live: boolean, cwd: string | undefined): WorkStep | null {
  if (!block.input || typeof block.input !== "object" || Array.isArray(block.input) || typeof block.toolName !== "string") return null;
  const skipped = harnessSkip(recorded);
  if (skipped === "notRun") return null;
  const core = { toolCallId: block.toolCallId, attempt: 0 };
  const pending: StepOutcome = live && !skipped ? "running" : "unobserved";
  // 확장 이름공간(`ext.edit` 등)은 마지막 이름만 본다. 시작했지만 끊긴 호출은 결과를 모른다.
  const name = block.toolName.toLowerCase().split(/[.:/]/).pop() ?? "";
  const result = skipped ? undefined : recorded;
  const details = (result?.details && typeof result.details === "object" ? result.details : {}) as Record<string, unknown>;
  const nonSuccess = toolNonSuccess(result);
  if (name === "cross_review") {
    const action = block.input.action === "resolve" ? "resolve" : "review";
    if (nonSuccess === "refused") return { ...core, stage: "review", action, findings: null, outcome: "unverified", refused: true };
    if (!result || nonSuccess) return { ...core, stage: "review", action, findings: null, outcome: !result ? pending : nonSuccess === "failed" ? "failed" : "unobserved" };
    if (action === "resolve") {
      if (details.pass === true) return { ...core, stage: "review", action, findings: 0, outcome: "passed" };
      const open = Array.isArray(details.open) ? details.open.length : null;
      return { ...core, stage: "review", action, findings: open, outcome: details.pass === false ? "failed" : "unobserved" };
    }
    const findings = Array.isArray(details.findings) ? details.findings.length : null;
    if (findings !== null && findings > 0) return { ...core, stage: "review", action, findings, outcome: "failed" };
    const reviewers: unknown[] = Array.isArray(details.reviewers) ? details.reviewers : [];
    const unusable = details.passable === false
      || reviewers.some((reviewer) => !reviewer || typeof reviewer !== "object" || !("status" in reviewer) || reviewer.status !== "ok");
    if (unusable) return { ...core, stage: "review", action, findings, outcome: "unverified", unusable: true };
    return { ...core, stage: "review", action, findings, outcome: findings === null ? "unobserved" : "done" };
  }
  if (name === "git_finalize") {
    const title = typeof block.input.message === "string" ? commitTitle(block.input.message) : undefined;
    const titled = title ? { title } : {};
    if (!result) return { ...core, stage: "commit", commit: null, docsOnly: false, ...titled, outcome: pending };
    if (nonSuccess === "refused") return { ...core, stage: "commit", commit: null, docsOnly: false, ...titled, outcome: "unverified", refused: true };
    // 성공은 결과가 밝힌 것만이다: `details.ok: true`, 커밋 SHA(details나 결과 글의 `Committed and pushed <SHA>`).
    // 오류이거나 `ok: false`면 실패이고, 그 밖은 결과 미관측이다.
    const sha = publishedSha(result, details);
    const failed = Boolean(nonSuccess) || details.ok === false;
    const ok = !failed && (details.ok === true || sha !== null);
    const files: unknown = block.input.files;
    const docsOnly = ok && Array.isArray(files) && files.length > 0 && files.every((file) => typeof file === "string" && isDocFile(file));
    return { ...core, stage: "commit", commit: ok ? sha : null, docsOnly, ...titled, outcome: ok ? "done" : failed ? "failed" : "unobserved" };
  }
  if (name === "git_integrate") {
    // 세션 worktree 브랜치를 대상 브랜치에 게시한 호출이다. 대상에 밀어 올린 SHA가 있을 때만 커밋 단계를 마쳤고, 충돌로 멈춘 결과
    // (`ok: false`, 오류 아님)와 던진 오류는 실패다. 되돌리기(abort)와 올릴 것이 없던 호출(up-to-date)은 게시 시도가 아니다.
    if (block.input.action === "abort" || details.stage === "up-to-date") return null;
    if (!result) return { ...core, stage: "commit", commit: null, docsOnly: false, outcome: pending };
    if (nonSuccess === "refused") return { ...core, stage: "commit", commit: null, docsOnly: false, outcome: "unverified", refused: true };
    const sha = publishedSha(result, details);
    const failed = Boolean(nonSuccess) || details.ok === false;
    const ok = !failed && sha !== null;
    const files: unknown = details.files;
    const docsOnly = ok && Array.isArray(files) && files.length > 0 && files.every((file) => typeof file === "string" && isDocFile(file));
    return { ...core, stage: "commit", commit: ok ? sha : null, docsOnly, outcome: ok ? "done" : failed ? "failed" : "unobserved" };
  }
  if (name === "eval") return readEvalCommit(block, result, pending);
  if (isEditCall(block, name)) {
    // 실패한 수정과 거절된 발주는 아무것도 바꾸지 않았다. 시작했지만 끊긴 수정은 썼는지 기록이 없다: 결과 미관측이고,
    // 관측된 수정이 아니라서 앞선 통과를 수정 전 통과로 돌리지 않고 회차도 늘리지 않는다.
    if (!skipped && nonSuccess) return null;
    if (isScratchWrite(block, result, cwd)) return { ...core, stage: "investigate", outcome: skipped ? "unobserved" : recorded || !live ? "done" : "running" };
    return {
      ...core,
      stage: "edit",
      outcome: result ? "done" : pending,
      ...(name === "task" ? { dispatch: true } : {}),
      ...(isRecordOnlyEdit(block, result, cwd) ? { recordOnly: true as const } : {}),
    };
  }
  if (Object.hasOwn(INVESTIGATE_TOOLS, name)) {
    const refused = nonSuccess === "refused";
    return { ...core, stage: "investigate", outcome: skipped || refused || nonSuccess === "scriptError" ? "unobserved" : recorded || !live ? "done" : "running",
      ...(refused ? { refused: true } : {}),
    };
  }
  return null;
}

/* ---------- 커밋 기록 ---------- */

/** 셸 판정을 커밋 사건의 결과로: 통과는 완료다. */
const COMMIT_OUTCOME: Record<CheckState, StepOutcome> = { passed: "done", failed: "failed", unverified: "unverified", unobserved: "unobserved" };

/** 커밋 메시지의 첫 줄. 비었으면 없다. */
function commitTitle(message: string): string | undefined {
  return message.split("\n")[0].trim() || undefined;
}

/** `git commit`이 찍는 `[main 94661c1] 제목` 줄. 분리된 HEAD(`[detached HEAD 94661c1]`)와 첫 커밋(`(root-commit)`)도 같다. */
const GIT_COMMIT_LINE = /^\[[^\]\n]*? ([0-9a-f]{7,40})\] (.+)$/m;
/** `git push`가 찍는 `4c570d7..94661c1  main -> main` 줄. 뒤 SHA가 올린 커밋이다. */
const GIT_PUSH_LINE = /^\s*\+?[0-9a-f]{7,40}\.{2,3}([0-9a-f]{7,40})\s+\S+\s+->\s+\S+/m;

/** 성공한 `git commit`·`git push` 출력에 찍힌 커밋(앞자리 SHA)과 제목. 못 읽었으면 커밋은 null이다. */
function readGitCommit(result: ToolResultMessage | undefined): { commit: string | null; title?: string } {
  const text = result ? resultText(result) : "";
  const made = GIT_COMMIT_LINE.exec(text);
  if (made) return { commit: made[1], title: made[2].trim() };
  return { commit: GIT_PUSH_LINE.exec(text)?.[1] ?? null };
}

/**
 * 종료 코드가 기록되지 않은 결과에서 git이 직접 찍은 성공 줄. 명령에 든 커밋에는 `[main 94661c1] 제목` 줄이, 푸시에는
 * `a..b  main -> main` 줄이 있어야 한다. 오류로 끝난 결과는 아니다.
 */
function showsGitWrites(writes: number, result: ToolResultMessage): boolean {
  if (toolNonSuccess(result)) return false;
  const text = resultText(result);
  return (!(writes & 1) || GIT_COMMIT_LINE.test(text)) && (!(writes & 2) || GIT_PUSH_LINE.test(text));
}

/**
 * 하네스가 대신 남긴 결과. `notRun`은 실행하지 않은 호출의 합성 결과(`details.executed: false`)라 아무 일도 없었다.
 * `interrupted`는 시작했지만 끊은 호출(`details.__interrupted`)이라 결과를 모른다.
 */
function harnessSkip(result: ToolResultMessage | undefined): "notRun" | "interrupted" | null {
  const details: unknown = result?.details;
  if (!details || typeof details !== "object") return null;
  if ("__synthetic" in details && details.__synthetic === true && "executed" in details && details.executed === false) return "notRun";
  return "__interrupted" in details && details.__interrupted === true ? "interrupted" : null;
}

/** eval 코드가 실제로 부르는 `tool.git_finalize(`·`tool.git_integrate(`. 이름을 글자로만 다루는 코드(`name === 'git_finalize'`)는 아니다. */
const EVAL_FINALIZE_CALL = /\btool\.git_(?:finalize|integrate)\s*\(/;
/**
 * 게시한 커밋: git_finalize 결과 글(`Committed and pushed <SHA> to …`, 원격이 없는 저장소는 `Committed <SHA> on …`),
 * git_integrate 결과 글(`Integrated <브랜치> and pushed <SHA> to …`), 결과 details(`commitSha: '<SHA>'`).
 */
const FINALIZED_COMMIT = /\b(?:Committed(?: and pushed)?|Integrated \S+ and pushed) ([0-9a-f]{40})\b|\bcommitSha["']?\s*:\s*["']([0-9a-f]{40})["']/;
/**
 * git_finalize·git_integrate가 거절하거나 실패한 기록: 던진 오류(`git_finalize failed at cross-review: …`)와, 돌려준 결과의 `ok: false`나
 * complete가 아닌 stage(`stage: 'cross-review'`, git_integrate의 `stage: 'conflict'`).
 */
const FINALIZE_FAILED = /\bgit_(?:finalize|integrate) failed\b|\bok["']?\s*:\s*false\b|\bstage["']?\s*:\s*["'](?!complete["'])[\w-]+["']/;
/** 게시 시도가 아닌 git_integrate 결과: 올릴 것이 없었거나(up-to-date) 되돌렸다(aborted). */
const INTEGRATE_UNPUBLISHED = /\bstage["']?\s*:\s*["'](?:up-to-date|aborted)["']/;
/** 코드에 글자 그대로 넘긴 커밋 메시지(`message: "…"`). 변수로 넘겼으면 읽지 않는다. */
const MESSAGE_LITERAL = /["']?\bmessage["']?\s*:\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/;

/** 결과가 밝힌 게시 커밋 SHA: details의 `commitSha`, 없거나 비었으면 결과 글(FINALIZED_COMMIT). */
function publishedSha(result: ToolResultMessage, details: Record<string, unknown>): string | null {
  if (typeof details.commitSha === "string" && details.commitSha.trim() !== "") return details.commitSha.trim();
  const pushed = FINALIZED_COMMIT.exec(resultText(result));
  return pushed?.[1] ?? pushed?.[2] ?? null;
}

function evalCode(input: Record<string, unknown>): string {
  if (typeof input.code === "string") return input.code;
  const cells: unknown = input.cells;
  if (!Array.isArray(cells)) return "";
  return cells.map((cell) => (cell && typeof cell === "object" && "code" in cell && typeof cell.code === "string" ? cell.code : "")).join("\n");
}

/**
 * eval에서 부른 git_finalize·git_integrate. 결과(백그라운드였으면 완료 기록)에 밀어 올린 커밋 SHA가 찍혔을 때만 완료다. 실패 기록이 찍혔거나
 * 셀이 오류로 끝났는데 SHA가 없으면 실패다. SHA와 실패 기록이 함께 있으면(셀 안의 다른 코드가 실패했을 수도 있다) 결과 미관측이다.
 * git_integrate가 올릴 것이 없었거나 되돌린 결과(SHA 없음)는 게시 시도가 아니다.
 */
function readEvalCommit(block: ToolCallContent, result: ToolResultMessage | undefined, pending: StepOutcome): CommitStep | null {
  const code = evalCode(block.input);
  if (!EVAL_FINALIZE_CALL.test(code)) return null;
  const message = MESSAGE_LITERAL.exec(code)?.[2];
  const title = message === undefined ? undefined : commitTitle(message.replace(/\\n/g, "\n").replace(/\\(["'`\\])/g, "$1"));
  const base = { toolCallId: block.toolCallId, attempt: 0, stage: "commit" as const, docsOnly: false, ...(title ? { title } : {}) };
  if (!result) return { ...base, commit: null, outcome: pending };
  const nonSuccess = toolNonSuccess(result);
  if (nonSuccess === "refused") return { ...base, commit: null, outcome: "unverified", refused: true };
  if (nonSuccess === "scriptError") return { ...base, commit: null, outcome: "unobserved", scriptError: true };
  const text = resultText(result);
  const pushed = FINALIZED_COMMIT.exec(text);
  const sha = pushed ? (pushed[1] ?? pushed[2]).toLowerCase() : null;
  if (!sha && INTEGRATE_UNPUBLISHED.test(text)) return null;
  const failed = FINALIZE_FAILED.test(text);
  if (sha && !failed) return { ...base, commit: sha, outcome: "done" };
  return { ...base, commit: null, outcome: !sha && (failed || nonSuccess === "failed") ? "failed" : "unobserved" };
}

/* ---------- 백그라운드 job ---------- */

/**
 * 블록 밖에 기록되는 백그라운드 job 완료 통지(async-result custom 메시지)의 글과, 그 통지 바로 앞 도구 호출 id(앞에 없으면
 * null). 완료가 어느 호출 뒤에 기록됐는지는 그 자리로만 안다. `jobs`는 통지 details의 job 기록이다.
 */
export interface JobNotice {
  text: string;
  after: string | null;
  jobs?: unknown;
}

/**
 * 백그라운드 job 하나의 완료 기록: job id, 그 job이 남긴 출력, 기록에 있으면 종료 코드. `failed`는 도구가 오류로 끝난 것,
 * `details`는 도구가 돌려준 결과 details(git_finalize의 `ok`, `commitSha`, `refused`)다.
 */
interface JobCompletion { jobId: string; text: string; exitCode: number | null; failed?: boolean; details?: object; job: object }

/** 완료 기록으로 바꾼 결과(`resolveBackgroundResults`)의 details에 붙는 표시: 어느 job이, 어느 호출 뒤에 끝났다고 기록됐는지. */
interface BackgroundJob { jobId: string; after: string }

/** 결과가 백그라운드 job으로 넘어갈 수 있는 도구. task는 빠진다: 발주 자체가 사건이고 에이전트의 완료는 따로 본다. */
const JOB_TOOLS: ReadonlySet<string> = new Set(["bash", "eval", "git_finalize", "git_integrate"]);

function readBackgroundJob(result: ToolResultMessage | undefined): BackgroundJob | null {
  const details = result?.details;
  const job: unknown = details && typeof details === "object" && "backgroundJob" in details ? details.backgroundJob : null;
  if (!job || typeof job !== "object" || !("jobId" in job) || !("after" in job)) return null;
  return typeof job.jobId === "string" && typeof job.after === "string" ? { jobId: job.jobId, after: job.after } : null;
}

/**
 * 백그라운드로 넘어간 호출의 job id: 결과 details의 `async.jobId`, 게시 도구면 `stage: "pending"`과 함께 온 `jobId`, 둘 다 없으면
 * 「Backgrounded … as job bg_N」로 시작하는 결과 글. id는 `bg_3`처럼 번호일 수도, `git-finalize-2`처럼 명령에서 딴 이름일 수도 있다.
 */
function launchedJob(result: ToolResultMessage): string | null {
  const details = result.details;
  const async: unknown = details && typeof details === "object" && "async" in details ? details.async : null;
  if (async && typeof async === "object" && "jobId" in async && typeof async.jobId === "string" && async.jobId) return async.jobId;
  if (details && typeof details === "object" && "stage" in details && details.stage === "pending" && "jobId" in details && typeof details.jobId === "string" && details.jobId) return details.jobId;
  const text = resultText(result).trimStart();
  return text.startsWith("Backgrounded") ? /\bBackgrounded as job ([\w-]+)/.exec(text)?.[1] ?? null : null;
}

/** `job`은 details의 job 기록이나 글 머리에 적힌 상태다. 종료 코드는 그 기록, 없으면 출력의 끝줄에서 읽는다. 하네스가 그 뒤에 붙인 길이와 시간 줄은 건너뛴다. */
function completion(jobId: string, text: string, job: object = {}): JobCompletion {
  const footer = /(?:^|\n)Command exited with code (-?\d+)(?:\n(?:Result length: .*|\[took .*\])?)*$/.exec(text.trimEnd());
  const exitCode = "exitCode" in job && typeof job.exitCode === "number" ? job.exitCode : footer ? Number(footer[1]) : null;
  const details = "toolResultDetails" in job && job.toolResultDetails && typeof job.toolResultDetails === "object" ? job.toolResultDetails : undefined;
  return { jobId, text, exitCode, failed: "status" in job && job.status === "failed", details, job };
}

/** `wait` 결과의 끝난 job들: details.jobs에 출력, 오류나 도구 결과가 실린 것, 거기에 아무것도 없으면 글의 `### bg_N [bash] — completed` 절의 코드 블록. */
function readWaitCompletions(result: ToolResultMessage): JobCompletion[] {
  const details = result.details;
  const jobs: unknown = details && typeof details === "object" && "jobs" in details ? details.jobs : null;
  // 기록에는 있지만 아무것도 실리지 않은 끝난 job. 이 job만 글에서 읽는다: 다른 job의 출력에도 같은 모양의 줄이 있을 수 있다.
  const bare = new Set<string>();
  const recorded = (Array.isArray(jobs) ? jobs : []).flatMap((job: unknown): JobCompletion[] => {
    if (!job || typeof job !== "object" || !("id" in job) || !("status" in job)) return [];
    if (typeof job.id !== "string" || (job.status !== "completed" && job.status !== "failed")) return [];
    const text = "resultText" in job ? job.resultText : "errorText" in job ? job.errorText : undefined;
    if (typeof text === "string") return [completion(job.id, text, job)];
    if ("toolResultDetails" in job) return [completion(job.id, "", job)];
    bare.add(job.id);
    return [];
  });
  if (recorded.length > 0 && bare.size === 0) return recorded;
  const text = resultText(result);
  const heads = [...text.matchAll(/^### (\S+) \[\w+\] — (completed|failed)$/gm)];
  const shown = heads.map((head, index) => {
    const start = (head.index ?? 0) + head[0].length;
    const section = text.slice(start, index + 1 < heads.length ? heads[index + 1].index : text.length);
    const open = section.indexOf("\n```\n");
    const close = section.lastIndexOf("\n```");
    return completion(head[1], open >= 0 && close > open ? section.slice(open + 5, close) : "", { status: head[2] });
  });
  return recorded.length > 0 ? [...recorded, ...shown.filter(({ jobId }) => bare.has(jobId))] : shown;
}

/**
 * async-result 통지의 끝난 job들: 하나면 「Background job bg_N (…) has completed.」와 그다음 안내 줄 뒤, 여럿이면 `── Job bg_N (…) ──`
 * 절마다. 괄호 안은 명령이라 여러 줄일 수 있다.
 */
function readNoticeCompletions(notice: JobNotice): JobCompletion[] {
  const jobs: unknown[] = Array.isArray(notice.jobs) ? notice.jobs : [];
  const recordOf = (id: string) => jobs.find((job): job is object => Boolean(job) && typeof job === "object" && "jobId" in (job as object) && (job as { jobId: unknown }).jobId === id);
  const body = notice.text.replace(/^\s*<system-notice>\s*\n?/, "").replace(/\s*<\/system-notice>\s*$/, "");
  const single = /^Background job (\S+)(?: \([\s\S]*?\))? has (completed|failed)\b[^\n]*(?:\n|$)(?:Resume your work[^\n]*(?:\n|$))?/.exec(body);
  if (single) return [completion(single[1], body.slice(single[0].length), recordOf(single[1]) ?? { status: single[2] })];
  const heads = [...body.matchAll(/^── Job (\S+) (?:\([\s\S]*?\) )?──$/gm)];
  return heads.map((head, index) => {
    const start = (head.index ?? 0) + head[0].length;
    return completion(head[1], body.slice(start, index + 1 < heads.length ? heads[index + 1].index : body.length).replace(/^\n/, ""), recordOf(head[1]));
  });
}

/** `read proc://bg_N`가 끝난 job을 보였으면(`1|bg_N [bash] — completed — …`) 줄 번호를 뗀 출력. */
function readProcCompletion(block: ToolCallContent, result: ToolResultMessage): JobCompletion | null {
  const path = block.input.path;
  const id = typeof path === "string" ? /^proc:\/\/([\w-]+)$/.exec(path)?.[1] : undefined;
  if (!id) return null;
  const [head, ...lines] = resultText(result).split("\n");
  const status = new RegExp(`^1\\|${id} \\[\\w+\\] — (completed|failed)\\b`).exec(head)?.[1];
  return status ? completion(id, lines.map((line) => line.replace(/^\d+\|/, "")).join("\n"), { status }) : null;
}

/**
 * 턴의 도구 호출마다 판정에 쓸 결과. 백그라운드로 넘어간 호출(`JOB_TOOLS`)은 그 뒤에 기록된 그 job의 첫 완료(`wait` 결과,
 * `read proc://bg_N`, async-result 통지)로 바꾼다 — 서버가 다시 떠 같은 id가 다시 쓰이면 새 실행이 그 뒤 완료를 받는다.
 * 완료 기록이 없는 백그라운드 호출은 결과가 없는 호출처럼 빠진다(진행 중 / 결과 미관측). bash의 job 상태 말(completed·failed)은
 * 판정에 쓰지 않는다 — 판정은 출력과 종료 코드로만 한다. 종료 코드가 없는 다른 도구는 failed면 오류로 끝난 결과다.
 * 값에는 그 턴 호출의 결과만 있다.
 */
function resolveBackgroundResults(
  blocks: readonly AssistantContentBlock[],
  toolResults: ReadonlyMap<string, ToolResultMessage>,
  notices: readonly JobNotice[] = [],
) {
  const resolved = new Map<string, ToolResultMessage>();
  const waiting = new Map<string, { block: ToolCallContent; result: ToolResultMessage }>();
  const noticesAfter = new Map<string, JobCompletion[]>();
  for (const notice of notices) {
    if (notice.after === null) continue;
    const deliveries = noticesAfter.get(notice.after) ?? [];
    deliveries.push(...readNoticeCompletions(notice));
    noticesAfter.set(notice.after, deliveries);
  }
  const settle = (completions: readonly JobCompletion[], after: string) => {
    for (const done of completions) {
      const launch = waiting.get(done.jobId);
      if (!launch) continue;
      waiting.delete(done.jobId);
      resolved.set(launch.block.toolCallId, {
        ...launch.result,
        isError: launch.block.toolName !== "bash" && done.failed === true,
        content: [{ type: "text", text: done.text }],
        details: { ...done.details, ...(done.exitCode === null ? {} : { exitCode: done.exitCode }), backgroundJob: { jobId: done.jobId, after } },
      });
    }
  };
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || block.type !== "toolCall") continue;
    const result = toolResults.get(block.toolCallId);
    if (result) {
      const job = JOB_TOOLS.has(block.toolName) ? launchedJob(result) : null;
      if (job) waiting.set(job, { block, result });
      else resolved.set(block.toolCallId, result);
      if (block.toolName === "wait") settle(readWaitCompletions(result), block.toolCallId);
      const proc = block.toolName === "read" ? readProcCompletion(block, result) : null;
      if (proc) settle([proc], block.toolCallId);
    }
    const deliveries = noticesAfter.get(block.toolCallId);
    if (deliveries) settle(deliveries, block.toolCallId);
  }
  return { results: resolved, noticesAfter };
}

/* ---------- 흐름 ---------- */

/** 수정에 되돌아온 일 하나. */
export interface LoopBack {
  /** 되돌아오게 한 실패나 지적이 있던 단계. */
  from: "check" | "review" | "ci";
  /** 실패한 회차. 되돌아온 뒤의 회차는 이보다 하나 크다. */
  attempt: number;
}

/**
 * `skipped`: 뒤 단계가 이미 지나간 빈 단계, 또는 끝난 턴에서 들어가지 않은 단계(건너뜀). `notNeeded`: 할 일이 없는 CI·배포 —
 * 문서만 바꾼 커밋 뒤의 배포, 공개 저장소가 바뀌지 않은 비공개 게시 뒤의 CI(`WorkFlow.publication`), 그리고 끝난 턴에서
 * 성공한 커밋이 없거나 마지막 성공한 커밋이 문서만 바꿨을 때 들어가지 않은 CI·배포. `stale`: 이 단계의 결과가 모두 그 뒤의
 * 수정보다 앞선다. 끝난 턴에는 `waiting`이 남지 않는다.
 */
export type StageStatus = "waiting" | "skipped" | "notNeeded" | "stale" | StepOutcome;

export interface StageView {
  stage: WorkStage;
  status: StageStatus;
  /** 지금 회차에 이 단계에서 일어난 사건. 조사는 회차를 나누지 않고 전부 모은다. */
  steps: WorkStep[];
  /** 앞 회차에 이 단계에서 일어난 사건. 조사는 늘 비어 있다. */
  earlier: WorkStep[];
}

export interface NextStage {
  stage: WorkStage;
  /** 실패나 지적이 풀리지 않아 수정으로 돌아가는 차례인지. */
  returning: boolean;
}

/**
 * 비공개 커밋의 게시가 공개 저장소를 바꾸지 않았다는 관측. 공개 저장소에 새 커밋이 없으면 공개 CI가 돌지 않는다(비공개
 * 저장소의 CI 잡은 손으로 띄울 때만 돈다, `.github/workflows/ci.yml`).
 * - `publicHeadUnchanged`: 마지막 커밋 뒤 그 커밋의 「Publish public mirror」 실행이 성공했고, 그 뒤 공개 저장소 `repo`의
 *   `ref`가 커밋 전부터 CI 성공이 기록된 `sha` 그대로였다. `runId`는 게시 실행 id다.
 * - `nothingToPublish`: 마지막 커밋 뒤 한 명령이 그 커밋(`commit`, 전체 SHA)의 게시 실행 로그에서 게시 워크플로가 남기는
 *   「Public tree already matches; nothing to publish」를 걸러 냈다. 실행 id와 공개 head는 기록에 없다.
 */
export type PublicationEvidence =
  | { kind: "publicHeadUnchanged"; repo: string; ref: string; sha: string; runId: string }
  | { kind: "nothingToPublish"; commit: string };

export interface WorkFlow {
  steps: WorkStep[];
  /** 지금 회차(1부터). */
  attempt: number;
  loops: LoopBack[];
  /** WORK_STAGES 차례. */
  stages: StageView[];
  /** 지금 단계: 가장 나중 사건의 단계. 성공한 커밋 뒤에는 아직 끝나지 않은 CI·배포(`currentStage`). 사건이 없으면 null. */
  current: WorkStage | null;
  /** 지금 회차에서 실패하지 않고 마지막 수정 뒤에 지난 가장 뒤 단계(조사는 모든 회차). 없으면 null. */
  reached: WorkStage | null;
  /** 다음 차례 단계. 진행 중인 턴에서만 정한다. 사건이 없거나 배포까지 지났거나 끝난 턴이면 null. */
  next: NextStage | null;
  /** CI가 필요 없다는 관측. 있으면 CI 단계는 notNeeded다. */
  publication: PublicationEvidence | null;
}

/** 앞선 실패를 덮을 수 있는 결과: 판정이 끝난 것(통과·실패·완료). 진행 중·미관측·판정 미확인은 실패를 지우지 않는다. */
function settles(outcome: StepOutcome): boolean {
  return outcome === "passed" || outcome === "failed" || outcome === "done";
}

/**
 * 검사가 실행된 폴더. bash 입력의 `cwd`를 세션 폴더 기준으로 기존 경로 규칙(`resolveLocalFilePath`)대로 풀고, 없으면 세션
 * 폴더다. 세션 폴더를 몰라 풀 수 없는 상대 경로는 같은 폴더인지 알 수 없으므로 그 호출에만 맞는 표지를 붙여 어떤 검사와도
 * 합치지 않는다. 공백도 경로의 일부라 자르지 않고, 대소문자·드라이브는 바꾸지 않으며 파일 시스템도 보지 않는다.
 */
function runDirectory(input: Record<string, unknown>, sessionCwd: string | undefined, toolCallId: string): string {
  const session = sessionCwd ? resolveLocalFilePath(sessionCwd) ?? sessionCwd : undefined;
  const own = typeof input.cwd === "string" ? input.cwd : "";
  if (!own) return session ?? "";
  // 세션 폴더가 루트(`/`)면 해석기가 끝의 `/`를 지운 빈 기준을 모르는 폴더로 본다. 그때만 이어 붙여 다시 푼다.
  const resolved = resolveLocalFilePath(own, session) ?? (session ? resolveLocalFilePath(`${session.replace(/\/+$/, "")}/${own}`) : null);
  return resolved ?? `?${toolCallId}`;
}

/** 같은 검사인지 가르는 열쇠: 실행 폴더와 명령. 압축된 요약은 이 열쇠를 숨긴 `commandKey`로 대신한다. */
export function checkIdentity(step: Pick<CommandStep, "command" | "cwd" | "commandKey">): string {
  return step.commandKey ?? JSON.stringify([step.cwd ?? "", step.command]);
}

/** 같은 폴더에서 같은 검사 명령을 다시 돌렸으면 마지막 결과만 남긴 검사 사건. 단계 요약의 수는 이것으로 센다. */
export function latestChecks(steps: readonly WorkStep[]): CommandStep[] {
  const latest = new Map<string, CommandStep>();
  for (const step of steps) {
    if (step.stage !== "check") continue;
    const key = checkIdentity(step);
    const previous = latest.get(key);
    if (previous?.outcome === "failed" && !settles(step.outcome)) continue;
    latest.set(key, step);
  }
  return [...latest.values()];
}

/** 여러 단계에 걸친 명령이 실패로 끝난 사건. 어느 단계의 실패인지 모르므로 그 단계를 지난 것으로 치지 않는다. */
export function isCompoundFailure(step: WorkStep): boolean {
  return "compound" in step && step.compound?.failed === true;
}

/* ---------- 비공개 게시와 공개 CI ---------- */

/** 기록된 성공한 CI 실행 하나: 저장소(`owner/name`, 소문자), 실행의 headSha, 기록으로 밝혀진 브랜치와 워크플로 이름(소문자). */
export interface CiSuccessHead {
  repo: string;
  sha: string;
  branch: string;
  workflow: string;
}

function blockText(block: unknown): string {
  return block && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : "";
}

function resultText(result: ToolResultMessage): string {
  const content: unknown = result.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.length === 1 ? blockText(content[0]) : content.map(blockText).join("\n");
}

/** 출력에서 줄 하나가 통째로 JSON인 것만 읽어, 객체와 배열 안의 객체를 나온 차례대로. */
function readJsonObjects(text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  if (!text.includes("{")) return objects;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) objects.push(entry as Record<string, unknown>);
    }
  }
  return objects;
}

function observeRuns(trail: RunEvidence, command: string, result: ToolResultMessage | undefined, order: number, github: Uint32Array) {
  // Standalone watches only need their shell status. Do not join or scan
  // their often lengthy output again to reconstruct an empty observation.
  if (!(github[0] & 31)) return trail.observe(order, github, 0, "", readJsonObjects);
  const record = (result && recordedExit(result) === 0 ? 1 : 0) | (result?.isError ? 2 : 0)
    | (command.includes("gh") ? 4 : 0) | (toolNonSuccess(result) ? 8 : 0) | (/\bgh\b/.test(command) ? 16 : 0);
  trail.observe(order, github, record, result ? resultText(result) : "", readJsonObjects);
}

/**
 * bash 호출 하나가 기록한 성공한 CI 실행들. 완료·success이고 저장소·브랜치·워크플로가 기록(JSON이나 그 호출의 `-R`·`--branch`·
 * `--workflow`)으로 밝혀졌으며 그 워크플로가 CI인 것만이다. 워크플로나 브랜치를 모르면 CI 성공의 증거가 아니다.
 */
export function readCiSuccessHeads(block: AssistantContentBlock, result: ToolResultMessage | undefined): CiSuccessHead[] {
  if (block?.type !== "toolCall") return [];
  const command = readBashCommand(block);
  if (command === null || !result || result.isError || !/\bgh\b/.test(command) || recordedExit(result) !== 0) return [];
  const { github } = shellEvidence(command, "", 0, null, true);
  if (!github || !(github[0] & 1)) return [];
  const trail = new RunEvidence();
  observeRuns(trail, command, result, 0, github);
  return trail.heads();
}

/**
 * 턴 블록을 차례로 읽어 작업 흐름을 만든다. 마지막 수정 뒤에 풀리지 않은 실패(검사 실패, 교차리뷰 지적이나 미해결,
 * CI 실패)가 있는데 다시 수정하면 회차가 하나 늘고 되돌아온 일(loop)이 남는다. 성공한 직접 수정보다 앞선 통과·완료는
 * stale이다. `live`는 아직 진행 중인 턴이다 — 결과가 아직 오지 않은 호출을 진행 중으로 보고 다음 차례 단계(`next`)를 정한다.
 * 끝난 턴은 다음 차례가 없고 들어가지 않은 단계를 건너뜀·필요 없음으로 닫는다. `priorCiHeads`는 이 블록들보다
 * 앞선 기록의 성공한 CI 실행이다(비공개 게시 판정에만 쓴다). `cwd`는 세션 작업 폴더다 — 임시 경로에만 쓴 수정을
 * 조사로 가를 때 그 폴더 안의 경로는 폴더 아래 부분만 본다. `jobNotices`는 블록 밖에 기록된 백그라운드 job 완료
 * 통지다(`resolveBackgroundResults`).
 */
export function deriveWorkFlow(
  blocks: readonly AssistantContentBlock[],
  toolResults: ReadonlyMap<string, ToolResultMessage>,
  live = false,
  priorCiHeads: readonly CiSuccessHead[] = [],
  cwd?: string,
  jobNotices: readonly JobNotice[] = [],
): WorkFlow {
  return readFlow(blocks, toolResults, live, priorCiHeads, cwd, jobNotices);
}

/** The request summary reports the original launch, not a later completion.
 * Share one shell judgement with the flow whenever the evidence is the same. */
export function requestEvidence(blocks: readonly AssistantContentBlock[], results: ReadonlyMap<string, ToolResultMessage>,
  prior: readonly CiSuccessHead[], cwd: string | undefined, notices: readonly JobNotice[]) {
  const checks: CheckRun[] = [];
  const flow = readFlow(blocks, results, false, prior, cwd, notices, checks);
  return { checks, flow };
}

function readFlow(blocks: readonly AssistantContentBlock[], toolResults: ReadonlyMap<string, ToolResultMessage>,
  live: boolean, priorCiHeads: readonly CiSuccessHead[], cwd: string | undefined, jobNotices: readonly JobNotice[], checks?: CheckRun[]): WorkFlow {
  let trail: RunEvidence | undefined;
  let release: ReleaseEvidence | undefined;
  let commit: string | null = null;
  let editedSinceCommit = false;
  const recordCommit = (step: WorkStep) => {
    if (step.stage === "commit" && step.outcome === "done") {
      commit = step.commit;
      editedSinceCommit = false;
    } else if (step.stage === "edit" && step.outcome === "done" && !step.recordOnly && !step.dispatch) {
      editedSinceCommit = true;
    }
  };
  let firstDeploy = Infinity;
  const list = Array.isArray(blocks) ? blocks : [];
  const launches: ReadonlyMap<string, ToolResultMessage> = toolResults instanceof Map ? toolResults : new Map();
  const { results, noticesAfter } = resolveBackgroundResults(list, launches, Array.isArray(jobNotices) ? jobNotices : []);
  const read: FlowEntry[] = [];
  list.forEach((block, order) => {
    if (!block || block.type !== "toolCall") return;
    const result = results.get(block.toolCallId);
    const command = readBashCommand(block);
    if (command !== null && result && (command.includes("watch-ci.mjs") || command.includes("updates/apply") || (release && command.includes("cuelo-cloud-update/")))) {
      (release ??= new ReleaseEvidence(live)).observe(command, result, order, commit, editedSinceCommit, recordedExit(result), () => resultText(result));
    }
    if (release) {
      if (result && block.toolName === "wait") release.wait(result);
      const deliveries = noticesAfter.get(block.toolCallId);
      if (deliveries) for (const { job, text } of deliveries) release.notice(job, text);
    }
    if (command === null) {
      const step = readStep(block, result, live, cwd);
      if (step) {
        recordCommit(step);
        read.push({ step, order });
      }
      return;
    }
    const analysis = judgeCommand(command, result, true);
    if (checks) {
      const original = launches.get(block.toolCallId);
      const check = checkRun(block, command, original === result ? analysis : judgeCommand(command, original));
      if (check) {
        // Summary and flow remain independently mutable SDK views.
        if (original === result) {
          check.labels = [...check.labels];
          if (check.compound) check.compound = { ...check.compound, stages: [...check.compound.stages] };
        }
        checks.push(check);
      }
    }
    if (analysis.github) observeRuns(trail ??= new RunEvidence(), command, result, order, analysis.github);
    for (const step of readShellSteps(block, result, live, cwd, command, analysis)) {
      recordCommit(step);
      // 백그라운드로 넘어간 뒤 완료 기록이 없는 검사는 결과가 빠진 것이 아니라 job의 끝이 기록되지 않은 것이다.
      const launch = result ? undefined : launches.get(block.toolCallId);
      if (step.stage === "check" && step.reason === "noResult" && launch && launchedJob(launch)) step.reason = "noCompletion";
      if (step.stage === "deploy" && firstDeploy === Infinity && typeof launches.get(block.toolCallId)?.timestamp === "number") firstDeploy = order;
      read.push({ step, order, revision: analysis.revision });
    }
  });
  // A deployment's final line may be in any subsequent tool result, not
  // necessarily a bash call. Feed each candidate once in transcript order.
  for (let i = firstDeploy; i < list.length; i++) {
    const block = list[i];
    const result = block?.type === "toolCall" ? results.get(block.toolCallId) : undefined;
    if (result) (trail ??= new RunEvidence()).log(i, resultText(result));
  }
  const publication = trail?.link(read, priorCiHeads, (id) => {
    const launch = launches.get(id);
    const details = launch?.details;
    const wall = details && typeof details === "object" && "wallTimeMs" in details && typeof details.wallTimeMs === "number" ? details.wallTimeMs : 0;
    return { at: typeof launch?.timestamp === "number" ? launch.timestamp : NaN, wall };
  }) ?? null;
  // These are not `gh run`/Linux update commands. Merge only after native
  // linking so an unrelated shell query or READY line cannot judge them.
  if (release?.entries.length) {
    read.push(...release.entries);
    read.sort((a, b) => a.order - b.order);
  }
  return reduceFlow(read, live, publication, WORK_STAGES, checkIdentity);
}
