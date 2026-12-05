import type { Effort } from "@oh-my-pi/pi-ai";

/** 로컬 강도 판별기가 고를 수 있는 강도. agy slug 접미사와 교차 검토 reviewer 강도가 같은 범위를 쓴다. */
export const JUDGED_EFFORTS = ["low", "medium", "high", "xhigh"] as const satisfies readonly `${Effort}`[];

/**
 * 로컬 강도 판별기(CUELO 코어 패치 `judgeLocalReviewerEffort`)로 요청 하나의 강도를 고른다. `cuelo.autoThinkingPolicy`가 로컬
 * 판별기를 켜지 않았으면 undefined다. 켜져 있는데 판별기를 불러오거나 부를 수 없으면 medium이다(판별기 자신도 실패하면 medium).
 */
export async function judgeLocalEffort(request: string): Promise<Effort | undefined> {
  const policy = Reflect.get(globalThis, Symbol.for("cuelo.autoThinkingPolicy"));
  if (typeof policy !== "function") return undefined;
  try {
    if (policy({ provider: "", modelId: "", supportedEfforts: JUDGED_EFFORTS, request: "", raiseOnly: false, localRoute: true })?.localJudge !== true) return undefined;
  } catch { return undefined; }
  try {
    // Upstream standalone builds do not carry the CUELO source patch.
    const core = await import("@oh-my-pi/pi-coding-agent/session/model-controls");
    const judge: unknown = Reflect.get(core, "judgeLocalReviewerEffort");
    if (typeof judge === "function") return await judge(request);
  } catch { /* A missing or unavailable local judge must not block the caller. */ }
  return "medium" as Effort;
}
