/**
 * 「안정 기준 대비」(2026-12-07 사용자 결정): 고정 기준판(기본 CUELO 0.10.446) 실행분으로 잰 기준선과 그 뒤 최근 실행을 견준다.
 * 기준 구간은 이 PC 배포 로그에서 기준판 리비전이 처음 `READY`된 시각부터 다른 리비전이 `READY`되거나 7일이 지날 때까지다.
 * 구간이 끝난 뒤 처음 만든 보고서가 값을 `cuelo-upkeep-baseline.json`에 한 번 고정하고, 그 뒤에는 재시작·업데이트·시간 경과로
 * 바뀌지 않는다. 기준을 바꾸는 것은 사용자가 고른 교체(`replaceBaseline`)뿐이며 이전 기준과 교체 사유를 이력에 남긴다.
 * 이 섹션은 관찰·보고용이다(`OBSERVE_ONLY_SECTIONS`). 지표 계산에 모델을 부르지 않고 보고서의 세션 스캔·원장 읽기를 그대로 쓴다.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { cpus, hostname } from "node:os";
import { join } from "node:path";
import { writePrivateFileAtomicSync } from "../atomic-file";
import { INCIDENT_FLOOR, MIN_SAMPLE, compare, worst } from "./criteria";
import type { DeployReady } from "../deployment-history";
import type { CiRun } from "./deploy";
import type { BlockerOutcomes, ReviewStats } from "./ledger-aggregate";
import { formatUpkeepValue, kstDateTime } from "./prompt";
import { FINALIZE_UNKNOWN_CHECKS, type FinalizeRun, type TokenTally, type WindowCounts } from "./sessions";
import type { UpkeepEvidence, UpkeepMetric, UpkeepSection, UpkeepStatus, UpkeepUnit } from "./types";

const DAY_MS = 86_400_000;
export const BASELINE_FILE = "cuelo-upkeep-baseline.json";
/** 기준 구간의 최대 길이. 기준판이 그보다 오래 돌면 처음 7일만 기준으로 쓴다. */
export const BASELINE_MAX_MS = 7 * DAY_MS;
/** 지표 정의 판. 정의를 바꾸면 올린다. 저장된 기준선의 판과 다르면 그 기준선 값은 「미측정(정의 바뀜)」이다. */
export const BASELINE_DEFINITION = "v1";
/** 모델 구성이 바뀌었다고 보는 응답 몫 차이(20%p). */
export const MODEL_SHIFT = 0.2;
const MAX_REASON = 300;

export interface BaselineChoice {
  version: string;
  privateSha: string;
  publicSha: string | null;
  chosenAt: string;
  reason: string;
}

export interface BaselineValue {
  value: number | null;
  sample: number;
  incidents?: number;
  note?: string;
  /** 게시 경과 시간: 같은 조건 묶음별 성공 실행의 중앙값 */
  groups?: Record<string, { medianMs: number; count: number }>;
}

export interface BaselineMix {
  host: string;
  cpus: number;
  /** 모델별 응답 몫(5% 이상만) */
  models: Record<string, number>;
  /** 사용자 요청 100건당 Maker 결과 수 */
  makersPer100: number | null;
}

export interface FrozenBaseline {
  from: string;
  to: string;
  end: "next-deploy" | "seven-days";
  frozenAt: string;
  definition: string;
  mix: BaselineMix;
  values: Record<string, BaselineValue>;
  /** 값을 잴 수 없었던 사유(기록 범위 밖 등). 있으면 모든 값이 null이다. */
  note?: string;
}

export interface BaselineRecord extends BaselineChoice {
  frozen?: FrozenBaseline;
}

export interface BaselineStore {
  current: BaselineRecord;
  history: { record: BaselineRecord; replacedAt: string; reason: string }[];
}

/** 사용자 선택(2026-12-07): 0.10.445는 라이브 50분 미만이라 바로 뒤 0.10.446(445 + OMP 코어 19.4.6)을 기준판으로 쓴다. */
export const DEFAULT_BASELINE: BaselineChoice = {
  version: "0.10.446",
  privateSha: "567f19e2f87d629ab0401525f78707dcde182c49",
  publicSha: "57306568e43ace5f4ad2ecdc3b0123aa417f91b0",
  chosenAt: "2026-12-06T15:50:00.000Z",
  reason: "사용자 선택: 0.10.445는 라이브가 50분 미만이라 0.10.446을 기준판으로 한다",
};

/** 파일이 없으면 기본 기준판(아직 고정 전)이다. 읽거나 해석하지 못하면 던진다(덮어쓰지 않게). */
export function readBaselineStore(agentDir: string): BaselineStore {
  let text: string;
  try {
    text = readFileSync(join(agentDir, BASELINE_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { current: { ...DEFAULT_BASELINE }, history: [] };
    throw error;
  }
  const parsed = JSON.parse(text) as BaselineStore;
  if (!parsed?.current || typeof parsed.current.privateSha !== "string" || typeof parsed.current.version !== "string" || !Array.isArray(parsed.history)) {
    throw new Error(`${BASELINE_FILE}의 모양을 읽을 수 없습니다.`);
  }
  return parsed;
}

function writeBaselineStore(agentDir: string, store: BaselineStore) {
  mkdirSync(agentDir, { recursive: true });
  writePrivateFileAtomicSync(join(agentDir, BASELINE_FILE), `${JSON.stringify(store, null, 2)}\n`);
}

const sameRevision = (a: string, b: string) => {
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
};

export type BaselinePlan = {
  record: BaselineRecord;
  /** 기준 구간. 이 PC에 기준판 실행 기록이 없으면 null */
  window: { from: number; to: number; end: FrozenBaseline["end"] } | null;
  /** 기준 구간이 끝났는가(고정할 수 있는가) */
  complete: boolean;
  /** 기준 구간 뒤 비교할 현재 구간(최근 7일 중 기준 구간과 겹치지 않는 부분). 기준 구간이 끝나지 않았으면 null */
  current: { from: number; to: number } | null;
};

/** 고정한 기준선은 저장한 구간을, 아니면 배포 로그로 구간을 정한다. */
export function planBaseline(record: BaselineRecord, ready: readonly DeployReady[], now: number): BaselinePlan {
  let window: BaselinePlan["window"] = null;
  if (record.frozen) {
    window = { from: Date.parse(record.frozen.from), to: Date.parse(record.frozen.to), end: record.frozen.end };
  } else {
    const start = ready.find((row) => sameRevision(row.revision, record.privateSha));
    if (start) {
      const next = ready.find((row) => row.at > start.at && !sameRevision(row.revision, record.privateSha));
      const limit = start.at + BASELINE_MAX_MS;
      window = next && next.at < limit ? { from: start.at, to: next.at, end: "next-deploy" } : { from: start.at, to: limit, end: "seven-days" };
    }
  }
  const complete = !!window && now >= window.to;
  const current = complete && window ? { from: Math.max(window.to, now - 7 * DAY_MS), to: now } : null;
  return { record, window, complete, current };
}

/** 한 구간의 측정 입력. 모두 보고서가 이미 읽은 값이다. */
export interface RangeInput {
  counts: WindowCounts;
  /** 구간 안에 도착한 Maker 결과 수 */
  makers: number;
  /** 원장 집계. 원장을 못 읽으면 null */
  review: ReviewStats | null;
  resolves: { count: number; failures: number } | null;
  /** 그 구간 리비전의 CI. 조회하지 못했으면 null */
  ci: CiRun[] | null;
}

const total = (t: TokenTally) => t.input + t.output + t.cacheRead + t.cacheWrite;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** 구간 하나의 값. 표본은 그 지표의 실제 단위(회차·호출·실행·요청)로 센다. 기록이 없으면 0이 아니라 null이다. */
export function measureRange(input: RangeInput): Record<string, BaselineValue> {
  const { counts, makers, review, resolves, ci } = input;
  const ratio = (incidents: number, sample: number): BaselineValue => ({ value: sample ? incidents / sample : null, sample, incidents });
  const runs = counts.finalizeRuns;
  const ended = runs.filter((run) => run.outcome === "ok" || run.outcome === "blocked" || run.outcome === "failed");
  const okRuns = runs.filter((run) => run.outcome === "ok");
  const groups: Record<string, { medianMs: number; count: number }> = {};
  // 검사 목록을 모르는 실행은 같은 묶음인지 알 수 없어 경과 시간 비교 묶음에 넣지 않는다(건수에는 남는다).
  for (const name of new Set(okRuns.map((run) => run.group).filter((name) => !name.endsWith(FINALIZE_UNKNOWN_CHECKS)))) {
    const ms = okRuns.filter((run) => run.group === name).map((run) => run.ms);
    groups[name] = { medianMs: median(ms), count: ms.length };
  }
  const outcomes = [...new Set(runs.map((run) => run.outcome))].map((o) => `${o} ${runs.filter((run) => run.outcome === o).length}`).join(", ");
  const tokens = (tally: TokenTally, sample: number): BaselineValue => ({
    // 요청은 있는데 토큰이 기록된 응답이 하나도 없으면 0이 아니라 미측정이다.
    value: tally.missing || !sample || !tally.requests ? null : total(tally) / sample,
    sample,
    note: `입력 ${tally.input}, 출력 ${tally.output}, 캐시 읽기 ${tally.cacheRead}, 캐시 쓰기 ${tally.cacheWrite} 토큰(응답 ${tally.requests}건)${tally.missing ? ". 토큰 필드가 빠진 응답이 있어 값을 내지 않습니다" : sample && !tally.requests ? ". 토큰이 기록된 응답이 없어 값을 내지 않습니다" : ""}`,
  });
  const requestMs = [...counts.requestMs].sort((a, b) => a - b);
  const allTokens = [counts.tokens.main, counts.tokens.child, counts.tokens.aux];
  const tokensMissing = allTokens.some((t) => t.missing);
  const seat = (outcomes: BlockerOutcomes | undefined, otherSeats: number): BaselineValue => {
    if (!outcomes) return { value: null, sample: 0 };
    const sample = outcomes.rejected + outcomes.upheld;
    return { value: sample ? outcomes.rejected / sample : null, sample, incidents: outcomes.rejected, note: `한계 ${outcomes.limit}, preexisting·platform ${outcomes.other}, 처리 기록 없음 ${outcomes.open}, 다른 검토 모델 지적 ${otherSeats}건(제외)` };
  };
  const fp = counts.firstPass, ph = counts.planHolds;
  const firstRounds = review ? review.code - review.repeat : 0;
  const failedCi = ci?.filter((run) => run.status === "completed" && run.conclusion !== "success").length ?? 0;
  return {
    ci: { value: ci ? failedCi : null, sample: ci?.length ?? 0, note: ci ? ci.map((run) => `${run.workflowName ?? "CI"} ${run.status ?? "?"}/${run.conclusion || "진행 중"}`).join(", ") || "실행 없음" : "조회 실패" },
    "finalize-blocked": { ...ratio(ended.filter((run) => run.outcome === "blocked").length, ended.length), note: `결과별 ${outcomes || "없음"}` },
    "xr-repeat": review ? ratio(review.repeat, review.code) : { value: null, sample: 0 },
    "xr-hold": review ? ratio(review.hold, review.code) : { value: null, sample: 0 },
    "xr-resolve-fail": resolves ? ratio(resolves.failures, resolves.count) : { value: null, sample: 0 },
    "xr-waivers": review ? { value: firstRounds ? (review.waivers / firstRounds) * 100 : null, sample: firstRounds, incidents: review.waivers } : { value: null, sample: 0 },
    "xr-latency": review?.reviewers
      ? { value: review.reviewers.medianMs, sample: review.reviewers.count, note: `p90 ${formatUpkeepValue("ms", review.reviewers.p90Ms)}` }
      : { value: null, sample: 0 },
    "xr-astra-reject": seat(review?.blockers.astra, review?.blockers.otherSeats ?? 0),
    "xr-opus-reject": seat(review?.blockers.opus, review?.blockers.otherSeats ?? 0),
    "terra-adopt": { value: fp.candidates ? fp.adopted / fp.candidates : null, sample: fp.candidates, incidents: fp.candidates - fp.adopted,
      note: `Terra 호출 ${fp.calls}건 중 후보 없음(NONE) ${fp.none}건, 파일을 가리지 못해 편집 여부만 본 후보 ${fp.byFallback}건, 답을 읽지 못한 호출 ${fp.unreadable}건(제외)` },
    "simplify-adopt": { value: ph.resubmitted ? ph.adopted / ph.resubmitted : null, sample: ph.resubmitted, incidents: ph.resubmitted - ph.adopted,
      note: `계획 보류 ${ph.holds}건 중 Simplify 없음 ${ph.noSimplify}건, Simplify가 있었지만 같은 세션에서 다시 발주하지 않음 ${ph.noResubmit}건(제외), 읽지 못함 ${ph.unreadable}건` },
    "finalize-time": { value: null, sample: okRuns.length, groups, note: `결과별 ${outcomes || "없음"}` },
    "tokens-main": tokens(counts.tokens.main, counts.turns),
    "tokens-child": tokens(counts.tokens.child, makers),
    "tokens-aux": tokens(counts.tokens.aux, counts.tokens.aux.requests),
    "request-time": requestMs.length
      ? { value: median(requestMs), sample: requestMs.length, note: `p90 ${formatUpkeepValue("ms", requestMs[Math.min(requestMs.length - 1, Math.ceil(0.9 * requestMs.length) - 1)]!)}` }
      : { value: null, sample: 0 },
    "tokens-request": {
      // 요청 수는 사람 세션 사용자 메시지 수(`turns`, tokens-main과 같은 분모)다. 요청이 없으면 값이 없고, 토큰이 0인 묶음은 0으로 더한다.
      value: tokensMissing || !counts.turns ? null : allTokens.reduce((sum, t) => sum + total(t), 0) / counts.turns,
      sample: counts.turns,
      note: `사람 세션 ${total(counts.tokens.main)}, 하위 세션 ${total(counts.tokens.child)}, 보조 호출 ${total(counts.tokens.aux)} 토큰${tokensMissing ? ". 토큰 필드가 빠진 응답이 있어 값을 내지 않습니다" : ""}`,
    },
  };
}

export function measureMix(counts: WindowCounts, makers: number): BaselineMix {
  const calls = Object.values(counts.models).reduce((n, row) => n + row.calls, 0);
  const models: Record<string, number> = {};
  for (const [name, row] of Object.entries(counts.models)) {
    const share = calls ? row.calls / calls : 0;
    if (share >= 0.05) models[name] = Math.round(share * 1000) / 1000;
  }
  return { host: hostname(), cpus: cpus().length, models, makersPer100: counts.turns ? (makers / counts.turns) * 100 : null };
}

type Area = "A" | "B" | "C" | "D";
type Def = { key: string; area: Area; label: string; unit: UpkeepUnit; sampleUnit: string; criterion: string; /** 나빠지는 방향. 기본은 값이 커질 때 */ direction?: "lower" };

/** 감시 지표(네 영역). 순서가 화면 순서다. */
export const BASELINE_METRICS: readonly Def[] = [
  { key: "ci", area: "A", label: "배포 리비전 CI 실패 (워크플로 수)", unit: "count", sampleUnit: "CI 실행",
    criterion: "지금 배포 리비전의 비공개·공개 CI 중 하나라도 실패하면 표본과 관계없이 문제. 조회 실패·진행 중·찾지 못함은 통과로 보지 않고 미측정" },
  { key: "finalize-blocked", area: "A", label: "게시 검사에서 막힌 비율 (게시 실행당)", unit: "ratio", sampleUnit: "끝난 게시 실행",
    criterion: "검토·slop 게이트에서 실행 전에 거절된 호출은 게시 실행으로 세지 않습니다. 기준선보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (두 구간 모두 20건 이상, 큰 쪽 막힘 5건 이상)" },
  { key: "xr-repeat", area: "B", label: "2회차 이상 코드 검토 비율 (코드 검토 회차당)", unit: "ratio", sampleUnit: "코드 검토 회차",
    criterion: "probe 판정·수정 확인·실패 재시도 회차는 뺍니다. 기준선보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (두 구간 모두 20회 이상, 큰 쪽 5회 이상)" },
  { key: "xr-hold", area: "B", label: "HOLD로 끝난 코드 검토 비율 (코드 검토 회차당)", unit: "ratio", sampleUnit: "코드 검토 회차",
    criterion: "기준선보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (두 구간 모두 20회 이상, 큰 쪽 HOLD 5회 이상)" },
  { key: "xr-resolve-fail", area: "B", label: "resolve 실패 비율 (resolve 호출당)", unit: "ratio", sampleUnit: "resolve 호출",
    criterion: "resolve 호출 단위이며 작업 실패율이 아닙니다. 기준선보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (두 구간 모두 20회 이상, 큰 쪽 실패 5회 이상)" },
  { key: "xr-waivers", area: "B", label: "예외 게시 (첫 회차 코드 검토 100건당)", unit: "count", sampleUnit: "첫 회차 코드 검토",
    criterion: "cross-review-waiver 행 수를 첫 회차 코드 검토 수로 나눕니다. 기준선보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (두 구간 모두 20건 이상, 큰 쪽 예외 5건 이상)" },
  { key: "xr-latency", area: "B", label: "검토자 응답 시간 중앙값 (검토자 응답당)", unit: "ms", sampleUnit: "검토자 응답",
    criterion: "검토자 한 명의 응답 시간이며 작업 완료 시간이 아닙니다. 기준선보다 50% 넘게 길면 주의, 2배 이상이면 문제 (두 구간 모두 20건 이상)" },
  { key: "xr-astra-reject", area: "B", label: "Astra 차단 지적 기각 비율 (처리된 차단 지적당)", unit: "ratio", sampleUnit: "처리된 차단 지적",
    criterion: "원장 cross-review 행의 blocker·major 지적(참고 표시 제외) 중 Astra(openai-codex/*astra*)가 낸 것. 체인 첫 검토 id와 지적 id로 묶고, 반려(refuted 또는 검토자 철회) ÷ (반려 + 인정(fixed 또는 검토자 확인))입니다. limit·preexisting·platform·미처리는 분모에서 빼고 설명에만 적습니다. resolve·철회가 기간 뒤에 와도 지적이 처음 나온 검토 시각으로 셉니다. 기각이 늘어난 것은 헛지적이 늘었다는 뜻일 수 있습니다. 기준선보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (두 구간 모두 20건 이상, 큰 쪽 기각 5건 이상)" },
  { key: "xr-opus-reject", area: "B", label: "Opus 차단 지적 기각 비율 (처리된 차단 지적당)", unit: "ratio", sampleUnit: "처리된 차단 지적",
    criterion: "위 Astra 행과 같은 정의로 Opus(anthropic/*opus*)가 낸 지적을 센다. 기준·판정은 위와 같습니다" },
  { key: "terra-adopt", area: "B", label: "Terra 1차 검토 후보 반영 비율 (후보가 나온 호출당, 추정)", unit: "ratio", sampleUnit: "후보가 나온 Terra 호출", direction: "lower",
    criterion: "추정치입니다. 질문에 First-pass review가 든 bash `consult`(모델 gpt-6.1-terra) 호출 중 답이 NONE이 아닌 것이 표본입니다. 같은 세션에서 다음 cross_review 호출(없으면 세션 끝) 전에 그 답이 지목한 파일을 edit·write·ast_edit로 고쳤으면 반영으로 봅니다(파일을 가려내지 못한 답은 어떤 편집이든 있으면 반영). 다른 세션(Maker)이나 bash로 고친 것은 보지 못합니다. 반영이 기준선보다 줄어 비율이 50% 넘게 낮아지면 주의, 절반 이하면 문제 (두 구간 모두 20건 이상, 큰 쪽 미반영 5건 이상)" },
  { key: "simplify-adopt", area: "B", label: "Neon Simplify 반영 비율 (Simplify 후보가 나온 보류당, 추정)", unit: "ratio", sampleUnit: "Simplify가 나온 발주 보류", direction: "lower",
    criterion: "추정치입니다. task 결과가 command-guard의 계획 보류(PlanGuard)이고 계획에 Simplify 줄이 있는 것 중, 같은 세션의 다음 task 호출이 그 PLAN_RECORD나 같은 TASK_TITLE로 다시 발주한 것이 표본입니다. 다시 발주한 브리프가 PLAN_RECORD 줄을 뺀 보류 때 브리프와 다르면 반영, 같으면 미반영입니다. 다시 발주하지 않은 보류와 Simplify가 없는 보류는 표본에서 빼고 설명에만 적습니다. 비율이 50% 넘게 낮아지면 주의, 절반 이하면 문제 (두 구간 모두 20건 이상, 큰 쪽 미반영 5건 이상)" },
  { key: "finalize-time", area: "C", label: "게시 경과 시간 중앙값 (같은 검사 묶음의 성공 실행)", unit: "ms", sampleUnit: "성공 게시 실행",
    criterion: "도구·로컬/원격·검사 목록이 같은 묶음끼리만 견주고, 병렬 검사 시간의 합이 아니라 작업 경과 시간을 씁니다. 실행 환경(PC·코어 수)이 다르면 미측정. 기준선보다 50% 넘게 길면 주의, 2배 이상이면 문제 (두 구간 모두 20건 이상)" },
  { key: "tokens-main", area: "D", label: "사람 세션 토큰 (사용자 요청당)", unit: "tokens", sampleUnit: "사용자 요청",
    criterion: "입력·출력·캐시 읽기·캐시 쓰기 합계. 구독·Hive 사용분도 숨기지 않습니다. 기준선보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (두 구간 모두 20건 이상). 모델·작업 구성이 바뀌었으면 주의까지만 냅니다" },
  { key: "request-time", area: "C", label: "요청 완료 시간 중앙값 (사용자 요청당)", unit: "ms", sampleUnit: "사용자 요청",
    criterion: "사람 세션에서 실제 사용자 요청(자동 재개·하네스 통지 등 자동 입력은 제외)을 받은 때부터 다음 실제 요청 전 마지막 어시스턴트 기록까지의 시간입니다. 응답이 하나도 없는 요청은 표본에서 뺍니다. 사용자가 시킨 일의 크기와 모델에 따라 크게 달라, 실행 환경(PC·코어 수)이 다르면 미측정이고 모델·작업 구성이 바뀌었으면 주의까지만 냅니다. 기준선보다 50% 넘게 길면 주의, 2배 이상이면 문제 (두 구간 모두 20건 이상)" },
  { key: "tokens-child", area: "D", label: "하위 세션 토큰 (Maker 결과당)", unit: "tokens", sampleUnit: "Maker 결과",
    criterion: "하위 세션 응답 전체를 도착한 Maker 결과 수로 나눈 값으로, 사용자 작업 하나당이 아닙니다. 기준·판정은 위와 같습니다" },
  { key: "tokens-aux", area: "D", label: "보조 호출 토큰 (보조 호출당)", unit: "tokens", sampleUnit: "보조 호출",
    criterion: "model_usage(번역·판정 등 보조 호출) 단위입니다. 기준·판정은 위와 같습니다" },
  { key: "tokens-request", area: "D", label: "요청당 전체 토큰 (사용자 요청당)", unit: "tokens", sampleUnit: "사용자 요청",
    criterion: "사람 세션·하위 세션·보조 호출 토큰 합계를 사람 세션 사용자 메시지 수(tokens-main과 같은 분모, 자동 입력 제외 없음)로 나눈 값입니다. 토큰 필드가 빠진 응답이 하나라도 있으면 미측정이고, 토큰이 기록되지 않은 묶음은 0으로 더합니다. 기준·판정은 위와 같습니다" },
];

export const baselineMetricId = (key: string) => `baseline:${key}`;

/** 구성 차이: 원인 후보로 표시하고, 토큰 지표는 주의까지만 낸다. */
export function mixDifferences(base: BaselineMix, now: BaselineMix): { conditions: string[]; workload: boolean; environment: boolean } {
  const conditions: string[] = [];
  const environment = base.host !== now.host || base.cpus !== now.cpus;
  if (environment) conditions.push(`실행 환경 다름: 기준 ${base.host}(${base.cpus}코어), 현재 ${now.host}(${now.cpus}코어)`);
  const names = new Set([...Object.keys(base.models), ...Object.keys(now.models)]);
  const shifts = [...names].map((name) => ({ name, before: base.models[name] ?? 0, after: now.models[name] ?? 0 }))
    .filter((row) => Math.abs(row.after - row.before) >= MODEL_SHIFT);
  if (shifts.length) conditions.push(`원인 후보 · 모델 구성 바뀜: ${shifts.map((row) => `${row.name} ${Math.round(row.before * 100)}%→${Math.round(row.after * 100)}%`).join(", ")}`);
  const a = base.makersPer100, b = now.makersPer100;
  const makerShift = a !== null && b !== null && (a === 0 ? b > 0 : b / a >= 1.5 || b / a <= 1 / 1.5);
  if (makerShift) conditions.push(`원인 후보 · 작업 구성 바뀜: 사용자 요청 100건당 Maker 결과 ${a!.toFixed(1)}→${b!.toFixed(1)}`);
  return { conditions, workload: shifts.length > 0 || makerShift, environment };
}

export type BaselineContext = {
  plan: BaselinePlan;
  /** 기준 구간 값(고정 전이면 지금까지 모은 잠정 값) */
  base: { values: Record<string, BaselineValue>; mix: BaselineMix } | null;
  /** 현재 구간 값. 기준 구간이 끝나지 않았으면 null */
  current: { values: Record<string, BaselineValue>; mix: BaselineMix; runs: FinalizeRun[] } | null;
  /** 지금 배포 리비전의 CI(A 영역 CI 행은 기준 구간 끝과 관계없이 지금 상태를 본다) */
  deployedCi: CiRun[] | null;
  currentVersion: string;
  /** 2회차 이상·HOLD 검토 근거 */
  reviewExamples: UpkeepEvidence[];
  warnings: string[];
};

function ciStatus(ci: CiRun[] | null): { status: UpkeepStatus; note: string } {
  if (!ci) return { status: "unknown", note: "CI를 조회하지 못해 미측정입니다." };
  if (ci.some((run) => run.status === "completed" && run.conclusion !== "success")) return { status: "problem", note: "실패한 CI가 있습니다." };
  if (ci.some((run) => run.status !== "completed")) return { status: "unknown", note: "진행 중인 CI가 있어 아직 판정하지 않습니다." };
  const names = new Set(ci.map((run) => run.workflowName));
  if (!names.has("비공개 CI") || !names.has("공개 CI")) return { status: "unknown", note: `${!names.has("비공개 CI") ? "비공개" : "공개"} CI 실행을 찾지 못해 통과로 보지 않습니다.` };
  return { status: "ok", note: "비공개·공개 CI가 모두 성공했습니다." };
}

/** 「안정 기준 대비」 섹션. 판정은 행마다 따로 내고 단일 종합 점수는 만들지 않는다. */
export function baselineSection(ctx: BaselineContext): UpkeepSection {
  const { plan, base, current } = ctx;
  const record = plan.record;
  const frozen = record.frozen;
  const fmt = (ms: number) => kstDateTime(new Date(ms).toISOString());
  const windows = plan.window
    ? `기준 ${fmt(plan.window.from)}~${fmt(plan.window.to)}${plan.window.end === "next-deploy" ? "(다음 배포까지)" : "(7일)"}${plan.current ? ` · 현재 ${fmt(plan.current.from)}~${fmt(plan.current.to)}` : ""}`
    : "기준 구간 없음";
  const defChanged = frozen && frozen.definition !== BASELINE_DEFINITION;
  const mix = base && current ? mixDifferences(base.mix, current.mix) : { conditions: [], workload: false, environment: false };
  const metrics = BASELINE_METRICS.map((def): UpkeepMetric => {
    const id = baselineMetricId(def.key);
    const b = base?.values[def.key];
    const c = current?.values[def.key];
    const notes: string[] = [];
    const conditions = [`기준판 ${record.version} (비공개 ${record.privateSha.slice(0, 8)}${record.publicSha ? `, 공개 ${record.publicSha.slice(0, 8)}` : ""})`, ...mix.conditions];
    let status: UpkeepStatus = "unknown";
    let cur = c?.value ?? null;
    let prev = b?.value ?? null;
    let sample: [number, number] = [c?.sample ?? 0, b?.sample ?? 0];
    const evidence: UpkeepEvidence[] = [];
    if (def.key === "ci") {
      // 지금 배포 리비전의 CI는 기준 구간이 끝나기 전에도 본다. 확정된 실패는 표본과 관계없이 문제다.
      const now = ciStatus(ctx.deployedCi);
      status = now.status;
      cur = ctx.deployedCi ? ctx.deployedCi.filter((run) => run.status === "completed" && run.conclusion !== "success").length : null;
      sample = [ctx.deployedCi?.length ?? 0, b?.sample ?? 0];
      notes.push(now.note);
      // 기준판 CI는 기준선을 고정할 때 한 번 조회한다. 그 전에는 적지 않는다.
      if (frozen && b?.note) notes.push(`기준판 CI: ${b.note}.`);
      for (const run of ctx.deployedCi ?? []) evidence.push({ label: `${run.workflowName ?? "CI"} ${run.status ?? "?"}/${run.conclusion || "진행 중"} · ${run.headSha?.slice(0, 12) ?? ""}`, ...(run.createdAt ? { timestamp: run.createdAt } : {}) });
    } else if (!plan.window) {
      notes.push("이 PC 배포 기록(READY)에 기준판 리비전이 없어 기준선을 만들 수 없습니다(미측정).");
    } else if (defChanged) {
      notes.push(`지표 정의가 바뀌어(${frozen!.definition}→${BASELINE_DEFINITION}) 기준선과 견줄 수 없습니다(미측정).`);
    } else if (frozen?.note) {
      notes.push(`기준선을 잴 수 없었습니다: ${frozen.note}`);
    } else if (base && !b) {
      // 이 행은 기준선을 고정한 뒤에 생겨 기준값이 없다. 기준선 파일을 고치지 않고 현재 값만 보인다.
      notes.push("기준선 고정 때 없던 행이라 기준값이 없습니다(미측정). 현재 값만 보입니다.");
      if (c?.note) notes.push(`현재: ${c.note}.`);
    } else if (!plan.complete) {
      notes.push(`기준선 수집 중입니다(기준 구간이 ${fmt(plan.window.to)}에 끝납니다). 지금까지 기준 ${def.sampleUnit} ${b?.sample ?? 0}건.`);
    } else if (def.key === "finalize-time") {
      // 같은 묶음끼리만 견준다. 두 구간 모두에 있는 묶음 중 표본이 가장 많은 것을 고른다.
      const pick = Object.keys(b?.groups ?? {}).filter((name) => c?.groups?.[name] && !name.endsWith(FINALIZE_UNKNOWN_CHECKS))
        .sort((x, y) => Math.min(c!.groups![y]!.count, b!.groups![y]!.count) - Math.min(c!.groups![x]!.count, b!.groups![x]!.count))[0];
      if (mix.environment) notes.push("실행 환경이 달라 게시 시간을 견주지 않습니다(미측정).");
      else if (!pick) notes.push("두 구간에 같은 검사 묶음의 성공 실행이 없어 견주지 않습니다(미측정).");
      else {
        cur = c!.groups![pick]!.medianMs;
        prev = b!.groups![pick]!.medianMs;
        sample = [c!.groups![pick]!.count, b!.groups![pick]!.count];
        conditions.push(`비교 묶음: ${pick}`);
        status = compare(cur, prev, sample[0], sample[1]);
      }
      if (c?.note) notes.push(`현재 구간 게시 ${c.note}, 기준 구간 ${b?.note ?? "기록 없음"}. 실패·취소·시간 초과는 경과 시간에서 빼고 건수로만 보입니다.`);
      notes.push("wait로 회수한 게시 결과는 경과 시간이 기록되지 않아 빠집니다.");
      for (const run of (current?.runs ?? []).filter((r) => r.outcome !== "ok" || r.group === pick).sort((x, y) => y.ms - x.ms).slice(0, 5)) {
        evidence.push({ label: `${run.tool} ${run.outcome} ${formatUpkeepValue("ms", run.ms)} · ${run.group}`, ...(run.sessionId ? { sessionId: run.sessionId } : {}), ...(run.sessionPath ? { sessionPath: run.sessionPath } : {}), timestamp: new Date(run.at).toISOString() });
      }
    } else {
      const incidents = b?.incidents !== undefined && c?.incidents !== undefined ? [c.incidents, b.incidents] as const : undefined;
      status = compare(cur, prev, sample[0], sample[1], def.direction ?? "higher", incidents);
      if (prev === null || sample[1] < MIN_SAMPLE) notes.push(`기준선 부족: 기준 ${def.sampleUnit} ${sample[1]}건 (최소 ${MIN_SAMPLE}건).`);
      else if (cur === null || sample[0] < MIN_SAMPLE) notes.push(`현재 표본 부족: ${def.sampleUnit} ${sample[0]}건 (최소 ${MIN_SAMPLE}건).`);
      else if (incidents && Math.max(...incidents) < INCIDENT_FLOOR) notes.push(`두 구간 중 큰 쪽 사건이 ${INCIDENT_FLOOR}건 미만이라 정상으로 둡니다.`);
      // 모델·작업 구성이 바뀌었으면 토큰 증가를 곧바로 하네스 결함으로 단정하지 않는다.
      if (def.key === "request-time" && mix.environment) {
        status = "unknown";
        notes.push("실행 환경이 달라 요청 완료 시간을 견주지 않습니다(미측정).");
      }
      if ((def.area === "D" || def.key === "request-time") && mix.workload && status === "problem") {
        status = "watch";
        notes.push("모델·작업 구성이 바뀌어 문제 대신 주의로 둡니다. 비교 조건의 원인 후보를 먼저 보세요.");
      }
      if (c?.note) notes.push(`현재: ${c.note}.`);
      if (b?.note) notes.push(`기준: ${b.note}.`);
      if (def.key.startsWith("xr-") && !def.key.endsWith("-reject")) evidence.push(...ctx.reviewExamples);
    }
    return {
      id,
      criterionId: `${id}-${BASELINE_DEFINITION}`,
      label: `[${def.area}] ${def.label}`,
      unit: def.unit,
      current: cur,
      previous: prev,
      status,
      criterion: def.criterion,
      note: notes.join(" "),
      evidence: evidence.slice(0, 10),
      baseline: { version: record.version, currentVersion: ctx.currentVersion, sample, sampleUnit: def.sampleUnit, windows, conditions },
    };
  });
  const warnings = [...ctx.warnings];
  if (!frozen && plan.complete) warnings.push("기준 구간은 끝났지만 이번 보고서에서 기준선을 고정하지 못했습니다(읽지 못한 자료가 있음). 다음 보고서에서 다시 시도합니다.");
  return { id: "baseline", title: "안정 기준 대비", status: worst(metrics.map((m) => m.status)), summary: "", metrics, warnings };
}

/**
 * 기준 구간이 끝났고 아직 고정하지 않았으면 고정해 저장한다. 저장 직전 파일을 다시 읽어, 그사이 기준이 교체됐거나 이미 고정됐으면
 * 쓰지 않는다. 고정한 기록을 돌려준다(쓰지 않았으면 null).
 */
export function freezeBaseline(agentDir: string, plan: BaselinePlan, values: Record<string, BaselineValue> | null, mix: BaselineMix, now: number, note?: string): BaselineRecord | null {
  if (!plan.window || !plan.complete || plan.record.frozen) return null;
  const store = readBaselineStore(agentDir);
  if (store.current.frozen || store.current.privateSha !== plan.record.privateSha) return null;
  const frozen: FrozenBaseline = {
    from: new Date(plan.window.from).toISOString(),
    to: new Date(plan.window.to).toISOString(),
    end: plan.window.end,
    frozenAt: new Date(now).toISOString(),
    definition: BASELINE_DEFINITION,
    mix,
    values: values ?? {},
    ...(note ? { note } : {}),
  };
  const record = { ...store.current, frozen };
  writeBaselineStore(agentDir, { ...store, current: record });
  return record;
}

/** 사용자가 고른 기준 교체. 이전 기준(고정 값 포함)과 사유를 이력에 남긴다. 새 리비전은 이 PC 배포 기록에 있어야 한다. */
export function replaceBaseline(agentDir: string, choice: { version: string; privateSha: string; publicSha: string | null; reason: string }, ready: readonly DeployReady[], now: Date): BaselineStore {
  const reason = choice.reason.trim();
  if (!reason || reason.length > MAX_REASON) throw new Error(`교체 사유는 1~${MAX_REASON}자여야 합니다.`);
  if (!/^[a-f0-9]{7,40}$/i.test(choice.privateSha) || !ready.some((row) => sameRevision(row.revision, choice.privateSha))) {
    throw new Error("새 기준 리비전이 이 PC 배포 기록(READY)에 없습니다.");
  }
  const store = readBaselineStore(agentDir);
  if (sameRevision(store.current.privateSha, choice.privateSha)) throw new Error("이미 그 리비전이 기준판입니다.");
  const next: BaselineStore = {
    current: { version: choice.version, privateSha: choice.privateSha.toLowerCase(), publicSha: choice.publicSha, chosenAt: now.toISOString(), reason },
    history: [...store.history, { record: store.current, replacedAt: now.toISOString(), reason }],
  };
  writeBaselineStore(agentDir, next);
  return next;
}
