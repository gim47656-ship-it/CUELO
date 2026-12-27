import { isImagePath } from "./file-types";
import { isFailedAnswer } from "./run-outcome";
import { toolNonSuccess } from "./tool-outcome";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, ImageContent, ThinkingContent, ToolCallContent, ToolResultMessage } from "./types";

export interface DisplayOptions {
  isStreaming?: boolean;
  /** omp's `hideThinkingBlock` setting: drop thinking blocks entirely. */
  hideThinking?: boolean;
}

/**
 * Projects one assistant message onto a subset of its own blocks. Both the
 * transcript and the process panel render partial runs of the same message, so
 * the projection lives here rather than in either surface. `omitUsage` keeps a
 * per-message token footer from being repeated on every run.
 */
export function withAssistantBlocks(
  message: AssistantMessage,
  content: AssistantContentBlock[],
  options: { omitUsage?: boolean } = {},
): AssistantMessage {
  const next = { ...message, content };
  if (options.omitUsage) next.usage = undefined;
  return next;
}

export function isEmptyThinkingBlock(block: AssistantContentBlock, options: DisplayOptions = {}): block is ThinkingContent {
  return block.type === "thinking" && !block.deferred && !options.isStreaming && block.thinking.trim() === "";
}

/** True for blocks the transcript must not render at all. */
export function isHiddenAssistantBlock(block: AssistantContentBlock, options: DisplayOptions = {}): boolean {
  if (options.hideThinking && block.type === "thinking") return true;
  return isEmptyThinkingBlock(block, options);
}

export function getDisplayableAssistantBlocks(
  message: Partial<AssistantMessage>,
  options: DisplayOptions = {},
): AssistantContentBlock[] {
  return (message.content ?? []).filter((block) => !isHiddenAssistantBlock(block, options));
}

export function getAssistantErrorMessage(
  message: AssistantMessage,
  options: DisplayOptions = {},
  translate?: (key: "chat.responseCutShort") => string,
): string | null {
  if (options.isStreaming || !isFailedAnswer(message)) return null;
  if (message.stopReason === "length") {
    const reason = translate?.("chat.responseCutShort") ?? "Response length limit reached";
    const detail = message.errorMessage?.trim();
    return detail ? `${reason}\n${detail}` : reason;
  }
  return message.errorMessage?.trim() || "Unknown provider error";
}

/**
 * 실패로 끝난 응답 뒤에 같은 턴(다음 사용자 말 전)에서 다른 응답이 이어졌으면, 코어가 그 시도를
 * 다시 보내 작업이 계속된 것이다. 이 시도는 턴의 결과가 아니므로 오류 상자 대신 흐린 한 줄로 그린다.
 * omp TUI도 이런 오류는 재시도 동안만 고정해 두고 성공하면 걷어 낸다.
 */
export function isRecoveredAssistantError(messages: readonly AgentMessage[], idx: number): boolean {
  const message = messages[idx];
  if (message?.role !== "assistant" || !isFailedAnswer(message)) return false;
  for (let next = idx + 1; next < messages.length; next++) {
    const role = messages[next].role;
    if (role === "user") return false;
    if (role === "assistant") return true;
  }
  return false;
}

export type AssistantBlockRunKind = "answer" | "process";

export interface AssistantBlockRun {
  kind: AssistantBlockRunKind;
  blocks: AssistantContentBlock[];
}

/**
 * Assistant prose is answer content wherever it sits in the message; tool calls
 * and thinking are process. Runs keep transcript order, so a message that
 * narrates, calls a tool and then concludes exposes both prose runs instead of
 * only the trailing one.
 */
export function splitAssistantBlockRuns(
  message: Partial<AssistantMessage>,
  options: DisplayOptions = {},
): AssistantBlockRun[] {
  const runs: AssistantBlockRun[] = [];
  for (const block of getDisplayableAssistantBlocks(message, options)) {
    const kind: AssistantBlockRunKind = block.type === "image"
      || (block.type === "text" && block.text.trim().length > 0)
      ? "answer"
      : "process";
    const current = runs[runs.length - 1];
    if (current?.kind === kind) current.blocks.push(block);
    else runs.push({ kind, blocks: [block] });
  }
  return runs;
}

export function countToolCallBlocks(blocks: AssistantContentBlock[]): number {
  return blocks.filter((block): block is ToolCallContent => block.type === "toolCall").length;
}

/**
 * 도구 호출별로 모델 생성 종료(`completedAt`)부터 결과 도착까지 걸린 초. 모델 추론 시간은 빠지지만
 * 도구가 실제로 시작한 시각은 기록되지 않으므로 순수 실행 시간과 같지는 않다.
 * 생성 종료 시각이 없거나 실행 전에 건너뛴 호출(`details.executed === false`)은 비운다.
 */
export function toolCallDurations(
  message: AssistantMessage,
  toolResults: ReadonlyMap<string, ToolResultMessage> | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  const generationEnd = message.completedAt;
  if (!toolResults || !generationEnd) return map;
  for (const [callId, result] of toolResults) {
    if (!result.timestamp) continue;
    if ((result.details as { executed?: unknown } | undefined)?.executed === false) continue;
    const secs = Math.round((result.timestamp - generationEnd) / 1000);
    if (secs > 0) map.set(callId, secs);
  }
  return map;
}

/**
 * 마지막으로 생성이 끝난 답변의 출력 속도(토큰/초). 출력 토큰을 요청 시작(`timestamp`)부터 생성 종료(`completedAt`)까지의
 * 시간으로 나누므로 첫 토큰을 기다린 시간도 들어간다. 출력 토큰·두 시각 중 하나라도 없는 답변은 건너뛴다.
 */
export function latestOutputTokensPerSecond(messages: readonly { role: string }[]): number | null {
  for (let idx = messages.length - 1; idx >= 0; idx--) {
    const message = messages[idx];
    if (message.role !== "assistant") continue;
    const { usage, timestamp, completedAt } = message as AssistantMessage;
    const output = usage?.output ?? 0;
    if (output <= 0 || !timestamp || !completedAt || completedAt <= timestamp) continue;
    return output / ((completedAt - timestamp) / 1000);
  }
  return null;
}

// CJK chars ~1 token each (GLM/DeepSeek/GPT-o200k); other chars ~4 chars/token.
const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u;
function estimateTokens(text: string): number {
  let cjk = 0;
  let rest = 0;
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) cjk++;
    else rest++;
  }
  return cjk + rest / 4;
}

export interface TokenEstimateCacheEntry {
  text: string;
  tokens: number;
}

export function getTokenEstimateText(block: AssistantContentBlock): string | null {
  if (block.type === "text") return block.text;
  if (block.type === "thinking") return block.thinking;
  if (block.type === "toolCall") return JSON.stringify(block.input ?? {}) ?? "";
  return null;
}

/**
 * 흐르는 블록의 토큰 추정. 앞 추정과 공통인 앞부분은 다시 세지 않고, 앞 글의 달라진 꼬리를 빼고 새 꼬리를 더한다.
 * 도구 호출 인자는 JSON이라 끝의 `"}`가 매 delta마다 바뀌므로 「앞 글이 그대로 앞에 있다」로는 증분을 쓸 수 없다.
 */
export function estimateUpdatedTokens(previous: TokenEstimateCacheEntry | undefined, text: string): number {
  if (!previous) return estimateTokens(text);
  const limit = Math.min(previous.text.length, text.length);
  let common = 0;
  while (common < limit && previous.text.charCodeAt(common) === text.charCodeAt(common)) common++;
  // 공통 부분이 surrogate pair 가운데서 끝나면(delta가 짝을 완성·변경) 그 pair를 양쪽 꼬리에서 통째로 센다.
  const highSurrogate = common > 0 ? text.charCodeAt(common - 1) : 0;
  if (highSurrogate >= 0xd800 && highSurrogate <= 0xdbff) common--;
  return previous.tokens - estimateTokens(previous.text.slice(common)) + estimateTokens(text.slice(common));
}

/** 도구 결과 이미지를 개수·바이트로 내주는 라우트(`app/api/tool-image/route.ts`). */
export const TOOL_IMAGE_ROUTE = "/api/tool-image";

/**
 * 대화창에 도구 결과 이미지를 끼우는 자리. image 모양이라 answer 로 분류되고, 화면이 answer
 * 블록을 메시지에 투영하는 길(`withAssistantBlocks`)을 그대로 지난다. 그림 자체는 담지 않는다 —
 * 초기 기록은 도구 결과 base64 를 빼고 오므로, 렌더러가 세션 id 와 이 `toolCallId` 로 라우트에
 * 개수와 바이트를 묻는다.
 */
export interface ToolImageBlock extends ImageContent {
  toolImage: { toolCallId: string };
}

export function isToolImageBlock(block: AssistantContentBlock): block is ToolImageBlock {
  return block.type === "image" && "toolImage" in block;
}

export function toolImageBlock(toolCallId: string): ToolImageBlock {
  return { type: "image", source: { type: "url", url: "" }, toolImage: { toolCallId } };
}

export function toolImageUrl(sessionId: string, toolCallId: string, index?: number): string {
  const query = new URLSearchParams({ sessionId, toolCallId });
  if (index !== undefined) query.set("index", String(index));
  return `${TOOL_IMAGE_ROUTE}?${query}`;
}

/** 초기 기록이 도구 결과 이미지를 뺀 자리에 남기는 안내 문구. `session-reader` 가 만들고 아래 판정이 읽는다. */
export function deferredToolImageText(count: number, mimes: readonly string[], bytes: number): string {
  const mimeText = mimes.length > 0 ? `: ${mimes.join(", ")}` : "";
  return `[${count} tool result image${count === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`;
}

const DEFERRED_TOOL_IMAGE_TEXT = /^\[[1-9]\d* tool result images? omitted from initial history payload(?:: [^\]\n]*)?, ~\d+ bytes\]$/;

/** 안내 문구는 결과의 마지막 블록으로 붙는다. 같은 구절을 출력만 한 eval 은 대상이 아니다. */
function endsWithDeferredToolImages(result: ToolResultMessage): boolean {
  const last = result.content?.at(-1);
  return last?.type === "text" && DEFERRED_TOOL_IMAGE_TEXT.test(last.text);
}

/**
 * 이 도구 호출의 결과가 이미지를 담았을 수 있는가 — 생성한 그림(`generate_image`, xd:// 장치
 * 호출 포함), 확인한 그림(이미지 파일 `read`), eval 셀이 출력한 그림이다. 초기 기록에서는 base64 가
 * 빠져 결과만으로 알 수 없으므로 호출 구조로 고르고(eval 은 이미지를 뺐다는 안내 문구로), 실제
 * 개수는 라우트가 센다(0 이면 아무것도 그리지 않는다).
 */
export function mayCarryToolImages(call: ToolCallContent, result: ToolResultMessage | undefined): boolean {
  if (!result) return false;
  const outcome = toolNonSuccess(result);
  if (outcome === "failed" || outcome === "refused") return false;
  if (endsWithDeferredToolImages(result) || result.content?.some((block) => block.type === "image")) return true;
  if (outcome === "scriptError") return false;
  const input = call.input ?? {};
  if (call.toolName === "generate_image") return true;
  if (call.toolName === "write") return input.path === "xd://generate_image";
  if (call.toolName === "bash") {
    const details = result.details;
    return typeof details === "object" && details !== null && "toolCommands" in details
      && Array.isArray(details.toolCommands)
      && details.toolCommands.some((command: { tool?: string; mode?: string; exitCode?: number } | null) =>
        command?.tool === "generate_image" && command.mode === "execute" && command.exitCode === 0);
  }
  return call.toolName === "read" && typeof input.path === "string" && isImagePath(input.path);
}

/**
 * 한 턴 안에서 도구 결과 이미지를 모아 다음 답에 넘긴다. 이미지는 그것을 만든 호출 뒤의 첫
 * 답 앞에 붙고, 뒤에 답이 없으면 턴 끝에 이미지만 있는 답으로 남는다 — 정착한 턴과 아직 흐르는
 * 끝 턴이 같은 규칙을 쓴다.
 */
export function createToolImageCollector(messages: readonly { role: string }[]) {
  let results: Map<string, ToolResultMessage> | undefined;
  let pending: ToolImageBlock[] = [];
  let pendingIdx = -1;
  return {
    /** process 블록에서 이미지를 낼 호출을 찾는다. `idx` 는 그 호출이 든 메시지다. */
    collect(idx: number, blocks: readonly AssistantContentBlock[]): void {
      for (const block of blocks) {
        if (block.type !== "toolCall") continue;
        // A fully partitioned history has no flat calls to look up.
        if (!results) {
          results = new Map();
          for (const message of messages) {
            if (message.role !== "toolResult") continue;
            const result = message as ToolResultMessage;
            results.set(result.toolCallId, result);
          }
        }
        if (!mayCarryToolImages(block, results.get(block.toolCallId))) continue;
        pending.push(toolImageBlock(block.toolCallId));
        pendingIdx = idx;
      }
    },
    /** 모은 이미지를 답 블록 앞에 붙인다. */
    attach(blocks: AssistantContentBlock[]): AssistantContentBlock[] {
      if (pending.length === 0) return blocks;
      const attached = [...pending, ...blocks];
      pending = [];
      return attached;
    },
    /** 답을 만나지 못한 이미지. 없으면 `null`, 있으면 그 이미지와 마지막 호출이 든 메시지. */
    takeRemaining(): { idx: number; blocks: ToolImageBlock[] } | null {
      if (pending.length === 0) return null;
      const remaining = { idx: pendingIdx, blocks: pending };
      pending = [];
      return remaining;
    },
  };
}

/** 세션·호출별 이미지 개수. 한 도구 결과의 이미지는 바뀌지 않으므로 다시 그릴 때 다시 묻지 않는다. */
const toolImageCounts = new Map<string, number>();
const pendingToolImageCounts = new Map<string, Promise<number>>();

export function knownToolImageCount(sessionId: string, toolCallId: string): number | undefined {
  return toolImageCounts.get(`${sessionId}\n${toolCallId}`);
}

/** 라우트에 개수를 묻는다. 실패는 기억하지 않고 0 으로 본다 — 다음에 그릴 때 다시 묻는다. */
export function loadToolImageCount(sessionId: string, toolCallId: string): Promise<number> {
  const key = `${sessionId}\n${toolCallId}`;
  const known = toolImageCounts.get(key);
  if (known !== undefined) return Promise.resolve(known);
  const pending = pendingToolImageCounts.get(key);
  if (pending) return pending;
  const request = fetch(toolImageUrl(sessionId, toolCallId), { cache: "no-store" })
    .then(async (response) => {
      if (!response.ok) return 0;
      const body = await response.json() as { count?: unknown };
      const count = Number.isSafeInteger(body.count) && (body.count as number) >= 0 ? body.count as number : 0;
      toolImageCounts.set(key, count);
      return count;
    })
    .catch(() => 0)
    .finally(() => pendingToolImageCounts.delete(key));
  pendingToolImageCounts.set(key, request);
  return request;
}
