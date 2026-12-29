import { SessionRun } from "@/lib/native/workbench";
import { reconcileQueuedUploads, type SubmissionOutcome } from "@/lib/draft-store";
import { useState, useCallback, useRef, useEffect, useMemo, useReducer } from "react";
import type { AgentMessage, CompactedWork, ExtensionStatusItem, ExtensionWidgetItem, SubagentSnapshot } from "@/lib/types";
import type { GoalStatusInfo, SessionStatsInfo, SlashCommandInfo } from "@/lib/omp-types";
import type { ModelRoleAssignment } from "@/lib/api-types";
import type { TodoPhase } from "@/lib/todo-state";
import type { ThinkingCeiling } from "@/lib/thinking-ceiling";
import { buildDeliveryRows, deliveryReducer } from "@/lib/answer-status/delivery";
import type { LocalCommandOutput } from "@/lib/transcript-plan";
import type { SessionData, AgentEvent, AgentStateResponse, QueuedMessages, FastModeState, ExtensionUiDialogRequest, ExtensionUiCustomRequest, ExtensionResponseState, AgentPhase, CompactResultInfo, AgentCompletionOutcome, UseAgentSessionOptions, ThinkingLevelOption, EventStreamConnectionAttempt, SelectedModel, ModelEntry, InboxForm } from "./types";
import { streamReducer, sameTodoPhases, noticeReducer, releaseToolProgress } from "./helpers";
import { forgetSession } from "./session-preload";

export function useSessionState(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, initialData, onAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen,
  } = opts;

  const isNew = session === null && newSessionCwd !== null;
  const seededData = initialData && initialData.sessionId === session?.id ? initialData : null;

  const [data, setData] = useState<SessionData | null>(seededData);
  const [loading, setLoading] = useState(!isNew && !seededData);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(seededData?.leafId ?? null);
  const [messages, setMessages] = useState<AgentMessage[]>(seededData?.context.messages ?? []);
  const [entryIds, setEntryIds] = useState<string[]>(seededData?.context.entryIds ?? []);
  // Always replaced together with messages: a view never mixes another branch's hidden history.
  const [compactedWork, setCompactedWork] = useState<CompactedWork | null>(seededData?.context.compactedWork ?? null);
  const [streamState, dispatch] = useReducer(streamReducer, { isStreaming: false, streamingMessage: null });
  const [agentRunning, setAgentRunning] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean; startedAt: number } | null>(null);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>([]);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [modelRoles, setModelRoles] = useState<ModelRoleAssignment[]>([]);
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  /** 새 대화에 대기 중인 계정 자리. 프리셋이 고른 값이며 화면 표시가 이 값을 본다. */
  const [newSessionAccount, setNewSessionAccount] = useState<number | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [toolPreset, setToolPreset] = useState<"none" | "default" | "full">("default");
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption>(() => {
    const seededLevel = seededData?.context.thinkingLevel;
    return seededLevel && seededLevel !== "off" ? seededLevel as ThinkingLevelOption : "auto";
  });
  const [effectiveThinkingLevel, setEffectiveThinkingLevel] = useState<string | undefined>();
  /** 「Auto, 최대 X」 상한. `null`이면 상한 없음. */
  const [thinkingCeiling, setThinkingCeiling] = useState<ThinkingCeiling | null>(null);
  /** Fast 값과 그 값이 속한 `세션|모델`. 지금 세션·모델과 키가 다르면 화면에는 모름으로 보인다. */
  const [fastEntry, setFastEntry] = useState<{ key: string; value: FastModeState } | null>(null);
  const [fastModeBusy, setFastModeBusy] = useState(false);
  /** Fast 상태 요청의 세대. 세션·모델이 바뀌거나 새 요청이 나가면 늦게 온 옛 응답을 버린다. */
  const fastGenRef = useRef(0);
  /** 분기 context 요청의 세대. 빠르게 분기를 바꾸면 늦게 온 이전 분기 응답을 버린다. */
  const contextGenRef = useRef(0);
  /** 지금 화면의 모델 키. 비동기 경로가 await 뒤에 대상이 그대로인지 확인한다. */
  const fastModelKeyRef = useRef("");
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(seededData?.contextUsage ?? null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  /** When the compaction in flight was first seen and what triggered it, if the event said. */
  const [compaction, setCompaction] = useState<{ startedAt: number; reason: string | null } | null>(null);
  const compactionReasonRef = useRef<string | null>(null);
  /** The opened session's run state has been read from the server at least once. */
  const [runStateKnown, setRunStateKnown] = useState(false);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionDialog, setExtensionDialog] = useState<ExtensionUiDialogRequest | null>(null);
  const [inboxQuestions, setInboxQuestions] = useState<InboxForm[]>([]);
  const extensionDialogIdRef = useRef<string | null>(null);
  const deferredExtensionDialogRef = useRef<ExtensionUiDialogRequest | null>(null);
  // A delayed state read must not close a question that arrived after it was asked for.
  const questionSeqRef = useRef(0);
  /** Delivery state of the reader's answer to `extensionDialog`. */
  const [extensionResponse, setExtensionResponse] = useState<ExtensionResponseState | null>(null);
  const extensionResponseRef = useRef<ExtensionResponseState | null>(null);
  const [extensionCustomUi, setExtensionCustomUi] = useState<ExtensionUiCustomRequest | null>(null);
  // A delayed state read must not undo a more recent setStatus (including clears).
  const statusEventSeqRef = useRef(0);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });
  const [subagents, setSubagents] = useState<SubagentSnapshot[]>([]);
  // 실행 중에 보낸 입력이 관측상 어디까지 갔는지(lib/answer-status/delivery.ts). 서버 큐 자체는 queuedMessages가 정본이다.
  const [deliveryEntries, dispatchDelivery] = useReducer(deliveryReducer, []);
  const nextDeliveryIdRef = useRef(0);
  const observedQueue = useRef(queuedMessages);
  useEffect(() => {
    // The initial empty value is not a server snapshot. In particular, a
    // reload must not drop upload bindings before the queue is read.
    if (session?.id && observedQueue.current !== queuedMessages) {
      reconcileQueuedUploads(session.id, queuedMessages, observedQueue.current);
    }
    observedQueue.current = queuedMessages;
    dispatchDelivery({ type: "queue", steering: queuedMessages.steering, followUp: queuedMessages.followUp });
  }, [queuedMessages, session?.id]);
  useEffect(() => {
    if (!agentRunning) dispatchDelivery({ type: "idle" });
  }, [agentRunning]);
  useEffect(() => {
    dispatchDelivery({ type: "reset" });
  }, [session?.id]);
  const deliveryRows = useMemo(() => buildDeliveryRows(deliveryEntries, queuedMessages), [deliveryEntries, queuedMessages]);
  const [todoSnapshot, setTodoSnapshot] = useState<{ sid: string; phases: TodoPhase[] } | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const eventSourceSessionIdRef = useRef<string | null>(null);
  const eventConnectionAttemptRef = useRef<EventStreamConnectionAttempt | null>(null);
  const sessionSnapshotSourceRef = useRef<EventSource | null>(null);
  const eventStreamGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventStreamGraceGenerationRef = useRef(0);
  const eventStreamGraceActiveRef = useRef(false);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  // 세션 전환(같은 ID로 되돌아오는 A→B→A 포함)마다 올라가, 이전 전환에서 시작한 비동기 복귀를 버린다.
  const sessionGenRef = useRef(0);
  // ensureNewSession가 만든 ID. 렌더 중 ref를 읽지 않도록 state로도 들고 있는다.
  const [createdSessionId, setCreatedSessionId] = useState<string | null>(null);
  // 현재 화면에 적용한 영속 transcript leaf. 같은 초기/reconnect snapshot을 한 번만 쓴다.
  const sessionSnapshotEntryIdRef = useRef<string | null>(seededData?.leafId ?? null);
  const messagesRef = useRef<AgentMessage[]>(messages);
  const entryIdsRef = useRef<string[]>(entryIds);
  messagesRef.current = messages;
  entryIdsRef.current = entryIds;
  // 이 탭에서 실행한 슬래시 명령 결과. 서버 transcript에 없으므로 transcript를 다시 받을 때마다
  // 같은 자리에 다시 끼운다. 한 세션의 결과만 들고, 세션이 바뀌면 비운다.
  const localCommandOutputsRef = useRef<{ sessionId: string | null; outputs: LocalCommandOutput[]; seq: number }>({
    sessionId: session?.id ?? null,
    outputs: [],
    seq: 0,
  });
  const [run] = useState(() => new SessionRun());
  // 이 훅이 시작을 본 실행 중 도구 호출의 진행 키(세션 id+호출 id). 세션이 바뀌어 같은 호출 id가 다시 와도 옛 키를 덮지 않는다.
  const liveToolKeysRef = useRef(new Set<string>());
  useEffect(() => () => releaseToolProgress(liveToolKeysRef.current), []);
  const completionOutcomeRef = useRef<AgentCompletionOutcome>("unknown");
  const completionAssistantRef = useRef<{ provider: string; model?: string; credentialId?: number } | null>(null);
  // run이 시작될 때 이미 있던 마지막 기록 메시지. 그 메시지는 이 run의 응답이 아니다.
  // 라이브로 붙어 아직 id가 없을 수 있으므로 id와 함께 메시지 열쇠도 둔다.
  const completionBaselineRef = useRef<{ entryId: string | null; key: string } | null>(null);
  // 완료 판정을 초기화할 때마다 오른다. 늦게 끝난 재판정이 다음 run의 값을 읽지 않게 한다.
  const completionGenerationRef = useRef(0);
  const bashRunningRef = useRef(false);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  // A run the server starts after the main stream's idle grace closed it (a background result
  // or an extension-injected follow-up) reaches this view only through the entries stream.
  const serverRunStartRef = useRef<((sid: string) => void) | null>(null);
  const serverRunAdoptRef = useRef<Promise<void> | null>(null);
  const initialScrollDoneRef = useRef(false);
  const completionScrollAllowedRef = useRef(true);
  const [autoFollowPaused, setAutoFollowPaused] = useState(false);
  const [goalStatus, setGoalStatus] = useState<GoalStatusInfo | null>(null);
  const executeBashRef = useRef<((command: string, excludeFromContext: boolean, inputText: string) => Promise<SubmissionOutcome>) | undefined>(undefined);
  const userScrollIntentUntilRef = useRef(0);
  const middleScrollRef = useRef<{ top: number; moved: boolean; released: boolean } | null>(null);
  const ignoreProgrammaticScrollUntilRef = useRef(0);
  // Forward reference: handleSend/executeBash are declared above setAutoFollow.
  const setAutoFollowRef = useRef<(following: boolean) => void>(() => {});
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  // 응답을 못 받은 생성 요청의 본문과 멱등 키. 같은 본문을 다시 보낼 때만 키를 재사용해
  // 서버가 이미 만든 세션을 돌려받는다(본문이 바뀌면 다른 요청이다).
  const pendingNewSessionRequestRef = useRef<{ body: string; createRequestId: string } | null>(null);
  const newSessionPromotedRef = useRef(false);
  const effectiveNewSessionCwdRef = useRef<string | null>(null);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(null);
  const newSessionAccountRef = useRef<number | null>(null);
  const thinkingLevelOverrideRef = useRef<ThinkingLevelOption | null>(null);
  // 새 세션이 실제로 돌고 있다고 확인된 모델(생성 응답, 이후 성공한 모델 변경). 고른 모델과 다르면 첫 전송 전에 맞춘다.
  const newSessionRunningModelRef = useRef<SelectedModel | null>(null);
  // 모델 맞춤은 한 줄로 직렬화한다. 겹치는 호출이 같은 set_model을 두 번 보내거나 순서가 뒤집히지 않게 한다.
  const newSessionModelSyncRef = useRef<Promise<void>>(Promise.resolve());
  // live(실행 중) 서버 상태나 코어 이벤트로 추론 강도를 관측한 세션 ID. 세션 파일에는 Auto가 처음 해석되기
  // 전까지 thinking 기록이 없어 context가 기본 "off"를 주므로, 이 세션의 transcript 재읽기는 그 값을 쓰지 않는다.
  const liveThinkingSessionRef = useRef<string | null>(null);
  // thinking_level_changed 이벤트가 온 횟수. 늦게 도착한 /state 응답이 더 새로운 이벤트를 되돌리지 않게 비교한다.
  const thinkingEventSeqRef = useRef(0);
  // 세션이 아직 없는 새 대화에서 고른 상한. 세션을 만든 직후 서버에 건다.
  const thinkingCeilingOverrideRef = useRef<ThinkingCeiling | null>(null);
  // 세션은 만들어졌지만 위 상한이 아직 서버에 걸리지 않은 세션 ID. 이 값이 있는 동안에는 전송 전에 상한을 다시 건다.
  const pendingCeilingSessionRef = useRef<string | null>(null);
  // Freeze programmatic scrolling while an outgoing session-switch is pending
  // so the still-live transcript stops moving under the transition overlay.
  const transitioningRef = useRef(false);
  transitioningRef.current = opts.transitioning ?? false;
  // Right after a switch commits, positioning must be instant; a smooth crawl
  // reads as the transition itself wobbling.
  const mountedAtRef = useRef(Date.now());
  const contextUsageRequestIdRef = useRef(0);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  const modelSwitchPendingRef = useRef(false);
  const liveTranscriptRefreshTailRef = useRef<Promise<void>>(Promise.resolve());

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;

  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew ? (newSessionModel ?? newSessionDefaultModel) : currentModel;

  const sessionStats = useMemo(() => {
    if (sessionStatsOverride) {
      return { ...sessionStatsOverride, totalActiveMs: data?.totalActiveMs };
    }
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolResults = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (msg.role === "user") userMessages += 1;
      if (msg.role === "toolResult") toolResults += 1;
      if (msg.role !== "assistant") continue;
      assistantMessages += 1;
      const u = (msg as import("@/lib/types").AssistantMessage).usage;
      toolCalls += (msg as import("@/lib/types").AssistantMessage).content.filter((c) => c.type === "toolCall").length;
      if (!u) continue;
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
      cost += u.cost?.total ?? 0;
    }
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    if (tokens.total === 0 && messages.length === 0) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: messages.length,
      tokens,
      cost,
      totalActiveMs: data?.totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, data?.filePath, data?.totalActiveMs, session?.id, session?.name]);

  // The tracker's own list for the open session. Two sources feed it: the `todo_changed` event the
  // harness emits on every tracker change (the live path - it is the only carrier for a change no
  // tool record makes), and the `get_state` snapshot this hook already reads at session open, on
  // reconnect, at turn end, and through the recovery net. A fetch carries no ordering information,
  // so the one that was in flight when a newer event landed is dropped rather than allowed to
  // overwrite it.
  const todoSeqRef = useRef(0);

  const applyTodoChange = useCallback((sid: string | null, phases: AgentStateResponse["todoPhases"]) => {
    if (!sid || sessionIdRef.current !== sid) return;
    if (!Array.isArray(phases)) return;
    const next = phases as TodoPhase[];
    todoSeqRef.current += 1;
    setTodoSnapshot((current) =>
      current?.sid === sid && sameTodoPhases(current.phases, next) ? current : { sid, phases: next },
    );
  }, []);

  const applyTodoSnapshot = useCallback((
    sid: string,
    phases: AgentStateResponse["todoPhases"],
    token: number,
  ) => {
    if (sessionIdRef.current !== sid) return;
    if (todoSeqRef.current !== token) return;
    if (!Array.isArray(phases)) return;
    const next = phases as TodoPhase[];
    setTodoSnapshot((current) =>
      current?.sid === sid && sameTodoPhases(current.phases, next) ? current : { sid, phases: next },
    );
  }, []);

  const updateMessages = useCallback((
    update: AgentMessage[] | ((current: AgentMessage[]) => AgentMessage[]),
  ) => {
    if (sessionIdRef.current) forgetSession(sessionIdRef.current);
    const next = typeof update === "function" ? update(messagesRef.current) : update;
    messagesRef.current = next;
    setMessages(next);
  }, []);

  const updateEntryIds = useCallback((next: string[]) => {
    entryIdsRef.current = next;
    setEntryIds(next);
  }, []);

  return {
    session, newSessionCwd, onAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSessionStatsPanelOpen, isNew, seededData,
    data, setData, loading, setLoading, error, setError, activeLeafId, setActiveLeafId, messages, setMessages,
    entryIds, compactedWork, setCompactedWork, streamState, dispatch, agentRunning, setAgentRunning,
    bashRunning, setBashRunning, pendingBash, setPendingBash, modelNames, setModelNames, modelList,
    setModelList, modelError, setModelError, modelScopeWarnings, setModelScopeWarnings, modelThinkingLevels,
    setModelThinkingLevels, modelThinkingLevelMaps, setModelThinkingLevelMaps, modelRoles, setModelRoles,
    newSessionModel, setNewSessionModel, newSessionAccount, setNewSessionAccount, setNewSessionDefaultModel,
    toolPreset, thinkingLevel, setThinkingLevel, effectiveThinkingLevel, setEffectiveThinkingLevel,
    thinkingCeiling, setThinkingCeiling, fastEntry, setFastEntry, fastModeBusy, setFastModeBusy, fastGenRef,
    contextGenRef, fastModelKeyRef, retryInfo, setRetryInfo, contextUsage, setContextUsage, systemPrompt,
    setSystemPrompt, forkingEntryId, setForkingEntryId, currentModelOverride, setCurrentModelOverride,
    setPendingModel, modelSwitching, setModelSwitching, isCompacting, setIsCompacting, compactError,
    setCompactError, compactResult, setCompactResult, compaction, setCompaction, compactionReasonRef,
    runStateKnown, setRunStateKnown, agentPhase, setAgentPhase, slashCommands, setSlashCommands,
    slashCommandsLoading, setSlashCommandsLoading, noticeState, dispatchNotice, setSessionStatsOverride,
    extensionDialog, setExtensionDialog, inboxQuestions, setInboxQuestions, extensionDialogIdRef,
    deferredExtensionDialogRef, questionSeqRef, extensionResponse, setExtensionResponse, extensionResponseRef,
    extensionCustomUi, setExtensionCustomUi, extensionStatuses, statusEventSeqRef, setExtensionStatuses, extensionWidgets,
    setExtensionWidgets, queuedMessages, setQueuedMessages, subagents, setSubagents, dispatchDelivery,
    nextDeliveryIdRef, deliveryRows, todoSnapshot, eventSourceRef, eventSourceSessionIdRef,
    eventConnectionAttemptRef, sessionSnapshotSourceRef, eventStreamGraceTimerRef,
    eventStreamGraceGenerationRef, eventStreamGraceActiveRef, sessionIdRef, sessionGenRef, createdSessionId, setCreatedSessionId, sessionSnapshotEntryIdRef,
    messagesRef, entryIdsRef, localCommandOutputsRef, run, liveToolKeysRef,
    completionOutcomeRef, completionAssistantRef,
    completionBaselineRef, completionGenerationRef, bashRunningRef, bashRecoveryIdRef, handleAgentEventRef,
    serverRunStartRef, serverRunAdoptRef, initialScrollDoneRef, completionScrollAllowedRef, autoFollowPaused,
    setAutoFollowPaused, goalStatus, setGoalStatus, executeBashRef, userScrollIntentUntilRef, middleScrollRef,
    ignoreProgrammaticScrollUntilRef, setAutoFollowRef, messagesEndRef, scrollContainerRef,
    ensuringNewSessionRef, pendingNewSessionRequestRef, newSessionPromotedRef, effectiveNewSessionCwdRef,
    newSessionModelOverrideRef, newSessionAccountRef, thinkingLevelOverrideRef, newSessionRunningModelRef,
    newSessionModelSyncRef, liveThinkingSessionRef, thinkingEventSeqRef, thinkingCeilingOverrideRef,
    pendingCeilingSessionRef, transitioningRef, mountedAtRef, contextUsageRequestIdRef,
    optimisticUserMessageKeyRef, modelSwitchPendingRef, liveTranscriptRefreshTailRef, setToolPresetState,
    currentModel, displayModel, sessionStats, todoSeqRef, applyTodoChange, applyTodoSnapshot, updateMessages,
    updateEntryIds, opts,
  };
}

export type SessionStateApi = ReturnType<typeof useSessionState>;
