"use client";

import { useSessionState } from "./agent-session/useSessionState";
import { useSessionLoading } from "./agent-session/useSessionLoading";
import { useSessionOverlays } from "./agent-session/useSessionOverlays";
import { useSessionTransport } from "./agent-session/useSessionTransport";
import { useSessionStream } from "./agent-session/useSessionStream";
import { useSessionControls } from "./agent-session/useSessionControls";
import { useSessionModelControls } from "./agent-session/useSessionModelControls";
import { useAutoFollow, useAutoFollowEffects } from "./agent-session/useSessionScroll";
import { useSessionLifecycle, useSessionHousekeeping } from "./agent-session/useSessionLifecycle";
import type { UseAgentSessionOptions } from "./agent-session/types";

export type {
  SessionData, QueuedMessages, FastModeState, ExtensionResponseState, NoticeType, NoticeItem, AgentPhase, CompactResultInfo, BuiltinSlashCommandResult, AgentCompletionOutcome, AgentCompletionResult, UseAgentSessionOptions, ThinkingLevelOption, ChatInputHandle, AttachedImage,
} from "./agent-session/types";
export { mergeSessionSnapshotEvent } from "./agent-session/session-snapshot";

/**
 * Composes the session hooks in hooks/agent-session/. Call order is fixed: each hook reads the refs,
 * state and callbacks of the hooks before it, and the effects keep their original run order.
 */
export function useAgentSession(opts: UseAgentSessionOptions) {
  const state = useSessionState(opts);
  const ctx1 = { ...state, ...useSessionLoading(state) };
  const ctx2 = { ...ctx1, ...useSessionOverlays(ctx1) };
  const ctx3 = { ...ctx2, ...useSessionTransport(ctx2) };
  useSessionStream(ctx3);
  const ctx4 = { ...ctx3, ...useSessionControls(ctx3) };
  const ctx5 = { ...ctx4, ...useSessionModelControls(ctx4) };
  const ctx6 = { ...ctx5, ...useAutoFollow(ctx5) };
  useSessionLifecycle(ctx6);
  useAutoFollowEffects(ctx6);
  useSessionHousekeeping(ctx6);
  const {
    isNew, data, setData, loading, error, activeLeafId, setActiveLeafId, messages, setMessages, entryIds,
    compactedWork, streamState, dispatch, agentRunning, setAgentRunning, bashRunning, pendingBash, modelNames,
    modelList, modelError, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, modelRoles,
    newSessionModel, newSessionAccount, toolPreset, thinkingLevel, effectiveThinkingLevel, thinkingCeiling,
    fastModeBusy, retryInfo, contextUsage, systemPrompt, forkingEntryId, setForkingEntryId, modelSwitching,
    isCompacting, compactError, compactResult, compaction, runStateKnown, agentPhase, slashCommands,
    slashCommandsLoading, noticeState, extensionDialog, inboxQuestions, extensionResponse, extensionCustomUi,
    extensionStatuses, extensionWidgets, queuedMessages, subagents, deliveryRows, todoSnapshot, createdSessionId,
    eventSourceRef, sessionIdRef, handleAgentEventRef, autoFollowPaused, goalStatus, messagesEndRef,
    scrollContainerRef, currentModel, displayModel, sessionStats, refreshLiveTranscript, loadTools,
    ensureNewSession, loadSlashCommands, respondToExtensionUi, respondToInbox, sendExtensionCustomInput,
    handleSend, handleAbort, handleFork, handleNavigate, handleSteer, handlePromptWithStreamingBehavior,
    handleFollowUp, handleAbortCompaction, handleRecallQueue, handleRemoveQueuedMessage, handleModelChange,
    handleMainPresetChange, handleRoleModelChange, handleCompact, handleBuiltinSlashCommand,
    handleThinkingLevelChange, fastMode, handleFastModeToggle, handleToolPresetChange, resumeAutoFollow,
    pauseAutoFollow,
  } = ctx6;
  const activeSessionId = opts.session?.id ?? createdSessionId;

  return {
    // State
    data, loading, error, activeLeafId, messages, entryIds, streamState,
    agentRunning, modelNames, modelList, modelError, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, modelRoles, newSessionModel,
    toolPreset: !activeSessionId ? toolPreset : ctx6.observedTools?.sid === activeSessionId ? ctx6.observedTools.preset : "unknown" as const,
    thinkingLevel,
    effectiveThinkingLevel, thinkingCeiling,
    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting, compaction, compactError, compactResult, currentModel, displayModel, modelSwitching, sessionStats,
    runStateKnown,
    slashCommands, slashCommandsLoading, queuedMessages, deliveryRows, subagents,
    // The tracker's own list for the open session, when a state refresh has reported one. It can
    // carry changes no tool record does; the transcript remains the fallback and the newer answer
    // whenever a todo record is what changed last.
    todoPhases: todoSnapshot && todoSnapshot.sid === activeSessionId ? todoSnapshot.phases : null,
    compactedWork,
    notices: noticeState.visible, extensionDialog, extensionResponse, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    inboxQuestions, respondToInbox,
    isAutoModelSelection: isNew && newSessionModel === null,
    agentPhase,
    isNew,
    autoFollowPaused, resumeAutoFollow, pauseAutoFollow,
    goalStatus,
    activeSessionId,
    // Refs
    sessionIdRef, eventSourceRef, messagesEndRef, scrollContainerRef,
    // Actions
    handleSend, handleAbort, handleFork, handleNavigate, handleModelChange, handleRoleModelChange,
    handleMainPresetChange,
    newSessionAccount,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    handleRecallQueue, handleRemoveQueuedMessage,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, fastMode, fastModeBusy, handleFastModeToggle, loadTools, loadSlashCommands, ensureNewSession, refreshLiveTranscript, setActiveLeafId, setData, setMessages,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
