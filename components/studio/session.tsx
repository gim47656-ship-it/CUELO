"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAgentSession, type AgentCompletionResult, type UseAgentSessionOptions } from "@/hooks/useAgentSession";
import { useI18n } from "@/hooks/useI18n";
import { useManualCopy } from "./CopySelection";

export type Agent = ReturnType<typeof useAgentSession>;

function cell<T>(initial: T) {
  let value = initial;
  const readers = new Set<() => void>();
  return {
    read: () => value,
    publish(next: T) {
      if (Object.is(value, next)) return;
      value = next;
      for (const read of readers) read();
    },
    subscribe(read: () => void) {
      readers.add(read);
      return () => { readers.delete(read); };
    },
  };
}

// Each pane has exactly one SDK owner. Replacing a renderer never opens a
// second stream, resets an in-flight prompt, or discards pending model state.
function channel(key: number) {
  let pendingModelPicker = false;
  return {
    key, agent: cell<Agent | null>(null), transcript: cell(false),
    requestModelPicker(requested: boolean) { pendingModelPicker = requested; },
    takeModelRequest() {
      const requested = pendingModelPicker;
      pendingModelPicker = false;
      return requested;
    },
  };
}
export type SessionChannel = ReturnType<typeof channel>;

export function usePaneChannels(main: number, other: number | null) {
  const [current, set] = useState(() => ({ primary: channel(main), beside: other === null ? null : channel(other) }));
  if (current.primary.key === main && (current.beside?.key ?? null) === other) return current;
  // Promoting a split pane swaps its role, not its conversation or subscription.
  const forKey = (key: number) => current.primary.key === key ? current.primary
    : current.beside?.key === key ? current.beside : channel(key);
  const next = { primary: forKey(main), beside: other === null ? null : forKey(other) };
  set(next);
  return next;
}

export function useChannel(source: SessionChannel) {
  return useSyncExternalStore(source.agent.subscribe, source.agent.read, source.agent.read);
}

type Options = UseAgentSessionOptions & { playAttention?: () => (() => void) | undefined };

export function useConversation({ playAttention, onAgentEnd, ...options }: Options) {
  const cancelEndToneRef = useRef<(() => void) | undefined>(undefined);
  const handleAgentEnd = useCallback((completion: AgentCompletionResult) => {
    if (completion.outcome !== "aborted") cancelEndToneRef.current = playAttention?.();
    onAgentEnd?.(completion);
  }, [onAgentEnd, playAttention]);
  const { locale } = useI18n();
  const { offer, selection } = useManualCopy(options.session?.id ?? null, locale === "ko");
  const session = useAgentSession({ ...options, onAgentEnd: handleAgentEnd, onCopyBlocked: offer });
  const { agentRunning, activeSessionId, extensionDialog } = session;
  useEffect(() => {
    if (agentRunning) cancelEndToneRef.current?.();
  }, [agentRunning]);
  useEffect(() => () => cancelEndToneRef.current?.(), [activeSessionId]);
  const sounded = useRef<string | null>(null);
  const dialogId = extensionDialog?.id;
  useEffect(() => {
    if (!dialogId || sounded.current === dialogId) return;
    sounded.current = dialogId;
    return playAttention?.();
  }, [dialogId, playAttention]);
  return { state: session, selection };
}

export function SessionOwner({ source, ...options }: Options & { source: SessionChannel }) {
  const { transcript, agent } = source;
  const transcriptMounted = useSyncExternalStore(transcript.subscribe, transcript.read, transcript.read);
  const { state, selection } = useConversation({ ...options, transcriptMounted });
  // Publish only committed snapshots. A suspended or abandoned render must
  // never replace the action callbacks of the conversation on screen.
  useLayoutEffect(() => { agent.publish(state); });
  useLayoutEffect(() => () => agent.publish(null), [agent]);
  return selection;
}
