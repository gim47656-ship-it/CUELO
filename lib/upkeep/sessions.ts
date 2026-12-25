/**
 * 보수 대시보드용 세션 기록 스캔. 최근 14일 안에 바뀐 세션 JSONL을 한 줄씩 읽어 최근 7일(index 0)과
 * 직전 7일(index 1) 두 묶음으로 센다. 라이브 서버의 요청 처리를 막지 않도록 약 8ms마다 이벤트 루프에
 * 양보한다. 읽은 값이 없으면 0이 아니라 호출자가 미측정으로 다룰 수 있게 원 건수를 그대로 넘긴다.
 */
import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { classifyToolError } from "../run-xray";
import { ToolObserver, type ToolObservations } from "./tool-observations";
import { childObserver, makerCounts, type MakerObservations } from "./maker-observations";
import { toolNonSuccess } from "../tool-outcome";
import { maskSecrets as sharedMaskSecrets } from "../session-recall";
import { CACHE_TTL_LONG_MS, CACHE_TTL_SHORT_MS, isComplaint, RECENT_WINDOW_MS, REWRITE_MIN_WRITE, REWRITE_READ_SHARE, SLOW_GAP_MS } from "./criteria";
import { DREAMING_WINDOW_MS, DreamingCollector, hasCredentialContext, type DreamingEvidence } from "./dreaming";
import { buildModelErrors, collectModelErrorCounts, modelErrorFrom, utcDay, type AssistantDays, type ModelErrorExport } from "./model-errors";
import { collectPrefixBreaks, type PrefixBreakExport } from "./prefix-breaks";
import { emptySkillWindow, skillNamesFromPath, type SkillSessionUsage, type SkillWindowUsage } from "./skill-usage";
import type { UpkeepEvidence } from "./types";
import { openSessionIndex, sessionIndexPath } from "../session-index";
import { getAgentDir, getSessionsDir } from "@oh-my-pi/pi-utils";
import { emptyFirstPass, emptyPlanHolds, FileSignals, isRealRequest, type FirstPassCounts, type PlanHoldCounts } from "./review-signals";
import type { DeployCutover } from "./deploy";

const DAY_MS = 86_400_000;
const YIELD_EVERY_MS = 8;
const EVIDENCE_LIMIT = 10;
const TOP_SESSIONS = 5;
/** 실패 발췌(야간 묶음): 오류 묶음마다 최근 것 3개, 인자 요약 300자(값마다 80자), 오류 400자. */
const EXCERPTS_PER_SIGNATURE = 3;
const EXCERPT_ARGS = 300;
const EXCERPT_ARG_VALUE = 80;
const EXCERPT_ERROR = 400;
const NO_SKILLS: readonly string[] = [];

type Usage = {
  input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number; cacheWrite?: number }; credentialKind?: string;
  cttl?: { ephemeral1h?: number };
};
type ContentBlock = { type?: string; id?: string; name?: string; text?: string; arguments?: { command?: string; path?: string; [key: string]: unknown } };
type FinalizeDetails = { stage?: unknown; jobId?: unknown; ok?: unknown; commitSha?: unknown };
type FinalizeDelivery = { id?: unknown; jobId?: unknown; status?: unknown; toolResultDetails?: FinalizeDetails };

type Entry = {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp: string;
  customType?: string;
  blockDigest?: string;
  makerModel?: string;
  purpose?: string;
  provider?: string;
  content?: unknown;
  usage?: Usage;
  data?: { ids?: unknown[]; dense?: number; gate?: number };
  details?: { jobs?: FinalizeDelivery[] };
  cwd?: string;
  message?: {
    role?: string;
    attribution?: string;
    timestamp?: number;
    content?: unknown;
    stopReason?: string;
    usage?: Usage;
    model?: string;
    provider?: string;
    toolCallId?: string;
    credentialId?: unknown;
    toolName?: string;
    isError?: boolean;
    details?: FinalizeDetails & { toolCommands?: unknown; exitCode?: number; jobs?: FinalizeDelivery[] };
    /** 색인이 성공한 read 결과에만 싣는 저장 JSON 값의 UTF-8 바이트 수와 지문(본문 대신) */
    contentBytes?: number;
    contentHash?: string;
    /** 색인이 모든 도구 결과에 싣는 본문 글자 수 */
    contentChars?: number;
  };
};

/**
 * 목적·모델 하나의 사용량 합계. 비용·캐시 필드가 빠진 기록이 있었는지도 기억한다. `subscription`은 OAuth(구독)과 Hive 사용분,
 * `unknownAuth`는 인증 종류가 기록되지 않아 구독인지 모르는 Anthropic 사용분 금액이다. `providers`는 합친 제공자들이다.
 */
export type UsageTotal = {
  /** 캐시에서 읽은 입력 토큰. `input`(캐시 읽기·쓰기 포함)과 함께 적중률을 낸다. */
  read?: number;
  cost: number; input: number; write: number; calls: number; subscription: number; unknownAuth: number;
  missingCost: boolean; missingCache: boolean; providers: string[];
};

/** 본 요청 캐시를 다시 쓴 원인. `first`(세션 첫 요청)는 피할 수 없어 판정에서 뺀다. */
export const REWRITE_CAUSES = ["first", "compaction", "prompt", "model", "credential", "expired", "prefix"] as const;
export type RewriteCause = (typeof REWRITE_CAUSES)[number];
export const REWRITE_CAUSE_LABELS: Record<RewriteCause, string> = {
  first: "세션 첫 요청", compaction: "압축 직후", prompt: "시스템 프롬프트 바뀜", model: "모델 바뀜", credential: "계정 바뀜",
  expired: "캐시 만료", prefix: "앞부분 바뀜",
};

/** git_finalize가 기억 export에 실패했을 때 결과에 쓰는 문구(커밋은 진행된다). */
const EXPORT_FAILURE = "기억 export 실패";

/**
 * 청구분에서 빼는 provider. 로그인 계정으로만 쓰고 토큰당 청구가 없는 provider와, 사용자가 청구분에서 빼기로 한 provider다.
 * 다른 provider는 기록의 `credentialKind`와 아래 isSubscription의 검색 예외로 가린다.
 * `aistudio`는 Google 계정 로그인 상태로 AI Studio Playground를 부르는 로컬 AIStudio2API 중계기(`UPSTREAM_CHANNELS=playground`)라
 * Google API 키 청구가 생기지 않는다(2026-11-12 확인, doc/history/2026/11/12-upkeep-draft-billing).
 * `hive`는 2026-12-06 사용자 결정(「hive분은 빼는게맞을듯한데」)으로 뺀다(doc/history/2026/12/06-upkeep-hive-billing).
 */
const SUBSCRIPTION_PROVIDERS: Record<string, true> = { "openai-codex": true, "google-antigravity": true, aistudio: true, hive: true };

/** 한 응답이 부른 도구들의 결과를 더한 글자 수가 이 값 이상이면 큰 묶음으로 센다. */
export const LARGE_OUTPUT_CHARS = 20_000;
export type ModelLoad = { requests: number; compactions: number; results: number; chars: number; batches: number; largeBatches: number };

/** 한 기간(7일)의 집계. */
export type WindowCounts = {
  turns: number;
  calls: number;
  errors: number;
  rejects: number;
  compactions: number;
  /** 토큰이 기록된 모델 응답 수(Maker 자식 세션 포함, 토큰 없이 오류로 끝난 응답 제외). 압축 행의 분모다. */
  requests: number;
  nudges: number;
  recalls: number;
  emptyRecalls: number;
  gated: number;
  nearGate: number;
  recallCalls: number;
  exportFailures: number;
  /** Completed git_finalize results are the opportunities for memory export. */
  finalizeResults: number;
  refused: number;
  scriptError: number;
  complaints: number;
  cost: number;
  missingCost: boolean;
  /** credentialKind가 `api-key`로 기록된 호출(실제 청구) */
  apiKeyCalls: number;
  apiKeyCost: number;
  /** 본 요청(보조 호출 제외)의 캐시 쓰기 비용 전체와, 그중 다시 쓰기로 본 요청의 원인별 건수·비용 */
  cacheWriteCost: number;
  /** 피할 수 있었던 다시 쓰기(세션 첫 요청 제외) 중 캐시 쓰기 비용(`usage.cost.cacheWrite`)이 기록되지 않은 것이 있었는지 */
  missingRewriteCost: boolean;
  rewrites: Record<RewriteCause, { count: number; cost: number }>;
  /** 위 다시 쓰기 중 배포 교체 구간을 사이에 둔 프롬프트·앞부분 바뀜(배포가 프로필을 바꿔 생긴 것). 주간 예산에서 뺀다(2026-11-17 사용자 결정). */
  deployRewrites: { count: number; cost: number };
  gaps: number[];
  purposes: Record<string, UsageTotal>;
  models: Record<string, UsageTotal>;
  errorsBySignature: Record<string, number>;
  /** 토큰 사용량: 사람 세션 본 요청(`main`), 하위 세션 응답(`child`), 보조 호출(`aux`, model_usage). 세 묶음은 겹치지 않는다. */
  tokens: Record<TokenScope, TokenTally>;
  /** 경과 시간이 기록된 git_finalize·git_integrate 실행(진행 중인 것은 없다) */
  finalizeRuns: FinalizeRun[];
  /** 완료 시간(ms)을 잰 사용자 요청: 실제 요청(`isRealRequest`, 자동 입력 제외)마다 요청부터 다음 실제 요청 전 마지막 어시스턴트 기록까지. 응답이 없는 요청은 뺀다. */
  requestMs: number[];
  /** Terra 1차 검토 호출과 발주 계획 보류의 Simplify 반영(세션 파일을 호출 순서대로 본 추정치) */
  firstPass: FirstPassCounts;
  planHolds: PlanHoldCounts;
  /** 모델별 요청·압축·도구 출력량. 참고 표에만 쓴다. */
  load?: Record<string, ModelLoad>;
  /** Anthropic 제공자 본 요청 수와, 세션 첫 요청을 뺀 캐시 다시 쓰기 건수·금액. 다른 제공자는 캐시 쓰기 비용이 없어 섞으면 값이 묽어진다. */
  anthropic?: { calls: number; rewrites: number; rewriteCost: number };
};

export type TokenScope = "main" | "child" | "aux";
/** `missing`: 네 토큰 필드 중 하나라도 빠진 응답이 있었는지. 빠진 필드는 0으로 더하지 않고 이 표시로 미측정을 알린다. */
export type TokenTally = { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number; missing: boolean };
/**
 * 게시 실행 하나. `source`는 백그라운드 작업 결과(`job`, 작업이 잰 durationMs)인지 동기 도구 결과(`call`, 호출부터 결과까지)인지다.
 * `outcome`: ok 성공, blocked 게시 검사(finalize-checks)에서 막힘, 그 밖의 실패·취소는 작업 상태 그대로(failed, cancelled …).
 * `group`은 같은 조건끼리만 견주는 묶음 이름(도구, 로컬/원격, 검사 목록)이다.
 */
export type FinalizeRun = { at: number; ms: number; tool: string; outcome: string; group: string; source: "job" | "call"; sessionId?: string; sessionPath?: string };

/** 세션 하나의 비용 합계. `firstAt`·`lastAt`은 그 키로 처음·마지막 사용한 시각(ms)이라, 고침 표시와 견주어 고치기 전 사용이 들었는지 안다. */
export type SessionCost = { sessionId: string; sessionPath: string; cost: number; firstAt?: number; lastAt?: number };

/** 부모 세션에 도착한 Maker 결과(`async-result` 알림, `wait`·`hub` 회수). 원장에 남지 않는 `partial`을 여기서 읽는다. */
export type MakerResult = { sessionId: string; name: string; timestamp: string; durationSec: number | null; partial: boolean; /** 부모가 턴 종료를 지시한 뒤 낸 partial(조기 종료가 아니다) */ directed?: boolean };

/** 지금 멈추라는 명령형 문장만 지시로 센다: 문장 첫머리의 「End your turn」, 한국어 「턴을 종료해/끝내」 꼴. 그 문장에 물음표가 있으면 질문이라 지시가 아니다. 애매하면 지시가 아니다(조기 종료로 센다). */
const END_TURN_DIRECTIVE = /(?:^\s*|[.;!?]\s*)(?:(?:please|now|ok(?:ay)?)[,.]?\s+)*(?:end your turn(?=\s*(?:$|[.;:!,—-])|\s(?:now|and|so|then)\b)|(?:지금\s*)?턴을?\s*(?:종료\s*(?:해|하세요|하십시오|하라)|끝\s*내(?:라|세요|줘|주세요)?)(?:줘|주세요)?(?![가-힣]|\s*\?))(?![^.;!]*\?)/i;

export type ScanResult = {
  windows: [WindowCounts, WindowCounts];
  /** Same event stream, last 48h; optional for older report fixtures. */
  recent?: WindowCounts;
  scannedFiles: number;
  warnings: string[];
  /** 최근 7일 지표 id별 근거 사례(최대 10개) */
  evidence: Record<string, UpkeepEvidence[]>;
  /** 최근 7일 비용 상위 세션: 전체(`total`), 목적별(`purpose:<p>`), 모델별(`model:<모델 id>`), API 키 청구(`api-key`) */
  topSessions: Record<string, SessionCost[]>;
  /** 14일 안에 도착한 Maker 결과 */
  makerResults: MakerResult[];
  /** 고침 표시 시각(ms)별 최근 7일 집계: 표시 전(`before`)과 표시 이후(`after`, 표시 시각 포함) */
  splits: Map<number, SplitCounts>;
  /** 넘겨받은 기간(`[from, to)`)마다 14일 안 사건을 센 집계. 순서는 넘긴 기간과 같다(기준선 비교가 쓴다). */
  ranges: WindowCounts[];
  /** 세션 헤더 cwd별 마지막 기록 시각(ms, 14일 안). worktree가 아직 쓰이는지 본다. */
  cwdActivity: Record<string, number>;
  /** 스킬별 두 기간 사용과, 최근 7일 스킬을 연 세션(연 뒤 오류 많은 순 10개) */
  skills: { windows: [Record<string, SkillWindowUsage>, Record<string, SkillWindowUsage>]; sessions: Record<string, SkillSessionUsage[]> };
  /** 14일 안 오류 묶음(`도구: 키`)별 최근 발췌 최대 3개 */
  failureExcerpts: Record<string, FailureExcerpt[]>;
  /** 최근 7일 모델에 들어간 주입 메시지와 read 결과의 크기, 그중 같은 세션에서 되풀이된 몫(야간 묶음) */
  contextLoad: ContextLoad;
  advisoryWakes?: AdvisoryWakes;
  /** 14일 안에 실패 뒤 같은 턴에서 같은 도구가 성공한 기록 */
  recoveries: Recovery[];
  toolObservations?: ToolObservations;
  makerObservations?: MakerObservations;
  /** Included only for the PC export. */
  dreaming?: DreamingEvidence;
  /** PC export only: per-day assistant replies and Codex model errors over 14 days (model-errors.ts). */
  modelErrors?: ModelErrorExport;
  /** PC export only: per-day Anthropic prompt-prefix breaks and translation-caused ones over 14 days (prefix-breaks.ts). */
  prefixBreaks?: PrefixBreakExport;
  /** 배포 교체 시각을 읽은 업데이트 로그의 시작(`from`, 없으면 null)과 그 로그가 최근 7일 시작을 덮는지. 보고서가 채운다. */
  deployLogs?: { from: number | null; coversRecent: boolean };
};

/** 도구 실패 하나의 발췌. 모두 비밀을 가리고 자른 값이다. `recovery`는 같은 턴에서 같은 도구가 다음으로 성공한 호출의 인자 요약이다. */
export interface FailureExcerpt {
  args: string;
  error: string;
  recovery: string | null;
}

/**
 * 건수와 크기, 그중 같은 세션에서 직전 압축 뒤 똑같은 내용이 이미 모델에 들어간 반복 몫. 크기 단위는 주입 메시지가 글자(UTF-16),
 * read 결과가 저장된 JSON 값의 UTF-8 바이트다.
 */
export type ContextLoadRow = { count: number; size: number; repeats: number; repeatSize: number };

/**
 * 컨텍스트 낭비 후보 집계(비식별 건수와 크기만). `injected`는 `custom_message` 종류별과 도구 결과 뒤 안내(`developer` 메시지,
 * 종류는 {@link developerInjections})를 합친 것이고, `reads`는 성공한 read 결과다.
 * read 반복은 같은 세션, 같은 `path` 인자(선택자 포함)에서 직전 압축 뒤 바이트까지 같은 결과를 다시 받은 것이다.
 */
export type ContextLoad = { injected: Record<string, ContextLoadRow>; reads: ContextLoadRow; consecutiveReads: number };

/**
 * 도구 결과 뒤 안내(`additionalContext`)는 출처 표시 없이 `developer` 메시지 하나로 이어 붙어 저장된다. 이어진 빈 줄(LF, CRLF,
 * 공백만 있는 줄 포함)을 한 구분으로 보고 나눈 덩어리의 첫 줄 `[이름] ` 머리로 종류를 가르며, 머리가 없거나 앞과 같은 덩어리는
 * 원래 구분 글자 그대로 앞 덩어리에 붙인다. 첫 덩어리부터 머리가 없으면 `developer`로 센다. 크기는 원문 글자 수이고 종류가
 * 바뀌는 자리의 구분과 메시지 앞뒤 끝의 빈 줄만 빠진다.
 */
export function developerInjections(text: string): { kind: string; text: string }[] {
  const out: { kind: string; text: string }[] = [];
  // 캡처 그룹으로 나눠 짝수 칸은 덩어리, 홀수 칸은 그 앞 구분이다. 구분이 빈 줄 전부를 먹으므로 빈 덩어리는 앞뒤 끝에만 생긴다.
  const parts = text.split(/(\r?\n(?:[ \t]*\r?\n)+)/);
  for (let i = 0; i < parts.length; i += 2) {
    const block = parts[i]!;
    if (block === "") continue;
    const last = out.at(-1);
    const tag = /^\[([a-z][a-z0-9-]{0,47})\] /.exec(block)?.[1];
    if (last && (tag === undefined || tag === last.kind)) last.text += parts[i - 1]! + block;
    else out.push({ kind: tag ?? "developer", text: block });
  }
  return out;
}

function emptyLoadRow(): ContextLoadRow {
  return { count: 0, size: 0, repeats: 0, repeatSize: 0 };
}

function addLoad(row: ContextLoadRow, size: number, repeat: boolean): void {
  row.count++;
  row.size += size;
  if (repeat) {
    row.repeats++;
    row.repeatSize += size;
  }
}

/** 주입 종류 이름은 하네스 식별자 모양만 그대로 싣고, 그 밖의 이름은 `other`로 묶는다. */
export function injectionKind(customType: unknown): string {
  return typeof customType === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,47}$/.test(customType) ? customType : "other";
}

export type RecallExposure = "request" | "earlier" | null;

type SkillTurn = { index: 0 | 1; complained: boolean };

/**
 * 대화 나무의 기록 하나. 되감기나 갈래 이동 뒤의 기록은 파일에서 바로 앞줄이 아니라 `parent`를 잇는다.
 * `user`는 이 갈래에서 가장 가까운 사용자 요청이고, `recallPending`은 다음 요청에 붙을 주입이 남았는지다(코어는 주입 기록을 사용자
 * 메시지보다 먼저 쓴다).
 */
type BranchNode = {
  order: number; parent?: BranchNode; user?: BranchNode; recall: RecallExposure; recallPending: boolean;
  skills?: ReadonlyMap<string, SkillTurn>;
};

function branchNode(entry: Entry, order: number, parent: BranchNode | undefined): BranchNode {
  const node: BranchNode = { order, parent, user: parent?.user, recall: parent?.recall ?? null, recallPending: parent?.recallPending ?? false };
  const role = entry.type === "message" ? entry.message?.role : undefined;
  if (role !== "user") node.skills = parent?.skills;
  if (role === "user") {
    node.user = node;
    node.recall = node.recallPending ? "request" : node.recall && "earlier";
    node.recallPending = false;
  } else if (role === "assistant") node.recallPending = false;
  else if (entry.type === "custom" && entry.customType === "mnemopi-recall" && Array.isArray(entry.data?.ids)
    && entry.data.ids.some((id) => typeof id === "string" && id.trim())) {
    node.recall = "request";
    node.recallPending = true;
  }
  return node;
}

/** `later`가 `first`와 같은 사용자 요청 안에서 `first`를 이어받은 기록인지. 다른 갈래의 기록은 이어받지 않는다. */
function followsInRequest(first: BranchNode, later: BranchNode): boolean {
  if (first.user !== later.user) return false;
  let at: BranchNode | undefined = later;
  while (at && at.order > first.order) at = at.parent;
  return at === first;
}

/** 실패 뒤 같은 턴에서 같은 도구가 성공한 기록. `shape`는 성공한 호출의 인자 모양(키 이름·명령 첫 단어·경로 종류)이다. */
export interface Recovery {
  /**
   * 실패한 호출보다 앞서 같은 갈래에 자동으로 주입된 기억. `request`는 그 요청에, `earlier`는 앞선 요청에 주입된 것이고 없으면 null이다.
   * 기록에는 기억 id만 있어 그 기억이 이 실패에 관한 것인지는 알 수 없다.
   */
  recall: RecallExposure;
  skillOpened: boolean;
  repeated: boolean;
  signature: string;
  shape: string;
  sessionId: string;
  sessionPath: string;
  at: number;
}

export type SplitCounts = { before: WindowCounts; after: WindowCounts };

function emptyWindow(): WindowCounts {
  return {
    turns: 0, calls: 0, errors: 0, rejects: 0, compactions: 0, requests: 0, nudges: 0, recalls: 0, emptyRecalls: 0,
    gated: 0, nearGate: 0, recallCalls: 0, exportFailures: 0, complaints: 0, cost: 0, missingCost: false,
    finalizeResults: 0, refused: 0, scriptError: 0,
    apiKeyCalls: 0, apiKeyCost: 0, cacheWriteCost: 0, missingRewriteCost: false,
    rewrites: Object.fromEntries(REWRITE_CAUSES.map((cause) => [cause, { count: 0, cost: 0 }])) as WindowCounts["rewrites"],
    deployRewrites: { count: 0, cost: 0 },
    gaps: [], purposes: {}, models: {}, errorsBySignature: {},
    tokens: { main: emptyTally(), child: emptyTally(), aux: emptyTally() },
    finalizeRuns: [], requestMs: [], firstPass: emptyFirstPass(), planHolds: emptyPlanHolds(),
  };
}

function emptyTally(): TokenTally {
  return { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: false };
}

function addTokens(tally: TokenTally, usage: Usage) {
  tally.requests++;
  const fields = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  if (fields.some((value) => typeof value !== "number" || !Number.isFinite(value))) tally.missing = true;
  tally.input += Number(usage.input) || 0;
  tally.output += Number(usage.output) || 0;
  tally.cacheRead += Number(usage.cacheRead) || 0;
  tally.cacheWrite += Number(usage.cacheWrite) || 0;
}

type FinalizeJob = { jobId?: unknown; status?: unknown; label?: unknown; durationMs?: unknown; toolResultDetails?: { ok?: unknown; stage?: unknown; finalizeChecks?: { checks?: unknown } } };

/** 검사 목록을 알 수 없는 게시 실행의 묶음 꼬리표. 이 묶음은 로컬·원격과 검사 목록을 모르니 경과 시간 비교에 쓰지 않는다. */
export const FINALIZE_UNKNOWN_CHECKS = "검사 기록 없음";

/** 게시 묶음 이름: 도구, 원격 검사 여부, 검사 이름 목록(재사용한 검사는 `~` 표시). 검사 기록이 없으면 그렇다고 적는다. */
export function finalizeGroup(tool: string, checks: unknown): string {
  const rows = Array.isArray(checks) ? checks.filter((c): c is { name: string; reused?: unknown; remote?: unknown } => typeof c?.name === "string") : [];
  if (!rows.length) return `${tool} · ${FINALIZE_UNKNOWN_CHECKS}`;
  const remote = rows.some((c) => c.remote !== undefined && c.remote !== null && c.remote !== false);
  return `${tool} · ${remote ? "원격" : "로컬"} · ${rows.map((c) => `${c.reused === true ? "~" : ""}${c.name}`).sort().join("+")}`;
}

/** 백그라운드로 끝난 git_finalize·git_integrate 작업. 작업 이름표가 그 도구로 시작하고 경과 시간이 있어야 센다. */
export function finalizeJobRun(job: FinalizeJob, at: number): FinalizeRun | null {
  const tool = typeof job.label === "string" ? /^(git_finalize|git_integrate)\b/.exec(job.label)?.[1] : undefined;
  const ms = job.durationMs;
  if (!tool || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || typeof job.status !== "string") return null;
  const details = job.toolResultDetails;
  const outcome = job.status !== "completed" ? job.status
    : details?.ok === true ? "ok"
    : details?.ok === false && details.stage === "finalize-checks" ? "blocked"
    : "failed";
  return { at, ms, tool, outcome, group: finalizeGroup(tool, details?.finalizeChecks?.checks), source: "job" };
}

/**
 * 공용 비밀값 가리기에 이름 붙은 대입(`SECRET_KEY=…`, `x-api-key: …`, `auth_token: Bearer …`)을 더한다.
 * 이름은 남기고 값만 가린다. 따옴표로 감싼 값은 공백이 있어도 통째로 가린다.
 */
export function maskSecrets(text: string): string {
  text = text.replace(/ibssh_[A-Za-z0-9_-]+/gi, "[가림]");
  if (hasCredentialContext(text)) return "[가림]";
  return sharedMaskSecrets(text).text.replace(
    /\b([\w-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API[-_]?KEY|PRIVATE[-_]?KEY|ACCESS[-_]?KEY)[\w-]*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|["'][^\n]*|(?:Bearer\s+)?[^\s"',;]+)/gi,
    "$1[가림]",
  );
}

/** `11m6s`·`2m19s`·`45s`·`1h2m` 꼴 경과 시간을 초로 바꾼다. */
function durationSeconds(text: string): number | null {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text);
  if (!match || !text) return null;
  return (+(match[1] ?? 0)) * 3600 + (+(match[2] ?? 0)) * 60 + (+(match[3] ?? 0));
}

/**
 * 알림이나 회수 스냅샷 하나에 든 Maker 결과 전부. 한 알림에 여러 결과가 묶이고(`── Job … ──`), 긴 결과는
 * `<output>` 대신 `<meta/>` 뒤 `<preview>`로 온다. partial은 각 결과 본문의 첫 JSON `status`로 판정한다.
 */
function taskResults(text: string): Omit<MakerResult, "sessionId" | "timestamp">[] {
  const heads = [...text.matchAll(/<task-result id="([^"]+)"[^>]*>/g)];
  return heads.map((head, i) => {
    const start = (head.index ?? 0) + head[0].length;
    const body = text.slice(start, heads[i + 1]?.index ?? text.length);
    const duration = /duration="([^"]+)"/.exec(head[0]);
    return {
      name: head[1],
      durationSec: duration ? durationSeconds(duration[1]) : null,
      partial: /^\s*(?:<meta[^>]*\/>\s*)?<(?:output|preview)\b[^>]*>\s*\{\s*"status":\s*"partial"/.test(body),
    };
  });
}

/**
 * wait·hub 스냅샷의 작업 블록. OMP(`async/job-control.ts`)는 완료 작업마다 `### <id> [<type>] — <status>`와
 * `Label:` 줄을 쓰고, 그 아래 `Delivery:` 줄과 결과 본문을 붙인다. 결과 본문 안의 마크다운 제목은 `Label:`이
 * 뒤따르지 않으므로 블록 경계가 아니다.
 */
const SNAPSHOT_JOB = /^### \S+ \[[^\]\n]+\] — [^\n]*\nLabel: /gm;

/**
 * wait·hub가 이 스냅샷에서 새로 넘긴 결과만 고른다. 작업 블록마다 자기 `Delivery:` 줄로 판정하며, 자동 알림 등으로
 * 이미 받은 결과를 다시 보여 주는 `already delivered or recovered`는 새 도착이 아니다(공개 이슈 #59).
 * `Delivery:` 줄이 없는 블록(취소된 작업)도 세지 않는다.
 */
function snapshotDeliveries(text: string): Omit<MakerResult, "sessionId" | "timestamp">[] {
  const starts = [...text.matchAll(SNAPSHOT_JOB)].map((match) => match.index ?? 0);
  return starts.flatMap((start, i) => {
    const block = text.slice(start, starts[i + 1] ?? text.length);
    const delivery = /^Delivery: (.*)$/m.exec(block)?.[1];
    return delivery && !delivery.startsWith("already delivered") ? taskResults(block) : [];
  });
}

const TRACEBACK_HEAD = /^Traceback \(most recent call last\):$/;
const TRACEBACK_FRAME = /^\s+File "[^"]*", line \d+/;
/**
 * 예외 줄. 첫 칸에서 시작하고 마지막 마디가 대문자로 시작하는 CamelCase 이름이며(파이썬 클래스 관례: `ValueError`,
 * `urllib.error.URLError`) 소문자를 하나 이상 품고, 그 뒤는 `: 메시지`이거나 줄 끝이다. pydantic 검증 오류의 필드
 * 이름(`name`)과 예외 뒤에 찍힌 로그 줄(`INFO: Shutting down`처럼 전부 대문자인 표지)은 여기에 걸리지 않는다.
 */
const EXCEPTION_LINE = /^(?:[A-Za-z_]\w*\.)*(?=[\w]*[a-z])[A-Z]\w*(?::(?:\s.*)?)?$/;
/**
 * pydantic 검증 오류의 머리 줄(`…ValidationError: 2 validation errors for Payload`). 이 줄 뒤에는 검증에 실패한 필드
 * 이름이 한 줄씩 콜론 없이 찍히는데, 필드 별칭이 `Name`·`DisplayName`처럼 대문자로 시작하면 `EXCEPTION_LINE`에 걸려 실제
 * 예외를 밀어낸다(공개 이슈 #77). 그래서 이 머리 뒤에 오는 콜론 없는 후보는 예외가 아니라 필드 이름으로 본다.
 */
const PYDANTIC_ERROR = /^(?:[A-Za-z_]\w*\.)*ValidationError: \d+ validation errors? for .+$/;
/**
 * 파이썬이 연결된 예외 사이에 찍는 구분 줄. 이 줄 뒤의 예외는 새 Traceback 머리 없이 올 수 있으므로(앞 예외를 `cause`로
 * 두고 `traceback.print_exception`으로 찍은 경우) 여기서도 pydantic 표시를 지워야 마지막 실제 예외를 잃지 않는다.
 */
const CHAIN_SEPARATOR = /^(?:The above exception was the direct cause of the following exception|During handling of the above exception, another exception occurred):$/;
const NO_OUTPUT_LINE = /^\(no output\)$/;
const RUN_NOISE = /^(?:Wall time: [\d.]+ seconds|Command exited with code \d+)$/;
const EXIT_ONLY_LINE = /^Command exited with code (\d+)$/;
/** bash 실패에서 원인을 말하는 줄의 표지. 배너(`bun test v1.1.0`)나 통과 집계 줄보다 먼저 본다. */
const BASH_ERROR_MARK = /\b(?:error|errors|failed|failure|fatal|not found|no such|denied|cannot|can't|unable|Traceback|Exception)\b|오류|실패|없습니다|없다|차단/i;

/** Only export fixed labels, never reviewer text or identifiers from the JSON envelope. */
function reviewRetryKey(text: string): string | undefined {
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    // Plain refusals and partial output still use the ordinary error-line rules.
    return undefined;
  }
  if (result?.action !== "RETRY" || !Array.isArray(result.reviewers)) return undefined;
  const causes = new Set<string>();
  for (const reviewer of result.reviewers) {
    if (reviewer?.status === "unparsable") causes.add("응답 해석 실패");
    else if (reviewer?.status === "error") {
      switch (reviewer.error) {
        case "Previous OMP process exited before completing the turn.": causes.add("이전 프로세스 종료"); break;
        case "The operation was aborted.": causes.add("요청 중단"); break;
        default: causes.add("기타 오류");
      }
    }
  }
  return causes.size ? `재시도: ${[...causes].sort().join(", ")}` : undefined;
}

/**
 * 실패를 대표하는 줄. Traceback 머리·프레임, 「(no output)」, 빈 줄, 실행 꼬리는 원인을 말하지 않으므로 건너뛴다.
 * Traceback이 있으면 마지막 예외 줄(terminal exception)을, bash면 오류 표지가 있는 첫 줄을, 그 밖에는 첫 뜻 있는
 * 줄을 쓴다. 뜻 있는 줄이 없으면 종료 코드 줄을 그대로 남겨 exit만 있는 실패도 근거를 잃지 않게 한다(2026-11-08:
 * 14일 111건 (no output)과 Traceback 머리가 각각 한 묶음으로 뭉쳤다).
 */
function errorLine(tool: string, lines: string[]): string {
  /** Traceback 머리로 새 예외 묶음이 시작되는 자리를 표시한다(연결 traceback에서 pydantic 표시를 지우는 경계). */
  const usable: { text: string; startsTraceback: boolean }[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (TRACEBACK_HEAD.test(t)) {
      usable.push({ text: "", startsTraceback: true });
      continue;
    }
    if (!t || TRACEBACK_FRAME.test(line) || NO_OUTPUT_LINE.test(t) || RUN_NOISE.test(t)) continue;
    usable.push({ text: t, startsTraceback: false });
  }
  const words = usable.filter((entry) => entry.text);
  if (lines.some((x) => TRACEBACK_HEAD.test(x.trim()))) {
    // pydantic 머리 뒤에 콜론 없이 찍힌 후보는 예외가 아니라 검증에 실패한 필드 이름(별칭)이다. 메시지 없는 예외는
    // 콜론 없이 찍히므로 이 자리에서만 빼고, 그 밖의 사용자 정의 예외는 그대로 예외로 남긴다. 다음 Traceback 머리에서
    // 표시를 지우므로 연결된(chain) traceback의 마지막 실제 예외는 그대로 잡힌다.
    const exceptions: string[] = [];
    let afterPydanticHeader = false;
    for (const entry of usable) {
      // 새 예외 묶음이 시작되는 자리: 다음 Traceback 머리와 파이썬의 연결 구분 줄.
      if (entry.startsTraceback || CHAIN_SEPARATOR.test(entry.text)) {
        afterPydanticHeader = false;
        continue;
      }
      if (!EXCEPTION_LINE.test(entry.text)) continue;
      if (afterPydanticHeader && !entry.text.includes(":")) continue;
      afterPydanticHeader = PYDANTIC_ERROR.test(entry.text);
      exceptions.push(entry.text);
    }
    const terminal = exceptions.at(-1) ?? words.at(-1)?.text;
    if (terminal) return terminal;
  }
  if (tool === "bash") {
    const marked = words.find((entry) => BASH_ERROR_MARK.test(entry.text));
    if (marked) return marked.text;
  }
  return (words[0]?.text ?? lines.find((x) => EXIT_ONLY_LINE.test(x.trim())) ?? lines[0] ?? "").trim();
}

/**
 * ego_browser 오류의 대표 줄. `[ego-browser:notice]` 업그레이드 안내는 "notice"가 `not`에 걸려 실제 오류 대신 키가
 * 됐다(사무실 11-20 묶음 21건). 안내 줄과 빈 줄은 앞 공백과 관계없이 후보에서 빼고, 안내뿐이면 첫 줄을 그대로 쓴다.
 */
function egoErrorLine(lines: readonly string[]): string {
  const body = lines.filter((x) => x.trim() && !x.trimStart().startsWith("[ego-browser:notice]"));
  return body.find((x) => /Error|timed|not|failed/i.test(x)) ?? body[0] ?? lines.find((x) => x.trim()) ?? "";
}

/** 오류 대표 줄을 묶음 키로 만든다(경로→<p>, 긴 16진수→<h>, 숫자→N). exit만 있는 실패는 종료 코드를 남긴다. */
export function normalizeError(tool: string, text: string): string {
  if (tool === "cross_review" && text.trimStart().startsWith("{")) {
    const key = reviewRetryKey(text);
    if (key) return hasCredentialContext(text) ? "[가림]" : key;
  }
  const lines = text.split(/\r?\n/);
  const line = tool === "ego_browser" ? egoErrorLine(lines)
    : tool === "skim" ? lines.at(-1) ?? lines[0] : errorLine(tool, lines);
  const exitOnly = EXIT_ONLY_LINE.exec(line.trim());
  if (exitOnly) return `Command exited with code ${exitOnly[1]}`;
  return maskSecrets(hasCredentialContext(text) ? "[가림]" : line)
    .replace(/(?:[A-Za-z]:)?\/(?:[^\s:]+\/)*[^\s:]*/g, "<p>")
    .replace(/\b(?:0x)?[a-f\d]{8,}\b/gi, "<h>")
    .replace(/\d+/g, "N")
    .slice(0, 180);
}

/** Apply masking before clipping. Withhold oversized tool text instead of masking a truncated prefix. */
export function clipMasked(text: string, limit: number): string {
  const masked = text.length > 64 * 1024 ? "[가림]" : maskSecrets(text).replace(/\s+/g, " ").trim();
  return masked.length > limit ? `${masked.slice(0, limit)}…` : masked;
}

/** 도구 인자 요약: `키=값`을 이어 붙이고 값마다 80자, 전체 300자로 자른다. */
export function summarizeArgs(args: unknown): string {
  if (typeof args === "string") return clipMasked(args, EXCERPT_ARGS);
  if (!args || typeof args !== "object") return "";
  const pairs = Object.entries(args).map(([key, value]) => {
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    return `${key}=${clipMasked(text, EXCERPT_ARG_VALUE)}`;
  });
  return clipMasked(pairs.join(" "), EXCERPT_ARGS);
}

/**
 * 성공한 호출의 인자 모양. 값은 버리고 키 이름(의도 `i` 제외), 명령의 첫 단어, 경로의 종류(`scheme://`·확장자)만 남겨
 * 세션이 달라도 같은 넘김 방법이면 같은 문자열이 되게 한다.
 */
export function argumentShape(tool: string, args: unknown): string {
  const record = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  const parts = [`${tool}(${Object.keys(record).filter((key) => key !== "i").sort().join(",")})`];
  if (typeof record.command === "string") parts.push(`command=${normalizeError(tool, record.command.trim().split(/\s+/)[0] ?? "")}`);
  if (typeof record.path === "string") {
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(record.path);
    const extension = /\.([A-Za-z0-9]{1,8})(?:[:?#][^/]*)?$/.exec(record.path);
    parts.push(`path=${scheme ? `${scheme[1]}://` : extension ? `*.${extension[1]}` : "<p>"}`);
  }
  return parts.join(" ");
}

/**
 * 사용자 중단·보조 건너뜀·취소처럼 의도된 비결함 오류. 대소문자 표기가 흔들려도 같은 뜻이므로 가리지 않는다.
 * 요청 중단 문구(`Operation aborted`, `Request was aborted`)는 종료 줄 `Command exited with code N`으로 끝나는 결과에서는
 * 받지 않는다. 끝까지 돈 명령이 출력한 문구일 뿐이기 때문이다.
 * 옛 bash 중단 표지 `Command aborted`는 하네스가 붙이는 자리(결과 전체이거나 출력 뒤 빈 줄 다음의 마지막 표지,
 * 뒤에 붙는 안내 한 줄까지)에서만 받는다. 명령 출력이 인용한 표지나 종료 줄이 뒤따르는 결과는 여기서 빼지 않는다.
 * 19.3.0의 `[aborted]`·`[cancelled]`는 두 사용처가 이어서 부르는 `classifyToolError`가 같은 위치 규칙으로 가른다.
 */
const INTENDED_ERROR = /^실행하지 않음: 이 호출이 실행되기 전에 사용자 메시지|^Skipped due to|^(?![\s\S]*\n\nCommand exited with code -?\d+\s*$)[\s\S]*?(?:Operation aborted|Request was aborted)|(?:^Command aborted|\n\n\[Command aborted\])(?:\n\n\[[^\n]*\])?\s*$/i;

/**
 * 하네스가 호출을 일부러 막거나 안내하고 돌려준 결과. 에이전트가 고쳐 다시 부르면 되는 정상 차단이라 도구 실패로 세지 않는다
 * (11-12 사용자 결정: 「빼자」). 사전 점검 조언, 이미지 직접 읽기 차단(image-question-router), draft 범위 차단(draft-coverage),
 * eval 안 게시 도구 차단(EvalGateGuard), 보지 않은 줄을 기준으로 한 edit 안내(코어 문구와 한국어 번역)를 다룬다.
 * 결과 첫 줄이 정확한 표지일 때만 제외한다. eval의 Python bridge는 같은 안내를 RuntimeError로 감싸므로, 그때는 traceback의
 * 마지막 예외를 확인한다. 대소문자가 다른 표지나 본문에서 안내를 인용한 실제 실패, 안내 뒤 이어진 다른 예외는 제외하지 않는다.
 */
const HARNESS_NOTICE = new RegExp([
  /^(?:Error: )?\[사전 점검\] 오류가 아니다\./,
  /^\[아르곤 사전 점검\] 오류가 아니다\./,
  /^image-question-router: 이미지는 먼저 vision 모델에게 묻는다\. 직접 읽기를 막았다\./,
  /^\[draft-coverage\] /,
  /^\[EvalGateGuard\] eval 안에서 /,
  /^\[검사 종료 코드\] [^\r\n]*(?:\r?\n)?$/,
  /^This edit anchors to lines /,
  /^이 edit는 .+?번 줄을 기준으로 했지만, /,
].map((r) => r.source).join("|"));

/**
 * 코어는 세션에서 접은 도구 결과를 자리표시로 바꾸고, 새 로그는 local/<id>.log에, 이전 로그는 <id>.shake.log에 남긴다.
 * 오류 결과의 분류와 원인 줄은 원문에서 구한다. 원문을 못 찾으면 자리표시 그대로 센다.
 * (11-13 사무실 점검: shake된 사전 점검 안내 4건이 발주 거절로 세어져 dispatch-rejects가 문제로 올라감).
 */
const SHAKEN_RESULT = /^\[shaken ~(\d+) tokens — recover: (?:artifact:\/\/(\d+)|local:\/\/(\d+)\.log) \(region (\d+)\)\]$/;

async function readShakeLog(file: string, root: string): Promise<string | null> {
  try {
    const expected = join(await realpath(root), relative(root, file));
    // Check the opened file itself, not a pathname that can change before the read.
    const handle = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || await realpath(`/proc/self/fd/${handle.fd}`) !== expected) return null;
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * shake 원문 파일에서 region 하나. core는 머리 `### region <n> (<도구>, ~<토큰> tok)`, 빈 줄, 원문, 빈 줄을 `\n`으로 이어 쓴다.
 * 시작 머리는 자리표시의 토큰 수까지 맞추고, 끝은 다음 번호의 같은 형식 머리와 그 뒤 빈 줄일 때만 인정해 원문 안의 비슷한 줄에서 자르지 않는다.
 */
function shakeRegionText(log: string, region: number, tokens: string): string | null {
  const head = new RegExp(`^### region ${region} \\([^\\n]*, ~${tokens} tok\\)\\n\\n`, "m").exec(log);
  if (!head) return null;
  const start = head.index + head[0].length;
  const next = new RegExp(`\\n\\n### region ${region + 1} \\([^\\n]*, ~\\d+ tok\\)\\n\\n`, "g");
  next.lastIndex = start;
  const end = next.exec(log)?.index;
  const body = end === undefined ? log.slice(start) : log.slice(start, end);
  return end === undefined && body.endsWith("\n") ? body.slice(0, -1) : body;
}

/**
 * 도구 결과 뒤 이것이 끼면 다음 요청은 도구 결과가 아니라 새 입력(사용자·다른 agent의 메시지, 백그라운드 결과)이나 세션 재개를
 * 기다린 것이라 느린 대기로 세지 않는다. 10-31 사무실 점검에서 20초 넘는 대기 222건 중 217건이 이런 대기였다(yield 뒤 재호출 130건 등).
 */
function isNewInput(entry: Entry): boolean {
  if (entry.type === "message") return entry.message?.role === "user";
  if (entry.type === "custom_message") return entry.customType === "irc:incoming" || entry.customType === "async-result";
  return entry.type === "custom" && entry.customType === "session_exit";
}

type AdvisoryWakes = { replies: number; cuts: number; wakes: number; chartGuard: number };
const quietKinds = new Set(["user-input-translation", "korean-reply-translation", "korean-reply-guard",
  "todo-nudge", "preflight-advice", "maker-runtime-advisory", "jev-runtime-advisory", "autolearn-saved"]);

// Match the quiet-delivery baseline: deduplicate copied replies and waits by timestamp,
// but replay the sequence within each file so a fork keeps its own predecessor.
function advisoryObserver() {
  const counts: AdvisoryWakes = { replies: 0, cuts: 0, wakes: 0, chartGuard: 0 };
  const replies = new Set<string>(), waits = new Set<string>();
  function session() {
    let stopped = false, interrupted = false;
    const between = new Set<string>();
    return (e: Entry) => {
      const m = e.type === "message" ? e.message : undefined;
      if (e.type === "custom_message") {
        const kind = e.customType ?? "";
        if (interrupted && quietKinds.has(kind)) counts.cuts++;
        interrupted = false;
        if (stopped) between.add(kind);
      } else if (m?.role === "toolResult" && m.toolName === "wait" && textOf(m.content).startsWith("Wait interrupted")) {
        interrupted = !waits.has(e.timestamp);
        waits.add(e.timestamp);
      } else if (m?.role === "assistant" || m?.role === "user") {
        if (m.role === "assistant" && !replies.has(e.timestamp)) {
          replies.add(e.timestamp);
          counts.replies++;
          for (const kind of between) {
            if (quietKinds.has(kind)) counts.wakes++;
            else if (kind === "report-chart-guard") counts.chartGuard++;
          }
        }
        stopped = m.role === "assistant" && !(Array.isArray(m.content) && m.content.some(b => b?.type === "toolCall"));
        interrupted = false;
        between.clear();
      }
    };
  }
  return { counts, session };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((x: ContentBlock | null) => x?.text ?? "").join("\n");
}

function dreamingText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: ContentBlock | null) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
}

// These prompts can quote already-uploaded session evidence. Do not export their turns again.
const GENERATED_UPKEEP = /^CUELO (?:야간 자율 개선 세션|클라우드 변경 보고 세션|보수 전체 점검|보수 점검:)/;
const DREAMING_CORRECTION = /^\s*(?:정정(?:[:：\s]|$)|correction[:\s]|I meant\b)|잘못 (?:됐|말|알)|라고 하지 않았|아니라고|\b(?:not what I asked|that(?:'s| is) (?:wrong|incorrect))\b/i;

// The metrics reader projects out stopReason and assistant text. Only export needs raw JSONL.
const DREAMING_FILE_LIMIT = 96;
const DREAMING_FILE_BYTES = 4 * 1024 * 1024;
const DREAMING_SCAN_MS = 12_000;

async function collectDreaming(files: readonly SessionFile[], now: number): Promise<DreamingEvidence | null> {
  const from = now - DREAMING_WINDOW_MS;
  // Reuse the inventory upkeep already needs. New content reads have their own limits.
  const recent = files.filter((file) => file.regular && !file.child && file.size > 0 && file.modified >= from)
    .sort((a, b) => b.modified - a.modified || a.created - b.created);
  const collector = new DreamingCollector(from, now, maskSecrets);
  const deadline = AbortSignal.timeout(DREAMING_SCAN_MS);
  const endAt = performance.now() + DREAMING_SCAN_MS;
  const seen = new Set<string>();
  let partial = recent.length > DREAMING_FILE_LIMIT;
  for (const file of recent.slice(0, DREAMING_FILE_LIMIT)) {
    if (deadline.aborted || performance.now() >= endAt) return collector.finish(true);
    let sessionId = "";
    const entries = new Map<string, Entry>();
    let leaf: string | null = null;
    let handle: FileHandle | undefined;
    try {
      handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const before = await handle.stat();
      if (!before.isFile() || before.size <= 0 || before.size > DREAMING_FILE_BYTES) {
        partial = true;
        continue;
      }
      const stream = handle.createReadStream({ end: before.size - 1, signal: deadline, autoClose: false });
      try {
        for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
          if (deadline.aborted || performance.now() >= endAt) return collector.finish(true);
          if (!line.trim()) continue;
          const entry = JSON.parse(line) as Entry | null;
          if (entry?.type === "title") continue;
          if (typeof entry?.type !== "string" || !entry.type || typeof entry.id !== "string" || !entry.id) throw new Error("missing session entry identity");
          if (entry.type === "session") {
            if (sessionId || leaf !== null) throw new Error("unexpected session header");
            sessionId = entry.id;
            continue;
          }
          if (entries.has(entry.id)) throw new Error("duplicate session entry");
          entries.set(entry.id, entry);
          leaf = entry.id;
        }
        const after = await lstat(file.path);
        if (!sessionId || !after.isFile() || after.dev !== before.dev || after.ino !== before.ino
          || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
          partial = true;
          continue;
        }
      } finally {
        stream.destroy();
      }
    } catch {
      // No reader error or raw text goes into the bundle.
      partial = true;
      continue;
    } finally {
      await handle?.close().catch(() => { partial = true; });
    }

    // An incomplete branch could promote abandoned text. Do not use that file.
    const branch: Entry[] = [];
    for (let id = leaf; id !== null;) {
      const entry = entries.get(id);
      if (!entry || branch.length >= entries.size || (entry.parentId !== null && typeof entry.parentId !== "string")) {
        partial = true;
        branch.length = 0;
        break;
      }
      branch.push(entry);
      id = entry.parentId;
    }
    let humanTurn = false;
    let evidenceTurn = false;
    const commands = new Map<string, string>();
    for (const entry of branch.reverse()) {
      if (deadline.aborted || performance.now() >= endAt) return collector.finish(true);
      if (isNewInput(entry)) {
        humanTurn = evidenceTurn = false;
        commands.clear();
      }
      if (entry.type !== "message" || !entry.message) continue;
      const m = entry.message;
      const time = Date.parse(entry.timestamp);
      let kind: "user" | "outcome" | "failed-command";
      let quote: string;
      let command: string | undefined;
      if (m.role === "user") {
        const human = m.attribution === undefined || m.attribution === "user";
        quote = human ? dreamingText(m.content) : "";
        humanTurn = !!quote.trim() && !GENERATED_UPKEEP.test(quote.trimStart());
        evidenceTurn = humanTurn && (isComplaint(quote) || DREAMING_CORRECTION.test(quote));
        if (!evidenceTurn) continue;
        kind = "user";
      } else if (humanTurn && m.role === "assistant") {
        if (Array.isArray(m.content)) for (const block of m.content as ContentBlock[]) {
          if (block?.type === "toolCall" && block.name === "bash" && typeof block.id === "string" && typeof block.arguments?.command === "string") {
            commands.set(block.id, block.arguments.command);
          }
        }
        if (!evidenceTurn || m.stopReason !== "stop") continue;
        kind = "outcome";
        quote = dreamingText(m.content);
      } else if (humanTurn && m.role === "toolResult" && m.toolName === "bash" && typeof m.toolCallId === "string") {
        command = commands.get(m.toolCallId);
        commands.delete(m.toolCallId);
        const exitCode = m.details?.exitCode;
        if (!command || (m.isError !== true && !(typeof exitCode === "number" && exitCode !== 0))) continue;
        quote = dreamingText(m.content);
        if (SHAKEN_RESULT.test(quote.trim()) || INTENDED_ERROR.test(quote) || HARNESS_NOTICE.test(quote)
          || classifyToolError("bash", command, quote) !== "failed") continue;
        evidenceTurn = true;
        kind = "failed-command";
      } else continue;
      if (!Number.isFinite(time) || time < from || time > now || typeof entry.id !== "string") continue;
      const key = `${entry.id}:${entry.timestamp}:${kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collector.add({ sessionId, entryId: entry.id, at: entry.timestamp, kind, quote, command });
    }
  }
  return collector.finish(partial);
}

/** 검색 엔진은 openai-codex를 codex로 기록하고 인증 종류를 생략한다. 색인에는 api가 없으므로
 * 웹 검색에 한해 구독으로 추정한다. 별도 엔드포인트의 키도 인증 종류가 없으면 구별할 수 없다. */
function isSubscription(usage: Usage, provider: string | undefined, purpose?: string): boolean {
  if (provider === "codex" && purpose === "web-search" && usage.credentialKind === undefined) return true;
  return (provider !== undefined && Object.hasOwn(SUBSCRIPTION_PROVIDERS, provider)) || usage.credentialKind === "oauth";
}

function addUsage(target: Record<string, UsageTotal>, key: string, usage: Usage, provider: string | undefined, subscription: boolean) {
  const row = target[key] ??= { cost: 0, input: 0, write: 0, calls: 0, subscription: 0, unknownAuth: 0, missingCost: false, missingCache: false, providers: [] };
  if (provider && !row.providers.includes(provider)) row.providers.push(provider);
  row.missingCost ||= typeof usage.cost?.total !== "number";
  row.missingCache ||= typeof usage.input !== "number" || typeof usage.cacheRead !== "number" || typeof usage.cacheWrite !== "number";
  const cost = Number(usage.cost?.total) || 0;
  row.cost += cost;
  row.calls++;
  if (subscription) row.subscription += cost;
  else if (provider === "anthropic" && usage.credentialKind === undefined) row.unknownAuth += cost;
  row.input += (Number(usage.input) || 0) + (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0);
  row.write += Number(usage.cacheWrite) || 0;
  row.read = (row.read ?? 0) + (Number(usage.cacheRead) || 0);
}

function modelLoad(w: WindowCounts, model: string): ModelLoad {
  return (w.load ??= {})[model] ??= { requests: 0, compactions: 0, results: 0, chars: 0, batches: 0, largeBatches: 0 };
}

/** 본 요청 하나. 다음 요청이 캐시를 다시 썼는지 견줄 때 쓴다. */
type MainRequest = { at: number; prompt: number; model: string; credentialId: unknown };

/**
 * 본 요청이 캐시를 다시 쓴 원인. 캐시 쓰기가 REWRITE_MIN_WRITE 이상이면서 캐시 읽기가 직전 요청 프롬프트의
 * REWRITE_READ_SHARE 미만일 때만 다시 쓰기로 보고, 원인은 아래 순서로 처음 맞는 것이다. 다시 쓰기가 아니면 null.
 */
function rewriteCause(usage: Usage, request: MainRequest, previous: MainRequest | null, compacted: boolean, promptChanged: boolean): RewriteCause | null {
  if ((Number(usage.cacheWrite) || 0) < REWRITE_MIN_WRITE) return null;
  if (!previous) return "first";
  if ((Number(usage.cacheRead) || 0) >= previous.prompt * REWRITE_READ_SHARE) return null;
  if (compacted) return "compaction";
  if (promptChanged) return "prompt";
  if (request.model !== previous.model) return "model";
  if (request.credentialId !== previous.credentialId) return "credential";
  if (request.at - previous.at > (Number(usage.cttl?.ephemeral1h) > 0 ? CACHE_TTL_LONG_MS : CACHE_TTL_SHORT_MS)) return "expired";
  return "prefix";
}

/** `<세션 디렉터리>/<cwd>/<파일>`보다 깊은 파일은 Maker·seance 같은 하위 세션이다. */
function isChildSession(dir: string, path: string): boolean {
  return relative(dir, path).split(sep).length > 2;
}

type SessionFile = { path: string; child: boolean; created: number; modified: number; size: number; regular: boolean };

async function sessionFiles(dir: string, cutoff: number): Promise<SessionFile[]> {
  const files: SessionFile[] = [];
  const walk = async (d: string) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      try {
        if (entry.isDirectory()) await walk(path);
        else if (entry.name.endsWith(".jsonl")) {
          const info = await stat(path);
          if (info.mtimeMs >= cutoff) files.push({ path, child: isChildSession(dir, path), created: info.birthtimeMs, modified: info.mtimeMs, size: info.size, regular: entry.isFile() });
        }
      } catch {
        continue;
      }
    }
  };
  await walk(dir);
  // 먼저 만들어진 파일부터 읽어야 fork·fixture 사본보다 원본이 중복 제거에서 이긴다. 하위 세션은 최상위 세션을 모두 읽은 뒤에
  // 읽는다: 원본 파일이 통째로 다시 쓰이면 생성 시각이 늦어져, seance 하위 세션이 그 기록을 복사해 둔 사본이 먼저 읽혀
  // 원본의 사용자 요청을 지웠다(11-16 점검에서 최근 7일 요청 52건 누락).
  return files.sort((a, b) => Number(a.child) - Number(b.child) || a.created - b.created || a.modified - b.modified || a.path.localeCompare(b.path));
}

/** 세션별 비용을 키마다 모아 상위 세션을 고른다(최근 7일만). */
class SessionCostTable {
  private readonly byKey = new Map<string, Map<string, SessionCost>>();

  add(key: string, sessionId: string, sessionPath: string, cost: number, at: number) {
    let rows = this.byKey.get(key);
    if (!rows) this.byKey.set(key, (rows = new Map()));
    const row = rows.get(sessionPath) ?? { sessionId, sessionPath, cost: 0, firstAt: at, lastAt: at };
    row.cost += cost;
    row.firstAt = Math.min(row.firstAt ?? at, at);
    row.lastAt = Math.max(row.lastAt ?? at, at);
    rows.set(sessionPath, row);
  }

  top(): Record<string, SessionCost[]> {
    const out: Record<string, SessionCost[]> = {};
    for (const [key, rows] of this.byKey) out[key] = [...rows.values()].sort((a, b) => b.cost - a.cost).slice(0, TOP_SESSIONS);
    return out;
  }
}

/**
 * `splitAt`은 고침 표시 시각들이다. 최근 7일 사건을 표시마다 전·후 묶음에도 함께 세어, 파일은 표시 수와 관계없이
 * 한 번만 읽는다. `indexPath`는 세션 색인 파일이다. 주지 않으면 실제 세션 디렉터리는 에이전트 디렉터리의 색인을 쓰고,
 * 그 밖의 디렉터리(시험·fixture)는 이번 스캔 동안만 메모리 색인을 써서 실제 색인에 쓰지 않는다.
 */
export async function scanSessions(dir: string, now: number, splitAt: readonly number[] = [], cutovers: readonly DeployCutover[] = [], includeDreaming = false, ranges: readonly { from: number; to: number }[] = [], indexPath = dir === getSessionsDir(getAgentDir()) ? sessionIndexPath(getAgentDir()) : undefined): Promise<ScanResult> {
  const rangeCounts = ranges.map(() => emptyWindow());
  const windows: [WindowCounts, WindowCounts] = [emptyWindow(), emptyWindow()];
  const splits = new Map<number, SplitCounts>();
  for (const at of splitAt) if (!splits.has(at)) splits.set(at, { before: emptyWindow(), after: emptyWindow() });
  const recentAt = now - RECENT_WINDOW_MS;
  if (!splits.has(recentAt)) splits.set(recentAt, { before: emptyWindow(), after: emptyWindow() });
  const evidence: Record<string, UpkeepEvidence[]> = {};
  const costs = new SessionCostTable();
  const slowGaps: { gap: number; row: UpkeepEvidence }[] = [];
  const rewriteRows: { first: boolean; cost: number; row: UpkeepEvidence }[] = [];
  const cwdActivity: Record<string, number> = {};
  const seenCalls = new Set<string>();
  const seenEntries = new Set<string>();
  // fork 사본은 원래 호출 entry를 건너뛰므로 호출 표는 파일마다가 아니라 스캔 전체에서 하나로 둔다.
  // `opens`는 이 호출이 여는 스킬들이다. 그 전에 연 스킬은 호출 시점의 `node`에서 읽는다.
  type Call = { name: string; command: string | null; index: 0 | 1; targets: WindowCounts[]; opens: readonly string[]; path: string; sessionId: string; node: BranchNode; at: number };
  const calls = new Map<string, Call>();
  let order = 0;
  const makerResults: MakerResult[] = [];
  /** `<세션>#<Maker>`별로 아직 결과를 받지 못한 턴 종료 지시 */
  const endTurnDirected = new Set<string>();
  const pendingDirectives = new Map<string, { key: string; seen: number }>();
  /** Maker별로 지금까지 도착한 결과 수. 지시 전송이 확인되기 전에 도착한 결과는 그 지시의 응답이 아니라 지시 이전/동시 결과다. */
  const resultsSeen = new Map<string, number>();
  const pushMaker = (sessionId: string, timestamp: string, r: Omit<MakerResult, "sessionId" | "timestamp">) => {
    const key = `${sessionId}#${r.name}`;
    makerResults.push({ sessionId, timestamp, ...r, ...(r.partial && endTurnDirected.has(key) ? { directed: true } : {}) });
    endTurnDirected.delete(key);
    resultsSeen.set(key, (resultsSeen.get(key) ?? 0) + 1);
  };
  const warnings: string[] = [];
  // 스킬 계기판: 기간·스킬별 사용과 스킬을 연 세션별 기록, 기간·세션별 호출 합계(연 뒤가 아닌 나머지를 셀 때 쓴다).
  const skillAgg: [Map<string, SkillAgg>, Map<string, SkillAgg>] = [new Map(), new Map()];
  const sessionTotals: [Map<string, CallTotals>, Map<string, CallTotals>] = [new Map(), new Map()];
  const skillAt = (index: 0 | 1, name: string): SkillAgg => {
    let agg = skillAgg[index].get(name);
    if (!agg) skillAgg[index].set(name, (agg = { usage: emptySkillWindow(), lastAt: 0, sessions: new Map() }));
    return agg;
  };
  const skillSessionAt = (index: 0 | 1, name: string, call: Call): SkillSession => {
    const sessions = skillAt(index, name).sessions;
    let row = sessions.get(call.path);
    if (!row) sessions.set(call.path, (row = { sessionId: call.sessionId, opens: 0, afterCalls: 0, afterFailures: 0, lastAt: 0 }));
    return row;
  };
  // 결과가 오기 전 호출의 인자. 실패 발췌·넘김 모양에만 쓰고 결과가 오면 지운다.
  const pendingArgs = new Map<string, unknown>();
  const failureExcerpts: Record<string, FailureExcerpt[]> = {};
  const recoveries: Recovery[] = [];
  // 종류 이름이 `constructor`·`__proto__`여도 상속 값이 아니라 자기 행이 되도록 프로토타입 없는 객체를 쓴다.
  const contextLoad: ContextLoad = { injected: Object.create(null) as Record<string, ContextLoadRow>, reads: emptyLoadRow(), consecutiveReads: 0 };
  // 모델 오류 집계의 분모: 오늘을 포함한 UTC 14일 안 날짜별 assistant 응답과 그중 Codex 응답(fork 사본 제외, 하위 세션 포함).
  const assistantDays: AssistantDays = {};
  const modelFrom = modelErrorFrom(now);
  const observer = includeDreaming ? new ToolObserver() : undefined;
  const makers = includeDreaming ? makerCounts() : undefined;
  const pendingTasks = new Set<string>();
  const advisories = includeDreaming ? advisoryObserver() : undefined;
  const finish = () => ({ skills: skillResult(skillAgg, sessionTotals), failureExcerpts, recoveries, contextLoad,
    ...(makers && files?.length && !warnings.length ? { makerObservations: makers } : {}),
    ...(advisories?.counts.replies && !warnings.length ? { advisoryWakes: advisories.counts } : {}),
    ...(observer && files?.length && !warnings.length ? { toolObservations: observer.counts } : {}) });

  let files: SessionFile[];
  try {
    files = await sessionFiles(dir, now - 14 * DAY_MS);
  } catch {
    warnings.push("세션 디렉터리를 읽지 못했습니다.");
    return { windows, recent: splits.get(recentAt)!.after, scannedFiles: 0, warnings, evidence, topSessions: {}, makerResults, splits, ranges: rangeCounts, cwdActivity, ...finish() };
  }
  const dreaming = includeDreaming ? await collectDreaming(files, now) : null;
  // 파일마다 바뀐 부분만 다시 읽는 세션 색인(경로를 주지 않으면 이번 스캔 동안만 메모리에 둔다).
  const index = openSessionIndex(indexPath);
  index.prune();

  for (const { path, child: childSession } of files) {
    await yieldEventLoop();
    const observeAdvisory = childSession ? undefined : advisories?.session();
    const observeChild = childSession && makers ? childObserver(makers) : undefined;
    let sessionId = "";
    let cwd = "";
    let lastResultAt: number | null = null;
    // 토큰 없이 끊긴 응답의 간격은 다음 메시지와 session_exit 중 무엇이 먼저 오는지 볼 때까지 보류한다.
    let abortedGap: (() => void) | null = null;
    // 갈래마다 보이는 열람은 달라도 한 요청의 열람 턴과 그 뒤의 지적은 스킬마다 한 번만 센다.
    const skillTurns = new Map<BranchNode | undefined, Map<string, SkillTurn>>();
    observer?.resetSequence();
    // 압축과 도구 결과는 그 직전에 응답한 모델 몫으로 센다. 한 응답 뒤 다음 응답 전까지 온 결과가 한 묶음이다.
    let activeModel = "unknown";
    let batchChars = 0;
    let batchTargets: WindowCounts[] | null = null;
    const awaiting = new Set<{ tool: string; signature: string; excerpt: FailureExcerpt; node: BranchNode; recall: RecallExposure }>();
    const followups = new Map<string, { node: BranchNode; row: Recovery }[]>();
    const nodes = new Map<string, BranchNode>();
    let node: BranchNode | undefined;
    let request: { start: number; last: number | null; targets: WindowCounts[] } | null = null;
    const closeRequest = () => {
      if (request?.last != null) for (const w of request.targets) w.requestMs.push(Math.max(0, request.last - request.start));
      request = null;
    };
    const signals = new FileSignals();
    // 이 세션에서 직전 압축 뒤 모델에 이미 들어간 주입 메시지(종류와 내용의 지문)와 read 결과(`path` 인자 → 받은 결과 지문들).
    // 본문 대신 SHA-256 지문만 쥐어 긴 세션에서도 기억하는 양이 메시지 수에만 비례한다. `readPaths`는 이 파일의 read 호출 id → `path`다.
    const injectedSeen = new Set<string>();
    const readSeen = new Map<string, Set<string>>();
    const readPaths = new Map<string, string>();
    let pendingRead: string | undefined;
    let previousRead: { path: string; print: string } | undefined;
    const pendingFinalizes = new Set<string>();
    const rememberPendingFinalize = (details: FinalizeDetails | undefined): void => {
      if (details?.stage === "pending" && typeof details.jobId === "string") pendingFinalizes.add(details.jobId);
    };
    const countFinalizeDeliveries = (jobs: FinalizeDelivery[] | undefined, idKey: "id" | "jobId"): number => {
      if (!pendingFinalizes.size || !Array.isArray(jobs)) return 0;
      let completed = 0;
      for (const job of jobs) {
        const id = job?.[idKey];
        if (typeof id !== "string" || job.status !== "completed" || !pendingFinalizes.has(id)) continue;
        const details = job.toolResultDetails;
        if (!details) continue;
        pendingFinalizes.delete(id);
        if (details.ok === true && typeof details.commitSha === "string" && !toolNonSuccess({ details })) completed++;
      }
      return completed;
    };
    // 이 세션 파일의 shake 원문 파일(경로 → 내용, 못 읽으면 null). 오류 결과가 자리표시일 때만 연다.
    const shakeLogs = new Map<string, string | null>();
    // 캐시 다시 쓰기 판단용 상태. 창 밖·fork 사본 entry도 직전 요청으로는 쓰므로 세기 전에 갱신한다.
    let previousRequest: MainRequest | null = null;
    let compacted = false, promptChanged = false;
    let lastDigest: unknown;
    const observeCache = (entry: Entry, time: number): { cause: RewriteCause; cost: number; deploy: boolean } | null => {
      if (entry.type === "compaction") compacted = true;
      // 다이제스트는 대개 바뀔 때 쓰이지만 같은 값이 다시 쓰이기도 해서 값이 달라졌을 때만 바뀐 것으로 본다.
      if (entry.type === "custom" && entry.customType === "system-prompt-digest") {
        if (lastDigest !== undefined && entry.data !== lastDigest) promptChanged = true;
        lastDigest = entry.data;
      }
      const m = entry.type === "message" ? entry.message : undefined;
      const usage = m?.role === "assistant" ? m.usage : undefined;
      const prompt = (Number(usage?.input) || 0) + (Number(usage?.cacheRead) || 0) + (Number(usage?.cacheWrite) || 0);
      // 오류로 끝나 토큰이 없는 응답은 요청으로 보지 않는다(다음 요청의 견줄 대상이 0이 되지 않게).
      if (!m || !usage || !prompt) return null;
      const request = { at: typeof m.timestamp === "number" ? m.timestamp : time, prompt, model: `${m.provider ?? ""}/${m.model ?? ""}`, credentialId: m.credentialId };
      const cause = rewriteCause(usage, request, previousRequest, compacted, promptChanged);
      // 직전 요청과 이번 요청 사이에 서버 교체가 있었고 프롬프트나 앞부분이 바뀐 다시 쓰기는 배포 몫이다. 만료·계정·압축은
      // 배포가 끼어도 그 원인대로 둔다.
      const prev = previousRequest;
      const deploy = (cause === "prompt" || cause === "prefix") && prev !== null && cutovers.some((c) => prev.at < c.to && c.from < request.at);
      previousRequest = request;
      compacted = promptChanged = false;
      return cause ? { cause, cost: Number(usage.cost?.cacheWrite) || 0, deploy } : null;
    };
    let lastYield = performance.now();

    try {
      for await (const entry of index.entries<Entry>(path)) {
        order++;
        if (performance.now() - lastYield >= YIELD_EVERY_MS) {
          await yieldEventLoop();
          lastYield = performance.now();
        }
        if (entry.type === "session") {
          sessionId = String(entry.id ?? "");
          cwd = typeof entry.cwd === "string" ? entry.cwd : "";
          continue;
        }
        // 세지 않는 기록(복사본, 기간 밖)도 뒤 기록의 부모이자 주입 근거다. `parentId`가 없는 옛 기록만 앞줄을 잇는다.
        const current = node = branchNode(entry, order, entry.parentId === undefined ? node : nodes.get(entry.parentId ?? ""));
        if (entry.id) nodes.set(entry.id, current);
        const time = Date.parse(entry.timestamp);
        if (!Number.isFinite(time) || time > now) continue;
        if (observeAdvisory && time >= now - 7 * DAY_MS) observeAdvisory(entry);
        // fork·fixture 세션은 원본 entry를 그대로 복사하므로 같은 id+시각은 한 번만 센다.
        let counted = time >= now - 14 * DAY_MS;
        if (counted && entry.id) {
          const copyKey = `${entry.id}:${entry.timestamp}`;
          if (seenEntries.has(copyKey)) counted = false;
          else seenEntries.add(copyKey);
        }
        const rewrite = observeCache(entry, time);
        observeChild?.(entry, counted, counted && time >= now - 7 * DAY_MS, rewrite?.cause === "prompt" && !rewrite.deploy);
        // 재시작 drain이 요청을 끊으면 토큰 없는 응답이 요청 시작이 아니라 끊긴 시각으로 남는다(출력 도중 끊긴 응답은 요청 시작
        // 시각 그대로다). 그 뒤 다음 메시지보다 session_exit가 먼저 오면 그 간격은 세지 않고, 사용자가 멈춘 경우처럼 그렇지 않으면
        // 센다(2026-11-12 사용자 결정).
        if (abortedGap && entry.type === "custom" && entry.customType === "session_exit") abortedGap = null;
        else if (abortedGap && entry.type === "message") {
          abortedGap();
          abortedGap = null;
        }
        // 새 입력을 기다린 시간과 자동 압축 시간은 하네스 지연이 아니다. 압축은 「컨텍스트 압축」 행이 따로 센다(2026-11-07 사용자 결정).
        if (isNewInput(entry) || entry.type === "compaction") {
          lastResultAt = null;
          previousRead = pendingRead = undefined;
        }
        // 복사된 사용자 메시지도 새 요청의 경계다.
        if (entry.type === "message" && entry.message?.role === "user") {
          observer?.resetSequence();
          awaiting.clear();
          followups.clear();
        }
        // 압축은 그 앞 내용을 요약으로 바꾸므로 다시 들어온 같은 내용은 반복이 아니다. 복사된 entry도 이 세션 문맥으로 기억한다.
        if (entry.type === "compaction") {
          injectedSeen.clear();
          readSeen.clear();
        }
        if (entry.type === "custom_message") {
          const key = createHash("sha256").update(JSON.stringify([entry.customType ?? null, entry.content ?? null])).digest("base64");
          const repeat = injectedSeen.has(key);
          injectedSeen.add(key);
          if (counted && time >= now - 7 * DAY_MS) addLoad((contextLoad.injected[injectionKind(entry.customType)] ??= emptyLoadRow()), textOf(entry.content).length, repeat);
        }
        if (entry.type === "message" && entry.message?.role === "developer") {
          const messageText = textOf(entry.message.content);
          if (counted && time >= now - 7 * DAY_MS) observer?.developer(messageText);
          for (const part of developerInjections(messageText)) {
            const key = createHash("sha256").update(JSON.stringify(["developer", part.kind, part.text])).digest("base64");
            const repeat = injectedSeen.has(key);
            injectedSeen.add(key);
            if (counted && time >= now - 7 * DAY_MS) addLoad((contextLoad.injected[part.kind] ??= emptyLoadRow()), part.text.length, repeat);
          }
        }
        const recentEntry = counted && time >= now - 7 * DAY_MS;
        if (recentEntry && observer) {
          if (entry.type === "custom" && entry.customType === "prompt-prefix-ledger") observer.counts.followup.prefixRecords++;
          if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.provider === "anthropic") observer.counts.followup.anthropicReplies++;
        }
        // read 결과는 결과 쪽 `toolName`으로 알아보고 결과 시각으로 기간을 정한다. 경로는 반복 판정에만 쓴다.
        const lm = entry.type === "message" ? entry.message : undefined;
        if (lm?.role === "assistant") {
          if (lm.model) activeModel = lm.model;
          batchChars = 0;
          batchTargets = null;
        }
        if (lm?.role === "toolResult") {
          if (lm.toolName === "git_finalize" && !toolNonSuccess(lm)) rememberPendingFinalize(lm.details);
          if (lm.toolName === "bash" && Array.isArray(lm.details?.toolCommands)) {
            for (const command of lm.details.toolCommands) {
              if (command?.tool === "git_finalize" && command.mode === "execute" && command.exitCode === 0 && !toolNonSuccess({ details: command.inner })) {
                rememberPendingFinalize(command.inner);
              }
            }
          }
        }
        if (lm?.role === "assistant" && Array.isArray(lm.content)) {
          let callsInMessage = 0;
          for (const block of lm.content as ContentBlock[]) {
            if (block?.type !== "toolCall") continue;
            callsInMessage++;
            if (pendingRead || callsInMessage > 1 || block.name !== "read") previousRead = undefined;
            pendingRead = callsInMessage === 1 && block.name === "read" ? block.id : undefined;
            if (block.name === "read" && block.id && typeof block.arguments?.path === "string") readPaths.set(block.id, block.arguments.path);
          }
        }
        // 결과가 오면(성공이든 실패든) 그 호출의 경로는 더 필요 없다. 끝난 호출을 쥐지 않아 기억하는 양이 진행 중 호출 수로 묶인다.
        const resultId = lm?.role === "toolResult" ? lm.toolCallId : undefined;
        const resultPath = resultId ? readPaths.get(resultId) : undefined;
        if (resultId) readPaths.delete(resultId);
        const serialRead = !!resultId && resultId === pendingRead && resultPath !== undefined && lm?.toolName === "read";
        if (lm?.role === "toolResult") {
          pendingRead = undefined;
          if (!serialRead || toolNonSuccess(lm)) previousRead = undefined;
        }
        if (lm?.role === "toolResult" && lm.toolName === "read" && !toolNonSuccess(lm)) {
          // 색인은 본문 대신 저장 JSON 값의 바이트 수와 지문을 준다(lib/session-index/project.ts). 내용이 없는 결과는 세지 않는다.
          const print = typeof lm.contentHash === "string" ? `h:${lm.contentHash}` : null;
          if (print !== null) {
            if (recentEntry && observer && resultPath === "skill://unslop-code/references/module-slop.md") observer.counts.followup.moduleReads++;
            let repeat = false;
            if (resultPath !== undefined) {
              let seen = readSeen.get(resultPath);
              if (!seen) readSeen.set(resultPath, (seen = new Set()));
              repeat = seen.has(print);
              seen.add(print);
            }
            if (recentEntry) {
              addLoad(contextLoad.reads, Number(lm.contentBytes) || 0, repeat);
              if (repeat && serialRead && previousRead && previousRead.path === resultPath && previousRead.print === print) contextLoad.consecutiveReads++;
            }
          }
          if (serialRead && resultPath !== undefined) previousRead = print === null ? undefined : { path: resultPath, print };
        }
        if (!counted) continue;
        if (cwd) cwdActivity[cwd] = Math.max(cwdActivity[cwd] ?? 0, time);

        const index: 0 | 1 = time >= now - 7 * DAY_MS ? 0 : 1;
        // 이 사건을 세는 묶음들: 기간 묶음 하나와, 최근 7일이면 표시마다 전·후 중 하나.
        const targets = [windows[index]];
        if (index === 0) for (const [at, split] of splits) targets.push(time >= at ? split.after : split.before);
        ranges.forEach((range, i) => { if (time >= range.from && time < range.to) targets.push(rangeCounts[i]); });
        const each = (count: (w: WindowCounts) => void) => {
          for (const w of targets) count(w);
        };
        const example = (label: string): UpkeepEvidence => ({ label: maskSecrets(label), sessionId, sessionPath: path, timestamp: entry.timestamp });
        const note = (metricId: string, label: string) => {
          if (index !== 0) return;
          const rows = (evidence[metricId] ??= []);
          if (rows.length < EVIDENCE_LIMIT) rows.push(example(label));
        };
        // credentialKind가 `api-key`인 사용만 실제 청구다(인증 종류는 Anthropic 호출만 기록됨).
        const billed = (usage: Usage, cost: number) => {
          if (usage.credentialKind !== "api-key") return;
          each((w) => {
            w.apiKeyCalls++;
            w.apiKeyCost += cost;
          });
          if (index === 0) costs.add("api-key", sessionId, path, cost, time);
        };

        if (entry.type === "compaction") {
          each((w) => {
            w.compactions++;
            modelLoad(w, activeModel).compactions++;
          });
          note("compactions", "압축");
        }

        if (entry.type === "custom" || entry.type === "custom_message") {
          const kind = entry.customType ?? "";
          if (kind === "todo-nudge" || kind === "mid-run-todo-nudge") {
            each((w) => w.nudges++);
            note("todo-nudges", kind);
          }
          if (kind === "mnemopi-recall" && Array.isArray(entry.data?.ids)) {
            each((w) => w.recalls++);
            if (!entry.data.ids.length) each((w) => w.emptyRecalls++);
          }
          if (kind === "mnemopi-recall-gated" && typeof entry.data?.dense === "number" && typeof entry.data.gate === "number") {
            const dense = entry.data.dense, gate = entry.data.gate;
            each((w) => w.gated++);
            note("gated-ratio", `게이트 제외 (유사도 ${dense.toFixed(2)} / 기준 ${gate.toFixed(2)})`);
            if (gate - dense >= 0 && gate - dense <= 0.05) {
              each((w) => w.nearGate++);
              note("near-gate", `게이트 근처 제외 (유사도 ${dense.toFixed(2)} / 기준 ${gate.toFixed(2)})`);
            }
          }
          if (kind === "async-result") {
            if (typeof entry.content === "string") {
              for (const r of taskResults(entry.content)) pushMaker(sessionId, entry.timestamp, r);
            }
            const completed = countFinalizeDeliveries(entry.details?.jobs, "jobId");
            if (completed) each((w) => { w.finalizeResults += completed; });
            for (const job of Array.isArray(entry.details?.jobs) ? entry.details.jobs : []) {
              const run = job && typeof job === "object" ? finalizeJobRun(job as FinalizeJob, time) : null;
              if (run) each((w) => w.finalizeRuns.push({ ...run, sessionId, sessionPath: path }));
            }
          }
        }

        if (entry.type === "model_usage" && entry.usage) {
          const purpose = String(entry.purpose ?? "unknown");
          const usage = entry.usage;
          const subscription = isSubscription(usage, entry.provider, purpose);
          const cost = Number(usage.cost?.total) || 0;
          each((w) => {
            addTokens(w.tokens.aux, usage);
            addUsage(w.purposes, purpose, usage, entry.provider, subscription);
            w.missingCost ||= typeof usage.cost?.total !== "number";
            w.cost += cost;
          });
          if (index === 0) {
            // 요청당 청구분의 근거: 구독 사용을 뺀 금액으로 세션을 고른다(11-21 점검에서 총비용 순 근거가 청구분을 설명하지 못했다).
            if (cost > 0 && !subscription) costs.add("billed", sessionId, path, cost, time);
            costs.add(`purpose:${purpose}`, sessionId, path, cost, time);
          }
          billed(usage, cost);
        }

        if (entry.type !== "message" || !entry.message) continue;
        const m = entry.message;
        if (m.role === "assistant" && time >= modelFrom) {
          const day = (assistantDays[utcDay(time)] ??= { assistant: 0, codex: 0 });
          day.assistant++;
          if (m.provider === "openai-codex") day.codex++;
        }

        if (m.role === "user" && !childSession && (m.attribution === undefined || m.attribution === "user")) {
          each((w) => w.turns++);
          const text = textOf(m.content);
          // 사용자 요청 하나의 완료 시간: 이 요청부터 다음 실제 요청(자동 입력 제외) 전 마지막 어시스턴트 기록까지.
          if (isRealRequest(text)) {
            closeRequest();
            request = { start: time, last: null, targets: [...targets] };
          }
          if (isComplaint(text)) {
            each((w) => w.complaints++);
            note("repeat-complaints", maskSecrets(text).slice(0, 120));
            current.parent?.skills?.forEach((turn, skill) => {
              if (!turn.complained) skillAt(turn.index, skill).usage.complaintTurns++;
              turn.complained = true;
            });
          }
        }

        if (m.role === "assistant") {
          if (request) request.last = time;
          if (lastResultAt !== null && typeof m.timestamp === "number") {
            const gap = m.timestamp - lastResultAt;
            if (gap >= 0) {
              const record = () => {
                each((w) => w.gaps.push(gap));
                if (index === 0 && gap > SLOW_GAP_MS) slowGaps.push({ gap, row: example(`도구 결과 뒤 ${Math.round(gap / 1000)}초 대기`) });
              };
              const tokens = (Number(m.usage?.input) || 0) + (Number(m.usage?.cacheRead) || 0) + (Number(m.usage?.cacheWrite) || 0);
              if (!tokens) abortedGap = record;
              else record();
            }
            lastResultAt = null;
          }
          if (m.usage) {
            // 같은 모델은 제공자가 달라도 한 행으로 모은다(제공자는 UsageTotal.providers에 남는다).
            const key = m.model ?? "unknown";
            const usage = m.usage;
            const subscription = isSubscription(usage, m.provider);
            const cost = Number(usage.cost?.total) || 0;
            const writeCost = Number(usage.cost?.cacheWrite) || 0;
            const prompt = (Number(usage.input) || 0) + (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0);
            each((w) => {
              addTokens(w.tokens[childSession ? "child" : "main"], usage);
              if (prompt > 0) {
                w.requests++;
                modelLoad(w, key).requests++;
              }
              if (m.provider === "anthropic" && prompt > 0) {
                const calls = (w.anthropic ??= { calls: 0, rewrites: 0, rewriteCost: 0 });
                calls.calls++;
                if (rewrite && rewrite.cause !== "first") {
                  calls.rewrites++;
                  calls.rewriteCost += rewrite.cost;
                }
              }
              addUsage(w.models, key, usage, m.provider, subscription);
              w.missingCost ||= typeof usage.cost?.total !== "number";
              w.cost += cost;
              w.cacheWriteCost += writeCost;
              w.missingRewriteCost ||= rewrite !== null && rewrite.cause !== "first" && typeof usage.cost?.cacheWrite !== "number";
              if (rewrite) {
                w.rewrites[rewrite.cause].count++;
                w.rewrites[rewrite.cause].cost += rewrite.cost;
                if (rewrite.deploy) {
                  w.deployRewrites.count++;
                  w.deployRewrites.cost += rewrite.cost;
                }
              }
            });
            if (index === 0) {
              if (cost > 0 && !subscription) costs.add("billed", sessionId, path, cost, time);
              costs.add(`model:${key}`, sessionId, path, cost, time);
              if (rewrite) rewriteRows.push({ first: rewrite.cause === "first", cost: rewrite.cost, row: example(`캐시 다시 쓰기 $${rewrite.cost.toFixed(2)} · ${REWRITE_CAUSE_LABELS[rewrite.cause]}${rewrite.deploy ? " · 배포 직후" : ""}`) });
            }
            billed(usage, cost);
          }
          for (const block of Array.isArray(m.content) ? (m.content as ContentBlock[]) : []) {
            if (block?.type !== "toolCall" || !block.id || seenCalls.has(block.id)) continue;
            seenCalls.add(block.id);
            if (index === 0) observer?.call(block.id, block.name ?? "");
            if (makers && !childSession) {
              makers.mainCalls++;
              if (block.name === "maker_route") makers.routes++;
              if (block.name === "task") {
                makers.tasks++;
                pendingTasks.add(block.id);
              }
            }
            each((w) => w.calls++);
            calls.set(block.id, {
              name: block.name ?? "", command: block.arguments?.command ?? null, index, targets,
              opens: block.name === "read" ? skillNamesFromPath(block.arguments?.path) : NO_SKILLS,
              path, sessionId, node: current, at: time,
            });
            pendingArgs.set(block.id, block.arguments);
            signals.onToolCall(block.name ?? "", block.id, block.arguments, targets);
            if (block.name === "recall" || (block.name === "write" && block.arguments?.path === "xd://recall")) each((w) => w.recallCalls++);
            const sendTo = block.name === "hub" && block.arguments?.op === "send" ? block.arguments.to
              : block.name === "write" && typeof block.arguments?.path === "string" && block.arguments.path.startsWith("agent://") ? block.arguments.path.slice(8) : null;
            const sendText = block.name === "hub" ? block.arguments?.message : block.arguments?.content;
            if (typeof sendTo === "string" && typeof sendText === "string" && END_TURN_DIRECTIVE.test(sendText.normalize("NFC"))) pendingDirectives.set(`${sessionId}#${block.id}`, { key: `${sessionId}#${sendTo}`, seen: resultsSeen.get(`${sessionId}#${sendTo}`) ?? 0 });
          }
        }

        if (m.role === "toolResult") {
          lastResultAt = time;
          const chars = typeof m.contentChars === "number" ? m.contentChars : 0;
          for (const w of targets) {
            const load = modelLoad(w, activeModel);
            load.results++;
            load.chars += chars;
          }
          // 기간 경계에 걸친 묶음도 첫 결과가 속한 기간에서만 센다. 그래야 비율의 분자와 분모가 갈라지지 않는다.
          if (!batchTargets) {
            batchTargets = targets;
            for (const w of targets) modelLoad(w, activeModel).batches++;
          }
          const before = batchChars;
          batchChars += chars;
          if (before < LARGE_OUTPUT_CHARS && batchChars >= LARGE_OUTPUT_CHARS) for (const w of batchTargets) modelLoad(w, activeModel).largeBatches++;
          const nonSuccess = toolNonSuccess(m);
          // 보낸 지시는 전달이 성공한 뒤에만 효력이 있다. 실패한 전송은 Maker가 지시를 받지 못한 것이다.
          const sent = typeof m.toolCallId === "string" ? pendingDirectives.get(`${sessionId}#${m.toolCallId}`) : undefined;
          if (sent !== undefined) {
            pendingDirectives.delete(`${sessionId}#${m.toolCallId}`);
            if (!nonSuccess && (resultsSeen.get(sent.key) ?? 0) === sent.seen) endTurnDirected.add(sent.key);
          }
          // 자동 알림 대신 wait·hub가 회수한 결과는 작업 블록마다 `Delivery:` 줄과 함께 온다. 이미 받은 결과를 다시 읽은
          // 출력(read, 또는 wait·hub의 `already delivered or recovered` 블록)은 세지 않는다.
          if (m.toolName === "wait" || m.toolName === "hub") {
            for (const r of snapshotDeliveries(textOf(m.content))) pushMaker(sessionId, entry.timestamp, r);
            if (!nonSuccess) {
              const completed = countFinalizeDeliveries(m.details?.jobs, "id");
              if (completed) each((w) => { w.finalizeResults += completed; });
            }
          }
          if (m.toolName === "git_finalize" && nonSuccess !== "refused" && nonSuccess !== "scriptError" && m.details?.stage !== "pending") {
            const text = textOf(m.content);
            const at = text.indexOf(EXPORT_FAILURE);
            if (!nonSuccess || at >= 0) each((w) => w.finalizeResults++);
            if (at >= 0) {
              each((w) => w.exportFailures++);
              note("memory-export-failures", text.slice(at).split("\n")[0].slice(0, 160));
            }
          } else if (m.toolName === "bash" && Array.isArray(m.details?.toolCommands)) {
            for (const command of m.details.toolCommands) {
              if (command?.mode !== "execute" || typeof command.exitCode !== "number") continue;
              if (command.tool === "recall") each((w) => w.recallCalls++);
              else if (command.tool === "git_finalize" && command.exitCode === 0 && command.inner?.stage !== "pending"
                  && !toolNonSuccess({ details: command.inner })) each((w) => w.finalizeResults++);
            }
          }
          const call = m.toolCallId ? calls.get(m.toolCallId) : undefined;
          if (!call || !m.toolCallId) continue;
          if (makers && !childSession && call.path === path && m.toolName === call.name) {
            if (call.name === "task" && pendingTasks.delete(m.toolCallId) && typeof m.isError === "boolean") {
              makers.results++;
              if (nonSuccess) makers.errors++;
            }
          }
          if (call.name === "task" && nonSuccess === "refused" && (m.details as { refused?: { by?: unknown } } | undefined)?.refused?.by === "command-guard") signals.onTaskRefused(m.toolCallId, call.targets);
          // 동기로 끝난 게시(백그라운드 작업이면 stage pending이고 결과는 작업 알림으로 따로 센다). 경과는 호출부터 결과까지다.
          // 검토·slop 게이트·매니페스트 확인에서 실행 전에 거절됐거나 끼어들기로 실행하지 않은 호출은 게시 실행이 아니라 뺀다.
          if (call.name === "git_finalize" && m.details?.stage !== "pending" && nonSuccess !== "refused" && nonSuccess !== "scriptError" && time >= call.at) {
            const outcome = !nonSuccess ? "ok" : /\bfailed at finalize-checks\b/.test(textOf(m.content)) ? "blocked" : null;
            const run: FinalizeRun | null = outcome && { at: time, ms: time - call.at, tool: "git_finalize", outcome, group: finalizeGroup("git_finalize", undefined), source: "call", sessionId, sessionPath: path };
            if (run) for (const target of call.targets) target.finalizeRuns.push(run);
          }
          if (nonSuccess === "refused" || nonSuccess === "scriptError") {
            for (const target of call.targets) target[nonSuccess]++;
          }
          let resultText = m.isError ? textOf(m.content) : "";
          const shaken = SHAKEN_RESULT.exec(resultText.trim());
          if (shaken && process.platform === "linux") {
            const sessionDir = path.slice(0, -".jsonl".length);
            const file = shaken[2] ? join(sessionDir, `${shaken[2]}.shake.log`)
              : join(resolveLocalRoot({ getArtifactsDir: () => sessionDir, getSessionId: () => sessionId }), `${shaken[3]}.log`);
            let log = shakeLogs.get(file);
            if (log === undefined) {
              log = await readShakeLog(file, dirname(sessionDir));
              shakeLogs.set(file, log);
            }
            resultText = (log === null ? null : shakeRegionText(log, Number(shaken[4]), shaken[1])) ?? resultText;
          }
          const args = pendingArgs.get(m.toolCallId);
          pendingArgs.delete(m.toolCallId);
          // Appended check hints are not the failure signature; retain the actual command failure.
          const text = resultText.replace(/\r?\n\[검사 종료 코드\] 검사와 출력 가공 명령을 함께 실행했다\.[^\n]*(?:\r?\n)?$/u, "");
          let harnessNotice = HARNESS_NOTICE.test(text);
          if (call.name === "git_finalize" && /^(?:Error: )?git_finalize failed at cross-review: cross-family review required before this commit\b/.test(text)) harnessNotice = true;
          if (!harnessNotice && call.name === "eval" && /^Traceback \(most recent call last\):\r?\n/m.test(text)
            && /(?:^|\r?\n)Command exited with code 1\s*$/.test(text)) {
            const cause = errorLine(call.name, text.split(/\r?\n/));
            harnessNotice = cause.startsWith("RuntimeError: ") && HARNESS_NOTICE.test(cause.slice("RuntimeError: ".length));
          }
          const failed = m.isError === true && !INTENDED_ERROR.test(text) && !harnessNotice && classifyToolError(call.name, call.command, text) === "failed";
          observer?.result(m.toolCallId, failed, m.details?.exitCode, text, args);

          // 스킬 계기판: 세션 합계와, 같은 턴에서 먼저 연 스킬마다 연 뒤 호출로 센다. 성공한 스킬 읽기는 열람이다.
          const totals = sessionTotals[call.index].get(call.path) ?? { calls: 0, failures: 0 };
          sessionTotals[call.index].set(call.path, totals);
          totals.calls++;
          if (failed) totals.failures++;
          call.node.skills?.forEach((_, skill) => {
            const row = skillSessionAt(call.index, skill, call);
            row.afterCalls++;
            if (failed) row.afterFailures++;
          });
          const inRequest = followsInRequest(call.node, current);
          if (!nonSuccess) for (const skill of call.opens) {
            const agg = skillAt(call.index, skill);
            const row = skillSessionAt(call.index, skill, call);
            agg.usage.opens++;
            agg.lastAt = Math.max(agg.lastAt, time);
            row.opens++;
            row.lastAt = Math.max(row.lastAt, time);
            if (!inRequest || current.skills?.has(skill)) continue;
            let turns = skillTurns.get(current.user);
            if (!turns) skillTurns.set(current.user, turns = new Map());
            let turn = turns.get(skill);
            if (!turn) {
              turns.set(skill, turn = { index: call.index, complained: false });
              agg.usage.openTurns++;
            }
            current.skills = new Map(current.skills).set(skill, turn);
          }

          // 실패 결과를 받은 뒤 호출한 것만 넘김으로 본다. 병렬 호출의 늦은 성공은 그 실패를 해소하지 않는다.
          // 이어진 실패를 한 번에 넘긴 호출은 같은 오류를 한 건으로 센다.
          if (!nonSuccess && inRequest && awaiting.size) {
            let shape: string | undefined, summary: string | undefined;
            const rows = new Map<string, Recovery>();
            for (const a of awaiting) {
              if (a.tool !== call.name || !followsInRequest(a.node, call.node)) continue;
              shape ??= argumentShape(call.name, args);
              summary ??= summarizeArgs(args);
              a.excerpt.recovery = summary;
              awaiting.delete(a);
              if (rows.has(a.signature)) continue;
              const row: Recovery = {
                signature: a.signature, shape, sessionId, sessionPath: path, at: time,
                recall: a.recall, skillOpened: !!call.node.skills?.size, repeated: false,
              };
              rows.set(a.signature, row);
              recoveries.push(row);
              const pending = followups.get(a.signature) ?? [];
              pending.push({ node: current, row });
              followups.set(a.signature, pending);
            }
          }
          if (!failed) continue;
          // A failed command can echo an unlabeled value from credentials in its own arguments.
          const safeResult = call.command && maskSecrets(call.command) !== call.command ? "[가림]" : text;
          // 호출이 일어난 기간(고침 표시 전·후 포함)으로 센다(결과가 경계를 넘어 와도 호출 쪽 묶음).
          const signature = `${call.name}: ${normalizeError(call.name, safeResult)}`;
          // An already-running call cannot test a later recovery.
          if (inRequest) {
            const pending = followups.get(signature);
            if (pending) {
              for (const item of pending) if (followsInRequest(item.node, call.node)) item.row.repeated = true;
              const remaining = pending.filter((item) => !item.row.repeated);
              if (remaining.length) followups.set(signature, remaining);
              else followups.delete(signature);
            }
          }
          const reject = call.name === "task" || call.name === "maker_route";
          for (const target of call.targets) {
            target.errors++;
            target.errorsBySignature[signature] = (target.errorsBySignature[signature] ?? 0) + 1;
            if (reject) target.rejects++;
          }
          if (reject && call.index === 0) {
            const rows = (evidence["dispatch-rejects"] ??= []);
            if (rows.length < EVIDENCE_LIMIT) rows.push(example(signature));
          }
          // 실패 발췌는 14일 전체에서 묶음마다 최근 것만 남긴다(관찰 후보가 직전 7일 실패에서도 나오므로).
          const excerpt: FailureExcerpt = { args: summarizeArgs(args), error: clipMasked(safeResult, EXCERPT_ERROR), recovery: null };
          const rows = (failureExcerpts[signature] ??= []);
          rows.push(excerpt);
          if (rows.length > EXCERPTS_PER_SIGNATURE) rows.shift();
          if (inRequest) awaiting.add({ tool: call.name, signature, excerpt, node: current, recall: call.node.recall });
        }
      }
    } catch {
      warnings.push("세션 파일 일부를 읽지 못했습니다.");
    }
    // 끝까지(또는 읽기 오류까지) session_exit를 보지 못한 보류 간격은 센다.
    abortedGap?.();
    closeRequest();
    await signals.finish(path);
  }
  index.close();

  evidence["slow-gaps"] = slowGaps.sort((a, b) => b.gap - a.gap).slice(0, EVIDENCE_LIMIT).map((x) => x.row);
  // 피할 수 있었던 다시 쓰기를 먼저, 그 안에서 비싼 순으로 보인다(세션 첫 요청은 판정에서 빠진다).
  evidence["session-cache-rewrite"] = rewriteRows
    .sort((a, b) => Number(a.first) - Number(b.first) || b.cost - a.cost)
    .slice(0, EVIDENCE_LIMIT)
    .map((x) => x.row);
  // 메트릭 리더가 errorMessage를 넘기지 않아 오류 문구가 든 파일만 원본으로 다시 읽는다. 일부 파일이나 줄을 못 읽었으면 partial이다.
  const [modelErrors, prefixBreaks] = includeDreaming
    ? await Promise.all([
      collectModelErrorCounts(files, now).then((counts) => buildModelErrors(now, assistantDays, counts.byDay, counts.partial || warnings.length > 0)),
      collectPrefixBreaks(files, now, warnings.length > 0),
    ])
    : [null, null];
  return { windows, recent: splits.get(recentAt)!.after, scannedFiles: files.length, warnings: [...new Set(warnings)], evidence, topSessions: costs.top(), makerResults, splits, ranges: rangeCounts, cwdActivity, ...finish(), ...(dreaming ? { dreaming } : {}), ...(modelErrors ? { modelErrors } : {}), ...(prefixBreaks ? { prefixBreaks } : {}) };
}

type SkillSession = { sessionId: string; opens: number; afterCalls: number; afterFailures: number; lastAt: number };
type SkillAgg = { usage: SkillWindowUsage; lastAt: number; sessions: Map<string, SkillSession> };
type CallTotals = { calls: number; failures: number };

/**
 * 스킬별 두 기간 사용을 마무리한다. 세션 수·연 뒤 호출은 그 기간에 스킬을 한 번이라도 연 세션만 센다. 나머지 호출은 그
 * 세션들의 호출 합계에서 연 뒤 호출을 뺀 값이다. 최근 7일 연 세션은 연 뒤 오류가 많은 순으로 10개만 남긴다.
 */
function skillResult(aggs: [Map<string, SkillAgg>, Map<string, SkillAgg>], totals: [Map<string, CallTotals>, Map<string, CallTotals>]): ScanResult["skills"] {
  const sessions: Record<string, SkillSessionUsage[]> = {};
  const windows = aggs.map((byName, index) => {
    const out: Record<string, SkillWindowUsage> = {};
    for (const [name, agg] of byName) {
      const opened = [...agg.sessions].filter(([, row]) => row.opens > 0);
      if (!opened.length) continue;
      const usage: SkillWindowUsage = { ...agg.usage, sessions: opened.length, lastOpenedAt: new Date(agg.lastAt).toISOString() };
      for (const [path, row] of opened) {
        const total = totals[index].get(path) ?? { calls: 0, failures: 0 };
        usage.afterCalls += row.afterCalls;
        usage.afterFailures += row.afterFailures;
        usage.restCalls += Math.max(0, total.calls - row.afterCalls);
        usage.restFailures += Math.max(0, total.failures - row.afterFailures);
      }
      out[name] = usage;
      if (index === 0) {
        sessions[name] = opened
          .sort(([, a], [, b]) => b.afterFailures - a.afterFailures || b.opens - a.opens || b.lastAt - a.lastAt)
          .slice(0, EVIDENCE_LIMIT)
          .map(([path, row]) => ({
            sessionId: row.sessionId, sessionPath: path, opens: row.opens, afterCalls: row.afterCalls, afterFailures: row.afterFailures,
            lastOpenedAt: new Date(row.lastAt).toISOString(),
          }));
      }
    }
    return out;
  });
  return { windows: [windows[0], windows[1]], sessions };
}
