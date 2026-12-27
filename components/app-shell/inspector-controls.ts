"use client";
import { inspectorActions } from "@/lib/native/workbench";

import { useCallback, useEffect, useRef } from "react";
import type { AuxiliaryDeckView } from "../workspace/AuxiliaryDeck";
import type { WorkspaceLayoutState, WorkspaceViewId } from "@/lib/workspace-layout";
import type { SetState, WorkspaceLayoutDispatch } from "./types";

/**
 * The inspector toggle and its views. Pinned beside the conversation it hides and shows the inspector and
 * keeps the choice; stacked (narrow window, phone) it opens 이번 턴 in the conversation's place and closes back.
 */
export function useInspectorControls({
  workspaceLayout,
  inspectorPinned,
  inspectorOpen,
  setInspectorOpen,
  turnStackOpen,
  setTurnStackOpen,
  selectWorkspaceView,
  setActiveTopPanel,
  dispatchWorkspaceLayout,
}: {
  workspaceLayout: WorkspaceLayoutState;
  inspectorPinned: boolean;
  inspectorOpen: boolean;
  setInspectorOpen: (open: boolean) => void;
  turnStackOpen: boolean;
  setTurnStackOpen: SetState<boolean>;
  selectWorkspaceView: (view: WorkspaceViewId, restoreFocus?: boolean) => void;
  setActiveTopPanel: (panel: null) => void;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
}) {
  const apply = useCallback((event: "toggle" | "turn" | "show" | "close" | "select", view?: AuxiliaryDeckView) => {
    const actions = inspectorActions(event, inspectorPinned, inspectorOpen, workspaceLayout.activeView !== "chat", turnStackOpen);
    for (const action of actions) {
      switch (action) {
        case "focusChat": selectWorkspaceView("chat", true); break;
        case "pin": case "unpin": setInspectorOpen(action === "pin"); break;
        case "stack": case "unstack": setTurnStackOpen(action === "stack"); break;
        case "chat": dispatchWorkspaceLayout({ type: "select-view", view: "chat" }); break;
        case "clearPanel": setActiveTopPanel(null); break;
        case "select": if (view && view !== "turn") selectWorkspaceView(view); break;
      }
    }
  }, [dispatchWorkspaceLayout, inspectorPinned, inspectorOpen, selectWorkspaceView, setActiveTopPanel, setInspectorOpen, setTurnStackOpen, turnStackOpen, workspaceLayout.activeView]);
  const toggleAuxiliaryPanel = useCallback(() => apply("toggle"), [apply]);
  const showTurnInspector = useCallback(() => apply("turn"), [apply]);
  const selectInspectorView = useCallback((view: AuxiliaryDeckView) => apply(view === "turn" ? "show" : "select", view), [apply]);
  const closeInspector = useCallback(() => apply("close"), [apply]);
  return { toggleAuxiliaryPanel, showTurnInspector, selectInspectorView, closeInspector };
}

/**
 * 넓게 보기/원래 크기를 바꾼 뒤 초점을 새 자리의 같은 토글에 둔다. 덱이 다른 자리로 다시 마운트된다.
 * The pending ref is shared with the Escape handler, which also collapses an expanded deck.
 */
export function useDeckExpansion(deckExpanded: boolean, dispatchWorkspaceLayout: WorkspaceLayoutDispatch) {
  const expandFocusPendingRef = useRef(false);
  const toggleDeckExpanded = useCallback(() => {
    expandFocusPendingRef.current = true;
    dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: !deckExpanded });
  }, [deckExpanded, dispatchWorkspaceLayout]);
  useEffect(() => {
    if (!expandFocusPendingRef.current) return;
    expandFocusPendingRef.current = false;
    const frame = requestAnimationFrame(() => {
      // 덱은 보기마다 머리줄을 마운트해 두고 지금 보기만 보인다. 보이는 토글 하나에만 초점을 준다.
      [...document.querySelectorAll<HTMLElement>("#workspace-auxiliary-panel [data-panel-expand]")]
        .find((toggle) => toggle.getClientRects().length > 0)
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [deckExpanded]);
  return { expandFocusPendingRef, toggleDeckExpanded };
}
