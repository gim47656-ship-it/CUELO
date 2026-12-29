import type { AgentMessage as SdkMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentMessage } from "./types";
import { answerOutcome } from "./run-outcome";

/**
 * Whether a saved transcript stops in the middle of a run: the agent was cut
 * off (server or PC went down) instead of finishing or being stopped. Only the
 * conversation roles decide it; notices, shell commands the user ran and other
 * custom records written after a turn are skipped.
 *
 * - a user prompt with nothing after it,
 * - a tool result the model never answered,
 * - an assistant message that does not end the run (`answerOutcome` is
 *   "unknown"): no stop reason, or tools it still had to follow up.
 *
 * A run the user stopped ends with `stopReason: "aborted"` and is not
 * interrupted; an `error` or `length` stop is a finished (failed) turn.
 * Results can follow the answer that ended the run: the SDK adds placeholders
 * after an aborted or failed one, and Cursor's are stored after its answer. A
 * result of a call the completed answer did not make is still unanswered.
 */
export function isRunInterrupted(messages: readonly (AgentMessage | SdkMessage)[]): boolean {
  const trailingResults: string[] = [];
  for (let idx = messages.length - 1; idx >= 0; idx--) {
    const message = messages[idx];
    if (message.role === "user") return true;
    if (message.role === "toolResult") {
      trailingResults.push(message.toolCallId);
      continue;
    }
    if (message.role !== "assistant") continue;
    const outcome = answerOutcome(message);
    if (outcome !== "completed") return outcome === "unknown";
    // SDK messages name a call's id `id`, stored transcript messages `toolCallId`.
    const own = new Set(message.content.map((block) => block.type !== "toolCall" ? undefined : "toolCallId" in block ? block.toolCallId : block.id));
    return trailingResults.some((id) => !own.has(id));
  }
  return trailingResults.length > 0;
}
