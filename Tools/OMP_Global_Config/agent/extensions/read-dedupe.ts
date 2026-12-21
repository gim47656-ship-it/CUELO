import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { splitPathAndSel } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { isReadTruncationNotice } from "@oh-my-pi/pi-coding-agent/tools/hashline-format";

// 2026-11-29 사용자 선택(믹스독 비교 ③): 같은 경로를 다시 읽어 결과가 바이트 그대로이면 본문 대신 짧은 참조를 돌려준다.
// read 자체는 끝까지 실행하므로(hashline 태그, 읽기 기록) 부작용은 같고, 모델에 다시 싣는 본문만 줄인다.
// 앞 본문은 현재 브랜치에서 같은 경로의 가장 최근 read 결과여야 하고, 마지막 compaction 뒤에 있어야 하며,
// prune 되지 않고 내용이 같아야 한다. rewind는 브랜치를 자르므로 getBranch가 그대로 반영한다.
// 참조는 본문을 details.readReferenceBody 에 보관한다(details는 모델에 가지 않는다). 나중에 어떤 pruner나 compaction이 대상을
// 지우면 context 훅이 보내는 사본에서 참조를 본문으로 되돌려, 참조가 대상보다 오래 남지 않는다.
// 짝 패치: apply-core-patch.mjs 의 pruning.ts 항목이 readReference 결과를 supersede 판정에서 뺀다.
// 근거: doc/history/2026/11/29-mixdog-import/light-path/maker-light-path.md
// 2026-12-22 Phase 1: 같은 파일(라인 셀렉터 제외)의 앞 read 결과 안에 지금 읽은 본문 줄이 그대로 연속으로 들어 있으면
// 그 위치를 가리키는 참조로 바꾼다. hashline 머리줄(스냅샷 태그)이 같아야 하고, 사이에 읽기 전용이 아닌 도구 호출이나
// 사용자 차례가 있으면 바꾸지 않는다. 끝의 read 안내 줄은 본문에서 빼고 참조 뒤에 그대로 남긴다.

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

// Tools that never change a file. Any other call between two reads may have, so it ends the search for a containing read.
const READ_ONLY_TOOLS = new Set(["read", "grep", "glob", "find", "ast_grep", "web_search"]);

/** Text of a result made of exactly one text block; undefined for anything else. */
function singleText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const block = content[0] as { type?: string; text?: unknown };
  return block.type === "text" && typeof block.text === "string" ? block.text : undefined;
}

/** Whether an assistant message calls a tool that may change a file. */
function mayMutate(message: BranchMessage): boolean {
  if (!Array.isArray(message.content)) return false;
  return (message.content as ToolCallBlock[]).some((block) => block.type === "toolCall" && !READ_ONLY_TOOLS.has(block.name ?? ""));
}

/**
 * The toolCallId of the latest earlier read of `path` on the branch when its result is still in context
 * and shows `text` byte for byte. Only subset matching needs the additional mutation barrier.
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

type ReadParts = { header: string; body: string[]; tail: string[] };

/** Keep blank body lines. Only the SDK notice and its separator belong to the tail. */
function splitRead(text: string): ReadParts {
  const lines = text.split("\n");
  const header = HEADER.test(lines[0]!) ? lines.shift()! : "";
  let end = lines.length;
  if (end >= 2 && lines[end - 2] === "" && isReadTruncationNotice(lines[end - 1]!)) end -= 2;
  return { header, body: lines.slice(0, end), tail: lines.slice(end) };
}

const ROW_NUMBER = /^[ *]?(\d+)(?:-(\d+))?:/;

/** Only hashline reads carry trusted file row numbers. Otherwise report positions within the earlier result. */
function lineSpan({ header, body }: ReadParts, at: number): string {
  const first = ROW_NUMBER.exec(body[0]!);
  const last = ROW_NUMBER.exec(body.at(-1)!);
  if (header && first && last) return `${first[1]}-${last[2] ?? last[1]}`;
  return `${at + 1}-${at + body.length}`;
}

/** The line span of `current` inside `earlier` when the headers match and every current body line appears there contiguously. */
function containedSpan(earlier: ReadParts, current: ReadParts): string | undefined {
  if (earlier.header !== current.header || current.body.length === 0) return undefined;
  const haystack = `\n${earlier.body.join("\n")}\n`;
  const at = haystack.indexOf(`\n${current.body.join("\n")}\n`);
  if (at < 0) return undefined;
  let index = 0;
  for (let pos = haystack.indexOf("\n", 1); pos !== -1 && pos <= at; pos = haystack.indexOf("\n", pos + 1)) index++;
  return lineSpan(current, index);
}

export type ContainingRead = { id: string; path: string; lines: string; tail: string[] };

/**
 * The newest earlier read of the same file (selector ignored) on the branch whose result is still in context and holds every
 * body line of `text` contiguously under the same hashline header. Searching stops at the latest compaction or branch summary,
 * at any non-assistant turn (the user may have changed the file), at any tool call that is not read-only (the current read's
 * own message included), and at a newer same-file read that may show another state of the file: one whose body is unknown
 * (failed or pruned) or that neither contains `text` nor carries the same hashline snapshot header.
 */
export function findContainingEarlierRead(
  branch: readonly BranchEntry[],
  callId: string | undefined,
  path: string,
  text: string,
): ContainingRead | undefined {
  const base = splitPathAndSel(path).path;
  const current = splitRead(text);
  if (current.body.length === 0) return undefined;
  const results = new Map<string, BranchMessage>();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type === "compaction" || entry.type === "branch_summary") return undefined;
    const message = entry.type === "message" ? entry.message : undefined;
    if (!message) continue;
    if (message.role === "toolResult") {
      if (message.toolCallId) results.set(message.toolCallId, message);
      continue;
    }
    if (message.role !== "assistant") return undefined;
    if (mayMutate(message)) return undefined;
    const calls = (Array.isArray(message.content) ? (message.content as ToolCallBlock[]) : []).filter((block) => block.type === "toolCall");
    for (const call of calls.reverse()) {
      const earlierPath = call.arguments?.path;
      if (call.name !== "read" || !call.id || call.id === callId || typeof earlierPath !== "string") continue;
      if (splitPathAndSel(earlierPath).path !== base) continue;
      const result = results.get(call.id);
      // A reference repeats an older body that the walk reaches next.
      if (!result || result.details?.readReference !== undefined) continue;
      const earlierText = result.isError || result.prunedAt !== undefined ? undefined : singleText(result.content);
      if (earlierText === undefined) return undefined;
      const earlier = splitRead(earlierText);
      const lines = containedSpan(earlier, current);
      if (lines) return { id: call.id, path: earlierPath, lines, tail: current.tail };
      // Another range of the same snapshot leaves older reads current; anything else may mean the file changed since.
      if (current.header === "" || earlier.header !== current.header) return undefined;
    }
  }
  return undefined;
}

type ContextMessage = { role?: string; toolCallId?: string; prunedAt?: unknown; details?: ReferenceDetails; content?: unknown };

/**
 * Outgoing messages with every reference whose target is pruned, absent or no longer shows the referenced body
 * (shake masks a result's text without stamping prunedAt) turned back into its stored body; undefined when nothing changed.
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
    const earlierText = earlier && earlier.prunedAt === undefined ? singleText(earlier.content) : undefined;
    if (earlierText !== undefined && containedSpan(splitRead(earlierText), splitRead(body)) !== undefined) return;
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
    const branch = ctx.sessionManager.getBranch() as BranchEntry[];
    const first = text.split("\n", 1)[0]!;
    const lead = HEADER.test(first) ? `${first}\n` : "";
    let reference: { target: string; note: string } | undefined;
    const identical = findIdenticalEarlierRead(branch, path, text);
    if (identical) reference = { target: identical, note: `Unchanged since your last read of ${path}; that result above is current.` };
    else {
      const containing = findContainingEarlierRead(branch, event.toolCallId, path, text);
      if (containing) {
        const tail = containing.tail.length > 0 ? `\n${containing.tail.join("\n")}` : "";
        reference = {
          target: containing.id,
          note: `Already present in your earlier read of ${containing.path} above (lines ${containing.lines}); unchanged.${tail}`,
        };
      }
    }
    if (!reference) return;
    const output = `${lead}${reference.note}`;
    // A long path or notice tail can outgrow a short body; the reference must save something.
    if (output.length >= text.length) return;
    return {
      content: [{ type: "text", text: output }],
      details: { ...(event.details as object | undefined), readReference: reference.target, readReferenceBody: text },
    };
  });
  pi.on("context", (event) => {
    const messages = restoreOrphanedReferences(event.messages as ContextMessage[]);
    return messages ? { messages: messages as typeof event.messages } : undefined;
  });
}
