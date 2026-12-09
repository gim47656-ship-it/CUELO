"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ActionButton, Icon, Menu } from "@seed-design/react";
import { ComputerTakeoverControl } from "../ComputerTakeoverControl";
import { NotificationPermission, type useNotificationPermission } from "../NotificationPermission";
import type { SessionActivity } from "../SessionSidebar";
import { WorkbenchIcon } from "../workspace/WorkbenchIcon";
import type { useTheme } from "@/hooks/useTheme";
import { autoNameBlockReason } from "@/lib/auto-name";
import { getFileName } from "@/lib/file-paths";
import type { Locale, LocalePlugin } from "@/lib/i18n/types";
import type { SessionStatsInfo } from "@/lib/omp-types";
import type { SessionInfo, SubagentSnapshot } from "@/lib/types";
import type { NavigatorPresentation } from "@/lib/workspace-layout";
import { LAYOUT_PRESETS, type LayoutPreset } from "./inspector-sizing";
import type { useProjectTrust } from "./project-trust";
import type { SetState, Translate, WorkspaceLayoutDispatch } from "./types";

type AutoNameStatus =
  | { kind: "idle" }
  | { kind: "naming" }
  | { kind: "success" }
  | { kind: "error"; message: string };
/** Below this header width the 넓게 toggle keeps only its icon. */
const HEADER_WIDE_LABEL_MIN_WIDTH = 880;

/** 상단 상태줄용 SubAgent 동시 실행 상한. 설정 화면에서만 바뀌므로 마운트 시 1회만 읽는다. */
export function useSubagentCap() {
  const [subagentCap, setSubagentCap] = useState<number | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/settings", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const data = await response.json() as {
          fields?: Array<{ path?: string; value?: unknown; defaultValue?: unknown }>;
        };
        const field = data.fields?.find((item) => item.path === "task.maxConcurrency");
        const raw = field?.value ?? field?.defaultValue;
        const cap = typeof raw === "number"
          ? raw
          : typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
        // 0은 Unlimited이므로 상한 미상과 같게 두고 분모를 붙이지 않는다.
        if (!controller.signal.aborted && Number.isFinite(cap) && cap > 0) setSubagentCap(cap);
      })
      .catch(() => {
        // 상한은 장식용 정보다. 설정 조회가 실패하면 미상으로 남기고 조용히 지나간다.
      });
    return () => controller.abort();
  }, []);
  return subagentCap;
}

/** The header's session identity and run status, and the window title that follows them. */
export function describeSession({
  activeCwd,
  selectedSession,
  effectiveNewSessionCwd,
  translate,
  subagents,
  mainNeedsInput,
  mainWaiting,
  sessionBusy,
  subagentCap,
}: {
  activeCwd: string | null;
  selectedSession: SessionInfo | null;
  effectiveNewSessionCwd: string | null;
  translate: Translate;
  subagents: SubagentSnapshot[];
  mainNeedsInput: boolean;
  mainWaiting: boolean;
  sessionBusy: boolean;
  subagentCap: number | null;
}) {
  const activeCwdName = activeCwd ? getFileName(activeCwd) || activeCwd : null;
  // The project this conversation actually runs in, which can differ from the navigator's folder.
  const conversationCwd = selectedSession?.cwd ?? effectiveNewSessionCwd;
  const conversationProjectName = conversationCwd ? getFileName(conversationCwd) || conversationCwd : null;
  const sessionTitle = selectedSession?.name?.trim()
    || selectedSession?.firstMessage?.trim()
    || (effectiveNewSessionCwd ? translate("i18n.newSession") : activeCwdName)
    || "CUELO";
  const normalizedSessionTitle = sessionTitle.replace(/\s+/g, " ").trim();
  const boundedSessionTitle = normalizedSessionTitle.length > 96
    ? `${normalizedSessionTitle.slice(0, 93)}…`
    : normalizedSessionTitle;
  const windowTitle = activeCwdName
    ? `${boundedSessionTitle} — ${activeCwdName} — CUELO`
    : `${boundedSessionTitle} — CUELO`;
  // Only document.title carries the 96-char cap; the tooltip must stay readable in full.
  // 상태줄이 상태 요약만 표시하게 되어, 세션 부가정보(경로/메모리 전용 여부)는 여기로 모은다.
  const sessionIdentityBase = activeCwdName
    ? `${normalizedSessionTitle} — ${activeCwdName}`
    : normalizedSessionTitle;
  const sessionIdentityTooltip = selectedSession?.transient
    ? `${sessionIdentityBase} · ${translate("session.inMemory")}`
    : sessionIdentityBase;
  const liveSubagentCount = subagents.filter(
    (snapshot) => snapshot.status === "pending" || snapshot.status === "running",
  ).length;
  // 상태 우선순위: 사용자 응답 대기 > 의존성 대기 > 실행 중 > 사용자 입력 대기.
  const mainStatusGlyph = mainNeedsInput ? "⚠" : mainWaiting ? "○" : sessionBusy ? "●" : "○";
  const mainStatusLabel = mainNeedsInput
    ? translate("workspace.mainAttention")
    : mainWaiting
      ? translate("workspace.mainWaiting")
      : sessionBusy
        ? translate("workspace.mainWorking")
        : translate("workspace.mainIdle");
  // 상한을 모르거나 0(Unlimited)이면 분모 없이 실행 수만 적는다.
  const mainStatusSummary =
    `${mainStatusGlyph} Main ${mainStatusLabel} · Sub ${liveSubagentCount}${subagentCap ? `/${subagentCap}` : ""}`;
  return {
    sessionTitle,
    boundedSessionTitle,
    windowTitle,
    sessionIdentityTooltip,
    conversationProjectName,
    mainStatusSummary,
  };
}

export function useWindowTitle(windowTitle: string) {
  useEffect(() => {
    const syncWindowTitle = () => {
      if (document.title !== windowTitle) document.title = windowTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [windowTitle]);
}

/** The more menu's 제목 생성: the request, its status line, and why it is unavailable. */
export function useAutoName({
  selectedSession,
  sessionStats,
  activeSessionIdRef,
  setActiveTopPanel,
  setRefreshKey,
  setSelectedSession,
  setSessionStats,
  translate,
}: {
  selectedSession: SessionInfo | null;
  sessionStats: SessionStatsInfo | null;
  activeSessionIdRef: RefObject<string | null>;
  setActiveTopPanel: SetState<"branches" | "system" | "session" | null>;
  setRefreshKey: SetState<number>;
  setSelectedSession: SetState<SessionInfo | null>;
  setSessionStats: SetState<SessionStatsInfo | null>;
  translate: Translate;
}) {
  const [autoNameStatus, setAutoNameStatus] = useState<AutoNameStatus>({ kind: "idle" });
  const autoNameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    };
  }, []);

  const handleAutoName = useCallback(async () => {
    const sessionId = selectedSession?.id;
    if (!sessionId || autoNameStatus.kind === "naming") return;
    if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    setActiveTopPanel(null);
    setAutoNameStatus({ kind: "naming" });

    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/auto-name`, {
        method: "POST",
      });
      const body = (await response.json().catch(() => ({}))) as { title?: string; error?: string };
      if (!response.ok || !body.title) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }

      const title = body.title.trim();
      setRefreshKey((key) => key + 1);
      if (activeSessionIdRef.current !== sessionId) return;
      setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
      setSessionStats((current) => current?.sessionId === sessionId ? { ...current, sessionName: title } : current);
      setAutoNameStatus({ kind: "success" });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 1800);
    } catch (error) {
      if (activeSessionIdRef.current !== sessionId) return;
      const message = error instanceof Error ? error.message : String(error);
      setAutoNameStatus({ kind: "error", message });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 5000);
    }
  }, [activeSessionIdRef, autoNameStatus.kind, selectedSession?.id, setActiveTopPanel, setRefreshKey, setSelectedSession, setSessionStats]);

  useEffect(() => {
    if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    setAutoNameStatus({ kind: "idle" });
  }, [selectedSession?.id]);
  const autoNameBlock = autoNameBlockReason(selectedSession, sessionStats?.userMessages);
  const autoNameDisabledReason = autoNameBlock === "unsaved"
    ? translate("title.unsaved")
    : autoNameBlock === "no-messages" ? translate("title.noMessages") : null;
  const autoNameHint = autoNameDisabledReason
    ?? (autoNameStatus.kind === "error" ? autoNameStatus.message : null);
  const autoNameLabel = autoNameStatus.kind === "naming"
    ? translate("title.generating")
    : autoNameStatus.kind === "success"
      ? translate("title.updated")
      : autoNameStatus.kind === "error"
        ? translate("title.failed")
        : translate("title.generate");
  return { autoNameStatus, handleAutoName, autoNameDisabledReason, autoNameLabel, autoNameHint };
}

/** The workspace header: navigator toggle, session identity and status, layout controls and the more menu. */
export function WorkspaceHeader({
  sidebarToggleRef,
  handleSidebarToggle,
  navigatorPresentation,
  translate,
  locale,
  setLocale,
  supportedLocales,
  toggleTheme,
  themeLabelKey,
  notificationPermission,
  isCompactWorkspace,
  sessionIdentityTooltip,
  conversationProjectName,
  boundedSessionTitle,
  mainStatusSummary,
  sessionActivity,
  geminiSelected,
  autoName: { autoNameStatus, handleAutoName, autoNameDisabledReason, autoNameLabel, autoNameHint },
  showChat,
  trust: { projectTrust, setProjectTrustError, setProjectTrustDialogOpen, setProjectTrustRefreshKey },
  setActiveTopPanel,
  dispatchWorkspaceLayout,
  selectedSession,
  selectedSessionId,
  sessionBusy,
  wideShell,
  inspectorPinned,
  activeLayoutPreset,
  applyLayoutPreset,
  toggleWideChat,
  wideChat,
  toggleAuxiliaryPanel,
  showAuxiliaryDeck,
  moreMenuOpen,
  setMoreMenuOpen,
  setUnansweredOpen,
  openSessionStatsPanel,
  handleViewFullHistory,
  toggleTopPanel,
  setCompactDrawerOpen,
  setSettingsConfigOpen,
}: {
  sidebarToggleRef: RefObject<HTMLButtonElement | null>;
  handleSidebarToggle: () => void;
  navigatorPresentation: NavigatorPresentation;
  translate: Translate;
  locale: Locale;
  setLocale: (locale: Locale) => void;
  supportedLocales: LocalePlugin[];
  toggleTheme: ReturnType<typeof useTheme>["toggleTheme"];
  themeLabelKey: string;
  notificationPermission: ReturnType<typeof useNotificationPermission>;
  isCompactWorkspace: boolean;
  sessionIdentityTooltip: string;
  conversationProjectName: string | null;
  boundedSessionTitle: string;
  mainStatusSummary: string;
  sessionActivity: SessionActivity;
  geminiSelected: boolean;
  autoName: ReturnType<typeof useAutoName>;
  showChat: boolean;
  trust: ReturnType<typeof useProjectTrust>;
  setActiveTopPanel: SetState<"branches" | "system" | "session" | null>;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
  selectedSession: SessionInfo | null;
  selectedSessionId: string | null;
  sessionBusy: boolean;
  wideShell: boolean;
  inspectorPinned: boolean;
  activeLayoutPreset: LayoutPreset | null;
  applyLayoutPreset: (preset: LayoutPreset) => void;
  toggleWideChat: () => void;
  wideChat: boolean;
  toggleAuxiliaryPanel: () => void;
  showAuxiliaryDeck: boolean;
  moreMenuOpen: boolean;
  setMoreMenuOpen: SetState<boolean>;
  setUnansweredOpen: SetState<boolean>;
  openSessionStatsPanel: () => void;
  handleViewFullHistory: () => void;
  toggleTopPanel: (panel: "branches" | "system" | "session") => void;
  setCompactDrawerOpen: (open: boolean) => void;
  setSettingsConfigOpen: SetState<boolean>;
}) {
  const headerRef = useRef<HTMLElement>(null);
  const [headerNarrow, setHeaderNarrow] = useState(false);
  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") setHeaderNarrow(width < HEADER_WIDE_LABEL_MIN_WIDTH);
    });
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  return (
    <header ref={headerRef} className="workspace-header-seam">
      <ActionButton
        ref={sidebarToggleRef}
        className="workspace-header-nav-toggle"
        variant="ghost"
        size="small"
        layout="iconOnly"
        type="button"
        onClick={handleSidebarToggle}
        aria-controls="session-sidebar"
        aria-expanded={navigatorPresentation.presented}
        title={navigatorPresentation.presented ? translate("sidebar.hide") : translate("sidebar.show")}
        aria-label={navigatorPresentation.presented ? translate("sidebar.hide") : translate("sidebar.show")}
      >
        <Icon size="16px" svg={<WorkbenchIcon name={isCompactWorkspace ? "menu" : "panel-left"} />} />
      </ActionButton>
      <div className="workspace-session-identity" title={sessionIdentityTooltip}>
        <div className="workspace-session-where">
          {conversationProjectName && (
            <span className="workspace-session-project">{conversationProjectName}</span>
          )}
          {sessionActivity.running > 0 && (
            <span className="workspace-session-running">
              <span className="workbench-lamp" aria-hidden="true" />
              {translate("workbench.runningCount", { count: sessionActivity.running })}
            </span>
          )}
        </div>
        <strong className="workspace-session-title">{boundedSessionTitle}</strong>
      </div>
      <span className="workspace-session-status" aria-live="polite">{geminiSelected ? "Gemini" : mainStatusSummary}</span>
      {/* Title generation reports through the menu label; keep one live region mounted. */}
      <span className="sr-only" role="status">
        {autoNameStatus.kind === "error" ? autoNameStatus.message : ""}
      </span>
      {showChat && !geminiSelected && projectTrust?.requiresTrust && !projectTrust.trusted && (
        <ActionButton
          className="workspace-header-action"
          variant="ghost"
          size="small"
          color="fg.warning"
          type="button"
          onClick={() => {
            setProjectTrustError(projectTrust.error ? translate("trust.applyFailed", { error: projectTrust.error }) : null);
            setActiveTopPanel(null);
            dispatchWorkspaceLayout({ type: "close-layer" });
            setProjectTrustDialogOpen(true);
            // 예약은 다른 탭·외부 실행이 끝날 때 적용될 수 있어, 열 때 한 번 다시 읽는다.
            if (projectTrust.pending) setProjectTrustRefreshKey((key) => key + 1);
          }}
          title={translate(projectTrust.pending === "grant" ? "trust.pendingBadge" : "trust.resourcesNotLoaded")}
          aria-label={translate(projectTrust.pending === "grant" ? "trust.pendingBadge" : "trust.resourcesNotLoaded")}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
            <path d="M12 8v4" />
            <path d="M12 16h.01" />
          </svg>
          {!isCompactWorkspace && <span>{translate("trust.resourcesNotLoaded")}</span>}
        </ActionButton>
      )}
      {showChat && selectedSessionId && !geminiSelected && (
        <ComputerTakeoverControl sessionId={selectedSessionId} refreshKey={String(sessionBusy)} compact={isCompactWorkspace} />
      )}
      {showChat && !geminiSelected && wideShell && inspectorPinned && (
        <div className="workspace-layout-presets" role="group" aria-label={translate("layout.presets")}>
          {LAYOUT_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="workspace-layout-preset"
              aria-pressed={activeLayoutPreset === preset.id}
              title={translate(preset.title)}
              onClick={() => applyLayoutPreset(preset.id)}
            >
              {translate(preset.label)}
            </button>
          ))}
        </div>
      )}
      {showChat && wideShell && (
        <ActionButton
          className="workspace-wide-toggle"
          variant="ghost"
          size="small"
          layout={headerNarrow ? "iconOnly" : "withText"}
          type="button"
          onClick={toggleWideChat}
          aria-pressed={wideChat}
          title={translate("layout.wideTitle")}
          aria-label={translate("layout.wide")}
        >
          <Icon size="16px" svg={<WorkbenchIcon name="maximize-2" />} />
          {!headerNarrow && <span className="workspace-wide-toggle-label">{translate("layout.wide")}</span>}
        </ActionButton>
      )}
      {showChat && !geminiSelected && (
        <ActionButton
          className="workspace-panel-toggle"
          variant="ghost"
          size="small"
          layout="iconOnly"
          type="button"
          onClick={toggleAuxiliaryPanel}
          aria-controls="workspace-auxiliary-panel"
          aria-pressed={showAuxiliaryDeck}
          title={showAuxiliaryDeck ? translate("inspector.hide") : translate("inspector.show")}
          aria-label={showAuxiliaryDeck ? translate("inspector.hide") : translate("inspector.show")}
        >
          <Icon size="16px" svg={<WorkbenchIcon name="panel-right" />} />
        </ActionButton>
      )}
      <Menu.Root
        open={moreMenuOpen}
        onOpenChange={(open) => setMoreMenuOpen(open)}
        placement="bottom-end"
        // 닫힌 positioner도 portal에 남고 트리거 추적을 멈춘다. absolute면 넓은 창에서 잰
        // 마지막 좌표가 남아 창을 줄인 뒤 문서 폭을 늘리므로, fixed로 스크롤 영역에서 뺀다.
        strategy="fixed"
      >
        <Menu.Trigger asChild>
          <ActionButton
            className="workspace-header-more"
            variant="ghost"
            size="small"
            layout="iconOnly"
            type="button"
            title={locale === "ko" ? "더 보기" : "More"}
            aria-label={locale === "ko" ? "더 보기" : "More"}
          >
            <Icon
              size="16px"
              svg={
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <circle cx="12" cy="5" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="12" cy="19" r="1" />
                </svg>
              }
            />
          </ActionButton>
        </Menu.Trigger>
        <Menu.Positioner>
          <Menu.Content aria-label={locale === "ko" ? "세션 및 환경 메뉴" : "Session and environment menu"}>
            <Menu.ScrollArea>
              <Menu.Group>
                <Menu.GroupLabel>{locale === "ko" ? "세션" : "Session"}</Menu.GroupLabel>
                <Menu.Item onClick={() => setUnansweredOpen(true)}>
                  <Menu.ItemBody><Menu.ItemLabel>{translate("unanswered.title")}</Menu.ItemLabel></Menu.ItemBody>
                </Menu.Item>
                {showChat && !geminiSelected && (
                  <Menu.Item onClick={toggleAuxiliaryPanel}>
                    <Menu.ItemBody>
                      <Menu.ItemLabel>{showAuxiliaryDeck ? translate("inspector.hide") : translate("inspector.show")}</Menu.ItemLabel>
                    </Menu.ItemBody>
                  </Menu.Item>
                )}
                {!geminiSelected && <>
                <Menu.Item onClick={openSessionStatsPanel}>
                  <Menu.ItemBody><Menu.ItemLabel>{translate("session.title")}</Menu.ItemLabel></Menu.ItemBody>
                </Menu.Item>
                <Menu.Item
                  onClick={handleViewFullHistory}
                  disabled={!selectedSession}
                >
                  <Menu.ItemBody>
                    <Menu.ItemLabel>{translate("history.label")}</Menu.ItemLabel>
                    {!selectedSession && (
                      <Menu.ItemDescription>{translate("history.unsaved")}</Menu.ItemDescription>
                    )}
                  </Menu.ItemBody>
                </Menu.Item>
                <Menu.Item
                  onClick={() => void handleAutoName()}
                  disabled={autoNameDisabledReason !== null || autoNameStatus.kind === "naming"}
                >
                  <Menu.ItemBody>
                    <Menu.ItemLabel>{autoNameLabel}</Menu.ItemLabel>
                    {autoNameHint && (
                      <Menu.ItemDescription>{autoNameHint}</Menu.ItemDescription>
                    )}
                  </Menu.ItemBody>
                </Menu.Item>
                <Menu.Item onClick={() => toggleTopPanel("branches")}>
                  <Menu.ItemBody><Menu.ItemLabel>{translate("i18n.branches")}</Menu.ItemLabel></Menu.ItemBody>
                </Menu.Item>
                <Menu.Item onClick={() => toggleTopPanel("system")}>
                  <Menu.ItemBody><Menu.ItemLabel>{translate("system.label")}</Menu.ItemLabel></Menu.ItemBody>
                </Menu.Item>
                </>}
              </Menu.Group>
              <Menu.Group>
                <Menu.GroupLabel>{locale === "ko" ? "환경" : "Environment"}</Menu.GroupLabel>
                <NotificationPermission variant="menu" locale={locale} {...notificationPermission} />
                <Menu.Item
                  onClick={(event) => {
                    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
                    toggleTheme({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
                  }}
                >
                  <Menu.ItemBody><Menu.ItemLabel>{translate(themeLabelKey)}</Menu.ItemLabel></Menu.ItemBody>
                </Menu.Item>
                {supportedLocales.map((plugin) => (
                  <Menu.Item
                    key={plugin.id}
                    role="menuitemradio"
                    aria-checked={locale === plugin.id}
                    onClick={() => setLocale(plugin.id as typeof locale)}
                  >
                    <Menu.ItemBody><Menu.ItemLabel>{plugin.label}</Menu.ItemLabel></Menu.ItemBody>
                  </Menu.Item>
                ))}
                <Menu.Item
                  onClick={() => {
                    setActiveTopPanel(null);
                    dispatchWorkspaceLayout({ type: "close-layer" });
                    if (isCompactWorkspace) setCompactDrawerOpen(false);
                    setSettingsConfigOpen(true);
                  }}
                >
                  <Menu.ItemBody><Menu.ItemLabel>{translate("common.settings")}</Menu.ItemLabel></Menu.ItemBody>
                </Menu.Item>
              </Menu.Group>
            </Menu.ScrollArea>
          </Menu.Content>
        </Menu.Positioner>
      </Menu.Root>
    </header>
  );
}
