import { randomBytes } from "node:crypto";
import { renderPlan, type DispatchPlanner, type PlanBrief } from "../lib/agy-planner";
import { extractGuardBlock, readGuardField } from "./task-guard";

/**
 * Maker 발주 전 계획 게이트. 설계나 구조 변경, 고위험 작업과 범위가 불분명한 발주는 계획을 한 번 받아 보류한다.
 * 단순 수정과 읽기 전용 조사는 계획 기록을 남기지 않고 통과한다.
 *
 * - 발주 키는 `TASK_TITLE`이다(rule://task-guard가 조각마다 다른 stable 업무 정체성으로 정한 값). 없으면 PRIMARY_DELIVERABLE과
 *   항목 이름, 그것도 없으면 브리프 글 자체다. 한 세션에서 키 하나는 플래너를 한 번만 거친다(보류든 생략이든). 그래서 보류가
 *   되풀이되지 않는다.
 * - `PLAN_RECORD: <id>`는 이 세션이 발급한 id일 때 통과한다. 계획을 보고 이름을 바꾸거나 여러 발주로 나눌 때 쓴다. 모르는 id는
 *   거절한다. `PLAN_EXEMPT: <사유>`는 플래너를 부르지 않고 통과한다.
 * - rework(`FINDING_ID` 또는 `PURPOSE: rework`)는 계획 대상이 아니다. maker가 아닌 항목과 child의 발주는 호출부가 넘기지 않는다.
 * - 플래너가 실패하면 보류하지 않고 한 줄 안내와 함께 발주를 그대로 진행한다.
 */

export const PLAN_RECORD_ENTRY = "cuelo-dispatch-plan/v1";

export type PlanGateState = {
  sessionId: string;
  /** 플래너를 이미 거친 발주 키(보류했거나 플래너를 쓸 수 없어 건너뛴 것). */
  settled: Set<string>;
  /** 이 세션이 발급한 계획 기록 id. */
  records: Set<string>;
  /** 지금 플래너가 돌고 있는 키. 같은 키의 다른 발주는 그 결과를 함께 기다린다. */
  inflight: Map<string, Promise<PlanGateDecision>>;
};

export type PlanGateItem = { brief: string; name?: string };

// The SDK runs the model/owner admission hook and command-guard in discovery
// order. Both see the same session manager and the previous hook's revised input.
// Neither a session id from a transcript nor a model-supplied property is a key.
type Input = Record<string, unknown>;
// The SDK tags the dependency graph separately for every extension entry.
// Share only the two object-identity indexes, never a session's gate or tickets.
const routingKey = Symbol.for("@cuelo/plan-routing/v1");
const host = globalThis as typeof globalThis & {
  [routingKey]?: {
    planForRouting: WeakMap<object, (context: string) => Input | undefined>;
    planRouting: WeakMap<Input, { raw: Input; routed: Input }>;
  };
};
export const { planForRouting, planRouting } = host[routingKey] ??= {
  planForRouting: new WeakMap(),
  planRouting: new WeakMap(),
};

// Optional estimate, in seconds from the same split point. The two observed
// submit-to-start intervals were 112.3s and 112.6s; round up, not down.
export function overlapChoice(brief: string): "ordinary" | "main" | "overlap" {
  const value = /^TASK_TITLE:[^\r\n]+\r?\nPLAN_OVERLAP: ([^\r\n]*)/m.exec(brief)?.[1]?.trim();
  if (value === "yes") return "overlap";
  if (!value?.match(/^auto\b/)) return "ordinary";
  const times = /^auto independent ([1-9]\d{0,5}) ([1-9]\d{0,5}) ([1-9]\d{0,5}) ([1-9]\d{0,5})$/.exec(value);
  if (!times) return "main";
  const [, solo, main, maker, merge] = times;
  return Number(solo) > Math.max(Number(main), 120 + Number(maker)) + Number(merge) ? "overlap" : "main";
}

/** 세션 로그에 남기는 기록. 보류는 id가 있고, 플래너를 건너뛴 기록은 키만 있다. */
export type PlanRecord = { sessionId: string; keys: string[]; id?: string };

export type PlanGateDecision =
  | { kind: "pass" }
  | { kind: "refuse"; reason: string }
  | { kind: "skip"; advisory: string; record: PlanRecord }
  | { kind: "hold"; reason: string; record: PlanRecord };

export type PlanNeed =
  | { kind: "none" }
  | { kind: "refuse"; reason: string }
  | { kind: "plan"; pending: Array<PlanBrief & { key: string }>; joined: Promise<PlanGateDecision>[] };

export function createPlanGateState(sessionId: string): PlanGateState {
  return { sessionId, settled: new Set(), records: new Set(), inflight: new Map() };
}

/** 세션 로그에서 이 세션이 남긴 기록만 되읽는다. 이력을 물려받은 다른 세션(fork)의 기록은 받지 않는다. */
export function restorePlanGateState(branch: readonly unknown[], sessionId: string): PlanGateState {
  const state = createPlanGateState(sessionId);
  for (const entry of branch) {
    if (!entry || typeof entry !== "object" || Reflect.get(entry, "type") !== "custom" || Reflect.get(entry, "customType") !== PLAN_RECORD_ENTRY) continue;
    const data: unknown = Reflect.get(entry, "data");
    if (!data || typeof data !== "object" || Reflect.get(data, "sessionId") !== sessionId) continue;
    const id: unknown = Reflect.get(data, "id");
    const keys: unknown = Reflect.get(data, "keys");
    if (typeof id === "string" && id) state.records.add(id);
    if (Array.isArray(keys)) for (const key of keys) if (typeof key === "string") state.settled.add(key);
  }
  return state;
}

/** 브리프의 한 줄 필드. 값이 비었거나 틀의 자리표시(`<...>`) 그대로면 없는 것으로 본다. */
function field(brief: string, name: string): string | undefined {
  const value = new RegExp(`^[ \\t]*${name}[ \\t]*:[ \\t]*(\\S.*?)[ \\t\\r]*$`, "m").exec(brief)?.[1];
  return value === undefined || /^<.*>$/.test(value) ? undefined : value;
}

export function dispatchKey(item: PlanGateItem): string {
  const title = field(item.brief, "TASK_TITLE");
  if (title) return `title:${title}`;
  const deliverable = field(item.brief, "PRIMARY_DELIVERABLE");
  const name = item.name?.trim();
  return deliverable || name ? `work:${JSON.stringify([deliverable ?? "", name ?? ""])}` : `brief:${item.brief.trim()}`;
}

function isRework(brief: string): boolean {
  const block = extractGuardBlock(brief)?.block ?? "";
  return Boolean(readGuardField(block, "FINDING_ID")) || readGuardField(block, "PURPOSE")?.toLowerCase() === "rework";
}

function routineWork(brief: string): boolean {
  if (overlapChoice(brief) !== "ordinary" || /^\s*HIGH_RISK\s*:\s*yes\b/im.test(brief)) return false;
  // The shared deliverable and TODO list can describe other makers' work.
  const work = brief.replace(/^[ \t]*(?:PRIMARY_DELIVERABLE|OWNED_PATHS|TODO_TASKS)\s*:[^\r\n]*/gim, "")
    .replace(/회귀\s*(?:테스트|시험)(?:를|을)?\s*추가(?:한다)?[.!]?\s*$/gm, "");
  // A routine fix may share a brief with a separate implementation request.
  if (/\b(?:add|introduce|implement|create|replace)\s+(?!(?:a |an )?(?:tests?|assertions?|regression tests?)\b)|(?:^|[,.;:]\s*|\b(?:then|and|to)\s+)build\s+|추가|구현|신설|도입|교체/im.test(work)) return false;
  if (/\b(?:re)?design(?:s|ed|ing)?\b|\bsplit(?:ting)?\s+|\b(?:architectur\w*|structural|restructur\w*|refactor\w*|migrat\w*|new\s+(?:feature|module|interface|api)s?|breaking change)\b/i.test(work) ||
      /설계|아키텍처|구조\s*(?:를\s*)?(?:변경|개편|개선|재편|전환|수정|분리|변환|바꾸)|리팩터링|리팩토링|마이그레이션|(?:신규|새로운|새)\s*(?:기능|모듈|인터페이스|API)|호환성\s*파괴/i.test(work)) return false;
  return /^\s*WORK_CLASS\s*:\s*diagnostic\b/im.test(work) ||
    /\b(?:read[- ]only|no edits|bugfix(?:es)?|fix(?:es|ing)?|typos?)\b|읽기\s*전용|수정\s*없이|조사만|분석만|오타|버그\s*수정|오류\s*수정|고쳐|수정해/i.test(work);
}

/**
 * maker 항목들에 계획이 필요한지 본다(동기). 이미 플래너를 거친 키, 면제, 유효한 PLAN_RECORD, rework는 필요 없다.
 * 같은 키로 플래너가 돌고 있으면 그 결과를 함께 기다릴 대상으로 돌려준다.
 */
export function planNeed(state: PlanGateState, items: readonly PlanGateItem[], previewKey?: string): PlanNeed {
  const pending: Array<PlanBrief & { key: string }> = [];
  const joined = new Set<Promise<PlanGateDecision>>();
  for (const item of items) {
    if (isRework(item.brief) || field(item.brief, "PLAN_EXEMPT")) continue;
    const record = field(item.brief, "PLAN_RECORD");
    if (record !== undefined) {
      if (state.records.has(record)) continue;
      return { kind: "refuse", reason: `[PlanGuard] PLAN_RECORD ${record} was not issued in this session. Use the id from this session's plan hold, or remove the line.` };
    }
    const key = dispatchKey(item);
    const running = state.inflight.get(key);
    if (running) joined.add(running);
    else if (!state.settled.has(key) && !pending.some((other) => other.key === key) && (key === previewKey || !routineWork(item.brief))) {
      pending.push({ key, title: field(item.brief, "TASK_TITLE") ?? item.name ?? "", brief: item.brief });
    }
  }
  return pending.length === 0 && joined.size === 0 ? { kind: "none" } : { kind: "plan", pending, joined: [...joined] };
}

export function recordPlanHold(state: PlanGateState, keys: string[]): PlanRecord & { id: string } {
  const id = `plan-${randomBytes(4).toString("hex")}`;
  state.records.add(id);
  for (const key of keys) state.settled.add(key);
  return { sessionId: state.sessionId, id, keys };
}

async function planOnce(state: PlanGateState, pending: Array<PlanBrief & { key: string }>, planner: DispatchPlanner, cwd: string, signal: AbortSignal): Promise<PlanGateDecision> {
  const keys = pending.map((item) => item.key);
  let outcome: Awaited<ReturnType<DispatchPlanner>>;
  try {
    outcome = await planner(pending, cwd, signal);
  } catch (error) {
    outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  for (const key of keys) state.inflight.delete(key);
  if (!outcome.ok) {
    for (const key of keys) state.settled.add(key);
    return { kind: "skip", record: { sessionId: state.sessionId, keys }, advisory: `[PlanGuard] Planner step skipped, Main plans this dispatch directly: ${outcome.reason}` };
  }
  const record = recordPlanHold(state, keys);
  return {
    kind: "hold",
    record,
    reason: [
      `[PlanGuard] This dispatch is held once. ${outcome.model} drafted the plan below${outcome.scope === "brief-only" ? " from the brief alone (it read no files)" : " from a read-only copy of the repository's tracked files"}.`,
      "It is advisory model output: check it against the repo, finalise the brief yourself, then call task again. Nothing was dispatched and the brief, OWNED_PATHS, model and budget are unchanged.",
      `PLAN_RECORD: ${record.id}`,
      "The same TASK_TITLE passes without that line. Add it to each brief when you rename or split the work.",
      "Plan:",
      renderPlan(outcome.plan),
    ].join("\n"),
  };
}

/** 플래너를 실제로 돌린 쪽이 그 결과(보류 또는 생략)를 한 번만 알린다. 함께 기다린 발주가 무엇을 돌려받든 기록과 안내는 빠지지 않는다. */
export type PlanReport = (decision: Extract<PlanGateDecision, { kind: "hold" | "skip" }>) => void;

async function plan(state: PlanGateState, pending: Array<PlanBrief & { key: string }>, planner: DispatchPlanner, cwd: string, signal: AbortSignal, report: PlanReport): Promise<PlanGateDecision> {
  const decision = await planOnce(state, pending, planner, cwd, signal);
  if (decision.kind === "hold" || decision.kind === "skip") report(decision);
  return decision;
}

/**
 * planNeed가 계획이 필요하다고 한 발주를 처리한다. 새 키는 플래너를 한 번 부르고(여러 항목은 한 프롬프트로), 이미 돌고 있는 키는
 * 그 결과를 기다린다. 어느 쪽이든 계획이 나오면 이 발주는 그 계획과 함께 보류된다. 새 키는 호출한 그 자리에서 inflight에 올린다.
 */
export async function runPlan(state: PlanGateState, need: Extract<PlanNeed, { kind: "plan" }>, planner: DispatchPlanner, cwd: string, signal: AbortSignal, report: PlanReport): Promise<PlanGateDecision> {
  const own = need.pending.length > 0 ? plan(state, need.pending, planner, cwd, signal, report) : undefined;
  if (own) for (const item of need.pending) state.inflight.set(item.key, own);
  const others = (await Promise.all(need.joined)).flatMap((decision) => (decision.kind === "hold" ? [decision.reason] : []));
  const mine = own ? await own : undefined;
  if (mine?.kind === "hold") return { ...mine, reason: [mine.reason, ...others].join("\n\n") };
  if (others.length > 0) return { kind: "refuse", reason: others.join("\n\n") };
  return mine ?? { kind: "pass" };
}
