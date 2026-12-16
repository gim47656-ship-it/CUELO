import { toolNonSuccess } from "../tool-outcome";

export function makerCounts() {
  return {
    mainCalls: 0, routes: 0, directGoals: 0, shellGoals: 0, tasks: 0, results: 0, errors: 0,
    astra: 0, sol: 0, opus: 0, sonnet: 0, fable: 0, flash: 0, other: 0, unknown: 0,
    childRequests: 0, promptRewrites: 0, wakes: 0, compared: 0, mismatch: 0,
  };
}
export type MakerObservations = ReturnType<typeof makerCounts>;

export function parseMakerObservations(value: unknown): MakerObservations | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const keys = Object.keys(makerCounts());
  if (Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value, k))) return;
  const o = value as MakerObservations;
  if (!Object.values(o).every(n => Number.isSafeInteger(n) && n >= 0)) return;
  if (o.routes + o.directGoals + o.tasks > o.mainCalls || o.errors > o.results || o.results > o.tasks ||
      o.promptRewrites > o.childRequests || o.mismatch > o.compared || o.compared > o.wakes) return;
  return o;
}

function countMaker(o: MakerObservations, model?: string) {
  const family = model?.toLowerCase().match(/\b(astra|sol|opus|sonnet|fable|flash)\b/)?.[1];
  if (family === "astra" || family === "sol" || family === "opus" || family === "sonnet" || family === "fable" || family === "flash") o[family]++;
  else if (model) o.other++;
  else o.unknown++;
}

/** One file per child. A repeated session_init can also mean a tool change, not a revival. */
export function childObserver(o: MakerObservations) {
  let initialized = false, maker = false, parked = false, waking = false;
  let recall: string | undefined, lastBlock: string | undefined;
  return (entry: { type?: string; customType?: string; blockDigest?: string; makerModel?: string;
    message?: { role?: string; toolName?: string; isError?: boolean; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } },
    inFortnight: boolean, inWeek: boolean, rewrite: boolean) => {
    const m = entry.type === "message" ? entry.message : undefined;
    if (entry.type === "session_init") {
      if (!initialized) {
        maker = entry.makerModel !== undefined;
        if (maker && inFortnight) countMaker(o, entry.makerModel);
        initialized = true;
      }
      lastBlock = entry.blockDigest;
    } else if (entry.type === "custom" && entry.customType === "memory_recall") recall = entry.blockDigest;
    else if (m?.role === "toolResult" && m.toolName === "yield" && m.isError === false && !toolNonSuccess(m)) parked = true;
    else if (parked && entry.type === "custom_message" && entry.customType === "irc:incoming") waking = true;
    else if (m?.role === "assistant") {
      // The SDK only appends a newer session_init when the base changes. Compare the effective one.
      if (inWeek && maker && waking) {
        o.wakes++;
        if (recall && lastBlock) {
          o.compared++;
          if (recall !== lastBlock) o.mismatch++;
        }
      }
      parked = waking = false;
      if (inWeek && (m.usage?.input || m.usage?.cacheRead || m.usage?.cacheWrite)) {
        o.childRequests++;
        if (rewrite) o.promptRewrites++;
      }
    }
  };
}

export function makerObservationBlock(o: MakerObservations | undefined, covered: boolean) {
  if (!o) return "담당자 발주와 재개 미측정";
  return [
    o.mainCalls ? `14일 Main 도구 ${o.mainCalls}회, maker_route ${o.routes}회, lab_goal 직접 ${o.directGoals}회와 bash 실행 ${o.shellGoals}회, task 호출 ${o.tasks}회, ${o.results ? `발주 판정 ${o.results}회 중 오류 ${o.errors}회(거절 포함, 실행 후 작업 성패 제외)` : "오류 미측정"}.` : "14일 Main 호출 미측정",
    o.astra + o.sol + o.opus + o.sonnet + o.fable + o.flash + o.other + o.unknown ? `14일 Maker 첫 설정: Astra ${o.astra}, Sol ${o.sol}, Opus ${o.opus}, Sonnet ${o.sonnet}, Fable ${o.fable}, Flash ${o.flash}, 기타 ${o.other}, 미상 ${o.unknown}.` : "14일 Maker 모델 미측정",
    `7일 Maker 제출 후 IRC 응답 ${o.wakes ? `${o.wakes}건` : "미측정"}, ${o.compared ? `회상 비교 ${o.compared}건 중 불일치 ${o.mismatch}건` : "회상 비교 미측정"}.`,
    covered && o.childRequests ? `7일 하위 요청 ${o.childRequests}건 중 배포 외 시스템 프롬프트 변경으로 다시 쓰기 ${o.promptRewrites}건.` : "7일 하위 요청의 배포 외 다시 쓰기 미측정",
  ].join("\n");
}
