/** 한국어 요청의 기능어를 영어 도구 설명과 겹치게 하는 후보 검색 전용 사전. 최종 선택·권한 판정은 바꾸지 않는다. */
const KO_FUNCTION_TERMS: Readonly<Record<string, readonly string[]>> = {
  디자인: ["design", "designs"],
  캔버스: ["canvas"], 캠버스: ["canvas"], 캔바스: ["canvas"],
  구성요소: ["component", "components"], 컴포넌트: ["component", "components"],
  레이아웃: ["layout", "layouts"], 스타일: ["style", "styles"], 토큰: ["token", "tokens"],
  검색: ["search", "find", "lookup"], 조회: ["query", "lookup", "fetch"], 읽기: ["read", "fetch"],
  이슈: ["issue", "issues"], 풀리퀘스트: ["pull", "request"], 커밋: ["commit", "commits"], 저장소: ["repository", "repo"], 리포지토리: ["repository", "repo"],
  파일: ["file", "files"], 문서: ["document", "documents", "docs"], 페이지: ["page", "pages"],
  데이터베이스: ["database"], 테이블: ["table", "tables"], 쿼리: ["query"],
  브라우저: ["browser"], 스크린샷: ["screenshot"], 이미지: ["image", "images"],
  메시지: ["message", "messages"], 채널: ["channel", "channels"], 일정: ["calendar", "event", "events"], 캘린더: ["calendar"],
  배포: ["deploy", "deployment"], 로그: ["log", "logs"], 오류: ["error", "errors"],
};
const KEYS = Object.keys(KO_FUNCTION_TERMS).sort((a, b) => b.length - a.length);
/** 키 뒤에 정확히 하나만 올 수 있는 조사·어미. 이 밖의 나머지는 다른 단어(로그인, 일정한, 파일럿)로 본다. */
const SUFFIXES: ReadonlySet<string> = new Set(["와", "과", "를", "을", "의", "에", "에서", "로", "으로", "이", "가", "은", "는", "도", "만", "들", "읽기", "읽어줘", "읽어", "해줘", "해", "보여줘", "찾아줘", "조회", "검색", "확인", "확인해줘", "열어줘", "목록"]);

function isKnownRest(rest: string): boolean {
  return rest === "" || SUFFIXES.has(rest);
}

/** 요청 토큰 중 사전 용어(뒤에 조사·어미만 허용)인 것에 영어 대응어를 더한다. */
export function koreanAliasTokens(tokens: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const token of tokens) {
    if (!/[\u3131-\u318e\uac00-\ud7a3]/.test(token)) continue;
    const key = KEYS.find(candidate => token.startsWith(candidate) && isKnownRest(token.slice(candidate.length)));
    if (key) for (const alias of KO_FUNCTION_TERMS[key]!) out.add(alias);
  }
  return out;
}
