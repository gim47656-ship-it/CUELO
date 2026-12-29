import { MIN_SAMPLE } from "./criteria";
import type { SplitCounts } from "./sessions";
import type { UpkeepBreakdown } from "./types";

export const isDispatchTool = (name: string) => name === "task" || name === "maker_route";

// 가린 값, 접은 로그 자리표시, 종료 코드만으로는 같은 오류인지 알 수 없다.
function comparable(cause: string) {
  return !/\[가림\]|\[REDACTED\]|^\[shaken |^\[ego-browser:notice\]|^Command exited with code |^\(no output\)$|^재시도: 기타 오류$/.test(cause)
    && /\p{L}/u.test(cause.replace(/<p>|<h>|\bN\b/g, ""));
}

/** 고침 표시 전후에만 수집한다. 전체 오류율과 달리 결과를 확인할 수 있는 호출끼리 비교한다. */
export class ToolSamples {
  private readonly tools = new Map<string, { calls: number; results: number; errors: number; failures: Map<string, number> }>();

  call(name: string) {
    if (!name) return;
    const row = this.tools.get(name);
    if (row) row.calls++;
    else this.tools.set(name, { calls: 1, results: 0, errors: 0, failures: new Map() });
  }

  result(name: string, cause?: string) {
    const row = this.tools.get(name);
    if (!row) return;
    if (cause !== undefined) {
      if (!comparable(cause)) return;
      row.errors++;
      row.failures.set(cause, (row.failures.get(cause) ?? 0) + 1);
    }
    row.results++;
  }

  compare(after: ToolSamples, dispatchOnly: boolean, partial: boolean): { note: string; breakdown?: UpkeepBreakdown } {
    const rows = [];
    for (const [name, before] of this.tools) {
      if (dispatchOnly && !isDispatchTool(name)) continue;
      const next = after.tools.get(name);
      for (const [cause, hits] of before.failures) {
        const repeats = next?.failures.get(cause) ?? 0;
        rows.push({ name, cause, hits, repeats, before, next });
      }
    }
    if (!rows.length) return { note: "고침 전 비교할 수 있는 오류 기록이 없어 재발 여부는 미확인입니다." };
    rows.sort((a, b) => b.repeats - a.repeats || b.hits - a.hits);
    return {
      note: `호출 시각을 기준으로 같은 도구의 같은 오류 유형을 비교합니다. 고침 뒤 확인한 결과가 ${MIN_SAMPLE}건 미만이면 표본이 적습니다. 재발이 보이지 않아도 해결을 뜻하지는 않습니다.`,
      breakdown: {
        title: `고침 전 오류의 재발 여부 (같은 오류 건수/확인한 도구 결과${rows.length > 10 ? `, ${rows.length}종 중 상위 10종` : ""})`,
        columns: ["도구와 오류 유형", "고침 전", "고침 뒤", "고침 뒤 다른 오류", "관찰"],
        rows: rows.slice(0, 10).map(({ name, cause, hits, repeats, before, next }) => {
          const observation = repeats ? "재발 관측"
            : partial ? "기록 불완전"
            : !next ? "호출 없음"
            : !next.results ? "결과 미확인"
            : next.results < next.calls ? "일부 미확인"
            : next.results < MIN_SAMPLE ? "표본 부족"
            : "재발 미관측";
          return { label: `${name}: ${cause}`, cells: [
            `${hits}/${before.results}`, next?.results ? `${repeats}/${next.results}` : "—",
            next?.results ? `${next.errors - repeats}건` : "—", observation,
          ] };
        }),
      },
    };
  }
}

export function toolRecurrence(id: string, split: SplitCounts | undefined, partial: boolean) {
  if (id !== "tool-error-rate" && id !== "dispatch-rejects") return;
  const before = split?.before.toolSamples, after = split?.after.toolSamples;
  if (!before || !after) return { note: "도구별 기록이 없어 재발 여부는 미확인입니다." };
  return before.compare(after, id === "dispatch-rejects", partial);
}
