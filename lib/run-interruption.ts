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
 * - an assistant message without a stop reason, or one that asked for tools
 *   whose results never arrived.
 *
 * A run the user stopped ends with `stopReason: "aborted"` and is not
 * interrupted; an `error` or `length` stop is a finished (failed) turn.
 */
export function isRunInterrupted(messages: readonly (AgentMessage | SdkMessage)[]): boolean {
  let trailingResult = false;
  for (let idx = messages.length - 1; idx >= 0; idx--) {
    const message = messages[idx];
    if (message.role === "user") return true;
    // The SDK can add placeholder results *after* an aborted or failed answer.
    // Their presence is not evidence that those tools should run again.
    if (message.role === "toolResult") {
      trailingResult = true;
      continue;
    }
    if (message.role !== "assistant") continue;
    const outcome = answerOutcome(message);
    return outcome === "unknown" || (trailingResult && outcome === "completed");
  }
  return trailingResult;
}
