"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import {
  LEGACY_PRIORITY_MODE_STORAGE_KEY,
  NAVIGATOR_MODE_STORAGE_KEY,
  parseStoredNavigatorMode,
  type NavigatorMode,
} from "@/lib/navigator-modes";
import { getSidebarMaxWidth, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "@/lib/panel-layout";
import { getNavigatorPresentation, type WorkspaceLayoutState } from "@/lib/workspace-layout";
import { TRANSIENT_LAYER_FOCUSABLE_SELECTOR } from "./CommandPalette";
import type { Translate, WorkspaceLayoutDispatch } from "./types";

/**
 * The navigator (session list column): pinned or drawer presentation, its open state per mode,
 * its resizable width, the drawer's focus handoff, and the list place (프로젝트 or 우선순위).
 */
export function useNavigator({
  isCompactWorkspace,
  translate,
  dispatchWorkspaceLayout,
  workspaceLayout,
}: {
  isCompactWorkspace: boolean;
  translate: Translate;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
  workspaceLayout: WorkspaceLayoutState;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  // Crossing the pin boundary is not a drawer gesture. Without this flag the
  // breakpoint swap between pinned and drawer geometry starts the transform /
  // opacity transitions, and a frame rastered while they run paints a partly
  // slid drawer on top of the header and the transcript.
  const [sidebarModeShift, setSidebarModeShift] = useState(false);
  const sidebarOpenRef = useRef(sidebarOpen);
  const compactSidebarOpenRef = useRef(false);
  const pinnedSidebarOpenRef = useRef(true);
  const previousCompactWorkspaceRef = useRef<boolean | null>(null);
  sidebarOpenRef.current = sidebarOpen;
  // One decision for every navigator consumer. The open state alone is not the
  // presentation: a compact shell paints the drawer off-screen until the client
  // has answered the pin question, so the trigger, the scrim, the resize handle
  // and the inert background must not claim an open navigator that is not on
  // screen.
  const navigatorPresentation = getNavigatorPresentation({
    clientPainted: mobileSidebarReady,
    compactWorkspace: isCompactWorkspace,
    requestedOpen: sidebarOpen,
  });
  // The compact drawer's two facts move together: the open state the shell
  // paints, and the navigator-drawer layer that the toggle, Escape and the
  // focus handoff act on. A close that clears only the state leaves the layer
  // behind, and the next toggle then reads the layer and closes again.
  const setCompactDrawerOpen = useCallback((open: boolean) => {
    compactSidebarOpenRef.current = open;
    setSidebarOpen(open);
    dispatchWorkspaceLayout(
      open ? { type: "open-layer", layer: "navigator-drawer" } : { type: "close-layer" },
    );
  }, [dispatchWorkspaceLayout]);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const priorDrawerRef = useRef(false);
  const sidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const getResponsiveSidebarMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? SIDEBAR_MAX_WIDTH
      : getSidebarMaxWidth({
        viewportWidth: window.innerWidth,
        rightPanelOpen: false,
        rightPanelWidth: 0,
      }),
    [],
  );
  const sidebarResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeSidebar"),
    cssVariable: "--sidebar-width",
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    getMaxWidth: getResponsiveSidebarMaxWidth,
    growthDirection: "right",
    maxWidth: SIDEBAR_MAX_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    storageKey: "omp-sidebar-width",
    widthRef: sidebarWidthRef,
  });
  const reclampSidebarWidth = sidebarResizer.reclampWidth;
  // Drawer and pinned modes remember their own navigator state. This prevents
  // hydration from flashing the drawer and preserves an intentional desktop
  // collapse when the shell crosses the content-derived pin boundary.
  useEffect(() => {
    const previousCompact = previousCompactWorkspaceRef.current;
    if (previousCompact === isCompactWorkspace) return;
    setSidebarModeShift(true);
    if (previousCompact !== null) {
      if (previousCompact) {
        compactSidebarOpenRef.current = sidebarOpenRef.current;
      } else {
        pinnedSidebarOpenRef.current = sidebarOpenRef.current;
      }
    }
    previousCompactWorkspaceRef.current = isCompactWorkspace;
    const restoredOpen = isCompactWorkspace
      ? compactSidebarOpenRef.current
      : pinnedSidebarOpenRef.current;
    if (isCompactWorkspace) {
      // The restored drawer owns the navigator-drawer layer from here on;
      // leaving the layer unset would swallow the first toggle.
      setCompactDrawerOpen(restoredOpen);
    } else {
      setSidebarOpen(restoredOpen);
    }
    // Two frames: the first paints the swapped geometry, the second releases
    // the transition so a later user toggle still slides.
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => setSidebarModeShift(false));
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
    };
  }, [isCompactWorkspace, setCompactDrawerOpen]);
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);
  // Presenting the compact drawer is a mode change for the keyboard: the
  // drawer covers the trigger and the background region goes inert, so focus
  // moves into the drawer while it is up. Closing it leaves the keyboard
  // nowhere, because the control that had focus is inert, so the trigger takes
  // it back only once no one else has: the close paths that ask for the
  // composer, and the dialogs the drawer opens, both land two frames later.
  useEffect(() => {
    const wasDrawer = priorDrawerRef.current;
    priorDrawerRef.current = navigatorPresentation.drawer;
    if (navigatorPresentation.drawer) {
      const panel = sidebarResizer.panelRef.current;
      if (!panel || panel.contains(document.activeElement)) return;
      // On the first visit the drawer can arrive before its session list.
      // Stop observing as soon as it receives focus, or the user moves on.
      const before = document.activeElement;
      const observer = new MutationObserver(focusDrawer);
      function focusDrawer() {
        const first = panel?.querySelector<HTMLElement>(TRANSIENT_LAYER_FOCUSABLE_SELECTOR);
        if (document.activeElement !== before) observer.disconnect();
        else if (first) {
          observer.disconnect();
          first.focus();
        } else if (panel) observer.observe(panel, { childList: true, subtree: true });
      }
      const frame = requestAnimationFrame(focusDrawer);
      return () => { cancelAnimationFrame(frame); observer.disconnect(); };
    }
    if (!wasDrawer) return;
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active && active !== document.body) return;
        sidebarToggleRef.current?.focus();
      });
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
    };
  }, [navigatorPresentation.drawer, sidebarResizer.panelRef]);
  useEffect(() => {
    reclampSidebarWidth();
  }, [reclampSidebarWidth, workspaceLayout.activeView]);
  // The list column's place (프로젝트 or 우선순위), chosen in the rail; restored after hydration.
  const [navigatorMode, setNavigatorModeState] = useState<NavigatorMode>("projects");
  useEffect(() => {
    try {
      setNavigatorModeState(parseStoredNavigatorMode(
        window.localStorage.getItem(NAVIGATOR_MODE_STORAGE_KEY),
        window.localStorage.getItem(LEGACY_PRIORITY_MODE_STORAGE_KEY),
      ));
    } catch {
      // Keep the projects mode when browser storage is unavailable.
    }
  }, []);
  const setNavigatorMode = useCallback((mode: NavigatorMode) => {
    setNavigatorModeState(mode);
    try {
      window.localStorage.setItem(NAVIGATOR_MODE_STORAGE_KEY, mode);
      window.localStorage.setItem(LEGACY_PRIORITY_MODE_STORAGE_KEY, mode === "priority" ? "1" : "0");
    } catch {
      // Keep the current-tab mode when browser storage is unavailable.
    }
  }, []);
  return {
    sidebarOpen,
    setSidebarOpen,
    mobileSidebarReady,
    sidebarModeShift,
    navigatorPresentation,
    setCompactDrawerOpen,
    pinnedSidebarOpenRef,
    sidebarToggleRef,
    sidebarResizer,
    navigatorMode,
    setNavigatorMode,
  };
}
