/** 응답에 실제로 기록된 토큰 4종. */
export interface RecordedTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * assistant `usage`에 토큰 수가 실제로 기록돼 있는지. SDK는 사용량이 없는 옛 응답을 모두 0인
 * 기록으로 정규화하므로, 4종이 모두 0이면 0이 아니라 미기록이다. `tokensMissing`과 셀 수 없는
 * 값(누락·음수·정수 아님)도 미기록이다.
 */
export function hasRecordedTokens(usage: unknown): usage is RecordedTokens {
  if (!usage || typeof usage !== "object") return false;
  const { tokensMissing, input, output, cacheRead, cacheWrite } = usage as Partial<Record<keyof RecordedTokens | "tokensMissing", unknown>>;
  return !tokensMissing
    && [input, output, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && (n as number) >= 0)
    && !!(input || output || cacheRead || cacheWrite);
}
