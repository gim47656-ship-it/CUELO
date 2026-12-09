"use client";

import { useCallback, useEffect, useState } from "react";
import type { MakerSelection } from "../answer-status/AnswerStatusContext";
import type { WorkspacePinDecision, WorkspaceViewId } from "@/lib/workspace-layout";
import type { WorkspaceLayoutDispatch } from "./types";

/**
 * 발주 카드에서 그 Maker 행이 초점을 받을 버튼. 카드가 접혀 다시 그려졌으면 카드의 펼침 버튼이다.
 * 대화가 가려져 행이 화면에 없으면 null이다.
 */
function findDispatchFocusTarget(origin: string): HTMLElement | null {
  const row = document.querySelector<HTMLElement>(`[data-dispatch-key="${CSS.escape(origin)}"]`);
  if (!row || row.getClientRects().length === 0) return null;
  return row.querySelector<HTMLElement>(".answer-dispatch-open")
    ?? row.closest(".answer-dispatch")?.querySelector<HTMLElement>(".answer-dispatch-toggle")
    ?? null;
}

/** 덱의 Maker 상세에 열린 대상. 발주 카드(대화)와 Subagents 목록(덱)이 이 하나를 같이 본다. */
export function useMakerSelection({
  selectedSessionId,
  selectWorkspaceView,
  deckExpanded,
  pinDecision,
  dispatchWorkspaceLayout,
}: {
  selectedSessionId: string | null;
  selectWorkspaceView: (view: WorkspaceViewId, restoreFocus?: boolean) => void;
  deckExpanded: boolean;
  pinDecision: WorkspacePinDecision;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
}) {
  const [selectedMaker, setSelectedMaker] = useState<MakerSelection | null>(null);
  const openMaker = useCallback((selection: MakerSelection, reveal = true) => {
    setSelectedMaker(selection);
    if (reveal) selectWorkspaceView("subagents");
  }, [selectWorkspaceView]);
  const [makerSessionId, setMakerSessionId] = useState(selectedSessionId);
  if (makerSessionId !== selectedSessionId) {
    setMakerSessionId(selectedSessionId);
    setSelectedMaker(null);
  }
  // 상세에서 뒤로 가면 연 발주 카드 행으로 초점을 돌려보낸다. 그 행이 화면에 없으면(덱이 대화를 대신하는 중)
  // 먼저 대화를 다시 보이게 한다: 넓게 본 덱은 원래 크기로, 대화 자리를 대신한 덱은 닫는다.
  const [dispatchFocusTarget, setDispatchFocusTarget] = useState<string | null>(null);
  const returnToDispatch = useCallback((origin: string) => {
    if (!findDispatchFocusTarget(origin)) {
      if (deckExpanded && pinDecision.deck === "pinned") {
        dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: false });
      } else {
        dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
      }
    }
    setDispatchFocusTarget(origin);
  }, [deckExpanded, dispatchWorkspaceLayout, pinDecision.deck]);
  useEffect(() => {
    if (!dispatchFocusTarget) return;
    const frame = requestAnimationFrame(() => {
      findDispatchFocusTarget(dispatchFocusTarget)?.focus();
      setDispatchFocusTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [dispatchFocusTarget]);
  return { selectedMaker, setSelectedMaker, openMaker, returnToDispatch };
}
