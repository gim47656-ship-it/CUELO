import { useCallback } from "react";
import type { AgentMessage } from "@/lib/types";
import { AgentCommandError, isPromptRejectedError, sendAgentCommand } from "@/lib/agent-client";
import type { RestoredQueuedMessage } from "@/lib/omp-types";
import { composeDocumentPrompt, type AttachedDocument } from "@/lib/document-attachments";
import { mergeRestoredQueuedMessages, insertDraftIfEmpty, restoreDraftSubmission, type ChatDraftImage, type SubmissionOutcome } from "@/lib/draft-store";
import { stripSuperModeHeader } from "@/lib/harness-contracts/super-mode";
import type { QueuedMessages, AttachedImage } from "./types";
import { toDraftImages } from "./helpers";
import { userMessageKey } from "./session-snapshot";
import type { SessionStateApi } from "./useSessionState";
import type { SessionLoadingApi } from "./useSessionLoading";
import type { SessionOverlaysApi } from "./useSessionOverlays";
import type { SessionTransportApi } from "./useSessionTransport";

export function useSessionControls(ctx: SessionStateApi & SessionLoadingApi & SessionOverlaysApi & SessionTransportApi) {
  const {
    session, newSessionCwd, onSessionForked, isNew, setActiveLeafId, dispatch, setAgentRunning,
    setBashRunning, setPendingBash, setForkingEntryId, setPendingModel, setAgentPhase, setQueuedMessages,
    dispatchDelivery, nextDeliveryIdRef, sessionIdRef, agentRunningRef, rpcPromptPendingRef, newSessionPromotedRef,
    completionOutcomeRef, bashRunningRef, executeBashRef, setAutoFollowRef, newSessionModelOverrideRef,
    promptRunIdRef, optimisticUserMessageKeyRef, modelSwitchPendingRef, updateMessages, opts, loadSession,
    loadContext, promoteNewSession, ensureNewSession, syncNewSessionModel, addNotice, cancelEventStreamGrace,
    closeEvents, ensureEventsConnected, resetCompletion, waitForPromptSettlement,
  } = ctx;

  /**
   * The draft of this conversation, decided when a failure arrives: a new chat keeps its
   * `new:<cwd>` draft until it is promoted, even once it has an id.
   */
  const unsentDraftKey = useCallback((sid: string | null) => session?.id
    ?? (isNew && newSessionCwd && !newSessionPromotedRef.current ? `new:${newSessionCwd}` : sid ?? undefined),
  [session, isNew, newSessionCwd, newSessionPromotedRef]);

  const restoreUnsent = useCallback((
    sid: string | null,
    text: string,
    images?: ChatDraftImage[],
    documents?: AttachedDocument[],
  ) => {
    const key = unsentDraftKey(sid);
    const composer = opts.chatInputRef?.current;
    if (composer) composer.restoreSubmission?.(text, images, documents, key);
    else if (key) restoreDraftSubmission(key, stripSuperModeHeader(text).text, images, documents);
  }, [unsentDraftKey, opts.chatInputRef]);

  const handleSend = useCallback(async (
    message: string,
    images?: AttachedImage[],
    documents?: AttachedDocument[],
  ): Promise<SubmissionOutcome> => {
    const trimmedMessage = message.trim();
    // Outcomes tell the composer when the attachments it handed over stop needing its
    // protection: only a confirmed acceptance or a restore into a draft releases them.
    if (!trimmedMessage && !images?.length && !documents?.length) return "returned";
    // 프리셋/모델 전환이 진행 중이면 전송하지 않는다 — 새 대화의 생성 body가 바뀌는 중간
    // 선택을 실어 보내지 않게 한다(진행 중인 전환은 끝나면 다시 누를 수 있다).
    if (agentRunningRef.current || bashRunningRef.current || modelSwitchPendingRef.current) return "unknown";
    const promptMessage = composeDocumentPrompt(message, documents ?? []);
    const isSlashCommandPrompt = !images?.length && !documents?.length && trimmedMessage.startsWith("/");

    const isBashCommand = !images?.length && !documents?.length && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) return "unknown";
      await executeBashRef.current?.(bashCmd, isExcluded);
      return "accepted";
    }

    resetCompletion();
    const promptRunId = promptRunIdRef.current + 1;
    cancelEventStreamGrace();
    rpcPromptPendingRef.current = true;

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(promptMessage.trim() ? [{ type: "text" as const, text: promptMessage }] : []), ...imageBlocks]
        : promptMessage,
      timestamp: Date.now(),
    };
    updateMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    setAgentRunning(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    dispatch({ type: "start" });
    setAutoFollowRef.current(true);

    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    let sentSessionId: string | null = null;
    let promptRequestStarted = false;
    let outcome: SubmissionOutcome = "unknown";
    try {
      if (isNew && newSessionCwd) {
        // 상한 적용이 남은 세션이면 여기서 다시 건다. 실패하면 prompt는 나가지 않는다.
        const sid = await ensureNewSession();

        if (sid) {
          sentSessionId = sid;
          // 고른 모델이 세션에 걸린 것을 확인한 뒤에만 prompt를 보낸다. 못 걸면 prompt는 나가지 않는다.
          await syncNewSessionModel(sid);
          const selectedModel = newSessionModelOverrideRef.current;
          if (selectedModel) setPendingModel(selectedModel);
          await ensureEventsConnected(sid);
          promptRequestStarted = true;
          await sendAgentCommand(sid, {
            type: "prompt",
            message: promptMessage,
            ...(piImages?.length ? { images: piImages } : {}),
          });
          promoteNewSession(1, message);
          outcome = "accepted";
        }
      } else if (session) {
        sentSessionId = session.id;
        await ensureEventsConnected(session.id);
        promptRequestStarted = true;
        await sendAgentCommand(session.id, {
          type: "prompt",
          message: promptMessage,
          ...(piImages?.length ? { images: piImages } : {}),
        });
        outcome = "accepted";
      }
      if (isSlashCommandPrompt && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
      return outcome;
    } catch (e) {
      console.error("Failed to send message:", e);
      const maintenanceRejected = e instanceof AgentCommandError
        && e.code === "update_draining"
        && e.accepted === false;
      const definitivelyRejected = !promptRequestStarted || isPromptRejectedError(e) || maintenanceRejected;
      // A transport/proxy failure after dispatch is ambiguous: the server may
      // have accepted the prompt before the response was lost. Keep SSE alive
      // until server state confirms the run is idle.
      if (!definitivelyRejected && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
        return "unknown";
      }
      rpcPromptPendingRef.current = false;
      agentRunningRef.current = false;
      closeEvents();
      const optimisticKey = optimisticUserMessageKeyRef.current;
      if (optimisticKey) {
        updateMessages((prev) => {
          const last = prev[prev.length - 1];
          return last?.role === "user" && userMessageKey(last) === optimisticKey
            ? prev.slice(0, -1)
            : prev;
        });
      }
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      // The prompt never reached the agent, so restore the user's text and
      // attachments into the input instead of losing them. restoreSubmission
      // avoids clobbering anything typed since.
      restoreUnsent(
        sentSessionId,
        message,
        toDraftImages(images),
        documents,
      );
      optimisticUserMessageKeyRef.current = null;
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
      return "returned";
    }
  }, [isNew, newSessionCwd, session, ensureNewSession, syncNewSessionModel, ensureEventsConnected, promoteNewSession, waitForPromptSettlement, addNotice, cancelEventStreamGrace, closeEvents, restoreUnsent, resetCompletion, updateMessages, agentRunningRef, bashRunningRef, dispatch, executeBashRef, modelSwitchPendingRef, newSessionModelOverrideRef, optimisticUserMessageKeyRef, promptRunIdRef, rpcPromptPendingRef, setAgentPhase, setAgentRunning, setAutoFollowRef, setPendingModel]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    setAutoFollowRef.current(true);
    setPendingBash({ command, excludeFromContext, startedAt: Date.now() });
    setBashRunning(true);
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      await sendAgentCommand(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      await loadSession(sid);
      promoteNewSession(1, inputText);
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      const key = unsentDraftKey(sessionIdRef.current);
      const composer = opts.chatInputRef?.current;
      if (composer) composer.insertIfEmpty(inputText, key);
      else if (key) insertDraftIfEmpty(key, inputText);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, ensureNewSession, loadSession, opts.chatInputRef, unsentDraftKey, promoteNewSession, session, agentRunningRef, bashRunningRef, sessionIdRef, setAutoFollowRef, setBashRunning, setPendingBash]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (bashRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
      }
      return;
    }
    try {
      await sendAgentCommand(sid, { type: "abort" });
      completionOutcomeRef.current = "aborted";
    } catch (e) {
      console.error("Failed to abort:", e);
    }
  }, [bashRunningRef, completionOutcomeRef, sessionIdRef]);

  /**
   * Fork a new session from an explicit transcript entry, or from the latest
   * persisted user entry when invoked through `/fork`.
   */
  const handleFork = useCallback(async (
    entryId?: string,
  ): Promise<{ forked: boolean; error?: string }> => {
    if (bashRunningRef.current) return { forked: false, error: "Cannot fork while a shell command is running" };
    const sid = sessionIdRef.current;
    if (!sid) return { forked: false, error: "No active session to fork" };
    setForkingEntryId(entryId ?? null);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork",
        ...(entryId ? { entryId } : {}),
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        onSessionForked?.(newSessionId);
        return { forked: true };
      }
      return { forked: false, error: "Fork was cancelled" };
    } catch (e) {
      console.error("Fork failed:", e);
      return { forked: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      setForkingEntryId(null);
    }
  }, [onSessionForked, bashRunningRef, sessionIdRef, setForkingEntryId]);

  const handleNavigate = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    sendAgentCommand(sid, { type: "navigate_tree", targetId: entryId }).catch(() => {});
    setActiveLeafId(entryId);
    await loadContext(sid, entryId);
  }, [loadContext, bashRunningRef, sessionIdRef, setActiveLeafId]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (bashRunningRef.current) return;
    setActiveLeafId(leafId);
    const sid = sessionIdRef.current;
    if (!sid) return;
    await loadContext(sid, leafId);
    if (leafId) {
      sendAgentCommand(sid, { type: "navigate_tree", targetId: leafId }).catch(() => {});
    }
  }, [loadContext, bashRunningRef, sessionIdRef, setActiveLeafId]);

  // Queued (undelivered) messages live in the queue panel only; the chat gets
  // the real user message when pi delivers it (user message_end event). An
  // optimistic chat bubble here would duplicate the queue panel and turn into
  // a ghost message if the queue is recalled.
  const handleSteer = useCallback(async (
    message: string,
    images?: AttachedImage[],
    documents?: AttachedDocument[],
  ): Promise<SubmissionOutcome> => {
    const sid = sessionIdRef.current;
    if (!sid) {
      addNotice({ type: "error", message: "The session is not ready yet, so the message was returned to the composer." });
      restoreUnsent(
        null,
        message,
        toDraftImages(images),
        documents,
      );
      return "returned";
    }
    const promptMessage = composeDocumentPrompt(message, documents ?? []);
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    const deliveryId = ++nextDeliveryIdRef.current;
    dispatchDelivery({ type: "submit", id: deliveryId, kind: "steer", text: promptMessage, images: piImages?.length ?? 0 });
    try {
      await sendAgentCommand(sid, {
        type: "steer",
        message: promptMessage,
        ...(piImages?.length ? { images: piImages } : {}),
      });
      dispatchDelivery({ type: "ack", id: deliveryId });
      return "accepted";
    } catch (e) {
      dispatchDelivery({ type: "fail", id: deliveryId });
      console.error("Failed to steer:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      restoreUnsent(
        sid,
        message,
        toDraftImages(images),
        documents,
      );
      return "returned";
    }
  }, [addNotice, restoreUnsent, dispatchDelivery, nextDeliveryIdRef, sessionIdRef]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
    documents?: AttachedDocument[],
  ): Promise<SubmissionOutcome> => {
    const sid = sessionIdRef.current;
    if (!sid) {
      addNotice({ type: "error", message: "The session is not ready yet, so the message was returned to the composer." });
      restoreUnsent(
        null,
        message,
        toDraftImages(images),
        documents,
      );
      return "returned";
    }
    const promptMessage = composeDocumentPrompt(message, documents ?? []);
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    const deliveryId = ++nextDeliveryIdRef.current;
    dispatchDelivery({ type: "submit", id: deliveryId, kind: behavior, text: promptMessage, images: piImages?.length ?? 0 });
    try {
      await sendAgentCommand(sid, {
        type: "prompt",
        message: promptMessage,
        streamingBehavior: behavior,
        ...(piImages?.length ? { images: piImages } : {}),
      });
      dispatchDelivery({ type: "ack", id: deliveryId });
      return "accepted";
    } catch (e) {
      dispatchDelivery({ type: "fail", id: deliveryId });
      console.error("Failed to queue prompt:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      restoreUnsent(
        sid,
        message,
        toDraftImages(images),
        documents,
      );
      return "returned";
    }
  }, [addNotice, restoreUnsent, dispatchDelivery, nextDeliveryIdRef, sessionIdRef]);

  const handleFollowUp = useCallback(async (
    message: string,
    images?: AttachedImage[],
    documents?: AttachedDocument[],
  ): Promise<SubmissionOutcome> => {
    const sid = sessionIdRef.current;
    if (!sid) {
      addNotice({ type: "error", message: "The session is not ready yet, so the message was returned to the composer." });
      restoreUnsent(
        null,
        message,
        toDraftImages(images),
        documents,
      );
      return "returned";
    }
    const promptMessage = composeDocumentPrompt(message, documents ?? []);
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    const deliveryId = ++nextDeliveryIdRef.current;
    dispatchDelivery({ type: "submit", id: deliveryId, kind: "followUp", text: promptMessage, images: piImages?.length ?? 0 });
    try {
      await sendAgentCommand(sid, {
        type: "follow_up",
        message: promptMessage,
        ...(piImages?.length ? { images: piImages } : {}),
      });
      dispatchDelivery({ type: "ack", id: deliveryId });
      return "accepted";
    } catch (e) {
      dispatchDelivery({ type: "fail", id: deliveryId });
      console.error("Failed to follow up:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      restoreUnsent(
        sid,
        message,
        toDraftImages(images),
        documents,
      );
      return "returned";
    }
  }, [addNotice, restoreUnsent, dispatchDelivery, nextDeliveryIdRef, sessionIdRef]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, [sessionIdRef]);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{
        steering?: RestoredQueuedMessage[];
        followUp?: RestoredQueuedMessage[];
      }>(sid, { type: "clear_queue" });
      // clearQueue also emits an empty queue_update, but that only reaches us
      // while SSE is connected — clear locally so idle recalls update the UI.
      dispatchDelivery({ type: "withdraw" });
      setQueuedMessages({ steering: [], followUp: [] });
      const recalled = mergeRestoredQueuedMessages([
        ...(result?.steering ?? []),
        ...(result?.followUp ?? []),
      ]);
      restoreUnsent(sid, recalled.text, recalled.images.length ? recalled.images : undefined);
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: "Failed to recall queued messages" });
    }
  }, [restoreUnsent, addNotice, dispatchDelivery, sessionIdRef, setQueuedMessages]);

  const handleRemoveQueuedMessage = useCallback(async (queue: keyof QueuedMessages, text: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ removed?: boolean }>(sid, { type: "remove_queued_message", message: text, queue });
      // Not removed means omp already delivered it; its queue_update settles the list.
      if (!result?.removed) return;
      dispatchDelivery({ type: "withdraw", kind: queue === "steering" ? "steer" : "followUp", text });
      // Same as recall: queue_update only reaches us while SSE is connected.
      setQueuedMessages((current) => {
        // omp는 이미지만 보낸 입력을 큐에 "[Image]"로 보여 주고, 거둠은 보낸 원문("")으로 맞춘다.
        let index = current[queue].indexOf(text);
        if (index < 0 && text.trim() === "") index = current[queue].indexOf("[Image]");
        if (index < 0) return current;
        return { ...current, [queue]: current[queue].filter((_, i) => i !== index) };
      });
    } catch (e) {
      console.error("Failed to remove queued message:", e);
      addNotice({ type: "error", message: "Failed to remove queued message" });
    }
  }, [addNotice, dispatchDelivery, sessionIdRef, setQueuedMessages]);

  return {
    handleSend, handleAbort, handleFork, handleNavigate, handleLeafChange, handleSteer,
    handlePromptWithStreamingBehavior, handleFollowUp, handleAbortCompaction, handleRecallQueue,
    handleRemoveQueuedMessage,
  };
}

export type SessionControlsApi = ReturnType<typeof useSessionControls>;
