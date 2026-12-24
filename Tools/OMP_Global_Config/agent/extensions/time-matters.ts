import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { containsMagicKeyword } from "@oh-my-pi/pi-coding-agent/session/magic-keywords";
import { TIME_MATTERS } from "./elapsed-time";

// Opus 5.6 Main gets the sentence Makers already have, after every prompt the user writes (core runs this hook for no other message).
// It is a hidden message of its own, so nothing already sent changes. In the system prompt, or only once per conversation, it saved
// less time (doc/history/2026/12/24-write-line-numbers). The web chat does not draw it (lib/transcript-plan.ts).
// A turn the user asked to think deeply about, with a pinned xhigh/max or "ultrathink", gets no time pressure. This hook runs before
// Auto judges the turn, so an xhigh/max that Auto chose is left over from an earlier turn and does not count.
function deepThinkingRequested(pi: ExtensionAPI, prompt: string, ctx: ExtensionContext): boolean {
  if (containsMagicKeyword(prompt, "ultrathink")) return true;
  const level = pi.getThinkingLevel();
  if (level !== "xhigh" && level !== "max") return false;
  const change = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "thinking_level_change");
  return change?.type !== "thinking_level_change" || change.configured !== "auto";
}

export default function timeMatters(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => {
    if (event.reason !== "prompt" || ctx.agent?.kind !== "main" || ctx.model?.id !== "claude-opus-5-6") return;
    if (deepThinkingRequested(pi, event.prompt, ctx)) return;
    return { message: { customType: "time-matters", content: TIME_MATTERS, display: false, attribution: "agent" } };
  });
}
