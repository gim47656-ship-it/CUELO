"use client";

import { useState, useCallback, useRef, useEffect, useReducer, type ReactNode, type SyntheticEvent } from "react";
import { useSearchParams, type ReadonlyURLSearchParams } from "next/navigation";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import type { SessionActivity } from "./SessionSidebar";
import { ChatWindow, type ChatJumpRequest } from "./ChatWindow";
import { UnansweredQuestionsDialog } from "./UnansweredQuestionsDialog";
import { NotificationPermission, useNotificationPermission } from "./NotificationPermission";
import { ProjectTrustDialog } from "./ProjectTrustDialog";
import type { AuxiliaryDeckView } from "./workspace/AuxiliaryDeck";
import type { NavigatorMode } from "@/lib/navigator-modes";
import { createProcessLogStore } from "./chat-window/process-log-store";
import type { ResourceTab } from "./workspace/ResourcePanel";
import type { LabWidgetReport } from "./workspace/PluginLabPanel";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import { useIsCompactWorkspace, useIsMobile } from "@/hooks/useIsMobile";
import { useSoftKeyboardOpen, useViewportHeight } from "@/hooks/useViewportHeight";
import { useAudio } from "@/hooks/useAudio";
import { useUsageSnapshot } from "@/hooks/useUsageSnapshot";
import { useSyncedAccountLabels } from "@/hooks/useAccountLabel";
import { useTranslatorText } from "./translator/i18n";
import { UpkeepNotice } from "./upkeep/UpkeepNotice";
import { lazyView } from "./app-shell/lazy-view";
import { getFileName } from "@/lib/file-paths";
import type { OpenFileHandler } from "@/lib/file-links";
import { getInitialNavigation } from "@/lib/initial-navigation";
import { createSideChatFlightRegistry, createSideChatHistoryStore } from "@/lib/hanse-sidechat-client";
import {
  DEFAULT_WORKSPACE_LAYOUT_STATE,
  getDeckPresentation,
  reduceWorkspaceLayout,
  type WorkspaceEfficiencyTab,
  WORKSPACE_VIEW_IDS,
  type WorkspacePanelViewId,
  type WorkspaceViewId,
} from "@/lib/workspace-layout";
import type { ExtensionWidgetItem, SubagentSnapshot } from "@/lib/types";
import type { ChatInputHandle } from "./ChatInput";
import type { SessionStatsInfo } from "@/lib/omp-types";
import { ComposerAttachContext } from "./ComposerAttachContext";
import { CommandPalette, TRANSIENT_LAYER_FOCUSABLE_SELECTOR } from "./app-shell/CommandPalette";
import { useCloseTopLayer } from "./app-shell/close-top-layer";
import { useComposerBridge } from "./app-shell/composer-bridge";
import { useFileTabs, WorkspaceFileView } from "./app-shell/file-tabs";
import { useDeckExpansion, useInspectorControls } from "./app-shell/inspector-controls";
import { InspectorResizeHandle, useInspectorSizing, useLayoutPresets } from "./app-shell/inspector-sizing";
import { useMakerSelection } from "./app-shell/maker-focus";
import { ServerRestartOverlay, ShellStatusBanners, useShellMaintenance } from "./app-shell/maintenance";
import { useNavigator } from "./app-shell/navigator";
import { useFullScreenPlaces } from "./app-shell/places";
import { useProjectTrust } from "./app-shell/project-trust";
import { useRelogin } from "./app-shell/relogin";
import { SidebarContent } from "./app-shell/SidebarContent";
import { useInspectorOpen, useShellWidth, useWideChat } from "./app-shell/shell-preferences";
import { useComposerStartPlace } from "./app-shell/start-place";
import { useTopPanel } from "./app-shell/top-panel";
import { useStartUpkeepSession } from "./app-shell/upkeep-session";
import { getInspectorViewLabels, getViewLabels } from "./app-shell/view-labels";
import { useMainRunEvents } from "./app-shell/run-events";
import { useSessionNavigation } from "./app-shell/session-navigation";
import { ChatPaneHead, orderPanes, useSplitView } from "./app-shell/split-view";
import { TopPanelLayer } from "./app-shell/TopPanelLayer";
import { TranscriptPlaceholder } from "./app-shell/TranscriptPlaceholder";
import { WorkspaceDeck } from "./app-shell/WorkspaceDeck";
import { WorkspaceDock, usePreviousSession } from "./app-shell/WorkspaceDock";
import { describeSession, useAutoName, useSubagentCap, useWindowTitle, WorkspaceHeader } from "./app-shell/WorkspaceHeader";
import { WorkspaceRail } from "./app-shell/WorkspaceRail";

const ModelsConfig = lazyView(async () => (await import("./ModelsConfig")).ModelsConfig);
const SettingsConfig = lazyView(async () => (await import("./SettingsConfig")).SettingsConfig);
const TranslatorView = lazyView(async () => (await import("./translator/TranslatorView")).TranslatorView);
const UpkeepView = lazyView(async () => (await import("./upkeep/UpkeepView")).UpkeepView);
const SecurityAuditView = lazyView(async () => (await import("./security/SecurityAuditView")).SecurityAuditView);

export interface AppShellProps {
  /** Optional auxiliary override; native AuxiliaryDeck is the default. */
  auxiliaryDeck?: ReactNode;
  /** Optional usage/models override; it renders inside the auxiliary panel. */
  resourcePanel?: ReactNode;
}

function createAppSideChatStore() {
  try {
    return createSideChatHistoryStore(typeof window === "undefined" ? null : window.localStorage);
  } catch {
    return createSideChatHistoryStore(null);
  }
}

export function AppShell({
  auxiliaryDeck,
  resourcePanel,
}: AppShellProps = {}) {
  // Next widens `useSearchParams()` to `| null` for the whole app once a `pages/` route exists,
  // because there the router can render before the query is known. This component only ever runs
  // under the App Router, where the hook is declared to return the params themselves.
  const searchParams = useSearchParams() as ReadonlyURLSearchParams;
  const [initialNavigation] = useState(() => getInitialNavigation(searchParams));
  const { preference, toggleTheme } = useTheme();
  const themeLabelKey =
    preference === "light" ? "theme.light" : preference === "dark" ? "theme.dark" : "theme.auto";
  const { locale, setLocale, t: translate, supportedLocales } = useI18n();
  const { tt: translateTranslator } = useTranslatorText();
  const translatorTabLabel = translateTranslator("translator.tab");
  const notificationPermission = useNotificationPermission();
  const isCompactWorkspace = useIsCompactWorkspace();
  useViewportHeight();
  // 휴대폰 키보드가 열린 동안 헤더 위 알림 줄을 접어 대화가 보일 자리를 남긴다(globals.css).
  const softKeyboardOpen = useSoftKeyboardOpen();
  const isMobile = useIsMobile();
  // Audio ownership lives here (not in ChatWindow) so the attention tone can also fire
  // for tasks settling in a non-active workspace. ChatWindow receives the callbacks as props.
  const { soundEnabled, onSoundToggle, playAttention, unlockAudio } = useAudio();
  const usage = useUsageSnapshot();
  // 대화 기록의 계정 이름은 사용량 탭과 같은 목록에서 정해야 같은 계정이 같은 이름으로
  // 보인다. 앱의 단일 사용량 구독을 여기서 한 번 흘려 넣고, 메시지들은 읽기만 한다.
  useSyncedAccountLabels(usage.state.data?.reports);
  // A palette search hit waiting for its session's chat to open at that message.
  const [chatJump, setChatJump] = useState<ChatJumpRequest | null>(null);
  const chatJumpIdRef = useRef(0);
  const handleChatJumpHandled = useCallback((id: number) => {
    setChatJump((current) => (current?.id === id ? null : current));
  }, []);
  const { wideChat, toggleWideChat } = useWideChat();
  const [refreshKey, setRefreshKey] = useState(0);
  const [gitRefreshKey, setGitRefreshKey] = useState(0);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [settingsConfigOpen, setSettingsConfigOpen] = useState(false);
  const [workspaceLayout, dispatchWorkspaceLayout] = useReducer(
    reduceWorkspaceLayout,
    DEFAULT_WORKSPACE_LAYOUT_STATE,
  );
  const [resourceTab, setResourceTab] = useState<ResourceTab>("usage");
  const [efficiencyTab, setEfficiencyTab] = useState<WorkspaceEfficiencyTab>("governor");
  // The `lab:` widgets of the session ChatWindow shows, for the plugin panels. Keyed by session so a
  // panel never shows lines that arrived for another session.
  const [labWidgets, setLabWidgets] = useState<LabWidgetReport>({ sessionId: null, widgets: [] });
  const [sideChatStore] = useState(createAppSideChatStore);
  // 진행 중 /btw 요청의 소유권. 덱이 닫히거나 반응형으로 이동해 패널이
  // 언마운트돼도 이 인스턴스는 유지되므로, 다시 열린 패널이 같은 flight에
  // 재부착해 진행 표시·중단·중복 전송 차단을 이어간다.
  const [sideChatFlights] = useState(createSideChatFlightRegistry);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [mainWaiting, setMainWaiting] = useState(false);
  const [composerFocusRequest, setComposerFocusRequest] = useState(0);
  const shellRef = useRef<HTMLDivElement>(null);
  const composerFocusRef = useRef<(() => void) | null>(null);
  const commandPaletteRef = useRef<HTMLDivElement>(null);
  const requestComposerFocus = useCallback(() => {
    setComposerFocusRequest((request) => request + 1);
  }, []);
  const {
    translatorOpen,
    translatorVisited,
    setTranslatorActive,
    securityOpen,
    securityVisited,
    setSecurityActive,
    upkeepOpen,
    setUpkeepOpen,
    upkeepVisited,
    setUpkeepActive,
    upkeepNotice,
    setUpkeepNotice,
    dismissUpkeepNotice,
  } = useFullScreenPlaces(requestComposerFocus);
  const registerComposerFocus = useCallback((focus: (() => void) | null) => {
    composerFocusRef.current = focus;
  }, []);
  const {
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
  } = useNavigator({ isCompactWorkspace, translate, dispatchWorkspaceLayout, workspaceLayout });
  const inspectorSizing = useInspectorSizing({
    shellRef,
    isCompactWorkspace,
    navigatorPresentation,
    sidebarResizer,
    translate,
  });
  const { inspectorResizer, formatInspectorWidth, inspectorReadoutRef, setShellNode, inspectorReadoutVisible } = inspectorSizing;
  const { pinDecision, wideShell } = useShellWidth(shellRef);
  useEffect(() => {
    if (!composerFocusRequest) return;
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => composerFocusRef.current?.());
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
    };
  }, [composerFocusRequest]);
  useEffect(() => {
    if (workspaceLayout.transientLayer !== "command-palette") return;
    const container = commandPaletteRef.current;
    if (!container) return;
    const frame = requestAnimationFrame(() => {
      container.querySelector<HTMLElement>(TRANSIENT_LAYER_FOCUSABLE_SELECTOR)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [workspaceLayout.transientLayer]);
  useEffect(() => {
    if (isCompactWorkspace || workspaceLayout.transientLayer !== "navigator-drawer") return;
    dispatchWorkspaceLayout({ type: "close-layer" });
  }, [isCompactWorkspace, workspaceLayout.transientLayer]);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const topBarRef = useRef<HTMLDivElement>(null);

  // Session stats (tokens + cost) — populated by ChatWindow, shown in the session panel
  const [sessionStats, setSessionStats] = useState<SessionStatsInfo | null>(null);
  const [subagents, setSubagents] = useState<SubagentSnapshot[]>([]);
  const subagentCap = useSubagentCap();
  // ChatWindow가 들고 있는 blocking extension 다이얼로그의 열림 여부. 열려 있는 동안만 "입력필요".
  const [mainNeedsInput, setMainNeedsInput] = useState(false);
  const handleSessionStatsChange = useCallback((stats: SessionStatsInfo | null) => {
    setSessionStats(stats);
  }, []);

  // Context usage — populated by ChatWindow, shown in the session info popover
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const handleContextUsageChange = useCallback((usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => {
    setContextUsage(usage);
  }, []);

  // Only the selected session may publish into the visible log, wherever it is docked. The log lives
  // outside shell state: a streamed update re-renders the panels that read it, not the whole shell.
  const [processLogStore] = useState(createProcessLogStore);
  const [bottomLogOpen, setBottomLogOpen] = useState(false);

  const {
    activeTopPanel,
    setActiveTopPanel,
    topPanelPos,
    topPanelRef,
    closeTopPanel,
    toggleTopPanel,
    openSessionStatsPanel,
  } = useTopPanel({ topBarRef, isCompactWorkspace, setCompactDrawerOpen, dispatchWorkspaceLayout });
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [unansweredOpen, setUnansweredOpen] = useState(false);
  // The right inspector stays open on a wide desktop until the operator hides it (per browser).
  // Below its pin width, and on the phone, 이번 턴 opens on request (turn row, peek strip, toggle).
  const { inspectorOpen, setInspectorOpen } = useInspectorOpen();
  const [turnStackOpen, setTurnStackOpen] = useState(false);
  // ChatWindow portals the selected turn into this node while 이번 턴 is on screen.
  const [turnSlot, setTurnSlot] = useState<HTMLDivElement | null>(null);
  const inspectorPinned = pinDecision.deck === "pinned";
  // Sessions waiting for the user's answer, reported by the list; the rail's 우선순위 item counts them.
  const [sessionActivity, setSessionActivity] = useState<SessionActivity>({ running: 0, waiting: [] });

  const selectWorkspaceView = useCallback((view: WorkspaceViewId, restoreFocus = false) => {
    dispatchWorkspaceLayout({ type: "select-view", view });
    setActiveTopPanel(null);
    if (view === "chat") setTurnStackOpen(false);
    if (restoreFocus || view === "chat") requestComposerFocus();
    if (isCompactWorkspace) setCompactDrawerOpen(false);
  }, [isCompactWorkspace, requestComposerFocus, setActiveTopPanel, setCompactDrawerOpen]);

  const fileTabState = useFileTabs({
    dispatchWorkspaceLayout,
    setActiveTopPanel,
    isCompactWorkspace,
    setCompactDrawerOpen,
    selectWorkspaceView,
    workspaceLayout,
  });
  const { setFileTabs, setActiveFileTabId, handleOpenFile, activeFileTab } = fileTabState;
  const {
    selectedSession,
    setSelectedSession,
    pendingSession,
    preloadedSessionData,
    newSessionCwd,
    newSessionAutoWorktree,
    initialCwdStatus,
    initialCwdError,
    sessionKey,
    besideSession,
    besideKey,
    mainPaneFirst,
    splitShownRef,
    fullSessions,
    sessionList,
    sideChatSessionCensus,
    branchState,
    handleBranchDataChange,
    handleBranchLeafChange,
    systemPrompt,
    handleSystemPromptChange,
    activeSessionIdRef,
    initialSessionId,
    activeCwd,
    activeProjectRootRef,
    initialSessionRestored,
    handleCwdChange,
    promoteBesidePane,
    openBeside,
    closeBesidePane,
    closeMainPane,
    handleSelectSession,
    handleNewSession,
    hydrateSelectedSession,
    handleSessionCreated,
    handleSessionForked,
    handleInitialRestoreDone,
    handleSessionDeleted,
    remountMainPane,
  } = useSessionNavigation({
    initialNavigation,
    refreshKey,
    setRefreshKey,
    isCompactWorkspace,
    setCompactDrawerOpen,
    requestComposerFocus,
    setActiveTopPanel,
    dispatchWorkspaceLayout,
    setFileTabs,
    setActiveFileTabId,
  });
  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  const projectTrustCwd = selectedSession?.cwd ?? effectiveNewSessionCwd;
  const maintenance = useShellMaintenance({ selectedSession, setRefreshKey, setGitRefreshKey });
  const projectTrustState = useProjectTrust({
    projectTrustCwd,
    translate,
    requestComposerFocus,
    setModelsRefreshKey,
    remountMainPane,
  });
  const {
    projectTrust,
    projectTrustRef,
    projectTrustDialogOpen,
    setProjectTrustDialogOpen,
    projectTrustBusy,
    projectTrustError,
    setProjectTrustRefreshKey,
    sendProjectTrustAction,
  } = projectTrustState;

  const { expandFocusPendingRef, toggleDeckExpanded } = useDeckExpansion(workspaceLayout.deckExpanded, dispatchWorkspaceLayout);

  const selectedSessionId = selectedSession?.id ?? null;
  const { selectedMaker, setSelectedMaker, openMaker, returnToDispatch } = useMakerSelection({
    selectedSessionId,
    selectWorkspaceView,
    deckExpanded: workspaceLayout.deckExpanded,
    pinDecision,
    dispatchWorkspaceLayout,
  });

  const toggleWorkspaceLayer = useCallback((layer: "command-palette") => {
    const closing = workspaceLayout.transientLayer === layer;
    setActiveTopPanel(null);
    // The palette shares the one transient layer slot with the compact drawer.
    // Ending the drawer in front of this toggle clears the layer the toggle
    // reads, so an open palette would re-open instead of closing; the drawer
    // yields only while it is the layer this toggle is about to replace.
    if (isCompactWorkspace && workspaceLayout.transientLayer === "navigator-drawer") {
      setCompactDrawerOpen(false);
    }
    dispatchWorkspaceLayout({ type: "toggle-layer", layer });
    if (closing) requestComposerFocus();
  }, [isCompactWorkspace, requestComposerFocus, setActiveTopPanel, setCompactDrawerOpen, workspaceLayout.transientLayer]);

  const { toggleAuxiliaryPanel, showTurnInspector, selectInspectorView, closeInspector } = useInspectorControls({
    workspaceLayout,
    inspectorPinned,
    inspectorOpen,
    setInspectorOpen,
    turnStackOpen,
    setTurnStackOpen,
    selectWorkspaceView,
    setActiveTopPanel,
    dispatchWorkspaceLayout,
  });

  // The phone sheet is a modal dialog: focus moves into it on open so Escape
  // and Tab act inside the sheet, not on the covered chat behind it.
  const focusInspectorSheet = useCallback((node: HTMLElement | null) => {
    node?.focus({ preventScroll: true });
  }, []);

  const { reloginTarget, reloginStatus, openRelogin, closeRelogin, handleReloginSucceeded } = useRelogin({
    refreshUsage: usage.refresh,
    setActiveTopPanel,
    dispatchWorkspaceLayout,
    isCompactWorkspace,
    setCompactDrawerOpen,
    requestComposerFocus,
  });

  const closeTopWorkspaceLayer = useCloseTopLayer({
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
  });

  const handleSidebarToggle = useCallback(() => {
    setActiveTopPanel(null);
    if (isCompactWorkspace) {
      const opening = workspaceLayout.transientLayer !== "navigator-drawer";
      setCompactDrawerOpen(opening);
      if (!opening) requestComposerFocus();
      return;
    }
    dispatchWorkspaceLayout({ type: "close-layer" });
    setSidebarOpen((open) => {
      const next = !open;
      pinnedSidebarOpenRef.current = next;
      return next;
    });
  }, [isCompactWorkspace, pinnedSidebarOpenRef, requestComposerFocus, setActiveTopPanel, setCompactDrawerOpen, setSidebarOpen, workspaceLayout.transientLayer]);

  const { handleAtMention, handleFileLineMention, attachToComposer, insertIntoComposer } = useComposerBridge({
    chatInputRef,
    pinDecision,
    isCompactWorkspace,
    setCompactDrawerOpen,
    requestComposerFocus,
    dispatchWorkspaceLayout,
  });
  const handleLabWidgetsChange = useCallback((sessionId: string | null, widgets: ExtensionWidgetItem[]) => {
    setLabWidgets({ sessionId, widgets });
  }, []);

  useTheme({
    cwd: selectedSession?.cwd ?? newSessionCwd ?? activeCwd,
    syncWithOmp: true,
  });
  // The 옆 창 finishing refreshes the list; its own chat already sounded.
  const handleBesideAgentEnd = useCallback(() => {
    setRefreshKey((k) => k + 1);
    setGitRefreshKey((k) => k + 1);
  }, []);


  const startUpkeepSession = useStartUpkeepSession({
    handleNewSession,
    isCompactWorkspace,
    requestComposerFocus,
    setCompactDrawerOpen,
    setUpkeepNotice,
    setUpkeepOpen,
  });

  const navigateProjectSession = useCallback((direction: -1 | 1) => {
    const projectRoot = selectedSession?.projectRoot
      ?? activeProjectRootRef.current
      ?? selectedSession?.cwd
      ?? activeCwd;
    if (!projectRoot || !selectedSession) return;
    const projectSessions = fullSessions.filter((session) => (
      (session.projectRoot ?? session.cwd) === projectRoot
    ));
    const currentIndex = projectSessions.findIndex((session) => session.id === selectedSession.id);
    if (currentIndex < 0) return;
    const nextSession = projectSessions[currentIndex + direction];
    if (!nextSession) return;
    setActiveTopPanel(null);
    dispatchWorkspaceLayout({ type: "close-layer" });
    handleSelectSession(nextSession);
    requestComposerFocus();
  }, [activeCwd, activeProjectRootRef, fullSessions, handleSelectSession, requestComposerFocus, selectedSession, setActiveTopPanel]);

  const cycleWorkspaceView = useCallback((direction: -1 | 1) => {
    const currentIndex = WORKSPACE_VIEW_IDS.indexOf(workspaceLayout.activeView);
    const nextIndex = (currentIndex + direction + WORKSPACE_VIEW_IDS.length) % WORKSPACE_VIEW_IDS.length;
    selectWorkspaceView(WORKSPACE_VIEW_IDS[nextIndex], true);
  }, [selectWorkspaceView, workspaceLayout.activeView]);

  const previousSession = usePreviousSession(selectedSession, fullSessions);
  const showDock = wideShell && inspectorPinned && !!selectedSession
    && !workspaceLayout.deckExpanded && !translatorOpen && !auxiliaryDeck;
  const changesOpen = workspaceLayout.activeView === "files" && !activeFileTab;
  const logAtRight = workspaceLayout.activeView === "process";
  if (bottomLogOpen && logAtRight) setBottomLogOpen(false);
  const logBelow = showDock && bottomLogOpen && !logAtRight;
  const dockActions = {
    previous: previousSession && !pendingSession ? () => handleSelectSession(previousSession) : undefined,
    changes: () => {
      if (!changesOpen) setActiveFileTabId(null);
      selectWorkspaceView(changesOpen ? "chat" : "files");
    },
    log: () => {
      if (logAtRight) selectWorkspaceView("chat");
      setBottomLogOpen(!logBelow);
    },
    composer: requestComposerFocus,
  };

  useGlobalKeyboardShortcuts({
    onNewSession: (cwd: string) => handleNewSession(`kb-${Date.now()}`, cwd),
    onToggleCommandPalette: () => toggleWorkspaceLayer("command-palette"),
    onToggleNavigator: handleSidebarToggle,
    onToggleResources: () => selectWorkspaceView(
      workspaceLayout.activeView === "resource" ? "chat" : "resource",
      true,
    ),
    onSelectView: (view) => selectWorkspaceView(view, true),
    onCycleView: cycleWorkspaceView,
    onNavigateSession: navigateProjectSession,
    dockActions: showDock && !workspaceLayout.transientLayer && !activeTopPanel && !moreMenuOpen
      && !unansweredOpen && !upkeepOpen && !securityOpen ? dockActions : undefined,
    onEscape: () => {
      if (closeTopWorkspaceLayer()) return true;
      if (!logBelow) return false;
      setBottomLogOpen(false);
      requestComposerFocus();
      return true;
    },
    enabled: !settingsConfigOpen && !projectTrustDialogOpen && reloginTarget === null,
    activeCwd,
  });

  const { handleAgentEnd, handleAttentionNeeded } = useMainRunEvents({
    selectedSession,
    translate,
    handleSelectSession,
    hydrateSelectedSession,
    projectTrustRef,
    setRefreshKey,
    setProjectTrustRefreshKey,
    setGitRefreshKey,
  });

  const autoName = useAutoName({
    selectedSession,
    sessionStats,
    activeSessionIdRef,
    setActiveTopPanel,
    setRefreshKey,
    setSelectedSession,
    setSessionStats,
    translate,
  });

  const handleOpenLinkedFile = useCallback<OpenFileHandler>((filePath, lines) => {
    handleOpenFile(filePath, getFileName(filePath), { sourceSessionId: selectedSession?.id ?? null, lines });
  }, [handleOpenFile, selectedSession?.id]);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    window.open(
      `/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`,
      "_blank",
      "noopener,noreferrer",
    );
  }, [selectedSession]);

  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  const overviewCwd = selectedSession?.cwd ?? effectiveNewSessionCwd;
  const composerStartPlace = useComposerStartPlace({
    fullSessions,
    effectiveNewSessionCwd,
    selectedSession,
    wideShell,
    handleNewSession,
  });
  // Pinned: the inspector shows while open, or while a panel view was asked for. Stacked: a panel view
  // or 이번 턴 on request takes the conversation's place; on the phone it is the bottom sheet instead.
  const showAuxiliaryDeck = inspectorPinned
    ? inspectorOpen || workspaceLayout.activeView !== "chat"
    : workspaceLayout.activeView !== "chat" || turnStackOpen;
  const deckAsSheet = isMobile && showAuxiliaryDeck;
  const inspectorView: AuxiliaryDeckView = workspaceLayout.activeView === "chat"
    ? "turn"
    : workspaceLayout.activeView as WorkspacePanelViewId;
  // While restoring initial session from URL, don't show the placeholder
  const showPlaceholder = initialSessionRestored && !showChat;

  const {
    sessionTitle,
    boundedSessionTitle,
    windowTitle,
    sessionIdentityTooltip,
    conversationProjectName,
    mainStatusSummary,
  } = describeSession({
    activeCwd,
    selectedSession,
    effectiveNewSessionCwd,
    translate,
    subagents,
    mainNeedsInput,
    mainWaiting,
    sessionBusy,
    subagentCap,
  });
  const openWorkspaceView = useCallback((view: "subagents" | "process") => selectWorkspaceView(view, true), [selectWorkspaceView]);
  // A bash card in the conversation, or the running status bar, asks for its run in 작업 과정: the inspector opens (pinned, the
  // stacked view or the phone sheet) on the process view, which scrolls to that run.
  const [processFocusRequest, setProcessFocusRequest] = useState<{ sessionId: string | null; toolCallId: string; nonce: number } | null>(null);
  // A request is spent once the process view is left: a later plain reopen must not replay that reveal.
  if (processFocusRequest && (workspaceLayout.activeView !== "process" || processFocusRequest.sessionId !== selectedSessionId)) {
    setProcessFocusRequest(null);
  }
  const revealNonceRef = useRef(0);
  const revealToolCallInLog = useCallback((toolCallId: string | null) => {
    if (toolCallId !== null) setProcessFocusRequest({ sessionId: selectedSessionId, toolCallId, nonce: ++revealNonceRef.current });
    selectWorkspaceView("process");
    if (inspectorPinned) setInspectorOpen(true);
  }, [inspectorPinned, selectWorkspaceView, selectedSessionId, setInspectorOpen]);
  const deckPresentation = getDeckPresentation({
    deckVisible: showAuxiliaryDeck,
    pinDecision,
    deckExpanded: workspaceLayout.deckExpanded,
  });
  const deckReplacesTranscript = deckPresentation.replacesTranscript && !deckAsSheet;
  const deckExpand = deckPresentation.expandable
    ? { expanded: deckPresentation.expanded, onToggle: toggleDeckExpanded }
    : null;
  const { activeLayoutPreset, applyLayoutPreset } = useLayoutPresets({
    sizing: inspectorSizing,
    showAuxiliaryDeck,
    deckPresentation,
    workspaceLayout,
    selectWorkspaceView,
    setInspectorOpen,
    dispatchWorkspaceLayout,
  });
  // 넓힌 덱이 더는 넓힐 수 없는 자리로 가면(창이 좁아짐) 넓힌 상태를 지운다. 창을 다시 넓혀도 저절로 넓어지지 않는다.
  const staleDeckExpansion = deckPresentation.staleExpansion;
  useEffect(() => {
    if (staleDeckExpansion) dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: false });
  }, [staleDeckExpansion]);

  useWindowTitle(windowTitle);
  const viewLabels = getViewLabels(locale);
  const inspectorViewLabels = getInspectorViewLabels(viewLabels, translate("inspector.turn"));
  const inspectorShown = showAuxiliaryDeck && !deckPresentation.expanded;
  const fileViewerSlot = (
    <WorkspaceFileView
      tabs={fileTabState}
      activeCwd={activeCwd}
      gitRefreshKey={gitRefreshKey}
      visible={inspectorView === "files"}
      handleFileLineMention={handleFileLineMention}
      handleAtMention={handleAtMention}
      insertIntoComposer={insertIntoComposer}
      wideShell={wideShell}
      overviewCwd={overviewCwd}
      handleOpenLinkedFile={handleOpenLinkedFile}
      selectedSession={selectedSession}
    />
  );
  const nativeAuxiliaryDeck = showAuxiliaryDeck ? (
    <WorkspaceDeck
      workspaceLayout={workspaceLayout}
      selectedSession={selectedSession}
      resourceTab={resourceTab}
      setResourceTab={setResourceTab}
      usage={usage}
      resourcePanel={resourcePanel}
      efficiencyTab={efficiencyTab}
      setEfficiencyTab={setEfficiencyTab}
      viewLabels={viewLabels}
      labWidgets={labWidgets}
      showChat={showChat}
      insertIntoComposer={insertIntoComposer}
      processLogStore={processLogStore}
      logBelow={logBelow}
      handleOpenLinkedFile={handleOpenLinkedFile}
      processFocusRequest={processFocusRequest}
      sessionStats={sessionStats}
      sideChatStore={sideChatStore}
      sideChatFlights={sideChatFlights}
      sideChatSessionCensus={sideChatSessionCensus}
      setTurnSlot={setTurnSlot}
      translate={translate}
      inspectorView={inspectorView}
      selectInspectorView={selectInspectorView}
      inspectorViewLabels={inspectorViewLabels}
      effectiveNewSessionCwd={effectiveNewSessionCwd}
      subagents={subagents}
      fileViewerSlot={fileViewerSlot}
      closeInspector={closeInspector}
      inspectorPinned={inspectorPinned}
      requestComposerFocus={requestComposerFocus}
      deckExpand={deckExpand}
      inspectorReadoutVisible={inspectorReadoutVisible}
      deckPresentation={deckPresentation}
      inspectorReadoutRef={inspectorReadoutRef}
      formatInspectorWidth={formatInspectorWidth}
      inspectorResizer={inspectorResizer}
      selectedMaker={selectedMaker}
      setSelectedMaker={setSelectedMaker}
      returnToDispatch={returnToDispatch}
      activeFileTab={activeFileTab}
    />
  ) : null;
  const auxiliaryDeckContent = auxiliaryDeck ?? nativeAuxiliaryDeck;

  const {
    chatLayoutRef,
    besideDropActive,
    splitFits,
    splitShown,
    besideBlockedReason,
    besideControls,
    handleChatDragOver,
    handleChatDragLeave,
    handleChatDrop,
  } = useSplitView({
    isCompactWorkspace,
    isMobile,
    showChat,
    deckReplacesTranscript,
    besideSession,
    splitShownRef,
    showAuxiliaryDeck,
    inspectorPinned,
    translate,
    openBeside,
    fullSessions,
  });

  // The 옆 창 title follows the header's rule for the selected session (name, else first message).
  const besideListed = besideSession ? fullSessions.find((session) => session.id === besideSession.id) ?? besideSession : null;
  const besidePaneTitle = besideListed?.name?.trim() || besideListed?.firstMessage?.trim() || besideListed?.id.slice(0, 12) || "";
  // Pointer or keyboard focus entering the 옆 창 makes it the pane being typed in; its header
  // (title and close) acts on the pane as it is.
  const promoteFromEvent = (event: SyntheticEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest(".chat-pane-head")) return;
    promoteBesidePane(besideKey);
  };
  // Keep this a keyed div with [ChatPaneHead, chat] children, the same shape as the active pane:
  // promoting the 옆 창 swaps keys, and React keeps its ChatWindow (and focus) only when the
  // element types match at every level.
  const besidePane = splitShown && besideSession ? (
    <div
      key={`pane-${besideKey}`}
      className="chat-pane is-idle"
      onPointerDownCapture={promoteFromEvent}
      onFocusCapture={promoteFromEvent}
    >
      <ChatPaneHead title={besidePaneTitle} onClose={closeBesidePane} />
        <ChatWindow
          session={besideSession}
          newSessionCwd={null}
          modelsRefreshKey={modelsRefreshKey}
          onAgentEnd={handleBesideAgentEnd}
          onOpenFile={handleOpenLinkedFile}
          usageSnapshot={usage}
          soundEnabled={soundEnabled}
          onSoundToggle={onSoundToggle}
          playAttention={playAttention}
          unlockAudio={unlockAudio}
          turnInspectorFolded={isMobile}
          shellConnected={false}
        />
    </div>
  ) : null;

  const sidebarContent = (
    <SidebarContent
      sessionListProps={{
        sessionList,
        selectedSessionId: pendingSession?.id ?? selectedSession?.id ?? null,
        optimisticSession: pendingSession ?? selectedSession,
        onSelectSession: handleSelectSession,
        onNewSession: handleNewSession,
        initialSessionId,
        skipInitialProjectSelection: initialNavigation.requestedCwd !== null,
        onInitialRestoreDone: handleInitialRestoreDone,
        refreshKey,
        onSessionDeleted: handleSessionDeleted,
        selectedCwd: selectedSession?.cwd ?? newSessionCwd ?? null,
        onCwdChange: handleCwdChange,
        onBackgroundTaskDone: playAttention,
        translatorActive: translatorOpen,
        navigatorMode,
      }}
      besideControls={besideControls}
      isCompactWorkspace={isCompactWorkspace}
      setCompactDrawerOpen={setCompactDrawerOpen}
      setSessionActivity={setSessionActivity}
      usage={usage}
      setResourceTab={setResourceTab}
      selectWorkspaceView={selectWorkspaceView}
      openRelogin={openRelogin}
    />
  );

  // The rail names places: the list column's 프로젝트 / 우선순위, the 통역 screen, and the 보안점검, 보수
  // and 설정 places at its foot. It stays on screen when Ctrl B hides the list; in the drawer it rides
  // along with the list.
  const sidePlaceOpen = translatorOpen;
  const openListPlace = (mode: NavigatorMode) => {
    setNavigatorMode(mode);
    if (translatorOpen) setTranslatorActive(false);
    if (!isCompactWorkspace && !sidebarOpen) handleSidebarToggle();
  };
  const railContent = (
    <WorkspaceRail
      translate={translate}
      navigatorMode={navigatorMode}
      sidePlaceOpen={sidePlaceOpen}
      sessionActivity={sessionActivity}
      openListPlace={openListPlace}
      translatorTabLabel={translatorTabLabel}
      translatorOpen={translatorOpen}
      setTranslatorActive={setTranslatorActive}
      securityOpen={securityOpen}
      setSecurityActive={setSecurityActive}
      upkeepOpen={upkeepOpen}
      setUpkeepActive={setUpkeepActive}
      settingsConfigOpen={settingsConfigOpen}
      setSettingsConfigOpen={setSettingsConfigOpen}
      isCompactWorkspace={isCompactWorkspace}
      setCompactDrawerOpen={setCompactDrawerOpen}
      setActiveTopPanel={setActiveTopPanel}
      dispatchWorkspaceLayout={dispatchWorkspaceLayout}
    />
  );

  return (
    <ComposerAttachContext.Provider value={attachToComposer}>
    <ServerRestartOverlay maintenance={maintenance} translate={translate} />
    <div
      ref={setShellNode}
      className="workspace-shell"
      data-active-view={workspaceLayout.activeView}
      data-deck-mode={pinDecision.deck}
      data-deck-visible={showAuxiliaryDeck}
      data-chat-wide={wideChat ? "true" : "false"}
      style={{ "--w-inspector": `${inspectorResizer.width}px` } as React.CSSProperties}
    >
      {!isCompactWorkspace && railContent}
      {/* Navigator drawer backdrop */}
      <div
        aria-hidden="true"
        className={`sidebar-overlay-backdrop${navigatorPresentation.drawer ? " is-open" : ""}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarModeShift ? " sidebar-mode-shift" : ""}`}
        onClick={() => {
          setCompactDrawerOpen(false);
          requestComposerFocus();
        }}
      />
      {/* Left sidebar */}
      <div
        ref={sidebarResizer.panelRef}
        id="session-sidebar"
        className={`sidebar-container${navigatorPresentation.laidOut ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarModeShift ? " sidebar-mode-shift" : ""}${sidebarResizer.isResizing ? " sidebar-resizing" : ""}`}
        aria-hidden={isCompactWorkspace && !navigatorPresentation.presented}
        inert={isCompactWorkspace && !navigatorPresentation.presented}
        style={{
          "--sidebar-width": `${sidebarResizer.width}px`,
        } as React.CSSProperties}
      >
        {isCompactWorkspace && railContent}
        <div className="sidebar-list">{sidebarContent}</div>
      </div>
      {navigatorPresentation.laidOut && (
        <div
          {...sidebarResizer.separatorProps}
          aria-controls="session-sidebar"
          className={`panel-resize-handle sidebar-resize-handle${sidebarResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="sidebar"
          title={`${translate("layout.resizeSidebar")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Center: chat */}
      <div
        className="workspace-session-region"
        data-active-view={workspaceLayout.activeView}
        // While the drawer is presented it is the only reachable surface: the
        // background keeps its paint but leaves the tab order and the
        // accessibility tree, so focus stays in the drawer until it closes.
        aria-hidden={navigatorPresentation.drawer}
        inert={navigatorPresentation.drawer}
      >
        <div ref={topBarRef} className="workspace-header-stack" data-soft-keyboard={softKeyboardOpen && isMobile ? "open" : undefined}>
          <ShellStatusBanners maintenance={maintenance} translate={translate} />
          <NotificationPermission variant="banner" locale={locale} {...notificationPermission} />
          <WorkspaceHeader
            sidebarToggleRef={sidebarToggleRef}
            handleSidebarToggle={handleSidebarToggle}
            navigatorPresentation={navigatorPresentation}
            translate={translate}
            locale={locale}
            setLocale={setLocale}
            supportedLocales={supportedLocales}
            toggleTheme={toggleTheme}
            themeLabelKey={themeLabelKey}
            notificationPermission={notificationPermission}
            isCompactWorkspace={isCompactWorkspace}
            sessionIdentityTooltip={sessionIdentityTooltip}
            conversationProjectName={conversationProjectName}
            boundedSessionTitle={boundedSessionTitle}
            mainStatusSummary={mainStatusSummary}
            sessionActivity={sessionActivity}
            autoName={autoName}
            showChat={showChat}
            trust={projectTrustState}
            setActiveTopPanel={setActiveTopPanel}
            dispatchWorkspaceLayout={dispatchWorkspaceLayout}
            selectedSession={selectedSession}
            selectedSessionId={selectedSessionId}
            sessionBusy={sessionBusy}
            wideShell={wideShell}
            inspectorPinned={inspectorPinned}
            activeLayoutPreset={activeLayoutPreset}
            applyLayoutPreset={applyLayoutPreset}
            toggleWideChat={toggleWideChat}
            wideChat={wideChat}
            toggleAuxiliaryPanel={toggleAuxiliaryPanel}
            showAuxiliaryDeck={showAuxiliaryDeck}
            moreMenuOpen={moreMenuOpen}
            setMoreMenuOpen={setMoreMenuOpen}
            setUnansweredOpen={setUnansweredOpen}
            openSessionStatsPanel={openSessionStatsPanel}
            handleViewFullHistory={handleViewFullHistory}
            toggleTopPanel={toggleTopPanel}
            setCompactDrawerOpen={setCompactDrawerOpen}
            setSettingsConfigOpen={setSettingsConfigOpen}
          />
          {/* Top panel: one at a time, rendered on <body> so the header's stacking context cannot put the stream above it */}
          <TopPanelLayer
            activeTopPanel={activeTopPanel}
            topPanelPos={topPanelPos}
            topPanelRef={topPanelRef}
            closeTopPanel={closeTopPanel}
            translate={translate}
            locale={locale}
            branchState={branchState}
            selectedSession={selectedSession}
            handleBranchLeafChange={handleBranchLeafChange}
            systemPrompt={systemPrompt}
            sessionStats={sessionStats}
            contextUsage={contextUsage}
          />

        </div>

        {/* Chat content */}
        <div className="chat-content-layout">
          <div
            id="workspace-transcript"
            ref={chatLayoutRef}
            className="chat-session-column"
            data-translator-open={translatorOpen ? "true" : undefined}
            onDragOver={handleChatDragOver}
            onDragLeave={handleChatDragLeave}
            onDrop={handleChatDrop}
          >
          {besideDropActive && (
            <div
              className="chat-beside-drop"
              data-blocked={splitFits ? undefined : "true"}
              data-side={splitShown && !mainPaneFirst ? "start" : undefined}
              aria-hidden="true"
            >
              <span>{splitFits ? translate("workspace.dropBeside") : besideBlockedReason}</span>
            </div>
          )}
          {showChat ? (
            <div className={`chat-split${splitShown ? " is-split" : ""}`}>
              {orderPanes(mainPaneFirst, besidePane, (
                <div key={`pane-${sessionKey}`} className="chat-pane is-active">
                  {splitShown && <ChatPaneHead title={sessionTitle} onClose={closeMainPane} />}
            <ChatWindow
              session={selectedSession}
              usageSnapshot={usage}
              newSessionCwd={effectiveNewSessionCwd}
              newSessionAutoWorktree={newSessionAutoWorktree}
              initialSessionData={preloadedSessionData}
              transitioning={pendingSession !== null}
              onAgentEnd={handleAgentEnd}
              onAttentionNeeded={handleAttentionNeeded}
              onSessionCreated={handleSessionCreated}
              onSessionForked={handleSessionForked}
              onNewTask={cwd => handleNewSession(`new-${Date.now()}`, cwd)}
              modelsRefreshKey={modelsRefreshKey}
              chatInputRef={chatInputRef}
              onBranchDataChange={handleBranchDataChange}
              onSystemPromptChange={handleSystemPromptChange}
              onSessionStatsChange={handleSessionStatsChange}
              onSessionStatsPanelOpen={openSessionStatsPanel}
              onContextUsageChange={handleContextUsageChange}
              onSubagentsChange={setSubagents}
              onLabWidgetsChange={handleLabWidgetsChange}
              onOpenWorkspaceView={openWorkspaceView}
              onOpenSessionList={navigatorPresentation.presented ? undefined : handleSidebarToggle}
              onRevealToolCall={revealToolCallInLog}
              composerStartPlace={composerStartPlace}
              onOpenMaker={openMaker}
              selectedMaker={selectedMaker}
              onProcessLogChange={processLogStore.set}
              onOpenFile={handleOpenLinkedFile}
              transcriptReplacement={
                deckReplacesTranscript ? (
                  <aside id="workspace-auxiliary-panel" className="workspace-auxiliary-deck-slot is-replacement" data-workspace-region="deck">
                    {auxiliaryDeckContent}
                  </aside>
                ) : null
              }
              onComposerFocusChange={registerComposerFocus}
              onSessionBusyChange={setSessionBusy}
              onWaitingChange={setMainWaiting}
              onAttentionChange={setMainNeedsInput}
              soundEnabled={soundEnabled}
              onSoundToggle={onSoundToggle}
              playAttention={playAttention}
              unlockAudio={unlockAudio}
              jumpRequest={chatJump}
              onJumpHandled={handleChatJumpHandled}
              turnInspectorTarget={showAuxiliaryDeck && inspectorView === "turn" ? turnSlot : null}
              onShowTurnInspector={showTurnInspector}
              turnInspectorFolded={isMobile}
            />
                </div>
              ))}
            </div>
          ) : deckReplacesTranscript ? (
            <aside id="workspace-auxiliary-panel" className="workspace-auxiliary-deck-slot is-replacement" data-workspace-region="deck">
              {auxiliaryDeckContent}
            </aside>
          ) : (
            <TranscriptPlaceholder
              initialCwdStatus={initialCwdStatus}
              requestedCwd={initialNavigation.requestedCwd}
              initialCwdError={initialCwdError}
              showPlaceholder={showPlaceholder}
              activeCwd={activeCwd}
              translate={translate}
            />
          )}
          {/* 통역 화면은 작업 화면 위에 덮인다. 작업 쪽은 visibility로만 가려 ChatWindow·초안·스크롤·
              실행 상태가 그대로 살아 있고, 닫으면 떠나기 전 그대로 돌아온다. */}
          {translatorVisited ? (
            <TranslatorView visible={translatorOpen} onBack={() => setTranslatorActive(false)} />
          ) : null}
          </div>
        </div>
        {showDock && (
          <WorkspaceDock
            actions={dockActions}
            previous={previousSession}
            changesOpen={changesOpen}
            logOpen={logBelow}
            logStore={processLogStore}
            sessionId={selectedSessionId}
            logTitle={viewLabels.process}
            onOpenFile={handleOpenLinkedFile}
            translate={translate}
          />
        )}
      </div>
      {inspectorPinned && inspectorShown && !sidePlaceOpen && (
        <>
          <InspectorResizeHandle sizing={inspectorSizing} translate={translate} />
          <aside id="workspace-auxiliary-panel" className="workspace-auxiliary-deck-slot is-pinned" data-workspace-region="deck">
            {auxiliaryDeckContent}
          </aside>
        </>
      )}
      {deckAsSheet && (
        <div className="inspector-sheet-layer">
          <div className="inspector-sheet-scrim" aria-hidden="true" onClick={closeInspector} />
          <aside
            id="workspace-auxiliary-panel"
            className="workspace-auxiliary-deck-slot is-sheet"
            data-workspace-region="deck"
            role="dialog"
            aria-modal="true"
            aria-label={translate("inspector.label")}
            tabIndex={-1}
            ref={focusInspectorSheet}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              closeInspector();
            }}
          >
            {auxiliaryDeckContent}
          </aside>
        </div>
      )}
      {workspaceLayout.transientLayer === "command-palette" && (
        <CommandPalette
          commandPaletteRef={commandPaletteRef}
          dispatchWorkspaceLayout={dispatchWorkspaceLayout}
          requestComposerFocus={requestComposerFocus}
          locale={locale}
          translate={translate}
          selectWorkspaceView={selectWorkspaceView}
          chatJumpIdRef={chatJumpIdRef}
          setChatJump={setChatJump}
          handleSelectSession={handleSelectSession}
          sessionActivity={sessionActivity}
          workspaceLayout={workspaceLayout}
          setResourceTab={setResourceTab}
          viewLabels={viewLabels}
          handleSidebarToggle={handleSidebarToggle}
          navigatorPresentation={navigatorPresentation}
          toggleWideChat={toggleWideChat}
          wideChat={wideChat}
          wideShell={wideShell}
          inspectorPinned={inspectorPinned}
          applyLayoutPreset={applyLayoutPreset}
          setSettingsConfigOpen={setSettingsConfigOpen}
        />
      )}
    </div>
    {unansweredOpen && <UnansweredQuestionsDialog onClose={() => setUnansweredOpen(false)} />}
    {securityVisited ? (
      <SecurityAuditView
        open={securityOpen}
        onClose={() => setSecurityActive(false)}
        sessions={fullSessions}
        currentCwd={selectedSession?.projectRoot ?? projectTrustCwd}
      />
    ) : null}
    {upkeepVisited ? (
      <UpkeepView open={upkeepOpen} onClose={() => setUpkeepActive(false)} onStartSession={startUpkeepSession} />
    ) : null}
    <UpkeepNotice message={upkeepNotice} onDismiss={dismissUpkeepNotice} />
    {settingsConfigOpen && (
      <SettingsConfig
        workspaceLinks={(["resource", "efficiency", "memory", "plugins"] as const).map(view => ({
          label: viewLabels[view],
          open: () => {
            setSettingsConfigOpen(false);
            setProjectTrustRefreshKey(key => key + 1);
            if (translatorOpen) setTranslatorActive(false);
            if (upkeepOpen) setUpkeepActive(false);
            if (securityOpen) setSecurityActive(false);
            selectWorkspaceView(view);
          },
        }))}
        cwd={projectTrustCwd}
        sessionId={selectedSession?.id ?? null}
        onClose={() => {
          setSettingsConfigOpen(false);
          // 설정에서 신뢰를 바꿨을 수 있으니 열린 프로젝트의 상태를 다시 읽는다.
          setProjectTrustRefreshKey((key) => key + 1);
          requestComposerFocus();
        }}
        onModelsChanged={() => setModelsRefreshKey((key) => key + 1)}
        onReloaded={() => remountMainPane()}
      />
    )}
    {reloginTarget !== null && (
      <ModelsConfig
        cwd={projectTrustCwd}
        onClose={closeRelogin}
        onModelsChanged={() => setModelsRefreshKey((key) => key + 1)}
        relogin={{ target: reloginTarget, outcome: reloginStatus, onLoginSucceeded: handleReloginSucceeded }}
      />
    )}
    {projectTrustDialogOpen && projectTrustCwd && (
      <ProjectTrustDialog
        cwd={projectTrustCwd}
        busy={projectTrustBusy}
        scheduled={projectTrust?.pending === "grant"}
        error={projectTrustError}
        onCancel={() => {
          if (projectTrustBusy) return;
          setProjectTrustDialogOpen(false);
          requestComposerFocus();
        }}
        onConfirm={() => void sendProjectTrustAction("grant")}
        onCancelSchedule={() => void sendProjectTrustAction("cancel")}
      />
    )}
    </ComposerAttachContext.Provider>
  );
}
