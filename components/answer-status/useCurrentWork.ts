import { useMemo } from "react";
import { withCompactedWork } from "@/lib/answer-status/dispatch";
import { collectJobNotices, collectPriorCiHeads, collectTurnBlocks, findRequestStart } from "@/lib/answer-status/turn-summary";
import { deriveWorkFlow } from "@/lib/answer-status/work-flow";
import { isTurnRunning, readRunActivity } from "@/lib/run-status";
import type { AgentMessage, ToolResultMessage } from "@/lib/types";
import type { Agent } from "../studio/session";

const empty: readonly AgentMessage[] = [];

/** Studio and the workspace use the same request boundary, including automatic resumes.
 * Keep tool results and the evidence graph stable across text and thinking deltas. */
export function useCurrentWork(state: Agent | null, cwd?: string, messages: readonly AgentMessage[] = state?.messages ?? empty) {
  const hidden = state?.compactedWork?.messages;
  const workMessages = useMemo(() => withCompactedWork(hidden, messages), [hidden, messages]);
  const toolResultsMap = useMemo(() => {
    const map = new Map<string, ToolResultMessage>();
    for (const msg of workMessages) if (msg.role === "toolResult") map.set(msg.toolCallId, msg);
    return map;
  }, [workMessages]);
  const stripRequest = useMemo(() => {
    const start = findRequestStart(messages, messages.findLastIndex(msg => msg.role === "user"));
    return {
      start,
      blocks: collectTurnBlocks(messages, start + 1, messages.length),
      priorCiHeads: collectPriorCiHeads(messages, toolResultsMap, start + 1),
      jobNotices: collectJobNotices(messages, start + 1, messages.length),
    };
  }, [messages, toolResultsMap]);
  const streaming = state?.streamState.streamingMessage;
  const content = streaming?.role === "assistant" ? streaming.content : undefined;
  const streamingTools = content?.some(block => block.type === "toolCall") ? content : undefined;
  const busy = !!(state?.agentRunning || state?.bashRunning);
  const stripFlow = useMemo(() => {
    const blocks = streamingTools ? [...stripRequest.blocks, ...streamingTools] : stripRequest.blocks;
    return deriveWorkFlow(blocks, toolResultsMap, busy, stripRequest.priorCiHeads, cwd, stripRequest.jobNotices);
  }, [stripRequest, streamingTools, toolResultsMap, busy, cwd]);
  const activeSubagents = state?.subagents.filter(worker => worker.status === "pending" || worker.status === "running").length ?? 0;
  const turnRunning = !!state && isTurnRunning({ agentRunning: state.agentRunning, bashRunning: state.bashRunning, isCompacting: state.isCompacting, activeSubagents });
  const runActivity = state && readRunActivity({
    agentRunning: state.agentRunning, bashRunning: state.bashRunning, isCompacting: state.isCompacting,
    compactionReason: state.compaction?.reason ?? null, questionOpen: state.extensionDialog !== null,
    retrying: state.retryInfo !== null, activeSubagents, phase: state.agentPhase, streaming: content ?? null,
    messages, toolResults: toolResultsMap,
  });
  return { workMessages, toolResultsMap, stripRequest, stripFlow, streamingTools, turnRunning, runActivity };
}
