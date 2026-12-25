import { useEffect } from "react";
import type { ThinkingCeiling } from "@/lib/thinking-ceiling";
import { mergeSubagentSnapshots } from "@/lib/subagent-snapshots";
import type { ThinkingLevelOption } from "./types";
import { normalizeQueuedMessages, adoptServerCompaction, NOTICE_VISIBLE_MS, NOTICE_EXIT_ANIMATION_MS, registerRestoredToolProgress } from "./helpers";
import type { SessionStateApi } from "./useSessionState";
import type { SessionLoadingApi } from "./useSessionLoading";
import type { SessionOverlaysApi } from "./useSessionOverlays";
import type { SessionTransportApi } from "./useSessionTransport";
import type { SessionControlsApi } from "./useSessionControls";
import type { SessionModelControlsApi } from "./useSessionModelControls";
import type { AutoFollowApi } from "./useSessionScroll";

export function useSessionLifecycle(ctx: SessionStateApi & SessionLoadingApi & SessionOverlaysApi & SessionTransportApi & SessionControlsApi & SessionModelControlsApi & AutoFollowApi) {
  const {
    session, onBranchDataChange, onSystemPromptChange, seededData, data, activeLeafId, dispatch,
    adoptSessionFastState,
    setAgentRunning, setBashRunning, setThinkingLevel, setEffectiveThinkingLevel, setThinkingCeiling,
    setContextUsage, systemPrompt, setSystemPrompt, setIsCompacting, setCompaction, setRunStateKnown,
    setAgentPhase, setInboxQuestions, extensionDialogIdRef, deferredExtensionDialogRef,
    setExtensionWidgets, setQueuedMessages, setSubagents, ensuringNewSessionRef, setLoading, setSlashCommandsLoading, openAbortRef, transcriptMissedRef, sessionIdRef, sessionGenRef, setCreatedSessionId, localCommandOutputsRef,
    agentRunningRef, liveToolKeysRef, sdkAgentActiveRef, rpcPromptPendingRef, bashRunningRef,
    bashRecoveryIdRef, setGoalStatus, liveThinkingSessionRef, loadSession, loadTools, clearExtensionDialog,
    cancelEventStreamGrace, closeEvents, closeSessionSnapshots, connectSessionSnapshots, connectEvents,
    waitForPromptSettlement, waitForBashSettlement, handleLeafChange,
  } = ctx;

  // Load session on mount
  useEffect(() => {
    sessionIdRef.current = session?.id ?? null;
    const generation = ++sessionGenRef.current;
    const opened = new AbortController();
    openAbortRef.current = opened;
    transcriptMissedRef.current = false;
    setCreatedSessionId(null);
    // 이전 세션의 대기 요청은 완료 때 플래그를 내리지 못하므로 전환 때 내린다.
    setLoading(false);
    setSlashCommandsLoading(false);
    // 이전 세션의 새 세션 초기화 약속을 다음 세션이 물려받지 않게 한다.
    ensuringNewSessionRef.current = null;
    if (localCommandOutputsRef.current.sessionId !== sessionIdRef.current) {
      localCommandOutputsRef.current = { sessionId: sessionIdRef.current, outputs: [], seq: 0 };
    }
    if (session) {
      loadSession(session.id, !seededData, true, seededData).then((agentState) => {
        if (sessionIdRef.current !== session.id || sessionGenRef.current !== generation) return;
        adoptSessionFastState(session.id, agentState);
        connectSessionSnapshots(session.id);
        if (agentState?.running) {
          loadTools(session.id);
          if (
            agentState.state?.isStreaming
            || agentState.state?.isPromptRunning
            || agentState.state?.isHandoffRunning
          ) {
            sdkAgentActiveRef.current = Boolean(agentState.state.isStreaming);
            rpcPromptPendingRef.current = Boolean(agentState.state.isPromptRunning);
            agentRunningRef.current = true;
            setAgentRunning(true);
            setAgentPhase(agentState.state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
            dispatch({ type: "start" });
            registerRestoredToolProgress(liveToolKeysRef.current, session.id, agentState.state.pendingToolCalls);
            if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
              void waitForPromptSettlement(session.id);
            }
          }
          if (agentState.state?.isBashRunning) {
            bashRunningRef.current = true;
            setBashRunning(true);
            void waitForBashSettlement(session.id);
          }
        }
        const state = agentState?.state;
        if (agentRunningRef.current || state?.subagents?.length || state?.pendingExtensionUiIds?.length) {
          void connectEvents(session.id);
        }
        if (state) {
          if (state.isCompacting !== undefined) setIsCompacting(state.isCompacting);
          setCompaction(adoptServerCompaction(state));
          if (state.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
          if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
          if (state.thinkingLevel !== undefined) {
            liveThinkingSessionRef.current = session.id;
            setThinkingLevel((state.configuredThinkingLevel ?? state.thinkingLevel) as ThinkingLevelOption);
            setEffectiveThinkingLevel(state.thinkingLevel);
          }
          if (state.thinkingCeiling !== undefined) setThinkingCeiling((state.thinkingCeiling ?? null) as ThinkingCeiling | null);
          if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
          if (state.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(state.queuedMessages));
          if (state.subagents !== undefined) setSubagents((current) => mergeSubagentSnapshots(current, state.subagents ?? []));
          if (state.goal !== undefined) setGoalStatus(state.goal ?? null);
        }
        // Running or not is now known; a failed state read leaves it unknown.
        if (agentState) setRunStateKnown(true);
      });
    }
    return () => {
      sessionGenRef.current += 1;
      opened.abort();
      bashRecoveryIdRef.current += 1;
      cancelEventStreamGrace();
      deferredExtensionDialogRef.current = null;
      setInboxQuestions([]);
      if (extensionDialogIdRef.current !== null) clearExtensionDialog(extensionDialogIdRef.current);
      closeEvents();
      closeSessionSnapshots();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id]);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange]);
}

export function useSessionHousekeeping(ctx: SessionStateApi & SessionLoadingApi & SessionOverlaysApi & SessionTransportApi & SessionControlsApi & SessionModelControlsApi & AutoFollowApi) {
  const {
    modelsRefreshKey, messages, contextUsage, compactResult, setCompactResult, noticeState, dispatchNotice,
    setSessionStatsOverride, loadModels,
  } = ctx;

  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    loadModels(controller.signal).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult, setCompactResult]);

  useEffect(() => {
    if (noticeState.visible.length === 0) return;
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, NOTICE_VISIBLE_MS);
    return () => clearTimeout(t);
  }, [noticeState.visible, dispatchNotice]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow, setSessionStatsOverride]);
}
