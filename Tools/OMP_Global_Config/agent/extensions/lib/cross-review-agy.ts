import { createHash } from "node:crypto";
import { AGY_SELECTOR_PREFIX, agyModelForEffort, runAgy, type AgyRun } from "./agy-headless";
import { parseReviewerOutput, REVIEW_SYSTEM, ReviewerCallError, type ReviewDeps, type ReviewerCompletion, type ReviewerFallback } from "./cross-review";

/**
 * 교차 검토 OpenAI 자리(`modelRoles.crossReviewOpenAI`)의 agy 우선 판정(2026-12-05 사용자 결정 「네온하이쪽으로바꾸고싶음」).
 * reviewer 호출(배치) 하나마다 agy를 글 전용으로 한 번 부르고, schema로 강제한 답이 기존 판독기(parseReviewerOutput)를 그대로
 * 통과할 때만 그 답을 쓴다. 쓸 수 없거나 답이 검증되지 않으면 같은 호출을 기존 reviewer가 예전 그대로 답한다. 재시도·계정 순환은 없다.
 * Anthropic 자리와 slop_check(completeReviewer를 직접 부른다)는 이 경로를 지나지 않는다.
 */

/** 값이 `agy/<model>`일 때만 켜진다. 없거나 다른 형태면 기존 reviewer만 부른다. */
export const CROSS_REVIEW_AGY_ROLE = "crossReviewOpenAIAgy";
/**
 * callMs: agy 호출 하나가 넘겨줄 때까지 쓰는 상한. roundMs: 한 라운드에서 agy 시도 전체가 쓰는 시간(첫 시도부터).
 * reserveMs: agy 시도가 상한까지 가도 기존 reviewer에게 남아야 하는 시간. 모자라면 그 배치는 agy를 시작하지 않는다.
 * minMs: 이보다 짧게만 줄 수 있으면 시작하지 않는다. handoffMs: 넘겨주는 시각을 상한보다 이만큼 앞당기고, runner의 기한은 거기서
 * 한 번 더 앞당긴다(runner는 기한 뒤 종료 유예와 정리에 몇 초를 더 쓴다). 그래서 넘겨줄 때 reserveMs가 실제로 남는다.
 */
// 2026-12-06 사용자 결정(「발주시간 걸려서 못받는 네온도구들은 좀 상한을 넉넉하게」): 그날 감사에서 agy 답은 36~138초였고 11번 중 4번이 당시 230초 상한에서
// 대체됐다(doc/history/2026/12/06-agy-usage/main.md). 호출 상한을 240초에서 480초, 라운드 상한을 300초에서 600초로 올린다. 기존 reviewer 몫(300초)은 그대로이고,
// 라운드 호출 창은 withAgySeat이 callMs만큼 늘린다.
// 2026-12-07 사용자 결정(네온 역할 high 고정과 상한 완화): high로 답한 16건은 36~469초(중간값 약 125초)였고 2건이 480초 상한에서 끊겼다.
// 호출 상한을 900초, 라운드 상한을 1,080초로 올린다.
export const AGY_REVIEW_LIMITS = { callMs: 900_000, roundMs: 1_080_000, reserveMs: 300_000, minMs: 30_000, handoffMs: 5_000 } as const;
export type AgyReviewLimits = { readonly [K in keyof typeof AGY_REVIEW_LIMITS]: number };
const MAX_DETAIL_CHARS = 200;

const STRING = { type: "string" };
/**
 * parseReviewerOutput이 읽는 모양 그대로다. 로컬 검증은 이 schema와 무관하게 판독기가 한다.
 * 2026-12-07: 차단 근거 칸(basis, trigger, impact, criterion, symbol)을 넣었다. 빠지면 구조화 출력이 칸을 떨어뜨려 narrowFinding이 새 답을
 * 옛 기준으로 판정했다(정책 변경 뒤 이 자리가 낸 major 2건 모두 basis 없음).
 */
export const REVIEW_ANSWER_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["blocker", "major", "minor"] },
          kind: { type: "string", enum: ["defect", "evidence", "style"] },
          file: STRING, line: { type: "integer" }, claim: STRING, why: STRING,
          proof: { type: "string", enum: ["cited-line", "reasoned", "needs-run"] },
          probe: { type: "object", properties: { steps: STRING, expectIfReal: STRING, expectIfNot: STRING }, required: ["steps", "expectIfReal"] },
          origin: { type: "string", enum: ["change", "pre-existing"] },
          basis: { type: "string", enum: ["request", "regression", "safety", "defect"] },
          trigger: STRING, impact: STRING, criterion: STRING, symbol: STRING,
        },
        required: ["severity", "basis", "file", "claim", "why"],
      },
    },
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: { id: STRING, verdict: { type: "string", enum: ["confirmed", "withdrawn", "unresolved", "preexisting", "platform"] }, why: STRING },
        required: ["id", "verdict", "why"],
      },
    },
    summary: STRING,
  },
  required: ["findings", "summary"],
};

export interface AgyReviewSeat {
  /** `agy/<slug>`: 장부와 결과에 남는 엔진 이름. */
  model: string;
  /** 계획 지문에 섞는 값. 모델이나 계정이 바뀌면 다른 계획이다. */
  fingerprint: string;
  /** 이 자리의 호출 상한. 라운드 호출 창을 이만큼 늘려 상한까지 기다린 뒤에도 기존 reviewer 몫이 남게 한다. */
  callMs: number;
  /**
   * 이 자리가 그 강도로 실제로 부르는 엔진(`agy/gemini-4-neon-high`). 판별기 표기(`:auto`)면 그 라운드의 판별 강도, 판별 강도가 없으면
   * medium을 붙인다. 성공한 답의 model과 같아서 저장된 답을 다시 쓸 때 맞춰 볼 수 있다.
   */
  engine(effort: string | undefined): string;
  /** deadline은 이 라운드의 호출이 끊기는 시각(epoch ms). effort는 그 라운드의 판별 강도(판별기 표기 모델이면 그 강도로 부른다). existing은 같은 호출을 기존 reviewer로 보낸다. */
  complete(prompt: string, signal: AbortSignal, deadline: number | undefined, existing: () => Promise<ReviewerCompletion>, effort?: string): Promise<ReviewerCompletion>;
}

/** agy의 구조화 답이 reviewer 답으로 그대로 읽히는가. 판독기가 조용히 버리는 항목(verdict, probe, proof, basis)이 하나라도 있으면 아니다. */
function unreadable(json: unknown, text: string): string | undefined {
  const parsed = parseReviewerOutput(text);
  if (!parsed.ok) return "the structured answer is not a reviewer answer";
  const raw = json as { findings: Record<string, unknown>[]; verdicts?: unknown };
  if (raw.verdicts !== undefined && !Array.isArray(raw.verdicts)) return "verdicts is not an array";
  if ((raw.verdicts?.length ?? 0) !== (parsed.verdicts?.length ?? 0)) return "a verdict item is malformed";
  for (const [index, finding] of parsed.findings.entries()) {
    const given = raw.findings[index]!;
    if (given.probe !== undefined && !finding.probe) return "a finding's probe is malformed";
    if (given.proof !== undefined && !finding.proof) return "a finding's proof level is unknown";
    if (given.basis !== undefined && !finding.basis) return "a finding's basis is unknown";
  }
}

/** cross_review 호출 하나 동안의 agy 자리. 시도는 차례로 하나씩 하고, 한 번 쓸 수 없으면 남은 배치는 agy를 시작하지 않는다. */
export function agyReviewSeat(slug: string, account: string | undefined, run: AgyRun = runAgy, limits: AgyReviewLimits = AGY_REVIEW_LIMITS): AgyReviewSeat {
  const model = `${AGY_SELECTOR_PREFIX}${slug}`;
  let turn: Promise<void> = Promise.resolve();
  let down: string | undefined;
  let firstAttempt: number | undefined;
  const fail = (kind: string, detail: string): ReviewerFallback => {
    down ??= `${kind}: ${detail}`;
    return { model, kind, detail: detail.slice(0, MAX_DETAIL_CHARS) };
  };
  const attempt = async (prompt: string, signal: AbortSignal, deadline: number | undefined, effort: string | undefined): Promise<ReviewerCompletion | ReviewerFallback> => {
    if (down !== undefined) return { model, kind: "skipped", detail: `agy was not started after an earlier batch (${down})`.slice(0, MAX_DETAIL_CHARS) };
    if (signal.aborted) return { model, kind: "cancelled", detail: "cancelled before agy started" };
    const time = Date.now();
    firstAttempt ??= time;
    const budgetMs = Math.min(limits.callMs, limits.roundMs - (time - firstAttempt), deadline === undefined ? Infinity : deadline - time - limits.reserveMs);
    if (budgetMs < limits.minMs) {
      down = "no time left for agy in this round";
      return { model, kind: "skipped", detail: `agy was not started: an attempt would leave the existing reviewer under ${limits.reserveMs / 1_000}s or exceed agy's ${limits.roundMs / 1_000}s for the round` };
    }
    // The call is handed over at handoffMs before the budget ends whatever the runner or the agy process does.
    const handoffMs = budgetMs - limits.handoffMs;
    const own = new AbortController();
    const { promise: late, resolve: giveUp } = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => { own.abort(); giveUp(undefined); }, handoffMs);
    let result: Awaited<ReturnType<AgyRun>> | undefined;
    try {
      result = await Promise.race([
        run({ model: slug, account, prompt: `${REVIEW_SYSTEM}\n\n${prompt}`, effort: effort ?? "medium", jsonSchema: REVIEW_ANSWER_SCHEMA, timeoutMs: handoffMs - limits.handoffMs, signal: AbortSignal.any([signal, own.signal]) }),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!result) return fail("timeout", `agy did not hand the call over within ${Math.round(handoffMs / 1_000)}s`);
    if (!result.ok) return fail(result.kind, result.message);
    const text = JSON.stringify(result.json);
    const problem = unreadable(result.json, text);
    return problem ? fail("invalid", problem) : { model: result.model, text };
  };
  return {
    model,
    fingerprint: createHash("sha256").update(JSON.stringify([model, account ?? null, REVIEW_ANSWER_SCHEMA])).digest("hex"),
    callMs: limits.callMs,
    engine: (effort) => `${AGY_SELECTOR_PREFIX}${agyModelForEffort(slug, effort ?? "medium")}`,
    async complete(prompt, signal, deadline, existing, effort) {
      const previous = turn;
      const { promise: done, resolve: release } = Promise.withResolvers<void>();
      turn = previous.then(() => done);
      await previous;
      let answered: ReviewerCompletion | ReviewerFallback;
      try {
        answered = await attempt(prompt, signal, deadline, effort);
      } catch (error) {
        answered = fail("protocol", error instanceof Error ? error.message : String(error));
      } finally {
        release();
      }
      if ("text" in answered) return answered;
      const fallback = answered;
      try {
        return { ...(await existing()), fallback };
      } catch (error) {
        if (error instanceof ReviewerCallError) error.fallback = fallback;
        throw error;
      }
    },
  };
}

/** OpenAI 자리의 reviewer 호출만 agy 우선으로 감싼다. seat이 없으면 deps 그대로다. */
export function withAgySeat(deps: ReviewDeps, seat: AgyReviewSeat | undefined): ReviewDeps {
  if (!seat) return deps;
  const prepare = deps.prepareReviewer;
  return {
    ...deps,
    extraCallWindowMs: (deps.extraCallWindowMs ?? 0) + seat.callMs,
    complete: (lane, prompt, signal, effort, deadline) => lane === "openai"
      ? seat.complete(prompt, signal, deadline, () => deps.complete(lane, prompt, signal, effort, deadline), effort)
      : deps.complete(lane, prompt, signal, effort, deadline),
    ...(prepare ? {
      prepareReviewer: async (lane, effort) => {
        const prepared = await prepare(lane, effort);
        if (lane !== "openai") return prepared;
        return {
          ...prepared, first: seat.engine(effort),
          fingerprint: createHash("sha256").update(JSON.stringify([prepared.fingerprint, seat.fingerprint])).digest("hex"),
          complete: (prompt, signal, deadline) => seat.complete(prompt, signal, deadline, () => prepared.complete(prompt, signal, deadline), effort),
        };
      },
    } : {}),
  };
}
