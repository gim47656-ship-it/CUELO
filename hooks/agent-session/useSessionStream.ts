import { useCallback } from "react";
import type { AgentMessage, ExtensionUiRequest, SubagentSnapshot } from "@/lib/types";
import { normalizeToolCalls } from "@/lib/normalize";
import type { GoalStatusInfo } from "@/lib/omp-types";
import type { TodoPhase } from "@/lib/todo-state";
import { clearToolProgress, setToolProgress, toolProgressKey } from "@/hooks/useToolProgress";
import { userMessageDeliveryKind, userMessageImageCount, userMessageText } from "@/lib/answer-status/delivery";
import { answerOutcome } from "@/lib/run-outcome";
import { mergeSubagentSnapshot, mergeSubagentSnapshots } from "@/lib/subagent-snapshots";
import { withLocalCommandOutputs } from "@/lib/transcript-plan";
import type { AgentEvent, AgentStateResponse, ThinkingLevelOption } from "./types";
import { normalizeQueuedMessages, readCompactResult, registerRestoredToolProgress, releaseToolProgress } from "./helpers";
import { userMessageKey, mergeSessionSnapshotEvent } from "./session-snapshot";
import { beginSessionLoad } from "./session-load-guard";
import type { SessionStateApi } from "./useSessionState";
import type { SessionLoadingApi } from "./useSessionLoading";
import type { SessionOverlaysApi } from "./useSessionOverlays";
import type { SessionTransportApi } from "./useSessionTransport";

export function useSessionStream(ctx: SessionStateApi & SessionLoadingApi & SessionOverlaysApi & SessionTransportApi) {
  const {
    setCompactedWork, dispatch, setAgentRunning, setThinkingLevel, setEffectiveThinkingLevel, setRetryInfo,
    setContextUsage, setSystemPrompt, setIsCompacting, setCompactError, setCompactResult, setCompaction,
    compactionReasonRef, setAgentPhase, setInboxQuestions, extensionDialogIdRef, deferredExtensionDialogRef,
    statusEventSeqRef, setExtensionStatuses, setExtensionWidgets, setQueuedMessages, setSubagents, dispatchDelivery,
    sessionIdRef, sessionGenRef, sessionSnapshotEntryIdRef, messagesRef, entryIdsRef, localCommandOutputsRef,
    run, liveToolKeysRef,
    completionOutcomeRef, completionAssistantRef, handleAgentEventRef, setGoalStatus, liveThinkingSessionRef,
    thinkingEventSeqRef, optimisticUserMessageKeyRef, todoSeqRef, applyTodoChange,
    applyTodoSnapshot, updateMessages, updateEntryIds, loadSession, clearExtensionDialog, addNotice,
    handleExtensionUiRequest, cancelEventStreamGrace, settleUiStage, resetCompletion, notifyAgentEnd,
    scheduleEventStreamClose, refreshContextUsage,
  } = ctx;

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    switch (event.type) {
      case "connected": {
        // Answers may have been missed while the stream was down. One received before that is no longer known to be the last.
        if (event.streaming || completionOutcomeRef.current === "completed") completionOutcomeRef.current = "unknown";
        if (event.sessionId === sessionIdRef.current && sessionIdRef.current && Array.isArray(event.pendingToolCalls)) {
          for (const effect of run.step("connected", Boolean(event.streaming))) {
            switch (effect) {
              case "cancelGrace": cancelEventStreamGrace(); break;
              case "resetAnswer": resetCompletion(); break;
              case "showRunning": setAgentRunning(true); break;
              case "restoreTools":
                releaseToolProgress(liveToolKeysRef.current);
                registerRestoredToolProgress(liveToolKeysRef.current, sessionIdRef.current, event.pendingToolCalls);
                break;
              case "start": dispatch({ type: "start" }); setAgentPhase({ kind: "waiting_model" }); break;
            }
          }
        }
        const pending = event.pendingExtensionUiIds;
        const id = extensionDialogIdRef.current;
        if (Array.isArray(pending)) {
          setInboxQuestions(current => current.some(q => !pending.includes(q.id)) ? current.filter(q => pending.includes(q.id)) : current);
          const deferred = deferredExtensionDialogRef.current;
          if (deferred && !pending.includes(deferred.id)) deferredExtensionDialogRef.current = null;
          if (id !== null && !pending.includes(id)) clearExtensionDialog(id);
        }
        break;
      }
      case "extension_ui_closed":
        if (typeof event.id === "string") clearExtensionDialog(event.id);
        break;
      case "session_snapshot": {
        const merged = mergeSessionSnapshotEvent(
          event,
          sessionIdRef.current,
          sessionSnapshotEntryIdRef.current,
          messagesRef.current,
          entryIdsRef.current,
        );
        if (!merged) break;
        sessionSnapshotEntryIdRef.current = merged.entryId;
        const transcript = withLocalCommandOutputs(
          merged.messages,
          merged.entryIds,
          localCommandOutputsRef.current.sessionId === sessionIdRef.current ? localCommandOutputsRef.current.outputs : [],
        );
        updateMessages(transcript.messages);
        updateEntryIds(transcript.entryIds);
        setCompactedWork(merged.compactedWork);
        break;
      }
      case "agent_start":
      case "agent_end":
      case "agent_settled":
      case "prompt_done": {
        const sid = sessionIdRef.current;
        let reload: Promise<unknown> | undefined;
        const effects = run.step(event.type, event.type === "agent_end" && event.isTerminal === true);
        if (effects.includes("endSegment")) {
          setAgentPhase(null);
          releaseToolProgress(liveToolKeysRef.current);
          setRetryInfo(null);
          dispatch({ type: "end" });
          if (sid) {
            const load = beginSessionLoad(sessionIdRef, sessionGenRef, sid);
            reload = loadSession(sid);
            const stateToken = todoSeqRef.current;
            const statusSeq = statusEventSeqRef.current;
            fetch(`/api/agent/${encodeURIComponent(sid)}`)
              .then((r) => r.json())
              .then((d: { state?: AgentStateResponse }) => {
                if (!load.isCurrent()) return;
                if (d.state?.contextUsage !== undefined) setContextUsage(d.state.contextUsage ?? null);
                if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
                if (statusSeq === statusEventSeqRef.current && d.state?.extensionStatuses !== undefined) setExtensionStatuses(d.state.extensionStatuses ?? []);
                if (d.state?.extensionWidgets !== undefined) setExtensionWidgets(d.state.extensionWidgets ?? []);
                if (d.state?.subagents !== undefined) setSubagents((current) => mergeSubagentSnapshots(current, d.state?.subagents ?? []));
                applyTodoSnapshot(sid, d.state?.todoPhases, stateToken);
                if (d.state?.goal !== undefined) setGoalStatus(d.state.goal ?? null);
                // An aborted turn may leave messages queued for the next turn.
                setQueuedMessages(normalizeQueuedMessages(d.state?.queuedMessages));
              })
              .catch(() => {});
          }
        }
        for (const effect of effects) {
          switch (effect) {
            case "cancelGrace": cancelEventStreamGrace(); break;
            case "resetAnswer": resetCompletion(); break;
            case "showRunning": setAgentRunning(true); break;
            case "start": setAgentPhase({ kind: "waiting_model" }); dispatch({ type: "start" }); break;
            case "clearEcho": optimisticUserMessageKeyRef.current = null; break;
            case "settle": settleUiStage(); break;
            case "clearCompaction": setIsCompacting(false); break;
            case "reload": if (sid) reload = loadSession(sid); break;
            case "notify": notifyAgentEnd(reload); break;
            case "scheduleClose": if (sid) scheduleEventStreamClose(sid); break;
          }
        }
        break;
      }
      case "goal_status":
        setGoalStatus((event.status as GoalStatusInfo | null | undefined) ?? null);
        break;
      case "prompt_error":
        // An input rejected while its run goes on is reported, but the run's own ending still decides the outcome.
        if (event.runContinues !== true) completionOutcomeRef.current = "failed";
        addNotice({ type: "error", message: (event.errorMessage as string | undefined) ?? "Command failed" });
        break;
      case "extension_error":
        // An extension that breaks around an answer, or between the steps of a run, does not decide it. A command that breaks leaves no answer.
        if (completionOutcomeRef.current === "unknown" && !completionAssistantRef.current) completionOutcomeRef.current = "failed";
        addNotice({
          type: "error",
          message: (event.error as string | undefined) ?? "Extension command failed",
        });
        break;
      case "message_start":
      case "message_update": {
        const msg = event.message as Partial<AgentMessage> | undefined;
        if (!run.step("update", msg?.role === "assistant").length) break;
        completionOutcomeRef.current = "unknown";
        dispatch({ type: "update", message: normalizeToolCalls(msg as AgentMessage) });
        setAgentPhase(null);
        break;
      }
      case "message_end": {
        if (!run.step("message_end").length) break;
        const completed = event.message as AgentMessage | undefined;
        if (completed?.role === "assistant") {
          completionAssistantRef.current = {
            provider: completed.provider,
            ...(completed.model ? { model: completed.model } : {}),
            ...(completed.credentialId !== undefined ? { credentialId: completed.credentialId } : {}),
          };
          completionOutcomeRef.current = answerOutcome(completed);
        }
        if (completed && completed.role === "user") {
          // The run goes on to answer this input.
          completionOutcomeRef.current = "unknown";
          // Delivered steering/follow-up messages surface here as user
          // messages. The run's initial prompt also emits one, but handleSend
          // already appended it optimistically. Consume only the still-adjacent
          // optimistic bubble; later same-text queue deliveries must render.
          const delivered = normalizeToolCalls(completed);
          const deliveredKey = userMessageKey(delivered);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          updateMessages((prev) => {
            const last = prev[prev.length - 1];
            if (optimisticKey && last?.role === "user" && userMessageKey(last) === optimisticKey) {
              return optimisticKey === deliveredKey
                ? prev
                : [...prev.slice(0, -1), delivered];
            }
            return [...prev, delivered];
          });
          // 큐로 보낸 글이 대화 기록에 들어간 관측. optimisticKey가 남아 있는 동안 오는 첫 user 이벤트는 이번 실행을
          // 시작한 prompt다(omp가 initialMessages를 먼저 기록). omp가 이미지를 다시 인코딩하면 키가 달라질 수 있으므로,
          // 키를 비교하지 않고 이 이벤트를 아예 큐 전달 근거에서 뺀다.
          if (!optimisticKey) {
            dispatchDelivery({
              type: "user-message",
              kind: userMessageDeliveryKind(delivered),
              text: userMessageText(delivered),
              images: userMessageImageCount(delivered),
            });
          }
        } else if (completed) {
          updateMessages((prev) => [...prev, normalizeToolCalls(completed)]);
        }
        const sid = sessionIdRef.current;
        if (sid) void refreshContextUsage(sid);
        dispatch({ type: "reset" });
        // 병렬 도구는 끝난 순서대로 결과 메시지가 온다. 결과 하나가 아직 도는 다른 호출을 실행 목록에서 지우지 않게 한다.
        setAgentPhase((prev) => (completed?.role === "toolResult" && prev?.kind === "running_tools" ? prev : { kind: "waiting_model" }));
        break;
      }
      case "thinking_level_changed": {
        // 코어가 실제 강도(Auto 해석 포함)를 바꿀 때마다 온다. `configured`는 Auto일 때만 실리고, 없으면 수동 선택이 곧 실제 값이다.
        const sid = sessionIdRef.current;
        const level = event.thinkingLevel as string | undefined;
        if (sid && level !== undefined) {
          liveThinkingSessionRef.current = sid;
          thinkingEventSeqRef.current += 1;
          setThinkingLevel(((event.configured as string | undefined) ?? level) as ThinkingLevelOption);
          setEffectiveThinkingLevel(level);
        }
        break;
      }
      case "todo_changed": {
        // The harness reports every tracker change here, including the ones no tool call makes
        // (a `/todo` edit, `set_todos`, the completion a finished subagent triggers) - the live
        // path for this strip, with the transcript kept only as the fallback.
        applyTodoChange(sessionIdRef.current, event.phases as TodoPhase[] | undefined);
        break;
      }
      case "tool_execution_start": {
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        const args = event.args as unknown;
        const progressKey = toolProgressKey(sessionIdRef.current, id);
        if (progressKey) liveToolKeysRef.current.add(progressKey);
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name, args });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        // 서버가 한 줄로 줄인 진행(app/api/agent/[id]/events). 끝난 뒤 늦게 온 갱신은 붙이지 않는다.
        const progressKey = toolProgressKey(sessionIdRef.current, typeof event.toolCallId === "string" ? event.toolCallId : null);
        if (progressKey && liveToolKeysRef.current.has(progressKey) && typeof event.text === "string") setToolProgress(progressKey, event.text);
        break;
      }
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        const progressKey = toolProgressKey(sessionIdRef.current, id);
        if (progressKey && liveToolKeysRef.current.delete(progressKey)) clearToolProgress([progressKey]);
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "subagent_lifecycle": {
        const payload = event.payload as {
          id?: string;
          index?: number;
          agent?: string;
          agentSource?: SubagentSnapshot["agentSource"];
          description?: string;
          status?: "started" | "completed" | "failed" | "aborted";
          sessionFile?: string;
          parentToolCallId?: string;
        } | undefined;
        if (!payload?.id) break;
        if (payload.status !== "started") {
          const terminalStatus: SubagentSnapshot["status"] = payload.status === "failed"
            ? "failed"
            : payload.status === "aborted"
              ? "aborted"
              : "completed";
          setSubagents((current) => {
            const previous = current.find((subagent) => subagent.id === payload.id);
            const finished: SubagentSnapshot = {
              id: payload.id!,
              index: payload.index ?? previous?.index ?? 0,
              agent: payload.agent ?? previous?.agent ?? payload.id!,
              agentSource: payload.agentSource ?? previous?.agentSource ?? "bundled",
              description: payload.description ?? previous?.description,
              status: terminalStatus,
              task: previous?.task,
              assignment: previous?.assignment,
              sessionFile: payload.sessionFile ?? previous?.sessionFile,
              parentToolCallId: payload.parentToolCallId ?? previous?.parentToolCallId,
              lastUpdate: Date.now(),
              progress: previous?.progress ? { ...previous.progress, status: terminalStatus } : undefined,
            };
            return mergeSubagentSnapshots(current, [finished]);
          });
          break;
        }
        const started: SubagentSnapshot = {
          id: payload.id,
          index: payload.index ?? 0,
          agent: payload.agent ?? payload.id,
          agentSource: payload.agentSource ?? "bundled",
          description: payload.description,
          status: "running",
          sessionFile: payload.sessionFile,
          parentToolCallId: payload.parentToolCallId,
          lastUpdate: Date.now(),
        };
        setSubagents((previous) => mergeSubagentSnapshots(previous, [started]));
        break;
      }
      case "subagent_progress": {
        const payload = event.payload as {
          index?: number;
          agent?: string;
          agentSource?: SubagentSnapshot["agentSource"];
          task?: string;
          assignment?: string;
          sessionFile?: string;
          parentToolCallId?: string;
          progress?: SubagentSnapshot["progress"];
        } | undefined;
        if (!payload?.progress) break;
        const progress = payload.progress;
        const snapshot: SubagentSnapshot = {
          id: progress.id,
          index: payload.index ?? progress.index,
          agent: payload.agent ?? progress.agent,
          agentSource: payload.agentSource ?? "bundled",
          description: progress.description,
          status: progress.status,
          task: payload.task ?? progress.task,
          assignment: payload.assignment ?? progress.assignment,
          sessionFile: payload.sessionFile,
          parentToolCallId: payload.parentToolCallId,
          lastUpdate: Date.now(),
          progress,
        };
        setSubagents((previous) => {
          // The active list is already sorted by index and id. A progress tick normally changes neither.
          const at = previous.findIndex((item) => item.id === snapshot.id);
          const current = previous[at];
          if (current?.status === "running" && snapshot.status === "running") {
            const updated = mergeSubagentSnapshot(current, snapshot);
            if (updated.index === current.index) {
              const next = previous.slice();
              next[at] = updated;
              return next;
            }
          }
          return mergeSubagentSnapshots(previous, [snapshot]);
        });
        break;
      }
      case "queue_update":
        setQueuedMessages({
          steering: [...((event.steering as string[] | undefined) ?? [])],
          followUp: [...((event.followUp as string[] | undefined) ?? [])],
        });
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage: event.errorMessage as string | undefined });
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "auto_compaction_start":
      case "compaction_start":
        // `auto_compaction_start` names its trigger; a bare `compaction_start` may not.
        if (typeof event.reason === "string") {
          compactionReasonRef.current = event.reason;
          const reason = event.reason;
          setCompaction((current) => (current ? { ...current, reason } : current));
        }
        setIsCompacting(true);
        setCompactError(null);
        setCompactResult(null);
        break;
      case "auto_compaction_end":
      case "compaction_end":
        setIsCompacting(false);
        if (event.errorMessage) {
          setCompactError(event.errorMessage as string);
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, (event.reason as string | undefined) ?? "auto"));
          const sid = sessionIdRef.current;
          if (sid) {
            void loadSession(sid);
            void refreshContextUsage(sid);
          }
        }
        break;
      case "extension_ui_request":
        handleExtensionUiRequest(event as ExtensionUiRequest, event.replayed === true);
        break;
    }
  }, [addNotice, applyTodoChange, applyTodoSnapshot, cancelEventStreamGrace, clearExtensionDialog, handleExtensionUiRequest, loadSession, notifyAgentEnd, refreshContextUsage, resetCompletion, scheduleEventStreamClose, settleUiStage, updateEntryIds, updateMessages, run, compactionReasonRef, completionAssistantRef, completionOutcomeRef, deferredExtensionDialogRef, dispatch, dispatchDelivery, entryIdsRef, extensionDialogIdRef, liveThinkingSessionRef, liveToolKeysRef, localCommandOutputsRef, messagesRef, optimisticUserMessageKeyRef, sessionIdRef, sessionGenRef, sessionSnapshotEntryIdRef, setAgentPhase, setAgentRunning, setCompactError, setCompactResult, setCompactedWork, setCompaction, setContextUsage, setEffectiveThinkingLevel, statusEventSeqRef, setExtensionStatuses, setExtensionWidgets, setGoalStatus, setInboxQuestions, setIsCompacting, setQueuedMessages, setRetryInfo, setSubagents, setSystemPrompt, setThinkingLevel, thinkingEventSeqRef, todoSeqRef]);
  handleAgentEventRef.current = handleAgentEvent;
}
