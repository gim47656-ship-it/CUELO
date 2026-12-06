"use client";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  AgentMessage,
  AssistantContentBlock,
  AssistantMessage,
  BlockingExtensionUiRequest,
  ExtensionWidgetItem,
  SessionInfo,
  SessionTreeNode,
  SubagentSnapshot,
  ToolResultMessage,
  UserMessage,
} from "@/lib/types";
import { latestOutputTokensPerSecond, splitAssistantBlockRuns, withAssistantBlocks, type DisplayOptions } from "@/lib/message-display";
import { attachReplyTranslations } from "@/lib/reply-translation";
import { buildTranscriptRenderPlan, partitionTranscriptPlan } from "@/lib/transcript-plan";
import { isRunInterrupted } from "@/lib/run-interruption";
import { selectCurrentTodo } from "@/lib/todo-state";
import { getFileName } from "@/lib/file-paths";
import { ToolCallRevealContext } from "./tool-call-reveal";
import { MessageView } from "./MessageView";
import { AnswerStatusContext, type AnswerStatusContextValue } from "./answer-status/AnswerStatusContext";
import "./answer-status/answer-status.css";
import { buildDispatchLedger, placeCompactedDispatch, withCompactedWork } from "@/lib/answer-status/dispatch";
import { TurnInspector, TurnPeek, TurnSelectionContext, TurnStreamRow, type TurnKey } from "./answer-status/TurnInspector";
import { collectJobNotices, collectPriorCiHeads, collectTurnBlocks, findRequestStart, readTurnSpan, summarizeFinishedTurns, summarizeTurn, type FinishedTurnSummary } from "@/lib/answer-status/turn-summary";
import { deriveWorkFlow } from "@/lib/answer-status/work-flow";
import { ChatSearchBar } from "./ChatSearchBar";
import { QuestionRail, type RailQuestion } from "./QuestionRail";
import { CompactionBanner, InterruptedRunNotice } from "./RunStatusBanners";
import { InlineUtterancesProvider } from "./workspace/InlineUtteranceThread";
import { useInlineUtterances } from "@/hooks/useInlineUtterances";
import { resolveAccountFace, useAccountFace } from "@/hooks/useAccountFaces";
import { useLiveOutputRate } from "@/hooks/useLiveOutputRate";
import { MAIN_PRESETS } from "@/lib/hanse-resource-client";
import {
  buildInlineTurns,
  collectCharacterSummons,
  collectPeerSends,
  collectTaskToolCallIds,
  type InlineUtteranceContext,
} from "@/lib/inline-utterance";
import type { ProcessLogData } from "./workspace/ProcessLogPanel";
import { splitLabWidgets } from "./workspace/plugin-lab-bridge";
import { A2uiSessionProvider } from "./a2ui/A2uiSession";
import type { A2uiSendOutcome } from "@/lib/a2ui/session-store";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { ExtensionStatusBar } from "./ExtensionStatusBar";
import { OmpWordmark } from "./OmpWordmark";
import { useI18n } from "@/hooks/useI18n";
import {
  useAgentSession,
  type AgentCompletionResult,
  type SessionData,
} from "@/hooks/useAgentSession";
import { useSyncedDisplaySettings } from "@/hooks/useDisplaySettings";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSoftKeyboardOpen } from "@/hooks/useViewportHeight";
import type { SessionStatsInfo } from "@/lib/omp-types";
import type { OpenFileHandler } from "@/lib/file-links";
import type { UsageSnapshotController } from "@/hooks/useUsageSnapshot";
import { latestAnswerCredential } from "@/lib/composer-usage";
import { parseDocumentPrompt } from "@/lib/document-attachments";
import {
  cueSpeaker,
  cueTagForDialog,
  type CuePresentation,
  type CueTag,
} from "@/lib/completion-audio";
import { agyAction } from "./AgyChat";
import { ExtensionCustomPanel, ExtensionDialog, InboxQuestion } from "./chat-window/ExtensionDialog";
import { ExtensionWidgets, GoalBar, NoticeShelf } from "./chat-window/DockBands";
import { HistoricalTranscript } from "./chat-window/HistoricalTranscript";
import { useCueAnchors, useCueTriggers } from "./chat-window/useCharacterCues";
import { useTranscriptWindow, type ChatJumpRequest } from "./chat-window/useTranscriptWindow";
import { useLiveProcessLog } from "./chat-window/useLiveProcessLog";
import { thinkingChoiceLabel } from "./chat-input/ComposerChips";
import type { ComposerUsageInput } from "./ComposerUsageBand";
import type { ChatSessionReadout } from "./workspace/SessionInfoPanel";

export { askSubmissionValue, canSubmitAskAnswers, chooseAskOption, initialAskAnswers, typeAskAnswer, type AskAnswers } from "./chat-window/ExtensionDialog";
export type { ChatJumpRequest } from "./chat-window/useTranscriptWindow";

interface Props {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  newSessionAutoWorktree?: boolean;
  initialSessionData?: SessionData | null;
  transitioning?: boolean;
  onAgentEnd?: (completion: AgentCompletionResult) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  onSessionStatsPanelOpen?: () => void;
  onContextUsageChange?: (usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => void;
  onOpenFile?: OpenFileHandler;
  onSubagentsChange?: (subagents: SubagentSnapshot[]) => void;
  /** Model, reasoning, preset, Fast and usage numbers for the inspector's 정보 view; null when the chat unmounts. */
  onSessionReadoutChange?: (readout: ChatSessionReadout | null) => void;
  /** `lab:<id>` widgets of this session. They belong to the plugin panels, not to the text cards here. */
  onLabWidgetsChange?: (sessionId: string | null, widgets: ExtensionWidgetItem[]) => void;
  /** Opens an existing detail panel (subagents, work log) from an in-answer status card. */
  onOpenWorkspaceView?: (view: "subagents" | "process") => void;
  /** Opens the existing session navigator; passed only while it is hidden, so the empty screen can offer it. */
  onOpenSessionList?: () => void;
  /** Shows a bash run of the transcript in the work log; bash cards offer it only while this is set. */
  onRevealToolCall?: (toolCallId: string) => void;
  /** The composer's "start in" project control on the empty new-session screen; it replaces the centre project block. */
  composerStartPlace?: ReactNode;
  /** Opens one Maker's detail in the deck from an in-answer dispatch card; passed through to the cards unchanged. */
  onOpenMaker?: AnswerStatusContextValue["onOpenMaker"];
  /** The Maker the deck shows now; the matching card row is marked. */
  selectedMaker?: AnswerStatusContextValue["selectedMaker"];
  /** Publishes the work log behind the transcript, including the run in flight. */
  onProcessLogChange?: (data: ProcessLogData | null) => void;
  /** Replaces only the scrollable transcript; the composer remains mounted and visible. */
  transcriptReplacement?: ReactNode;
  /** Registers a stable focus action without exposing ChatInput internals. */
  onComposerFocusChange?: (focus: (() => void) | null) => void;
  onSessionBusyChange?: (busy: boolean) => void;
  /** True only while every active tool call is the blocking top-level `wait`. */
  onWaitingChange?: (waiting: boolean) => void;
  /** True while a blocking extension dialog is waiting on the user. Mirrors `onSessionBusyChange`. */
  onAttentionChange?: (needed: boolean) => void;
  /** Completion sound state + controls, owned by AppShell so tasks finishing in
   *  a non-active workspace can still ring. */
  soundEnabled?: boolean;
  onSoundToggle?: () => void;
  /** 캐릭터 큐를 재생하고 화면에 띄울 스티커·대사를 돌려준다. 음소거여도 대사는 온다.
   *  `isCurrent`가 false를 돌려주면 그 사이 트리거가 낡은 것이라 소리를 내지 않는다. */
  playCueSound?: (alias?: string | null, tag?: CueTag | null, isCurrent?: () => boolean) => Promise<CuePresentation>;
  /** 이 캐릭터의 스티커·음성을 미리 받는다. 턴이 끝난 뒤 받으면 폰에서 늦게 뜬다. */
  preloadCueSound?: (alias: string | null | undefined) => Promise<void>;
  unlockAudio?: () => void;
  /** Open this session at a message found by the palette's transcript search. */
  jumpRequest?: ChatJumpRequest | null;
  onJumpHandled?: (id: number) => void;
  /** The inspector's 이번 턴 node while it is on screen; the selected turn is portalled into it. */
  turnInspectorTarget?: HTMLElement | null;
  /** A turn row (or the phone's peek strip) asks the shell to bring 이번 턴 on screen. */
  onShowTurnInspector?: () => void;
  /** Phone: 이번 턴 folds its blocks, and a peek strip above the composer opens the sheet. */
  turnInspectorFolded?: boolean;
  /**
   * Whether this chat drives the shell: the global Esc abort, Ctrl+F and the shell's composer height.
   * The second pane of the split view passes false so the two chats never fight over them.
   */
  shellConnected?: boolean;
  /** The app's single usage poller; the composer band reads this session's account limits from it. */
  usageSnapshot?: UsageSnapshotController;
}

// Flip to true to show the agy preset in the Main picker again (discarded-hidden 2026-12-01).
const AGY_PRESET_VISIBLE = false;
const CHAT_COLUMN_PADDING = 16;

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  const rawText = typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
  const text = (parseDocumentPrompt(rawText)?.message ?? rawText).trim();
  return text.length > 0 ? text : null;
}


// The interrupted-run notice, once dismissed, stays away for that stopping point.
function interruptionDismissKey(sessionId: string): string {
  return `omp-web:interrupted-dismissed:${sessionId}`;
}
function readDismissedInterruption(sessionId: string): string | null {
  try {
    return window.localStorage.getItem(interruptionDismissKey(sessionId));
  } catch {
    return null;
  }
}
function writeDismissedInterruption(sessionId: string, entryId: string): void {
  try {
    window.localStorage.setItem(interruptionDismissKey(sessionId), entryId);
  } catch {
    // Without storage the notice returns on the next visit.
  }
}


export function ChatWindow({ session, newSessionCwd, newSessionAutoWorktree, initialSessionData, transitioning = false, onAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked, modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSessionStatsChange, onSessionStatsPanelOpen, onContextUsageChange, onSubagentsChange, onSessionReadoutChange, onLabWidgetsChange, onOpenWorkspaceView, onOpenSessionList, onRevealToolCall, composerStartPlace, onOpenMaker, selectedMaker, onProcessLogChange, onOpenFile, transcriptReplacement, onComposerFocusChange, onSessionBusyChange, onWaitingChange, onAttentionChange, soundEnabled = true, onSoundToggle, playCueSound = async () => ({ sticker: null, text: null }), preloadCueSound, unlockAudio, jumpRequest = null, onJumpHandled, turnInspectorTarget = null, onShowTurnInspector, turnInspectorFolded = false, shellConnected = true, usageSnapshot }: Props) {
  const { t } = useI18n();
  // 휴대폰 키보드가 올라와 있으면 dock의 할 일 줄을 잠시 접어 대화가 보이게 한다.
  const softKeyboardOpen = useSoftKeyboardOpen();
  const isMobile = useIsMobile();
  const keyboardCompact = softKeyboardOpen && isMobile;

  const characterCues = useCueTriggers({ playCueSound, preloadCueSound, onAgentEnd });
  const { cues, cueMessagesRef, workingCueTurnRef, priorityCueTurnRef, preloadCueSoundRef, currentCueTrigger, requestCue, wrappedOnAgentEnd } = characterCues;
  const soundedExtensionDialogIdRef = useRef<string | null>(null);

  // 稳定化 onEditContent 引用，配合 React.memo 防止历史消息重渲染
  const handleEditContent = useCallback((message: UserMessage) => {
    chatInputRef?.current?.replaceMessage(message);
  }, [chatInputRef]);

  const {
    loading, error, messages: sessionMessages, entryIds, streamState,
    agentRunning, bashRunning, pendingBash, modelNames, modelList, modelError, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, modelRoles, toolPreset, thinkingLevel,
    effectiveThinkingLevel, thinkingCeiling, fastMode, fastModeBusy, handleFastModeToggle,
    retryInfo, contextUsage, forkingEntryId,
    isCompacting, compaction, compactError, compactResult, displayModel: displayModelValue, modelSwitching, sessionStats,
    runStateKnown, compactedWork,
    slashCommands, slashCommandsLoading, deliveryRows, subagents, todoPhases: reportedTodoPhases,
    notices, extensionDialog, extensionResponse, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    inboxQuestions, respondToInbox,
    isAutoModelSelection,
    agentPhase,
    isNew,
    autoFollowPaused, resumeAutoFollow, pauseAutoFollow,
    goalStatus,
    sessionIdRef, messagesEndRef, scrollContainerRef,
    handleSend, handleAbort, handleFork, handleNavigate, handleModelChange, handleRoleModelChange,
    handleMainPresetChange,
    newSessionAccount,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleRecallQueue, handleRemoveQueuedMessage,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, loadSlashCommands, ensureNewSession, refreshLiveTranscript,
  } = useAgentSession({
    session, newSessionCwd, initialData: initialSessionData, transitioning, onAgentEnd: wrappedOnAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked,
    newSessionAutoWorktree,
    modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
  });
  // 영어로 나간 답에 연결된 한국어 번역은 그 말풍선 본문이 된다. 라이브와 기록 로드가 같은 목록을 거친다.
  const messages = useMemo(() => attachReplyTranslations(sessionMessages), [sessionMessages]);
  // 지금 대화가 어느 Main 프리셋 자리인지. provider와 계정 자리가 프리셋과 같으면 그 자리다 —
  // 모델 칩으로 같은 provider의 다른 모델을 고르거나 추론 강도를 바꿔도 프리셋은 그대로 보인다.
  // 세션에서는 런타임이 답한 실제 계정 자리를, 새 대화에서는 이 대화에 대기 중인 선택만 본다 —
  // 브라우저 전역 기억이나 「유일한 활성 계정」 추측으로 계정 자리를 메우지 않는다.
  const sessionAccountFace = useAccountFace(session?.id, displayModelValue?.provider, undefined, displayModelValue?.modelId);
  // 세션 캐릭터가 정해지면 그 캐릭터의 스티커·음성을 미리 받아 둔다. 턴이 끝난 뒤 받으면 늦다.
  const sessionCueAlias = sessionAccountFace?.alias;
  useEffect(() => {
    if (sessionCueAlias) void preloadCueSoundRef.current?.(sessionCueAlias);
  }, [sessionCueAlias, preloadCueSoundRef]);
  const mainPresetActiveAlias = useMemo(() => {
    if (!displayModelValue) return null;
    const accountPosition = isNew
      ? newSessionAccount
      : MAIN_PRESETS.find((entry) => entry.alias === sessionAccountFace?.alias)?.oauthPosition;
    // provider 하나가 모델마다 다른 캐릭터를 가질 때(hive: ISANA·MITSU)는 세션 얼굴(모델로 정한다)의 자리와 같은 항목만 고른다.
    return MAIN_PRESETS.find(
      (entry) =>
        entry.provider === displayModelValue.provider
        && (entry.oauthPosition === undefined
          ? sessionAccountFace === null || sessionAccountFace.seed === entry.seed
          : entry.oauthPosition === accountPosition),
    )?.alias ?? null;
  }, [displayModelValue, isNew, newSessionAccount, sessionAccountFace]);

  const sessionBusy = agentRunning || bashRunning;
  const cueFollowRef = useCueAnchors(characterCues, { sessionId: session?.id, messages, entryIds, sessionIdRef, autoFollowPaused, agentRunning });
  const dependencyWaiting = agentRunning
    && agentPhase?.kind === "running_tools"
    && agentPhase.tools.length > 0
    && agentPhase.tools.every((tool) => tool.name === "wait");
  const transitionBusy = loading || transitioning;
  // omp's render-affecting settings (hideThinkingBlock). Synced here once for
  // the whole transcript; MessageView reads the shared store directly.
  const { hideThinkingBlock } = useSyncedDisplaySettings(newSessionCwd ?? session?.cwd ?? null);
  const displayOptions = useMemo<DisplayOptions>(() => ({ hideThinking: hideThinkingBlock }), [hideThinkingBlock]);

  useEffect(() => {
    if (!extensionDialog || soundedExtensionDialogIdRef.current === extensionDialog.id) return;
    soundedExtensionDialogIdRef.current = extensionDialog.id;
    const trigger = currentCueTrigger();
    if (!trigger) return;
    // 사용자가 지금 할 행동으로 나눈다 — 선택지를 내밀면 고르는 일, 그 밖의 확인·입력은 답하는 일.
    // 얼굴은 이 대화상자를 낸 이번 턴의 답이 기록한 계정으로 고른다. 세션 모델은 낡을 수 있다.
    priorityCueTurnRef.current = trigger.turn;
    const streaming = streamState.streamingMessage?.role === "assistant" ? streamState.streamingMessage as AssistantMessage : null;
    const speaker = cueSpeaker(cueMessagesRef.current, streaming, displayModelValue?.provider, displayModelValue?.modelId);
    requestCue(cueTagForDialog(extensionDialog.method), trigger, speaker.provider, speaker.credentialId, speaker.model);
  }, [extensionDialog, streamState.streamingMessage, displayModelValue?.provider, displayModelValue?.modelId, currentCueTrigger, requestCue, priorityCueTurnRef, cueMessagesRef]);

  // Register the abort handler for the global Esc shortcut. Only the shell-connected chat owns the
  // one global slot; the other pane's cleanup must not clear it.
  useEffect(() => {
    if (!shellConnected) return;
    registerAbortHandler(sessionBusy ? handleAbort : null);
    return () => registerAbortHandler(null);
  }, [shellConnected, sessionBusy, handleAbort]);
  useEffect(() => {
    onSessionBusyChange?.(sessionBusy);
  }, [onSessionBusyChange, sessionBusy]);
  useEffect(() => () => onSessionBusyChange?.(false), [onSessionBusyChange]);
  useEffect(() => {
    onWaitingChange?.(dependencyWaiting);
  }, [dependencyWaiting, onWaitingChange]);
  useEffect(() => () => onWaitingChange?.(false), [onWaitingChange]);
  useEffect(() => {
    onAttentionChange?.(extensionDialog !== null);
  }, [onAttentionChange, extensionDialog]);
  useEffect(() => () => onAttentionChange?.(false), [onAttentionChange]);

  // --- The conversation and its render window ---
  // The transcript carries the conversation; thinking, tool calls and process
  // notices are handed to the process view instead of folding inline.
  const { main, process: processGroups } = useMemo(
    () => partitionTranscriptPlan(
      messages,
      buildTranscriptRenderPlan(messages, { sessionBusy, isStreaming: streamState.isStreaming, hideThinking: displayOptions.hideThinking }),
      displayOptions,
    ),
    [messages, sessionBusy, streamState.isStreaming, displayOptions],
  );
  // Dispatches the latest compaction hid that no shown turn carries; 이번 턴 of the latest turn lists them.
  const compactedDispatch = useMemo(
    () => placeCompactedDispatch(main, messages, compactedWork?.messages),
    [main, messages, compactedWork],
  );
  const {
    renderWindow, startIndex, endIndex, detached, sentinelRef, laterSentinelRef, flashItem, jumpToItem, snapToTail, returnToLatest,
    jumpMissing, searchOpen, searchFocusRequest, searchIndex, revealSearchItem, closeSearch,
  } = useTranscriptWindow({
    main, messages, entryIds, loading, sessionId: session?.id, scrollContainerRef, pauseAutoFollow, resumeAutoFollow, jumpRequest, onJumpHandled, shellConnected,
  });

  // --- Question rail ---
  const railQuestions = useMemo<RailQuestion[]>(() => {
    const questions: RailQuestion[] = [];
    main.forEach((item, position) => {
      if (item.kind !== "message") return;
      const text = getUserInputText(messages[item.idx]);
      if (text !== null) questions.push({ item: position, text });
    });
    return questions;
  }, [main, messages]);
  const railLayoutKey = `${startIndex}:${endIndex}`;

  // --- A transcript that stops mid-run (server or PC went down) ---
  // Judged once, on the transcript the session opened with and only once the
  // server said it is not running; the notice leaves as soon as anything new
  // arrives. It re-sends nothing.
  const lastEntryId = entryIds.length > 0 ? entryIds[entryIds.length - 1] : null;
  const [interruptedAt, setInterruptedAt] = useState<string | null>(null);
  const interruptionCheckedRef = useRef(false);
  useEffect(() => {
    if (interruptionCheckedRef.current || !runStateKnown || loading || !session?.id) return;
    interruptionCheckedRef.current = true;
    if (sessionBusy || !lastEntryId || !isRunInterrupted(messages)) return;
    if (readDismissedInterruption(session.id) === lastEntryId) return;
    setInterruptedAt(lastEntryId);
  }, [runStateKnown, loading, session?.id, sessionBusy, lastEntryId, messages]);
  const dismissInterrupted = useCallback(() => {
    if (session?.id && interruptedAt) writeDismissedInterruption(session.id, interruptedAt);
    setInterruptedAt(null);
  }, [session?.id, interruptedAt]);
  const showInterrupted = interruptedAt !== null && interruptedAt === lastEntryId && !sessionBusy && !detached;
  // Push session stats up to AppShell for the top bar.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
      sessionStats.totalActiveMs ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Push context usage up to AppShell as well.
  const ctxKey = contextUsage
    ? `${contextUsage.percent ?? "null"}|${contextUsage.contextWindow}|${contextUsage.tokens ?? "null"}`
    : null;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;
  useEffect(() => {
    onContextUsageChange?.(contextUsageRef.current);
  }, [ctxKey, onContextUsageChange]);
  useEffect(() => () => { onContextUsageChange?.(null); }, [onContextUsageChange]);
  useEffect(() => {
    onSubagentsChange?.(subagents);
  }, [onSubagentsChange, subagents]);
  useEffect(() => () => { onSubagentsChange?.([]); }, [onSubagentsChange]);
  const { regular: textWidgets, lab: labWidgets } = useMemo(() => splitLabWidgets(extensionWidgets), [extensionWidgets]);
  const labSessionId = session?.id ?? null;
  useEffect(() => {
    onLabWidgetsChange?.(labSessionId, labWidgets);
  }, [onLabWidgetsChange, labSessionId, labWidgets]);
  useEffect(() => () => { onLabWidgetsChange?.(null, []); }, [onLabWidgetsChange]);


  const onDrop = useCallback((files: File[]) => {
    if (sessionBusy) return;
    chatInputRef?.current?.addAttachments(files);
  }, [sessionBusy, chatInputRef]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  // Stable Map identity: `messages` doesn't change during streaming updates
  // (the streaming message lives in streamState), so memoized MessageViews
  // skip re-rendering on every message_update event. An inline `new Map()`
  // here used to defeat MessageView's memo() on each streamed chunk.
  // Dispatch, verdict and wait records the latest compaction hid come first; only the ledger and
  // tool results read them. The transcript, input history and search keep `messages`.
  const workMessages = useMemo(() => withCompactedWork(compactedWork?.messages, messages), [compactedWork, messages]);
  const toolResultsMap = useMemo(() => {
    const map = new Map<string, ToolResultMessage>();
    for (const msg of workMessages) {
      if (msg.role === "toolResult") {
        map.set((msg as ToolResultMessage).toolCallId, msg as ToolResultMessage);
      }
    }
    return map;
  }, [workMessages]);
  // 답변 안 발주 카드·턴 요약이 읽는 세션 단위 관측(판정·완료 기록). 실시간 스냅샷과 함께 context로 흘린다.
  const dispatchLedger = useMemo(() => buildDispatchLedger(workMessages, toolResultsMap), [workMessages, toolResultsMap]);
  const answerStatus = useMemo<AnswerStatusContextValue>(() => ({
    ledger: dispatchLedger,
    subagents,
    toolResults: toolResultsMap,
    onOpenPanel: onOpenWorkspaceView,
    sessionId: session?.id ?? null,
    cwd: session?.cwd ?? newSessionCwd ?? undefined,
    onOpenMaker,
    selectedMaker,
  }), [dispatchLedger, subagents, toolResultsMap, onOpenWorkspaceView, session?.id, session?.cwd, newSessionCwd, onOpenMaker, selectedMaker]);
  const inputHistory = useMemo(() => {
    const seen = new Set<string>();
    const history: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const text = getUserInputText(messages[i]);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      history.push(text);
      if (history.length >= 50) break;
    }
    return history.reverse();
  }, [messages]);
  // The composer's goal line reads this session's own todo, so a switched-to session shows its
  // own list and a session without one shows nothing. The tracker's list, when a state refresh has
  // reported one, covers the changes no tool record carries - see selectCurrentTodo.
  const todoPhases = useMemo(
    () => selectCurrentTodo(messages, toolResultsMap, reportedTodoPhases, compactedWork?.todoPhases ?? null),
    [messages, toolResultsMap, reportedTodoPhases, compactedWork],
  );

  // --- 대화창에 끼어드는 다른 화자 ---
  // 턴과 자식을 잇는 열쇠는 `task` 도구 호출 id 다. 일반 child와 캐릭터 호출은 command guard가
  // task brief 맨 앞에 넣은 마커로만 가른다. 스트리밍 메시지는 토큰마다 새 객체라 id 집합과
  // 마커 집합이 그대로면 턴 목록도 그대로 두어 발화 스레드의 불필요한 재렌더를 막는다.
  const streamingTaskKey = useMemo(
    () => collectTaskToolCallIds(streamState.streamingMessage).join("|"),
    [streamState.streamingMessage],
  );
  // 요청 전체를 직렬화한 키다 — id만으로는 같은 호출의 배치 항목이 갈리는지 알 수 없다.
  const streamingCharacterSummonKey = useMemo(
    () => JSON.stringify(collectCharacterSummons(streamState.streamingMessage)),
    [streamState.streamingMessage],
  );
  // 스트리밍 중인 send는 아직 toolResult가 없어 발신자를 모른다 — 수신 경계와 잇는 것은
  // 결과가 도착해 from이 확정된 뒤다. 여기서는 자리만 마련해 둔다.
  const streamingPeerSendKey = useMemo(
    () => JSON.stringify(collectPeerSends(streamState.streamingMessage)),
    [streamState.streamingMessage],
  );
  const inlineTurns = useMemo(
    () => buildInlineTurns(
      messages,
      entryIds,
      streamingTaskKey.length > 0 ? streamingTaskKey.split("|") : [],
      JSON.parse(streamingCharacterSummonKey),
      JSON.parse(streamingPeerSendKey),
    ),
    [messages, entryIds, streamingTaskKey, streamingCharacterSummonKey, streamingPeerSendKey],
  );
  const inlineSessionId = session?.id ?? sessionIdRef.current ?? undefined;
  const inlineContext = useMemo<InlineUtteranceContext>(() => ({
    sessionId: inlineSessionId,
    sessionProvider: displayModelValue?.provider,
    turns: inlineTurns,
    messages,
    subagents,
  }), [inlineSessionId, displayModelValue?.provider, inlineTurns, messages, subagents]);
  const inlineUtterances = useInlineUtterances(inlineContext);

  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy;
  // 입력창 위 사용량 줄의 tok/s: 답이 흐르는 동안은 받은 글로 어림한 실시간 값, 아니면 마지막으로 끝난 답의 실제 값.
  // 실시간 값의 답 구분 키는 끝난 assistant 답의 수다 — 답이 끝날 때만 늘고, 생성 중 끼어든 사용자 메시지로는 바뀌지 않는다.
  const finishedAnswers = useMemo(() => messages.filter((message) => message.role === "assistant").length, [messages]);
  const liveOutputRate = useLiveOutputRate(
    streamState.streamingMessage?.role === "assistant" ? streamState.streamingMessage as AssistantMessage : null,
    finishedAnswers,
  );
  const finishedOutputRate = useMemo(() => latestOutputTokensPerSecond(messages), [messages]);
  const answerCredential = useMemo(() => latestAnswerCredential(messages, displayModelValue?.provider), [messages, displayModelValue?.provider]);
  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;

  const availableThinkingLevels = displayModelValue
    ? (modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;
  // The composer's usage numbers, shared with the 정보 view. That view takes the last finished answer's
  // rate, not the live one, so a streaming answer does not re-render the shell on every tick.
  const composerUsage = useMemo<ComposerUsageInput | null>(() => (session ? {
    contextUsage: contextUsage ?? sessionStats?.contextUsage,
    sessionTokens: sessionStats?.tokens,
    outputTokensPerSecond: liveOutputRate ?? finishedOutputRate,
    outputSpeedLive: liveOutputRate !== null,
    usageReports: usageSnapshot?.state.data?.reports,
    provider: displayModelValue?.provider,
    credentialId: answerCredential,
  } : null), [answerCredential, contextUsage, displayModelValue?.provider, finishedOutputRate, liveOutputRate, session, sessionStats, usageSnapshot?.state.data?.reports]);
  const sessionReadout = useMemo<ChatSessionReadout>(() => {
    const model = displayModelValue
      ? {
        provider: displayModelValue.provider,
        modelId: displayModelValue.modelId,
        name: modelList?.find((entry) => entry.provider === displayModelValue.provider && entry.id === displayModelValue.modelId)?.name
          ?? modelNames?.[displayModelValue.modelId]
          ?? displayModelValue.modelId,
      }
      : null;
    const auto = (thinkingLevel ?? "auto") === "auto";
    return {
      model,
      account: sessionAccountFace?.alias ?? null,
      thinking: model ? thinkingChoiceLabel(thinkingLevel, thinkingCeiling, currentThinkingLevelMap) : null,
      effectiveThinking: auto && effectiveThinkingLevel && effectiveThinkingLevel !== "auto"
        ? (currentThinkingLevelMap?.[effectiveThinkingLevel] ?? effectiveThinkingLevel)
        : null,
      mainPreset: mainPresetActiveAlias,
      fast: fastMode ? { enabled: fastMode.enabled, active: fastMode.active } : null,
      usage: session ? {
        contextUsage: contextUsage ?? sessionStats?.contextUsage,
        sessionTokens: sessionStats?.tokens,
        outputTokensPerSecond: finishedOutputRate,
        outputSpeedLive: false,
        usageReports: usageSnapshot?.state.data?.reports,
        provider: displayModelValue?.provider,
        credentialId: answerCredential,
      } : null,
    };
  }, [answerCredential, contextUsage, currentThinkingLevelMap, displayModelValue, effectiveThinkingLevel, fastMode, finishedOutputRate, mainPresetActiveAlias, modelList, modelNames, session, sessionAccountFace?.alias, sessionStats, thinkingCeiling, thinkingLevel, usageSnapshot?.state.data?.reports]);
  useEffect(() => {
    onSessionReadoutChange?.(sessionReadout);
  }, [onSessionReadoutChange, sessionReadout]);
  useEffect(() => () => { onSessionReadoutChange?.(null); }, [onSessionReadoutChange]);
  const composerRootRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const focusComposer = useCallback(() => {
    const textarea = composerRootRef.current?.querySelector<HTMLTextAreaElement>("textarea");
    if (!textarea) return;
    textarea.focus({ preventScroll: true });
    // 채워 둔 초안(보수 점검 프롬프트 등) 뒤에 이어 쓰도록 커서를 글 끝에 둔다.
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, []);
  useEffect(() => {
    onComposerFocusChange?.(focusComposer);
    return () => onComposerFocusChange?.(null);
  }, [focusComposer, onComposerFocusChange]);
  useLayoutEffect(() => {
    const dock = composerDockRef.current;
    const shell = dock?.closest<HTMLElement>(".workspace-shell");
    if (!dock || !shell) return;
    // The pane's own value keeps its transcript padding right when two panes have different
    // composer heights; the shell value (read by layers outside the panes) follows the connected chat.
    const pane = dock.closest<HTMLElement>(".chat-pane");
    let transcriptHeight = scrollContainerRef.current?.clientHeight ?? 0;
    const syncDockHeight = () => {
      const height = Math.ceil(dock.getBoundingClientRect().height);
      if (height > 0) {
        pane?.style.setProperty("--omp-dock-h", `${height}px`);
        if (shellConnected) shell.style.setProperty("--omp-dock-h", `${height}px`);
      }
      // 입력창이 커지면 대화 영역이 아래에서 줄어든다. 바닥에 붙어 있던 대화는
      // 다음 스크롤까지 마지막 줄을 가리지 않도록 그대로 바닥에 두고, 위로
      // 스크롤한 대화는 건드리지 않는다.
      const container = scrollContainerRef.current;
      if (!container) return;
      const shrink = transcriptHeight - container.clientHeight;
      transcriptHeight = container.clientHeight;
      if (shrink <= 0) return;
      const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
      if (distanceFromBottom - shrink <= 1) container.scrollTop += shrink;
    };
    syncDockHeight();
    const observer = new ResizeObserver(syncDockHeight);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [loading, scrollContainerRef, shellConnected]);

  // Sending from a detached window brings the reader back to the latest, where the new turn appears.
  const sendFromComposer = useCallback((...args: Parameters<typeof handleSend>) => {
    if (renderWindow.end !== null) snapToTail();
    return handleSend(...args);
  }, [handleSend, renderWindow.end, snapToTail]);

  // A card action is a user message: a new prompt when idle, a queued follow-up while the agent runs.
  const sendA2uiAction = useCallback(async (text: string): Promise<A2uiSendOutcome> => {
    if (agentRunning) return (await handleFollowUp(text)) === "accepted" ? "followUp" : "failed";
    return (await sendFromComposer(text)) === "accepted" ? "prompt" : "failed";
  }, [agentRunning, handleFollowUp, sendFromComposer]);

  // The live tail is one flat message: only its answer runs belong in the
  // conversation. Its thinking and tool calls belong to the process view, and
  // they are published there while the run streams - not only once it settles.
  const streamingMessage = streamState.streamingMessage;
  const liveRuns = useMemo(
    () => (streamingMessage
      ? splitAssistantBlockRuns(streamingMessage as AssistantMessage, { isStreaming: true })
      : []),
    [streamingMessage],
  );
  const liveAnswerBlocks = useMemo<AssistantContentBlock[]>(
    () => liveRuns.filter((run) => run.kind === "answer").flatMap((run) => run.blocks),
    [liveRuns],
  );
  const liveProcessRuns = useMemo<AssistantContentBlock[][]>(
    () => liveRuns.filter((run) => run.kind !== "answer").map((run) => run.blocks),
    [liveRuns],
  );
  // 실행이 실제로 무언가 하기 시작한 순간 — 답의 글이 흐르거나 도구 호출이 뜬 때 — 한 번만
  // 착수를 알린다. 재렌더·도구마다 다시 부르지 않고, 새 활동 없이 타이머로 반복하지도 않는다.
  const streamingAssistant = streamingMessage?.role === "assistant" ? streamingMessage as AssistantMessage : null;
  // 입력창 위 줄의 작업 단계: 마지막 요청(스티어링으로 끼어든 입력은 앞 요청을 잇는다) 뒤 도구 호출에, 아직 흐르는 답의 도구 호출을 더한다.
  // 진행 중이면 결과가 오지 않은 호출을 진행 중으로 보고, 멈췄으면 끝난 턴처럼 들어가지 않은 단계를 닫는다. 끝난 요청 카드와 같은 범위다.
  const stripRequest = useMemo(() => {
    let lastUser = -1;
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      if (messages[idx].role === "user") {
        lastUser = idx;
        break;
      }
    }
    const start = lastUser < 0 ? -1 : findRequestStart(messages, lastUser);
    // 앞선 기록의 공개 CI 성공은 기록이 바뀔 때만 다시 훑는다. 흐르는 답마다 세션 전체를 읽지 않는다. 백그라운드 job의 완료
    // 통지는 assistant 블록 밖에 기록되므로 그 요청 범위에서 따로 모은다.
    return {
      start,
      blocks: collectTurnBlocks(messages, start + 1, messages.length),
      priorCiHeads: collectPriorCiHeads(messages, toolResultsMap, start + 1),
      jobNotices: collectJobNotices(messages, start + 1, messages.length),
    };
  }, [messages, toolResultsMap]);
  const stripFlow = useMemo(() => {
    const blocks = streamingAssistant ? [...stripRequest.blocks, ...(streamingAssistant.content ?? [])] : stripRequest.blocks;
    return deriveWorkFlow(blocks, toolResultsMap, sessionBusy, stripRequest.priorCiHeads, messageCwd, stripRequest.jobNotices);
  }, [stripRequest, streamingAssistant, toolResultsMap, sessionBusy, messageCwd]);
  const chatInputElement = (
    <div ref={composerRootRef} data-chat-composer="" style={{ display: "contents" }}>
      <ChatInput
        ref={chatInputRef}
        sessionId={session?.id ?? sessionIdRef.current ?? undefined}
        onEnsureSession={isNew && newSessionCwd ? ensureNewSession : undefined}
        onLiveTranscriptPersisted={refreshLiveTranscript}
        onSend={sendFromComposer}
        onAbort={handleAbort}
        onSteer={agentRunning ? handleSteer : undefined}
        onFollowUp={agentRunning ? handleFollowUp : undefined}
        onPromptWithStreamingBehavior={agentRunning ? handlePromptWithStreamingBehavior : undefined}
        isStreaming={sessionBusy}
        model={displayModelValue}
        isAutoModelSelection={isAutoModelSelection}
        modelNames={modelNames}
        modelList={modelList}
        modelError={modelError}
        modelScopeWarnings={modelScopeWarnings}
        onModelChange={handleModelChange}
        onMainPresetChange={session || isNew ? handleMainPresetChange : undefined}
        onOpenGemini={AGY_PRESET_VISIBLE && onSessionCreated && (newSessionCwd || session?.cwd) ? async () => {
          onSessionCreated(await agyAction({ action: "create", cwd: newSessionCwd || session?.cwd }));
        } : undefined}
        mainPresetActiveAlias={mainPresetActiveAlias}
        modelRoles={modelRoles}
        onRoleModelChange={handleRoleModelChange}
        modelSwitching={modelSwitching}
        onCompact={session || isNew ? handleCompact : undefined}
        onAbortCompaction={handleAbortCompaction}
        isCompacting={isCompacting}
        compactError={compactError}
        compactResult={compactResult}
        toolPreset={toolPreset}
        onToolPresetChange={session || isNew ? handleToolPresetChange : undefined}
        thinkingLevel={thinkingLevel}
        effectiveThinkingLevel={effectiveThinkingLevel}
        thinkingCeiling={thinkingCeiling}
        onThinkingLevelChange={session || isNew ? handleThinkingLevelChange : undefined}
        fastMode={fastMode}
        fastModeBusy={fastModeBusy}
        onFastModeToggle={session || isNew ? handleFastModeToggle : undefined}
        availableThinkingLevels={availableThinkingLevels}
        thinkingLevelMap={currentThinkingLevelMap}
        retryInfo={retryInfo}
        deliveryRows={deliveryRows}
        inputHistory={inputHistory}
        onRecallQueue={handleRecallQueue}
        onRemoveQueuedMessage={handleRemoveQueuedMessage}
        slashCommands={slashCommands}
        slashCommandsLoading={slashCommandsLoading}
        onLoadSlashCommands={loadSlashCommands}
        onBuiltinCommand={handleBuiltinSlashCommand}
        soundEnabled={soundEnabled}
        onSoundToggle={onSoundToggle}
        onAudioUnlock={unlockAudio}
        draftKey={session?.id ?? (newSessionCwd ? `new:${newSessionCwd}` : undefined)}
        cwd={session?.cwd ?? newSessionCwd}
        sessionTitle={session?.name}
        startPlace={isEmptyNew && !transcriptReplacement ? composerStartPlace : undefined}
        usage={composerUsage}
        todo={(todoPhases || stripFlow.steps.length > 0) && !keyboardCompact
          ? { phases: todoPhases, flow: stripFlow, busy: sessionBusy }
          : null}
      />
    </div>
  );

  // 실행 중인 요청의 카드. 끝난 요청 카드처럼 답 아래(흐르는 답까지 지난 기록 끝)에 두고, 단계는 입력창 위 줄과 같은 흐름이다.
  // 흐르는 글이 기록으로 넘어가도 카드 위에 있던 자리 그대로라 글이 카드 아래에서 위로 건너뛰지 않는다.
  // 파일·검사·발주는 기록된 호출에서만 센다. 끝나면 사라지고 그 요청의 마지막 답 아래 끝난 카드가 이어받는다.
  const liveTurn = useMemo(() => (sessionBusy ? {
    ...summarizeTurn(stripRequest.blocks, toolResultsMap, messageCwd),
    span: readTurnSpan(messages, stripRequest.start + 1, messages.length),
  } : null), [sessionBusy, stripRequest, toolResultsMap, messageCwd, messages]);
  const liveSummary = useMemo<FinishedTurnSummary | null>(
    () => (liveTurn ? { ...liveTurn, flow: stripFlow, latest: true } : null),
    [liveTurn, stripFlow],
  );
  // One summary per finished turn, by the position of its last answer. The running turn is not finished yet,
  // so it is left to `liveSummary`.
  const turnSummaries = useMemo(() => {
    let liveTurnAnchor: number | null = null;
    if (sessionBusy) {
      for (const item of main) if (item.kind === "message" && messages[item.idx]?.role === "user") liveTurnAnchor = item.idx;
    }
    return summarizeFinishedTurns(main, messages, liveTurnAnchor, toolResultsMap, messageCwd, compactedWork?.openRequest ?? null, entryIds);
  }, [main, messages, toolResultsMap, messageCwd, sessionBusy, compactedWork, entryIds]);
  // 이번 턴 follows the running turn, else the latest finished one, until a turn row picks another turn.
  // A pick that no longer exists (other session, edited history) falls back the same way.
  const [pickedTurn, setPickedTurn] = useState<TurnKey | null>(null);
  const currentSessionId = session?.id ?? null;
  useEffect(() => {
    setPickedTurn(null);
  }, [currentSessionId]);
  let latestTurn: number | null = null;
  for (const position of turnSummaries.keys()) if (latestTurn === null || position > latestTurn) latestTurn = position;
  const pickedValid = pickedTurn === "live" ? liveSummary !== null : pickedTurn !== null && turnSummaries.has(pickedTurn);
  const shownTurn: TurnKey | null = pickedValid ? pickedTurn : liveSummary ? "live" : latestTurn;
  const shownSummary = shownTurn === "live" ? liveSummary : shownTurn === null ? null : turnSummaries.get(shownTurn) ?? null;
  const hasLiveTurn = liveSummary !== null;
  const turnSelection = useMemo(() => ({
    selected: shownTurn,
    shown: turnInspectorTarget !== null,
    select: (key: TurnKey) => {
      setPickedTurn(key);
      onShowTurnInspector?.();
    },
    // The hidden dispatches belong to one turn: the running one, else the newest finished one.
    latestTurn: hasLiveTurn ? null : latestTurn,
    compactedCalls: compactedDispatch?.calls,
    onOpenFile,
  }), [onShowTurnInspector, shownTurn, turnInspectorTarget, hasLiveTurn, latestTurn, compactedDispatch, onOpenFile]);
  // The compacted dispatches belong to the request the compaction cut into, which is the latest turn.
  const latestShown = shownTurn === null || shownTurn === "live" || shownTurn === latestTurn;
  const turnInspectorPortal = turnInspectorTarget && createPortal(
    <ToolCallRevealContext.Provider value={onRevealToolCall ?? null}>
      <AnswerStatusContext.Provider value={answerStatus}>
        <TurnInspector
          summary={shownSummary}
          live={shownTurn === "live"}
          folded={turnInspectorFolded}
          compactedCalls={latestShown ? compactedDispatch?.calls : undefined}
          onOpenFile={onOpenFile}
        />
      </AnswerStatusContext.Provider>
    </ToolCallRevealContext.Provider>,
    turnInspectorTarget,
  );
  const progressStarted = agentRunning && (
    agentPhase?.kind === "running_tools"
    || (streamingAssistant?.content ?? []).some((block) => (block.type === "text" && /\S/.test(block.text)) || block.type === "toolCall")
  );
  const progressSpeaker = cueSpeaker(messages, streamingAssistant, displayModelValue?.provider, displayModelValue?.modelId);
  const progressProvider = progressSpeaker.provider;
  const progressModel = progressSpeaker.model;
  const progressCredentialId = progressSpeaker.credentialId;
  useEffect(() => {
    if (!progressStarted) return;
    const trigger = currentCueTrigger();
    if (!trigger || workingCueTurnRef.current === trigger.turn || priorityCueTurnRef.current === trigger.turn) return;
    workingCueTurnRef.current = trigger.turn;
    requestCue("working", trigger, progressProvider, progressCredentialId, progressModel);
  }, [progressStarted, progressProvider, progressModel, progressCredentialId, currentCueTrigger, requestCue, workingCueTurnRef, priorityCueTurnRef]);
  const publishProcessLog = useLiveProcessLog({ streamingMessage, liveProcessRuns, pendingBash, agentRunning, agentPhase, bashRunning, t, onProcessLogChange });

  const aboveEditorWidgets = textWidgets.filter((widget) => widget.placement !== "belowEditor");
  const belowEditorWidgets = textWidgets.filter((widget) => widget.placement === "belowEditor");


  if (error) {
    return (
      <div className="flex h-full items-center justify-center text-red-400">
        {error}
      </div>
    );
  }

  return (
    <div
      className="chat-window relative flex h-full min-w-0 flex-col overflow-hidden"
      aria-busy={transitionBusy}
      data-empty-start={isEmptyNew && !transcriptReplacement ? "true" : undefined}
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {transitionBusy ? (
        <div className="absolute inset-0 z-40 cursor-wait">
          <div className="absolute right-3 top-3 bg-bg-raised px-3 py-2 text-sm text-text-muted shadow-sm" role="status">
            {t("chat.loadingSession")}
          </div>
        </div>
      ) : null}
      {isDragOver && !sessionBusy && (
        <div
          className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center"
          style={{ background: "var(--accent-soft)" }}
        >
          <span
            className="px-3 py-1 text-sm font-medium"
            style={{
              background: "var(--bg-raised)",
              boxShadow: "var(--shadow-float)",
              borderRadius: "var(--radius-surface)",
              color: "var(--text)",
            }}
          >
            {t("chat.attachFile")}
          </span>
        </div>
      )}

      {extensionCustomUi && (
        <ExtensionCustomPanel
          request={extensionCustomUi}
          onInput={sendExtensionCustomInput}
        />
      )}

      {isEmptyNew && !transcriptReplacement ? (
        // 바깥 칸은 0까지 줄 수 있어야 한다: 세로 여백을 여기 두면 그만큼은 줄지 않아, 높이가 낮은 가로 폰에서
        // 입력란과 도구 줄을 밀어냈다. 여백은 안쪽에 두고 my-auto로 가운데 맞춘다(넘치면 이 칸 안에서 스크롤된다).
        <div className="flex flex-1 flex-col items-center overflow-y-auto px-4">
          <div className="chat-empty-start my-auto w-full max-w-[var(--reading-measure)] py-8">
            <div
              className="mb-3"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginLeft: 16,
                marginRight: 52,
                fontFamily: "var(--font-mono)",
              }}
            >
              <div style={{ minWidth: 0, flex: 1, overflow: "hidden" }}>
                <OmpWordmark />
              </div>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2, flexShrink: 0 }}>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  web <span style={{ color: "var(--text)" }}>v{process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0"}</span>
                </span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  omp <span style={{ color: "var(--text)" }}>v{process.env.NEXT_PUBLIC_OMP_VERSION ?? "0.0.0"}</span>
                </span>
              </div>
            </div>
            {messageCwd && !composerStartPlace && (
              <section className="empty-workspace-context" aria-label={t("chat.emptyProjectLabel")}>
                <div className="empty-workspace-context-text">
                  <span className="empty-workspace-context-kicker">{t("chat.emptyProjectLabel")}</span>
                  <strong>{getFileName(messageCwd) || messageCwd}</strong>
                  <code title={messageCwd}>{messageCwd}</code>
                  <p>{t("chat.emptyProjectHint")}</p>
                </div>
                {onOpenSessionList && (
                  <button type="button" className="empty-workspace-context-action" onClick={onOpenSessionList}>
                    {t("chat.openSessionList")}
                  </button>
                )}
              </section>
            )}
            <NoticeShelf notices={notices} align="right" />
          </div>
        </div>
      ) : (
      <>
      {transcriptReplacement && (
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
          {transcriptReplacement}
        </div>
      )}
      <div
        className="relative min-w-0 flex-1 overflow-hidden"
        aria-hidden={Boolean(transcriptReplacement)}
        style={{ display: transcriptReplacement ? "none" : "flex" }}
      >
        <div
          style={{
            position: "absolute",
            top: 12,
            left: 0,
            right: 0,
            zIndex: 40,
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
            pointerEvents: "none",
          }}
        >
          <div className="chat-column-cap" style={{ maxWidth: "var(--reading-measure)", margin: "0 auto", display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8 }}>
            <ChatSearchBar
              open={searchOpen}
              onClose={closeSearch}
              containerRef={scrollContainerRef}
              index={searchIndex}
              renderedStart={startIndex}
              renderedEnd={endIndex}
              contentKey={messages}
              onReveal={revealSearchItem}
              onProgrammaticScroll={pauseAutoFollow}
              focusRequest={searchFocusRequest}
              t={t}
            />
            {jumpMissing && (
              <div className="chat-jump-missing" role="status">{t("chat.jumpMissing")}</div>
            )}
            <NoticeShelf notices={notices} floating align="right" />
          </div>
        </div>
        {/* relative: 메시지 안의 absolute 요소(sr-only 등)가 이 스크롤 상자를 기준으로 잘리게 한다. 아니면 바깥 overflow-hidden 상자가 늘어나고 scrollIntoView가 그 상자를 밀어 대화가 화면 밖으로 사라진다. */}
        <div ref={scrollContainerRef} className="chat-session-scroll relative min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-4 [scrollbar-width:none]">
          <div style={{ minWidth: 0, padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div className="chat-column-cap" style={{ width: "100%", minWidth: 0, maxWidth: "var(--reading-measure)", margin: "0 auto" }}>
              <ExtensionWidgets widgets={aboveEditorWidgets} />

            <A2uiSessionProvider sessionKey={session?.id ?? "new"} messages={messages} onSend={sendA2uiAction}>
            <ToolCallRevealContext.Provider value={onRevealToolCall ?? null}>
            <AnswerStatusContext.Provider value={answerStatus}>
            <TurnSelectionContext.Provider value={turnSelection}>
            <InlineUtterancesProvider utterances={inlineUtterances}>
              <HistoricalTranscript
                messages={messages}
                entryIds={entryIds}
                toolResultsMap={toolResultsMap}
                modelNames={modelNames}
                messageCwd={messageCwd}
                onOpenFile={onOpenFile}
                sessionBusy={sessionBusy}
                isNew={isNew}
                isStreaming={streamState.isStreaming}
                handleFork={handleFork}
                forkingEntryId={forkingEntryId}
                handleNavigate={handleNavigate}
                handleEditContent={handleEditContent}
                sessionId={session?.id ?? sessionIdRef.current ?? undefined}
                main={main}
                turnSummaries={turnSummaries}
                process={processGroups}
                startIndex={startIndex}
                endIndex={endIndex}
                sentinelRef={sentinelRef}
                laterSentinelRef={laterSentinelRef}
                flashItem={flashItem}
                t={t}
                cues={cues}
                cueFollowRef={cueFollowRef}
                onProcessLogChange={publishProcessLog}
              />
            </InlineUtterancesProvider>
            {/* A detached window ends above the live tail; the run keeps streaming and shows on return. */}
            {!detached && streamState.isStreaming && streamState.streamingMessage && liveAnswerBlocks.length > 0 && (
              <MessageView
                message={withAssistantBlocks(streamState.streamingMessage as AssistantMessage, liveAnswerBlocks)}
                sessionId={session?.id ?? sessionIdRef.current ?? undefined}
                isStreaming
                turnHeader={messages.length === 0 || messages[messages.length - 1]?.role === "user"}
                modelNames={modelNames}
                cwd={messageCwd}
                onOpenFile={onOpenFile}
              />
            )}
            {!detached && liveSummary && <TurnStreamRow summary={liveSummary} turnKey="live" live />}
            </TurnSelectionContext.Provider>
            </AnswerStatusContext.Provider>
            </ToolCallRevealContext.Provider>
            </A2uiSessionProvider>
            {showInterrupted && <InterruptedRunNotice onDismiss={dismissInterrupted} t={t} />}

            <div ref={messagesEndRef} />
            </div>
          </div>
        </div>
        <QuestionRail questions={railQuestions} containerRef={scrollContainerRef} layoutKey={railLayoutKey} onJump={jumpToItem} label={t("chat.questionRail")} />
        {((sessionBusy && autoFollowPaused) || detached) && (
          <button
            type="button"
            onClick={returnToLatest}
            aria-label={t("chat.jumpToBottom")}
            title={t("chat.jumpToBottom")}
            style={{
              position: "absolute",
              bottom: 16,
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 40,
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "6px 12px",
              // 휴대폰에서는 손가락 표적 44px(데스크톱은 그대로).
              minHeight: isMobile ? 44 : undefined,
              borderRadius: "var(--radius-control)",
              border: 0,
              background: "var(--bg-raised)",
              boxShadow: "var(--shadow-float)",
              color: "var(--text-muted)",
              fontSize: 12,
              cursor: "pointer",
            }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 5v14" />
              <path d="m19 12-7 7-7-7" />
            </svg>
            {t("chat.jumpToBottom")}
          </button>
        )}
      </div>

      </>
      )}
      {/* 높이가 모자라면 배너·할 일 칸이 먼저 줄고 그 안에서 스크롤된다. 입력란과 도구 줄(통화 종료 포함)은 줄지 않는다. */}
      <div ref={composerDockRef} className="relative chat-composer-dock flex min-h-0 flex-col">
        {extensionDialog && (
          <div style={{ padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div className="chat-column-cap" style={{ maxWidth: "var(--reading-measure)", margin: "0 auto" }}>
              <ExtensionDialog
                request={extensionDialog}
                onRespond={respondToExtensionUi}
                onActivity={(request, data) => void sendExtensionCustomInput(request, data ?? "activity")}
                delivery={extensionResponse}
              />
            </div>
          </div>
        )}
        <div
          className="min-h-0 overflow-y-auto"
          style={{
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
          }}
        >
          <div className="chat-column-cap" style={{ maxWidth: "var(--reading-measure)", margin: "0 auto" }}>
            {inboxQuestions.length > 0 && (
              <details style={{ maxHeight: "35dvh", overflowY: "auto", background: "var(--bg-panel)", borderRadius: "var(--radius-control)" }}>
                <summary style={{ cursor: "pointer", minHeight: 44, padding: "10px 16px", fontWeight: 600 }}>
                  {t("chat.inboxQuestions", { count: inboxQuestions.length })}
                </summary>
                <p style={{ margin: "0 16px 8px", color: "var(--text-muted)", wordBreak: "keep-all", overflowWrap: "break-word" }}>{t("chat.inboxLifetime")}</p>
                {inboxQuestions.map(request => <InboxQuestion key={request.id} request={request} onRespond={respondToInbox} />)}
              </details>
            )}
            <CompactionBanner compaction={compaction} t={t} />
            <GoalBar goal={goalStatus} t={t} />
            <ExtensionWidgets widgets={belowEditorWidgets} />
          </div>
        </div>
        {/* 휴대폰 키보드가 열린 동안은 할 일 줄처럼 접어 입력 중인 대화 칸을 넓힌다. */}
        {turnInspectorFolded && !turnInspectorTarget && shownSummary && shownTurn !== null && !keyboardCompact && (
          <div className="turn-peek-dock" style={{ padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div className="chat-column-cap">
              <AnswerStatusContext.Provider value={answerStatus}>
                <TurnPeek summary={shownSummary} live={shownTurn === "live"} onOpen={() => turnSelection.select(shownTurn)} />
              </AnswerStatusContext.Provider>
            </div>
          </div>
        )}
        {chatInputElement}
        <ExtensionStatusBar statuses={extensionStatuses} />
      </div>
      {turnInspectorPortal}
    </div>
  );
}
