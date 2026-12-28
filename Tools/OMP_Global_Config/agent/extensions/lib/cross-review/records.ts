// 원장 기록의 모양과 해석: 체인, 지적의 차단 여부, 검사 실행 증거, 통과가 묶이는 파일.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import type {
  CrossReviewFile, CrossReviewFinding, CrossReviewLedgerRecord, CrossReviewRecord, CrossReviewResolution, CrossReviewResolveRecord,
  CrossReviewVerdict,
} from "../routing-ledger";
import {
  type ChangedLine, CrossReviewRefusal, DELETED_BLOB, type Exec, LANE_TAG, type Lane, type ReviewInput, type ReviewerFallback,
  type SessionRun, pathKey, realOf, within,
} from "./common";
import { isCodeFile, isDocFile, isTestFile } from "./classify";
import { changedInputs, currentInputBlobs, hashBytes, rawBlobId, readRoundEntry, readSnapshot, redactSecrets } from "./git-inputs";

/** A declared check to run here: its exact text and the directory it was declared from. */
export interface DeclaredCheck { command: string; cwd: string; checkBinding?: string }
/** Runs a declared check and returns the run, or undefined when it must not be run here. */
export type RunDeclaredCheck = (check: DeclaredCheck) => Promise<SessionRun | undefined>;

/** Refused only because no recorded run of this declared check counts, although the session already ran its text. */
export class UncountedCheck extends CrossReviewRefusal {
  constructor(message: string, readonly check: DeclaredCheck) { super(message); }
}

/**
 * A declared check whose text this session already ran in Bash in a shape that cannot count (piped, redirected, a trailing echo), latest first.
 * Only such text is run again here: the command was already allowed to run in this session. A check that needs the session's own shell variables is left alone.
 */
export function uncountedCheck(checks: readonly string[], runs: readonly SessionRun[], root: string, checkCwds?: CheckCwds): DeclaredCheck | undefined {
  const runnable = checks.filter((check) => !/[$`]/.test(check));
  // The check has to be a whole command here: it starts one (after an optional `timeout`), ends at an operator or redirect, and is not
  // inside a quote, comment, substitution or heredoc, where the same text may only be data. Quoted strings that closed earlier are fine;
  // one with a substitution inside is not blanked, so its opening quote stays and refuses the match.
  const ran = (command: string, check: string) => command.split(check).slice(0, -1).some((_, index, parts) => {
    const head = parts.slice(0, index + 1).join(check);
    const after = command.slice(head.length + check.length);
    const before = head.replace(/\\[\s\S]|'[^']*'|"(?:[^"\\$`]|\\[\s\S])*"/g, (text) => text[0] === "\\" ? text : "_");
    return !/['"`\\#$]|<</.test(before) && /(?:^|[;&|(\n])\s*(?:timeout\s+(?:-\S+\s+)*\S+\s+)?$/.test(before)
      && /^\s*(?:$|[|;&\n)]|(?:\s\d|&)?>)/.test(after);
  });
  for (const run of runs.toReversed()) {
    const command = run.tool === "bash" && !run.cancelled ? runnable.find((check) => ran(run.command, check)) : undefined;
    // An unfinished background job has no exit code yet. Wait for its delivery, not a second launch or an older match.
    if (command && !Number.isInteger(run.exitCode)) return;
    if (command) return { command, cwd: resolve(root, checkCwds && Object.hasOwn(checkCwds, command) ? checkCwds[command]! : "") };
  }
}

export function failedCheckNote({ command }: DeclaredCheck, run: SessionRun): string {
  return ` It was run here now and exited ${run.exitCode ?? "without a code"}: \`${command}\`\n${run.output.trim().split("\n").slice(-30).join("\n").slice(-4_000)}`;
}

/** 원장 finding id(R<round>-<표지>-<n>)의 라운드. 모양이 다르면 0. */
export function findingRound(id: string): number {
  const match = /^R(\d+)-/.exec(id);
  return match ? Number(match[1]) : 0;
}

/** defect: 코드가 틀렸다. evidence: 증거가 없다는 지적일 뿐 결함은 보이지 않는다. style: 이름·형식·문구. 옛 기록과 모르는 값은 defect로 읽는다. */
export type FindingKind = "defect" | "evidence" | "style";
export type ReviewFinding = CrossReviewFinding & { kind?: FindingKind };
/** 선언한 check와 맞고 exit 0이며 검토 파일의 마지막 수정 뒤에 시작한 bash 실행. */
export interface AcceptanceRun { command: string; startedAt: string }
export interface CheckOutcome extends AcceptanceRun { endedAt?: number; dirs: string[]; passed: boolean; evidenceAfter: number }
/** Repo-relative cwd at the first declaration of a check; old rows have no reverse-cd provenance. */
export type CheckCwds = Readonly<Record<string, string>>;
export type ReviewPartResult = {
  family: Lane; batch: number; model: string; status: "ok" | "error" | "unparsable"; reused: boolean;
  notCalled?: true;
  outage?: true;
  /** Legacy rows only kept one diagnostic per lane. false explicitly rules out recovery. */
  interruption?: "abort" | "timeout" | false;
  /** Absolute provider retry deadline (milliseconds since epoch), if announced. */
  retryAfter?: number;
  /** The first engine did not answer this batch, so `model` (the existing reviewer) was called. */
  fallback?: ReviewerFallback;
};
export type RecordedPart = ReviewPartResult & { answerHash?: string };
export type RetryAttempt = {
  parent?: string;
  cwd: string;
  files: string[];
  inputs: string[];
  references: string[];
  base?: string;
  supersedes?: ReviewInput["supersedes"];
};
export type CheckedRecord = CrossReviewRecord & {
  /** Round 1 only: the commit its diff compared against (the base, or HEAD read before collecting). Scope probes bind their baseline to it. */
  diffBase?: string;
  /** Reviewed paths whose bytes were stored unconverted (their raw git blob id equals the recorded blob). */
  unconverted?: string[];
  checks?: string[];
  checkCwds?: CheckCwds;
  acceptanceRuns?: AcceptanceRun[];
  checkOutcomes?: CheckOutcome[];
  attempt?: RetryAttempt;
  /** 공급자 한도로만 실패해 건너뛴 자리. 다른 자리가 모두 답했을 때만 통과로 남는다(2026-12-15). */
  limitSkipped?: Lane[];
  retryOf?: string;
  approvedRecovery?: true;
  promptEntries?: number;
  planFingerprint?: string;
  materialPlan?: string;
  repo?: string;
  verifyFixes?: { submissions: CrossReviewResolution[] };
  carryScope?: string;
  carryCwd?: string;
  carryRequest?: string;
  carriedFrom?: string;
  carriedBindings?: Record<string, { blob?: string; observedAt: string; probeUsed?: true }>;
  carriedResolutions?: CrossReviewResolution[];
  submittedResolutions?: CrossReviewResolution[];
  parts?: RecordedPart[];
};
export type CheckedResolveRecord = CrossReviewResolveRecord & {
  checkCwds?: CheckCwds;
  /** Exact inputs a failed check exercised when the resolver could not accept the replacement binding. */
  checkInputs?: CrossReviewFile[];
  testInputEditAfter?: number;
  checkOutcomes?: CheckOutcome[];
  failedOutcomes?: CheckOutcome[];
  acceptanceRun?: AcceptanceRun & { from: string };
  acceptedOutcomes?: CheckOutcome[];
  acceptedLegacy?: AcceptedOutcome[];
  invalidatedAcceptance?: true;
};

export function fileBinding(files: readonly CrossReviewFile[]): string {
  return JSON.stringify(files.map(({ path, blob, symlink }) => symlink ? [path, blob, "link"] : [path, blob]).sort(([a], [b]) => a! < b! ? -1 : a! > b! ? 1 : 0));
}

export function acceptanceBinding(record: Pick<CheckedResolveRecord, "files" | "inputs" | "checkInputs">): string {
  return JSON.stringify([fileBinding(record.files), fileBinding(record.checkInputs ?? record.inputs ?? [])]);
}

export function recordedCheckOutcomes(row: CheckedRecord | CheckedResolveRecord): readonly CheckOutcome[] | undefined {
  return row.type === "cross-review-resolve" && row.failedOutcomes?.length ? row.failedOutcomes : row.checkOutcomes;
}

export function recordedFailuresInRoot(
  records: readonly CrossReviewLedgerRecord[],
  rootOf: ReadonlyMap<string, string | null>,
  root: string,
  onlyBinding?: string,
): Map<string, CheckFailures> {
  const failures = new Map<string, CheckFailures>();
  for (const row of records) {
    if (row.type !== "cross-review" && row.type !== "cross-review-resolve") continue;
    const rowRoot = row.type === "cross-review"
      ? (typeof row.root === "string" && row.root ? pathKey(row.root) : null)
      : rootOf.get(row.reviewId);
    if (rowRoot !== root) continue;
    const runs = recordedCheckOutcomes(row);
    if (!runs?.some(run => !run.passed)) continue;
    const binding = acceptanceBinding(row);
    if (onlyBinding !== undefined && binding !== onlyBinding) continue;
    const scope = failures.get(binding) ?? emptyCheckFailures();
    for (const run of runs) if (!run.passed && matchesDeclaredOrigin(run.command, run.dirs, root)) noteCheckFailure(scope, run, root);
    failures.set(binding, scope);
  }
  return failures;
}

/**
 * 지적의 file이 가리키는 검토 경로. 저장소 기준 경로는 POSIX로 정규화해 정확히 맞추고, 절대 경로는 저장소 안일 때만 그 안의 경로로 읽는다.
 * 이름만 쓴 경로(슬래시 없음)는 같은 이름의 검토 경로가 하나일 때만 그 파일이다. 비었거나 같은 이름이 여럿이면 어느 파일인지 모른다("unknown").
 */
export function findingPath(file: string | undefined, reviewed: ReadonlySet<string>, root: string): string | "unknown" | undefined {
  const raw = (file ?? "").trim().replaceAll("\\", "/");
  if (!raw) return "unknown";
  let path = raw;
  const drive = /^[A-Za-z]:\//.test(raw);
  if (drive || posix.isAbsolute(raw)) {
    const top = `${root.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
    if (!(drive ? raw.toLowerCase().startsWith(top.toLowerCase()) : raw.startsWith(top))) return undefined;
    path = raw.slice(top.length);
  }
  path = posix.normalize(path);
  if (reviewed.has(path)) return path;
  if (path.includes("/")) return undefined;
  const named = [...reviewed].filter((item) => posix.basename(item) === path);
  return named.length === 1 ? named[0] : named.length > 1 ? "unknown" : undefined;
}

/** The reviewed files a probe verdict binds to: its finding's own file, or every file when the finding names none it can pin. */
export function probeBinding(file: string | undefined, reviewed: ReadonlySet<string>, root: string, all: readonly string[]): string[] {
  const path = findingPath(file, reviewed, root);
  return path && path !== "unknown" ? [path] : [...all];
}

/**
 * 통과를 막는 지적인가. 새 답을 받을 때 도구가 막지 않는다고 분류한 지적(notBlocking, 2026-12-07)과 바뀐 줄 밖의 지적(outsideChange,
 * 2026-12-05)은 자문이다. 그 밖에 어느 파일인지 모르는 지적(빈 file, 같은 이름의 검토 경로가 여럿)은 종류·심각도와 관계없이 막는다:
 * 표시 없는 옛 기록은 기록 당시 기준 그대로다. 그 밖에는 검토한 파일(체인이 본 경로, root 기준)을 가리키는 blocker·major defect만 막는다.
 * 형식·문체 지적, 증거만 요구하는 지적, 검토 밖 파일 지적은 자문이며 resolve·probe·delta 라운드를 요구하지 않는다.
 */
export function blocksPass(finding: ReviewFinding, reviewed: ReadonlySet<string>, root: string): boolean {
  if (finding.outsideChange || finding.notBlocking) return false;
  const path = findingPath(finding.file, reviewed, root);
  if (path === "unknown") return true;
  // 옛 기록과 모르는 kind는 defect로 본다: style·evidence라고 밝힌 지적만 자문이다.
  if (finding.kind === "style" || finding.kind === "evidence") return false;
  return path !== undefined && (finding.severity === "major" || finding.severity === "blocker");
}

/** 비교용으로 다듬은 글: 소문자, 공백 한 칸, 앞뒤 따옴표·문장부호 제거. */
const plainText = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim().replace(/^["'`“”‘’「」『』(]+|["'`“”‘’「」『』).,;:!?。]+$/g, "").trim();
/** 요구 문장이 수용 조건·사용자 요청·입력 중 하나에 그대로 있는가. 짧은 조각은 아무 데나 맞으므로 8자 미만은 받지 않는다. */
export function criterionFound(criterion: string | undefined, sources: readonly string[]): boolean {
  const wanted = plainText(criterion ?? "");
  return wanted.length >= 8 && sources.some((source) => plainText(source).includes(wanted));
}
/** 담당 심벌(`fn`, `fn()`, `Class.method`, `mod::fn`)의 마지막 이름이 파일 내용에 낱말로 있는가. */
function symbolIn(symbol: string | undefined, content: string | undefined): boolean {
  const name = (symbol ?? "").trim().replace(/^`+|`+$/g, "").replace(/\(.*\)$/, "").split(/\.|#|::/).at(-1)?.trim() ?? "";
  if (content === undefined || name.length < 2 || !/^[\p{L}_$][\p{L}\p{N}_$-]*$/u.test(name)) return false;
  // Unicode 패턴에서는 클래스 밖 `\-`가 문법 오류다(Verb-Noun 같은 이름). `-`는 그대로 두고 `$`만 이스케이프한다.
  return new RegExp(`(?<![\\p{L}\\p{N}_$-])${name.replaceAll("$", "\\$")}(?![\\p{L}\\p{N}_$-])`, "u").test(content);
}

/** Where a fresh answer's requirement and code evidence can be checked: the criteria texts and the reviewed contents. */
export interface FindingEvidence { reviewed: ReadonlySet<string>; root: string; criteria: readonly string[]; contents: ReadonlyMap<string, string> }

/**
 * 2026-12-07 사용자 결정(교차검수 = 독립 게시 차단 검증): 이번 라운드가 받은 새 지적만 분류한다. 막는 것은 명시 요구 누락(request),
 * 이번 변경이 깨는 호출자·API·데이터·상태 계약(regression), 데이터 손실·잘못된 대상·권한 경계·실패를 성공으로 처리(safety)뿐이고,
 * 차단 지적은 실패 조건(trigger)과 영향(impact)을 대야 한다. 근거를 밝히지 않은 답(basis 없음)은 경로를 모르는 major 말고는 예전 기준으로
 * 판정한다: reviewer가 형식을 어겨도 실결함이 통과로 바뀌지 않게 한다. safety는 경로를 몰라도 막고, 실행해야 가려지면(needs-run)
 * 확인될 때까지 막는다(mustSettle). 줄 없는 요구 누락은 첫 검토에서만 받으며(다음 라운드는 바뀐 줄 앵커가 먼저 자문으로 돌린다),
 * 조건 문장이 기준 글에 그대로 있고 담당 심벌이 그 검토 파일에 있어야 막는다.
 */
export function narrowFinding(finding: ReviewFinding, evidence: FindingEvidence): Pick<CrossReviewFinding, "notBlocking" | "mustSettle"> {
  if (finding.outsideChange) return {};
  const path = findingPath(finding.file, evidence.reviewed, evidence.root);
  if (path === undefined) return {};
  const serious = finding.kind !== "style" && finding.kind !== "evidence" && finding.severity !== "minor";
  if (!serious) return path === "unknown" ? { notBlocking: "no-path" } : {};
  const { basis } = finding;
  if (basis === undefined) return path === "unknown" && finding.severity === "major" ? { notBlocking: "no-path" } : {};
  if (basis === "defect") return finding.severity === "blocker" ? {} : { notBlocking: "general-defect" };
  if (basis === "safety") {
    const shown = finding.proof === "cited-line" && path !== "unknown" && finding.line !== undefined;
    if (!finding.trigger && !shown) return { notBlocking: "no-failure-chain" };
    return finding.proof === "needs-run" ? { mustSettle: true } : {};
  }
  if (path === "unknown") return { notBlocking: "no-path" };
  if (basis === "request" && finding.line === undefined
    && (!criterionFound(finding.criterion, evidence.criteria) || !symbolIn(finding.symbol, evidence.contents.get(path)))) return { notBlocking: "unbound-request" };
  return finding.trigger && finding.impact ? {} : { notBlocking: "no-failure-chain" };
}

export function classifiesFindings(paths: ReadonlySet<string>): boolean {
  let testsOnly = paths.size > 0;
  for (const path of paths) {
    if (isCodeFile(path)) return true;
    if (!isTestFile(path) || isDocFile(path)) testsOnly = false;
  }
  return testsOnly;
}

export function potentialBlockerOf(paths: ReadonlySet<string>, root: string): (finding: ReviewFinding) => boolean {
  return classifiesFindings(paths) ? (finding) => blocksPass(finding, paths, root) : () => true;
}
export function blockerOf(paths: ReadonlySet<string>, root: string, confirmed: ReadonlySet<string> = new Set()): (finding: ReviewFinding) => boolean {
  const otherwiseBlocks = potentialBlockerOf(paths, root);
  return (finding) => otherwiseBlocks(finding) && (finding.proof !== "needs-run" || finding.mustSettle === true || confirmed.has(finding.id));
}

/** Findings a verifyFixes round can answer. An owner's scope verdict confirms the claim as well: a fix for it is a fix for a blocking finding. */
export function verifiableBlockers(chain: readonly CrossReviewRecord[], findings: readonly CrossReviewFinding[]): Set<string> {
  const confirmed = new Set(chain.flatMap((row) => (row.verdicts ?? []).filter((verdict) => verdict.verdict === "confirmed" || ownerConfirmed(row, verdict)).map(({ id }) => id)));
  return new Set(findings.filter(blockerOf(chainPaths(chain), chain.at(-1)!.root, confirmed)).map(({ id }) => id));
}

export function resolutionsHint(blocking: ReadonlySet<string>): string {
  return `resolutions:[{id, status:"fixed"|"refuted", evidence}]${blocking.size ? ` for ${[...blocking].join(", ")}` : ""}`;
}

export function chainPaths(chain: readonly CrossReviewRecord[]): Set<string> {
  return new Set(chain.flatMap((record) => record.files.map((file) => file.path)));
}

// Align literal arguments with their original offsets. If quoting is ambiguous,
// inspect the entire command verbatim rather than hiding possible shell syntax.
function checkSteps(check: string): string[] {
  const shape = check.replace(/'[^'\r\n]*'|"(?:[^"\\$`\r\n]|\$[A-Za-z_])*"/g, word => "_".repeat(word.length));
  if (/['"`\\$#()]/.test(shape)) return check.trim().split(/\s*&&\s*/);
  let start = 0;
  return shape.split("&&").map(step => {
    const offset = start;
    start += step.length + 2;
    // Only known direct checks consume quoted arguments as data. Never assume
    // that for eval, shell wrappers or a quoted command name.
    if (/^[ \t]*(?:python3? -c|(?:bun|node) -e|bun test|grep|test)[ \t]/.test(step)) return step.trim();
    return check.slice(offset, offset + step.length).trim();
  });
}

/**
 * check로 받을 수 없는 이유. 실행 결과의 종료 코드가 곧 check의 종료 코드여야 하므로 `&&`로 잇는 것 말고는 `|`·`;`·`&`·줄바꿈을 받지 않고
 * (`|| true`, 파이프, 앞 명령 뒤 `exit 0`이 실패를 가린다), reviewer에게 보내고 원장에 남는 글이므로 비밀로 보이는 값도 받지 않는다.
 */
function checkProblem(check: string): string | undefined {
  if (redactSecrets(check).text !== check) return "contains a secret-looking value; checks are sent to the reviewer and stored in the ledger. Read the value from the environment instead.";
  const steps = checkSteps(check);
  if (/[\n\r]/.test(check) || steps.some(step => /[|;&]/.test(step.replaceAll("&&", ""))))
    return "can hide its own exit code: use one command or an && chain, without |, ;, &, || or newlines (put a pipeline in a script and declare the script).";
  for (const step of steps) {
    // In `test ! -e path`, ! is a predicate argument, not shell negation.
    const controls = step.replace(/^test[ \t]+!(?=[ \t])/, "");
    if (/(?:^|[\s('"&])!(?=[\s()<>]|$)/.test(controls)) return "cannot negate a check: ! also turns execution errors into success.";
  }
  if (!check.trim()) return;
  // Recognise simple, unambiguous non-checks. A project script's semantics still require review.
  if (steps.some((step) => /^(?:exit|return)(?:\s|$)/.test(step)) ||
      steps.every((step) => /^(?:(?:true|:|pwd)(?:\s*)|(?:echo|printf|cd|pushd)(?:\s.*)?|(?:[\w./-]+|'[^']+'|"[^"]+")\s+(?:--version|--help|-V|-h))$/.test(step)))
    return "does not establish an acceptance result: declare a test, build, or project-specific behavior check.";
}
// 디렉터리를 바꾸는 옵션(git·make·tar -C, bun·pnpm --cwd, npm --prefix 등)과, 셸 해석 없이 그대로 경로인 글자.
const DIR_OPTIONS: Record<string, true> = { "-C": true, "--cwd": true, "--dir": true, "--directory": true, "--prefix": true };
const PLAIN_PATH = /^[\w./@+,:=-]+$/;

/** 글자만으로 정해지는 cd·-C 대상. 낱말 맨 앞의 `~/`는 셸처럼 홈 폴더로 바꾼다. */
function plainTarget(word: string | undefined): string | undefined {
  const path = word?.replace(/^~(?=\/)/, homedir());
  return path !== undefined && PLAIN_PATH.test(path) && !path.startsWith("-") ? path : undefined;
}

/**
 * 명령이 도는 실제 디렉터리: 시작 디렉터리, `&&`로 이은 단계의 cd·pushd 대상(다음 단계의 기준이 된다), -C·--cwd 같은 옵션의 대상.
 * 있는 경로는 realpath로, 아직 없는 경로는 글자 그대로 푼다. 대상을 글자만으로 정할 수 없으면(인자 없는 cd, `cd -`, popd, `~user`·$·따옴표) undefined다.
 * `bash -c`, 서브셸, 스크립트 안의 cd는 보지 못한다(사고 방지용이며 악의적인 명령을 막지는 못한다).
 */
export function commandDirs(command: string, start: string): string[] | undefined {
  const begin = realOf(start);
  if (begin === undefined) return undefined;
  let here: string = begin;
  const dirs = [here];
  for (const segment of command.split("&&")) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    for (let index = 0; index < words.length; index++) {
      const word = words[index]!;
      const moves = index === 0 && (word === "cd" || word === "pushd" || word === "popd");
      const inline = /^(?:--cwd|--dir|--directory|--prefix)=(.*)$/.exec(word);
      if (!moves && !inline && !Object.hasOwn(DIR_OPTIONS, word)) continue;
      // `--cwd=~/x`의 ~는 셸이 풀지 않는다.
      const target = inline?.[1]?.startsWith("~") ? undefined : plainTarget(inline ? inline[1] : words[index + 1]);
      if (word === "popd" || target === undefined) return undefined;
      const next = realOf(resolve(here, target)) ?? resolve(here, target);
      dirs.push(next);
      if (moves) { here = next; break; }
      if (!inline) index++;
    }
  }
  return dirs;
}

/**
 * 새로 선언한 check는 원문 그대로 검사한 뒤(줄바꿈은 다듬기 전에 거절하고, 문제가 있으면 그 글을 되풀이하지 않고 거절한다) 앞뒤 공백·탭만 뗀다.
 * where가 있으면 check가 cd·-C로 검토 저장소 밖에서 돌거나 갈 곳을 글자로 정할 수 없을 때도 거절한다. 체인이 이미 기록한 check는 같은 기준으로 걸러 합친다.
 */
export function acceptedChecks(given: readonly string[] | undefined, inherited: readonly string[] = [], where?: { root: string; cwd: string }): string[] {
  const top = where ? realOf(where.root) ?? where.root : undefined;
  const kept: string[] = [];
  for (const [index, raw] of (given ?? []).entries()) {
    let problem = checkProblem(raw);
    if (!problem && where) {
      const dirs = commandDirs(raw, where.cwd);
      if (!dirs) problem = "changes directory in a way that cannot be checked (cd or pushd without one plain path, popd, ~user, $ or quotes): use plain paths inside the reviewed repository.";
      else if (!(enteringCd(raw.trim(), dirs[0]!, top!) ? dirs.slice(1) : dirs).every((dir) => within(top!, dir))) {
        problem = `runs outside the reviewed repository (a cd, pushd, -C or --cwd target leaves it): a check must run inside the repository whose change it proves.${within(top!, dirs[0]!) ? "" : ` This session works outside it, so start the check with one cd into ${top}: \`cd <path> && <command>\`.`}`;
      }
    }
    if (problem) throw new CrossReviewRefusal(`checks entry ${index + 1} ${problem}`);
    const check = raw.replace(/^[ \t]+|[ \t]+$/g, "");
    if (check && !kept.includes(check)) kept.push(check);
  }
  return [...new Set([...inherited.filter((check) => !checkProblem(check)), ...kept])];
}

/** Split only one literal leading cd. The remaining command is compared byte for byte. */
export function leadingCd(command: string, root: string): { dir: string; command: string } | undefined {
  const match = /^cd (\S+) && (.+)$/.exec(command);
  const target = plainTarget(match?.[1]);
  if (!match || target === undefined || /(?:^|&&)[ \t]*(?:cd|pushd|popd)(?:[ \t]|$)/.test(match[2]!)) return;
  const path = resolve(root, target);
  // Use the same physical directory as commandDirs, even when rejecting an out-of-root target.
  return { dir: realOf(path) ?? path, command: match[2]! };
}

/**
 * 저장소 밖 start에서 `cd <저장소 안> && 명령`으로 들어올 때 cd 뒤의 명령과 그 명령이 도는 디렉터리. cd 뒤는 시작 위치와 무관하게 저장소 안에서만 돈다.
 */
function enteringCd(command: string, start: string, root: string): { dir: string; command: string } | undefined {
  const entered = within(root, start) ? undefined : leadingCd(command, start);
  return entered && within(root, entered.dir) ? entered : undefined;
}

/** 기록된 실행에서 앞의 cd를 푸는 기준: 저장소 밖에서 시작했으면 그 위치, 아니면 루트. */
const cdOrigin = (dirs: readonly string[], root: string): string => dirs[0] && isAbsolute(dirs[0]) && !within(root, dirs[0]) ? dirs[0] : root;

function matchesLeadingCdOrigin(dir: string, dirs: readonly string[], root: string): boolean {
  const [start = "", target = ""] = dirs;
  return within(root, dir) && (pathKey(start) === pathKey(root) || (isAbsolute(start) && !within(root, start))) && pathKey(target) === pathKey(dir);
}

export function matchesDeclaredOrigin(command: string, dirs: readonly string[], root: string): boolean {
  const prefix = leadingCd(command, cdOrigin(dirs, root));
  return !prefix || matchesLeadingCdOrigin(prefix.dir, dirs, root);
}

/** Return the run directories in the declared command's spelling, without re-resolving the recorded cwd. */
function matchingCheckDirs(check: string, run: SessionRun, dirs: string[], root: string, declarationCwd?: string): string[] | undefined {
  const origin = declarationCwd === undefined ? root : resolve(root, declarationCwd);
  const outside = !within(root, origin);
  if (outside || !within(root, dirs[0]!)) {
    // One side started outside the repository: compare the command after its own cd and the directory it ran in.
    const start = outside ? origin : root;
    const declared = leadingCd(check, start);
    const executed = leadingCd(run.command, dirs[0]!);
    if (executed && pathKey(executed.dir) !== pathKey(dirs[1] ?? "")) return;
    const ran = executed ? dirs.slice(1) : dirs;
    if ((executed ?? run).command !== (declared?.command ?? check) || pathKey(ran[0]!) !== pathKey(declared?.dir ?? origin) || !within(root, ran[0]!)) return;
    return declared ? [start, ...ran] : ran;
  }
  if (check === run.command) return matchesDeclaredOrigin(check, dirs, root) ? dirs : undefined;
  const declared = leadingCd(check, root);
  if (declared) {
    if (within(root, declared.dir) && declared.command === run.command && pathKey(dirs[0]!) === pathKey(declared.dir)) return [root, ...dirs];
  } else if (declarationCwd !== undefined && pathKey(dirs[0]!) === pathKey(root) && dirs.length > 1) {
    const executed = leadingCd(run.command, root);
    if (executed?.command === check && within(root, executed.dir) && pathKey(executed.dir) === pathKey(resolve(root, declarationCwd)) &&
        pathKey(dirs[1]!) === pathKey(executed.dir)) return dirs.slice(1);
  }
}

/** Only a completed bash execution with known provenance can prove a declared check. */
export function checkOutcomes(runs: readonly SessionRun[], checks: readonly string[], after: number, root: string, failureAfter = after, checkCwds?: CheckCwds, checkBinding?: string): CheckOutcome[] {
  const top = realOf(root);
  if (top === undefined) return [];
  const outcomes: CheckOutcome[] = [];
  for (const run of runs) {
    const { startedAt, endedAt, dirs } = run;
    const passed = run.exitCode === 0 && !run.isError;
    if (passed && run.checkBinding !== undefined && run.checkBinding !== checkBinding) continue;
    const evidenceAfter = passed ? after : failureAfter;
    if (run.tool !== "bash" || run.cancelled || !Number.isInteger(run.exitCode)
      || !dirs?.length || !dirs.every(isAbsolute) || !(enteringCd(run.command, dirs[0]!, top) ? dirs.slice(1) : dirs).every((dir) => within(top, dir))
      || startedAt === undefined || !Number.isSafeInteger(startedAt) || startedAt <= evidenceAfter
      || (endedAt !== undefined && (!Number.isSafeInteger(endedAt) || endedAt < startedAt))) continue;
    for (const command of checks) {
      const scopeDirs = matchingCheckDirs(command, run, dirs, top, checkCwds && Object.hasOwn(checkCwds, command) ? checkCwds[command] : undefined);
      if (scopeDirs) outcomes.push({ command, startedAt: new Date(startedAt).toISOString(), endedAt, dirs: scopeDirs, passed, evidenceAfter });
    }
  }
  return outcomes;
}

export type ScopedOutcome = CheckOutcome & { from: string };
export type AcceptedOutcome = AcceptanceRun & { from: string };

export type CheckFailures = { byScope: Map<string, number>; byCommand: Map<string, number> };
function verifiedCdSuffix({ command, dirs }: CheckOutcome, root: string): string | undefined {
  const prefix = leadingCd(command, cdOrigin(dirs, root));
  if (prefix && matchesLeadingCdOrigin(prefix.dir, dirs, root)) return prefix.command;
}

function checkScope({ command, dirs }: CheckOutcome, suffix: string | undefined): string {
  return JSON.stringify([suffix ?? command, ...(suffix === undefined ? dirs : dirs.slice(1)).map(pathKey)]);
}

function emptyCheckFailures(): CheckFailures {
  return { byScope: new Map(), byCommand: new Map() };
}

function noteCheckFailure({ byScope, byCommand }: CheckFailures, run: CheckOutcome, root: string) {
  const suffix = verifiedCdSuffix(run, root);
  const scope = checkScope(run, suffix);
  const endedAt = run.endedAt ?? Infinity;
  byScope.set(scope, Math.max(byScope.get(scope) ?? -Infinity, endedAt));
  byCommand.set(run.command, Math.max(byCommand.get(run.command) ?? -Infinity, endedAt));
  // A dirless legacy pass cannot prove it ran somewhere other than this verified cd target.
  if (suffix !== undefined) byCommand.set(suffix, Math.max(byCommand.get(suffix) ?? -Infinity, endedAt));
}

export function survivingChecks<T extends CheckOutcome>(
  root: string,
  outcomes: readonly T[],
  legacy: readonly AcceptedOutcome[] = [],
  recorded?: CheckFailures,
) {
  let local: CheckFailures | undefined;
  for (const outcome of outcomes) if (!outcome.passed) noteCheckFailure(local ??= emptyCheckFailures(), outcome, root);
  // Equal completion times do not prove which result won. Legacy rows only establish that
  // a failure ending strictly before their start was older; any other same-command failure is ambiguous.
  return {
    legacy: legacy.filter(run => Date.parse(run.startedAt) > Math.max(
      local?.byCommand.get(run.command) ?? -Infinity, recorded?.byCommand.get(run.command) ?? -Infinity)),
    outcomes: outcomes.filter(run => {
      if (!run.passed) return false;
      const scope = checkScope(run, verifiedCdSuffix(run, root));
      return (run.endedAt ?? Date.parse(run.startedAt)) > Math.max(
        local?.byScope.get(scope) ?? -Infinity, recorded?.byScope.get(scope) ?? -Infinity);
    }),
  };
}

export function acceptedCheckEvidence(row: CheckedResolveRecord, root: string, testInputEditAfter = row.testInputEditAfter ?? -Infinity) {
  const recorded = row.acceptedOutcomes ?? [];
  const old = row.acceptedLegacy ?? (recorded.length === 0 && row.acceptanceRun ? [row.acceptanceRun] : []);
  return {
    hasEvidence: recorded.length > 0 || old.length > 0,
    accepted: recorded.filter(run => Date.parse(run.startedAt) > testInputEditAfter && matchesDeclaredOrigin(run.command, run.dirs, root)),
    legacy: old.filter(run => Date.parse(run.startedAt) > testInputEditAfter && !leadingCd(run.command, root)),
  };
}

// Once a matching blob set has evidence, later timestamp-only writes cannot erase a failure on it.
// The earliest recorded cutoff also admits overlapping runs; legacy success stored no cutoff.
export function matchingFailureCutoff(after: number, outcomes: readonly CheckOutcome[], legacy: readonly AcceptanceRun[]): number {
  return legacy.length ? 0 : outcomes.reduce((cutoff, run) => run.passed ? Math.min(cutoff, run.evidenceAfter ?? 0) : cutoff, after);
}

export function passingCheckRuns(runs: readonly SessionRun[], checks: readonly string[], after: number, root: string): AcceptanceRun[] {
  return survivingChecks(root, checkOutcomes(runs, checks, after, root)).outcomes.map(({ command, startedAt }) => ({ command, startedAt }));
}

export type GateEvidence = { records: readonly CrossReviewLedgerRecord[]; retry?: { paths: ReadonlySet<string>; message: string } };

/** The initial review is always code. Unlike historical probes, verdict-only probes have no reviewed files. */
export function deltaBlockReason(chain: readonly CrossReviewRecord[]): string | undefined {
  if (chain.some((record, index) => index > 0 && (!record.probeResults?.length || record.files.length > 0))) return "This chain already used its second code-review round.";
  const first = chain[0];
  if (!first || !first.findings.some(potentialBlockerOf(chainPaths([first]), first.root))) return "Round 1 had no blocking finding.";
}

export function reviewedBlobs(chain: readonly CrossReviewRecord[]): Map<string, string> {
  const seen = new Map<string, string>();
  for (const record of chain) for (const file of record.files) seen.set(file.path, file.blob);
  return seen;
}

export function findReview(records: readonly CrossReviewLedgerRecord[], reviewId: string): CrossReviewRecord | undefined {
  return records.find((record): record is CrossReviewRecord => record.type === "cross-review" && record.reviewId === reviewId);
}

export function finalFixSlot(chain: readonly CrossReviewRecord[]): boolean {
  return chain.filter((row) => !row.probeResults?.length).length === 2
    && !chain.some((row) => (row as CheckedRecord).verifyFixes);
}

export function ownerConfirmed(row: CrossReviewRecord, verdict: CrossReviewVerdict): boolean {
  // A scope verdict says the claim is real too: the finding blocks until it is closed with that scope recorded.
  return row.passable && (verdict.verdict === "confirmed" || verdict.verdict === "preexisting" || verdict.verdict === "platform")
    && (!row.probeResults?.length || row.probeResults.some(({ findingId }) => findingId === verdict.id))
    && row.reviewers.some((reviewer) => reviewer.status === "ok" && reviewer.family === findingLane(verdict.id) && reviewer.model === verdict.reviewer);
}

const moduleStem = (path: string): string => {
  const parts = path.split("/");
  const base = parts.pop()!.replace(/\..*$/, "");
  return base === "index" && parts.length ? parts.at(-1)! : base;
};

/**
 * Whether two reviewed files may depend on each other: one names the other's module, directly or through other reviewed
 * files, in any text given for it (its current content and the content the judging round saw, so an edit that removes the
 * reference still counts). Matching text over-connects (a short or common name matches more), which only voids more
 * evidence. A path without verified text (`undefined`) is related to every file.
 */
function relatedFiles(texts: ReadonlyMap<string, readonly string[] | undefined>): (a: string, b: string) => boolean {
  const paths = [...texts.keys()];
  const group = new Map(paths.map((path) => [path, path]));
  const top = (path: string): string => { let at = path; while (group.get(at) !== at) at = group.get(at)!; return at; };
  const name = new Map(paths.map((path) => [path, new RegExp(`(?<![\\w-])${moduleStem(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`)]));
  for (const [a, mine] of texts) for (const b of paths)
    if (mine && texts.get(b) && a !== b && (moduleStem(a) === moduleStem(b) || mine.some((text) => name.get(b)!.test(text)))) group.set(top(a), top(b));
  return (a, b) => !texts.get(a) || !texts.get(b) || top(a) === top(b);
}

type RoundBinding = (index: number, finding: CrossReviewFinding) => boolean;
/**
 * Whether what the owning reviewer judged in round `index` is still what stands now, for one finding (2026-12-06). The
 * finding's own files (every file when it names none) and the bound inputs must be what that round recorded, the
 * acceptance criteria the same, and no reviewed non-test code file that may depend on those files changed since. Any
 * other edit leaves that round's verdict on this finding in force: 12-05 chains lost verified closures to edits elsewhere.
 * The texts that decide "may depend" are read once here and accepted only when their bytes hash to the recorded blob the
 * way the rounds hash them, git's conversions included, so a CRLF or filtered file is judged like any other.
 */
export async function roundBinding(exec: Exec, git: string, chain: readonly CrossReviewRecord[], current: readonly CrossReviewFile[], inputs: readonly CrossReviewFile[] | undefined, acceptance: string | undefined) {
  const root = chain[0]?.root ?? "";
  const reviewed = chainPaths(chain);
  const paths = current.map(({ path }) => path);
  const now = new Map(current.map((file) => [file.path, file]));
  const inputBinding = inputs && fileBinding(inputs);
  const sameAcceptance = new Map<number, boolean>();
  const seenAt = (index: number) => {
    const seen = new Map<string, CrossReviewFile>();
    for (const item of chain.slice(0, index + 1)) for (const file of item.files) seen.set(file.path, file);
    return seen;
  };
  // A file that joined the review after that round has no record in it and counts as changed.
  const sameIn = (seen: ReadonlyMap<string, CrossReviewFile>, path: string) => {
    const was = seen.get(path);
    const is = now.get(path);
    return !!was && !!is && was.blob === is.blob && (is.blob === DELETED_BLOB || !!was.symlink === !!is.symlink);
  };
  /** Verified text of a file version: the current entry and each earlier copy. Missing or `undefined`: not verifiable. */
  const textOf = new Map<string, string | undefined>();
  const version = (file: CrossReviewFile) => `${file.path}\0${file.blob}\0${file.symlink ? "link" : "file"}`;
  if (chain.some((_, index) => { const seen = seenAt(index); return paths.some((path) => isCodeFile(path) && !sameIn(seen, path)); })) {
    const pinned = realOf(root);
    const text = async (file: CrossReviewFile, read: () => Buffer | null | undefined): Promise<string | undefined> => {
      if (file.blob === DELETED_BLOB) return "";
      try {
        const bytes = read();
        if (bytes && (file.symlink ? rawBlobId(bytes, file.blob) : await hashBytes(exec, git, root, file.path, bytes)) === file.blob) return bytes.toString("utf8");
      } catch { /* An entry or copy that cannot be read as recorded is related to every file. */ }
      return undefined;
    };
    // The current entry comes through the bound reader the rounds use, an earlier copy from the snapshot of the round that recorded it.
    for (const file of current) textOf.set(version(file), await text(file, () => pinned === undefined ? undefined : readRoundEntry(pinned, file.path, file.symlink === true)));
    for (const row of chain) for (const file of row.files) {
      if (textOf.has(version(file))) continue;
      textOf.set(version(file), await text(file, () => {
        const saved = readSnapshot(row.snapshotDir).get(file.path);
        return saved?.file && saved.blob === file.blob ? readFileSync(saved.file) : undefined;
      }));
    }
  }
  const relations = new Map<number, ReturnType<typeof relatedFiles>>();
  const relatedChanges = (index: number, own: readonly string[]) => {
    const seen = seenAt(index);
    const same = (path: string) => sameIn(seen, path);
    const changed = paths.filter((path) => !same(path) && isCodeFile(path));
    if (!changed.length) return [];
    if (!relations.has(index)) {
      // Each file's text now and, where it differs, the copy that round saw: a caller edited to drop its reference is still a caller.
      const texts = new Map<string, string[] | undefined>();
      for (const path of paths) {
        const text = textOf.get(version(now.get(path)!));
        const was = seen.get(path);
        const old = was && was.blob !== DELETED_BLOB && !same(path) ? textOf.get(version(was)) : "";
        texts.set(path, text === undefined || old === undefined ? undefined : old ? [text, old] : [text]);
      }
      relations.set(index, relatedFiles(texts));
    }
    const related = relations.get(index)!;
    return changed.filter((path) => own.some((file) => related(path, file)));
  };
  const stands: RoundBinding = (index, finding) => {
    const row = chain[index];
    if (!row?.passable || inputBinding === undefined || acceptance === undefined || fileBinding(row.inputs ?? []) !== inputBinding) return false;
    if (!sameAcceptance.has(index)) {
      let same = false;
      try { same = readFileSync(join(row.snapshotDir, ACCEPTANCE_FILE), "utf8").trim() === acceptance.trim(); } catch { /* No saved criteria: not provably the same. */ }
      sameAcceptance.set(index, same);
    }
    if (!sameAcceptance.get(index)) return false;
    const seen = seenAt(index);
    const own = probeBinding(finding.file, reviewed, root, paths);
    return own.every((path) => sameIn(seen, path)) && relatedChanges(index, own).length === 0;
  };
  return { stands, relatedChanges };
}

/**
 * Findings the owning reviewer withdrew in a code round (delta or fixes-only) whose verdict still stands: that round is
 * still binding for the finding and the owner has neither confirmed it nor judged it otherwise in a later code round.
 * Value: the chain index of that round. A probe withdrawal keeps its own rules in resolve.
 */
export function reviewerClosures(chain: readonly CrossReviewRecord[], findings: readonly CrossReviewFinding[], bound: RoundBinding): Map<string, number> {
  const known = new Map(findings.map((finding) => [finding.id, finding]));
  const out = new Map<string, number>();
  for (const [index, row] of chain.entries()) {
    const judged = new Map<string, boolean>();
    for (const verdict of row.verdicts ?? []) {
      if (!known.has(verdict.id)) continue;
      if (ownerConfirmed(row, verdict)) { judged.set(verdict.id, false); continue; }
      if (row.probeResults?.length || !row.passable) continue;
      if (!row.reviewers.some((reviewer) => reviewer.status === "ok" && reviewer.family === findingLane(verdict.id) && reviewer.model === verdict.reviewer)) continue;
      judged.set(verdict.id, verdict.verdict === "withdrawn" && judged.get(verdict.id) !== false);
    }
    for (const [id, withdrawn] of judged) if (withdrawn && bound(index, known.get(id)!)) out.set(id, index); else out.delete(id);
  }
  return out;
}

/** Probe rounds whose bound inputs are no longer the current ones: their verdicts do not bind. */
export async function staleProbeRounds(exec: Exec, git: string, root: string, chain: readonly CrossReviewRecord[]): Promise<Set<number>> {
  const stale = new Set<number>();
  for (const [index, probe] of chain.entries())
    if (probe.probeResults?.length && probe.inputs?.length && changedInputs(probe.inputs, await currentInputBlobs(exec, git, root, probe.inputs.map((input) => input.path))).length) stale.add(index);
  return stale;
}

/**
 * Owner probe withdrawals still bound to the current content. Value: the chain index of the probe round. A withdrawal binds
 * to its finding's file (all files when the finding names none), so fixing another finding in the same chain does not void
 * it. 12-01: a refuted pin finding could not close once other files were fixed.
 */
export function probeWithdrawals(chain: readonly CrossReviewRecord[], known: ReadonlyMap<string, CrossReviewFinding>, reviewedPaths: ReadonlySet<string>, root: string,
  blobs: ReadonlyMap<string, string>, paths: readonly string[], stale: ReadonlySet<number>): Map<string, number> {
  const withdrawn = new Map<string, number>();
  for (const [index, probe] of chain.entries()) {
    if (!probe.probeResults?.length || !probe.passable || probe.files.length || stale.has(index) || !probe.verdicts?.some((v) => v.verdict === "withdrawn")) continue;
    const seen = reviewedBlobs(chain.slice(0, index));
    for (const verdict of probe.verdicts) {
      const bound = probeBinding(known.get(verdict.id)?.file, reviewedPaths, root, paths);
      if (bound.some((path) => seen.get(path) !== blobs.get(path))) continue;
      if (verdict.verdict === "withdrawn" && probe.probeResults.some((result) => result.findingId === verdict.id)
        && probe.reviewers.some((r) => r.status === "ok" && r.family === findingLane(verdict.id) && r.model === verdict.reviewer))
        withdrawn.set(verdict.id, index);
    }
  }
  return withdrawn;
}

/** New-file line numbers as compact ranges ("12-18,40"), or "none". */
export function lineRanges(lines: readonly ChangedLine[]): string {
  const numbers = [...new Set(lines.filter(({ removed }) => !removed).map(({ line }) => line))].sort((a, b) => a - b);
  const out: string[] = [];
  for (let start = 0; start < numbers.length; start++) {
    let end = start;
    while (numbers[end + 1] === numbers[end]! + 1) end++;
    out.push(end > start ? `${numbers[start]}-${numbers[end]}` : `${numbers[start]}`);
    start = end;
  }
  return out.join(",") || "none";
}

/** finding id(`R1-OAI-2`)의 자리 표지에서 그 finding을 낸 reviewer 자리를 읽는다. 옛 자문 표지(ADV·GGL)나 읽지 못하는 id는 undefined다. */
export function findingLane(id: string): Lane | undefined {
  const tag = /^R\d+-([A-Z]+)-\d+$/.exec(id)?.[1];
  return (Object.keys(LANE_TAG) as Lane[]).find((lane) => LANE_TAG[lane] === tag);
}

/** 라운드 사본 디렉터리에 남기는 그 라운드의 acceptance. 이어지는 라운드가 acceptance를 생략하면 바로 앞 라운드의 것만 이어받는다(원장에는 싣지 않는다). */
export const ACCEPTANCE_FILE = "acceptance.txt";

export interface UnreviewedAcknowledgement { path: string; blob: string; evidence: string }
