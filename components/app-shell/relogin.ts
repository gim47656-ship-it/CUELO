"use client";

import { useCallback, useState } from "react";
import { createReloginCheck } from "../SidebarUsage";
import type { OAuthReloginOutcome, OAuthReloginTarget } from "../ModelsConfig";
import type { WorkspaceLayoutDispatch } from "./types";

/**
 * 사이드바 사용량의 「재로그인」이 연 대상 계정과, 로그인 뒤 다시 읽은 사용량으로 확인한 그 계정의 상태.
 * 재로그인은 설정 진입과 같은 자리를 비우고, 기존 Models 화면의 OAuth 상세를 그 계정 안내와 함께
 * 연다. 로그인은 사용자가 그 화면에서 직접 시작한다.
 */
export function useRelogin({
  refreshUsage,
  setActiveTopPanel,
  dispatchWorkspaceLayout,
  isCompactWorkspace,
  setCompactDrawerOpen,
  requestComposerFocus,
}: {
  refreshUsage: Parameters<ReturnType<typeof createReloginCheck>["check"]>[0];
  setActiveTopPanel: (panel: null) => void;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
  isCompactWorkspace: boolean;
  setCompactDrawerOpen: (open: boolean) => void;
  requestComposerFocus: () => void;
}) {
  const [reloginTarget, setReloginTarget] = useState<OAuthReloginTarget | null>(null);
  const [reloginStatus, setReloginStatus] = useState<OAuthReloginOutcome | null>(null);
  // 재로그인 확인 결과의 소유권. 늦게 끝난 이전 대상의 확인이 지금 열린 다른 대상에 찍히지 않는다.
  const [reloginCheck] = useState(() => createReloginCheck(setReloginStatus));

  const openRelogin = useCallback((target: OAuthReloginTarget) => {
    setActiveTopPanel(null);
    dispatchWorkspaceLayout({ type: "close-layer" });
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    reloginCheck.reset();
    setReloginTarget(target);
  }, [dispatchWorkspaceLayout, isCompactWorkspace, reloginCheck, setActiveTopPanel, setCompactDrawerOpen]);

  const closeRelogin = useCallback(() => {
    reloginCheck.reset();
    setReloginTarget(null);
    requestComposerFocus();
  }, [reloginCheck, requestComposerFocus]);

  // 로그인 성공은 대상 계정의 복구가 아니다. 기존 사용량 갱신으로 다시 읽어, 같은 안정 identity의
  // 계정이 실제로 켜져 있고 오류가 없을 때만 복구로 본다. 갱신이 실패해 옛 값만 있으면 확인 불가다.
  const handleReloginSucceeded = useCallback(() => {
    if (reloginTarget !== null) reloginCheck.check(refreshUsage, reloginTarget);
  }, [refreshUsage, reloginCheck, reloginTarget]);

  return { reloginTarget, reloginStatus, openRelogin, closeRelogin, handleReloginSucceeded };
}
