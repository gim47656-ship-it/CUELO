import type { AgentSession, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { observedPromptCacheTier, promptCacheTtlMs, resolvePromptCacheTier } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { localAgentSessions } from "@oh-my-pi/pi-coding-agent/thread/session-directory";
import { keepResumedHead } from "./resumed-head";

export const SENT_TEXT_TYPE = "cuelo-sent-text";

type Context = Pick<ExtensionContext, "model" | "sessionManager">;
type SentText = { key: string; text: string[] };

/** A session id or file can also be open in another runtime. Only bind the local owner. */
export function promptSession(ctx: ExtensionContext): AgentSession | undefined {
  if (ctx.agent.kind !== "main") return;
  for (const session of localAgentSessions()) {
    if (!session.isDisposed && session.sessionManager === ctx.sessionManager) return session;
  }
}

/** Core's test for holding its own base prompt: the current model's newest cached reply is within the cache lifetime. */
function cacheWarm(model: Context["model"], branch: readonly SessionEntry[]): boolean {
  if (!model) return false;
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
 * the new text goes out once the cache is cold or the session forces a head refresh (mode or account change, compaction, reload).
 */
export function sentText(pi: Pick<ExtensionAPI, "on" | "appendEntry">): (ctx: Context, key: string, fresh: string[]) => string[] {
  let holding = true;
  let owner: AgentSession | undefined;
  let resumedAt: number | undefined;
  pi.on("session_start", (_event, ctx) => {
    owner = promptSession(ctx);
    if (owner?.messages.length) resumedAt = keepResumedHead(owner);
  });
  pi.on("session_switch", () => { holding = false; });
  return (ctx, key, fresh) => {
    const session = owner?.sessionManager === ctx.sessionManager ? owner : undefined;
    const branch = session ? session.sessionManager.getBranchView() : ctx.sessionManager.getBranch();
    const last = branch.findLast((entry) =>
      entry.type === "custom" && entry.customType === SENT_TEXT_TYPE && (entry.data as SentText).key === key);
    const sent = last?.type === "custom" ? (last.data as SentText).text : undefined;
    if (sent && (Bun.deepEquals(sent, fresh) ||
      (holding && resumedAt === session?.forcedHeadSeq && cacheWarm(ctx.model, branch)))) return sent;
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
