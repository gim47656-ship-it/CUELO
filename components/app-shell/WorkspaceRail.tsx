"use client";
import { surface, dom, widget } from "@/components/workbench";

import type { ReactNode } from "react";
import type { NavigatorMode } from "@/lib/navigator-modes";
import { UPKEEP_TEXT } from "../upkeep/text";
import type { SessionActivity } from "../SessionSidebar";
import { CueloMark, WorkbenchIcon, type WorkbenchIconName } from "../workspace/WorkbenchIcon";
import type { SetState, Translate, WorkspaceLayoutDispatch } from "./types";

/**
 * The rail names places: the list column's 프로젝트 / 우선순위, the 통역 screen, and the 보안점검, 보수
 * and 설정 places at its foot.
 */
export function WorkspaceRail({
  translate,
  navigatorMode,
  sidePlaceOpen,
  sessionActivity,
  openListPlace,
  translatorTabLabel,
  translatorOpen,
  setTranslatorActive,
  securityOpen,
  setSecurityActive,
  upkeepOpen,
  setUpkeepActive,
  settingsConfigOpen,
  setSettingsConfigOpen,
  isCompactWorkspace,
  setCompactDrawerOpen,
  setActiveTopPanel,
  dispatchWorkspaceLayout,
}: {
  translate: Translate;
  navigatorMode: NavigatorMode;
  sidePlaceOpen: boolean;
  sessionActivity: SessionActivity;
  openListPlace: (mode: NavigatorMode) => void;
  translatorTabLabel: string;
  translatorOpen: boolean;
  setTranslatorActive: (active: boolean) => void;
  securityOpen: boolean;
  setSecurityActive: (active: boolean) => void;
  upkeepOpen: boolean;
  setUpkeepActive: (active: boolean) => void;
  settingsConfigOpen: boolean;
  setSettingsConfigOpen: SetState<boolean>;
  isCompactWorkspace: boolean;
  setCompactDrawerOpen: (open: boolean) => void;
  setActiveTopPanel: SetState<"branches" | "system" | "session" | null>;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
}) {
  const railItem = (
    key: string,
    icon: WorkbenchIconName,
    label: string,
    current: boolean,
    onClick: () => void,
    extra?: ReactNode,
  ) => (
    surface("rail_button", [], {
      workspaceRailItem: () => dom<"button">({ key, "aria-current": current ? "page" : undefined, title: label, onClick }),
      workbenchIcon: () => widget(WorkbenchIcon, { name: icon }),
      label: () => label,
      extra: () => extra,
    })
  );
  return (
    surface("rail", [], {
      workspaceRail: () => dom<"nav">({ "aria-label": translate("workbench.places") }),
      cueloMark: () => widget(CueloMark, {}),
      projects: () => railItem("projects", "folder", translate("sidebar.projects"), !sidePlaceOpen && navigatorMode === "projects", () => openListPlace("projects")),
      priority: () => railItem(
        "priority",
        "list-ordered",
        translate("navigator.priority"),
        !sidePlaceOpen && navigatorMode === "priority",
        () => openListPlace("priority"),
        sessionActivity.waiting.length > 0 ? (
          <span className="workspace-rail-badge" aria-label={translate("workbench.needsInputCount", { count: sessionActivity.waiting.length })}>
            {sessionActivity.waiting.length}
          </span>
        ) : undefined,
      ),
      translator: () => railItem("translator", "languages", translatorTabLabel, translatorOpen, () => setTranslatorActive(!translatorOpen)),
      security: () => railItem("security", "shield-check", "보안점검", securityOpen, () => {
        if (isCompactWorkspace) setCompactDrawerOpen(false);
        setSecurityActive(true);
      }),
      upkeep: () => railItem("upkeep", "activity", UPKEEP_TEXT.menu, upkeepOpen, () => {
        if (isCompactWorkspace) setCompactDrawerOpen(false);
        setUpkeepActive(true);
      }),
      settings: () => railItem("settings", "settings", translate("common.settings"), settingsConfigOpen, () => {
        setActiveTopPanel(null);
        dispatchWorkspaceLayout({ type: "close-layer" });
        if (isCompactWorkspace) setCompactDrawerOpen(false);
        setSettingsConfigOpen(true);
      }),
    })
  );
}
