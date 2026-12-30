"use client";
import { isStudioEntry } from "./studio/Canvas";
import { workbench, workspaceActions } from "@/lib/native/workbench";
import { required, surface, Surface, dom, widget } from "@/components/workbench";
import { SessionOwner, usePaneChannels, type Agent } from "./studio/session";
import { StudioWorkspace } from "./studio/Workspace";

import { useState, useCallback, useRef, useEffect, useReducer, type ReactNode, type SyntheticEvent } from "react";
import { useSearchParams, type ReadonlyURLSearchParams } from "next/navigation";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import type { SessionActivity } from "./SessionSidebar";
import type { ChatJumpRequest } from "./ChatWindow";
import { PaletteTranscriptSearch, type OpenTranscriptHit } from "./PaletteTranscriptSearch";
import { NotificationPermission, useNotificationPermission } from "./NotificationPermission";
import type { AuxiliaryDeckView } from "./workspace/AuxiliaryDeck";
import type { NavigatorMode } from "@/lib/navigator-modes";
import { createProcessLogStore } from "./chat-window/process-log-store";
import type { ResourceTab } from "./workspace/ResourcePanel";
import type { LabWidgetReport } from "./workspace/PluginLabPanel";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import { useIsCompactWorkspace, useIsMobile } from "@/hooks/useIsMobile";
import { useSubagentCap } from "@/hooks/useDisplaySettings";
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
import { useRelogin } from "./app-shell/relogin";
import { useInspectorOpen, useShellWidth, useWideChat } from "./app-shell/shell-preferences";
import { useComposerStartPlace } from "./app-shell/start-place";
import { useTopPanel } from "./app-shell/top-panel";
import { useStartUpkeepSession } from "./app-shell/upkeep-session";
import { getInspectorViewLabels, getViewLabels } from "./app-shell/view-labels";
import { useMainRunEvents } from "./app-shell/run-events";
import { usePreviousSession, useSessionNavigation } from "./app-shell/session-navigation";
import { ChatPaneHead, useSplitView } from "./app-shell/split-view";
import { TranscriptPlaceholder } from "./app-shell/TranscriptPlaceholder";
import { describeSession, useAutoName, useWindowTitle, WorkspaceHeader } from "./app-shell/WorkspaceHeader";
import { WorkspaceRail } from "./app-shell/WorkspaceRail";

const ChatWindow = lazyView(async () => (await import("./ChatWindow")).ChatWindow);
const SidebarContent = lazyView(async () => (await import("./app-shell/SidebarContent")).SidebarContent);
const WorkspaceDeck = lazyView(async () => (await import("./app-shell/WorkspaceDeck")).WorkspaceDeck);
const WorkspaceDock = lazyView(async () => (await import("./app-shell/WorkspaceDock")).WorkspaceDock);
const TopPanelLayer = lazyView(async () => (await import("./app-shell/TopPanelLayer")).TopPanelLayer);
const StudioDetails = lazyView(async () => (await import("./studio/Details")).StudioDetails);
const UnansweredQuestionsDialog = lazyView(async () => (await import("./UnansweredQuestionsDialog")).UnansweredQuestionsDialog);
const ModelsConfig = lazyView(async () => (await import("./ModelsConfig")).ModelsConfig);
const SettingsConfig = lazyView(async () => (await import("./SettingsConfig")).SettingsConfig);
const TranslatorView = lazyView(async () => (await import("./translator/TranslatorView")).TranslatorView);
const UpkeepView = lazyView(async () => (await import("./upkeep/UpkeepView")).UpkeepView);
const SecurityAuditView = lazyView(async () => (await import("./security/SecurityAuditView")).SecurityAuditView);

export interface AppShellProps {
  entry?: "studio" | "workspace";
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
  entry = "studio",
  auxiliaryDeck,
  resourcePanel,
}: AppShellProps = {}) {
  // Next widens `useSearchParams()` to `| null` for the whole app once a `pages/` route exists,
  // because there the router can render before the query is known. This component only ever runs
  // under the App Router, where the hook is declared to return the params themselves.
  const searchParams = useSearchParams() as ReadonlyURLSearchParams;
  const [initialNavigation] = useState(() => getInitialNavigation(searchParams));
  const [studio, setStudio] = useState(() => entry === "studio" && isStudioEntry(searchParams.get("view")));
  const applicationRef = useRef<HTMLDivElement>(null);
  const [studioDeckKey, setStudioDeckKey] = useState<number | null>(null);
  const { preference, toggleTheme, isDark } = useTheme();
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
  const { pinDecision, wideShell } = useShellWidth(applicationRef);
  useEffect(() => {
    if (!composerFocusRequest) return;
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        const editor = applicationRef.current?.querySelector<HTMLTextAreaElement>("textarea[data-ru=composer]");
        if (editor) editor.focus({ preventScroll: true });
        else composerFocusRef.current?.();
      });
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
    for (const action of workspaceActions(workbench().activate(view === "chat", restoreFocus, isCompactWorkspace))) {
      switch (action) {
        case "select": dispatchWorkspaceLayout({ type: "select-view", view }); break;
        case "clearPanel": setActiveTopPanel(null); break;
        case "hideStack": setTurnStackOpen(false); break;
        case "focus": requestComposerFocus(); break;
        case "closeDrawer": setCompactDrawerOpen(false); break;
      }
    }
  }, [isCompactWorkspace, requestComposerFocus, setActiveTopPanel, setCompactDrawerOpen]);

  const fileTabState = useFileTabs({
    dispatchWorkspaceLayout,
    setActiveTopPanel,
    isCompactWorkspace,
    setCompactDrawerOpen,
    selectWorkspaceView,
    workspaceLayout,
  });
  const { selectFileProject, setActiveFileTabId, handleOpenFile, activeFileTab } = fileTabState;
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
    showInbox,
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
    selectFileProject,
  });
  // A fresh inbox is not an empty chat. Returning from a project composer
  // keeps the existing owner (and any model/account overrides) for this pane.
  const [returningDraft, setReturningDraft] = useState<number | null>(null);
  const keepProjectDraft = !studio || returningDraft === sessionKey;
  const effectiveNewSessionCwd = newSessionCwd ?? (keepProjectDraft && selectedSession === null ? activeCwd : null);
  const projectCwd = selectedSession?.cwd ?? effectiveNewSessionCwd;
  const maintenance = useShellMaintenance({ selectedSession, setRefreshKey, setGitRefreshKey });

  const { expandFocusPendingRef, toggleDeckExpanded } = useDeckExpansion(workspaceLayout.deckExpanded, dispatchWorkspaceLayout);

  const selectedSessionId = selectedSession?.id ?? null;
  const studioDeck = studio && studioDeckKey === sessionKey && workspaceLayout.activeView !== "chat";
  if (studioDeckKey !== null && !studioDeck) setStudioDeckKey(null);
  const closeDetails = useCallback(() => {
    setStudioDeckKey(null);
    setActiveTopPanel(null);
    selectWorkspaceView("chat", true);
  }, [selectWorkspaceView, setActiveTopPanel]);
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
    for (const action of workspaceActions(workbench().toggle_sidebar(isCompactWorkspace, workspaceLayout.transientLayer === "navigator-drawer"))) {
      switch (action) {
        case "clearPanel": setActiveTopPanel(null); break;
        case "openDrawer": case "closeDrawer": setCompactDrawerOpen(action === "openDrawer"); break;
        case "focus": requestComposerFocus(); break;
        case "closeLayer": dispatchWorkspaceLayout({ type: "close-layer" }); break;
        case "togglePinned":
          setSidebarOpen((open) => {
            pinnedSidebarOpenRef.current = !open;
            return !open;
          });
          break;
      }
    }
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
    setPlaceOpen: setUpkeepOpen,
    autoWorktree: true,
  });
  const startSecurityFix = useStartUpkeepSession({
    handleNewSession,
    isCompactWorkspace,
    requestComposerFocus,
    setCompactDrawerOpen,
    setUpkeepNotice,
    setPlaceOpen: setSecurityActive,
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
  const openChanges = () => {
    setActiveFileTabId(null);
    if (studio) setStudioDeckKey(sessionKey);
    selectWorkspaceView("files");
  };
  const dockActions = {
    previous: previousSession && !pendingSession ? () => handleSelectSession(previousSession) : undefined,
    changes: () => changesOpen ? selectWorkspaceView("chat") : openChanges(),
    log: () => {
      if (logAtRight) selectWorkspaceView("chat");
      setBottomLogOpen(!logBelow);
    },
    composer: requestComposerFocus,
  };

  const dockKeysAvailable = !workspaceLayout.transientLayer && !activeTopPanel && !moreMenuOpen
    && !unansweredOpen && !upkeepOpen && !securityOpen;
  // Studio owns the rest of its keyboard commands. Only the wide project's
  // change list lives outside Rune, in the same file panel as the full transcript.
  useGlobalKeyboardShortcuts(studio && !settingsConfigOpen ? {
    enabled: reloginTarget === null,
    dockActions: dockKeysAvailable && wideShell && selectedSession && !pendingSession && !studioDeck
      ? { changes: openChanges } : undefined,
    onEscape: () => {
      // A transient control such as a retry button can disappear on its own.
      if (!studioDeck || !dockKeysAvailable || document.activeElement !== document.body) return false;
      closeDetails();
      return true;
    },
  } : {
    onNewSession: (cwd: string) => handleNewSession("", cwd),
    onToggleCommandPalette: () => toggleWorkspaceLayer("command-palette"),
    onToggleNavigator: handleSidebarToggle,
    onToggleResources: () => selectWorkspaceView(
      workspaceLayout.activeView === "resource" ? "chat" : "resource",
      true,
    ),
    onSelectView: (view) => selectWorkspaceView(view, true),
    onCycleView: cycleWorkspaceView,
    onNavigateSession: navigateProjectSession,
    dockActions: dockKeysAvailable && showDock ? dockActions : undefined,
    onEscape: () => {
      if (closeTopWorkspaceLayer()) return true;
      if (!logBelow) return false;
      setBottomLogOpen(false);
      requestComposerFocus();
      return true;
    },
    enabled: !studio && !settingsConfigOpen && reloginTarget === null,
    activeCwd,
  });

  const { handleAgentEnd, handleAttentionNeeded } = useMainRunEvents({
    selectedSession,
    translate,
    handleSelectSession,
    hydrateSelectedSession,
    setRefreshKey,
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
  const presentation = workbench().inspector_mode(inspectorPinned, inspectorOpen, workspaceLayout.activeView !== "chat", turnStackOpen, isMobile);
  const showAuxiliaryDeck = studio ? studioDeck : presentation !== 0;
  const deckAsSheet = presentation === 2;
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
  const renderDeck = (snapshot?: Agent | null) => auxiliaryDeck ?? (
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
      logBelow={!studio && logBelow}
      handleOpenLinkedFile={handleOpenLinkedFile}
      processFocusRequest={processFocusRequest}
      sessionStats={snapshot === undefined ? sessionStats : snapshot?.sessionStats ?? null}
      sideChatStore={sideChatStore}
      sideChatFlights={sideChatFlights}
      sideChatSessionCensus={sideChatSessionCensus}
      setTurnSlot={setTurnSlot}
      translate={translate}
      inspectorView={inspectorView}
      selectInspectorView={studio ? view => {
        if (view === "turn") {
          setStudio(false);
          showTurnInspector();
        } else selectWorkspaceView(view);
      } : selectInspectorView}
      inspectorViewLabels={inspectorViewLabels}
      effectiveNewSessionCwd={effectiveNewSessionCwd}
      subagents={snapshot === undefined ? subagents : snapshot?.subagents ?? []}
      fileViewerSlot={fileViewerSlot}
      closeInspector={studio ? closeDetails : closeInspector}
      inspectorPinned={!studio && inspectorPinned}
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
  );
  const auxiliaryDeckContent = !studio && showAuxiliaryDeck ? renderDeck() : null;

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
    showChat: !studio && showChat,
    deckReplacesTranscript,
    besideSession,
    splitShownRef,
    showAuxiliaryDeck,
    inspectorPinned,
    translate,
    openBeside,
    fullSessions,
  });

  const { primary, beside } = usePaneChannels(sessionKey, !studio && splitShown ? besideKey : null);
  const openTools = useCallback((id: string, entryId?: string) => {
    if (id === "settings" || id === "models") { setSettingsConfigOpen(true); return; }
    if (id === "unanswered") { setUnansweredOpen(true); return; }
    if (id === "transcriptSearch") { toggleWorkspaceLayer("command-palette"); return; }
    if (id === "sessionInfo" || id === "branchTree") {
      if (selectedSessionId && !pendingSession) setActiveTopPanel(id === "sessionInfo" ? "session" : "branches");
      return;
    }
    if (id === "openFile" && entryId && !pendingSession) {
      setStudioDeckKey(sessionKey);
      handleOpenLinkedFile(entryId);
      return;
    }
    const view = id === "log" ? "process" : id === "preview" ? "files" : id;
    if (view === "files" || view === "process" || view === "subagents" || view === "resource"
      || view === "sidechat" || view === "efficiency" || view === "plugins" || view === "memory") {
      setStudioDeckKey(sessionKey);
      selectWorkspaceView(view);
      return;
    }
    primary.requestModelPicker(id === "pickModel");
    setStudio(false);
    setActiveTopPanel(null);
    setTurnStackOpen(false);
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
    switch (id) {
      case "projects":
        setNavigatorMode("projects");
        if (isCompactWorkspace) setCompactDrawerOpen(true);
        else { pinnedSidebarOpenRef.current = true; setSidebarOpen(true); }
        break;
      case "translator": setTranslatorActive(true); break;
      case "security": setSecurityActive(true); break;
      case "upkeep": setUpkeepActive(true); break;
      case "messages":
        if (entryId && selectedSessionId) setChatJump({ id: ++chatJumpIdRef.current, sessionId: selectedSessionId, entryId });
        break;
    }
  }, [primary, sessionKey, pendingSession, handleOpenLinkedFile, isCompactWorkspace, pinnedSidebarOpenRef, selectWorkspaceView, selectedSessionId, setActiveTopPanel,
    setCompactDrawerOpen, setNavigatorMode, setSecurityActive, setSidebarOpen, setTranslatorActive, setUpkeepActive, toggleWorkspaceLayer]);
  const openTranscriptHit: OpenTranscriptHit = (session, hit) => {
    dispatchWorkspaceLayout({ type: "close-layer" });
    if (studio) openTools("messages");
    else selectWorkspaceView("chat", false);
    setChatJump({ id: ++chatJumpIdRef.current, sessionId: session.id, entryId: hit.entryId });
    handleSelectSession(session);
  };
  const owners = <>
    {showChat && <SessionOwner key={sessionKey} source={primary} session={selectedSession}
      newSessionCwd={effectiveNewSessionCwd} newSessionAutoWorktree={newSessionAutoWorktree}
      initialData={preloadedSessionData} transitioning={pendingSession !== null} onAgentEnd={handleAgentEnd}
      onAttentionNeeded={handleAttentionNeeded} onSessionCreated={handleSessionCreated} onSessionForked={handleSessionForked}
      modelsRefreshKey={modelsRefreshKey} chatInputRef={chatInputRef} playAttention={playAttention}
      onBranchDataChange={handleBranchDataChange} onSystemPromptChange={handleSystemPromptChange}
      onSessionStatsPanelOpen={openSessionStatsPanel} />}
    {beside && besideSession && <SessionOwner key={besideKey} source={beside} session={besideSession}
      newSessionCwd={null} modelsRefreshKey={modelsRefreshKey} onAgentEnd={handleBesideAgentEnd} playAttention={playAttention} />}
  </>;
  const restoreId = initialSessionRestored ? null : initialSessionId;
  const skipProjectRestore = !!(selectedSession || newSessionCwd || initialNavigation.requestedCwd || activeCwd);
  const settingsProps = () => ({
    workspaceLinks: (["resource", "efficiency", "memory", "plugins"] as const).map(view => ({
      label: viewLabels[view],
      open: () => {
        setSettingsConfigOpen(false);
        if (translatorOpen) setTranslatorActive(false);
        if (upkeepOpen) setUpkeepActive(false);
        if (securityOpen) setSecurityActive(false);
        if (studio) openTools(view);
        else selectWorkspaceView(view);
      },
    })),
    cwd: projectCwd,
    sessionId: selectedSession?.id ?? null,
    onClose: () => {
      setSettingsConfigOpen(false);
      if (!studio) requestComposerFocus();
    },
    onModelsChanged: () => setModelsRefreshKey((key) => key + 1),
    onReloaded: remountMainPane,
  });
  if (studio) {
    const details = studioDeck || !!activeTopPanel;
    const searching = workspaceLayout.transientLayer === "command-palette";
    const modalOpen = settingsConfigOpen || unansweredOpen || details || searching;
    return <div className="studio-application" ref={applicationRef}>
      {owners}
      <ServerRestartOverlay maintenance={maintenance} translate={translate} />
      <ShellStatusBanners maintenance={maintenance} translate={translate} />
      <div className="studio-top-anchor" ref={topBarRef} />
      <div style={{ display: "contents" }} inert={modalOpen}>
      <StudioWorkspace source={primary} sessionList={sessionList} session={selectedSession} pending={pendingSession}
        draftCwd={effectiveNewSessionCwd} activeCwd={activeCwd} initialSessionId={restoreId} initialCwdStatus={initialCwdStatus}
        skipInitialProjectSelection={skipProjectRestore} onInitialRestoreDone={handleInitialRestoreDone}
        refreshKey={refreshKey} onCwdChange={handleCwdChange} onOpen={handleSelectSession} onNew={handleNewSession}
        onBack={showInbox} onTool={openTools} onBranch={handleBranchLeafChange} onRecover={remountMainPane}
        modalOpen={modalOpen}
        onBackgroundTaskDone={playAttention} chatInputRef={chatInputRef} unlockAudio={unlockAudio} usage={usage} dark={isDark} />
      </div>
      {details && <ComposerAttachContext.Provider value={attachToComposer}>
        <StudioDetails key={sessionKey} source={primary} sessionId={selectedSessionId} cwd={projectCwd ?? null}
          top={!!activeTopPanel} expanded={workspaceLayout.deckExpanded} close={closeDetails}
          log={!activeTopPanel && inspectorView === "process" ? processLogStore : undefined}
          render={snapshot => activeTopPanel
            ? <TopPanelLayer activeTopPanel={activeTopPanel} topPanelPos={topPanelPos} topPanelRef={topPanelRef}
              closeTopPanel={closeDetails} translate={translate} locale={locale} branchState={branchState}
              selectedSession={selectedSession} handleBranchLeafChange={handleBranchLeafChange} systemPrompt={systemPrompt}
              sessionStats={snapshot?.sessionStats ?? null} contextUsage={snapshot?.contextUsage ?? null} />
            : renderDeck(snapshot)} />
      </ComposerAttachContext.Provider>}
      {searching && <PaletteTranscriptSearch t={translate} onPick={openTranscriptHit} onDismiss={() => toggleWorkspaceLayer("command-palette")} />}
      {settingsConfigOpen && <SettingsConfig {...settingsProps()} />}
      {unansweredOpen && <UnansweredQuestionsDialog onClose={() => setUnansweredOpen(false)} />}
    </div>;
  }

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
    surface("beside_pane", [], {
      chatPane: () => dom<"div">({
        key: `pane-${besideKey}`,
        onPointerDownCapture: promoteFromEvent,
        onFocusCapture: promoteFromEvent,
      }),
      chatPaneHead: () => widget(ChatPaneHead, { title: besidePaneTitle, onClose: closeBesidePane }),
      chatWindow: () => widget(ChatWindow, {
        source: required(beside),
        session: besideSession,
        newSessionCwd: null,
        onOpenFile: handleOpenLinkedFile,
        usageSnapshot: usage,
        soundEnabled,
        onSoundToggle,
        unlockAudio,
        turnInspectorFolded: isMobile,
        shellConnected: false,
      }),
    })
  ) : null;

  const sidebarContent = (
    <SidebarContent
      sessionListProps={{
        sessionList,
        selectedSessionId: pendingSession?.id ?? selectedSession?.id ?? null,
        optimisticSession: pendingSession ?? selectedSession,
        onSelectSession: handleSelectSession,
        onNewSession: handleNewSession,
        initialSessionId: restoreId,
        skipInitialProjectSelection: skipProjectRestore,
        onInitialRestoreDone: handleInitialRestoreDone,
        refreshKey,
        onSessionDeleted: handleSessionDeleted,
        selectedCwd: selectedSession?.cwd ?? effectiveNewSessionCwd ?? activeCwd,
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

  return <div className="studio-application" ref={applicationRef}>
    {owners}
    <div className="studio-return">
      <button type="button" onClick={() => {
        dispatchWorkspaceLayout({ type: "close-layer" });
        setActiveTopPanel(null);
        setMoreMenuOpen(false);
        if (translatorOpen) setTranslatorActive(false);
        if (securityOpen) setSecurityActive(false);
        if (upkeepOpen) setUpkeepOpen(false);
        if (isCompactWorkspace) setCompactDrawerOpen(false);
        setReturningDraft(effectiveNewSessionCwd ? sessionKey : null);
        setStudio(true);
      }}>{locale === "ko" ? "Rune 대화로 돌아가기" : "Return to Rune chat"}</button>
    </div>
    <Surface name="shell" facts={[
        isCompactWorkspace,
        navigatorPresentation.laidOut,
        besideDropActive,
        splitFits,
        showChat,
        deckReplacesTranscript,
        translatorVisited,
        showDock,
        inspectorPinned,
        inspectorShown,
        sidePlaceOpen,
        deckAsSheet,
        workspaceLayout.transientLayer === "command-palette",
        unansweredOpen,
        securityVisited,
        upkeepVisited,
        settingsConfigOpen,
        reloginTarget !== null,
        splitShown,
        mainPaneFirst,
        besidePane,
    ]} bindings={{
      composerAttachContextProvider: () => widget(ComposerAttachContext.Provider, { value: attachToComposer }),
      serverRestartOverlay: () => widget(ServerRestartOverlay, { maintenance, translate }),
      workspaceShell: () => dom<"div">({
        ref: setShellNode,
        "data-active-view": workspaceLayout.activeView,
        "data-deck-mode": pinDecision.deck,
        "data-deck-visible": showAuxiliaryDeck,
        "data-chat-wide": wideChat ? "true" : "false",
        style: { "--w-inspector": `${inspectorResizer.width}px` } as React.CSSProperties,
      }),
      railContent: () => railContent,
      drawerBackdrop: () => dom<"div">({
        className: `sidebar-overlay-backdrop${navigatorPresentation.drawer ? " is-open" : ""}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarModeShift ? " sidebar-mode-shift" : ""}`,
        onClick: () => {
          setCompactDrawerOpen(false);
          requestComposerFocus();
        },
      }),
      sidebarResizerPanelRef: () => dom<"div">({
        ref: sidebarResizer.panelRef,
        className: `sidebar-container${navigatorPresentation.laidOut ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarModeShift ? " sidebar-mode-shift" : ""}${sidebarResizer.isResizing ? " sidebar-resizing" : ""}`,
        "aria-hidden": isCompactWorkspace && !navigatorPresentation.presented,
        inert: isCompactWorkspace && !navigatorPresentation.presented,
        style: {
          "--sidebar-width": `${sidebarResizer.width}px`,
        } as React.CSSProperties,
      }),
      sidebarContent: () => sidebarContent,
      sidebarGrip: () => dom<"div">({
        ...sidebarResizer.separatorProps,
        className: `panel-resize-handle sidebar-resize-handle${sidebarResizer.isResizing ? " is-resizing" : ""}`,
        title: `${translate("layout.resizeSidebar")}: ${translate("layout.resizeHint")}`,
      }),
      workspaceSessionRegion: () => dom<"div">({
        "data-active-view": workspaceLayout.activeView,
        "aria-hidden": navigatorPresentation.drawer,
        inert: navigatorPresentation.drawer,
      }),
      workspaceHeaderStack: () => dom<"div">({
        ref: topBarRef,
        "data-soft-keyboard": softKeyboardOpen && isMobile ? "open" : undefined,
      }),
      shellStatusBanners: () => widget(ShellStatusBanners, { maintenance, translate }),
      notificationPermission: () => widget(NotificationPermission, { variant: "banner", locale, ...notificationPermission }),
      workspaceHeader: () => widget(WorkspaceHeader, {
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
        autoName,
        showChat,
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
      }),
      topPanelLayer: () => widget(TopPanelLayer, {
        activeTopPanel,
        topPanelPos,
        topPanelRef,
        closeTopPanel,
        translate,
        locale,
        branchState,
        selectedSession,
        handleBranchLeafChange,
        systemPrompt,
        sessionStats,
        contextUsage,
      }),
      chatSessionColumn: () => dom<"div">({
        ref: chatLayoutRef,
        "data-translator-open": translatorOpen ? "true" : undefined,
        onDragOver: handleChatDragOver,
        onDragLeave: handleChatDragLeave,
        onDrop: handleChatDrop,
      }),
      chatBesideDrop: () => dom<"div">({
        "data-blocked": splitFits ? undefined : "true",
        "data-side": splitShown && !mainPaneFirst ? "start" : undefined,
      }),
      besideBlockedReason: () => besideBlockedReason,
      chatPane: () => dom<"div">({ key: `pane-${sessionKey}` }),
      chatPaneHead: () => widget(ChatPaneHead, { title: sessionTitle, onClose: closeMainPane }),
      chatWindow: () => widget(ChatWindow, {
        source: primary,
        session: selectedSession,
        usageSnapshot: usage,
        newSessionCwd: effectiveNewSessionCwd,
        transitioning: pendingSession !== null,
        onSessionForked: handleSessionForked,
        onNewTask: cwd => handleNewSession("", cwd),
        chatInputRef,
        onSessionStatsChange: handleSessionStatsChange,
        onContextUsageChange: handleContextUsageChange,
        onSubagentsChange: setSubagents,
        onLabWidgetsChange: handleLabWidgetsChange,
        onOpenWorkspaceView: openWorkspaceView,
        onOpenSessionList: navigatorPresentation.presented ? undefined : handleSidebarToggle,
        onRevealToolCall: revealToolCallInLog,
        composerStartPlace,
        onOpenMaker: openMaker,
        selectedMaker,
        onProcessLogChange: processLogStore.set,
        onOpenFile: handleOpenLinkedFile,
        transcriptReplacement: surface("replacement", [deckReplacesTranscript], { content: () => auxiliaryDeckContent }),
        onComposerFocusChange: registerComposerFocus,
        onSessionBusyChange: setSessionBusy,
        onWaitingChange: setMainWaiting,
        onAttentionChange: setMainNeedsInput,
        soundEnabled,
        onSoundToggle,
        playAttention,
        unlockAudio,
        jumpRequest: chatJump,
        onJumpHandled: handleChatJumpHandled,
        turnInspectorTarget: showAuxiliaryDeck && inspectorView === "turn" ? turnSlot : null,
        onShowTurnInspector: showTurnInspector,
        turnInspectorFolded: isMobile,
      }),
      besidePane: () => besidePane,
      auxiliaryDeckContent: () => auxiliaryDeckContent,
      transcriptPlaceholder: () => widget(TranscriptPlaceholder, {
        initialCwdStatus,
        requestedCwd: initialNavigation.requestedCwd,
        initialCwdError,
        showPlaceholder,
        activeCwd,
        translate,
      }),
      translatorView: () => widget(TranslatorView, { visible: translatorOpen, onBack: () => setTranslatorActive(false) }),
      workspaceDock: () => widget(WorkspaceDock, {
        actions: dockActions,
        previous: previousSession,
        changesOpen,
        logOpen: logBelow,
        logStore: processLogStore,
        sessionId: selectedSessionId,
        logTitle: viewLabels.process,
        onOpenFile: handleOpenLinkedFile,
        translate,
      }),
      inspectorResizeHandle: () => widget(InspectorResizeHandle, { sizing: inspectorSizing, translate }),
      inspectorSheetScrim: () => dom<"div">({ onClick: closeInspector }),
      workspaceAuxiliaryDeckSlot: () => dom<"aside">({
        "aria-label": translate("inspector.label"),
        tabIndex: -1,
        ref: focusInspectorSheet,
        onKeyDown: (event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          closeInspector();
        },
      }),
      commandPalette: () => widget(CommandPalette, {
        commandPaletteRef,
        dispatchWorkspaceLayout,
        requestComposerFocus,
        locale,
        translate,
        selectWorkspaceView,
        openTranscriptHit,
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
      }),
      unansweredQuestionsDialog: () => widget(UnansweredQuestionsDialog, { onClose: () => setUnansweredOpen(false) }),
      securityAuditView: () => widget(SecurityAuditView, {
        open: securityOpen,
        onClose: () => setSecurityActive(false),
        sessions: fullSessions,
        currentCwd: selectedSession?.projectRoot ?? projectCwd,
        onStartFix: startSecurityFix,
      }),
      upkeepView: () => widget(UpkeepView, {
        open: upkeepOpen,
        onClose: () => setUpkeepActive(false),
        onStartSession: startUpkeepSession,
      }),
      upkeepNotice: () => widget(UpkeepNotice, { message: upkeepNotice, onDismiss: dismissUpkeepNotice }),
      settingsConfig: () => widget(SettingsConfig, settingsProps()),
      modelsConfig: () => widget(ModelsConfig, {
        cwd: projectCwd,
        onClose: closeRelogin,
        onModelsChanged: () => setModelsRefreshKey((key) => key + 1),
        relogin: { target: required(reloginTarget), outcome: reloginStatus, onLoginSucceeded: handleReloginSucceeded },
      }),
    }} translate={translate} />
  </div>;
}
