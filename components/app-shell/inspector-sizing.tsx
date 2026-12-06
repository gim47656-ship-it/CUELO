"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import {
  clampPanelWidth,
  getDefaultInspectorWidth,
  getInspectorMaxWidth,
  getLogCharsForWidth,
  getWidthForLogChars,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
  LOG_PRESET_CHARS,
  measureLogLineMetrics,
  snapToLogWidth,
  type LogLineMetrics,
} from "@/lib/panel-layout";
import type { getDeckPresentation, NavigatorPresentation, WorkspaceLayoutState, WorkspaceViewId } from "@/lib/workspace-layout";
import type { Translate, WorkspaceLayoutDispatch } from "./types";

const INSPECTOR_WIDTH_STORAGE_KEY = "omp-web:inspector-width";

export type LayoutPreset = "chat" | "log" | "preview";
export const LAYOUT_PRESETS = [
  { id: "chat", label: "layout.presetChat", title: "layout.presetChatTitle" },
  { id: "log", label: "layout.presetLog", title: "layout.presetLogTitle" },
  { id: "preview", label: "layout.presetPreview", title: "layout.presetPreviewTitle" },
] as const satisfies ReadonlyArray<{ id: LayoutPreset; label: string; title: string }>;

/**
 * The pinned inspector's width: automatic or dragged, kept per browser, snapped to whole process-log
 * characters, with the live readout shown while the edge is dragged or keyboard-focused.
 */
export function useInspectorSizing({
  shellRef,
  isCompactWorkspace,
  navigatorPresentation,
  sidebarResizer,
  translate,
}: {
  shellRef: RefObject<HTMLDivElement | null>;
  isCompactWorkspace: boolean;
  navigatorPresentation: NavigatorPresentation;
  sidebarResizer: { width: number };
  translate: Translate;
}) {
  // The pinned inspector's width: automatic (440px from an 1800px shell, else 372px) until the user
  // drags its edge or picks the 로그 layout; that width is kept per browser and re-clamped so the
  // transcript keeps its 560px floor beside the rail and the open navigator.
  const inspectorWidthRef = useRef(INSPECTOR_DEFAULT_WIDTH);
  const readShellContentWidth = useCallback(() => {
    const shell = shellRef.current;
    if (!shell) return typeof window === "undefined" ? 0 : window.innerWidth;
    const style = getComputedStyle(shell);
    return shell.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
  }, [shellRef]);
  const getInspectorDefaultWidth = useCallback(
    () => getDefaultInspectorWidth(readShellContentWidth()),
    [readShellContentWidth],
  );
  const inspectorNavigatorWidth = !isCompactWorkspace && navigatorPresentation.laidOut ? sidebarResizer.width : null;
  const getResponsiveInspectorMaxWidth = useCallback(() => {
    const shell = shellRef.current;
    const zoneGap = shell ? Number.parseFloat(getComputedStyle(shell).columnGap) || 0 : 0;
    return getInspectorMaxWidth({
      shellContentWidth: readShellContentWidth(),
      navigatorWidth: inspectorNavigatorWidth,
      zoneGap,
    });
  }, [inspectorNavigatorWidth, readShellContentWidth, shellRef]);
  // Characters per process-log output line at a given inspector width, measured from the log's own CSS.
  const [logLineMetrics, setLogLineMetrics] = useState<LogLineMetrics | null>(null);
  const refreshLogMetrics = useCallback(() => {
    const metrics = measureLogLineMetrics(document.getElementById("workspace-auxiliary-panel"));
    setLogLineMetrics((current) => (
      current && metrics && current.charWidth === metrics.charWidth && current.chrome === metrics.chrome ? current : metrics
    ));
    return metrics;
  }, []);
  useEffect(() => {
    let cancelled = false;
    void document.fonts.ready.then(() => {
      if (!cancelled) refreshLogMetrics();
    });
    return () => {
      cancelled = true;
    };
  }, [refreshLogMetrics]);
  const formatInspectorWidth = useCallback((width: number) => (
    logLineMetrics
      ? translate("layout.inspectorReadout", { width, chars: getLogCharsForWidth(width, logLineMetrics) })
      : `${width}px`
  ), [logLineMetrics, translate]);
  const inspectorReadoutRef = useRef<HTMLSpanElement>(null);
  const showInspectorReadout = useCallback((width: number) => {
    const readout = inspectorReadoutRef.current;
    if (readout) readout.textContent = formatInspectorWidth(width);
  }, [formatInspectorWidth]);
  const snapInspectorWidth = useCallback((width: number) => snapToLogWidth(width, logLineMetrics), [logLineMetrics]);
  const inspectorResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeInspector"),
    cssVariable: "--w-inspector",
    defaultWidth: INSPECTOR_DEFAULT_WIDTH,
    followDefault: true,
    formatValueText: formatInspectorWidth,
    getDefaultWidth: getInspectorDefaultWidth,
    getMaxWidth: getResponsiveInspectorMaxWidth,
    growthDirection: "left",
    maxWidth: INSPECTOR_MAX_WIDTH,
    minWidth: INSPECTOR_MIN_WIDTH,
    onLiveWidth: showInspectorReadout,
    snapWidth: snapInspectorWidth,
    storageKey: INSPECTOR_WIDTH_STORAGE_KEY,
    widthRef: inspectorWidthRef,
  });
  const inspectorPanelRef = inspectorResizer.panelRef;
  // The shell carries --w-inspector so the deck slot and the navigator clamp read the same width.
  const setShellNode = useCallback((node: HTMLDivElement | null) => {
    shellRef.current = node;
    inspectorPanelRef.current = node;
  }, [inspectorPanelRef, shellRef]);
  // The readout shows during a pointer drag and while the edge has keyboard focus. A press focuses the
  // edge too, so the press marks itself first and that focus does not count as keyboard focus.
  const [inspectorHandleKeyboardFocus, setInspectorHandleKeyboardFocus] = useState(false);
  const inspectorHandlePressRef = useRef(false);
  const inspectorReadoutVisible = inspectorResizer.isResizing || inspectorHandleKeyboardFocus;
  // Each preset and each touch of the inspector edge supersedes a 로그 width still waiting for fonts.
  const logPresetTokenRef = useRef(0);
  return {
    inspectorResizer,
    logLineMetrics,
    refreshLogMetrics,
    formatInspectorWidth,
    inspectorReadoutRef,
    setShellNode,
    setInspectorHandleKeyboardFocus,
    inspectorHandlePressRef,
    inspectorReadoutVisible,
    logPresetTokenRef,
  };
}

export type InspectorSizing = ReturnType<typeof useInspectorSizing>;

/** The header's layout presets (대화, 로그, 미리보기) and which one the current layout matches. */
export function useLayoutPresets({
  sizing: { logLineMetrics, inspectorResizer, logPresetTokenRef, refreshLogMetrics },
  showAuxiliaryDeck,
  deckPresentation,
  workspaceLayout,
  selectWorkspaceView,
  setInspectorOpen,
  dispatchWorkspaceLayout,
}: {
  sizing: InspectorSizing;
  showAuxiliaryDeck: boolean;
  deckPresentation: ReturnType<typeof getDeckPresentation>;
  workspaceLayout: WorkspaceLayoutState;
  selectWorkspaceView: (view: WorkspaceViewId, restoreFocus?: boolean) => void;
  setInspectorOpen: (open: boolean) => void;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
}) {
  // Layout presets. 대화 closes the inspector; 로그 opens the process log at 120 characters per line;
  // 미리보기 opens the files view widened into the transcript's place (the '패널 넓게 보기' state). The
  // active preset is read back from that state, so a drag off the 120-character width deselects 로그.
  const logPresetWidth = logLineMetrics
    ? clampPanelWidth(
      getWidthForLogChars(LOG_PRESET_CHARS, logLineMetrics),
      INSPECTOR_MIN_WIDTH,
      inspectorResizer.separatorProps["aria-valuemax"],
    )
    : null;
  const activeLayoutPreset: LayoutPreset | null = !showAuxiliaryDeck
    ? "chat"
    : deckPresentation.expanded
      ? (workspaceLayout.activeView === "files" ? "preview" : null)
      : workspaceLayout.activeView === "process" && logPresetWidth !== null && Math.abs(inspectorResizer.width - logPresetWidth) <= 1
        ? "log"
        : null;
  const setInspectorPanelWidth = inspectorResizer.setPanelWidth;
  const applyLayoutPreset = useCallback((preset: LayoutPreset) => {
    const token = ++logPresetTokenRef.current;
    if (preset === "chat") {
      selectWorkspaceView("chat");
      setInspectorOpen(false);
      return;
    }
    setInspectorOpen(true);
    selectWorkspaceView(preset === "log" ? "process" : "files");
    dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: preset === "preview" });
    if (preset !== "log") return;
    // Measure once the process view is laid out, so a real output line on screen wins over the probe.
    void document.fonts.ready.then(() => {
      requestAnimationFrame(() => {
        if (token !== logPresetTokenRef.current) return;
        const metrics = refreshLogMetrics();
        if (metrics) setInspectorPanelWidth(getWidthForLogChars(LOG_PRESET_CHARS, metrics), { forcePersist: true });
      });
    });
  }, [dispatchWorkspaceLayout, logPresetTokenRef, refreshLogMetrics, selectWorkspaceView, setInspectorOpen, setInspectorPanelWidth]);
  return { activeLayoutPreset, applyLayoutPreset };
}

/** The pinned inspector's drag edge. */
export function InspectorResizeHandle({
  sizing: { inspectorResizer, inspectorHandlePressRef, logPresetTokenRef, refreshLogMetrics, setInspectorHandleKeyboardFocus },
  translate,
}: {
  sizing: InspectorSizing;
  translate: Translate;
}) {
  return (
    <div
      {...inspectorResizer.separatorProps}
      aria-controls="workspace-auxiliary-panel"
      className={`panel-resize-handle inspector-resize-handle${inspectorResizer.isResizing ? " is-resizing" : ""}`}
      data-resize-handle="inspector"
      title={`${translate("layout.resizeInspector")}: ${translate("layout.resizeHint")}`}
      onPointerDownCapture={() => {
        inspectorHandlePressRef.current = true;
        logPresetTokenRef.current += 1;
      }}
      onFocus={() => {
        refreshLogMetrics();
        setInspectorHandleKeyboardFocus(!inspectorHandlePressRef.current);
        inspectorHandlePressRef.current = false;
      }}
      onBlur={() => {
        inspectorHandlePressRef.current = false;
        setInspectorHandleKeyboardFocus(false);
      }}
      onKeyDown={(event) => {
        setInspectorHandleKeyboardFocus(true);
        logPresetTokenRef.current += 1;
        inspectorResizer.separatorProps.onKeyDown(event);
      }}
    />
  );
}
