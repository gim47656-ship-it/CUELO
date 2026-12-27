"use client";
import { workbench, workspaceActions } from "@/lib/native/workbench";

import { useCallback, type MutableRefObject } from "react";
import type { WorkspaceLayoutState, WorkspacePinDecision } from "@/lib/workspace-layout";
import type { WorkspaceLayoutDispatch } from "./types";

/**
 * Escape closes one layer per press, topmost first: relogin, settings, the header's
 * more menu, the top panel, the transient layer (palette or drawer), an expanded deck, then a panel view back
 * to the chat. The order is the contract; returning false lets Escape fall through to the page.
 */
export function useCloseTopLayer({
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
    const actions = workspaceActions(workbench().dismiss(reloginTarget !== null, settingsConfigOpen, moreMenuOpen,
      !!activeTopPanel, workspaceLayout.transientLayer === "navigator-drawer", !!workspaceLayout.transientLayer,
      workspaceLayout.deckExpanded, pinDecision.deck === "pinned",
      workspaceLayout.deckExpanded && Boolean(document.activeElement?.closest("#workspace-auxiliary-panel")),
      workspaceLayout.activeView === "chat"));
    for (const action of actions) {
      switch (action) {
        case "login": closeRelogin(); break;
        case "settings": setSettingsConfigOpen(false); break;
        case "menu": setMoreMenuOpen(false); break;
        case "panel": closeTopPanel(); break;
        case "closeDrawer": setCompactDrawerOpen(false); break;
        case "closeLayer": dispatchWorkspaceLayout({ type: "close-layer" }); break;
        case "collapse":
          expandFocusPendingRef.current = true;
          dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: false });
          break;
        case "chat": dispatchWorkspaceLayout({ type: "select-view", view: "chat" }); break;
        case "focus": requestComposerFocus(); break;
      }
    }
    return actions.length > 0;
  }, [
    activeTopPanel,
    closeRelogin,
    closeTopPanel,
    dispatchWorkspaceLayout,
    expandFocusPendingRef,
    moreMenuOpen,
    pinDecision.deck,
    reloginTarget,
    requestComposerFocus,
    setCompactDrawerOpen,
    setMoreMenuOpen,
    setSettingsConfigOpen,
    settingsConfigOpen,
    workspaceLayout.activeView,
    workspaceLayout.deckExpanded,
    workspaceLayout.transientLayer,
  ]);
}
