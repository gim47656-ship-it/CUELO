"use client";

import { useCallback, useEffect, useState } from "react";

/** The full-screen places over the work screen: 통역 (translator), 보안점검 (security) and 보수 (upkeep). */
export function useFullScreenPlaces(requestComposerFocus: () => void) {
  // 통역 모드는 작업 대화와 따로 도는 화면이다. 처음 열 때 마운트하고, 그 뒤로는 작업 화면으로
  // 돌아가도 마운트해 둬 통역 기록이 남는다.
  const [translatorOpen, setTranslatorOpen] = useState(false);
  const [translatorVisited, setTranslatorVisited] = useState(false);
  // 보수 점검판도 통역처럼 처음 열 때 마운트하고 계속 둬, 다시 열면 읽어 둔 보고서가 바로 보인다.
  const [upkeepOpen, setUpkeepOpen] = useState(false);
  const [upkeepVisited, setUpkeepVisited] = useState(false);
  const [upkeepNotice, setUpkeepNotice] = useState<string | null>(null);
  const dismissUpkeepNotice = useCallback(() => setUpkeepNotice(null), []);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [securityVisited, setSecurityVisited] = useState(false);
  // 통역 화면을 열고 닫는다. 작업 ChatWindow는 그대로 마운트된 채 가려질 뿐이라 선택 세션·초안·
  // 실행 중인 작업이 그대로 남고, 닫으면 작업 입력창으로 초점을 돌려준다.
  const setTranslatorActive = useCallback((active: boolean) => {
    if (active) setTranslatorVisited(true);
    setTranslatorOpen(active);
    if (!active) requestComposerFocus();
  }, [requestComposerFocus]);
  // 홈 화면 앱의 「통역」 바로가기(`/?view=translator`, `app/manifest.ts`)로 열면 처음부터 통역 화면을 띄운다.
  useEffect(() => {
    const url = new URL(window.location.href);
    const view = url.searchParams.get("view");
    if (view === "translator") setTranslatorActive(true);
  }, [setTranslatorActive]);
  // 보수 점검판은 화면 전체를 덮는다. 뒤의 작업 화면은 마운트된 채 남고, 닫으면 입력창으로 초점을 돌려준다.
  const setUpkeepActive = useCallback((active: boolean) => {
    if (active) setUpkeepVisited(true);
    setUpkeepOpen(active);
    if (!active) requestComposerFocus();
  }, [requestComposerFocus]);
  // 보안점검도 보수처럼 화면 전체를 덮고, 닫아도 마운트된 채 남아 쓰던 설정을 지킨다.
  const setSecurityActive = useCallback((active: boolean) => {
    if (active) setSecurityVisited(true);
    setSecurityOpen(active);
    if (!active) requestComposerFocus();
  }, [requestComposerFocus]);
  useEffect(() => {
    const view = new URLSearchParams(window.location.search).get("view");
    if (view === "upkeep") setUpkeepActive(true);
    if (view === "security") setSecurityActive(true);
  }, [setSecurityActive, setUpkeepActive]);
  return {
    translatorOpen,
    translatorVisited,
    setTranslatorActive,
    securityOpen,
    securityVisited,
    setSecurityActive,
    upkeepOpen,
    setUpkeepOpen,
    upkeepVisited,
    setUpkeepActive,
    upkeepNotice,
    setUpkeepNotice,
    dismissUpkeepNotice,
  };
}
