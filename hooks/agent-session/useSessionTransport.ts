import { useCallback, useEffect } from "react";
import { UPDATE_WAKE_EVENT } from "@/lib/update-maintenance-client";
import { answerOutcome } from "@/lib/run-outcome";
import { mergeSubagentSnapshots } from "@/lib/subagent-snapshots";
import type { AgentEvent, AgentStateResponse, AgentCompletionResult, EventStreamConnectionStatus, EventStreamConnectionResult } from "./types";
import { normalizeQueuedMessages, adoptServerCompaction, lastTranscriptMessage, PROMPT_SETTLE_INITIAL_DELAY_MS, PROMPT_SETTLE_POLL_MS, PROMPT_SETTLE_MAX_MS, EVENT_STREAM_IDLE_GRACE_MS, AGENT_STATE_RECONCILE_MS, CONTEXT_USAGE_REFRESH_MS, BASH_STATE_RECONCILE_MS, EVENT_STREAM_CONNECT_TIMEOUT_MS, EventStreamConnectionError, delay, releaseToolProgress, registerRestoredToolProgress } from "./helpers";
import { snapshotMessageKey } from "./session-snapshot";
import type { SessionStateApi } from "./useSessionState";
import type { SessionLoadingApi } from "./useSessionLoading";
import type { SessionOverlaysApi } from "./useSessionOverlays";

export function useSessionTransport(ctx: SessionStateApi & SessionLoadingApi & SessionOverlaysApi) {
  const {
    onAgentEnd, dispatch, agentRunning, setAgentRunning, setBashRunning, setPendingBash, setRetryInfo,
    setContextUsage, setSystemPrompt, isCompacting, setIsCompacting, setCompaction, compactionReasonRef,
    setAgentPhase, extensionDialogIdRef, deferredExtensionDialogRef, statusEventSeqRef, setExtensionStatuses,
    setExtensionWidgets, setQueuedMessages, setSubagents, eventSourceRef, eventSourceSessionIdRef,
    eventConnectionAttemptRef, sessionSnapshotSourceRef, sessionSnapshotEntryIdRef, eventStreamGraceTimerRef,
    eventStreamGraceGenerationRef, eventStreamGraceActiveRef, sessionIdRef, messagesRef, entryIdsRef,
    agentRunningRef, liveToolKeysRef, sdkAgentActiveRef, rpcPromptPendingRef, notifiedPromptRunIdRef,
    completionOutcomeRef, completionAssistantRef, completionBaselineRef, completionGenerationRef,
    bashRunningRef, bashRecoveryIdRef, handleAgentEventRef, serverRunStartRef, serverRunAdoptRef,
    promptRunIdRef, contextUsageRequestIdRef, optimisticUserMessageKeyRef, todoSeqRef, applyTodoSnapshot,
    loadSession, transcriptMissedRef, clearExtensionDialog,
  } = ctx;

  const cancelEventStreamGrace = useCallback(() => {
    eventStreamGraceGenerationRef.current += 1;
    eventStreamGraceActiveRef.current = false;
    if (eventStreamGraceTimerRef.current) {
      clearTimeout(eventStreamGraceTimerRef.current);
      eventStreamGraceTimerRef.current = null;
    }
  }, [eventStreamGraceActiveRef, eventStreamGraceGenerationRef, eventStreamGraceTimerRef]);

  const closeEvents = useCallback(() => {
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    eventSourceSessionIdRef.current = null;
    eventConnectionAttemptRef.current = null;
  }, [eventConnectionAttemptRef, eventSourceRef, eventSourceSessionIdRef]);

  const closeSessionSnapshots = useCallback(() => {
    sessionSnapshotSourceRef.current?.close();
    sessionSnapshotSourceRef.current = null;
  }, [sessionSnapshotSourceRef]);

  const connectSessionSnapshots = useCallback((sid: string) => {
    closeSessionSnapshots();
    const params = new URLSearchParams({ entries: "1" });
    if (sessionSnapshotEntryIdRef.current) params.set("knownEntry", sessionSnapshotEntryIdRef.current);
    const source = new EventSource(`/api/agent/${encodeURIComponent(sid)}/events?${params}`);
    sessionSnapshotSourceRef.current = source;
    source.onmessage = (message) => {
      if (sessionSnapshotSourceRef.current !== source) return;
      try {
        const event = JSON.parse(message.data) as AgentEvent;
        if (event.type === "session_snapshot") handleAgentEventRef.current?.(event);
        else if (event.type === "agent_start" || (event.type === "connected" && event.streaming)) serverRunStartRef.current?.(sid);
        // The server just answered, so a transcript read that failed is repeated, once per (re)connection.
        else if (event.type === "connected" && transcriptMissedRef.current && !agentRunningRef.current) void loadSession(sid, false, true);
      } catch {
        // EventSource reconnect와 다음 persisted snapshot이 복구를 맡는다.
      }
    };
  }, [agentRunningRef, closeSessionSnapshots, handleAgentEventRef, loadSession, serverRunStartRef, sessionSnapshotEntryIdRef, sessionSnapshotSourceRef, transcriptMissedRef]);

  const connectEvents = useCallback((sid: string): Promise<EventStreamConnectionResult> => {
    closeEvents();
    const es = new EventSource(`/api/agent/${encodeURIComponent(sid)}/events?view=chat`);
    eventSourceRef.current = es;
    eventSourceSessionIdRef.current = sid;

    const promise = new Promise<EventStreamConnectionResult>((resolve) => {
      let settled = false;
      let connected = false;
      const settle = (status: EventStreamConnectionStatus) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (eventConnectionAttemptRef.current?.source === es) {
          eventConnectionAttemptRef.current.pending = false;
        }
        resolve({ status, source: es });
      };
      const timeout = setTimeout(() => settle("timeout"), EVENT_STREAM_CONNECT_TIMEOUT_MS);

      es.onmessage = (e) => {
        try {
          const event = JSON.parse(e.data) as AgentEvent;
          if (event.type === "connected") settle("connected");
          if (eventSourceRef.current !== es) return;
          if (event.type === "connected") {
            // A native retry of just the chat stream misses persisted messages
            // even if the separate entries socket stayed healthy.
            if (connected && sessionSnapshotSourceRef.current) connectSessionSnapshots(sid);
            connected = true;
          }
          if (event.type === "update_maintenance") {
            window.dispatchEvent(new CustomEvent("ompweb:update-maintenance", { detail: event }));
          }
          handleAgentEventRef.current?.(event);
        } catch {
          // ignore
        }
      };
      es.onerror = () => {
        if (es.readyState === EventSource.CLOSED) {
          // Fatal error (404/500/content-type mismatch): browser won't
          // auto-reconnect. Settle the Promise and manually reconnect for
          // already-running sessions or an active idle grace window.
          settle("closed");
          if (eventSourceRef.current === es && (agentRunningRef.current || eventStreamGraceActiveRef.current)) {
            eventSourceRef.current = null;
            eventSourceSessionIdRef.current = null;
            eventConnectionAttemptRef.current = null;
            const reconnectGeneration = eventStreamGraceGenerationRef.current;
            setTimeout(() => {
              if (
                reconnectGeneration === eventStreamGraceGenerationRef.current
                && !eventSourceRef.current
                && (agentRunningRef.current || eventStreamGraceActiveRef.current)
              ) {
                void connectEvents(sid);
              }
            }, 1000);
          }
        }
        // Recoverable errors (CONNECTING): let EventSource auto-reconnect.
        // The timeout above resolves only to let callers decide whether this
        // connection must be ready before they continue.
      };
    });
    eventConnectionAttemptRef.current = { source: es, promise, pending: true };
    return promise;
  }, [closeEvents, connectSessionSnapshots, sessionSnapshotSourceRef, agentRunningRef, eventConnectionAttemptRef, eventSourceRef, eventSourceSessionIdRef, eventStreamGraceActiveRef, eventStreamGraceGenerationRef, handleAgentEventRef]);

  const ensureEventsConnected = useCallback(async (sid: string) => {
    const current = eventSourceRef.current;
    if (current && eventSourceSessionIdRef.current === sid) {
      if (current.readyState === EventSource.OPEN) return;
      const attempt = eventConnectionAttemptRef.current;
      if (attempt?.source === current && attempt.pending) {
        await attempt.promise;
        if (eventSourceRef.current === current && current.readyState === EventSource.OPEN) return;
      }
    }

    const result = await connectEvents(sid);
    if (result.status === "connected" || result.source.readyState === EventSource.OPEN) return;
    if (eventSourceRef.current === result.source) eventSourceRef.current = null;
    if (eventSourceSessionIdRef.current === sid) eventSourceSessionIdRef.current = null;
    if (eventConnectionAttemptRef.current?.source === result.source) eventConnectionAttemptRef.current = null;
    result.source.close();
    throw new EventStreamConnectionError(result.status);
  }, [connectEvents, eventConnectionAttemptRef, eventSourceRef, eventSourceSessionIdRef]);

  const settleUiStage = useCallback(() => {
    const wasRunning = agentRunningRef.current;
    agentRunningRef.current = false;
    setAgentRunning(false);
    setAgentPhase(null);
    releaseToolProgress(liveToolKeysRef.current);
    setRetryInfo(null);
    dispatch({ type: "end" });
    return wasRunning;
  }, [agentRunningRef, dispatch, liveToolKeysRef, setAgentPhase, setAgentRunning, setRetryInfo]);

  /** 새 run의 완료 판정을 시작한다. 지금 기록된 마지막 항목은 이 run의 응답 후보에서 뺀다. */
  const resetCompletion = useCallback(() => {
    completionOutcomeRef.current = "unknown";
    completionAssistantRef.current = null;
    const baseline = lastTranscriptMessage(messagesRef.current, entryIdsRef.current);
    completionBaselineRef.current = baseline ? { entryId: baseline.entryId, key: snapshotMessageKey(baseline.message) } : null;
    completionGenerationRef.current += 1;
  }, [completionAssistantRef, completionBaselineRef, completionGenerationRef, completionOutcomeRef, entryIdsRef, messagesRef]);

  const readCompletionResult = useCallback((): AgentCompletionResult => {
    let outcome = completionOutcomeRef.current;
    let assistant = completionAssistantRef.current;
    // 마지막 응답의 message_end를 못 받은 턴(스트림 재연결·스냅샷 병합·재개 발화)은 여기서 "unknown"이라
    // 완료를 알 수 없었다. 이 run이 남긴 마지막 응답이 끝을 알고 있으면 그것으로 판정한다.
    // run 시작 때 이미 기록돼 있던 응답(응답 없이 끝난 명령 앞의 지난 턴)은 이 run의 결과가 아니다.
    // 응답 뒤의 도구 결과와 알림은 건너뛰고, 아직 답을 못 받은 사용자 글에서 멈춘다.
    if (outcome === "unknown") {
      const baseline = completionBaselineRef.current;
      for (let idx = messagesRef.current.length - 1; idx >= 0; idx--) {
        const message = messagesRef.current[idx];
        const entryId = entryIdsRef.current[idx] ?? null;
        if (message.role === "user") break;
        if (baseline && (entryId !== null && baseline.entryId !== null
          ? entryId === baseline.entryId
          : snapshotMessageKey(message) === baseline.key)) break;
        if (message.role !== "assistant") continue;
        outcome = answerOutcome(message);
        if (outcome !== "unknown") {
          assistant = {
            provider: message.provider,
            ...(message.model ? { model: message.model } : {}),
            ...(message.credentialId !== undefined ? { credentialId: message.credentialId } : {}),
          };
        }
        break;
      }
    }
    return {
      outcome,
      sessionId: sessionIdRef.current,
      ...(assistant ? {
        provider: assistant.provider,
        ...(assistant.model ? { model: assistant.model } : {}),
        ...(assistant.credentialId !== undefined ? { credentialId: assistant.credentialId } : {}),
      } : {}),
    };
  }, [completionAssistantRef, completionBaselineRef, completionOutcomeRef, entryIdsRef, messagesRef, sessionIdRef]);

  /**
   * 턴 종료를 한 번 알린다. 이벤트로 받은 판정이 없고 방금 세션 재로드를 요청했으면, 그 재로드가
   * 끝난 뒤 기록된 마지막 응답으로 판정한다 — 재로드 전의 화면에는 놓친 응답이 없어 그 앞의 응답이
   * 마지막으로 보일 수 있다. 재로드가 실패했거나 그사이 세션이 바뀌었거나 새 run이 시작됐으면 화면의
   * 응답이 마지막인지 확인하지 못했으므로 완료로 알리지 않는다.
   */
  const notifyAgentEnd = useCallback((reload?: Promise<unknown>) => {
    const result = readCompletionResult();
    if (completionOutcomeRef.current !== "unknown" || !reload) {
      onAgentEnd?.(result);
      return;
    }
    const unconfirmed: AgentCompletionResult = result.outcome === "completed" ? { ...result, outcome: "unknown" } : result;
    const generation = completionGenerationRef.current;
    void reload.catch(() => undefined).then(() => {
      const current = sessionIdRef.current === result.sessionId && completionGenerationRef.current === generation;
      onAgentEnd?.(current && !transcriptMissedRef.current ? readCompletionResult() : unconfirmed);
    });
  }, [onAgentEnd, readCompletionResult, completionGenerationRef, completionOutcomeRef, sessionIdRef, transcriptMissedRef]);

  const notifyPromptStage = useCallback((runId: number, reload?: Promise<unknown>) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    notifyAgentEnd(reload);
    return true;
  }, [notifyAgentEnd, notifiedPromptRunIdRef]);

  const scheduleEventStreamClose = useCallback((sid: string) => {
    cancelEventStreamGrace();
    eventStreamGraceActiveRef.current = true;
    const generation = eventStreamGraceGenerationRef.current;

    const checkServerIdle = async () => {
      if (
        generation !== eventStreamGraceGenerationRef.current
        || sessionIdRef.current !== sid
        || !eventStreamGraceActiveRef.current
      ) return;

      try {
        const stateToken = todoSeqRef.current;
        const previousDialogId = extensionDialogIdRef.current;
        const previousDeferred = deferredExtensionDialogRef.current;
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;

        const state = data.state;
        setSubagents((current) => mergeSubagentSnapshots(current, state?.subagents ?? []));
        applyTodoSnapshot(sid, state?.todoPhases, stateToken);
        const promptActive = Boolean(
          data.running
          && state
          && (state.isStreaming || state.isPromptRunning || state.isHandoffRunning)
        );
        if (promptActive) {
          eventStreamGraceActiveRef.current = false;
          eventStreamGraceTimerRef.current = null;
          sdkAgentActiveRef.current = Boolean(state?.isStreaming);
          rpcPromptPendingRef.current = Boolean(state?.isPromptRunning);
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase(state?.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
          return;
        }

        if (data.running && state?.isCompacting) {
          setIsCompacting(true);
          setCompaction(adoptServerCompaction(state));
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          return;
        }
        if (data.running && (state?.subagents?.length ?? 0) > 0) {
          eventStreamGraceTimerRef.current = setTimeout(
            () => void checkServerIdle(),
            CONTEXT_USAGE_REFRESH_MS,
          );
          return;
        }

        // A disconnect can outlast grace. Do not apply a slow poll to
        // dialog state that changed while the request was in flight.
        const pending = data.running === false ? [] : state?.pendingExtensionUiIds;
        if (pending && previousDialogId === extensionDialogIdRef.current
          && previousDeferred === deferredExtensionDialogRef.current) {
          if (previousDeferred && !pending.includes(previousDeferred.id)) deferredExtensionDialogRef.current = null;
          if (previousDialogId !== null && !pending.includes(previousDialogId)) clearExtensionDialog(previousDialogId);
        }
        if (extensionDialogIdRef.current !== null || pending?.length) {
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
          return;
        }

        eventStreamGraceActiveRef.current = false;
        eventStreamGraceTimerRef.current = null;
        closeEvents();
      } catch {
        // Keep the stream alive while state cannot be verified.
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;
        eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
      }
    };

    eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
  }, [applyTodoSnapshot, cancelEventStreamGrace, clearExtensionDialog, closeEvents, agentRunningRef, deferredExtensionDialogRef, eventStreamGraceActiveRef, eventStreamGraceGenerationRef, eventStreamGraceTimerRef, extensionDialogIdRef, rpcPromptPendingRef, sdkAgentActiveRef, sessionIdRef, setAgentPhase, setAgentRunning, setCompaction, setIsCompacting, setSubagents, todoSeqRef]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (promptRunIdRef.current !== runId) return;
    const reload = sid ? loadSession(sid) : undefined;
    try {
      await reload;
    } finally {
      if (promptRunIdRef.current !== runId) return;
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageKeyRef.current = null;
      // 끝 이벤트를 놓쳤으니 마지막으로 받은 완료 뒤에 응답이 더 있었을 수 있다. 방금 읽은 기록으로 판정한다.
      if (completionOutcomeRef.current === "completed") completionOutcomeRef.current = "unknown";
      const wasRunning = settleUiStage();
      if (promptWasPending) {
        notifyPromptStage(runId, reload);
      } else if (agentWasActive && wasRunning) {
        notifyAgentEnd(reload);
      }
      if (sid) scheduleEventStreamClose(sid);
    }
  }, [loadSession, notifyAgentEnd, notifyPromptStage, scheduleEventStreamClose, settleUiStage, completionOutcomeRef, optimisticUserMessageKeyRef, promptRunIdRef, rpcPromptPendingRef, sdkAgentActiveRef, sessionIdRef]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream, agentRunningRef, promptRunIdRef]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession, bashRecoveryIdRef, bashRunningRef, sessionIdRef, setBashRunning, setPendingBash]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same settlement path used by non-streaming prompts.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current) return;
    const runId = promptRunIdRef.current;
    try {
      const stateToken = todoSeqRef.current;
      const statusSeq = statusEventSeqRef.current;
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (promptRunIdRef.current !== runId) return;
      const state = data.state;
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      setCompaction(adoptServerCompaction(state));
      setQueuedMessages(normalizeQueuedMessages(state?.queuedMessages));
      if (state?.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
      setSubagents((current) => mergeSubagentSnapshots(current, state?.subagents ?? []));
      applyTodoSnapshot(sid, state?.todoPhases, stateToken);
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting || state.isHandoffRunning);
      if (busy || !agentRunningRef.current) return;
      if (state) {
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (statusSeq === statusEventSeqRef.current && state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [applyTodoSnapshot, finishPromptWithoutStream, agentRunningRef, promptRunIdRef, setCompaction, setContextUsage, statusEventSeqRef, setExtensionStatuses, setExtensionWidgets, setIsCompacting, setQueuedMessages, setSubagents, setSystemPrompt, todoSeqRef]);
  /**
   * 이 화면 밖에서 이미 시작된 run에 다시 붙는다. 업데이트 자동 Wake처럼 서버만 아는 run은
   * 유휴 화면에 아무 신호도 주지 않는다 — 초기 snapshot은 한 번뿐이고 주 스트림은 화면이
   * 이미 running이라고 믿을 때만 붙는다. 그래서 복귀·재접속 신호에서 여기로 따라잡는다.
   * 붙었으면 true다.
   */
  const adoptRunningSession = useCallback(async (sid: string): Promise<boolean> => {
    const agentState = await loadSession(sid, false, true);
    const state = agentState?.state;
    if (
      !agentState?.running || !state
      || sessionIdRef.current !== sid
      || agentRunningRef.current
      || !(state.isStreaming || state.isPromptRunning || state.isHandoffRunning)
    ) return false;
    sdkAgentActiveRef.current = Boolean(state.isStreaming);
    rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
    agentRunningRef.current = true;
    setAgentRunning(true);
    setAgentPhase(state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
    dispatch({ type: "start" });
    registerRestoredToolProgress(liveToolKeysRef.current, sid, state.pendingToolCalls);
    void connectEvents(sid);
    if (!state.isStreaming && state.isPromptRunning) void waitForPromptSettlement(sid);
    return true;
  }, [connectEvents, loadSession, waitForPromptSettlement, agentRunningRef, dispatch, liveToolKeysRef, rpcPromptPendingRef, sdkAgentActiveRef, sessionIdRef, setAgentPhase, setAgentRunning]);
  const refreshContextUsage = useCallback(async (sid: string, runId = promptRunIdRef.current) => {
    const requestId = contextUsageRequestIdRef.current + 1;
    contextUsageRequestIdRef.current = requestId;
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?view=context`);
      if (!res.ok) return;
      const data = await res.json() as { state?: AgentStateResponse };
      if (
        requestId !== contextUsageRequestIdRef.current
        || sessionIdRef.current !== sid
        || promptRunIdRef.current !== runId
      ) return;
      const next = data.state?.contextUsage;
      if (next === undefined) return;
      // Reusing the same reading avoids recounting the transcript on every idle tick.
      setContextUsage((prev) => prev && next && prev.tokens === next.tokens &&
        prev.contextWindow === next.contextWindow && prev.percent === next.percent ? prev : next);
    } catch {
      // The next refresh retries; state reconciliation owns error recovery.
    }
  }, [contextUsageRequestIdRef, promptRunIdRef, sessionIdRef, setContextUsage]);

  // The banner's clock starts when compaction is first seen here - an event, the
  // user's own /compact, or the state read on reload - and stops with it.
  useEffect(() => {
    if (!isCompacting) {
      compactionReasonRef.current = null;
      setCompaction(null);
      return;
    }
    setCompaction((current) => current ?? { startedAt: Date.now(), reason: compactionReasonRef.current });
  }, [isCompacting, compactionReasonRef, setCompaction]);

  // Context usage changes after each model/tool turn, not only when the prompt
  // settles. Poll the lightweight state endpoint while the session is active
  // so the meter follows those changes even if an SSE event is missed.
  useEffect(() => {
    if (!agentRunning && !isCompacting) return;
    const refresh = () => {
      const sid = sessionIdRef.current;
      if (sid) void refreshContextUsage(sid);
    };
    refresh();
    const interval = setInterval(refresh, CONTEXT_USAGE_REFRESH_MS);
    return () => clearInterval(interval);
  }, [agentRunning, isCompacting, refreshContextUsage, sessionIdRef]);


  // Periodic settlement is independent of the visible-tab connection check.
  useEffect(() => {
    if (!agentRunning) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    return () => clearInterval(interval);
  }, [agentRunning, reconcileAgentState, sessionIdRef]);

  // A suspended phone can retain OPEN sockets that no longer deliver events.
  // Wait for the shared running poll to succeed before replacing them in place.
  useEffect(() => {
    const resume = (event: Event) => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      if (sessionSnapshotSourceRef.current) connectSessionSnapshots(sid);
      if (agentRunningRef.current) {
        if (!eventConnectionAttemptRef.current?.pending) void connectEvents(sid);
        void reconcileAgentState(sid);
      } else if ((event as CustomEvent<{ runningSessionIds?: string[] }>).detail.runningSessionIds?.includes(sid)) {
        void adoptRunningSession(sid);
      } else if (eventSourceRef.current && !eventConnectionAttemptRef.current?.pending) {
        void connectEvents(sid);
      }
    };
    window.addEventListener("cuelo:connection-restored", resume);
    return () => window.removeEventListener("cuelo:connection-restored", resume);
  }, [adoptRunningSession, agentRunningRef, connectEvents, connectSessionSnapshots, eventConnectionAttemptRef, eventSourceRef, reconcileAgentState, sessionIdRef, sessionSnapshotSourceRef]);

  useEffect(() => {
    if (agentRunning) return;
    // 복귀 확인 응답은 그 run이 실행 중으로 세워진 뒤(또는 발화 준비가 실패로 끝난 뒤)에만 온다.
    // 그런데도 idle이면 run은 이미 끝났고, 붙기 전에 읽은 transcript는 끝나기 전 것일 수 있으므로
    // 한 번 더 읽는다.
    const onUpdateWake = (event: Event) => {
      const sid = sessionIdRef.current;
      const target = (event as CustomEvent<{ sessionId?: unknown }>).detail?.sessionId;
      if (!sid || target !== sid || agentRunningRef.current) return;
      void adoptRunningSession(sid).then((attached) => {
        if (!attached && sessionIdRef.current === sid && !agentRunningRef.current) void loadSession(sid);
      });
    };
    window.addEventListener(UPDATE_WAKE_EVENT, onUpdateWake);
    return () => {
      window.removeEventListener(UPDATE_WAKE_EVENT, onUpdateWake);
    };
  }, [agentRunning, adoptRunningSession, loadSession, agentRunningRef, sessionIdRef]);
  // The main stream handles every run it is open for: this view's own prompts (they mark the
  // view running before sending) and runs inside the idle grace. Past the grace only the entries
  // stream still hears the server, so its run start re-attaches here the way F5 would: adopt a
  // run that is still going, or read the transcript of one that already finished.
  serverRunStartRef.current = (sid) => {
    if (
      sessionIdRef.current !== sid
      || agentRunningRef.current
      || eventSourceRef.current
      || serverRunAdoptRef.current
    ) return;
    const adopting = adoptRunningSession(sid)
      .then(async (attached) => {
        if (!attached && sessionIdRef.current === sid && !agentRunningRef.current) await loadSession(sid);
      })
      .catch(() => {})
      .finally(() => {
        if (serverRunAdoptRef.current === adopting) serverRunAdoptRef.current = null;
      });
    serverRunAdoptRef.current = adopting;
  };


  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning, agentRunningRef]);

  return {
    cancelEventStreamGrace, closeEvents, closeSessionSnapshots, connectSessionSnapshots, connectEvents,
    ensureEventsConnected, settleUiStage, resetCompletion, notifyAgentEnd, notifyPromptStage,
    scheduleEventStreamClose, waitForPromptSettlement, waitForBashSettlement, refreshContextUsage,
  };
}

export type SessionTransportApi = ReturnType<typeof useSessionTransport>;
