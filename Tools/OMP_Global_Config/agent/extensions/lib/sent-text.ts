import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { observedPromptCacheTier, promptCacheTtlMs, resolvePromptCacheTier } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";

export const SENT_TEXT_TYPE = "cuelo-sent-text";

type Context = Pick<ExtensionContext, "model" | "sessionManager">;
type SentText = { key: string; text: string[] };

/** Core's test for holding its own base prompt: the current model's newest cached reply is within the cache lifetime. */
function cacheWarm({ model, sessionManager }: Context): boolean {
  if (!model) return false;
  const branch = sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type === "compaction" || entry.type === "reset_boundary") return false;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const reply = entry.message;
    if (reply.provider !== model.provider || reply.model !== model.id || reply.stopReason === "error") continue;
    if (reply.usage.cacheRead + reply.usage.cacheWrite <= 0) continue;
    const tier = observedPromptCacheTier(reply.usage) ?? resolvePromptCacheTier(model, undefined);
    return tier !== undefined && Date.now() < reply.timestamp + promptCacheTtlMs(model, tier);
  }
  return false;
}

/**
 * Keeps the instruction text a running conversation was last sent. A release changes rules and guidance between two of its turns,
 * and sending the new text re-sends the whole conversation and drops the model's earlier reasoning. As with core's own base prompt,
 * the new text goes out once the cache is cold, after a compaction, or on `/reload`. Core may rebuild its own head sooner, for a mode
 * or account change; an extension cannot see that, and this text still waits for one of those three.
 */
export function sentText(pi: Pick<ExtensionAPI, "on" | "appendEntry">): (ctx: Context, key: string, fresh: string[]) => string[] {
  let holding = true;
  pi.on("session_switch", () => { holding = false; });
  return (ctx, key, fresh) => {
    const last = ctx.sessionManager.getBranch().findLast((entry) =>
      entry.type === "custom" && entry.customType === SENT_TEXT_TYPE && (entry.data as SentText).key === key);
    const sent = last?.type === "custom" ? (last.data as SentText).text : undefined;
    if (sent && (Bun.deepEquals(sent, fresh) || (holding && cacheWarm(ctx)))) return sent;
    try {
      pi.appendEntry(SENT_TEXT_TYPE, { key, text: fresh } satisfies SentText);
    } catch (error) {
      // The next turn finds the older text again and must not go back to it.
      holding = false;
      console.warn("[sent-text] Could not record the text this conversation is sent", error);
    }
    return fresh;
  };
}
