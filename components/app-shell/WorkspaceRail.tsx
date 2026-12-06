"use client";

import { useCallback, useRef, useState, type ReactNode } from "react";
import type { NavigatorMode } from "@/lib/navigator-modes";
import { OPTIONAL_RAIL_PLACES, toggleRailPinStored, useRailPins, type OptionalRailPlace } from "@/lib/rail-pins";
import { UPKEEP_TEXT } from "../upkeep/text";
import type { SessionActivity } from "../SessionSidebar";
import { CueloMark, WorkbenchIcon, type WorkbenchIconName } from "../workspace/WorkbenchIcon";
import { SessionRowMenu, type SessionRowMenuItem } from "../workspace/SessionRowMenu";
import type { SetState, Translate, WorkspaceLayoutDispatch } from "./types";

/**
 * The rail names places: the list column's 프로젝트 / 우선순위, the 통역 screen, and the 보수
 * and 설정 places at its foot. 프로젝트 and 설정 always stay; the others stay while pinned, and
 * 더 보기 opens any of them and pins or unpins it. It stays beside 통역 and 보수: 프로젝트 or
 * 우선순위 leaves the open place for the conversation, the other place replaces it.
 */
export function WorkspaceRail({
  translate,
  navigatorMode,
  placeOpen,
  sessionActivity,
  openListPlace,
  translatorTabLabel,
  translatorOpen,
  setTranslatorActive,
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
  placeOpen: boolean;
  sessionActivity: SessionActivity;
  openListPlace: (mode: NavigatorMode) => void;
  translatorTabLabel: string;
  translatorOpen: boolean;
  setTranslatorActive: (active: boolean) => void;
  upkeepOpen: boolean;
  setUpkeepActive: (active: boolean) => void;
  settingsConfigOpen: boolean;
  setSettingsConfigOpen: SetState<boolean>;
  isCompactWorkspace: boolean;
  setCompactDrawerOpen: (open: boolean) => void;
  setActiveTopPanel: SetState<"branches" | "system" | "session" | null>;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
}) {
  const pins = useRailPins();
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const closeMoreMenu = useCallback(() => setMoreMenu(null), []);
  const moreButtonRef = useRef<HTMLButtonElement>(null);

  const railItem = (
    key: string,
    icon: WorkbenchIconName,
    label: string,
    current: boolean,
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => void,
    extra?: ReactNode,
    menuProps?: { expanded: boolean; title: string; ref: React.RefObject<HTMLButtonElement | null> },
  ) => (
    <button
      ref={menuProps?.ref}
      key={key}
      type="button"
      className="workspace-rail-item"
      aria-current={current ? "page" : undefined}
      aria-haspopup={menuProps ? "menu" : undefined}
      aria-expanded={menuProps ? menuProps.expanded : undefined}
      title={menuProps?.title ?? label}
      onClick={onClick}
    >
      <WorkbenchIcon name={icon} />
      <span className="workspace-rail-label">{label}</span>
      {extra}
    </button>
  );

  const places: Record<OptionalRailPlace, { icon: WorkbenchIconName; label: string; current: boolean; open: () => void; extra?: ReactNode }> = {
    priority: {
      icon: "list-ordered",
      label: translate("navigator.priority"),
      current: !placeOpen && navigatorMode === "priority",
      open: () => openListPlace("priority"),
      extra: sessionActivity.waiting.length > 0 ? (
        <span className="workspace-rail-badge" aria-label={translate("workbench.needsInputCount", { count: sessionActivity.waiting.length })}>
          {sessionActivity.waiting.length}
        </span>
      ) : undefined,
    },
    translator: {
      icon: "languages",
      label: translatorTabLabel,
      current: translatorOpen,
      open: () => {
        if (isCompactWorkspace && !translatorOpen) setCompactDrawerOpen(false);
        setTranslatorActive(!translatorOpen);
      },
    },
    upkeep: {
      icon: "activity",
      label: UPKEEP_TEXT.menu,
      current: upkeepOpen,
      open: () => {
        if (isCompactWorkspace) setCompactDrawerOpen(false);
        setUpkeepActive(true);
      },
    },
  };
  const pinnedPlace = (place: OptionalRailPlace) => {
    if (!pins[place]) return null;
    const { icon, label, current, open, extra } = places[place];
    return railItem(place, icon, label, current, open, extra);
  };
  // 더 보기 marks the current place when that place is not on the rail itself.
  const moreCurrent = OPTIONAL_RAIL_PLACES.some((place) => !pins[place] && places[place].current);
  const moreItems: SessionRowMenuItem[] = moreMenu ? [
    ...OPTIONAL_RAIL_PLACES.map((place) => ({ id: `open-${place}`, label: places[place].label, onSelect: places[place].open })),
    ...OPTIONAL_RAIL_PLACES.map((place, index) => ({
      id: `pin-${place}`,
      label: translate("railPins.pin", { place: places[place].label }),
      checked: pins[place],
      separatorBefore: index === 0,
      onSelect: () => toggleRailPinStored(place),
    })),
  ] : [];

  return (
    <nav className="workspace-rail" aria-label={translate("workbench.places")}>
      <span className="workspace-rail-logo" title="CUELO"><CueloMark size={30} /></span>
      {railItem("projects", "folder", translate("sidebar.projects"), !placeOpen && navigatorMode === "projects", () => openListPlace("projects"))}
      {pinnedPlace("priority")}
      {pinnedPlace("translator")}
      {railItem(
        "more",
        "ellipsis",
        translate("railPins.more"),
        moreCurrent,
        (event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setMoreMenu((open) => (open ? null : { x: rect.right + 4, y: rect.top }));
        },
        undefined,
        { expanded: moreMenu !== null, title: translate("railPins.moreTitle"), ref: moreButtonRef },
      )}
      <span className="workspace-rail-spacer" />
      {pinnedPlace("upkeep")}
      {railItem("settings", "settings", translate("common.settings"), settingsConfigOpen, () => {
        setActiveTopPanel(null);
        dispatchWorkspaceLayout({ type: "close-layer" });
        if (isCompactWorkspace) setCompactDrawerOpen(false);
        setSettingsConfigOpen(true);
      })}
      {moreMenu && (
        <SessionRowMenu label={translate("railPins.menu")} x={moreMenu.x} y={moreMenu.y} items={moreItems} onClose={closeMoreMenu} anchorRef={moreButtonRef} />
      )}
    </nav>
  );
}
