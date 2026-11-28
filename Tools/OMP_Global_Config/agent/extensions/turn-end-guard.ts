import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { onSessionLifecycle } from "./lib/session-identity";

export interface TurnEndNotices {
  ctx: ExtensionContext;
  notices: string[];
}

export default function optionalTurnEndNotices(pi: ExtensionAPI): void {
  let shuttingDown = false;
  onSessionLifecycle(pi, { start: () => { shuttingDown = false; } });
  pi.on("session_shutdown", () => { shuttingDown = true; });
  pi.on("agent_end", (event, ctx) => {
    if (shuttingDown || event.willContinue) return;
    if (event.messages.findLast(message => message.role === "assistant")?.stopReason === "aborted") return;
    const request: TurnEndNotices = { ctx, notices: [] };
    pi.events.emit("cuelo:turn-end-notices", request);
    if (request.notices.length > 0) {
      pi.sendMessage({ customType: "turn-end-guard", content: request.notices.join(" "), display: false, attribution: "agent" }, { deliverAs: "aside" });
    }
  });
}
