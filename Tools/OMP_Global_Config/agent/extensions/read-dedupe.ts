import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// 2026-11-29 사용자 선택(믹스독 비교 ③): 같은 경로를 다시 읽어 결과가 바이트 그대로이면 본문 대신 짧은 참조를 돌려준다.
// read 자체는 끝까지 실행하므로(hashline 태그, 읽기 기록) 부작용은 같고, 모델에 다시 싣는 본문만 줄인다.
// 앞 본문은 현재 브랜치에서 같은 경로의 가장 최근 read 결과여야 하고, 마지막 compaction 뒤에 있어야 하며,
// prune 되지 않고 내용이 같아야 한다. rewind는 브랜치를 자르므로 getBranch가 그대로 반영한다.
// 참조는 본문을 details.readReferenceBody 에 보관한다(details는 모델에 가지 않는다). 나중에 어떤 pruner나 compaction이 대상을
// 지우면 context 훅이 보내는 사본에서 참조를 본문으로 되돌려, 참조가 대상보다 오래 남지 않는다.
// 짝 패치: apply-core-patch.mjs 의 pruning.ts 항목이 readReference 결과를 supersede 판정에서 뺀다.
// 근거: doc/history/2026/11/29-mixdog-import/light-path/maker-light-path.md

/** Below this the reference saves too little to be worth the indirection. */
export const MIN_DEDUPE_CHARS = 512;

const HEADER = /^\[[^\]\n]+#[0-9A-Z]{4}\]$/;
// The core read tool appends this loop hint from the third identical read on (tools/read.ts repeatReadNotice). Nothing
// structural marks it as the core's, and file text can end the same way, so a result ending like this is never deduped.
const REPEAT_HINT = /\n\n\[You have received this identical output \d+ times\. [^\n]*\]$/;

type ReferenceDetails = { readReference?: unknown; readReferenceBody?: unknown };
type ToolCallBlock = { type: string; id?: string; name?: string; arguments?: { path?: unknown } };
type BranchMessage = {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  isError?: boolean;
  prunedAt?: unknown;
  details?: ReferenceDetails;
};
type BranchEntry = { type?: string; message?: BranchMessage };

/** Text of a result made of exactly one text block; undefined for anything else. */
function singleText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const block = content[0] as { type?: string; text?: unknown };
  return block.type === "text" && typeof block.text === "string" ? block.text : undefined;
}

/**
 * The toolCallId of the latest earlier read of `path` on the branch when its result is still in context
 * and shows `text` byte for byte; otherwise undefined.
 */
export function findIdenticalEarlierRead(branch: readonly BranchEntry[], path: string, text: string): string | undefined {
  const readIds = new Set<string>();
  // Only entries after the latest compaction are certainly sent; walking newest first stops there.
  const results: BranchMessage[] = [];
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type === "compaction") break;
    const message = entry.type === "message" ? entry.message : undefined;
    if (!message) continue;
    if (message.role === "toolResult") results.push(message);
    else if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content as ToolCallBlock[]) {
        if (block.type === "toolCall" && block.name === "read" && block.arguments?.path === path && block.id) readIds.add(block.id);
      }
    }
  }
  // `results` is newest first; the first same-path read result decides.
  for (const message of results) {
    if (!message.toolCallId || !readIds.has(message.toolCallId)) continue;
    // A reference repeats an older body that the walk reaches next.
    if (message.details?.readReference !== undefined) continue;
    if (message.isError || message.prunedAt !== undefined) return undefined;
    return singleText(message.content) === text ? message.toolCallId : undefined;
  }
  return undefined;
}

type ContextMessage = { role?: string; toolCallId?: string; prunedAt?: unknown; details?: ReferenceDetails; content?: unknown };

/**
 * Outgoing messages with every reference whose target is pruned or absent turned back into its stored body;
 * undefined when nothing changed.
 */
export function restoreOrphanedReferences<T extends ContextMessage>(messages: readonly T[]): T[] | undefined {
  let live: Map<string, ContextMessage> | undefined;
  let restored: T[] | undefined;
  messages.forEach((message, index) => {
    const target = message.role === "toolResult" ? message.details?.readReference : undefined;
    const body = message.details?.readReferenceBody;
    if (typeof target !== "string" || typeof body !== "string" || message.prunedAt !== undefined) return;
    live ??= new Map(messages.filter((m) => m.role === "toolResult" && m.toolCallId).map((m) => [m.toolCallId!, m]));
    const earlier = live.get(target);
    if (earlier && earlier.prunedAt === undefined) return;
    restored ??= [...messages];
    restored[index] = { ...message, content: [{ type: "text", text: body }] };
  });
  return restored;
}

export default function readDedupe(pi: ExtensionAPI): void {
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "read" || event.isError) return;
    // Eval-dispatched reads land in eval output, and advisor reads in the advisor's own context, not this branch.
    if (event.parentToolCallId !== undefined || ctx.agent?.id === "advisor") return;
    const path = event.input.path;
    if (typeof path !== "string" || path.length === 0) return;
    const text = singleText(event.content);
    if (text === undefined || text.length < MIN_DEDUPE_CHARS || REPEAT_HINT.test(text)) return;
    const earlier = findIdenticalEarlierRead(ctx.sessionManager.getBranch() as BranchEntry[], path, text);
    if (!earlier) return;
    const first = text.split("\n", 1)[0]!;
    const lead = HEADER.test(first) ? `${first}\n` : "";
    return {
      content: [{ type: "text", text: `${lead}Unchanged since your last read of ${path}; that result above is current.` }],
      details: { ...(event.details as object | undefined), readReference: earlier, readReferenceBody: text },
    };
  });
  pi.on("context", (event) => {
    const messages = restoreOrphanedReferences(event.messages as ContextMessage[]);
    return messages ? { messages: messages as typeof event.messages } : undefined;
  });
}
