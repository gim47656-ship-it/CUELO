import { expect, test } from "bun:test";
import { messageStatistics, recordedSessionStats, sessionTokenCounts } from "./session-statistics";
import type { AssistantMessage } from "./types";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const recorded = { input: 10, output: 1, cacheRead: 70, cacheWrite: 4, totalTokens: 85, cost: { ...cost, total: 0.25 } };
const flagged = { ...recorded, input: 30, output: 3, totalTokens: 107, cost, tokensMissing: true };
const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost };
const answer: AssistantMessage = { role: "assistant", provider: "anthropic", model: "sample", content: [] };

test("only reported counts contribute to the transcript, not every response with a usage object", () => {
  const result = messageStatistics([
    { role: "user", content: "query" },
    { ...answer, usage: recorded },
    { ...answer, usage: flagged, content: [{ type: "toolCall", toolName: "read", toolCallId: "a", input: {} }] },
    { role: "toolResult", toolCallId: "a", content: [] },
    { ...answer, usage: empty },
    answer,
  ]);
  expect(result).toEqual({
    userMessages: 1, assistantMessages: 4, toolCalls: 1, toolResults: 1, totalMessages: 6,
    tokens: { input: 10, output: 1, cacheRead: 70, cacheWrite: 4, total: 85 }, tokensMissingCalls: 3, cost: 0.25,
  });
  expect(sessionTokenCounts({ ...messageStatistics([answer]), sessionId: "one" })).toBeNull();
  expect(sessionTokenCounts({ ...messageStatistics([{ role: "user", content: "new" }]), sessionId: "two" })?.total).toBe(0);
});

test("the live SDK report retains additional task usage and does not count its own missing flag twice", () => {
  const stats = {
    sessionId: "live", userMessages: 1, assistantMessages: 3, toolCalls: 1, toolResults: 1, totalMessages: 5,
    tokens: { input: 45, output: 6, cacheRead: 160, cacheWrite: 8, total: 219 }, tokensMissingCalls: 1, cost: 0.5,
  };
  const result = recordedSessionStats(stats, [recorded, flagged, empty].map(usage => ({
    role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "sample", stopReason: "stop", timestamp: 1, usage,
  })));
  expect(result).toMatchObject({
    tokens: { input: 15, output: 3, cacheRead: 90, cacheWrite: 4, total: 112 }, tokensMissingCalls: 2, cost: 0.5,
  });
});
