"use client";

import { useCallback, useRef } from "react";
import type { AgentCompletionResult } from "@/hooks/useAgentSession";
import { firstAskFormQuestion } from "@/lib/ask-form/answers";
import {
  claimExtensionAttentionNotification,
  shouldShowBrowserNotification,
  showBrowserNotification,
} from "@/lib/browser-notifications";
import type { BlockingExtensionUiRequest, SessionInfo } from "@/lib/types";
import type { SetState, Translate } from "./types";

/** What the shell does when the main pane's run ends or asks for the user: refreshes and browser notifications. */
export function useMainRunEvents({
  selectedSession,
  translate,
  handleSelectSession,
  hydrateSelectedSession,
  setRefreshKey,
  setGitRefreshKey,
}: {
  selectedSession: SessionInfo | null;
  translate: Translate;
  handleSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  hydrateSelectedSession: (sessionId: string) => void;
  setRefreshKey: SetState<number>;
  setGitRefreshKey: SetState<number>;
}) {
  const notifiedAttentionRequestIdsRef = useRef(new Set<string>());
  const deliverSessionNotification = useCallback(({
    targetSession,
    title,
    body,
    tag,
  }: {
    targetSession: SessionInfo | null;
    title: string;
    body: string;
    tag?: string;
  }) => {
    if (!("Notification" in window) || Notification.permission !== "granted") return;

    const fire = () => {
      const sessionUrl = targetSession ? `/?session=${encodeURIComponent(targetSession.id)}` : "/";
      void showBrowserNotification({
        title,
        body,
        sessionUrl,
        tag,
        onClick: () => {
          window.focus();
          if (targetSession) handleSelectSession(targetSession);
        },
      });
    };

    fire();
  }, [handleSelectSession]);

  const handleAgentEnd = useCallback((completion: AgentCompletionResult) => {
    setRefreshKey((k) => k + 1);
    setGitRefreshKey((k) => k + 1);
    if (selectedSession) hydrateSelectedSession(selectedSession.id);

    if (completion.outcome !== "completed" || !shouldShowBrowserNotification()) return;
    const targetSession = selectedSession;
    deliverSessionNotification({
      targetSession,
      title: targetSession?.name ?? translate("i18n.sessionComplete"),
      body: translate("i18n.taskFinished"),
    });
  }, [deliverSessionNotification, hydrateSelectedSession, selectedSession, setGitRefreshKey, setRefreshKey, translate]);

  const handleAttentionNeeded = useCallback((request: BlockingExtensionUiRequest) => {
    if (!shouldShowBrowserNotification()) return;
    if (!claimExtensionAttentionNotification(request, notifiedAttentionRequestIdsRef.current)) return;

    deliverSessionNotification({
      targetSession: selectedSession,
      title: translate("i18n.attentionNeeded"),
      body: request.method === "custom"
        ? translate("i18n.extensionInputNeeded")
        : request.method === "ask"
          ? request.questions[0]?.question || translate("i18n.extensionInputNeeded")
          : request.method === "form"
            ? firstAskFormQuestion(request.form) || translate("i18n.extensionInputNeeded")
            : request.title,
      tag: `pi-extension-ui:${request.id}`,
    });
  }, [deliverSessionNotification, selectedSession, translate]);
  return { handleAgentEnd, handleAttentionNeeded };
}
