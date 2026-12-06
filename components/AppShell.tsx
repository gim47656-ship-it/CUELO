"use client";

import { useState, useCallback, useRef, useEffect, useMemo, useReducer, type ReactNode } from "react";
import { useRouter, useSearchParams, type ReadonlyURLSearchParams } from "next/navigation";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { SessionSidebar, type SessionActivity } from "./SessionSidebar";
import { SessionTabs, useSessionTabs } from "./app-shell/SessionTabs";
import type { ChatSessionReadout } from "./workspace/SessionInfoPanel";
import { ChatWindow, type ChatJumpRequest } from "./ChatWindow";
import { UnansweredQuestionsDialog } from "./UnansweredQuestionsDialog";
import type { MakerSelection } from "./answer-status/AnswerStatusContext";
import { SettingsConfig } from "./SettingsConfig";
import { NotificationPermission, useNotificationPermission } from "./NotificationPermission";
import { ProjectTrustDialog } from "./ProjectTrustDialog";
import type { AuxiliaryDeckView } from "./workspace/AuxiliaryDeck";
import { SessionBesideContext } from "./workspace/session-beside";
import type { NavigatorMode } from "@/lib/navigator-modes";
import type { ProcessLogData } from "./workspace/ProcessLogPanel";
import type { ResourceTab } from "./workspace/ResourcePanel";
import type { LabWidgetReport } from "./workspace/PluginLabPanel";
import { useTheme } from "@/hooks/useTheme";
import { useGraphiteWallpaperSync } from "@/hooks/useGraphiteTheme";
import { useI18n } from "@/hooks/useI18n";
import { useIsCompactWorkspace, useIsMobile } from "@/hooks/useIsMobile";
import { useSoftKeyboardOpen, useViewportHeight } from "@/hooks/useViewportHeight";
import { useAudio } from "@/hooks/useAudio";
import { useUsageSnapshot } from "@/hooks/useUsageSnapshot";
import { useSyncedAccountFaces } from "@/hooks/useAccountFaces";
import { SidebarUsage, createReloginCheck } from "./SidebarUsage";
import { ModelsConfig, type OAuthReloginOutcome, type OAuthReloginTarget } from "./ModelsConfig";
import { TranslatorPanel, TranslatorView } from "./translator/TranslatorView";
import { useTranslatorText } from "./translator/i18n";
import { OmpUpdateIndicator } from "./OmpUpdateIndicator";
import { RepoSyncIndicator } from "./RepoSyncIndicator";
import { UpkeepNotice, UpkeepView } from "./upkeep/UpkeepView";
import { UPKEEP_TEXT } from "./upkeep/text";
import { copyText } from "@/lib/clipboard";
import { getDraft, setDraft } from "@/lib/draft-store";
import { getFileName } from "@/lib/file-paths";
import type { OpenFileHandler } from "@/lib/file-links";
import { buildAtMentionText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import { getInitialNavigation } from "@/lib/initial-navigation";
import { createSideChatFlightRegistry, createSideChatHistoryStore } from "@/lib/hanse-sidechat-client";
import {
  DEFAULT_WORKSPACE_LAYOUT_STATE,
  getDeckPresentation,
  getWorkspacePinDecision,
  reduceWorkspaceLayout,
  type WorkspaceEfficiencyTab,
  WORKSPACE_VIEW_IDS,
  type WorkspacePanelViewId,
  type WorkspaceViewId,
} from "@/lib/workspace-layout";
import { WIDE_SHELL_MIN_WIDTH } from "@/lib/panel-layout";
import type { ExtensionWidgetItem, SubagentSnapshot } from "@/lib/types";
import { AgyChat } from "./AgyChat";
import { isAgyId } from "@/lib/agy-chat";
import { ComposerStartPlace, type ChatInputHandle, type StartPlaceProject } from "./ChatInput";
import type { SessionStatsInfo } from "@/lib/omp-types";
import { ComposerAttachContext } from "./ComposerAttachContext";
import { CommandPalette, TRANSIENT_LAYER_FOCUSABLE_SELECTOR } from "./app-shell/CommandPalette";
import { useFileTabs, WorkspaceFileView } from "./app-shell/file-tabs";
import { InspectorResizeHandle, useInspectorSizing, useLayoutPresets } from "./app-shell/inspector-sizing";
import { ServerRestartOverlay, ShellStatusBanners, useShellMaintenance } from "./app-shell/maintenance";
import { useNavigator } from "./app-shell/navigator";
import { useShellPlaces } from "./app-shell/places";
import { useProjectTrust } from "./app-shell/project-trust";
import { useMainRunEvents } from "./app-shell/run-events";
import { useSessionNavigation } from "./app-shell/session-navigation";
import { ChatPaneHead, orderPanes, useSplitView } from "./app-shell/split-view";
import { TopPanelLayer } from "./app-shell/TopPanelLayer";
import { TranscriptPlaceholder } from "./app-shell/TranscriptPlaceholder";
import { WorkspaceDeck } from "./app-shell/WorkspaceDeck";
import { describeSession, useAutoName, useSubagentCap, useWindowTitle, WorkspaceHeader } from "./app-shell/WorkspaceHeader";
import { WorkspaceRail } from "./app-shell/WorkspaceRail";

export interface AppShellProps {
  /** Optional auxiliary override; native AuxiliaryDeck is the default. */
  auxiliaryDeck?: ReactNode;
  /** Optional usage/models override; it renders inside the auxiliary panel. */
  resourcePanel?: ReactNode;
}

const WIDE_CHAT_STORAGE_KEY = "omp-web:wide-chat";
const INSPECTOR_STORAGE_KEY = "omp-web:inspector-open";
function createAppSideChatStore() {
  try {
    return createSideChatHistoryStore(typeof window === "undefined" ? null : window.localStorage);
  } catch {
    return createSideChatHistoryStore(null);
  }
}

/**
 * 발주 카드에서 그 Maker 행이 초점을 받을 버튼. 카드가 접혀 다시 그려졌으면 카드의 펼침 버튼이다.
 * 대화가 가려져 행이 화면에 없으면 null이다.
 */
function findDispatchFocusTarget(origin: string): HTMLElement | null {
  const row = document.querySelector<HTMLElement>(`[data-dispatch-key="${CSS.escape(origin)}"]`);
  if (!row || row.getClientRects().length === 0) return null;
  return row.querySelector<HTMLElement>(".answer-dispatch-open")
    ?? row.closest(".answer-dispatch")?.querySelector<HTMLElement>(".answer-dispatch-toggle")
    ?? null;
}

/** 헤더 위 패널(세션 정보·시스템 프롬프트·분기)을 연 조작부. 메뉴 항목은 메뉴와 함께 사라지므로 더 보기 버튼을 돌려준다. */
function findTopPanelOpener(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active.closest("[data-top-panel-opener]")
    ? active
    : document.querySelector<HTMLElement>(".workspace-header-more");
}

export function AppShell({
  auxiliaryDeck,
  resourcePanel,
}: AppShellProps = {}) {
  // 이 화면의 기본 주소. 세션을 닫거나 못 찾으면 빈 주소로 돌아간다.
  const homePath = "/";
  const router = useRouter();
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
  // Audio ownership lives here (not in ChatWindow) so a neutral attention tone can
  // also fire for tasks settling in a non-active workspace whose outcome and Main
  // identity are not available. ChatWindow receives the audio callbacks as props.
  const { soundEnabled, onSoundToggle, playCueSound, preloadCueSound, unlockAudio, soundEnabledRef } = useAudio();
  const usage = useUsageSnapshot();
  // 대화 기록의 계정 얼굴은 사용량 탭과 같은 목록에서 배정돼야 같은 계정이 같은 얼굴로
  // 보인다. 앱의 단일 사용량 구독을 여기서 한 번 흘려 넣고, 메시지들은 읽기만 한다.
  useSyncedAccountFaces(usage.state.data?.reports);
  const handleBackgroundTaskDone = useCallback(() => {
    // 다른 workspace에서 끝난 작업은 어느 계정이 했는지 알 수 없다 — 캐릭터 없이 「결과 확인」
    // 태그로만 내보내고, 캐릭터를 모르므로 기존 중립 tone이 난다. 이 자리는 말풍선을 띄우지
    // 않으므로 소리를 끈 상태에서는 낼 것이 없다.
    if (soundEnabledRef.current) void playCueSound(null, "done");
  }, [playCueSound, soundEnabledRef]);
  // A palette search hit waiting for its session's chat to open at that message.
  const [chatJump, setChatJump] = useState<ChatJumpRequest | null>(null);
  const chatJumpIdRef = useRef(0);
  const handleChatJumpHandled = useCallback((id: number) => {
    setChatJump((current) => (current?.id === id ? null : current));
  }, []);
  // 넓게: on (the default) the reading column widens with the window (960px from a 1440px shell,
  // 1120px from 1800px); off keeps 720px at every width. Per browser; only "0" turns it off.
  const [wideChat, setWideChat] = useState(true);
  useEffect(() => {
    try {
      setWideChat(window.localStorage.getItem(WIDE_CHAT_STORAGE_KEY) !== "0");
    } catch {
      // Without storage the automatic width stays.
    }
  }, []);
  const toggleWideChat = useCallback(() => {
    setWideChat((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(WIDE_CHAT_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // The choice lasts for this tab only.
      }
      return next;
    });
  }, []);
  const [refreshKey, setRefreshKey] = useState(0);
  const [gitRefreshKey, setGitRefreshKey] = useState(0);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [settingsConfigOpen, setSettingsConfigOpen] = useState(false);
  // 사이드바 사용량의 「재로그인」이 연 대상 계정과, 로그인 뒤 다시 읽은 사용량으로 확인한 그 계정의 상태.
  const [reloginTarget, setReloginTarget] = useState<OAuthReloginTarget | null>(null);
  const [reloginStatus, setReloginStatus] = useState<OAuthReloginOutcome | null>(null);
  // 재로그인 확인 결과의 소유권. 늦게 끝난 이전 대상의 확인이 지금 열린 다른 대상에 찍히지 않는다.
  const [reloginCheck] = useState(() => createReloginCheck(setReloginStatus));
  const [workspaceLayout, dispatchWorkspaceLayout] = useReducer(
    reduceWorkspaceLayout,
    DEFAULT_WORKSPACE_LAYOUT_STATE,
  );
  const [resourceTab, setResourceTab] = useState<ResourceTab>("characters");
  const [efficiencyTab, setEfficiencyTab] = useState<WorkspaceEfficiencyTab>("governor");
  // The `lab:` widgets of the session ChatWindow shows, for the plugin panels. Keyed by session so a
  // panel never shows lines that arrived for another session.
  const [labWidgets, setLabWidgets] = useState<LabWidgetReport>({ sessionId: null, widgets: [] });
  const [pinDecision, setPinDecision] = useState(() => getWorkspacePinDecision(0));
  // The shell is wide enough (>= 1440px) for the 넓게 toggle, layout presets and the new-session inspector.
  const [wideShell, setWideShell] = useState(false);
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
    upkeepOpen,
    setUpkeepOpen,
    upkeepVisited,
    setUpkeepActive,
    upkeepNotice,
    setUpkeepNotice,
    dismissUpkeepNotice,
    closePlaces,
  } = useShellPlaces(requestComposerFocus);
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
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const updateDecision = (width: number) => {
      setPinDecision((current) => {
        const next = getWorkspacePinDecision(width);
        return current.navigator === next.navigator && current.deck === next.deck
          ? current
          : next;
      });
      setWideShell(width >= WIDE_SHELL_MIN_WIDTH);
    };
    updateDecision(shell.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") updateDecision(width);
    });
    observer.observe(shell);
    return () => observer.disconnect();
  }, []);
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
  // The main chat's model, reasoning, preset, Fast and usage numbers, shown by the inspector's 정보 view.
  const [sessionReadout, setSessionReadout] = useState<ChatSessionReadout | null>(null);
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

  // Work log behind the transcript - published by ChatWindow, rendered by the
  // process view inside the single auxiliary panel.
  const [processLog, setProcessLog] = useState<ProcessLogData | null>(null);

  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<"branches" | "system" | "session" | null>(null);
  const [topPanelPos, setTopPanelPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const topPanelRef = useRef<HTMLDivElement>(null);
  // 패널을 연 조작부(맥락 미터, 더 보기 메뉴). 닫으면 초점이 여기로 돌아간다. 메뉴 항목은 메뉴와 함께 사라지므로 메뉴 버튼으로 돌린다.
  const topPanelOpenerRef = useRef<HTMLElement | null>(null);
  const closeTopPanel = useCallback(() => {
    const opener = topPanelOpenerRef.current;
    topPanelOpenerRef.current = null;
    setActiveTopPanel(null);
    if (opener?.isConnected) window.requestAnimationFrame(() => opener.focus());
  }, []);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [unansweredOpen, setUnansweredOpen] = useState(false);
  // The right inspector stays open on a wide desktop until the operator hides it (per browser).
  // Below its pin width, and on the phone, 이번 턴 opens on request (turn row, peek strip, toggle).
  const [inspectorOpen, setInspectorOpenState] = useState(true);
  useEffect(() => {
    try {
      setInspectorOpenState(window.localStorage.getItem(INSPECTOR_STORAGE_KEY) !== "0");
    } catch {
      // Without storage the inspector stays open.
    }
  }, []);
  const setInspectorOpen = useCallback((open: boolean) => {
    setInspectorOpenState(open);
    try {
      window.localStorage.setItem(INSPECTOR_STORAGE_KEY, open ? "1" : "0");
    } catch {
      // The choice lasts for this tab only.
    }
  }, []);
  const [turnStackOpen, setTurnStackOpen] = useState(false);
  // ChatWindow portals the selected turn into this node while 이번 턴 is on screen.
  const [turnSlot, setTurnSlot] = useState<HTMLDivElement | null>(null);
  const inspectorPinned = pinDecision.deck === "pinned";
  // Running, answer-waiting and unread sessions, reported by the list: the rail's 우선순위 badge,
  // the palette and the session tabs read them.
  const [sessionActivity, setSessionActivity] = useState<SessionActivity>(() => ({
    running: 0,
    waiting: [],
    runningIds: new Set<string>(),
    unreadIds: new Set<string>(),
  }));

  const selectWorkspaceView = useCallback((view: WorkspaceViewId, restoreFocus = false) => {
    dispatchWorkspaceLayout({ type: "select-view", view });
    setActiveTopPanel(null);
    if (view === "chat") setTurnStackOpen(false);
    if (restoreFocus || view === "chat") requestComposerFocus();
    if (isCompactWorkspace) setCompactDrawerOpen(false);
  }, [isCompactWorkspace, requestComposerFocus, setCompactDrawerOpen]);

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
    router,
    homePath,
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

  // 넓게 보기/원래 크기를 바꾼 뒤 초점을 새 자리의 같은 토글에 둔다. 덱이 다른 자리로 다시 마운트된다.
  const expandFocusPendingRef = useRef(false);
  const toggleDeckExpanded = useCallback(() => {
    expandFocusPendingRef.current = true;
    dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: !workspaceLayout.deckExpanded });
  }, [workspaceLayout.deckExpanded]);
  useEffect(() => {
    if (!expandFocusPendingRef.current) return;
    expandFocusPendingRef.current = false;
    const frame = requestAnimationFrame(() => {
      // 덱은 보기마다 머리줄을 마운트해 두고 지금 보기만 보인다. 보이는 토글 하나에만 초점을 준다.
      [...document.querySelectorAll<HTMLElement>("#workspace-auxiliary-panel [data-panel-expand]")]
        .find((toggle) => toggle.getClientRects().length > 0)
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [workspaceLayout.deckExpanded]);

  // 덱의 Maker 상세에 열린 대상. 발주 카드(대화)와 Subagents 목록(덱)이 이 하나를 같이 본다.
  const [selectedMaker, setSelectedMaker] = useState<MakerSelection | null>(null);
  const openMaker = useCallback((selection: MakerSelection, reveal = true) => {
    setSelectedMaker(selection);
    if (reveal) selectWorkspaceView("subagents");
  }, [selectWorkspaceView]);
  const selectedSessionId = selectedSession?.id ?? null;
  useEffect(() => {
    setSelectedMaker(null);
  }, [selectedSessionId]);
  // 상세에서 뒤로 가면 연 발주 카드 행으로 초점을 돌려보낸다. 그 행이 화면에 없으면(덱이 대화를 대신하는 중)
  // 먼저 대화를 다시 보이게 한다: 넓게 본 덱은 원래 크기로, 대화 자리를 대신한 덱은 닫는다.
  const [dispatchFocusTarget, setDispatchFocusTarget] = useState<string | null>(null);
  const returnToDispatch = useCallback((origin: string) => {
    if (!findDispatchFocusTarget(origin)) {
      if (workspaceLayout.deckExpanded && pinDecision.deck === "pinned") {
        dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: false });
      } else {
        dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
      }
    }
    setDispatchFocusTarget(origin);
  }, [pinDecision.deck, workspaceLayout.deckExpanded]);
  useEffect(() => {
    if (!dispatchFocusTarget) return;
    const frame = requestAnimationFrame(() => {
      findDispatchFocusTarget(dispatchFocusTarget)?.focus();
      setDispatchFocusTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [dispatchFocusTarget]);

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
  }, [isCompactWorkspace, requestComposerFocus, setCompactDrawerOpen, workspaceLayout.transientLayer]);

  // The inspector toggle. Pinned beside the conversation it hides and shows the inspector and keeps the
  // choice; stacked (narrow window, phone) it opens 이번 턴 in the conversation's place and closes back.
  const toggleAuxiliaryPanel = useCallback(() => {
    const panelView = workspaceLayout.activeView !== "chat";
    if (inspectorPinned) {
      if (inspectorOpen || panelView) {
        if (panelView) selectWorkspaceView("chat", true);
        setInspectorOpen(false);
      } else {
        setInspectorOpen(true);
      }
      return;
    }
    if (panelView || turnStackOpen) {
      setTurnStackOpen(false);
      selectWorkspaceView("chat", true);
      return;
    }
    setTurnStackOpen(true);
  }, [inspectorOpen, inspectorPinned, selectWorkspaceView, setInspectorOpen, turnStackOpen, workspaceLayout.activeView]);
  // A turn row or the phone's peek strip asks for 이번 턴 of that turn.
  const showTurnInspector = useCallback(() => {
    if (workspaceLayout.activeView !== "chat") dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
    if (inspectorPinned) setInspectorOpen(true);
    else setTurnStackOpen(true);
  }, [inspectorPinned, setInspectorOpen, workspaceLayout.activeView]);
  const selectInspectorView = useCallback((view: AuxiliaryDeckView) => {
    if (view !== "turn") {
      selectWorkspaceView(view);
      return;
    }
    dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
    setActiveTopPanel(null);
    if (inspectorPinned) setInspectorOpen(true);
    else setTurnStackOpen(true);
  }, [inspectorPinned, selectWorkspaceView, setInspectorOpen]);
  const closeInspector = useCallback(() => {
    if (inspectorPinned) setInspectorOpen(false);
    setTurnStackOpen(false);
    dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
  }, [inspectorPinned, setInspectorOpen]);

  // The phone sheet is a modal dialog: focus moves into it on open so Escape
  // and Tab act inside the sheet, not on the covered chat behind it.
  const focusInspectorSheet = useCallback((node: HTMLElement | null) => {
    node?.focus({ preventScroll: true });
  }, []);

  // 재로그인은 설정 진입과 같은 자리를 비우고, 기존 Models 화면의 OAuth 상세를 그 계정 안내와 함께
  // 연다. 로그인은 사용자가 그 화면에서 직접 시작한다.
  const openRelogin = useCallback((target: OAuthReloginTarget) => {
    setActiveTopPanel(null);
    dispatchWorkspaceLayout({ type: "close-layer" });
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    reloginCheck.reset();
    setReloginTarget(target);
  }, [isCompactWorkspace, reloginCheck, setCompactDrawerOpen]);

  const closeRelogin = useCallback(() => {
    reloginCheck.reset();
    setReloginTarget(null);
    requestComposerFocus();
  }, [reloginCheck, requestComposerFocus]);

  // 로그인 성공은 대상 계정의 복구가 아니다. 기존 사용량 갱신으로 다시 읽어, 같은 안정 identity의
  // 계정이 실제로 켜져 있고 오류가 없을 때만 복구로 본다. 갱신이 실패해 옛 값만 있으면 확인 불가다.
  const refreshUsage = usage.refresh;
  const handleReloginSucceeded = useCallback(() => {
    if (reloginTarget !== null) reloginCheck.check(refreshUsage, reloginTarget);
  }, [refreshUsage, reloginCheck, reloginTarget]);

  const closeTopWorkspaceLayer = useCallback((): boolean => {
    if (projectTrustDialogOpen) {
      if (!projectTrustBusy) {
        setProjectTrustDialogOpen(false);
        requestComposerFocus();
      }
      return true;
    }
    if (reloginTarget !== null) {
      closeRelogin();
      return true;
    }
    if (settingsConfigOpen) {
      setSettingsConfigOpen(false);
      requestComposerFocus();
      return true;
    }
    if (moreMenuOpen) {
      setMoreMenuOpen(false);
      requestComposerFocus();
      return true;
    }
    if (activeTopPanel) {
      closeTopPanel();
      return true;
    }
    if (workspaceLayout.transientLayer) {
      if (workspaceLayout.transientLayer === "navigator-drawer") setCompactDrawerOpen(false);
      dispatchWorkspaceLayout({ type: "close-layer" });
      requestComposerFocus();
      return true;
    }
    // 넓게 본 덱 안에서 누른 Escape는 덱을 닫기 전에 원래 크기로 되돌린다. 안쪽 메뉴·대화상자는 위에서 먼저 받는다.
    if (
      workspaceLayout.deckExpanded
      && pinDecision.deck === "pinned"
      && document.activeElement?.closest("#workspace-auxiliary-panel")
    ) {
      expandFocusPendingRef.current = true;
      dispatchWorkspaceLayout({ type: "set-deck-expanded", expanded: false });
      return true;
    }
    if (workspaceLayout.activeView !== "chat") {
      dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
      requestComposerFocus();
      return true;
    }
    return false;
  }, [
    closeRelogin,
    moreMenuOpen,
    reloginTarget,
    activeTopPanel,
    closeTopPanel,
    projectTrustBusy,
    projectTrustDialogOpen,
    setProjectTrustDialogOpen,
    requestComposerFocus,
    setCompactDrawerOpen,
    settingsConfigOpen,
    workspaceLayout.activeView,
    workspaceLayout.transientLayer,
    workspaceLayout.deckExpanded,
    pinDecision.deck,
  ]);

  const toggleTopPanel = useCallback((panel: "branches" | "system" | "session") => {
    dispatchWorkspaceLayout({ type: "close-layer" });
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    topPanelOpenerRef.current = findTopPanelOpener();
    setActiveTopPanel((current) => current === panel ? null : panel);
  }, [isCompactWorkspace, setCompactDrawerOpen]);

  const openSessionStatsPanel = useCallback(() => {
    dispatchWorkspaceLayout({ type: "close-layer" });
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    topPanelOpenerRef.current = findTopPanelOpener();
    setActiveTopPanel("session");
  }, [isCompactWorkspace, setCompactDrawerOpen]);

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
  }, [isCompactWorkspace, pinnedSidebarOpenRef, requestComposerFocus, setCompactDrawerOpen, setSidebarOpen, workspaceLayout.transientLayer]);

  useEffect(() => {
    if (!activeTopPanel || !topBarRef.current) return;
    const update = () => {
      const topBarRect = topBarRef.current!.getBoundingClientRect();
      setTopPanelPos({ top: topBarRect.bottom, left: topBarRect.left, width: topBarRect.width });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(topBarRef.current);
    // 패널 밖을 누르면 닫는다. 연 조작부를 다시 누르는 경우는 그 조작부의 토글이 맡는다. 초점은 누른 곳에 둔다.
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (topPanelRef.current?.contains(target) || target.closest("[data-top-panel-opener], [role='menu']")) return;
      topPanelOpenerRef.current = null;
      setActiveTopPanel(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      ro.disconnect();
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [activeTopPanel]);

  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const returnToComposer = useCallback(() => {
    if (pinDecision.deck === "view-stack") {
      dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
    }
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    requestComposerFocus();
  }, [isCompactWorkspace, pinDecision.deck, requestComposerFocus, setCompactDrawerOpen]);

  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
    returnToComposer();
  }, [returnToComposer]);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    chatInputRef.current?.insertText(buildFileLineMentionText(relativePath, startLine, endLine));
    returnToComposer();
  }, [returnToComposer]);

  // 스크린샷 확대창의 「이 화면 수정 요청」: 붙여넣기와 같은 첨부 경로로 붙이고, 표시한 구역 설명이 있으면
  // 커서 자리에 넣은 뒤 입력창으로 돌아간다. 보내지 않는다.
  const attachToComposer = useCallback((files: File[], text?: string) => {
    const input = chatInputRef.current;
    if (!input) return false;
    input.addAttachments(files);
    if (text) input.insertText(text);
    returnToComposer();
    return true;
  }, [returnToComposer]);

  // 파일 보기 「이 요소 수정 요청」: 위치 설명을 커서 자리에 넣고 입력창으로 돌아간다(줄 멘션과 같은 길).
  const insertIntoComposer = useCallback((text: string) => {
    chatInputRef.current?.insertText(text);
    returnToComposer();
  }, [returnToComposer]);
  const handleLabWidgetsChange = useCallback((sessionId: string | null, widgets: ExtensionWidgetItem[]) => {
    setLabWidgets({ sessionId, widgets });
  }, []);

  useTheme({
    cwd: selectedSession?.cwd ?? newSessionCwd ?? activeCwd,
    syncWithOmp: true,
  });
  useGraphiteWallpaperSync();
  // The 옆 창 finishing refreshes the list; its own chat already played its cue.
  const handleBesideAgentEnd = useCallback(() => {
    setRefreshKey((k) => k + 1);
    setGitRefreshKey((k) => k + 1);
  }, []);


  // 보수 점검판의 「작업 프롬프트로 새 세션」. 그 저장소의 새 세션 입력창 초안(`new:<cwd>`, ChatWindow의
  // draftKey)에 프롬프트를 넣고 새 세션 화면을 연다. 보내지는 않는다. 이미 쓰던 초안은 지우지 않고
  // 빈 줄 뒤에 붙이며 첨부도 그대로 둔다. 저장소를 못 찾았으면 복사해 두고 사이드바에서 고르게 한다.
  const startUpkeepSession = useCallback((prompt: string, cwd: string | null) => {
    setUpkeepOpen(false);
    if (!cwd) {
      copyText(prompt).then(
        () => setUpkeepNotice(UPKEEP_TEXT.noticeNoRepo),
        () => setUpkeepNotice(UPKEEP_TEXT.noticeNoRepoCopyFailed),
      );
      if (isCompactWorkspace) setCompactDrawerOpen(true);
      return;
    }
    const draftKey = `new:${cwd}`;
    const existing = getDraft(draftKey);
    setDraft(draftKey, {
      value: existing?.value.trim() ? `${existing.value.trimEnd()}\n\n${prompt}` : prompt,
      images: existing?.images ?? [],
      documents: existing?.documents ?? [],
    });
    handleNewSession(`upkeep-${Date.now()}`, cwd, true);
    requestComposerFocus();
    setUpkeepNotice(UPKEEP_TEXT.noticeDraft);
  }, [handleNewSession, isCompactWorkspace, requestComposerFocus, setCompactDrawerOpen, setUpkeepNotice, setUpkeepOpen]);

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
  }, [activeCwd, activeProjectRootRef, fullSessions, handleSelectSession, requestComposerFocus, selectedSession]);

  const cycleWorkspaceView = useCallback((direction: -1 | 1) => {
    const currentIndex = WORKSPACE_VIEW_IDS.indexOf(workspaceLayout.activeView);
    const nextIndex = (currentIndex + direction + WORKSPACE_VIEW_IDS.length) % WORKSPACE_VIEW_IDS.length;
    selectWorkspaceView(WORKSPACE_VIEW_IDS[nextIndex], true);
  }, [selectWorkspaceView, workspaceLayout.activeView]);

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
    onEscape: closeTopWorkspaceLayer,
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
  // 「시작할 곳」: projects the app already knows from its sessions, most recent first.
  const startPlaceProjects = useMemo<StartPlaceProject[]>(() => {
    const seen = new Set<string>();
    const projects: StartPlaceProject[] = [];
    const ordered = [...fullSessions].sort((a, b) => b.modified.localeCompare(a.modified));
    for (const session of ordered) {
      const path = session.projectRoot ?? session.cwd;
      if (!path || seen.has(path)) continue;
      seen.add(path);
      projects.push({ path, name: getFileName(path) || path });
    }
    if (effectiveNewSessionCwd && !seen.has(effectiveNewSessionCwd)) {
      projects.unshift({ path: effectiveNewSessionCwd, name: getFileName(effectiveNewSessionCwd) || effectiveNewSessionCwd });
    }
    return projects;
  }, [effectiveNewSessionCwd, fullSessions]);
  const startInProject = useCallback((path: string) => {
    handleNewSession(`start-${Date.now()}`, path);
  }, [handleNewSession]);
  const composerStartPlace = wideShell && selectedSession === null && effectiveNewSessionCwd ? (
    <ComposerStartPlace cwd={effectiveNewSessionCwd} projects={startPlaceProjects} onChoose={startInProject} />
  ) : undefined;
  // Pinned: the inspector shows while open, or while a panel view was asked for. Stacked: a panel view
  // or 이번 턴 on request takes the conversation's place; on the phone it is the bottom sheet instead.
  const geminiSelected = !!selectedSessionId && isAgyId(selectedSessionId);
  const showAuxiliaryDeck = !geminiSelected && (inspectorPinned
    ? inspectorOpen || workspaceLayout.activeView !== "chat"
    : workspaceLayout.activeView !== "chat" || turnStackOpen);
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
  // A bash card in the conversation asks for its run in 작업 과정: the inspector opens (pinned, the
  // stacked view or the phone sheet) on the process view, which scrolls to that run.
  const [processFocusRequest, setProcessFocusRequest] = useState<{ toolCallId: string; nonce: number } | null>(null);
  // A request is spent once the process view is left: a later plain reopen must not replay that reveal.
  if (processFocusRequest && workspaceLayout.activeView !== "process") setProcessFocusRequest(null);
  // The process panel stays mounted across tabs and remembers the last nonce it handled, so nonces never restart.
  const revealNonceRef = useRef(0);
  const revealToolCallInLog = useCallback((toolCallId: string) => {
    setProcessFocusRequest({ toolCallId, nonce: ++revealNonceRef.current });
    selectWorkspaceView("process");
    if (inspectorPinned) setInspectorOpen(true);
  }, [inspectorPinned, selectWorkspaceView, setInspectorOpen]);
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
  const viewLabels: Record<WorkspaceViewId, string> = {
    ...(locale === "ko"
      ? { chat: "대화", process: "작업 과정", efficiency: "효율", subagents: "서브에이전트", files: "파일", resource: "캐릭터", sidechat: "사이드챗", plugins: "플러그인", memory: "기억 추적" }
      : { chat: "Chat", process: "Process", efficiency: "Efficiency", subagents: "Subagents", files: "Files", resource: "캐릭터", sidechat: "Side Chat", plugins: "Plugins", memory: "Memory trace" }),
    info: translate("sessionInfo.view"),
  };
  const inspectorViewLabels: Record<AuxiliaryDeckView, string> = { ...viewLabels, turn: translate("inspector.turn") };
  const inspectorShown = showAuxiliaryDeck && !deckPresentation.expanded;
  const fileViewerSlot = (
    <WorkspaceFileView
      tabs={fileTabState}
      activeCwd={activeCwd}
      gitRefreshKey={gitRefreshKey}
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
      processLog={processLog}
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
      sessionReadout={sessionReadout}
      subagentCap={subagentCap}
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

  const startNewSessionIn = useCallback((cwd: string) => handleNewSession(`tab-${Date.now()}`, cwd), [handleNewSession]);
  const { tabs: openTabs, closeTab, forgetSession } = useSessionTabs({
    selectedSession,
    besideSession,
    runningIds: sessionActivity.runningIds,
    fullSessions,
    censusComplete: sideChatSessionCensus.complete,
    selectSession: handleSelectSession,
    newSession: startNewSessionIn,
  });
  const waitingIds = useMemo(() => new Set(sessionActivity.waiting.map((session) => session.id)), [sessionActivity.waiting]);
  const handleSessionDeletedFromList = useCallback((sessionId: string) => {
    forgetSession(sessionId);
    handleSessionDeleted(sessionId);
  }, [forgetSession, handleSessionDeleted]);
  // The tab strip (two or more open sessions, see SessionTabs) is not shown on the phone, where the
  // list drawer is the switcher.
  const sessionTabs = !isMobile ? (
    <SessionTabs
      tabs={openTabs}
      selectedId={pendingSession?.id ?? selectedSession?.id ?? null}
      besideId={splitShown ? besideSession?.id ?? null : null}
      runningIds={sessionActivity.runningIds}
      waitingIds={waitingIds}
      unreadIds={sessionActivity.unreadIds}
      beside={besideControls}
      translate={translate}
      onSelect={handleSelectSession}
      onClose={closeTab}
      onNew={activeCwd ? () => startNewSessionIn(activeCwd) : null}
    />
  ) : null;

  // The 옆 창 title follows the header's rule for the selected session (name, else first message).
  const besideListed = besideSession ? fullSessions.find((session) => session.id === besideSession.id) ?? besideSession : null;
  const besidePaneTitle = besideListed?.name?.trim() || besideListed?.firstMessage?.trim() || besideListed?.id.slice(0, 12) || "";
  // Pointer or keyboard focus entering the 옆 창 makes it the pane being typed in; its header
  // (title and close) acts on the pane as it is.
  const promoteFromEvent = (event: React.SyntheticEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest(".chat-pane-head")) return;
    promoteBesidePane(besideKey);
  };
  const besidePane = splitShown && besideSession ? (
    <div
      key={`pane-${besideKey}`}
      className="chat-pane is-idle"
      onPointerDownCapture={promoteFromEvent}
      onFocusCapture={promoteFromEvent}
    >
      <ChatPaneHead title={besidePaneTitle} onClose={closeBesidePane} />
      {isAgyId(besideSession.id) ? <AgyChat key={besideSession.id} session={besideSession} /> : (
      <ChatWindow
        session={besideSession}
        newSessionCwd={null}
        modelsRefreshKey={modelsRefreshKey}
        onAgentEnd={handleBesideAgentEnd}
        onOpenFile={handleOpenLinkedFile}
        usageSnapshot={usage}
        soundEnabled={soundEnabled}
        onSoundToggle={onSoundToggle}
        playCueSound={playCueSound}
        preloadCueSound={preloadCueSound}
        unlockAudio={unlockAudio}
        turnInspectorFolded={isMobile}
        shellConnected={false}
      />
      )}
    </div>
  ) : null;

  const sidebarContent = (
    <>
      <SessionBesideContext.Provider value={besideControls}>
      <SessionSidebar
        selectedSessionId={pendingSession?.id ?? selectedSession?.id ?? null}
        optimisticSession={pendingSession ?? selectedSession}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        initialSessionId={initialSessionId}
        skipInitialProjectSelection={initialNavigation.requestedCwd !== null}
        onInitialRestoreDone={handleInitialRestoreDone}
        refreshKey={refreshKey}
        onSessionDeleted={handleSessionDeletedFromList}
        onSessionArchived={forgetSession}
        selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
        onCwdChange={handleCwdChange}
        onBackgroundTaskDone={handleBackgroundTaskDone}
        translatorPanel={(
          // 넓은 화면에서는 보기를 고르는 순간 가운데가 이미 통역 화면이다. 드로어에서만 드로어를
          // 닫고 뒤의 통역 화면을 보여 주는 버튼이 필요하다.
          <TranslatorPanel onOpen={isCompactWorkspace ? () => setCompactDrawerOpen(false) : undefined} />
        )}
        translatorActive={translatorOpen}
        navigatorMode={navigatorMode}
        onActivityChange={setSessionActivity}
      />
      </SessionBesideContext.Provider>
      {/* 공개 릴리스 알림은 정보만 보여 주며 적용·복구는 CUELO_Setup이 맡는다. 보수·설정은 레일에 있다. */}
      <div className="navigator-footer">
        <SidebarUsage
          usage={usage}
          onOpen={() => {
            setResourceTab("usage");
            selectWorkspaceView("resource", false);
          }}
          onRelogin={openRelogin}
        />
        <OmpUpdateIndicator />
        <RepoSyncIndicator />
      </div>
    </>
  );

  // The rail names places: the list column's 프로젝트 / 우선순위, the 통역 screen, and the 보수
  // and 설정 places at its foot. It stays on screen when Ctrl B hides the list and while 통역 or 보수
  // covers the region beside it; in the drawer it rides along with the list.
  const placeOpen = translatorOpen || upkeepOpen;
  const openListPlace = (mode: NavigatorMode) => {
    setNavigatorMode(mode);
    if (placeOpen) closePlaces();
    if (!isCompactWorkspace && !sidebarOpen) handleSidebarToggle();
  };
  const railContent = (
    <WorkspaceRail
      translate={translate}
      navigatorMode={navigatorMode}
      placeOpen={placeOpen}
      sessionActivity={sessionActivity}
      openListPlace={openListPlace}
      translatorTabLabel={translatorTabLabel}
      translatorOpen={translatorOpen}
      setTranslatorActive={setTranslatorActive}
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
      data-place={translatorOpen ? "translator" : upkeepOpen ? "upkeep" : undefined}
      data-active-view={workspaceLayout.activeView}
      data-deck-mode={pinDecision.deck}
      data-deck-visible={showAuxiliaryDeck}
      data-chat-wide={wideChat ? "true" : "false"}
      style={{ "--w-inspector": `${inspectorResizer.width}px` } as React.CSSProperties}
    >
      {!isCompactWorkspace && railContent}
      {/* 통역과 보수는 레일 오른쪽 자리를 덮는다(좁은 창에서는 화면 전체). 처음 열 때 마운트하고 계속
          두며, 뒤의 목록, 대화, 오른쪽 패널은 visibility로만 가려 ChatWindow, 초안, 스크롤, 실행 상태가
          그대로 남는다. 레일 바로 뒤에 둬 Tab이 레일에서 열린 자리로 이어진다. */}
      {translatorVisited ? (
        <TranslatorView visible={translatorOpen} onBack={() => setTranslatorActive(false)} />
      ) : null}
      {upkeepVisited ? (
        <UpkeepView open={upkeepOpen} modal={isCompactWorkspace} onClose={() => setUpkeepActive(false)} onStartSession={startUpkeepSession} />
      ) : null}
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
          {sessionTabs}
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
            geminiSelected={geminiSelected}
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
            {selectedSession && isAgyId(selectedSession.id) ? <AgyChat key={selectedSession.id} session={selectedSession} /> : (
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
              modelsRefreshKey={modelsRefreshKey}
              chatInputRef={chatInputRef}
              onBranchDataChange={handleBranchDataChange}
              onSystemPromptChange={handleSystemPromptChange}
              onSessionStatsChange={handleSessionStatsChange}
              onSessionStatsPanelOpen={openSessionStatsPanel}
              onContextUsageChange={handleContextUsageChange}
              onSubagentsChange={setSubagents}
              onSessionReadoutChange={setSessionReadout}
              onLabWidgetsChange={handleLabWidgetsChange}
              onOpenWorkspaceView={openWorkspaceView}
              onOpenSessionList={navigatorPresentation.presented ? undefined : handleSidebarToggle}
              onRevealToolCall={revealToolCallInLog}
              composerStartPlace={composerStartPlace}
              onOpenMaker={openMaker}
              selectedMaker={selectedMaker}
              onProcessLogChange={setProcessLog}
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
              playCueSound={playCueSound}
              preloadCueSound={preloadCueSound}
              unlockAudio={unlockAudio}
              jumpRequest={chatJump}
              onJumpHandled={handleChatJumpHandled}
              turnInspectorTarget={showAuxiliaryDeck && inspectorView === "turn" ? turnSlot : null}
              onShowTurnInspector={showTurnInspector}
              turnInspectorFolded={isMobile}
            />
            )}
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
          </div>
        </div>
      </div>
      {inspectorPinned && inspectorShown && (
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
    <UpkeepNotice message={upkeepNotice} onDismiss={dismissUpkeepNotice} />
    {settingsConfigOpen && (
      <SettingsConfig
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
