"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useSyncedDisplaySettings } from "@/hooks/useDisplaySettings";
import { useI18n } from "@/hooks/useI18n";
import { withCompactedWork } from "@/lib/answer-status/dispatch";
import { splitAssistantBlockRuns } from "@/lib/message-display";
import { attachReplyTranslations } from "@/lib/reply-translation";
import { renderTranscript } from "@/lib/transcript-plan";
import type { ToolResultMessage } from "@/lib/types";
import type { ProcessLogStore } from "../chat-window/process-log-store";
import { useLiveProcessLog } from "../chat-window/useLiveProcessLog";
import { useChannel, type Agent, type SessionChannel } from "./session";

// The same historical partition and streaming merger as the transcript, but
// requested only while inspecting work. Never mount a second SDK consumer.
function LogSource({ state, store, cwd, id }: { state: Agent; store: ProcessLogStore; cwd: string | null; id: string | null }) {
  const { t } = useI18n();
  const { hideThinkingBlock } = useSyncedDisplaySettings(cwd);
  const { messages: raw, entryIds, compactedWork, streamState, agentRunning, bashRunning, pendingBash, agentPhase, modelNames } = state;
  const { streamingMessage, isStreaming } = streamState;
  const liveProcessRuns = useMemo(() => streamingMessage?.role === "assistant"
    ? splitAssistantBlockRuns(streamingMessage, { isStreaming: true, hideThinking: hideThinkingBlock })
      .filter(run => run.kind !== "answer").map(run => run.blocks)
    : [], [streamingMessage, hideThinkingBlock]);
  const publish = useLiveProcessLog({ streamingMessage, liveProcessRuns, pendingBash, agentRunning, agentPhase, bashRunning, t, onProcessLogChange: store.set });
  useEffect(() => {
    const messages = attachReplyTranslations(raw);
    const { process } = renderTranscript(messages, { sessionBusy: agentRunning || bashRunning, isStreaming, hideThinking: hideThinkingBlock });
    const toolResults = new Map<string, ToolResultMessage>();
    for (const message of withCompactedWork(compactedWork?.messages, messages)) {
      if (message.role === "toolResult") toolResults.set(message.toolCallId, message);
    }
    publish({ messages, entryIds, groups: process, modelNames, toolResults, sessionId: id ?? undefined, cwd: cwd ?? undefined });
  }, [agentRunning, bashRunning, compactedWork, cwd, entryIds, hideThinkingBlock, id, isStreaming, modelNames, publish, raw]);
  return null;
}

interface Props {
  source: SessionChannel;
  sessionId: string | null;
  cwd: string | null;
  top: boolean;
  expanded: boolean;
  log?: ProcessLogStore;
  close: () => void;
  render: (agent: Agent | null) => ReactNode;
}

export function StudioDetails({ source, sessionId, cwd, log, render, close, top, expanded }: Props) {
  const snapshot = useChannel(source);
  const state = !sessionId || snapshot?.activeSessionId === sessionId ? snapshot : null;
  const panel = useRef<HTMLDivElement>(null);
  const { t } = useI18n();
  useLayoutEffect(() => {
    if (!top) panel.current?.focus({ preventScroll: true });
  }, [top]);
  return <div className="studio-layer" onPointerDown={event => {
    if (event.target === event.currentTarget) close();
  }} onKeyDown={event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    {state && log && <LogSource state={state} store={log} cwd={cwd} id={sessionId} />}
    {top ? render(state) : <div className="studio-details" data-expanded={expanded} ref={panel} role="dialog"
      aria-modal="true" aria-label={t("inspector.label")} tabIndex={-1}>{render(state)}</div>}
  </div>;
}
