"use client";
import { surface, widget } from "@/components/workbench";

import type { ComponentProps, Dispatch, SetStateAction } from "react";
import { SessionSidebar, type SessionActivity } from "../SessionSidebar";
import { SidebarUsage } from "../SidebarUsage";
import { OmpUpdateIndicator } from "../OmpUpdateIndicator";
import { RepoSyncIndicator } from "../RepoSyncIndicator";
import { TranslatorPanel } from "../translator/TranslatorPanel";
import { SessionBesideContext, type SessionBesideControls } from "../workspace/session-beside";
import type { OAuthReloginTarget } from "../ModelsConfig";
import type { ResourceTab } from "../workspace/ResourcePanel";
import type { useUsageSnapshot } from "@/hooks/useUsageSnapshot";
import type { WorkspaceViewId } from "@/lib/workspace-layout";

type SessionListProps = Omit<ComponentProps<typeof SessionSidebar>, "translatorPanel" | "onActivityChange">;

/** The navigator column: the session list inside the 옆 창 context, then the usage, update and sync footer. */
export function SidebarContent({
  sessionListProps,
  besideControls,
  isCompactWorkspace,
  setCompactDrawerOpen,
  setSessionActivity,
  usage,
  setResourceTab,
  selectWorkspaceView,
  openRelogin,
}: {
  sessionListProps: SessionListProps;
  besideControls: SessionBesideControls | null;
  isCompactWorkspace: boolean;
  setCompactDrawerOpen: (open: boolean) => void;
  setSessionActivity: Dispatch<SetStateAction<SessionActivity>>;
  usage: ReturnType<typeof useUsageSnapshot>;
  setResourceTab: (tab: ResourceTab) => void;
  selectWorkspaceView: (view: WorkspaceViewId, restoreFocus?: boolean) => void;
  openRelogin: (target: OAuthReloginTarget) => void;
}) {
  return (
    surface("sidebar", [], {
      sessionBesideContextProvider: () => widget(SessionBesideContext.Provider, { value: besideControls }),
      sessionSidebar: () => widget(SessionSidebar, {
        ...sessionListProps,
        translatorPanel: (
          // 넓은 화면에서는 보기를 고르는 순간 가운데가 이미 통역 화면이다. 드로어에서만 드로어를
          // 닫고 뒤의 통역 화면을 보여 주는 버튼이 필요하다.
          <TranslatorPanel onOpen={isCompactWorkspace ? () => setCompactDrawerOpen(false) : undefined} />
        ),
        onActivityChange: setSessionActivity,
      }),
      sidebarUsage: () => widget(SidebarUsage, {
        usage,
        onOpen: () => {
          setResourceTab("usage");
          selectWorkspaceView("resource", false);
        },
        onRelogin: openRelogin,
      }),
      ompUpdateIndicator: () => widget(OmpUpdateIndicator, {}),
      repoSyncIndicator: () => widget(RepoSyncIndicator, {}),
    })
  );
}
