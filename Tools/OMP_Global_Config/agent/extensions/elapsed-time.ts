import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI, SessionManager } from "@oh-my-pi/pi-coding-agent";

export const TIME_MATTERS = "Time matters here: do not spend time that can be avoided, and the earlier a correct result is obtained, the better.";

type UserSide = Extract<AgentMessage, { role: "user" | "toolResult" | "custom" }>;

function isUserSide(message: AgentMessage): message is UserSide {
  return message.role === "user" || message.role === "toolResult"
    || (message.role === "custom" && message.customType === "irc:incoming");
}

/** Adds only text, so each message keeps the block types its role allows. */
function appendText(message: UserSide, text: string, separateBlock: boolean): UserSide {
  const content = typeof message.content === "string"
    ? [{ type: "text" as const, text: message.content }]
    : [...message.content];
  if (!separateBlock) {
    for (let index = content.length - 1; index >= 0; index--) {
      const block = content[index];
      if (block.type !== "text") continue;
      content[index] = { ...block, text: `${block.text}\n\n${text}` };
      return { ...message, content } as UserSide;
    }
  }
  content.push({ type: "text", text });
  return { ...message, content } as UserSide;
}

type Assistant = Extract<AgentMessage, { role: "assistant" }>;
type Branch = ReturnType<SessionManager["getBranch"]>;
type Tally = { turns: number; ctx: number };

const METER = /\[meter turn=\d+ elapsed=\d+s(?: ctx=\d+k?)?\]$/;

/** Counts a completed response; its reported usage alone sets ctx, so missing or zero usage clears it. */
function tally(state: Tally, message: Assistant): void {
  if (message.stopReason === "error" || message.stopReason === "aborted") return;
  state.turns++;
  const usage = message.usage;
  state.ctx = usage ? (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0) + (usage.output || 0) : 0;
}

/** Turns and context size of task-era responses compaction removed from the outgoing context. */
function droppedBaseline(branch: Branch): Tally {
  const baseline = { turns: 0, ctx: 0 };
  const compactionAt = branch.findLastIndex((entry) => entry.type === "compaction");
  if (compactionAt < 0) return baseline;
  const compaction = branch[compactionAt];
  const keptAt = compaction.type === "compaction" ? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId) : -1;
  const contextStart = keptAt === -1 ? compactionAt : Math.min(keptAt, compactionAt);
  const taskAt = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "user");
  for (let index = Math.max(0, taskAt); index < contextStart; index++) {
    const entry = branch[index];
    if (entry.type === "message" && entry.message.role === "assistant") tally(baseline, entry.message);
  }
  return baseline;
}

function meter(turn: number, seconds: number, ctx: number): string {
  const size = ctx <= 0 ? "" : ctx < 1000 ? ` ctx=${ctx}` : ` ctx=${Math.round(ctx / 1000)}k`;
  return `[meter turn=${turn} elapsed=${seconds}s${size}]`;
}

function textBlocks(message: UserSide): string[] {
  return typeof message.content === "string" ? [message.content] : message.content.flatMap((block) => block.type === "text" ? [block.text] : []);
}

/**
 * Context receives a fresh history copy each call; reconstruct prior placements, never refresh them.
 * Each meter depends only on the message's own timestamp and the responses before its position, and
 * the persisted branch restores what compaction dropped, so already-sent bytes never change.
 */
export default function elapsedTime(pi: ExtensionAPI): void {
  pi.on("context", (event, ctx) => {
    if (ctx.agent?.kind !== "sub" || ctx.agent.name !== "maker") return;
    // The full branch retains the task even when compaction removes it from outgoing context.
    const branch = ctx.sessionManager.getBranch();
    const task = branch.find((entry) => entry.type === "message" && entry.message.role === "user");
    // On the first call the task is still in flight and has not been persisted yet.
    const taskMessage = task?.type === "message" ? task.message : event.messages.find((message) => message.role === "user");
    if (!taskMessage) return;
    const origin = taskMessage.timestamp;
    const first = event.messages.findIndex((message) => message.role === "user" && message.timestamp === origin);
    const state = first >= 0 ? { turns: 0, ctx: 0 } : droppedBaseline(branch);
    const messages = [...event.messages];
    // Add the sentence only to the original task, never to a later post-compaction steer.
    const original = first >= 0 ? event.messages[first] as UserSide : undefined;
    if (original && !textBlocks(original).some((text) => text.includes(TIME_MATTERS))) messages[first] = appendText(original, TIME_MATTERS, false);
    // A steer or a parallel result can arrive after a request without an intervening
    // assistant. Placement must never depend on whether a later message exists.
    for (let index = Math.max(0, first); index < messages.length; index++) {
      const message = messages[index];
      if (message.role === "assistant") tally(state, message);
      if (!isUserSide(message)) continue;
      // Already decorated input (a re-render of this output) keeps its existing meter.
      if (METER.test(textBlocks(message).at(-1) ?? "")) continue;
      // Arrival time is deterministic across deep copies, reloads and retries without new input.
      const seconds = Math.floor(Math.max(0, message.timestamp - origin) / 1000);
      messages[index] = appendText(message, meter(state.turns + 1, seconds, state.ctx), message.role !== "toolResult");
    }
    return { messages };
  });
}
