"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { WorkspaceLayoutDispatch } from "./types";

export type TopPanelId = "branches" | "system" | "session";

/** 헤더 위 패널(세션 정보·시스템 프롬프트·분기)을 연 조작부. 메뉴 항목은 메뉴와 함께 사라지므로 더 보기 버튼을 돌려준다. */
function findTopPanelOpener(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active.closest("[data-top-panel-opener]")
    ? active
    : document.querySelector<HTMLElement>(".workspace-header-more");
}

/**
 * The panel under the header (branches, system prompt, session info): one open at a time, placed
 * under the header stack, closed by a press outside it, and closing back to the control that opened it.
 */
export function useTopPanel({
  topBarRef,
  isCompactWorkspace,
  setCompactDrawerOpen,
  dispatchWorkspaceLayout,
}: {
  topBarRef: RefObject<HTMLDivElement | null>;
  isCompactWorkspace: boolean;
  setCompactDrawerOpen: (open: boolean) => void;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
}) {
  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<TopPanelId | null>(null);
  const [topPanelPos, setTopPanelPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const topPanelRef = useRef<HTMLDivElement>(null);
  // 패널을 연 조작부(맥락 미터, 더 보기 메뉴). 닫으면 초점이 여기로 돌아간다. 메뉴 항목은 메뉴와 함께 사라지므로 메뉴 버튼으로 돌린다.
  const topPanelOpenerRef = useRef<HTMLElement | null>(null);
  const closeTopPanel = useCallback(() => {
    const opener = topPanelOpenerRef.current;
    topPanelOpenerRef.current = null;
    setActiveTopPanel(null);
    if (opener?.isConnected) window.requestAnimationFrame(() => opener.focus());
  }, []);

  const toggleTopPanel = useCallback((panel: TopPanelId) => {
    dispatchWorkspaceLayout({ type: "close-layer" });
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    topPanelOpenerRef.current = findTopPanelOpener();
    setActiveTopPanel((current) => current === panel ? null : panel);
  }, [dispatchWorkspaceLayout, isCompactWorkspace, setCompactDrawerOpen]);

  const openSessionStatsPanel = useCallback(() => {
    dispatchWorkspaceLayout({ type: "close-layer" });
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    topPanelOpenerRef.current = findTopPanelOpener();
    setActiveTopPanel("session");
  }, [dispatchWorkspaceLayout, isCompactWorkspace, setCompactDrawerOpen]);

  useEffect(() => {
    if (!activeTopPanel || !topBarRef.current) return;
    const update = () => {
      const topBarRect = topBarRef.current!.getBoundingClientRect();
      setTopPanelPos({ top: topBarRect.bottom, left: topBarRect.left, width: topBarRect.width });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(topBarRef.current);
    // 패널 밖을 누르면 닫는다. 연 조작부를 다시 누르는 경우는 그 조작부의 토글이 맡는다. 초점은 누른 곳에 둔다.
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (topPanelRef.current?.contains(target) || target.closest("[data-top-panel-opener], [role='menu']")) return;
      topPanelOpenerRef.current = null;
      setActiveTopPanel(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      ro.disconnect();
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [activeTopPanel, topBarRef]);

  return { activeTopPanel, setActiveTopPanel, topPanelPos, topPanelRef, closeTopPanel, toggleTopPanel, openSessionStatsPanel };
}
