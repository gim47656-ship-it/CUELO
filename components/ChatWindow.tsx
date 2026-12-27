"use client";
import { useChannel, useConversation, type Agent, type SessionChannel } from "./studio/session";
import { ModelPickerRequest } from "./chat-input/ModelPicker";
import { required, surface, Surface, dom, widget } from "@/components/workbench";
import { useNewSessionQuotaGuard } from "./chat-input/NewSessionQuotaGuard";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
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
import { countToolCallBlocks, latestOutputTokensPerSecond, splitAssistantBlockRuns, withAssistantBlocks, type DisplayOptions } from "@/lib/message-display";
import { attachReplyTranslations } from "@/lib/reply-translation";
import { renderTranscript } from "@/lib/transcript-plan";
import { isRunInterrupted } from "@/lib/run-interruption";
import { isTurnRunning, latestToolCallId, readRunActivity, readTurnProgress } from "@/lib/run-status";
import { selectCurrentTodo } from "@/lib/todo-state";
import { getFileName } from "@/lib/file-paths";
import { ToolCallRevealContext } from "./tool-call-reveal";
import { MessageView } from "./MessageView";
import { AnswerStatusContext, type AnswerStatusContextValue } from "./answer-status/AnswerStatusContext";
import "./answer-status/answer-status.css";
import { buildDispatchLedger, placeCompactedDispatch, withCompactedWork } from "@/lib/answer-status/dispatch";
import { TurnInspector, TurnPeek, TurnSelectionContext, TurnStreamRow, type TurnKey } from "./answer-status/TurnInspector";
import { useAnswerStatusText } from "./answer-status/i18n";
import { stripLead } from "./answer-status/WorkFlow";
import { collectJobNotices, collectPriorCiHeads, collectTurnBlocks, findRequestStart, readTurnSpan, summarizeFinishedTurns, summarizeTurn, type FinishedTurnSummary } from "@/lib/answer-status/turn-summary";
import { deriveWorkFlow } from "@/lib/answer-status/work-flow";
import { ChatSearchBar } from "./ChatSearchBar";
import { QuestionRail, type RailQuestion } from "./QuestionRail";
import { InterruptedRunNotice } from "./RunStatusBanners";
import { InlineUtterancesProvider } from "./workspace/InlineUtteranceThread";
import { useInlineUtterances } from "@/hooks/useInlineUtterances";
import { useActivePreset } from "./chat-input/session-options";
import { useLiveOutputRate } from "@/hooks/useLiveOutputRate";
import {
  buildInlineTurns,
  collectCharacterSummons,
  collectPeerSends,
  collectTaskToolCallIds,
  type InlineUtteranceContext,
} from "@/lib/inline-utterance";
import type { ProcessLogData } from "./workspace/ProcessLogPanel";
import { splitLabWidgets } from "./workspace/plugin-lab-bridge";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { ExtensionStatusBar } from "./ExtensionStatusBar";
import { TodoStrip } from "./TodoStrip";
import { OmpWordmark } from "./OmpWordmark";
import { useI18n } from "@/hooks/useI18n";
import {
  type AgentCompletionResult,
  type SessionData,
} from "@/hooks/useAgentSession";
import { useSyncedDisplaySettings } from "@/hooks/useDisplaySettings";
import { useDragDrop } from "@/hooks/useDragDrop";
import { usePhoneComposer } from "@/hooks/useIsMobile";
import { useSoftKeyboardOpen } from "@/hooks/useViewportHeight";
import type { SessionStatsInfo } from "@/lib/omp-types";
import type { OpenFileHandler } from "@/lib/file-links";
import type { UsageSnapshotController } from "@/hooks/useUsageSnapshot";
import { latestAnswerCredential } from "@/lib/composer-usage";
import { ComposerUsageBand } from "./ComposerUsageBand";
import { getUserInputText, recentUserInputs } from "./chat-input/completion-data";
import { ExtensionCustomPanel, ExtensionDialog } from "./chat-window/ExtensionDialog";
import { QuestionInbox } from "./chat-window/QuestionInbox";
import { WorkHandoff } from "./chat-window/WorkHandoff";
import { ExtensionWidgets, GoalBar, NoticeShelf } from "./chat-window/DockBands";
import { HistoricalTranscript } from "./chat-window/HistoricalTranscript";
import { RunStatusBar } from "./chat-window/RunStatusBar";
import { useTranscriptWindow, type ChatJumpRequest } from "./chat-window/useTranscriptWindow";
import { trackTranscriptBottom } from "./chat-window/transcriptResize";
import { useLiveProcessLog } from "./chat-window/useLiveProcessLog";

export { askSubmissionValue, canSubmitAskAnswers, chooseAskOption, initialAskAnswers, typeAskAnswer, type AskAnswers } from "./chat-window/ExtensionDialog";
export type { ChatJumpRequest } from "./chat-window/useTranscriptWindow";

interface Props {
  source?: SessionChannel;
  session: SessionInfo | null;
  newSessionCwd: string | null;
  newSessionAutoWorktree?: boolean;
  initialSessionData?: SessionData | null;
  transitioning?: boolean;
  onAgentEnd?: (completion: AgentCompletionResult) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  onNewTask?: (cwd: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  onSessionStatsPanelOpen?: () => void;
  onContextUsageChange?: (usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => void;
  onOpenFile?: OpenFileHandler;
  onSubagentsChange?: (subagents: SubagentSnapshot[]) => void;
  /** `lab:<id>` widgets of this session. They belong to the plugin panels, not to the text cards here. */
  onLabWidgetsChange?: (sessionId: string | null, widgets: ExtensionWidgetItem[]) => void;
  /** Opens an existing detail panel (subagents, work log) from an in-answer status card. */
  onOpenWorkspaceView?: (view: "subagents" | "process") => void;
  /** Opens the existing session navigator; passed only while it is hidden, so the empty screen can offer it. */
  onOpenSessionList?: () => void;
  /** Opens the work log at one tool call, or as it was left for `null`; bash cards and the running status bar offer it only while this is set. */
  onRevealToolCall?: (toolCallId: string | null) => void;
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
  /** Sounds when a turn ends (except one the user stopped) and when a dialog waits for the user. */
  playAttention?: () => (() => void) | undefined;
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

const CHAT_COLUMN_PADDING = 16;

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


export function ChatWindow(props: Props) {
  return props.source ? <AttachedChat {...props} source={props.source} /> : <StandaloneChat {...props} />;
}

function StandaloneChat(props: Props) {
  const state = useConversation({ ...props, initialData: props.initialSessionData });
  return <ChatBody {...props} state={state} />;
}

function AttachedChat(props: Props & { source: SessionChannel }) {
  const state = useChannel(props.source);
  const { transcript } = props.source;
  const attached = state !== null;
  useLayoutEffect(() => {
    if (!attached) return;
    transcript.publish(true);
    return () => transcript.publish(false);
  }, [transcript, attached]);
  return state ? <ModelPickerRequest.Provider value={props.source.takeModelRequest}>
    <ChatBody {...props} state={state} />
  </ModelPickerRequest.Provider> : null;
}

function ChatBody({
  state, session, newSessionCwd, transitioning = false, onSessionForked, onNewTask, chatInputRef, onSessionStatsChange,
  onContextUsageChange, onSubagentsChange, onLabWidgetsChange, onOpenWorkspaceView, onOpenSessionList,
  onRevealToolCall, composerStartPlace, onOpenMaker, selectedMaker, onProcessLogChange, onOpenFile,
  transcriptReplacement, onComposerFocusChange, onSessionBusyChange, onWaitingChange, onAttentionChange,
  soundEnabled = true, onSoundToggle, unlockAudio, jumpRequest = null, onJumpHandled, turnInspectorTarget = null,
  onShowTurnInspector, turnInspectorFolded = false, shellConnected = true, usageSnapshot,
}: Props & { state: Agent }) {
  const { t } = useI18n();
  const { st } = useAnswerStatusText();
  // 휴대폰 키보드가 올라와 있으면 dock의 할 일 줄을 잠시 접어 대화가 보이게 한다.
  const softKeyboardOpen = useSoftKeyboardOpen();
  const isMobile = usePhoneComposer();
  const keyboardCompact = softKeyboardOpen && isMobile;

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
    activeSessionId, messagesEndRef, scrollContainerRef,
    handleSend, handleAbort, handleFork, handleNavigate, handleModelChange, handleRoleModelChange,
    handleMainPresetChange,
    newSessionAccount,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleRecallQueue, handleRemoveQueuedMessage,
    handleBuiltinSlashCommand,
    handleToolPresetChange, loadTools, handleThinkingLevelChange, loadSlashCommands, ensureNewSession, refreshLiveTranscript,
  } = state;
  // 영어로 나간 답에 연결된 한국어 번역은 그 말풍선 본문이 된다. 라이브와 기록 로드가 같은 목록을 거친다.
  const messages = useMemo(() => attachReplyTranslations(sessionMessages), [sessionMessages]);
  // 지금 대화가 어느 Main 프리셋 자리인지. provider와 계정 자리가 프리셋과 같으면 그 자리다 —
  // 모델 칩으로 같은 provider의 다른 모델을 고르거나 추론 강도를 바꿔도 프리셋은 그대로 보인다.
  // 세션에서는 런타임이 답한 실제 계정 자리를, 새 대화에서는 이 대화에 대기 중인 선택만 본다 —
  // 브라우저 전역 기억이나 「유일한 활성 계정」 추측으로 계정 자리를 메우지 않는다.
  const mainPresetActiveAlias = useActivePreset(session?.id, displayModelValue?.provider, isNew, newSessionAccount)?.alias ?? null;

  const sessionBusy = agentRunning || bashRunning;
  const dependencyWaiting = agentRunning
    && agentPhase?.kind === "running_tools"
    && agentPhase.tools.length > 0
    && agentPhase.tools.every((tool) => tool.name === "wait");
  const transitionBusy = loading || transitioning;
  // omp's render-affecting settings (hideThinkingBlock). Synced here once for
  // the whole transcript; MessageView reads the shared store directly.
  const { hideThinkingBlock } = useSyncedDisplaySettings(newSessionCwd ?? session?.cwd ?? null);
  const displayOptions = useMemo<DisplayOptions>(() => ({ hideThinking: hideThinkingBlock }), [hideThinkingBlock]);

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
    () => renderTranscript(messages, { sessionBusy, isStreaming: streamState.isStreaming, hideThinking: displayOptions.hideThinking }),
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
  const [interruptionChecked, setInterruptionChecked] = useState(false);
  if (!interruptionChecked && runStateKnown && !loading && session?.id) {
    setInterruptionChecked(true);
    if (!sessionBusy && lastEntryId && isRunInterrupted(messages) && readDismissedInterruption(session.id) !== lastEntryId) {
      setInterruptedAt(lastEntryId);
    }
  }
  const dismissInterrupted = useCallback(() => {
    if (session?.id && interruptedAt) writeDismissedInterruption(session.id, interruptedAt);
    setInterruptedAt(null);
  }, [session, interruptedAt]);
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
  useLayoutEffect(() => { sessionStatsRef.current = sessionStats; });
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Push context usage up to AppShell as well.
  const ctxKey = contextUsage
    ? `${contextUsage.percent ?? "null"}|${contextUsage.contextWindow}|${contextUsage.tokens ?? "null"}`
    : null;
  const contextUsageRef = useRef(contextUsage);
  useLayoutEffect(() => { contextUsageRef.current = contextUsage; });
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
  const inputHistory = useMemo(() => recentUserInputs(messages), [messages]);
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
  const inlineSessionId = activeSessionId ?? undefined;
  const inlineContext = useMemo<InlineUtteranceContext>(() => ({
    sessionId: inlineSessionId,
    sessionProvider: displayModelValue?.provider,
    turns: inlineTurns,
    messages,
    subagents,
  }), [inlineSessionId, displayModelValue?.provider, inlineTurns, messages, subagents]);
  const inlineUtterances = useInlineUtterances(inlineContext);

  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy;
  const quota = useNewSessionQuotaGuard({
    eligible: isEmptyNew && !transcriptReplacement && !transitioning && session === null && !activeSessionId,
    provider: displayModelValue?.provider,
    modelId: displayModelValue?.modelId,
    reports: usageSnapshot?.state.data?.reports,
    receivedAt: usageSnapshot?.receivedAt,
    automaticModel: isAutoModelSelection,
    select: handleMainPresetChange,
  });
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
    const syncDockHeight = () => {
      const height = Math.ceil(dock.getBoundingClientRect().height);
      if (height > 0) {
        pane?.style.setProperty("--omp-dock-h", `${height}px`);
        if (shellConnected) shell.style.setProperty("--omp-dock-h", `${height}px`);
      }
    };
    syncDockHeight();
    const observer = new ResizeObserver(syncDockHeight);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [loading, shellConnected]);

  const trackBottom = !loading && !isEmptyNew && !transcriptReplacement && !detached && !(sessionBusy && autoFollowPaused);
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const content = messagesEndRef.current?.parentElement;
    if (!trackBottom || !container || !content) return;
    // The transcript can grow after the initial scroll without a new message
    // (e.g. the interrupted-run notice), independently of the composer.
    const { scroll, resize } = trackTranscriptBottom(container);
    container.addEventListener("scroll", scroll, { passive: true });
    const observer = new ResizeObserver(resize);
    observer.observe(content);
    observer.observe(container);
    return () => {
      observer.disconnect();
      container.removeEventListener("scroll", scroll);
    };
  }, [trackBottom, messagesEndRef, scrollContainerRef]);

  // Sending from a detached window brings the reader back to the latest, where the new turn appears.
  const sendFromComposer = useCallback((...args: Parameters<typeof handleSend>) => {
    if (renderWindow.end !== null) snapToTail();
    return handleSend(...args);
  }, [handleSend, renderWindow.end, snapToTail]);

  const chatInputElement = (
    <Surface name="chat_input" bindings={{
      composerRootRef: () => dom<"div">({ ref: composerRootRef, style: { display: "contents" } }),
      chatInput: () => widget(ChatInput, {
        ref: chatInputRef,
        sessionId: activeSessionId ?? undefined,
        onEnsureSession: isNew && newSessionCwd ? ensureNewSession : undefined,
        onLiveTranscriptPersisted: refreshLiveTranscript,
        onSend: sendFromComposer,
        onAbort: handleAbort,
        onSteer: agentRunning ? handleSteer : undefined,
        onFollowUp: agentRunning ? handleFollowUp : undefined,
        onPromptWithStreamingBehavior: agentRunning ? handlePromptWithStreamingBehavior : undefined,
        isStreaming: sessionBusy,
        model: displayModelValue,
        isAutoModelSelection,
        modelNames,
        modelList,
        modelError,
        modelScopeWarnings,
        onModelChange: (provider, model) => {
          quota.manual();
          return handleModelChange(provider, model);
        },
        onMainPresetChange: session || isNew ? (preset) => {
          quota.manual();
          return handleMainPresetChange(preset);
        } : undefined,
        mainPresetActiveAlias,
        modelRoles,
        onRoleModelChange: handleRoleModelChange,
        modelSwitching,
        onCompact: session || isNew ? handleCompact : undefined,
        onAbortCompaction: handleAbortCompaction,
        isCompacting,
        compactError,
        compactResult,
        toolPreset,
        onLoadTools: loadTools,
        onToolPresetChange: session || isNew ? handleToolPresetChange : undefined,
        thinkingLevel,
        effectiveThinkingLevel,
        thinkingCeiling,
        onThinkingLevelChange: session || isNew ? handleThinkingLevelChange : undefined,
        fastMode,
        fastModeBusy,
        onFastModeToggle: session || isNew ? handleFastModeToggle : undefined,
        availableThinkingLevels,
        thinkingLevelMap: currentThinkingLevelMap,
        retryInfo,
        deliveryRows,
        inputHistory,
        onRecallQueue: handleRecallQueue,
        onRemoveQueuedMessage: handleRemoveQueuedMessage,
        slashCommands,
        slashCommandsLoading,
        onLoadSlashCommands: loadSlashCommands,
        onBuiltinCommand: handleBuiltinSlashCommand,
        soundEnabled,
        onSoundToggle,
        onAudioUnlock: unlockAudio,
        draftKey: session?.id ?? (newSessionCwd ? `new:${newSessionCwd}` : undefined),
        cwd: session?.cwd ?? newSessionCwd,
        sessionTitle: session?.name,
        startPlace: isEmptyNew && !transcriptReplacement ? <>{quota.banner}{composerStartPlace}</> : undefined,
        usageBand: session ? (
          <>
          {onNewTask && onSessionForked && !transitioning && !sessionBusy && !isCompacting && (
            <WorkHandoff key={session.id} sessionId={session.id} usage={contextUsage ?? sessionStats?.contextUsage}
              onContinue={onSessionForked} onNewTask={() => onNewTask(session.projectRoot ?? session.cwd)} />
          )}
          <ComposerUsageBand
            contextUsage={contextUsage ?? sessionStats?.contextUsage}
            sessionTokens={sessionStats?.tokens}
            outputTokensPerSecond={liveOutputRate ?? finishedOutputRate}
            outputSpeedLive={liveOutputRate !== null}
            usageReports={usageSnapshot?.state.data?.reports}
            provider={displayModelValue?.provider}
            credentialId={answerCredential}
          />
          </>
        ) : null,
      }),
    }} />
  );

  // The live tail is one flat message: only its answer runs belong in the
  // conversation. Its thinking and tool calls belong to the process view, and
  // they are published there while the run streams - not only once it settles.
  const streamingMessage = streamState.streamingMessage;
  const liveRuns = useMemo(
    () => (streamingMessage?.role === "assistant"
      ? splitAssistantBlockRuns(streamingMessage, { isStreaming: true, hideThinking: hideThinkingBlock })
      : []),
    [streamingMessage, hideThinkingBlock],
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
  // Text and thinking deltas cannot change the workflow. Keep its memo stable until a tool appears.
  const streamingTools = streamingAssistant?.content?.some((block) => block.type === "toolCall")
    ? streamingAssistant : null;
  const stripFlow = useMemo(() => {
    const blocks = streamingTools ? [...stripRequest.blocks, ...streamingTools.content] : stripRequest.blocks;
    return deriveWorkFlow(blocks, toolResultsMap, sessionBusy, stripRequest.priorCiHeads, messageCwd, stripRequest.jobNotices);
  }, [stripRequest, streamingTools, toolResultsMap, sessionBusy, messageCwd]);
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
  const currentSessionId = session?.id ?? null;
  const [pickedTurn, setPickedTurn] = useState<TurnKey | null>(null);
  const [pickScope, setPickScope] = useState(currentSessionId);
  if (pickScope !== currentSessionId) {
    setPickScope(currentSessionId);
    setPickedTurn(null);
  }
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
    surface("turn_inspector", [], {
      toolCallRevealContextProvider: () => widget(ToolCallRevealContext.Provider, { value: onRevealToolCall ?? null }),
      answerStatusContextProvider: () => widget(AnswerStatusContext.Provider, { value: answerStatus }),
      turnInspector: () => widget(TurnInspector, {
        summary: shownSummary,
        live: shownTurn === "live",
        folded: turnInspectorFolded,
        compactedCalls: latestShown ? compactedDispatch?.calls : undefined,
        onOpenFile,
      }),
    }),
    turnInspectorTarget,
  );
  const publishProcessLog = useLiveProcessLog({ streamingMessage, liveProcessRuns, pendingBash, agentRunning, agentPhase, bashRunning, t, onProcessLogChange });

  // 입력창 바로 위 실행 상태바. 요청 하나의 시간과 수를 센다: 직접 실행한 셸 명령이나 손으로 시작한 압축에는 앞 요청의 수를 붙이지 않는다.
  const activeSubagents = subagents.filter((subagent) => subagent.status === "pending" || subagent.status === "running").length;
  const turnRunning = isTurnRunning({ agentRunning, bashRunning, isCompacting, activeSubagents });
  const runActivity = readRunActivity({
    agentRunning, bashRunning, isCompacting, compactionReason: compaction?.reason ?? null,
    questionOpen: extensionDialog !== null, retrying: retryInfo !== null, activeSubagents,
    phase: agentPhase, streaming: streamingAssistant?.content ?? null, messages, toolResults: toolResultsMap,
  });
  const requestFiles = liveTurn?.files ?? (latestTurn === null ? undefined : turnSummaries.get(latestTurn)?.files);
  const turnProgress = useMemo(
    () => readTurnProgress(messages, stripRequest.start, stripRequest.blocks, requestFiles ?? [], compactedWork?.openRequest ?? null),
    [messages, stripRequest, requestFiles, compactedWork],
  );

  const aboveEditorWidgets = textWidgets.filter((widget) => widget.placement !== "belowEditor");
  const belowEditorWidgets = textWidgets.filter((widget) => widget.placement === "belowEditor");


  if (error) {
    return (
      surface("chat_error", [], {
        error: () => error,
      })
    );
  }

  return (
    <Surface name="chat" facts={[
        transitionBusy,
        isDragOver,
        sessionBusy,
        extensionCustomUi,
        isEmptyNew,
        transcriptReplacement,
        messageCwd,
        composerStartPlace,
        onOpenSessionList,
        jumpMissing,
        detached,
        streamState.isStreaming,
        streamState.streamingMessage,
        liveAnswerBlocks.length > 0,
        liveSummary,
        showInterrupted,
        autoFollowPaused,
        extensionDialog,
        inboxQuestions.length > 0,
        todoPhases,
        keyboardCompact,
        turnInspectorFolded,
        turnInspectorTarget,
        shownSummary,
        shownTurn !== null,
        shownTurn !== "live",
        runActivity
    ]} bindings={{
      chatWindow: () => dom<"div">({
        "aria-busy": transitionBusy,
        "data-empty-start": isEmptyNew && !transcriptReplacement ? "true" : undefined,
        style: { paddingBottom: "env(safe-area-inset-bottom)" },
        onDragEnter: handleDragEnter,
        onDragOver: handleDragOver,
        onDragLeave: handleDragLeave,
        onDrop: handleDrop,
      }),
      dragTarget: () => dom<"div">({ style: { background: "var(--accent-soft)" } }),
      dragLabel: () => dom<"span">({
        style: {
          background: "var(--bg-raised)",
          boxShadow: "var(--shadow-float)",
          borderRadius: "var(--radius-surface)",
          color: "var(--text)",
        },
      }),
      extensionCustomPanel: () => widget(ExtensionCustomPanel, { request: required(extensionCustomUi), onInput: sendExtensionCustomInput }),
      ompWordmark: () => widget(OmpWordmark, { markSize: 30, gap: 7, labelStyle: { fontSize: 21 } }),
      webVersion: () => dom<"span">({ style: { fontSize: 11, color: "var(--text-muted)" } }),
      webVersionNumber: () => dom<"span">({ style: { color: "var(--text)" } }),
      webVersionText: () => process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0",
      ompVersionText: () => process.env.NEXT_PUBLIC_OMP_VERSION ?? "0.0.0",
      emptyWorkspaceContext: () => dom<"section">({ "aria-label": t("chat.emptyProjectLabel") }),
      getFileName: () => getFileName(required(messageCwd)) || messageCwd,
      code: () => dom<"code">({ title: messageCwd }),
      messageCwd: () => messageCwd,
      emptyWorkspaceContextAction: () => dom<"button">({ onClick: onOpenSessionList }),
      noticeShelf: () => widget(NoticeShelf, { notices, align: "right" }),
      transcriptReplacement: () => transcriptReplacement,
      historyRegion: () => dom<"div">({
        "aria-hidden": Boolean(transcriptReplacement),
        style: { display: transcriptReplacement ? "none" : "flex" },
      }),
      findRegion: () => dom<"div">({
        style: {
          position: "absolute",
          top: 12,
          left: 0,
          right: 0,
          zIndex: 40,
          padding: `0 ${CHAT_COLUMN_PADDING}px`,
          pointerEvents: "none",
        },
      }),
      chatColumnCap: () => dom<"div">({
        style: { maxWidth: "var(--reading-measure)", margin: "0 auto", display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8 },
      }),
      chatSearchBar: () => widget(ChatSearchBar, {
        open: searchOpen,
        onClose: closeSearch,
        containerRef: scrollContainerRef,
        index: searchIndex,
        renderedStart: startIndex,
        renderedEnd: endIndex,
        contentKey: messages,
        onReveal: revealSearchItem,
        onProgrammaticScroll: pauseAutoFollow,
        focusRequest: searchFocusRequest,
        t,
      }),
      noticeShelf2: () => widget(NoticeShelf, { notices, floating: true, align: "right" }),
      chatSessionScroll: () => dom<"div">({ ref: scrollContainerRef }),
      history: () => dom<"div">({ style: { minWidth: 0, padding: `0 ${CHAT_COLUMN_PADDING}px` } }),
      chatColumnCap2: () => dom<"div">({
        style: { width: "100%", minWidth: 0, maxWidth: "var(--reading-measure)", margin: "0 auto" },
      }),
      extensionWidgets: () => widget(ExtensionWidgets, { widgets: aboveEditorWidgets }),
      toolCallRevealContextProvider: () => widget(ToolCallRevealContext.Provider, { value: onRevealToolCall ?? null }),
      answerStatusContextProvider: () => widget(AnswerStatusContext.Provider, { value: answerStatus }),
      turnSelectionContextProvider: () => widget(TurnSelectionContext.Provider, { value: turnSelection }),
      inlineUtterancesProvider: () => widget(InlineUtterancesProvider, { utterances: inlineUtterances }),
      historicalTranscript: () => widget(HistoricalTranscript, {
        messages,
        entryIds,
        toolResultsMap,
        modelNames,
        messageCwd,
        onOpenFile,
        sessionBusy,
        isNew,
        isStreaming: streamState.isStreaming,
        handleFork,
        forkingEntryId,
        handleNavigate,
        handleEditContent,
        sessionId: activeSessionId ?? undefined,
        main,
        turnSummaries,
        process: processGroups,
        startIndex,
        endIndex,
        sentinelRef,
        laterSentinelRef,
        flashItem,
        t,
        onProcessLogChange: publishProcessLog,
      }),
      messageView: () => widget(MessageView, {
        message: withAssistantBlocks(streamState.streamingMessage as AssistantMessage, liveAnswerBlocks),
        sessionId: activeSessionId ?? undefined,
        isStreaming: true,
        modelNames,
        cwd: messageCwd,
        onOpenFile,
      }),
      turnStreamRow: () => widget(TurnStreamRow, { summary: required(liveSummary), turnKey: "live", live: true }),
      interruptedRunNotice: () => widget(InterruptedRunNotice, { onDismiss: dismissInterrupted, t }),
      messagesEndRef: () => dom<"div">({ ref: messagesEndRef }),
      questionRail: () => widget(QuestionRail, {
        questions: railQuestions,
        containerRef: scrollContainerRef,
        layoutKey: railLayoutKey,
        onJump: jumpToItem,
        label: t("chat.questionRail"),
      }),
      returnToLatest: () => dom<"button">({
        onClick: returnToLatest,
        "aria-label": t("chat.jumpToBottom"),
        title: t("chat.jumpToBottom"),
        style: {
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
        },
      }),
      icon: () => (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 5v14" />
          <path d="m19 12-7 7-7-7" />
        </svg>
      ),
      composerDock: () => dom<"div">({ ref: composerDockRef }),
      dialogRegion: () => dom<"div">({ style: { padding: `0 ${CHAT_COLUMN_PADDING}px` } }),
      chatColumnCap3: () => dom<"div">({ style: { maxWidth: "var(--reading-measure)", margin: "0 auto" } }),
      extensionDialog: () => widget(ExtensionDialog, {
        request: required(extensionDialog),
        onRespond: respondToExtensionUi,
        onActivity: (request, data) => void sendExtensionCustomInput(request, data ?? "activity"),
        delivery: extensionResponse,
      }),
      widgets: () => dom<"div">({
        style: {
          padding: `0 ${CHAT_COLUMN_PADDING}px`,
        },
      }),
      questionInbox: () => widget(QuestionInbox, {
        key: session?.id,
        questions: inboxQuestions,
        onRespond: respondToInbox,
        mobile: isMobile,
        keyboardOpen: keyboardCompact,
      }),
      goalBar: () => widget(GoalBar, { goal: goalStatus, t }),
      extensionWidgets2: () => widget(ExtensionWidgets, { widgets: belowEditorWidgets }),
      todoStrip: () => widget(TodoStrip, { phases: todoPhases, flow: stripFlow, busy: sessionBusy }),
      turnPeekDock: () => dom<"div">({ style: { padding: `0 ${CHAT_COLUMN_PADDING}px` } }),
      turnPeek: () => widget(TurnPeek, { summary: required(shownSummary), onOpen: () => turnSelection.select(required(shownTurn)) }),
      runStatus: () => dom<"div">({ style: { padding: `0 ${CHAT_COLUMN_PADDING}px` } }),
      runStatusBar: () => widget(RunStatusBar, {
        activity: required(runActivity),
        stage: stripLead(stripFlow, sessionBusy && turnRunning, st),
        startedAt: turnRunning ? turnProgress.startedAt : isCompacting ? compaction?.startedAt ?? null : pendingBash?.startedAt ?? null,
        counts: turnRunning ? {
          toolCalls: turnProgress.toolCalls + countToolCallBlocks(streamingTools?.content ?? []),
          files: turnProgress.files,
        } : null,
        onOpen: onRevealToolCall && (() => onRevealToolCall(turnRunning ? latestToolCallId(agentPhase, streamingTools?.content, stripRequest.blocks) : null)),
      }),
      chatInputElement: () => chatInputElement,
      extensionStatusBar: () => widget(ExtensionStatusBar, { statuses: extensionStatuses }),
      turnInspectorPortal: () => turnInspectorPortal,
    }} translate={t} />
  );
}
