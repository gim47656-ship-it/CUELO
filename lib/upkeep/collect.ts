/**
 * 보수 대시보드 보고서 조립. 세션 스캔·HANDOFF·배포 기록을 읽어 `UpkeepReport`를 만든다.
 * 결과는 5분 동안 globalThis에 두고, 동시에 들어온 요청은 진행 중인 스캔 하나를 함께 기다린다.
 * 「고침 표시」(`./fixes`)가 최근 7일 안에 있는 지표는 표시 뒤 기록만으로 다시 판정한다. 쓰는 파일은 창 밖으로 밀린
 * 고침 표시를 지우는 그 파일 하나뿐이다.
 */
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { getAgentDir, getSessionsDir } from "@oh-my-pi/pi-utils";
import {
  CACHE_WRITE_FLOOR, CI_STALE_MS, COMPLAINT_COUNT_FLOOR, COMPLAINT_MAX_CHARS, COST_CRITERION, COST_FLOOR_USD, COST_TOP, COUNT_FLOOR, EARLY_EXIT_REPORT_COUNT, GENERIC_CRITERION,
  FIX_OBSERVE_MS, MIN_SAMPLE, OVERDUE_PROBLEM, OVERDUE_WATCH, SLOW_GAP_MS, SLOW_GAP_P90_FLOOR_MS, STALE_WORKTREE_MS, TRANSLATION_CACHE_BASELINE, TRANSLATION_CACHE_BEFORE, compare, perTurns, worst,
  INCIDENT_FLOOR, MODEL_COST_FLOOR_USD, NUDGE_WATCH_PER_100, NUDGE_PROBLEM_PER_100,
  REWRITE_WATCH_SHARE, REWRITE_PROBLEM_SHARE, REWRITE_WATCH_USD, REWRITE_PROBLEM_USD, criterionIdForMetric,
} from "./criteria";
import { ciForRevision, deployCutovers, inspectDeploy, type DeployState } from "./deploy";
import { activeCheckMarks, precisionByRule, type CheckMark } from "./checks";
import { activeFixMarks, isFixableMetricId } from "./fixes";
import { baselineSection, freezeBaseline, measureMix, measureRange, planBaseline, readBaselineStore, type BaselineContext, type BaselineRecord } from "./baseline";
import { collectLedgerRanges } from "./ledger-aggregate";
import { readHandoffs } from "./handoff";
import {
  REWRITE_CAUSES, REWRITE_CAUSE_LABELS, maskSecrets, scanSessions,
  type MakerResult, type ModelLoad, type ScanResult, type SessionCost, type UsageTotal, type WindowCounts,
} from "./sessions";
import { kstDateTime } from "./prompt";
import { collectTaskCost, type TaskCostResult } from "./task-cost";
import { buildSkillUsage, installedSkills, type InstalledSkill, type SkillUsageRow } from "./skill-usage";
import { inspectWorkspace, type WorkspaceLeftovers } from "./workspace";
import { OBSERVE_ONLY_SECTIONS, type UpkeepBreakdown, type UpkeepDueItem, type UpkeepEvidence, type UpkeepMetric, type UpkeepReport, type UpkeepSection, type UpkeepStatus } from "./types";
import type { LeftoverReview } from "../session-worktree/leftovers";
import type { StaleAutoWorktree } from "../session-worktree/maintenance";
import { inspectRecordedStaleWorktrees } from "../session-worktree/runtime";
import { UPKEEP_TEXT } from "../../components/upkeep/text";

const DAY_MS = 86_400_000;
const CACHE_TTL_MS = 300_000;

type Cache = { report?: UpkeepReport; expires?: number; pending?: Promise<UpkeepReport> };
const cache = ((globalThis as typeof globalThis & { __cueloUpkeepCache?: Cache }).__cueloUpkeepCache ??= {});

export function collectUpkeep(refresh = false): Promise<UpkeepReport> {
  if (cache.pending) return cache.pending;
  if (!refresh && cache.report && (cache.expires ?? 0) > Date.now()) return Promise.resolve(cache.report);
  const pending = buildReport()
    .then((report) => {
      cache.report = report;
      cache.expires = Date.now() + CACHE_TTL_MS;
      return report;
    })
    .finally(() => {
      delete cache.pending;
    });
  cache.pending = pending;
  return pending;
}

/**
 * 고침 표시를 바꾼 뒤의 보고서. 진행 중인 스캔은 바꾸기 전 표시를 읽었을 수 있으므로 그 스캔이 끝난 뒤 새로 만든다.
 * 그사이 다른 요청이 시작한 스캔은 바뀐 표시를 읽으므로 그대로 함께 기다린다.
 */
export async function refreshUpkeepAfterMarkChange(): Promise<UpkeepReport> {
  await cache.pending?.catch(() => undefined);
  return collectUpkeep(true);
}

/** 작업 프롬프트로 새 세션을 열 CUELO 저장소. HANDOFF가 있어야 점검 기한도 읽을 수 있다. */
export function findRepo(): string | null {
  const preferred = join(homedir(), "src/CUELO-private");
  if (existsSync(join(preferred, ".git")) && existsSync(join(preferred, "HANDOFF.md"))) return preferred;
  return existsSync(join(process.cwd(), "HANDOFF.md")) ? process.cwd() : null;
}

/** 지금 이 서버가 실행 중인 CUELO 버전(실행 사본의 package.json). 읽지 못하면 「미확인」. */
function runningVersion(): string {
  try {
    const version = (JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : "미확인";
  } catch {
    return "미확인";
  }
}

function metric(
  id: string,
  label: string,
  unit: UpkeepMetric["unit"],
  current: number | null,
  previous: number | null,
  status: UpkeepStatus,
  criterion = GENERIC_CRITERION,
): UpkeepMetric {
  return { id, criterionId: criterionIdForMetric(id), label, unit, current, previous, status, criterion, evidence: [] };
}

function section(id: UpkeepSection["id"], title: string, metrics: UpkeepMetric[], warnings: string[] = [], items?: UpkeepDueItem[]): UpkeepSection {
  return { id, title, status: worst(metrics.map((m) => m.status)), summary: "", metrics, warnings, ...(items ? { items } : {}) };
}

function findHandoff(items: UpkeepDueItem[], titlePrefix: string) {
  return items.find((item) => item.ref.title.startsWith(titlePrefix))?.ref;
}

/** 비용 상위 세션. 시각은 그 세션이 이 키로 처음·마지막 사용한 때라, 고침 표시와 견주어 화면·프롬프트에 「고침 전」이 붙는다. */
function sessionRows(rows: SessionCost[] | undefined, label = "세션 비용"): UpkeepEvidence[] {
  return (rows ?? []).map((row) => ({
    label: `${label} $${row.cost.toFixed(2)}`,
    sessionId: row.sessionId,
    sessionPath: row.sessionPath,
    ...(row.lastAt === undefined ? {} : { timestamp: new Date(row.lastAt).toISOString() }),
    ...(row.firstAt === undefined || row.firstAt === row.lastAt ? {} : { since: new Date(row.firstAt).toISOString() }),
  }));
}

/**
 * 건수 지표: 사용자 요청 100건당으로 비교하고 원 건수는 note에 남긴다. 두 기간 중 큰 쪽 원 건수가 `floor`(기본 COUNT_FLOOR)
 * 미만이면 배수가 커 보여도 판정하지 않는다(2026-11-06 사용자 결정).
 */
function perTurnMetric(id: string, label: string, scan: ScanResult, pick: (w: ScanResult["windows"][0]) => number, floor = COUNT_FLOOR): UpkeepMetric {
  const [a, b] = scan.windows;
  const status = compare(perTurns(pick(a), a.turns), perTurns(pick(b), b.turns), a.turns, b.turns);
  const belowFloor = status !== "unknown" && Math.max(pick(a), pick(b)) < floor;
  const m = metric(id, `${label} (요청 100건당)`, "count", perTurns(pick(a), a.turns), perTurns(pick(b), b.turns), belowFloor ? "ok" : status,
    `${GENERIC_CRITERION}. 두 기간 중 큰 쪽 원 건수가 ${floor}건 이상일 때만 판정합니다`);
  m.note = `원 건수 ${pick(a)} / ${pick(b)}, 사용자 요청 ${a.turns} / ${b.turns}건`;
  if (belowFloor) m.note += `. 두 기간 모두 원 건수가 ${floor}건 미만이라 판정하지 않습니다`;
  m.evidence = scan.evidence[id] ?? [];
  if (id !== "todo-nudges") resetQuietEvent(m, scan, pick, (w) => w.turns);
  return m;
}

/** Quiet recent activity clears event alarms, not weekly budget alarms. */
function resetQuietEvent(m: UpkeepMetric, scan: ScanResult, incidents: (w: WindowCounts) => number, opportunities: (w: WindowCounts) => number) {
  const recent = scan.recent;
  if ((m.status !== "watch" && m.status !== "problem") || !recent || scan.warnings?.length
    || opportunities(recent) < MIN_SAMPLE || incidents(recent) !== 0) return;
  m.status = "ok";
  m.note = `${m.note ?? ""} 최근 48시간 ${opportunities(recent)}건 중 사건 0건으로 경보를 해제했습니다. 주간 수치는 그대로 유지합니다.`;
}

function nudgeMetric(scan: ScanResult): UpkeepMetric {
  const m = perTurnMetric("todo-nudges", "할 일 갱신 알림", scan, (w) => w.nudges);
  const a = scan.windows[0];
  const budget = a.turns < MIN_SAMPLE || m.current === null ? "unknown"
    : m.current >= NUDGE_PROBLEM_PER_100 ? "problem" : m.current >= NUDGE_WATCH_PER_100 ? "watch" : "ok";
  adoptWorse(m, budget, "주간 예산");
  m.criterion += `. 최근 7일 사용자 요청 ${MIN_SAMPLE}건 이상일 때 요청 100건당 알림 ${NUDGE_WATCH_PER_100}회 이상이면 주의, ${NUDGE_PROBLEM_PER_100}회 이상이면 문제`;
  return m;
}

/**
 * 압축은 요청 하나에 맡긴 일의 크기에 따라 사용자 요청당 값이 크게 흔들려 모델 요청 1000건당으로 비교한다(2026-11-03
 * 사용자 결정: 압축 82/84건이 그대로인데 사용자 요청이 1064→660건으로 줄어 「주의」가 났다). 분자에 Maker 압축이 들어가므로
 * 분모도 Maker 요청을 포함한다.
 */
function compactionMetric(scan: ScanResult): UpkeepMetric {
  const [a, b] = scan.windows;
  const per = (w: WindowCounts) => (w.requests ? (w.compactions / w.requests) * 1000 : null);
  const m = metric("compactions", "컨텍스트 압축 (모델 요청 1000건당)", "count", per(a), per(b), compare(per(a), per(b), a.requests, b.requests, "higher", [a.compactions, b.compactions]));
  m.note = `원 건수 ${a.compactions} / ${b.compactions}, 모델 요청 ${a.requests} / ${b.requests}건(Maker 포함), 사용자 요청 ${a.turns} / ${b.turns}건`;
  m.evidence = scan.evidence.compactions ?? [];
  resetQuietEvent(m, scan, (w) => w.compactions, (w) => w.requests);
  const rows = modelRows(scan, (load) => load.requests + load.compactions, (now, before) => [
    `${count(now.requests)} / ${count(before.requests)}`, `${now.compactions} / ${before.compactions}`,
    `${rate(now.compactions, now.requests, 1000)} / ${rate(before.compactions, before.requests, 1000)}`,
  ]);
  if (rows.length) m.breakdown = { title: UPKEEP_TEXT.compactionTable.title, columns: UPKEEP_TEXT.compactionTable.columns, rows };
  return m;
}

/** 모델별 표에 보일 행 수. 나머지는 표본이 작아 뺀다. */
const MODEL_ROWS = 8;
const NO_LOAD: ModelLoad = { requests: 0, compactions: 0, results: 0, chars: 0, batches: 0, largeBatches: 0 };
const count = (value: number) => value.toLocaleString("ko-KR");
const rate = (part: number, whole: number, per: number) => (whole ? ((part / whole) * per).toFixed(1) : "—");

function modelRows(scan: ScanResult, size: (load: ModelLoad) => number, cells: (now: ModelLoad, before: ModelLoad) => string[]) {
  const [a, b] = scan.windows;
  return Object.entries(a.load ?? {}).filter(([, load]) => size(load) > 0).sort(([, x], [, y]) => size(y) - size(x)).slice(0, MODEL_ROWS)
    .map(([label, load]) => ({ label, cells: cells(load, b.load?.[label] ?? NO_LOAD) }));
}

/** 압축을 앞당기는 도구 출력량. 압축 행의 원인을 가를 때 보는 값이라 판정하지 않는다. */
function toolOutputMetric(scan: ScanResult): UpkeepMetric {
  const text = UPKEEP_TEXT.toolOutput;
  const total = (w: WindowCounts) => Object.values(w.load ?? {}).reduce((sum, load) => ({
    ...sum, results: sum.results + load.results, chars: sum.chars + load.chars, batches: sum.batches + load.batches, largeBatches: sum.largeBatches + load.largeBatches,
  }), NO_LOAD);
  const a = total(scan.windows[0]), b = total(scan.windows[1]);
  const share = (load: ModelLoad) => (load.batches ? load.largeBatches / load.batches : null);
  const average = (load: ModelLoad) => (load.results ? count(Math.round(load.chars / load.results)) : "—");
  const m = metric("tool-output-volume", text.label, "ratio", share(a), share(b), "ok", text.criterion);
  m.note = text.note(average(a), average(b), a.largeBatches, b.largeBatches, a.batches, b.batches);
  const rows = modelRows(scan, (load) => load.results, (now, before) => [
    `${count(now.results)} / ${count(before.results)}`, `${average(now)} / ${average(before)}`, `${percent(share(now))} / ${percent(share(before))}`,
  ]);
  if (rows.length) m.breakdown = { title: text.table, columns: text.columns, rows };
  return m;
}

type LedgerRow = {
  type?: string;
  ts?: string;
  name?: string;
  assignmentId?: string;
  attemptId?: string;
  agentId?: string;
  sessionId?: string;
  chosenModel?: string;
  verdict?: string;
  reason?: unknown;
};
const UNKNOWN_MODEL = "모델 미확인";

// 메모용 추정치다. 실행이 중단됐어도 구현 결함을 고친 기록이 명확하면 구현에 한 번만 센다.
function reworkReason(reason: unknown): "implementation" | "execution" | "unknown" {
  if (typeof reason !== "string") return "unknown";
  const defect = /\b(?:regressed|regression|bug|defect|incorrect (?:result|output|logic)|(?:change|implementation|code) (?:loses|breaks|omits)|missing requirement)\b|회귀|버그|(?:구현|코드|로직|계산)\s*(?:결함|오류|누락)|요구사항\s*누락/i;
  const execution = /\b(?:eacces|permission denied|timed? out|timeout|shutdown|delivery failure|handoff|failed to (?:deliver|apply|merge)|ended without code|transfer requires integration)\b|시간\s*초과|타임아웃|권한\s*거부|(?:실행|세션|작업)\s*(?:중단|종료)|(?:인계|전달|병합)\s*실패/i;
  const corrected = /\b(?:corrected|fixed)\b[^.!?\n]{0,80}\b(?:loss|bug|defect|regression)\b|(?:버그|결함|회귀).{0,30}수정/i;
  if (/\b(?:possibly|unclear|maybe|no|not a) (?:implementation )?(?:bug|defect|regression|timeout)\b|(?:버그|결함|회귀|시간 초과)\s*(?:아님|없음|의심)/i.test(reason)) return "unknown";
  if (corrected.test(reason)) return "implementation";
  const implementation = defect.test(reason);
  const runtime = execution.test(reason);
  if (implementation === runtime) return "unknown";
  return implementation ? "implementation" : "execution";
}

/** `openai-codex/gpt-6.1-sol:auto` → `gpt-6.1-sol` */
function shortModel(selector: string): string {
  return selector.split("/").at(-1)?.split(":")[0] ?? selector;
}

/**
 * Maker 원장 지표 둘. 조기 종료는 `partial`로 끝난 결과를 모델별로 센다(HANDOFF 「기본 Maker 관찰」). 부모가 IRC로 턴 종료를
 * 지시한 뒤 낸 partial은 Maker가 스스로 멈춘 것이 아니라 중간 handoff라 세지 않는다(2026-12-02 사용자 결정).
 * `partial`은 원장에 남지 않아 부모 세션의 결과 알림(`async-result`)에서 읽는다. 짧게 끝난 정상 결과
 * (읽기 전용 일괄 작업 등)가 많아 경과 시간은 판정에 쓰지 않는다. 모델은 원장 발주 행의 chosenModel이며
 * assignmentId는 `<세션>#<호출>#<순번>` 꼴이다. 판정 비율은 시도(attemptId)마다 마지막 판정만 세어 rework의 몫을 본다.
 * held는 검증을 마치지 못한 판정이라 분자와 분모, 표본 수에서 모두 뺀다(2026-11-11 사용자 결정: 11-11 held 5건이
 * 모두 재시작·실패한 업데이트·지시 변경·소유 중복이었다). 발주 추천 통계(routing-ledger의 `decided`)와 같은 분모다.
 * `period`는 최근 7일 안에서 셀 시각(고침 표시 전·후)과 메모에 적을 그 기간 이름이다.
 */
export async function makerMetrics(
  agentDir: string,
  now: number,
  handoffs: UpkeepDueItem[],
  makerResults: MakerResult[],
  period: { includes: (time: number) => boolean; label: string } = { includes: () => true, label: "최근 7일" },
): Promise<{ exits: UpkeepMetric; verdicts: UpkeepMetric; warning?: string; samples: { exits: number; verdicts: number } }> {
  const m = metric("maker-early-exits", "Maker partial 종료", "count", null, null, "unknown",
    `partial로 끝난 Maker 결과가 한 모델에서 ${EARLY_EXIT_REPORT_COUNT}회 이상이거나, 결과 대비 비율이 직전보다 50% 넘게 늘면 주의. 비율은 두 기간 중 큰 쪽 partial이 ${INCIDENT_FLOOR}건 이상일 때만 판정합니다`);
  const verdicts = metric("maker-verdicts", "Maker 판정 중 rework 비율", "ratio", null, null, "unknown",
    `시도마다 마지막 판정 중 rework의 비율이 직전 7일보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (held를 뺀 판정이 두 기간 모두 20건 이상일 때). 두 기간 중 큰 쪽 rework가 ${INCIDENT_FLOOR}건 이상일 때만 판정합니다`);
  m.handoff = handoffs.find((x) => x.ref.title.includes("기본 Maker 관찰"))?.ref;
  let text: string;
  try {
    text = await readFile(join(agentDir, "routing-ledger.jsonl"), "utf8");
  } catch {
    return { exits: m, verdicts, warning: "Maker 원장을 읽을 수 없습니다.", samples: { exits: 0, verdicts: 0 } };
  }
  const windowOf = (ts: string | undefined) => {
    const time = Date.parse(ts ?? "");
    if (!Number.isFinite(time) || time > now || time < now - 14 * DAY_MS) return null;
    if (time < now - 7 * DAY_MS) return 1;
    return period.includes(time) ? 0 : null;
  };
  // 원장은 한 번만 훑고, 줄마다 모양을 확인해 이상한 행 하나가 보고서 전체를 멈추지 않게 한다.
  const modelByName: Record<string, string> = {};
  let parsed = 0;
  const latest = new Map<string, { time: number; verdict: string; reason: ReturnType<typeof reworkReason>; evidence: UpkeepEvidence }>();
  let lastYield = performance.now();
  for (const line of text.split("\n")) {
    if (performance.now() - lastYield >= 8) {
      await yieldEventLoop();
      lastYield = performance.now();
    }
    let r: LedgerRow;
    try {
      r = JSON.parse(line);
    } catch {
      continue; // 빈 줄·깨진 줄은 건너뛴다.
    }
    if (!r || typeof r !== "object") continue;
    parsed++;
    if (r.type === "dispatch" && typeof r.assignmentId === "string" && typeof r.chosenModel === "string" && typeof r.name === "string") {
      modelByName[`${r.assignmentId.split("#")[0]}#${r.name}`] = shortModel(r.chosenModel);
    } else if (r.type === "verdict" && typeof r.verdict === "string" && typeof r.ts === "string") {
      const time = Date.parse(r.ts);
      const attempt = r.attemptId ?? r.assignmentId;
      // 기간 밖 판정은 고르기 전에 뺀다. 고침 전 집계는 표시 뒤에 다시 받은 판정이 아니라 표시 전에 서 있던 판정을 센다.
      if (attempt && Number.isFinite(time) && windowOf(r.ts) !== null && time >= (latest.get(attempt)?.time ?? -Infinity)) {
        latest.set(attempt, {
          time, verdict: r.verdict, reason: r.verdict === "rework" ? reworkReason(r.reason) : "unknown",
          evidence: { label: `${r.agentId ?? r.name ?? "Maker"} ${r.verdict}`, sessionId: r.sessionId, timestamp: r.ts },
        });
      }
    }
  }
  if (!parsed && text.trim()) return { exits: m, verdicts, warning: "Maker 원장을 해석할 수 없습니다.", samples: { exits: 0, verdicts: 0 } };

  const tally = [{ accepted: 0, rework: 0, held: 0, other: 0 }, { accepted: 0, rework: 0, held: 0, other: 0 }];
  const reasons = tally.map(() => ({ implementation: 0, execution: 0, unknown: 0 }));
  const flaggedCurrent: { time: number; evidence: UpkeepEvidence }[] = [];
  for (const x of latest.values()) {
    const window = windowOf(x.evidence.timestamp);
    if (window === null) continue;
    const kind = x.verdict === "accepted" || x.verdict === "rework" || x.verdict === "held" ? x.verdict : "other";
    tally[window][kind]++;
    if (kind === "rework") {
      reasons[window][x.reason]++;
      if (window === 0) flaggedCurrent.push(x);
    }
  }
  const judged = (t: (typeof tally)[0]) => t.accepted + t.rework + t.other;
  const share = (t: (typeof tally)[0]) => (judged(t) ? t.rework / judged(t) : null);
  verdicts.current = share(tally[0]);
  verdicts.previous = share(tally[1]);
  // 직전 0건이면 배수가 무한대라 몇 건으로 「문제」가 된다. 다른 비율 행처럼 원 건수 하한을 둔다(2026-11-14 사용자 결정).
  verdicts.status = compare(verdicts.current, verdicts.previous, judged(tally[0]), judged(tally[1]), "higher", [tally[0].rework, tally[1].rework]);
  const counts = (t: (typeof tally)[0]) => `${t.accepted}/${t.rework}/${t.held}${t.other ? ` (그 밖 ${t.other})` : ""}`;
  const breakdown = reasons.map((r) => `${r.implementation}/${r.execution}/${r.unknown}`);
  verdicts.note = `accepted/rework/held ${period.label} ${counts(tally[0])}, 직전 7일 ${counts(tally[1])}건. held는 검증을 마치지 못한 판정이라 비율에서 뺍니다. ` +
    `재작업 사유 추정(구현/실행 또는 인계/미분류): ${period.label} ${breakdown[0]}, 직전 7일 ${breakdown[1]}건.`;
  verdicts.evidence = flaggedCurrent.sort((x, y) => y.time - x.time).slice(0, 10).map((x) => x.evidence);

  type Finished = { model: string; window: 0 | 1; early: boolean; evidence: UpkeepEvidence };
  const finished: Finished[] = [];
  for (const r of makerResults) {
    const window = windowOf(r.timestamp);
    if (window === null) continue;
    finished.push({
      model: modelByName[`${r.sessionId}#${r.name}`] ?? UNKNOWN_MODEL,
      window,
      early: r.partial && !r.directed,
      evidence: { label: `${r.name} partial로 종료${r.durationSec === null ? "" : ` (${r.durationSec}초)`}`, sessionId: r.sessionId, timestamp: r.timestamp },
    });
  }

  const current = finished.filter((x) => x.window === 0);
  const previous = finished.filter((x) => x.window === 1);
  const earlyCurrent = current.filter((x) => x.early);
  const earlyPrevious = previous.filter((x) => x.early);
  const byModel: Record<string, { early: number; total: number }> = {};
  for (const x of current) {
    const row = (byModel[x.model] ??= { early: 0, total: 0 });
    row.total++;
    if (x.early) row.early++;
  }
  const rate = (early: number, total: number) => (total ? early / total : null);
  // 직전 0건이면 배수가 무한대라 한 건으로 「문제」가 된다. 다른 비율 행처럼 원 건수 하한을 둔다(2026-11-13 사용자 결정).
  const rateStatus = compare(rate(earlyCurrent.length, current.length), rate(earlyPrevious.length, previous.length), current.length, previous.length, "higher",
    [earlyCurrent.length, earlyPrevious.length]);
  // 원장에 발주가 없는 결과는 한 모델로 묶이지 않으므로 모델별 기준에서 뺀다.
  const modelStatus = Object.entries(byModel).some(([model, x]) => model !== UNKNOWN_MODEL && x.early >= EARLY_EXIT_REPORT_COUNT) ? "watch" : "ok";

  m.current = earlyCurrent.length;
  m.previous = earlyPrevious.length;
  m.status = rateStatus === "unknown" ? modelStatus : worst([rateStatus, modelStatus]);
  const models = Object.entries(byModel).sort((a, b) => b[1].early - a[1].early || b[1].total - a[1].total);
  m.note = `${period.label} 모델별 partial/결과: ${models.map(([model, x]) => `${model} ${x.early}/${x.total}`).join(", ") || "결과 없음"}. 직전 7일 결과 ${previous.length}건.`;
  m.evidence = earlyCurrent.slice(0, 10).map((x) => ({ ...x.evidence, label: `${x.evidence.label} · ${x.model}` }));
  // 고침 표시 판정이 표시 뒤 표본(Maker 결과·판정 수)을 본다.
  return { exits: m, verdicts, samples: { exits: current.length, verdicts: judged(tally[0]) } };
}

/**
 * 두 판정을 한 행에 합칠 때(2026-10-31 사용자 결정) 보조 판정이 주의·문제이고 더 나쁘면 그쪽을 따르고, 어느 쪽이 정했는지
 * 메모에 적는다. 보조 판정의 미확인은 행을 미확인으로 바꾸지 않는다.
 */
function adoptWorse(m: UpkeepMetric, other: UpkeepStatus, part: string) {
  if ((other !== "watch" && other !== "problem") || worst([m.status, other]) === m.status) return;
  m.status = other;
  m.note = `${m.note ?? ""} 상태는 ${part} 기준으로 정했습니다.`.trim();
}

export function bottleneckSection(scan: ScanResult, maker: { exits: UpkeepMetric; verdicts: UpkeepMetric }, warnings: string[]): UpkeepSection {
  const [a, b] = scan.windows;
  const errorRate = metric("tool-error-rate", "도구 오류율", "ratio", a.calls ? a.errors / a.calls : null, b.calls ? b.errors / b.calls : null,
    compare(a.calls ? a.errors / a.calls : null, b.calls ? b.errors / b.calls : null, a.calls, b.calls, "higher", [a.errors, b.errors]));
  errorRate.note = `오류 ${a.errors} / ${b.errors}건, 호출 ${a.calls} / ${b.calls}건. 사용자 중단·취소·검색 무일치는 뺐습니다.`;
  errorRate.evidence = Object.entries(a.errorsBySignature).sort((x, y) => y[1] - x[1]).slice(0, 10).map(([label, count]) => ({ label, count }));
  errorRate.criterion += `. 두 기간 중 큰 쪽 오류가 ${INCIDENT_FLOOR}건 이상일 때만 판정합니다`;
  resetQuietEvent(errorRate, scan, (w) => w.errors, (w) => w.calls);

  // 느린 대기 행은 도구 결과 뒤 다음 요청까지 걸린 시간의 p90도 같은 기준으로 보고 더 나쁜 쪽을 따른다.
  const slowGaps = perTurnMetric("slow-gaps", `${SLOW_GAP_MS / 1000}초 넘는 대기`, scan, (w) => w.gaps.filter((g) => g > SLOW_GAP_MS).length);
  const p90 = (values: number[]) => (values.length ? [...values].sort((x, y) => x - y)[Math.ceil(values.length * 0.9) - 1] : null);
  const seconds = (ms: number | null) => (ms === null ? "기록 없음" : ms < 1000 ? `${Math.round(ms)}ms` : `${Math.round(ms / 1000)}초`);
  slowGaps.criterion = `${slowGaps.criterion}. 도구 결과 뒤 다음 요청까지 걸린 시간의 p90도 같은 기준으로 보고 더 나쁜 쪽을 따릅니다(두 기간 중 큰 p90이 ${SLOW_GAP_P90_FLOOR_MS / 1000}초 이상일 때만)`;
  slowGaps.note = `${slowGaps.note}. 도구 결과 뒤 다음 요청까지 p90 ${seconds(p90(a.gaps))} / ${seconds(p90(b.gaps))}.`;
  if (Math.max(p90(a.gaps) ?? 0, p90(b.gaps) ?? 0) >= SLOW_GAP_P90_FLOOR_MS) {
    adoptWorse(slowGaps, compare(p90(a.gaps), p90(b.gaps), a.gaps.length, b.gaps.length), "p90");
  }

  return section("bottleneck", "작업 병목", [
    errorRate,
    perTurnMetric("dispatch-rejects", "작업 발주 거절", scan, (w) => w.rejects),
    slowGaps,
    compactionMetric(scan),
    toolOutputMetric(scan),
    nudgeMetric(scan),
    maker.exits,
    maker.verdicts,
  ], warnings);
}

export function memorySection(scan: ScanResult, handoffs: UpkeepDueItem[]): UpkeepSection {
  const [a, b] = scan.windows;
  const recallRate = metric("recall-per-turn", "요청당 기억 회상 주입", "ratio", a.turns ? a.recalls / a.turns : null, b.turns ? b.recalls / b.turns : null,
    compare(a.turns ? a.recalls / a.turns : null, b.turns ? b.recalls / b.turns : null, a.turns, b.turns, "lower"));
  recallRate.note = `주입 ${a.recalls} / ${b.recalls}건, 그중 빈 회상 ${a.emptyRecalls} / ${b.emptyRecalls}건. 줄어들면 나빠진 것으로 봅니다.`;
  recallRate.handoff = findHandoff(handoffs, "11-02 후속 점검");

  const gatedShare = (w: ScanResult["windows"][0]) => (w.gated + w.recalls ? w.gated / (w.gated + w.recalls) : null);
  const gated = metric("gated-ratio", "게이트에 걸려 빠진 회상 비율", "ratio", gatedShare(a), gatedShare(b),
    compare(gatedShare(a), gatedShare(b), a.gated + a.recalls, b.gated + b.recalls));
  gated.evidence = scan.evidence["gated-ratio"] ?? [];
  gated.note = `게이트 기준 바로 아래(0.05 이내)에서 빠진 회상 ${a.nearGate} / ${b.nearGate}건`;
  if (a.nearGate) gated.evidence = [...(scan.evidence["near-gate"] ?? []), ...gated.evidence].slice(0, 10);

  const recallCalls = perTurnMetric("recall-calls", "명시적 회상 호출", scan, (w) => w.recallCalls);
  recallCalls.status = recallCalls.status === "unknown" ? "unknown" : "ok";
  recallCalls.criterion = "참고용(판정 안 함)";

  const exportFailures = metric("memory-export-failures", "기억 export 실패", "count", a.exportFailures, b.exportFailures,
    a.exportFailures > 0 ? "watch" : "ok", "git_finalize 결과에 기억 export 실패가 한 번이라도 있으면 주의");
  exportFailures.note = "실패해도 커밋은 진행되지만 기억 동기화 파일은 갱신되지 않습니다.";
  exportFailures.evidence = scan.evidence["memory-export-failures"] ?? [];
  resetQuietEvent(exportFailures, scan, (w) => w.exportFailures, (w) => w.finalizeResults ?? 0);
  return section("memory", "기억 회상", [recallRate, gated, recallCalls, exportFailures]);
}

const usd = (value: number) => `$${value.toFixed(2)}`;

/**
 * 비용 행(2026-10-30 사용자 결정): 요청 100건당 금액으로 비교하고, 두 기간 모두 그 키의 호출이 MIN_SAMPLE 이상일 때만
 * 판정한다. 판정 금액은 OAuth(구독)과 Hive 사용분을 뺀 청구분이다(2026-10-31 사용자 결정, Hive는 2026-12-06). 인증 종류가 기록되지 않은 Anthropic
 * 사용분은 청구일 수 있어 청구분에 둔다. 원 금액·호출 수와 구독 사용분은 메모로만 보여 준다.
 */
function costMetric(id: string, label: string, current: UsageTotal | undefined, previous: UsageTotal | undefined, turns: [number, number]): UpkeepMetric {
  const per = (u: UsageTotal | undefined, t: number) => (u?.missingCost || !t ? null : perTurns(billedOf(u), t));
  const m = metric(id, `${label} (청구분, 요청 100건당)`, "usd", per(current, turns[0]), per(previous, turns[1]), "unknown", COST_CRITERION);
  if (id.startsWith("model:")) m.criterion = m.criterion.replace(`큰 쪽 청구분이 $${COST_FLOOR_USD} 이상`, `최근 7일 청구분이 $${MODEL_COST_FLOOR_USD} 이상`);
  const notes = [`원 금액 ${usd(current?.cost ?? 0)} / ${usd(previous?.cost ?? 0)}, 호출 ${current?.calls ?? 0} / ${previous?.calls ?? 0}건`];
  if (current?.subscription) notes.push(`최근 7일 중 OAuth(구독)과 Hive 사용분 ${usd(current.subscription)}는 실제 청구액이 아니라 판정에서 뺍니다.`);
  if (current?.unknownAuth) notes.push(`인증 종류가 기록되지 않은 Anthropic 사용분 ${usd(current.unknownAuth)}는 구독인지 알 수 없어 청구분에 둡니다.`);
  const floor = id.startsWith("model:") ? MODEL_COST_FLOOR_USD : COST_FLOOR_USD;
  const billed = id.startsWith("model:") ? billedOf(current) : Math.max(billedOf(current), billedOf(previous));
  if (m.current === null || m.previous === null) {
    notes.push(!turns[0] || !turns[1] ? "사용자 요청 기록이 없는 기간이 있습니다." : "일부 사용량 기록에 비용이 없습니다.");
  } else if (billed < floor) {
    m.status = "ok";
    notes.push(`청구분이 $${floor} 미만이라 판정하지 않습니다.`);
  } else {
    m.status = compare(m.current, m.previous, current?.calls ?? 0, previous?.calls ?? 0);
    if (!previous) notes.push("직전 7일 기록 없음");
    if (m.status === "unknown") notes.push(`호출이 ${MIN_SAMPLE}건 미만인 기간이 있어 판정하지 않습니다.`);
  }
  m.note = notes.join(" ");
  return m;
}

/** OAuth(구독)과 Hive 사용분을 뺀 청구분 */
function billedOf(u: UsageTotal | undefined): number {
  return Math.max(0, (u?.cost ?? 0) - (u?.subscription ?? 0));
}

/** 캐시 쓰기 비율 판정: 기준(10%) 미만이면 정상, 이상이면 직전과 비교하고 직전 기록이 없으면 주의. */
function cacheWriteShare(current: UsageTotal | undefined, previous: UsageTotal | undefined): { current: number | null; previous: number | null; status: UpkeepStatus } {
  const share = (u: UsageTotal | undefined) => (!u || u.missingCache || !u.input ? null : u.write / u.input);
  const now = share(current), before = share(previous);
  const status = now === null ? "unknown"
    : now < CACHE_WRITE_FLOOR ? "ok"
    : before === null ? "watch"
    : compare(now, before, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  return { current: now, previous: before, status };
}

const percent = (value: number | null) => (value === null ? "기록 없음" : `${(value * 100).toFixed(1)}%`);

/** `folded`: 직전 7일 호출이 없고 최근 호출도 MIN_SAMPLE 미만인 새 행. 따로 보이지 않고 「그 밖의」 합계로 간다. */
type CostRow = { metric: UpkeepMetric; label: string; cost: number; folded: boolean };

/**
 * 본 요청 캐시 다시 쓰기(2026-10-31 사용자 결정). 값과 판정은 피할 수 있었던 원인만 센 금액이고, 세션 첫 요청은 늘 캐시를
 * 새로 쓰므로 원인별 내역에만 남긴다. 주간 예산은 배포 교체 직후 프롬프트·앞부분 바뀜까지 뺀 금액으로 본다(2026-11-17
 * 사용자 결정 「빼기」: 고침 뒤 4.1일 80건 $112.60 중 38건 $65.16이 서버 재시작 직후였고 모두 배포로 실제 내용이 바뀐 것).
 */
function cacheRewriteMetric(scan: ScanResult): UpkeepMetric {
  const [a, b] = scan.windows;
  const avoidable = (w: WindowCounts) => REWRITE_CAUSES.filter((c) => c !== "first").reduce((n, c) => ({ count: n.count + w.rewrites[c].count, cost: n.cost + w.rewrites[c].cost }), { count: 0, cost: 0 });
  const now = avoidable(a), before = avoidable(b);
  // 피할 수 있었던 다시 쓰기에 캐시 쓰기 비용이 빠진 기간은 $0으로 보지 않고 미측정으로 둔다(판정에서 빠지는 세션 첫 요청은 상관없다).
  const per = (cost: number, w: WindowCounts) => (w.missingRewriteCost ? null : perTurns(cost, w.turns));
  const m = metric("session-cache-rewrite", "본 요청 캐시 다시 쓰기 (요청 100건당)", "usd", per(now.cost, a), per(before.cost, b), "unknown",
    `세션 첫 요청을 뺀 다시 쓰기 금액이 요청 100건당 직전 7일보다 50% 넘게 늘면 주의, 2배 이상이면 문제 (두 기간 모두 요청 ${MIN_SAMPLE}건 이상이고 큰 쪽 원 금액이 $${COST_FLOOR_USD} 이상일 때)`);
  if (m.current !== null && m.previous !== null) {
    m.status = Math.max(now.cost, before.cost) < COST_FLOOR_USD ? "ok" : compare(m.current, m.previous, a.turns, b.turns);
  }
  const share = (cost: number, w: WindowCounts) => (w.cacheWriteCost ? cost / w.cacheWriteCost : null);
  const budget = Math.max(0, now.cost - a.deployRewrites.cost);
  if (!a.missingRewriteCost && a.turns >= MIN_SAMPLE && a.cacheWriteCost > 0) {
    const fraction = share(budget, a)!;
    adoptWorse(m, budget >= REWRITE_PROBLEM_USD && fraction >= REWRITE_PROBLEM_SHARE ? "problem"
      : budget >= REWRITE_WATCH_USD && fraction >= REWRITE_WATCH_SHARE ? "watch" : "ok", "주간 예산");
  }
  m.criterion += `. 주간 예산: 배포로 서버가 바뀐 직후 프롬프트나 앞부분이 바뀐 다시 쓰기를 뺀 금액이 캐시 쓰기 비용의 ${REWRITE_WATCH_SHARE * 100}% 이상이며 $${REWRITE_WATCH_USD} 이상이면 주의, ${REWRITE_PROBLEM_SHARE * 100}% 이상이며 $${REWRITE_PROBLEM_USD} 이상이면 문제 (최근 요청 ${MIN_SAMPLE}건 이상)`;
  const logs = scan.deployLogs;
  const uncovered = logs && !logs.coversRecent
    ? (logs.from === null ? "배포 기록(업데이트 로그)이 없어 배포 직후 다시 쓰기를 주간 예산에서 빼지 못했습니다."
      : `배포 기록이 ${new Date(logs.from).toISOString().slice(0, 10)}부터만 남아 그 전 배포 직후 다시 쓰기는 주간 예산에서 빼지 못했습니다.`)
    : "";
  const causes = REWRITE_CAUSES.filter((c) => a.rewrites[c].count).map((c) => `${REWRITE_CAUSE_LABELS[c]} ${a.rewrites[c].count}건 ${usd(a.rewrites[c].cost)}`);
  m.note = [
    `원 금액 ${usd(now.cost)} / ${usd(before.cost)} (${now.count} / ${before.count}건), 본 요청 캐시 쓰기 비용 중 ${percent(share(now.cost, a))} / ${percent(share(before.cost, b))}.`,
    causes.length ? `원인별: ${causes.join(", ")}.` : "",
    a.missingRewriteCost || b.missingRewriteCost ? "캐시 쓰기 비용이 기록되지 않은 다시 쓰기가 있는 기간은 판정하지 않습니다." : "",
    "세션 첫 요청은 피할 수 없어 판정에서 뺍니다.",
    a.deployRewrites.count ? `배포로 서버가 바뀐 직후의 다시 쓰기 ${a.deployRewrites.count}건 ${usd(a.deployRewrites.cost)}는 주간 예산에서 뺍니다(남은 금액 ${usd(budget)}, 캐시 쓰기 비용 중 ${percent(share(budget, a))}).` : "",
    uncovered,
  ].filter(Boolean).join(" ");
  m.evidence = scan.evidence["session-cache-rewrite"] ?? [];
  return m;
}

/**
 * 사용자 요청 100건당 값은 요청 하나의 길이와 어느 제공자를 썼는지에 따라 흔들린다(2026-12-25 진단: 요청당으로는 늘었지만
 * Anthropic 호출 100건당으로는 $0.91로 같았다). 원인을 가를 때 견줄 값이라 판정하지 않는다.
 */
function anthropicRewriteMetric(scan: ScanResult): UpkeepMetric {
  const text = UPKEEP_TEXT.anthropicRewrites;
  const [a, b] = scan.windows;
  const per = (w: WindowCounts) => (w.anthropic?.calls && !w.missingRewriteCost ? (w.anthropic.rewriteCost / w.anthropic.calls) * 100 : null);
  const m = metric("anthropic-cache-rewrite", text.label, "usd", per(a), per(b), "ok", text.criterion);
  m.note = text.note(usd(a.anthropic?.rewriteCost ?? 0), usd(b.anthropic?.rewriteCost ?? 0), a.anthropic?.calls ?? 0, b.anthropic?.calls ?? 0);
  const hit = (w: WindowCounts, model: string) => {
    const row = w.models[model];
    return percent(row?.input && row.read !== undefined && !row.missingCache ? row.read / row.input : null);
  };
  const rows = Object.entries(a.models).sort(([, x], [, y]) => y.input - x.input).slice(0, MODEL_ROWS)
    .map(([model, row]) => ({ label: model, cells: [count(row.calls), hit(a, model), hit(b, model)] }));
  if (rows.length) m.breakdown = { title: text.table, columns: text.columns, rows };
  return m;
}

/** API 키로 청구된 사용(credentialKind `api-key`). 구독 대신 실제 돈이 나간 호출이라 한 건이라도 있으면 주의. */
function billedApiKeyMetric(scan: ScanResult): UpkeepMetric {
  const [a, b] = scan.windows;
  const m = metric("billed-api-key", "API 키 청구 금액", "usd", a.apiKeyCost, b.apiKeyCost, a.apiKeyCalls > 0 ? "watch" : "ok",
    "API 키로 청구된 호출이 한 건이라도 있으면 주의");
  m.note = `호출 ${a.apiKeyCalls} / ${b.apiKeyCalls}건. 인증 종류는 Anthropic 호출만 기록돼 다른 제공자의 API 키 사용은 여기 잡히지 않습니다.`;
  m.criterion += ". 최근 48시간 모델 요청 20건 이상에서 API 키 청구가 없으면 경보를 해제합니다";
  resetQuietEvent(m, scan, (w) => w.apiKeyCalls, (w) => w.requests);
  m.evidence = sessionRows(scan.topSessions["api-key"]);
  return m;
}

/**
 * 비용 섹션 후보 전부(상위 선택·접기 전). 고침 표시도 이 목록에서 행을 찾는다. 목적·모델 행은 금액과 캐시 쓰기 비율을
 * 한 행에서 판정한다(원 금액이 기준 이상일 때만 비율도 보고 더 나쁜 쪽을 따른다). `keyWindows`는 행을 만들 목적·모델
 * 키를 모을 기간들이다. 표시 뒤 묶음처럼 일부 기간만 볼 때도 최근 7일의 키를 넘겨, 표시 뒤 사용이 없는 키도 행이 생기게 한다.
 */
function costCandidates(scan: ScanResult, handoffs: UpkeepDueItem[], keyWindows: readonly WindowCounts[] = scan.windows): { fixed: UpkeepMetric[]; rows: CostRow[] } {
  const [a, b] = scan.windows;
  const billed = (w: WindowCounts) => {
    if (w.missingCost || !w.turns) return null;
    const subscription = [...Object.values(w.purposes), ...Object.values(w.models)].reduce((n, u) => n + u.subscription, 0);
    return Math.max(0, w.cost - subscription);
  };
  const currentTotal = billed(a);
  const previousTotal = billed(b);
  const perTurn = metric("cost-per-turn", "요청당 청구분", "usd",
    currentTotal === null ? null : currentTotal / a.turns, previousTotal === null ? null : previousTotal / b.turns,
    "unknown", `최근 7일 청구 추정액이 $${COST_FLOOR_USD} 이상일 때만 경고합니다. ${GENERIC_CRITERION}`);
  perTurn.status = compare(perTurn.current, perTurn.previous, a.turns, b.turns);
  perTurn.note = `토큰 단가 환산 추정치에서 OAuth(구독)과 Hive 사용분을 뺀 금액입니다. 구독 포함 추정치는 요청당 ${a.missingCost || !a.turns ? "기록 없음" : usd(a.cost / a.turns)} / ${b.missingCost || !b.turns ? "기록 없음" : usd(b.cost / b.turns)}입니다.`;
  if (currentTotal !== null) {
    perTurn.note = `최근 7일 청구 추정액 $${currentTotal.toFixed(4)}. ${perTurn.note}`;
    if (currentTotal < COST_FLOOR_USD && perTurn.status !== "unknown") perTurn.status = "ok";
  }
  perTurn.evidence = sessionRows(scan.topSessions.billed, "세션 청구분");

  const rows: CostRow[] = [];
  const add = (id: string, label: string, current: UsageTotal | undefined, previous: UsageTotal | undefined, evidence: SessionCost[] | undefined) => {
    const m = costMetric(id, label, current, previous, [a.turns, b.turns]);
    const costFloor = id.startsWith("model:") ? MODEL_COST_FLOOR_USD : COST_FLOOR_USD;
    m.criterion += `. 청구분이 $${costFloor} 이상이면 캐시 쓰기 비율(${CACHE_WRITE_FLOOR * 100}% 이상이면서 직전보다 50% 넘게 늘면 주의, 2배 이상이면 문제)도 보고 더 나쁜 쪽을 따릅니다`;
    m.evidence = sessionRows(evidence);
    const cache = cacheWriteShare(current, previous);
    const extra: string[] = [];
    if (cache.current !== null) extra.push(`캐시 쓰기 비율 ${percent(cache.current)} / ${percent(cache.previous)}.`);
    const providers = [...new Set([...(current?.providers ?? []), ...(previous?.providers ?? [])])];
    if (providers.length > 1) extra.push(`제공자 ${providers.join(", ")} 합산.`);
    // 통역 캐시 쓰기 비율은 HANDOFF 「리뷰 게이트 다듬기 후속」의 관찰 대상이라 그 항목과 기준선을 붙인다.
    if (id === "purpose:user-input-translation") {
      m.handoff = findHandoff(handoffs, "리뷰 게이트 다듬기 후속");
      extra.push(`캐시 쓰기 비율 참고 수준: 수정 전 ${TRANSLATION_CACHE_BEFORE * 100}%, 평소 ${TRANSLATION_CACHE_BASELINE * 100}%.`);
    }
    m.note = [m.note, ...extra].join(" ");
    if ((id.startsWith("model:") ? billedOf(current) : Math.max(billedOf(current), billedOf(previous))) >= costFloor) adoptWorse(m, cache.status, "캐시 쓰기 비율");
    rows.push({ metric: m, label, cost: current?.cost ?? 0, folded: !previous?.calls && (current?.calls ?? 0) < MIN_SAMPLE });
  };
  for (const key of new Set(keyWindows.flatMap((w) => Object.keys(w.purposes)))) {
    add(`purpose:${key}`, `보조 호출 ${key}`, a.purposes[key], b.purposes[key], scan.topSessions[`purpose:${key}`]);
  }
  for (const key of new Set(keyWindows.flatMap((w) => Object.keys(w.models)))) {
    add(`model:${key}`, `모델 ${key}`, a.models[key], b.models[key], scan.topSessions[`model:${key}`]);
  }
  // 접힌 항목도 포함해 같은 요청 수 기준으로 비교한다.
  if (perTurn.current !== null && perTurn.previous !== null && perTurn.current > perTurn.previous) {
    let largest = 0;
    let source = "";
    for (const { label, metric: m } of rows) {
      if (m.current === null || m.previous === null) continue;
      const increase = m.current - m.previous;
      if (increase > largest) {
        largest = increase;
        source = label;
      }
    }
    if (source) perTurn.note += ` 요청 100건당 가장 많이 늘어난 항목: ${source} (+$${largest.toFixed(4)}).`;
  }
  return { fixed: [perTurn, cacheRewriteMetric(scan), billedApiKeyMetric(scan)], rows };
}

/**
 * 작업당 비용(2026-11-17 사용자 결정): Maker 모델마다 최근 기간 안 모든 시도의 추정 비용을 수용된 시도 수로 나눈다.
 * 요청 100건당 비용과 달리 분자에 Maker 비용이, 분모에 수용된 결과가 들어간다. 구독 사용분도 빼지 않은 추정 금액이다.
 * 판정하지 않는 참고 행이라 상태는 늘 정상이고(「미확인」이 비용 섹션 상태를 끌어내리지 않게), 표본이 적으면 건수만 보여 준다.
 */
export function taskCostMetrics(result: TaskCostResult): UpkeepMetric[] {
  type Counts = TaskCostResult["models"][0]["windows"][0];
  const zero = (): Counts => ({ attempts: 0, accepted: 0, rework: 0, held: 0, cost: 0, missingCost: false });
  const merged = new Map<string, [Counts, Counts]>();
  for (const { model, windows } of result.models) {
    const key = shortModel(model);
    const into = merged.get(key) ?? merged.set(key, [zero(), zero()]).get(key)!;
    for (const w of [0, 1] as const) {
      into[w].attempts += windows[w].attempts;
      into[w].accepted += windows[w].accepted;
      into[w].rework += windows[w].rework;
      into[w].held += windows[w].held;
      into[w].cost += windows[w].cost;
      into[w].missingCost ||= windows[w].missingCost;
    }
  }
  const per = (c: Counts) => (c.missingCost || !c.accepted ? null : c.cost / c.accepted);
  const shown = (c: Counts) => `시도 ${c.attempts}건, 수용 ${c.accepted}건, rework ${c.rework}건, held ${c.held}건, 비용 ${usd(c.cost)}`;
  return [...merged].filter(([, [a]]) => a.attempts > 0).sort(([, [x]], [, [y]]) => y.cost - x.cost).map(([model, [a, b]]) => {
    const m = metric(`task-cost:${model}`, `작업당 비용 ${model} (수용된 Maker 시도당)`, "usd", per(a), per(b), "ok",
      "참고용(판정 안 함). 모델별로 최근 7일 Maker 시도 전체의 추정 비용을 수용(accepted)된 시도 수로 나눈 값입니다. 구독(OAuth) 사용분까지 넣은 환산액이며 실청구액이 아닙니다. "
      + `수용 시도가 ${MIN_SAMPLE}건 미만이면 건수만 보고 해석하지 않습니다`);
    const notes = [`최근 7일 ${shown(a)}. 직전 7일 ${shown(b)}.`];
    if (a.missingCost || b.missingCost) notes.push("일부 사용량 기록에 비용이 없어 그 기간 값은 비웁니다.");
    else if (!a.accepted) notes.push("최근 7일에 수용된 시도가 없어 작업당 비용을 셀 수 없습니다.");
    else if (a.accepted < MIN_SAMPLE) notes.push(`수용 시도가 ${MIN_SAMPLE}건 미만이라 건수만 참고하세요.`);
    notes.push("판정이 없거나 held인 시도의 비용도 분자에 들어갑니다.");
    m.note = notes.join(" ");
    return m;
  });
}

export function costSection(scan: ScanResult, handoffs: UpkeepDueItem[], taskCost: UpkeepMetric[] = []): UpkeepSection {
  const { fixed, rows } = costCandidates(scan, handoffs);
  rows.sort((x, y) => y.cost - x.cost);

  const shown = rows.filter((r) => !r.folded);
  const top = shown.slice(0, COST_TOP);
  const rest = [...shown.slice(COST_TOP), ...rows.filter((r) => r.folded)];
  const metrics = [...fixed, anthropicRewriteMetric(scan), ...top.map((r) => r.metric), ...taskCost];
  if (rest.length) {
    const sum = (pick: (m: UpkeepMetric) => number | null) => (rest.some((r) => pick(r.metric) === null) ? null : rest.reduce((n, r) => n + (pick(r.metric) ?? 0), 0));
    const other = metric("cost-other", `그 밖의 ${rest.length}개 합계 (요청 100건당)`, "usd", sum((m) => m.current), sum((m) => m.previous), "ok");
    other.criterion = `참고용(판정 안 함). 상위 ${COST_TOP}개 밖의 행과, 직전 7일 기록이 없고 호출이 ${MIN_SAMPLE}건 미만인 새 행을 묶습니다`;
    other.note = rest.map((r) => r.label).join(", ");
    metrics.push(other);
  }
  return section("cost", "불필요한 비용", metrics);
}

function overdueMetric(items: UpkeepDueItem[], warnings: string[]): UpkeepMetric {
  const overdue = items.filter((x) => x.overdue);
  const m = metric("overdue", "기한 지난 점검", "count", warnings.length && !items.length ? null : overdue.length, null,
    warnings.length && !items.length ? "unknown" : overdue.length >= OVERDUE_PROBLEM ? "problem" : overdue.length >= OVERDUE_WATCH ? "watch" : "ok",
    `기한 지난 항목 ${OVERDUE_WATCH}건 이상 주의, ${OVERDUE_PROBLEM}건 이상 문제`);
  m.evidence = overdue.slice(0, 10).map((item) => ({ label: `${item.ref.title} · ${item.dueDate}`, detail: item.ref.path }));
  return m;
}

export function complaintSection(scan: ScanResult): UpkeepSection {
  const m = perTurnMetric("repeat-complaints", "다시 지적하는 표현", scan, (w) => w.complaints, COMPLAINT_COUNT_FLOOR);
  m.note = `${m.note}. 정해 둔 표현 목록에 없는 지적은 놓치고, 「또」는 위치와 상관없이 세되 「또는」「또한」, 앞말을 잇는 「~고 또」, 따옴표나 전하는 말(「~라는데」) 또는 「~주세요」「~습니다」로 끝나는 붙여 넣은 문장 속 「또」는 빼며, ${COMPLAINT_MAX_CHARS}자 넘는 메시지(붙여 넣은 글·CUELO가 만든 지시문)는 세지 않습니다.`;
  return section("complaints", "사용자 지적 반복", [m]);
}

const SKILL_SCOPE_LABELS: Record<SkillUsageRow["scope"], string> = { managed: "관리 스킬", user: "사용자 스킬", other: "설치 폴더에 없는 스킬" };
const SKILL_CRITERION = "참고용(판정 안 함). 스킬을 연 뒤 오류와 함께 나타난 정도이며, 스킬 때문에 오류가 났는지는 알 수 없습니다";

function skillMetric(row: SkillUsageRow): UpkeepMetric {
  const a = row.current, b = row.previous;
  const share = (failures: number, calls: number) => `${failures}/${calls}건${calls ? ` (${percent(failures / calls)})` : ""}`;
  const m = metric(`skill:${row.name}`, `스킬 ${row.name} 열람 횟수`, "count", a.opens, b.opens, row.status, SKILL_CRITERION);
  m.note = [
    `${SKILL_SCOPE_LABELS[row.scope]}. 연 세션 ${a.sessions} / ${b.sessions}곳, 마지막 열람 ${a.lastOpenedAt ? kstDateTime(a.lastOpenedAt) : b.lastOpenedAt ? kstDateTime(b.lastOpenedAt) : "없음"}.`,
    a.opens ? `최근 7일 연 뒤 도구 오류 ${share(a.afterFailures, a.afterCalls)}, 같은 세션의 나머지 ${share(a.restFailures, a.restCalls)}. 스킬을 연 턴 ${a.openTurns}번 중 다음 요청에 지적 표현이 나온 턴 ${a.complaintTurns}번.` : "최근 7일에는 열지 않았습니다.",
    row.status === "unknown" && a.opens ? `호출이 ${MIN_SAMPLE}건 미만인 쪽이 있어 판정하지 않습니다.` : "",
  ].filter(Boolean).join(" ");
  m.evidence = (row.sessions ?? []).map((s) => ({
    label: `열람 ${s.opens}번 · 연 뒤 오류 ${s.afterFailures}/${s.afterCalls}건`,
    sessionId: s.sessionId,
    sessionPath: s.sessionPath,
    timestamp: s.lastOpenedAt,
  }));
  return m;
}

/**
 * 스킬 사용(2026-11-04 사용자 결정): 스킬마다 열람 횟수를 두 기간으로 비교하고, 판정은 연 뒤 오류와의 연관으로 낸다. 오래 열지
 * 않은 스킬은 참고 행 하나로 보이며, SKILL.md를 고친 지 30일이 안 된 스킬은 세지 않는다. 스캔이 14일이라 「열지 않음」도 14일 기준이다.
 * 14일 안에 연 스킬은 모두 제 행을 가진다(열람이 많은 순).
 */
export function skillSection(scan: ScanResult, installed: readonly InstalledSkill[], now: number, warnings: string[] = []): UpkeepSection {
  const complete = !scan.warnings.length;
  const usage = buildSkillUsage(scan.skills.windows, scan.skills.sessions, installed, now, complete);
  const metrics = usage.rows.map(skillMetric);
  const stale = usage.unused.filter((s) => !s.young);
  const young = usage.unused.filter((s) => s.young);
  const unused = metric("skills-unused", "14일 동안 열지 않은 스킬", "count", complete ? stale.length : null, null, complete ? "ok" : "unknown",
    "참고용(판정 안 함). 관리 스킬·사용자 스킬 폴더 기준이며, SKILL.md를 고친 지 30일이 안 된 스킬은 세지 않습니다");
  const names = (list: typeof stale, scope: string) => list.filter((s) => s.scope === scope).map((s) => s.name);
  const managed = names(stale, "managed"), user = names(stale, "user");
  unused.note = complete
    ? [
      `관리 스킬 ${managed.length}개${managed.length ? `(${managed.join(", ")})` : ""}, 사용자 스킬 ${user.length}개${user.length ? `(${user.join(", ")})` : ""}.`,
      `새로 만든 지 30일이 안 돼 아직 판정하지 않는 스킬 ${young.length}개${young.length ? `(${young.map((s) => s.name).join(", ")})` : ""}.`,
      "야간 점검은 이 스킬들을 지우지 않고 아침 요약에 정리 제안으로만 적습니다.",
    ].join(" ")
    : "세션 기록을 다 읽지 못해 열지 않은 스킬을 가리지 않았습니다.";
  unused.evidence = [...stale].sort((x, y) => Number(x.scope !== "managed") - Number(y.scope !== "managed") || x.name.localeCompare(y.name))
    .slice(0, 10).map((s) => ({ label: `${s.name} · ${SKILL_SCOPE_LABELS[s.scope]}` }));
  metrics.push(unused);
  return section("skills", "스킬 사용", metrics, warnings);
}

/** 배포 리비전과 공개 CI 행. */
export function deployMetrics(deploy: DeployState, now: number): UpkeepMetric[] {
  // 비교하지 못하면(pending null) 미확인이다. 대개 개발 사본이 다른 곳에서 게시·배포한 커밋을 아직 받지 않은 경우라, 「배포 필요」로
  // 두면 사실과 반대로 말한다(10-31 사무실: 배포 7139168d가 개발 사본 HEAD de202b74보다 앞섰다).
  const differs = deploy.head && deploy.deployed
    ? deploy.head.toLowerCase().startsWith(deploy.deployed.toLowerCase()) ? false : deploy.pending === null ? null : deploy.pending.length > 0
    : null;
  const revision = metric("revision-diff", "배포 리비전과 저장소 HEAD", "count", differs === null ? null : Number(differs), null,
    differs === null ? "unknown" : differs ? "watch" : "ok", "배포한 리비전 뒤 HEAD에 기록(doc/, HANDOFF.md, 기억 동기화 파일)과 폰 전용 경로(PC에 배포되지 않음) 밖의 변경이 있으면 주의");
  revision.note = "1이면 배포가 필요한 변경이 남음, 0이면 같거나 기록·폰 전용 경로만 다름.";
  const pending = deploy.pending?.length ? ` · 배포 필요 ${deploy.pending.length}개: ${deploy.pending.slice(0, 5).join(", ")}${deploy.pending.length > 5 ? " 외" : ""}` : "";
  const records = deploy.records ? ` · 기록만 다름 ${deploy.records}개` : "";
  const offPc = deploy.offPc ? ` · PC 배포 밖 ${deploy.offPc}개` : "";
  revision.evidence = [{ label: `HEAD ${deploy.head?.slice(0, 12) ?? "미확인"} / 배포 ${deploy.deployed?.slice(0, 12) ?? "미확인"}${pending}${records}${offPc}` }];

  const ci = deploy.ci;
  const age = Date.parse(ci?.createdAt ?? "");
  let ciStatus: UpkeepStatus = "unknown";
  if (ci?.status === "completed") ciStatus = ci.conclusion === "success" ? "ok" : "problem";
  else if (ci && Number.isFinite(age)) ciStatus = now - age > CI_STALE_MS ? "watch" : "ok";
  const ciMetric = metric("ci", "공개 CI 최근 실행", "count", null, null, ciStatus, "최근 실행이 실패하면 문제, 1시간 넘게 진행 중이면 주의");
  if (ci) ciMetric.evidence = [{ label: `${ci.workflowName ?? "CI"}: ${ci.status ?? "?"} / ${ci.conclusion || "진행 중"} · ${ci.headSha?.slice(0, 12) ?? ""}`, timestamp: ci.createdAt }];
  return [revision, ciMetric];
}

/** 남은 작업 공간: 지금 상태라 직전 값이 없고 고침 표시도 받지 않는다. 하나라도 있으면 주의. */
export function workspaceMetric(w: WorkspaceLeftovers): UpkeepMetric {
  const parts = [w.worktrees, w.branches, w.banks];
  const total = parts.reduce((n, p) => n + (p?.length ?? 0), 0);
  const known = parts.every((p) => p !== null);
  const m = metric("workspace-leftovers", "남은 작업 공간", "count", known || total ? total : null, null, total ? "watch" : known ? "ok" : "unknown",
    `세션 기록이 ${STALE_WORKTREE_MS / DAY_MS}일 넘게 없는 worktree, origin/main에 병합된 원격 wt/* 브랜치, wt- 기억 bank가 하나라도 있으면 주의`);
  const count = (p: unknown[] | null) => (p === null ? "미확인" : `${p.length}개`);
  m.note = `오래된 worktree ${count(w.worktrees)}, 병합된 원격 브랜치 ${count(w.branches)}, worktree 기억 bank ${count(w.banks)}. 원격 브랜치는 마지막으로 받아 둔 origin 기준입니다.`;
  if (w.worktrees?.length) m.breakdown = leftoverTable(w.worktrees.map((x) => ({ name: x.branch ?? x.path, review: x.review })));
  m.evidence = [
    ...(w.worktrees ?? []).map((x) => ({
      label: `worktree ${x.branch ?? x.path} · ${leftoverLabel(x.review)}${x.lastActive === null ? " · 14일 안 세션 기록 없음" : ""}`,
      detail: x.path,
      ...(x.lastActive === null ? {} : { timestamp: new Date(x.lastActive).toISOString() }),
    })),
    ...(w.branches ?? []).map((name) => ({ label: `원격 브랜치 ${name} · origin/main에 병합됨` })),
    ...(w.banks ?? []).map((name) => ({ label: `기억 bank ${name}` })),
  ].slice(0, 10);
  return m;
}

const leftoverLabel = (review: LeftoverReview | null | undefined) => UPKEEP_TEXT.leftovers.kinds[review?.kind ?? "unknown"];

/** 남은 worktree마다 종류와 파일 수. 정리할 수 있는 「게시 완료」를 먼저 보인다. */
function leftoverTable(trees: readonly { name: string; review?: LeftoverReview | null }[]): UpkeepBreakdown {
  const text = UPKEEP_TEXT.leftovers;
  const order = ["published", "archive", "unpublished", "unknown"];
  return {
    title: text.title, columns: text.columns,
    rows: trees.map((tree) => ({ tree, rank: order.indexOf(tree.review?.kind ?? "unknown") })).sort((a, b) => a.rank - b.rank).map(({ tree: { name, review } }) => ({
      label: name,
      cells: [leftoverLabel(review), ...(review ? [review.published, review.unpublished, review.archive, review.unmergedCommits] : ["—", "—", "—", "—"]).map(String)],
    })),
  };
}

export function staleWorktreeMetric(trees: readonly StaleAutoWorktree[], warnings: readonly string[], now: number): UpkeepMetric {
  const text = UPKEEP_TEXT.staleWorktrees;
  const row = metric("stale-auto-worktrees", text.label, "count", warnings.length && !trees.length ? null : trees.length, null,
    trees.length ? "watch" : warnings.length ? "unknown" : "ok", text.criterion);
  row.note = text.note;
  if (trees.length) row.breakdown = leftoverTable(trees.map((tree) => ({ name: tree.branch, review: tree.review })));
  row.evidence = trees.map((tree) => ({
    label: `${leftoverLabel(tree.review)} · ${text.evidence(tree.branch, Math.floor((now - tree.lastActive) / DAY_MS), tree.changedCount, tree.unmergedCommits, tree.changedFiles.join(", "))}`,
    detail: tree.path,
    timestamp: new Date(tree.lastActive).toISOString(),
  }));
  return row;
}

/** 운영(2026-10-31 사용자 결정): 점검 기한·배포·CI·남은 작업 공간. 모두 지금 상태를 보는 값이다. */
export function opsSection(items: UpkeepDueItem[], dueWarnings: string[], deploy: DeployState, workspace: WorkspaceLeftovers, now: number): UpkeepSection {
  return section("ops", "운영", [overdueMetric(items, dueWarnings), ...deployMetrics(deploy, now), workspaceMetric(workspace)],
    [...dueWarnings, ...deploy.warnings, ...workspace.warnings], items);
}

/** 고침 표시를 받을 수 있는 지표가 있는 섹션(세션 기록에서 나온 값) */
const SESSION_SECTIONS: Record<string, true> = { bottleneck: true, memory: true, cost: true, complaints: true };

/**
 * 같은 빌더로 만든 세션 지표 전부를 id로 찾는 표. 비용 행은 상위 선택·접기 전 후보에서 찾는다.
 * Maker 원장 지표는 세션 스캔이 아니라 원장과 Maker 결과 목록으로 다시 세므로(`makerMetrics`) 빈 자리만 채운다.
 */
function sessionMetricsById(scan: ScanResult, handoffs: UpkeepDueItem[], keyWindows: readonly WindowCounts[]): Map<string, UpkeepMetric> {
  const { fixed, rows } = costCandidates(scan, handoffs, keyWindows);
  const placeholder = (id: string) => metric(id, "", "count", null, null, "unknown");
  const metrics = [
    ...bottleneckSection(scan, { exits: placeholder("maker-early-exits"), verdicts: placeholder("maker-verdicts") }, []).metrics,
    ...memorySection(scan, handoffs).metrics,
    ...complaintSection(scan).metrics,
    ...fixed,
    ...rows.map((row) => row.metric),
  ];
  return new Map(metrics.map((m) => [m.id, m]));
}

export type FixContext = { agentDir: string; now: number; handoffs: UpkeepDueItem[] };

/** Maker 원장에서 나오는 지표 id → `makerMetrics` 결과 키 */
const LEDGER_METRICS: Record<string, "exits" | "verdicts"> = { "maker-early-exits": "exits", "maker-verdicts": "verdicts" };

/** 고침 표시한 세션 지표가 판정에 쓰는 분모. 표시 뒤 기간에 이것이 MIN_SAMPLE에 못 미치면 판정하지 않고 관찰 중으로 둔다. */
const FIX_DENOMINATORS: Record<string, [label: string, size: (w: WindowCounts) => number]> = {
  "tool-error-rate": ["도구 호출", (w) => w.calls],
  "dispatch-rejects": ["사용자 요청", (w) => w.turns],
  "slow-gaps": ["사용자 요청", (w) => w.turns],
  compactions: ["모델 요청", (w) => w.requests],
  "todo-nudges": ["사용자 요청", (w) => w.turns],
  "recall-per-turn": ["사용자 요청", (w) => w.turns],
  "gated-ratio": ["회상", (w) => w.gated + w.recalls],
  "cost-per-turn": ["사용자 요청", (w) => w.turns],
  "session-cache-rewrite": ["사용자 요청", (w) => w.turns],
  "repeat-complaints": ["사용자 요청", (w) => w.turns],
};

/** 값이 기간 합계(건수·금액)인 지표. 고침 전·뒤를 하루당으로 맞춰 견준다. */
const WINDOW_TOTAL_METRICS: Record<string, true> = { "maker-early-exits": true, "memory-export-failures": true, "billed-api-key": true };

/** 표시 뒤 표본 크기와 최소값. 분모가 없는 행(기억 export 실패·API 키 청구)은 표시 뒤 경과 시간을 본다. */
function fixSample(id: string, after: WindowCounts | undefined, ledgerSize: number | undefined, elapsedMs: number) {
  if (ledgerSize !== undefined) return { label: id === "maker-verdicts" ? "판정" : "Maker 결과", size: ledgerSize, min: MIN_SAMPLE, unit: "건" };
  const rule: [string, (w: WindowCounts) => number] | undefined = id.startsWith("purpose:") ? ["호출", (w) => w.purposes[id.slice("purpose:".length)]?.calls ?? 0]
    : id.startsWith("model:") ? ["호출", (w) => w.models[id.slice("model:".length)]?.calls ?? 0]
    : Object.hasOwn(FIX_DENOMINATORS, id) ? FIX_DENOMINATORS[id] : undefined;
  if (rule) return { label: rule[0], size: after ? rule[1](after) : 0, min: MIN_SAMPLE, unit: "건" };
  return { label: "경과", size: Math.floor(elapsedMs / 3_600_000), min: FIX_OBSERVE_MS / 3_600_000, unit: "시간" };
}

/**
 * 고침 표시(2026-10-31 사용자 결정)를 보고서에 반영한다. `marks`는 지표 id → 표시 시각(ms)이며 최근 7일 안의 것만 온다.
 * 표시한 지표는 표시 이후 기록과 직전 7일을 같은 빌더·같은 기준으로 다시 판정하고, 표시 전 값은 `fix.before`에 둔다.
 * 이름·HANDOFF 항목·근거 사례는 최근 7일 그대로 두어 고치기 전 사례도 계속 열 수 있다. 표시한 비용 행이 상위 선택이나
 * 접기에서 빠졌으면 다시 넣어 표시가 화면에서 사라지지 않게 한다.
 */
export async function applyFixMarks(sections: UpkeepSection[], scan: ScanResult, marks: Record<string, number>, ctx: FixContext) {
  const markOf = (id: string): number | undefined => marks[id] ?? marks[maskSecrets(id)];
  const views = new Map<string, Map<string, UpkeepMetric>>();
  const ledgerSamples = new Map<string, number>();
  const split = async (id: string, at: number, part: "before" | "after"): Promise<UpkeepMetric | undefined> => {
    const ledger = Object.hasOwn(LEDGER_METRICS, id) ? LEDGER_METRICS[id] : undefined;
    if (ledger) {
      const period = part === "after"
        ? { includes: (time: number) => time >= at, label: "고침 뒤" }
        : { includes: (time: number) => time < at, label: "고침 전" };
      const result = await makerMetrics(ctx.agentDir, ctx.now, ctx.handoffs, scan.makerResults, period);
      if (part === "after") ledgerSamples.set(id, result.samples[ledger]);
      return result[ledger];
    }
    const key = `${at}:${part}`;
    let view = views.get(key);
    if (!view) {
      const counts = scan.splits.get(at);
      const recent = part === "after" ? (at >= ctx.now - 48 * 3_600_000 ? counts?.after : scan.recent) : undefined;
      view = counts ? sessionMetricsById({ ...scan, recent, windows: [counts[part], scan.windows[1]] }, ctx.handoffs, scan.windows) : new Map();
      views.set(key, view);
    }
    return view.get(id);
  };

  for (const s of sections) {
    if (!Object.hasOwn(SESSION_SECTIONS, s.id)) continue;
    if (s.id === "cost") {
      const shown = new Set(s.metrics.map((m) => m.id));
      const { fixed, rows } = costCandidates(scan, ctx.handoffs);
      const hidden = [...fixed, ...rows.map((row) => row.metric)]
        .filter((m) => !shown.has(m.id) && markOf(m.id) !== undefined);
      const other = s.metrics.findIndex((m) => m.id === "cost-other");
      s.metrics.splice(other < 0 ? s.metrics.length : other, 0, ...hidden);
    }
    for (const [index, m] of s.metrics.entries()) {
      if (!isFixableMetricId(m.id)) continue;
      m.fixable = true;
      const at = markOf(m.id);
      if (at === undefined) continue;
      const [after, before] = await Promise.all([split(m.id, at, "after"), split(m.id, at, "before")]);
      if (!after) continue;
      // 표시 뒤 기간이 그 행의 최소 표본에 못 미치면 고친 것이 아직 확인되지 않았으므로 정상으로 두지 않는다.
      const sample = fixSample(m.id, scan.splits.get(at)?.after, ledgerSamples.get(m.id), ctx.now - at);
      const observing = sample.size < sample.min;
      s.metrics[index] = {
        ...after,
        id: m.id,
        label: m.label,
        handoff: m.handoff,
        evidence: m.evidence,
        fixable: true,
        status: observing ? "unknown" : after.status,
        note: [observing ? `고침 뒤 관찰 중 (${sample.label} ${sample.size}/최소 ${sample.min}${sample.unit}).` : "", after.note ?? ""].filter(Boolean).join(" ") || undefined,
        fix: {
          markedAt: new Date(at).toISOString(),
          before: before?.current ?? null,
          beforeMs: at - (ctx.now - 7 * DAY_MS),
          afterMs: ctx.now - at,
          perDay: Object.hasOwn(WINDOW_TOTAL_METRICS, m.id),
          observing,
        },
      };
    }
    s.status = worst(s.metrics.map((m) => m.status));
  }
}

/**
 * 점검 표시(2026-11-02 사용자 결정)를 행에 붙인다. 행 판정은 그대로 두고, 섹션 판정은 점검 표시 없는 행만으로
 * 다시 낸다(같은 날 사용자 결정: 점검 완료 행은 섹션 판정·개수와 전체·섹션 프롬프트에서 뺀다). 고침 표시를
 * 반영한 뒤에 붙인다. `marks`는 7일 안의 것만 온다.
 */
export function applyCheckMarks(sections: UpkeepSection[], marks: Record<string, CheckMark>) {
  const precision = precisionByRule(marks);
  for (const s of sections) {
    for (const m of s.metrics) {
      const mark = marks[m.id] ?? marks[maskSecrets(m.id)];
      if (mark) m.check = { checkedAt: new Date(mark.at).toISOString(), note: mark.note, ...(mark.verdict ? { verdict: mark.verdict, criterionId: mark.criterionId } : {}) };
      const rule = m.criterionId ?? criterionIdForMetric(m.id);
      if (precision[rule]) m.precision = precision[rule];
    }
    // 관찰 전용 섹션은 점검 표시가 풀리지 않은 악화를 섹션 판정에서 감추지 않는다.
    s.status = worst(s.metrics.filter((m) => OBSERVE_ONLY_SECTIONS.has(s.id) || !m.check).map((m) => m.status));
  }
  return precision;
}

function summarize(s: UpkeepSection): string {
  const open = s.metrics.filter((m) => !m.check);
  const count = (status: UpkeepStatus) => open.filter((m) => m.status === status).length;
  const parts = [`문제 ${count("problem")}`, `주의 ${count("watch")}`, `정상 ${count("ok")}`];
  if (count("unknown")) parts.push(`미확인 ${count("unknown")}`);
  const checked = s.metrics.length - open.length;
  if (checked) parts.push(`점검 완료 ${checked}`);
  const worstMetric = s.status === "problem" || s.status === "watch" ? open.find((m) => m.status === s.status) : undefined;
  return parts.join(" · ") + (worstMetric ? ` — ${worstMetric.label}` : "");
}

/** 서버 밖으로 나가는 모든 자유 문자열에서 비밀값처럼 보이는 값을 가린다. */
export function maskReport(report: UpkeepReport) {
  for (const s of report.sections) {
    s.summary = maskSecrets(s.summary);
    s.warnings = s.warnings.map(maskSecrets);
    for (const item of s.items ?? []) {
      item.ref.title = maskSecrets(item.ref.title);
      item.ref.text = maskSecrets(item.ref.text);
    }
    for (const m of s.metrics) {
      // id에는 목적·모델 이름이 들어가므로 같이 가린다.
      m.id = maskSecrets(m.id);
      m.label = maskSecrets(m.label);
      if (m.note) m.note = maskSecrets(m.note);
      if (m.breakdown) {
        m.breakdown = { ...m.breakdown, rows: m.breakdown.rows.map((row) => ({ label: maskSecrets(row.label), cells: row.cells.map(maskSecrets) })) };
      }
      if (m.check?.note) m.check = { ...m.check, note: maskSecrets(m.check.note) };
      if (m.handoff) m.handoff = { ...m.handoff, title: maskSecrets(m.handoff.title), text: maskSecrets(m.handoff.text) };
      for (const e of m.evidence) {
        e.label = maskSecrets(e.label);
        if (e.detail) e.detail = maskSecrets(e.detail);
        if (e.sessionPath) e.sessionPath = maskSecrets(e.sessionPath);
      }
    }
  }
}

async function buildReport(): Promise<UpkeepReport> {
  const start = Date.now();
  const agentDir = getAgentDir();
  const repo = findRepo();
  const handoffs = readHandoffs(repo, new Date(start));
  const marks = activeFixMarks(agentDir, start - 7 * DAY_MS);
  const checks = activeCheckMarks(agentDir, start);
  // 배포 교체 구간은 세션 스캔이 다시 쓰기를 배포 몫으로 가를 때 쓰므로 먼저 읽는다(로그 몇십 개, 짧다).
  const deployLogs = await deployCutovers(agentDir);
  // 안정 기준 대비: 기준 구간(고정 전)과 그 뒤 현재 구간을 같은 세션 스캔·원장 읽기로 함께 센다.
  let baselineRecord: BaselineRecord | null = null;
  const baselineWarnings: string[] = [];
  try {
    baselineRecord = readBaselineStore(agentDir).current;
  } catch (error) {
    baselineWarnings.push(`기준선 파일을 읽지 못해 이번 보고서에서는 기준선을 쓰지도 고치지도 않습니다: ${String(error)}`);
  }
  const plan = baselineRecord ? planBaseline(baselineRecord, deployLogs.ready, start) : null;
  const baseRange = plan?.window && !plan.record.frozen ? { from: plan.window.from, to: Math.min(plan.window.to, start) } : null;
  const ranges = [baseRange, plan?.current ?? null].filter((range): range is { from: number; to: number } => range !== null);
  const rangeIndex = (range: { from: number; to: number } | null) => (range ? ranges.indexOf(range) : -1);
  const [scan, deploy, skills, ledgerRanges] = await Promise.all([
    scanSessions(getSessionsDir(agentDir), start, Object.values(marks), deployLogs.cutovers, false, ranges),
    inspectDeploy(agentDir, repo),
    installedSkills(agentDir),
    ranges.length ? collectLedgerRanges(agentDir, ranges) : Promise.resolve([]),
  ]);
  scan.deployLogs = { from: deployLogs.coveredFrom, coversRecent: deployLogs.coveredFrom !== null && deployLogs.coveredFrom <= start - 7 * DAY_MS };
  // Maker 결과(partial)와 세션 cwd별 마지막 기록은 세션 스캔에서 나오므로 스캔 뒤에 센다.
  const [maker, workspace, stale, taskCost] = await Promise.all([
    makerMetrics(agentDir, start, handoffs.items, scan.makerResults),
    inspectWorkspace(repo, agentDir, scan.warnings.length ? null : scan.cwdActivity, start),
    inspectRecordedStaleWorktrees().catch((error) => ({ worktrees: [], warnings: [String(error)] })),
    collectTaskCost(agentDir, getSessionsDir(agentDir), start).catch((error): TaskCostResult => ({ models: [], unlinked: [0, 0], warning: `작업당 비용을 셀 수 없습니다: ${String(error)}` })),
  ]);
  const taskCostWarnings = [...(taskCost.warning ? [taskCost.warning] : []), ...(taskCost.unlinked[0] || taskCost.unlinked[1] ? [`하위 세션 기록을 찾지 못한 Maker 시도(최근 7일 ${taskCost.unlinked[0]}건, 직전 7일 ${taskCost.unlinked[1]}건)가 있는 모델·기간은 작업당 비용을 비웁니다.`] : [])];
  const sections = [
    bottleneckSection(scan, maker, [...scan.warnings, ...(maker.warning ? [maker.warning] : [])]),
    memorySection(scan, handoffs.items),
    costSection(scan, handoffs.items, taskCostMetrics(taskCost)),
    complaintSection(scan),
    skillSection(scan, skills.skills, start, skills.warnings),
    opsSection(handoffs.items, handoffs.warnings, deploy, workspace, start),
  ];
  sections.find((s) => s.id === "cost")!.warnings.push(...taskCostWarnings);
  const ops = sections.find((s) => s.id === "ops")!;
  ops.metrics.push(staleWorktreeMetric(stale.worktrees, stale.warnings, start));
  ops.warnings.push(...stale.warnings);
  ops.status = worst(ops.metrics.map((m) => m.status));
  if (plan) {
    const input = (range: { from: number; to: number } | null) => {
      const i = rangeIndex(range);
      if (i < 0) return null;
      const ledger = ledgerRanges?.[i] ?? null;
      const counts = scan.ranges[i]!;
      const makers = scan.makerResults.filter((r) => { const t = Date.parse(r.timestamp); return t >= range!.from && t < range!.to; }).length;
      return { counts, makers, review: ledger?.review ?? null, resolves: ledger ? { count: ledger.aggregate.resolves ?? 0, failures: ledger.aggregate.resolveFailures ?? 0 } : null };
    };
    const base = input(baseRange);
    const cur = input(plan.current);
    if (!ledgerRanges) baselineWarnings.push("교차 검토 원장을 읽지 못해 B 영역을 미측정으로 둡니다.");
    let record = plan.record;
    if (plan.complete && !record.frozen && plan.window && baselineRecord) {
      try {
        const outside = plan.window.from < start - 14 * DAY_MS;
        if (outside) {
          record = freezeBaseline(agentDir, plan, null, measureMix(scan.windows[1], 0), start, "기준 구간이 세션 스캔 범위(최근 14일) 밖으로 밀린 뒤에야 고정하게 되어 값을 잴 수 없었습니다") ?? record;
        } else if (base && ledgerRanges && !scan.warnings.length) {
          const ci = repo ? await ciForRevision(repo, record.privateSha) : null;
          if (ci) record = freezeBaseline(agentDir, plan, measureRange({ ...base, ci }), measureMix(base.counts, base.makers), start) ?? record;
          else baselineWarnings.push("기준판 리비전의 CI를 조회하지 못해 기준선 고정을 다음 보고서로 미룹니다.");
        }
      } catch (error) {
        baselineWarnings.push(`기준선을 고정하지 못했습니다: ${String(error)}`);
      }
    }
    const frozenPlan = { ...plan, record };
    const ctx: BaselineContext = {
      plan: frozenPlan,
      base: record.frozen
        ? (record.frozen.note ? null : { values: record.frozen.values, mix: record.frozen.mix })
        : base ? { values: measureRange({ ...base, ci: null }), mix: measureMix(base.counts, base.makers) } : null,
      current: cur ? { values: measureRange({ ...cur, ci: null }), mix: measureMix(cur.counts, cur.makers), runs: cur.counts.finalizeRuns } : null,
      deployedCi: deploy.deployedCi,
      currentVersion: runningVersion(),
      reviewExamples: (cur?.review?.examples ?? []).map((x) => ({ label: x.label, sessionId: x.sessionId, timestamp: x.at })),
      warnings: baselineWarnings,
    };
    sections.push(baselineSection(ctx));
  } else {
    sections.push({ id: "baseline", title: "안정 기준 대비", status: "unknown", summary: "", metrics: [], warnings: baselineWarnings });
  }
  await applyFixMarks(sections, scan, marks, { agentDir, now: start, handoffs: handoffs.items });
  const precision = applyCheckMarks(sections, checks);
  for (const s of sections) s.summary = summarize(s);
  const report: UpkeepReport = {
    generatedAt: new Date(start).toISOString(),
    window: {
      currentStart: new Date(start - 7 * DAY_MS).toISOString(),
      currentEnd: new Date(start).toISOString(),
      previousStart: new Date(start - 14 * DAY_MS).toISOString(),
    },
    scannedFiles: scan.scannedFiles,
    scanMs: Date.now() - start,
    repoCwd: repo,
    sections,
    precision,
  };
  maskReport(report);
  return report;
}
