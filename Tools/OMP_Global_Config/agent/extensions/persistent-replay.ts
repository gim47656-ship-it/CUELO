import { isPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { supportsCodexPersistent } from "@oh-my-pi/pi-catalog/model-thinking";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { PersistentThinking } from "@oh-my-pi/pi-coding-agent/session/persistent-thinking";
import { promptSession } from "./lib/sent-text";

// PersistentThinking keeps its clock messages only in memory. Losing the first one on a server
// update rewrites every subsequent request item. Save timings, never instructions or reasoning.
const ENTRY = "cuelo-codex-clocks";
type Tick = [after: number, role: Message["role"], anchor: number, now: number, start: number | null, fingerprint: string];
type Snapshot = { session: string; model: string; ticks: Tick[] };

/** Rebuild on an isolated clock. Only the SDK can produce a developer message. Inherit copies
 * history, not a live submission, its selected effort, or its deadline. */
function rebuild(ticks: Tick[], messages: Message[], model: Model, sessionId: string, reasoning: Effort): PersistentThinking | undefined {
  const history = new PersistentThinking({ root: true });
  const time = Date.now();
  // Each native transform projects a prefix. Bound total work, including for malformed records.
  let work = 0;
  let previous = 0;
  for (const [index, tick] of ticks.entries()) {
    if (!Array.isArray(tick) || tick.length !== 6) return;
    const [after, role, stamp, now, start, fingerprint] = tick;
    if (!Number.isSafeInteger(after) || after < 1 || after < previous || after >= messages.length ||
        !Number.isSafeInteger(now) || now <= 0 || now > time ||
        (start !== null && (!Number.isSafeInteger(start) || start <= 0 || start > now))) return;
    work += after + index;
    if (work > 1_000_000) return;
    const anchor = messages[after - 1]!;
    if (anchor.role !== role || anchor.timestamp !== stamp || isPerCallContextMessage(anchor)) return;
    const projected = history.transform({ messages: messages.slice(0, after) }, model,
      { sessionId, reasoning }, start ?? undefined, now).messages;
    const clock = projected.at(-1);
    if (projected.length !== after + index + 1 || clock?.role !== "developer" || !clock.synthetic ||
        typeof clock.content !== "string" || Bun.hash(clock.content).toString(16) !== fingerprint) return;
    previous = after;
  }
  return history;
}

export default function persistentReplay(pi: ExtensionAPI): void {
  let finish: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.model || !supportsCodexPersistent(ctx.model)) return;
    const session = promptSession(ctx);
    const native = session?.persistentThinking;
    // A one-submission +persistent request must never opt a conversation into this mode.
    if (!session || !native || session.thinkingLevel !== "persistent") return;
    const manager = session.sessionManager;
    const id = manager.getSessionId();
    const modelId = ctx.model.id;
    const last = manager.getBranchView().findLast(entry => entry.type === "compaction" || entry.type === "reset_boundary" ||
      (entry.type === "message" && entry.message.role === "assistant") || (entry.type === "custom" && entry.customType === ENTRY));
    const saved = last?.type === "custom" ? last.data as Partial<Snapshot> | undefined : undefined;
    let pending = saved?.session === id && saved.model === modelId && Array.isArray(saved.ticks) ? saved.ticks : undefined;
    const epoch = session.transcriptEpoch;
    let ticks: Tick[] = [];
    const transform = native.transform;
    native.transform = (context, model, request, start, now) => {
      if (model.provider !== "openai-codex" || model.id !== modelId || request.reasoning !== "persistent" ||
          request.disableReasoning || request.forceReasoningOff) {
        pending = undefined;
        ticks.length = 0;
        return transform.call(native, context, model, request, start, now);
      }
      if (pending) {
        const prior = pending;
        pending = undefined;
        if (request.sessionId && manager.getSessionId() === id && session.transcriptEpoch === epoch && supportsCodexPersistent(model) &&
            native.replayPrefix(context.messages, context.messages.length, model).length === context.messages.length) {
          const history = rebuild(prior, context.messages, model, request.sessionId, request.reasoning);
          if (history) {
            native.inherit(history, request.sessionId);
            ticks = prior.slice();
          }
        }
      }
      const result = transform.call(native, context, model, request, start, now);
      const count = result.messages.length - context.messages.length;
      if (count > 0 && count <= ticks.length + 1) {
        let after = context.messages.length;
        while (after && isPerCallContextMessage(context.messages[after - 1])) after--;
        const anchor = context.messages[after - 1];
        const clock = result.messages[after + count - 1];
        if (anchor && clock !== anchor && clock?.role === "developer" && clock.synthetic && typeof clock.content === "string") {
          ticks.length = count - 1;
          ticks.push([after, anchor.role, anchor.timestamp, clock.timestamp, start ?? null, Bun.hash(clock.content).toString(16)]);
        }
      } else ticks.length = 0;
      return result;
    };
    finish = () => {
      native.transform = transform;
      if (ticks.length && id === manager.getSessionId() && session.model?.id === modelId &&
          supportsCodexPersistent(session.model) && session.thinkingLevel === "persistent") {
        pi.appendEntry(ENTRY, { session: id, model: modelId, ticks } satisfies Snapshot);
      }
    };
  });
  pi.on("session_shutdown", () => { finish?.(); finish = undefined; });
}
