import type { AgentMessage as SdkMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionStatsInfo } from "./omp-types";
import { hasRecordedTokens } from "./recorded-tokens";
import type { AgentMessage } from "./types";

/** Counts for the visible transcript. A missing token report does not erase the response or its tool calls. */
export function messageStatistics(messages: readonly AgentMessage[]) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0, tokensMissingCalls = 0;
  let userMessages = 0, assistantMessages = 0, toolResults = 0, toolCalls = 0;
  for (const message of messages) {
    if (message.role === "user") userMessages++;
    if (message.role === "toolResult") toolResults++;
    if (message.role !== "assistant") continue;
    assistantMessages++;
    for (const block of message.content) if (block.type === "toolCall") toolCalls++;
    const usage = message.usage;
    cost += usage?.cost?.total ?? 0;
    if (!hasRecordedTokens(usage)) {
      tokensMissingCalls++;
      continue;
    }
    tokens.input += usage.input;
    tokens.output += usage.output;
    tokens.cacheRead += usage.cacheRead;
    tokens.cacheWrite += usage.cacheWrite;
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return { userMessages, assistantMessages, toolCalls, toolResults, totalMessages: messages.length, tokens, tokensMissingCalls, cost };
}

/** `/session` includes task and model calls not present in the rendered messages.
 * Keep those totals and remove only unreported answers the SDK added to them. */
export function recordedSessionStats(stats: SessionStatsInfo, messages: readonly SdkMessage[]): SessionStatsInfo {
  const tokens = { ...stats.tokens };
  let missing = stats.tokensMissingCalls ?? 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const usage = message.usage;
    if (!usage) {
      missing++;
      continue;
    }
    const { input, output, cacheRead, cacheWrite, totalTokens, tokensMissing } = usage;
    if (hasRecordedTokens(usage)) continue;
    // The SDK already includes explicitly flagged reports in tokensMissingCalls.
    if (!tokensMissing) missing++;
    tokens.input -= input;
    tokens.output -= output;
    tokens.cacheRead -= cacheRead;
    tokens.cacheWrite -= cacheWrite;
    tokens.total -= totalTokens;
  }
  return missing ? { ...stats, tokens, tokensMissingCalls: missing } : stats;
}

/** Preserve a genuine empty session. Only an unmeasured total is unknown. */
export function sessionTokenCounts(stats: SessionStatsInfo) {
  return stats.tokensMissingCalls && stats.tokens.total === 0 ? null : stats.tokens;
}
