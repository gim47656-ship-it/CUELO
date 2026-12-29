import { workbench } from "@/lib/native/workbench";
import { useCallback } from "react";
import type { CustomMessage, ExtensionUiRequest } from "@/lib/types";
import { isBlockingExtensionUiRequest } from "@/lib/browser-notifications";
import { stripAnsi } from "@/lib/ansi";
import { sendAgentCommand } from "@/lib/agent-client";
import { COMMAND_OUTPUT_CUSTOM_TYPE, isLocalCommandEntryId, LOCAL_COMMAND_ENTRY_PREFIX, withLocalCommandOutputs } from "@/lib/transcript-plan";
import type { ExtensionUiDialogRequest, ExtensionResponseState, NoticeType, InboxForm } from "./types";
import { createClientId } from "./helpers";
import type { SessionStateApi } from "./useSessionState";
import type { SessionLoadingApi } from "./useSessionLoading";

export function useSessionOverlays(ctx: SessionStateApi & SessionLoadingApi) {
  const {
    onAttentionNeeded, dispatchNotice, setExtensionDialog, setInboxQuestions, extensionDialogIdRef,
    deferredExtensionDialogRef, questionSeqRef, setExtensionResponse, extensionResponseRef, setExtensionCustomUi,
    statusEventSeqRef, setExtensionStatuses, setExtensionWidgets, sessionIdRef, messagesRef, entryIdsRef, localCommandOutputsRef,
    updateMessages, updateEntryIds, opts,
  } = ctx;

  const showExtensionDialog = useCallback((request: ExtensionUiDialogRequest) => {
    extensionDialogIdRef.current = request.id;
    setExtensionDialog(request);
    onAttentionNeeded?.(request);
  }, [onAttentionNeeded, extensionDialogIdRef, setExtensionDialog]);

  const clearExtensionDialog = useCallback((id: string) => {
    setInboxQuestions(current => current.some(q => q.id === id) ? current.filter(q => q.id !== id) : current);
    const deferred = deferredExtensionDialogRef.current;
    const actions = workbench().close_dialog(extensionDialogIdRef.current === id, !!deferred,
      deferred?.id === id, extensionResponseRef.current?.id === id);
    if (actions & 3) deferredExtensionDialogRef.current = null;
    if ((actions & 2) && deferred) showExtensionDialog(deferred);
    if (actions & 4) {
      extensionDialogIdRef.current = null;
      setExtensionDialog(null);
    }
    if (actions & 8) {
      extensionResponseRef.current = null;
      setExtensionResponse(null);
    }
  }, [showExtensionDialog, deferredExtensionDialogRef, extensionDialogIdRef, extensionResponseRef, setExtensionDialog, setExtensionResponse, setInboxQuestions]);

  /** Drops every question the server no longer waits on: one closed while this view was not listening. */
  const reconcileQuestions = useCallback((pending: readonly string[]) => {
    setInboxQuestions(current => current.some(q => !pending.includes(q.id)) ? current.filter(q => pending.includes(q.id)) : current);
    // The deferred one goes first, so closing the shown dialog does not bring it up.
    const deferred = deferredExtensionDialogRef.current;
    if (deferred && !pending.includes(deferred.id)) deferredExtensionDialogRef.current = null;
    const id = extensionDialogIdRef.current;
    if (id !== null && !pending.includes(id)) clearExtensionDialog(id);
  }, [clearExtensionDialog, deferredExtensionDialogRef, extensionDialogIdRef, setInboxQuestions]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    const inFlight = extensionResponseRef.current;
    const sid = sessionIdRef.current;
    const action = workbench().respond(extensionDialogIdRef.current === request.id,
      inFlight?.id === request.id, inFlight?.status === "sending", !!sid);
    if (!action) return;
    const publish = (state: ExtensionResponseState | null) => {
      extensionResponseRef.current = state;
      setExtensionResponse(state);
    };
    if (action === 1 || !sid) {
      publish({ id: request.id, status: "failed", error: "no session" });
      return;
    }
    publish({ id: request.id, status: "sending" });
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
    } catch (e) {
      if (sessionIdRef.current !== sid || extensionDialogIdRef.current !== request.id) return;
      publish({ id: request.id, status: "failed", error: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (sessionIdRef.current === sid) clearExtensionDialog(request.id);
  }, [clearExtensionDialog, extensionDialogIdRef, extensionResponseRef, sessionIdRef, setExtensionResponse]);

  const respondToInbox = useCallback(async (request: InboxForm, response: { value: string } | { cancelled: true }) => {
    const sid = sessionIdRef.current;
    if (!sid) throw new Error("No active session");
    await sendAgentCommand(sid, { type: "extension_ui_response", id: request.id, ...response });
    if (sessionIdRef.current === sid) clearExtensionDialog(request.id);
  }, [clearExtensionDialog, sessionIdRef]);

  const sendExtensionCustomInput = useCallback(async (request: { id: string }, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, [sessionIdRef]);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createClientId(),
        message,
        type: notice.type ?? "info",
      },
    });
  }, [dispatchNotice]);
  const appendCommandOutput = useCallback((text: string) => {
    const content = stripAnsi(text).trim();
    const message: CustomMessage = {
      role: "custom",
      customType: COMMAND_OUTPUT_CUSTOM_TYPE,
      content,
      display: true,
      timestamp: Date.now(),
    };
    const store = localCommandOutputsRef.current;
    const sid = sessionIdRef.current;
    if (store.sessionId !== sid) {
      store.sessionId = sid;
      store.outputs = [];
    }
    // 결과가 나온 시점의 마지막 기록 entry. 그 entry가 없는 branch로는 결과가 따라가지 않는다.
    const tracked = entryIdsRef.current.slice(0, messagesRef.current.length);
    let baseEntryId: string | null = null;
    for (let idx = tracked.length - 1; idx >= 0; idx--) {
      if (isLocalCommandEntryId(tracked[idx])) continue;
      baseEntryId = tracked[idx];
      break;
    }
    store.seq += 1;
    store.outputs.push({ entryId: `${LOCAL_COMMAND_ENTRY_PREFIX}${store.seq}`, baseEntryId, message });
    const transcript = withLocalCommandOutputs(messagesRef.current, entryIdsRef.current, store.outputs);
    updateMessages(transcript.messages);
    updateEntryIds(transcript.entryIds);
  }, [updateMessages, updateEntryIds, entryIdsRef, localCommandOutputsRef, messagesRef, sessionIdRef]);

  const chatInputRef = opts.chatInputRef;
  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest, replayed: boolean) => {
    if (request.method !== "custom" && "closed" in request && request.closed) {
      clearExtensionDialog(request.id);
      return;
    }

    if (request.method === "form" && request.background) {
      questionSeqRef.current += 1;
      setInboxQuestions(current => current.some(q => q.id === request.id) ? current : [...current, request]);
      return;
    }

    if (request.method === "custom" && isBlockingExtensionUiRequest(request)) onAttentionNeeded?.(request);

    switch (request.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
      case "ask":
      case "form":
      case "plan_review": {
        questionSeqRef.current += 1;
        const previousId = extensionDialogIdRef.current;
        const action = workbench().dialog(previousId !== null, previousId === request.id, replayed);
        if (!action) break;
        if (action === 1) {
          deferredExtensionDialogRef.current = request;
          break;
        }
        deferredExtensionDialogRef.current = null;
        if (action === 2 && previousId !== null) clearExtensionDialog(previousId);
        showExtensionDialog(request);
        break;
      }
      case "notify": {
        addNotice({
          id: request.id,
          message: request.message,
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setStatus":
        statusEventSeqRef.current += 1;
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return request.statusText !== undefined
            ? [...rest, { key: request.statusKey, text: request.statusText }]
            : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== request.widgetKey);
          return request.widgetLines
            ? [...rest, {
                key: request.widgetKey,
                lines: request.widgetLines,
                placement: request.widgetPlacement ?? "aboveEditor",
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (request.title) document.title = request.title;
        break;
      case "set_editor_text":
        chatInputRef?.current?.insertText(request.text);
        break;
      case "custom":
        setExtensionCustomUi((current) => {
          if (request.closed) return current?.id === request.id ? null : current;
          return request;
        });
        break;
    }
  }, [addNotice, clearExtensionDialog, onAttentionNeeded, chatInputRef, showExtensionDialog, deferredExtensionDialogRef, extensionDialogIdRef, questionSeqRef, setExtensionCustomUi, statusEventSeqRef, setExtensionStatuses, setExtensionWidgets, setInboxQuestions]);

  return {
    clearExtensionDialog, reconcileQuestions, respondToExtensionUi, respondToInbox, sendExtensionCustomInput, addNotice,
    appendCommandOutput, handleExtensionUiRequest,
  };
}

export type SessionOverlaysApi = ReturnType<typeof useSessionOverlays>;
