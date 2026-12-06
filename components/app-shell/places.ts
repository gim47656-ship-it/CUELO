"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * The places beside the rail: 통역 (translator) and 보수 (upkeep). One is open at a time; it covers
 * the list, the conversation and the inspector while the rail stays (below the navigator threshold
 * it covers the whole screen and its own 「대화로」 button is the way back).
 */
export function useShellPlaces(requestComposerFocus: () => void) {
  // 통역 모드는 작업 대화와 따로 도는 화면이다. 처음 열 때 마운트하고, 그 뒤로는 작업 화면으로
  // 돌아가도 마운트해 둬 통역 기록이 남는다.
  const [translatorOpen, setTranslatorOpen] = useState(false);
  const [translatorVisited, setTranslatorVisited] = useState(false);
  // 보수 점검판도 통역처럼 처음 열 때 마운트하고 계속 둬, 다시 열면 읽어 둔 보고서가 바로 보인다.
  const [upkeepOpen, setUpkeepOpen] = useState(false);
  const [upkeepVisited, setUpkeepVisited] = useState(false);
  const [upkeepNotice, setUpkeepNotice] = useState<string | null>(null);
  const dismissUpkeepNotice = useCallback(() => setUpkeepNotice(null), []);
  // 통역 화면을 열고 닫는다. 작업 ChatWindow는 그대로 마운트된 채 가려질 뿐이라 선택 세션·초안·
  // 실행 중인 작업이 그대로 남고, 닫으면 작업 입력창으로 초점을 돌려준다. 열면 보수 자리는 닫힌다.
  const setTranslatorActive = useCallback((active: boolean) => {
    if (active) {
      setTranslatorVisited(true);
      setUpkeepOpen(false);
    }
    setTranslatorOpen(active);
    if (!active) requestComposerFocus();
  }, [requestComposerFocus]);
  // 홈 화면 앱의 「통역」 바로가기(`/?view=translator`, `app/manifest.ts`)로 열면 처음부터 통역 화면을 띄운다.
  useEffect(() => {
    const url = new URL(window.location.href);
    const view = url.searchParams.get("view");
    if (view === "translator") setTranslatorActive(true);
  }, [setTranslatorActive]);
  // 보수 점검판도 같은 자리를 쓴다. 뒤의 작업 화면은 마운트된 채 남고, 닫으면 입력창으로 초점을 돌려준다.
  const setUpkeepActive = useCallback((active: boolean) => {
    if (active) {
      setUpkeepVisited(true);
      setTranslatorOpen(false);
    }
    setUpkeepOpen(active);
    if (!active) requestComposerFocus();
  }, [requestComposerFocus]);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("view") === "upkeep") setUpkeepActive(true);
  }, [setUpkeepActive]);
  // Leaves whichever place is open for the conversation (rail 프로젝트 / 우선순위).
  const closePlaces = useCallback(() => {
    setTranslatorOpen(false);
    setUpkeepOpen(false);
    requestComposerFocus();
  }, [requestComposerFocus]);
  return {
    translatorOpen,
    translatorVisited,
    setTranslatorActive,
    upkeepOpen,
    setUpkeepOpen,
    upkeepVisited,
    setUpkeepActive,
    upkeepNotice,
    setUpkeepNotice,
    dismissUpkeepNotice,
    closePlaces,
  };
}
