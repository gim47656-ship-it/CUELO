import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, BashExecutionMessage } from "@/lib/types";
import { countToolCallBlocks } from "@/lib/message-display";
import { isGroupAnchor } from "@/lib/transcript-plan";
import type { ProcessLogData } from "../workspace/ProcessLogPanel";
import type { AgentPhase, useAgentSession } from "@/hooks/useAgentSession";

function phaseLabel(phase: AgentPhase, t: (key: string, params?: Record<string, string | number>) => string): string | null {
  if (phase?.kind === "running_tools") {
    const names = phase.tools.map((t) => t.name);
    if (names.length === 0) return t("chat.runningTool");
    if (names.length === 1) return t("chat.runningNamedTool", { name: names[0] });
    if (names.length <= 3) return t("chat.runningTools", { names: names.join(", ") });
    return t("chat.runningToolsMore", { names: names.slice(0, 2).join(", "), count: names.length - 2 });
  }
  if (phase?.kind === "waiting_model") return t("chat.waitingModel");
  if (phase?.kind === "running_command") return t("chat.runningCommand");
  return null;
}

type AgentSession = ReturnType<typeof useAgentSession>;

interface LiveProcessLogOptions extends Pick<AgentSession, "agentRunning" | "agentPhase" | "bashRunning" | "pendingBash"> {
  streamingMessage: AgentSession["streamState"]["streamingMessage"];
  liveProcessRuns: AssistantContentBlock[][];
  t: (key: string, params?: Record<string, string | number>) => string;
  onProcessLogChange?: (data: ProcessLogData | null) => void;
}

/** Publishes the work log: the settled one the transcript hands over plus the run in flight. Returns the transcript's hand-over callback. */
export function useLiveProcessLog({ streamingMessage, liveProcessRuns, pendingBash, agentRunning, agentPhase, bashRunning, t, onProcessLogChange }: LiveProcessLogOptions) {
  const [settledLog, setSettledLog] = useState<ProcessLogData | null>(null);
  const publishProcessLog = useCallback((data: ProcessLogData) => {
    setSettledLog(data);
  }, []);
  // The shell command in flight is work log too, exactly like the settled
  // bashExecution message it turns into.
  const pendingBashMessage = useMemo<BashExecutionMessage | null>(
    () => (pendingBash
      ? {
          role: "bashExecution",
          command: pendingBash.command,
          output: "",
          excludeFromContext: pendingBash.excludeFromContext,
        } as BashExecutionMessage
      : null),
    [pendingBash],
  );
  // The phase / running-command line is live run state, so it belongs with the
  // work log rather than as an extra line under the conversation.
  const liveStatus = useMemo(() => {
    const parts = [
      agentRunning && !streamingMessage && agentPhase ? phaseLabel(agentPhase, t) : null,
      bashRunning && !pendingBash ? t("chat.runningCommand") : null,
    ].filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join(" · ") : null;
  }, [agentRunning, streamingMessage, agentPhase, bashRunning, pendingBash, t]);
  // The panel reads the settled work log plus the work in flight, so live
  // thinking, tool calls, shell output and run state stay observable.
  useEffect(() => {
    if (!settledLog) {
      onProcessLogChange?.(null);
      return;
    }
    const liveMessages: AgentMessage[] = [];
    const entries: { idx: number; blocks?: AssistantContentBlock[] }[] = [];
    let toolCallCount = 0;
    if (streamingMessage && liveProcessRuns.length > 0) {
      const idx = settledLog.messages.length + liveMessages.length;
      liveMessages.push(streamingMessage as AssistantMessage);
      for (const blocks of liveProcessRuns) {
        entries.push({ idx, blocks });
        toolCallCount += countToolCallBlocks(blocks);
      }
    }
    if (pendingBashMessage) {
      entries.push({ idx: settledLog.messages.length + liveMessages.length });
      liveMessages.push(pendingBashMessage);
    }
    if (entries.length === 0) {
      onProcessLogChange?.(liveStatus ? { ...settledLog, status: liveStatus } : settledLog);
      return;
    }
    let anchorIdx = -1;
    for (let idx = settledLog.messages.length - 1; idx >= 0; idx--) {
      if (isGroupAnchor(settledLog.messages[idx])) { anchorIdx = idx; break; }
    }
    const groups = settledLog.groups.slice();
    const open = groups.length > 0 ? groups[groups.length - 1] : undefined;
    // The work in flight continues the turn the settled log already opened.
    if (open && open.anchorIdx === anchorIdx) {
      groups[groups.length - 1] = {
        ...open,
        entries: [...open.entries, ...entries],
        messageCount: open.messageCount + entries.length,
        toolCallCount: open.toolCallCount + toolCallCount,
      };
    } else {
      groups.push({ anchorIdx, entries, messageCount: entries.length, toolCallCount });
    }
    onProcessLogChange?.({
      ...settledLog,
      groups,
      messages: [...settledLog.messages, ...liveMessages],
      status: liveStatus,
    });
  }, [settledLog, liveProcessRuns, streamingMessage, pendingBashMessage, liveStatus, onProcessLogChange]);
  // A session that unmounts leaves no work log behind in the panel.
  useEffect(() => () => onProcessLogChange?.(null), [onProcessLogChange]);
  return publishProcessLog;
}
