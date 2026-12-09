"use client";

import { useCallback, type MutableRefObject } from "react";
import type { WorkspaceLayoutState, WorkspacePinDecision } from "@/lib/workspace-layout";
import type { WorkspaceLayoutDispatch } from "./types";

/**
 * Escape closes one layer per press, topmost first: project trust dialog, relogin, settings, the header's
 * more menu, the top panel, the transient layer (palette or drawer), an expanded deck, then a panel view back
 * to the chat. The order is the contract; returning false lets Escape fall through to the page.
 */
export function useCloseTopLayer({
  projectTrustDialogOpen,
  projectTrustBusy,
  setProjectTrustDialogOpen,
  reloginTarget,
  closeRelogin,
  settingsConfigOpen,
  setSettingsConfigOpen,
  moreMenuOpen,
  setMoreMenuOpen,
  activeTopPanel,
  closeTopPanel,
  workspaceLayout,
  pinDecision,
  dispatchWorkspaceLayout,
  setCompactDrawerOpen,
  requestComposerFocus,
  expandFocusPendingRef,
}: {
  projectTrustDialogOpen: boolean;
  projectTrustBusy: boolean;
  setProjectTrustDialogOpen: (open: boolean) => void;
  reloginTarget: unknown;
  closeRelogin: () => void;
  settingsConfigOpen: boolean;
  setSettingsConfigOpen: (open: boolean) => void;
  moreMenuOpen: boolean;
  setMoreMenuOpen: (open: boolean) => void;
  activeTopPanel: string | null;
  closeTopPanel: () => void;
  workspaceLayout: WorkspaceLayoutState;
  pinDecision: WorkspacePinDecision;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
  setCompactDrawerOpen: (open: boolean) => void;
  requestComposerFocus: () => void;
  expandFocusPendingRef: MutableRefObject<boolean>;
}) {
  return useCallback((): boolean => {
    if (projectTrustDialogOpen) {
      if (!projectTrustBusy) {
        setProjectTrustDialogOpen(false);
        requestComposerFocus();
      }
      return true;
    }
    if (reloginTarget !== null) {
      closeRelogin();
      return true;
    }
    if (settingsConfigOpen) {
      setSettingsConfigOpen(false);
      requestComposerFocus();
      return true;
    }
    if (moreMenuOpen) {
      setMoreMenuOpen(false);
      requestComposerFocus();
      return true;
    }
    if (activeTopPanel) {
      closeTopPanel();
      return true;
    }
    if (workspaceLayout.transientLayer) {
      if (workspaceLayout.transientLayer === "navigator-drawer") setCompactDrawerOpen(false);
      dispatchWorkspaceLayout({ type: "close-layer" });
      requestComposerFocus();
      return true;
    }
    // 넓게 본 덱 안에서 누른 Escape는 덱을 닫기 전에 원래 크기로 되돌린다. 안쪽 메뉴·대화상자는 위에서 먼저 받는다.
    if (
      workspaceLayout.deckExpanded
      && pinDecision.deck === "pinned"
      && document.activeElement?.closest("#workspace-auxiliary-panel")
    ) {
      expandFocusPendingRef.current = true;
      dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: false });
      return true;
    }
    if (workspaceLayout.activeView !== "chat") {
      dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
      requestComposerFocus();
      return true;
    }
    return false;
  }, [
    activeTopPanel,
    closeRelogin,
    closeTopPanel,
    dispatchWorkspaceLayout,
    expandFocusPendingRef,
    moreMenuOpen,
    pinDecision.deck,
    projectTrustBusy,
    projectTrustDialogOpen,
    reloginTarget,
    requestComposerFocus,
    setCompactDrawerOpen,
    setMoreMenuOpen,
    setProjectTrustDialogOpen,
    setSettingsConfigOpen,
    settingsConfigOpen,
    workspaceLayout.activeView,
    workspaceLayout.deckExpanded,
    workspaceLayout.transientLayer,
  ]);
}
