/**
 * 비동기 복귀가 아직 유효한지 판단한다. ID가 같아도 세션 전환 세대가 다르면(A→B→A) 옛 요청이다.
 * `sequenceRef`를 주면 호출마다 번호를 매겨, 같은 세션 안에서 겹친 요청 중 마지막 호출만 `isLatest`다.
 */
export function beginSessionLoad(
  sessionIdRef: { readonly current: string | null },
  generationRef: { readonly current: number },
  sid: string | null,
  sequenceRef?: { current: number },
) {
  const generation = generationRef.current;
  const sequence = sequenceRef ? ++sequenceRef.current : 0;
  const isCurrent = () => sessionIdRef.current === sid && generationRef.current === generation;
  return {
    isCurrent,
    isLatest: () => isCurrent() && (!sequenceRef || sequenceRef.current === sequence),
  };
}
