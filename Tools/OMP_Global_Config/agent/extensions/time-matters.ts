import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { TIME_MATTERS } from "./elapsed-time";

// Opus 5.6 Main gets the sentence Makers already have, after every prompt the user writes (core runs this hook for no other message).
// It is a hidden message of its own, so nothing already sent changes. In the system prompt, or only once per conversation, it saved
// less time (doc/history/2026/12/24-write-line-numbers). The web chat does not draw it (lib/transcript-plan.ts).
export default function timeMatters(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => {
    if (event.reason !== "prompt" || ctx.agent?.kind !== "main" || ctx.model?.id !== "claude-opus-5-6") return;
    return { message: { customType: "time-matters", content: TIME_MATTERS, display: false, attribution: "agent" } };
  });
}
