"use client";
import { Surface, dom, widget } from "@/components/workbench";

import { useCallback, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import type { ChatJumpRequest } from "../ChatWindow";
import { PaletteTranscriptSearch } from "../PaletteTranscriptSearch";
import type { SessionActivity } from "../SessionSidebar";
import type { ResourceTab } from "../workspace/ResourcePanel";
import { WorkbenchIcon, type WorkbenchIconName } from "../workspace/WorkbenchIcon";
import type { Locale } from "@/lib/i18n/types";
import type { NavigatorPresentation, WorkspaceLayoutState, WorkspaceViewId } from "@/lib/workspace-layout";
import { WORKSPACE_VIEW_IDS } from "@/lib/workspace-layout";
import type { SessionInfo } from "@/lib/types";
import { LAYOUT_PRESETS, type LayoutPreset } from "./inspector-sizing";
import type { SetState, Translate, WorkspaceLayoutDispatch } from "./types";

// The command palette and the compact drawer hand focus to their first control;
// the palette traps Tab inside, the drawer's background is inert instead.
export const TRANSIENT_LAYER_FOCUSABLE_SELECTOR =
  "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

/** 명령 팔레트의 보기 행 아이콘(목업 palette.webp). 현재 보기는 아이콘 대신 체크를 보인다. */
const PALETTE_VIEW_ICONS: Record<WorkspaceViewId, WorkbenchIconName> = {
  chat: "message-square",
  process: "list-tree",
  subagents: "bot",
  files: "file-text",
  resource: "users",
  sidechat: "messages-square",
  efficiency: "gauge",
  plugins: "puzzle",
  memory: "brain",
};

/** The command palette (Ctrl K): transcript search, sessions waiting for input, views, shortcuts and screen commands. */
export function CommandPalette({
  commandPaletteRef,
  dispatchWorkspaceLayout,
  requestComposerFocus,
  locale,
  translate,
  selectWorkspaceView,
  chatJumpIdRef,
  setChatJump,
  handleSelectSession,
  sessionActivity,
  workspaceLayout,
  setResourceTab,
  viewLabels,
  handleSidebarToggle,
  navigatorPresentation,
  toggleWideChat,
  wideChat,
  wideShell,
  inspectorPinned,
  applyLayoutPreset,
  setSettingsConfigOpen,
}: {
  commandPaletteRef: RefObject<HTMLDivElement | null>;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
  requestComposerFocus: () => void;
  locale: Locale;
  translate: Translate;
  selectWorkspaceView: (view: WorkspaceViewId, restoreFocus?: boolean) => void;
  chatJumpIdRef: RefObject<number>;
  setChatJump: SetState<ChatJumpRequest | null>;
  handleSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  sessionActivity: SessionActivity;
  workspaceLayout: WorkspaceLayoutState;
  setResourceTab: SetState<ResourceTab>;
  viewLabels: Record<WorkspaceViewId, string>;
  handleSidebarToggle: () => void;
  navigatorPresentation: NavigatorPresentation;
  toggleWideChat: () => void;
  wideChat: boolean;
  wideShell: boolean;
  inspectorPinned: boolean;
  applyLayoutPreset: (preset: LayoutPreset) => void;
  setSettingsConfigOpen: SetState<boolean>;
}) {
  const handleCommandPaletteKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // ↑↓ walk the command rows. The search field's own handler already moved focus into its
      // results when there are any, and the result list keeps its own arrows.
      const container = commandPaletteRef.current;
      const target = event.target as HTMLElement;
      if (!container || event.nativeEvent.isComposing || document.activeElement !== target) return;
      if (target.closest(".palette-search-results")) return;
      const rows = Array.from(container.querySelectorAll<HTMLElement>(".workspace-command-list button"));
      if (rows.length === 0) return;
      const down = event.key === "ArrowDown";
      const index = rows.indexOf(target);
      if (index < 0 && !down) return;
      event.preventDefault();
      if (index < 0) rows[0].focus();
      else if (!down && index === 0) container.querySelector<HTMLElement>(".palette-search-field > input")?.focus();
      else rows[(index + (down ? 1 : -1)) % rows.length].focus();
      return;
    }
    if (event.key !== "Tab") return;
    const container = commandPaletteRef.current;
    if (!container) return;
    const focusable = Array.from(container.querySelectorAll<HTMLElement>(TRANSIENT_LAYER_FOCUSABLE_SELECTOR));
    if (focusable.length === 0) return;
    const edge = event.shiftKey ? focusable[0] : focusable[focusable.length - 1];
    const active = document.activeElement;
    if (active !== edge && container.contains(active)) return;
    event.preventDefault();
    (event.shiftKey ? focusable[focusable.length - 1] : focusable[0]).focus();
  }, [commandPaletteRef]);

  return (
    <Surface name="palette" facts={[
        sessionActivity.waiting.length,
        navigatorPresentation.presented,
        wideShell,
        inspectorPinned
    ]} bindings={{
      workspaceCommandLayer: () => dom<"div">({
        onMouseDown: (event) => {
          if (event.target !== event.currentTarget) return;
          dispatchWorkspaceLayout({ type: "close-layer" });
          requestComposerFocus();
        },
      }),
      workspaceCommandPalette: () => dom<"div">({
        ref: commandPaletteRef,
        onKeyDown: handleCommandPaletteKeyDown,
        "aria-label": locale === "ko" ? "명령 팔레트" : "Command palette",
      }),
      paletteTranscriptSearch: () => widget(PaletteTranscriptSearch, {
        t: translate,
        onPick: (session, hit) => {
          dispatchWorkspaceLayout({ type: "close-layer" });
          selectWorkspaceView("chat", false);
          chatJumpIdRef.current += 1;
          setChatJump({ id: chatJumpIdRef.current, sessionId: session.id, entryId: hit.entryId });
          handleSelectSession(session);
        },
      }),
      workspaceCommandGroup: () => dom<"div">({ "aria-label": translate("workbench.needsInput") }),
      sessionActivityRows: () => sessionActivity.waiting.map((session) => (
        <button
          key={`waiting-${session.id}`}
          type="button"
          className="workspace-command-waiting"
          onClick={() => {
            dispatchWorkspaceLayout({ type: "close-layer" });
            selectWorkspaceView("chat", true);
            handleSelectSession(session);
          }}
        >
          <span>
            <span className="workbench-lamp" data-kind="input" aria-hidden="true" />
            {session.name?.trim() || session.firstMessage?.trim() || session.id}
          </span>
          <small>{translate("workbench.needsInput")}</small>
        </button>
      )),
      workspaceCommandGroup2: () => dom<"div">({ "aria-label": translate("palette.groupViews") }),
      viewRows: () => WORKSPACE_VIEW_IDS.map((view) => (
        <button
          key={view}
          type="button"
          aria-current={workspaceLayout.activeView === view ? "true" : undefined}
          onClick={() => {
            if (view === "resource") setResourceTab("accounts");
            selectWorkspaceView(view, true);
          }}
        >
          <span><WorkbenchIcon name={workspaceLayout.activeView === view ? "check" : PALETTE_VIEW_ICONS[view]} />{viewLabels[view]}</span>
          <small>{workspaceLayout.activeView === view ? (locale === "ko" ? "현재 보기" : "Current view") : ""}</small>
        </button>
      )),
      workspaceCommandGroup3: () => dom<"div">({ "aria-label": translate("palette.groupShortcuts") }),
      resourceRows: () => (["usage", "models"] as const).map((tab) => (
        <button
          key={tab}
          type="button"
          onClick={() => {
            setResourceTab(tab);
            selectWorkspaceView("resource", false);
          }}
        >
          <span><WorkbenchIcon name={tab === "usage" ? "user-round" : "chart-column"} />{tab === "usage" ? "계정 한도" : "모델 통계"}</span>
        </button>
      )),
      workspaceCommandGroup4: () => dom<"div">({ "aria-label": translate("palette.groupScreen") }),
      handleSidebarToggle: () => dom<"button">({ onClick: handleSidebarToggle }),
      workbenchIcon: () => widget(WorkbenchIcon, { name: "panel-left" }),
      toggleWideChat: () => dom<"button">({ onClick: toggleWideChat }),
      workbenchIcon2: () => widget(WorkbenchIcon, { name: "maximize-2" }),
      translate: () => translate(wideChat ? "palette.wideChatOff" : "palette.wideChatOn"),
      presets: () => LAYOUT_PRESETS.map((preset) => (
        <button key={preset.id} type="button" onClick={() => applyLayoutPreset(preset.id)}>
          <span><WorkbenchIcon name="panel-right" />{translate("palette.layoutPreset", { name: translate(preset.label) })}</span>
        </button>
      )),
      settings: () => dom<"button">({
        onClick: () => {
          dispatchWorkspaceLayout({ type: "close-layer" });
          setSettingsConfigOpen(true);
        },
      }),
      workbenchIcon3: () => widget(WorkbenchIcon, { name: "settings" }),
    }} translate={translate} />
  );
}
