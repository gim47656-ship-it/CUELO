// 교차검증 모듈이 함께 쓰는 계약(계열, 상한, 변경 파일, 요청과 거절)과 작은 helper.
import { createHash } from "node:crypto";
import { constants as fsConstants, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Effort } from "@oh-my-pi/pi-ai";
import { type CrossReviewUsage, DEFAULT_LEDGER_PATH } from "../routing-ledger";

/** 저자 모델의 계열. 필수 reviewer 자리를 정하는 데만 쓴다. */
export type Family = "openai" | "anthropic" | "deepseek";
/** Required reviewer lane. slop_check shares these two lanes. */
export type Lane = "openai" | "anthropic";
export type Exec = (command: string, args: string[], options: { cwd: string; stdin?: Buffer }) => Promise<{ code: number; stdout: string; stderr?: string }>;

/** 새 호출 상한과 별개로, 예전 5라운드 체인도 읽고 resolve할 수 있다. */
export const MAX_RECORDED_ROUNDS = 5;
/** probe 결과 한 건의 출력 발췌 상한(UTF-8 바이트, 비밀 가림 뒤). 넘으면 앞뒤 절반씩 남기고 가운데를 자른다. */
export const MAX_PROBE_OUTPUT_BYTES = 8 * 1024;
/** 한 번의 review 호출에 싣는 probe 출력 발췌 합계 상한(UTF-8 바이트). 넘으면 호출을 거절한다. */
export const MAX_PROBE_TOTAL_BYTES = 40 * 1024;
/** probe 명령 문자열 상한(문자). 넘으면 자른다. */
export const MAX_PROBE_COMMAND_CHARS = 1_000;
/**
 * reviewer가 낸 재현 방법 문장(steps·expect*) 한 개의 상한(문자). 넘으면 자른다: 모든 지적에 재현 방법을 요구해도(2026-11-03) 원장·결과의 지적 하나는
 * 이만큼만 커진다. 답 전체가 모델 출력 한도에 닿지 않도록 프롬프트는 이보다 훨씬 짧게 쓰라고 한다.
 */
export const MAX_PROBE_TEXT_CHARS = 2_000;
/** 모델 한 번 호출에 넣는 변경 본문 상한(UTF-8 바이트). 약 7만~10만 토큰이다. */
export const MAX_INPUT_BYTES = 300 * 1024;
export const MAX_CONCURRENT_BATCHES = 3;
export const REVIEW_TIMEOUT_MS = 600_000;
export const MAX_REVIEW_ROUND_MS = 600_000;
export const SLOT: Record<Lane, string> = { openai: "crossReviewOpenAI", anthropic: "crossReviewAnthropic" };
export const LANE_TAG: Record<Lane, string> = { openai: "OAI", anthropic: "ANT" };
export const DELETED_BLOB = "deleted";
/** 원장에 남기는 reviewer 원문 발췌 길이. 전문은 사본 디렉터리의 raw-<계열>.txt에 둔다. */
export const RAW_EXCERPT_CHARS = 20_000;
/** 도구 결과로 Main에 돌려주는 발췌 길이. 더 필요하면 rawFile을 읽는다(긴 답을 매번 컨텍스트에 싣지 않는다). */
export const RESULT_EXCERPT_CHARS = 2_000;

/**
 * 바뀐 줄 하나. removed면 line은 이전 파일의 줄 번호다. comment는 그 줄이 블록 주석 안의 줄(여는 줄·닫는 줄 포함)이라 marker 판정에서 빼는 표시다
 * (markBlockComments가 파일 전체 내용으로 상태를 알아 붙인다). 없으면 줄 하나만 보고 판정한다.
 */
export interface ChangedLine { line: number; text: string; removed?: boolean; comment?: true }

/**
 * 호출마다 Bun 프로세스를 띄운다. pi.exec와 달리 큰 diff를 자르지 않는다. 실행 실패는 code -1이다. 출력 맨 앞의 BOM은 지우지 않는다
 * (`git cat-file blob`으로 읽은 HEAD 내용의 BOM 유무를 주석·버전 비교가 지금 바이트와 같은 기준으로 보아야 한다).
 */
export function spawnExec(signal?: AbortSignal): Exec {
  const decode = async (stream: ReadableStream<Uint8Array>) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(await new Response(stream).arrayBuffer());
  return async (command, args, options) => {
    try {
      const child = Bun.spawn([command, ...args], { cwd: options.cwd, env: process.env, stdout: "pipe", stderr: "pipe", stdin: options.stdin ?? "ignore", signal });
      const [stdout, stderr, code] = await Promise.all([decode(child.stdout), decode(child.stderr), child.exited]);
      return { code, stdout, stderr };
    } catch (error) {
      return { code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }
  };
}

export const pathKey = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted";
  /** git blob(작업 트리 내용을 git이 커밋할 모양으로 해시한 값). 삭제는 "deleted". */
  blob: string;
  binary: boolean;
  symlink?: true;
  /** HEAD 대비 주석만 바뀐 TS/JS 수정으로 증명됐을 때만 true(commentOnlyEdit). 게이트 대상이 아니다. */
  commentOnly?: true;
  /** HEAD 대비 semver 문자열만 바뀐 수정일 때만 true(versionOnlyChange). 게이트 대상이 아니다. */
  versionOnly?: true;
  /** `.finalize-checks.json` that keeps every check HEAD had, unchanged, and only adds new ones (checksOnlyAdded). */
  checksOnlyAdded?: true;
  /** HEAD(심사 기준 커밋)에 있는 파일과 바이트가 같은 사본이거나, 이 변경에서 새 경로로 옮긴 원본일 때만 true(copyOrigin·markMoves). 게이트 대상이 아니다. */
  copyOnly?: true;
  /** 커밋된 파일을 복사해 고친 새 파일의 원본 경로. changedLines는 이 원본과 달라진 줄이다. */
  copiedFrom?: string;
  /** marker 판정에 쓰는 바뀐 줄. 새 파일은 전체, 수정은 추가·삭제 줄, 파일 삭제는 HEAD 내용이 삭제 줄이다. */
  changedLines: ChangedLine[];
  /** Advisory inventory can count a file without materializing its marker lines. */
  changedLineCount?: number;
  /** 검토 본문: 수정·삭제는 통합 diff, 새 파일은 줄 번호를 붙인 전체 내용. */
  text: string;
  /** blob·본문·2회차 사본이 모두 이 한 번 읽은 바이트에서 나온다. 삭제는 null. */
  content: Buffer | null;
}

/** 의존 입력이 일반 파일이 아닌 상태(링크·디렉터리·읽을 수 없음)를 나타내는 값. git blob이 아니므로 어떤 기록과도 같을 수 없다. */
export const NOT_REGULAR_BLOB = "not-a-regular-file";

export const DEFAULT_CROSS_REVIEW_DIR = join(dirname(dirname(dirname(import.meta.dir))), "cross-review");

/**
 * 원장·2회차 사본의 위치. OMP_CROSS_REVIEW_LEDGER·OMP_CROSS_REVIEW_DIR은 테스트·검증용 재지정이며 운영에서는 쓰지 않는다.
 * 원장은 ~/.omp/agent/routing-ledger.jsonl(저장소와 무관한 전역 파일)이라 게이트가 어느 저장소에서든 같은 통과 기록을 본다.
 */
export function ledgerPath(): string { return process.env.OMP_CROSS_REVIEW_LEDGER || DEFAULT_LEDGER_PATH; }
export function snapshotRoot(): string { return process.env.OMP_CROSS_REVIEW_DIR || DEFAULT_CROSS_REVIEW_DIR; }

export class CrossReviewRefusal extends Error {
  constructor(message: string, readonly worktree?: {
    root: string;
    changes: readonly ChangedFile[];
    inputs: ReadonlyMap<string, string>;
  }) {
    super(message);
  }
}
/**
 * references: 검토 대상이 아닌 맥락용 기존 파일(cwd 기준 상대 경로). 통과가 덮지 않고 변경 파일 심사를 대신하지 못한다.
 * inputs: 변경이 일관돼야 하는 의존 입력(명세·계약·스키마·호출자)의 기존 파일. 참고와 같은 읽기·필터를 쓰지만 통과에 묶인다: 입력이 통과 뒤에 바뀌면 게이트가 그 통과를 덮지 않는 것으로 본다. files와 겹칠 수 없고 이어지는 라운드가 이어받는다.
 * probeResults: 앞 라운드 finding의 probe를 실제로 돌린 결과. 있으면 이 호출이 체인의 probe 라운드이며 코드 변경이 없어도 된다.
 */
export interface ProbeResultInput {
  findingId: string; command: string; exitCode: number; output: string;
  /** 같은 명령을 기준 버전(HEAD 또는 그 조상)에서 돌린 결과. reviewer의 preexisting 판단에 쓴다. */
  baseline?: { revision: string; command: string; exitCode: number; output: string };
  /** 결과가 보이는 비 Linux 플랫폼. reviewer의 platform 판단에 쓴다. */
  platform?: string;
}
/**
 * maker: subagent 세션의 호출. resolve는 Main 전용이라 다음 단계 안내가 resolve 대신 Main에게 보고하는 길을 적는다.
 * sessionRuns: 호출 세션 branch에 하네스가 남긴 bash·eval 실행 기록. 1라운드는 OBSERVED RUNS로 싣고, 모든 코드 라운드는 checks와 맞는 통과 실행을 기록한다. 저자가 타이핑한 결과가 아니다.
 * checks: 저자가 선언한 정답 기준 명령. 코드 파일을 검토한 체인은 그중 하나가 마지막 수정 뒤 exit 0으로 실행돼야 통과한다.
 */
export interface ReviewInput { files: string[]; acceptance: string; authors: string[]; highRisk?: boolean; previousReviewId?: string; base?: string; inputs?: string[]; references?: string[]; probeResults?: ProbeResultInput[]; maker?: boolean; userRequest?: ReviewUserRequest; sessionRuns?: readonly SessionRun[]; checks?: string[]; supersedes?: { reviewId: string; reason: string }[] }
export interface FixSubmission { id: string; status: string; evidence: string }
export interface ReviewInput { verifyFixes?: boolean; resolutions?: FixSubmission[] }
/**
 * 2026-12-09: limits the author accepted (shown to reviewers, carried along the chain) and the one user-approved review after the cap.
 * capExtension.userQuote must occur verbatim in a user-authored message of this session (`userMessages`, times in ms) said after the cap.
 */
export interface ReviewInput { acceptedLimits?: string[]; capExtension?: { reason: string; userQuote: string; userQuoteAt?: string }; userMessages?: readonly { text: string; at: number }[] }

export interface ReviewUserRequest { messages: readonly string[] }

/** 세션 branch의 bash·eval 실행 한 건(명령, 종료 코드, 출력, 시작 시각 ms). */
/** dirs: 하네스가 bash 실행을 시작할 때 잡은 실제 디렉터리(시작 cwd와 cd·-C 대상, commandDirs). 없으면 실행 위치를 모르는 것이다. */
export interface SessionRun {
  tool: "bash" | "eval"; command: string; exitCode?: number; isError: boolean; output: string;
  startedAt?: number; endedAt?: number; cancelled?: boolean; dirs?: string[]; checkouts?: RunCheckouts;
  /** Files and inputs at the start of an automatic check. Timestamps alone cannot detect same-tick edits. */
  checkBinding?: string;
}
/** 실행 디렉터리 하나의 HEAD와 추적 파일 변경 여부. */
export interface RunCheckout { head: string; clean: boolean }
/**
 * 전체 sha를 적은 bash 실행이 시작할 때와 끝날 때 잡은 실행 디렉터리별 체크아웃 상태. 기준 실행 증명은 이 기록만 쓴다.
 * 검토할 때 다시 보면 실행 뒤에 옮긴 worktree를 실행 당시 상태로 믿게 된다(2026-12-04 R1-OAI-2).
 */
export interface RunCheckouts { start: Record<string, RunCheckout>; end?: Record<string, RunCheckout> }
/** 명령에 적힌 전체 커밋 sha(40 또는 64 hex). 이런 명령에만 체크아웃 상태를 기록한다. */
export const FULL_SHA = /(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])/;
/** 디렉터리마다 git 두 번(HEAD, 추적 파일 변경). Git 저장소가 아닌 디렉터리는 빠진다. */
export function recordCheckouts(git: string, dirs: readonly string[]): Record<string, RunCheckout> {
  const checkouts: Record<string, RunCheckout> = {};
  for (const dir of dirs) {
    const head = Bun.spawnSync([git, "-C", dir, "rev-parse", "--verify", "-q", "HEAD"], { stdout: "pipe", stderr: "ignore" });
    if (head.exitCode !== 0) continue;
    const status = Bun.spawnSync([git, "-C", dir, "status", "--porcelain", "--untracked-files=no"], { stdout: "pipe", stderr: "ignore" });
    checkouts[dir] = { head: head.stdout.toString().trim(), clean: status.exitCode === 0 && !status.stdout.toString().trim() };
  }
  return checkouts;
}

/** 이 자리의 먼저 묻는 엔진(agy)이 답하지 못해 기존 reviewer가 답한 호출의 표시. kind는 agy의 실패 종류, `invalid`(답이 검증되지 않음), `skipped`(시작하지 않음)다. */
export interface ReviewerFallback { model: string; kind: string; detail?: string }
export class ReviewerCallError extends Error {
  /** Set when the existing reviewer failed after the first engine had already handed the call over. */
  fallback?: ReviewerFallback;
  /** A partial response is kept as evidence, never treated as a usable review. */
  constructor(message: string, readonly model: string, readonly partial?: string, options?: ErrorOptions, readonly usage?: CrossReviewUsage, readonly effort?: Effort, readonly attemptId?: string) {
    super(message, options);
  }
}

export const realOf = (path: string): string | undefined => { try { return realpathSync(path); } catch { return undefined; } };
export const within = (top: string, dir: string): boolean => {
  const inside = relative(top, dir);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
};

export function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export const utf8 = (text: string) => Buffer.byteLength(text, "utf8");

/**
 * UTF-8 바이트 한도를 넘는 문자열은 앞뒤를 남기고 가운데를 자른다. 생략 표지까지 포함한 결과가 limit 바이트 안에 들어가며,
 * 앞·뒤 경계는 다바이트 문자를 쪼개지 않는 위치로 물린다.
 */
export function excerpt(text: string, limit: number): { text: string; bytes: number; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= limit) return { text, bytes: buffer.length, truncated: false };
  // 표지의 숫자 자리수는 실제 생략량(원문 길이 이하)보다 크지 않은 원문 길이 기준으로 어림해 예산에서 미리 뺀다.
  const marker = (omitted: number) => `\n[... ${omitted} bytes omitted ...]\n`;
  const half = Math.floor((limit - utf8(marker(buffer.length))) / 2);
  let end = half;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1; // 앞 조각이 문자 중간에서 끝나지 않게 한다.
  let start = buffer.length - half;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1; // 뒤 조각이 문자 중간에서 시작하지 않게 한다.
  return { text: `${buffer.subarray(0, end).toString("utf8")}${marker(start - end)}${buffer.subarray(start).toString("utf8")}`, bytes: buffer.length, truncated: true };
}

export const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;
export const NON_BLOCK = fsConstants.O_NONBLOCK ?? 0;
