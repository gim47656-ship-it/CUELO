import { countToolCallBlocks, createToolImageCollector, getAssistantErrorMessage, isRecoveredAssistantError, splitAssistantBlockRuns, type DisplayOptions } from "./message-display";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, CustomMessage } from "./types";
import { isAttachedReplyTranslation } from "./reply-translation";
import { nativeCommandTimeline, nativeTranscript } from "./native/render";

export interface ProcessEntry {
  idx: number;
  /** Set when only part of a message folds, so the renderer overrides its content. */
  blocks?: AssistantContentBlock[];
  /** Index in `main` of the conversation item this work follows; -1 before any. Set by `partitionTranscriptPlan`. */
  afterMainIndex?: number;
}

export type TranscriptRenderItem =
  | {
      kind: "message";
      idx: number;
      /**
       * Set only for a slash command result that sits inside a turn: the turn it
       * belongs to, so it never opens a turn of its own.
       */
      anchorIdx?: number;
    }
  | {
      kind: "process";
      anchorIdx: number;
      idx: number;
      groupIndex: number;
      entries: ProcessEntry[];
      messageCount: number;
      toolCallCount: number;
      turnHasAnswer: boolean;
    }
  | {
      kind: "answer";
      anchorIdx: number;
      idx: number;
      runIndex: number;
      blocks: AssistantContentBlock[];
      /** Process blocks since the previous answer; feeds the written-file summary. */
      precedingBlocks: AssistantContentBlock[];
    };

/**
 * The conversation itself: user turns, assistant answer runs and the slash
 * command results the user asked for. Process items are never part of it, so
 * consumers do not have to re-check for them.
 */
export type ConversationRenderItem = Extract<
  TranscriptRenderItem,
  { kind: "message" } | { kind: "answer" }
>;

/**
 * A slash command result the reader asked for in this tab. It is part of the
 * conversation, not the agent's work log.
 */
export const COMMAND_OUTPUT_CUSTOM_TYPE = "command";

/**
 * 자동 학습 저장 통지. 사용자가 읽어야 하는 결과라 작업 로그로 접지 않고
 * 대화에 남긴다. 숨김(display:false) 기록은 제외한다.
 */
export const AUTOLEARN_SAVED_CUSTOM_TYPE = "autolearn-saved";

function isConversationCustomMessage(message: AgentMessage): boolean {
  if (message.role !== "custom") return false;
  const custom = message as CustomMessage;
  return custom.customType === COMMAND_OUTPUT_CUSTOM_TYPE
    || (custom.customType === AUTOLEARN_SAVED_CUSTOM_TYPE && custom.display !== false);
}

/**
 * 2026-11-20에 철거한 user-input-interpreter 확장이 예전 기록의 사용자 메시지 뒤에 붙인 숨은 영어 통역(display:false).
 * 따로 그리지 않고 가장 가까운 앞 사용자 말풍선 아래 접힌 토글로 보인다. 앞에 사용자
 * 메시지가 없는 통역만 예전처럼 작업 로그 상자로 남는다.
 */
export const USER_INPUT_TRANSLATION_CUSTOM_TYPE = "user-input-translation";
const USER_INPUT_TRANSLATION_PREAMBLE = "[interpreter] ";

function isInputTranslation(message: AgentMessage): message is CustomMessage & { customType: typeof USER_INPUT_TRANSLATION_CUSTOM_TYPE } {
  return message.role === "custom" && message.customType === USER_INPUT_TRANSLATION_CUSTOM_TYPE;
}

function userInputTranslationTarget(messages: readonly AgentMessage[], idx: number): number {
  if (!isInputTranslation(messages[idx])) return -1;
  for (let j = idx - 1; j >= 0; j--) if (messages[j].role === "user") return j;
  return -1;
}

/** `extensions/time-matters.ts`가 요청마다 붙이는 숨은 시간 안내. 모델에게만 하는 말이다. */
const TIME_MATTERS_CUSTOM_TYPE = "time-matters";

/**
 * 대화에도 작업 로그에도 따로 두지 않는 메시지. 원문 말풍선에 붙은 번역은 그 말풍선이 그리고(lib/reply-translation.ts),
 * 사용자 입력의 영어 통역은 그 사용자 말풍선이 접어서 그린다. 시간 안내는 실행 X선에만 남는다.
 */
function isUnlistedMessage(messages: readonly AgentMessage[], idx: number): boolean {
  const message = messages[idx];
  return isAttachedReplyTranslation(message) || userInputTranslationTarget(messages, idx) >= 0
    || (message.role === "custom" && (message as CustomMessage).customType === TIME_MATTERS_CUSTOM_TYPE);
}

function customRole(message: CustomMessage) {
  if (isGroupAnchor(message)) return "compaction";
  if (isConversationCustomMessage(message)) return "command";
  if (isInputTranslation(message)) return "translation";
  return isAttachedReplyTranslation(message) || message.customType === TIME_MATTERS_CUSTOM_TYPE ? "hidden" : "work";
}

/** 통역 본문: "[interpreter] " 머리말 줄과 빈 줄을 뗀 영어. 형식이 다르면 숨기지 않고 전체를 둔다. */
export function userInputTranslationText(message: CustomMessage): string {
  const content = typeof message.content === "string"
    ? message.content
    : message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  if (!content.startsWith(USER_INPUT_TRANSLATION_PREAMBLE)) return content;
  const bodyStart = content.indexOf("\n\n");
  return bodyStart < 0 ? content : content.slice(bodyStart + 2);
}

/** 사용자 메시지 인덱스 → 그 말풍선 아래 접어 둘 영어 통역. 한 메시지에 여럿이면 나중 것. */
export function collectUserInputTranslations(messages: readonly AgentMessage[]): Map<number, string> {
  const translations = new Map<number, string>();
  let target = -1;
  for (let idx = 0; idx < messages.length; idx++) {
    const message = messages[idx];
    if (message.role === "user") target = idx;
    else if (target >= 0 && isInputTranslation(message)) translations.set(target, userInputTranslationText(message));
  }
  return translations;
}

/** Synthetic entry ids of tab-local command results. They are never server entries. */
export const LOCAL_COMMAND_ENTRY_PREFIX = "local-command:";

export function isLocalCommandEntryId(entryId: string | undefined): boolean {
  return entryId?.startsWith(LOCAL_COMMAND_ENTRY_PREFIX) === true;
}

export interface LocalCommandOutput {
  /** `LOCAL_COMMAND_ENTRY_PREFIX` id that keeps `messages` and `entryIds` index-aligned. */
  entryId: string;
  /** Last persisted entry when the result arrived; a transcript without it is another branch. */
  baseEntryId: string | null;
  message: CustomMessage;
}

/**
 * Re-applies tab-local command results to a transcript that was just replaced
 * from the server. Each result goes after its base entry and after every
 * message that is not newer than it, in the order the results arrived; results
 * already present are removed first, so repeated merges never duplicate them.
 * The results are never persisted and never reach the model.
 */
export function withLocalCommandOutputs(
  messages: readonly AgentMessage[],
  entryIds: readonly string[],
  outputs: readonly LocalCommandOutput[],
): { messages: AgentMessage[]; entryIds: string[] } {
  if (!outputs.length && !entryIds.some(isLocalCommandEntryId)) {
    return { messages: messages.slice(), entryIds: entryIds.slice(0, messages.length) };
  }
  const local = new Set<AgentMessage>(outputs.map((output) => output.message));
  const merged = nativeCommandTimeline(messages, entryIds, outputs, local, isLocalCommandEntryId);
  if (merged) return merged;
  const nextMessages = new Array<AgentMessage>(messages.length);
  const nextEntryIds = new Array<string>(Math.min(messages.length, entryIds.length));
  let kept = 0, trackedCount = 0;
  for (let idx = 0; idx < messages.length; idx++) {
    const tracked = idx < entryIds.length;
    if (local.has(messages[idx]) || (tracked && isLocalCommandEntryId(entryIds[idx]))) continue;
    nextMessages[kept++] = messages[idx];
    if (tracked) nextEntryIds[trackedCount++] = entryIds[idx];
  }
  nextMessages.length = kept;
  nextEntryIds.length = trackedCount;
  for (const output of outputs) {
    let at = 0;
    if (output.baseEntryId !== null) {
      const base = nextEntryIds.indexOf(output.baseEntryId);
      if (base === -1) continue;
      at = base + 1;
    }
    const timestamp = output.message.timestamp ?? 0;
    while (at < nextMessages.length) {
      const existing = nextMessages[at];
      if (!local.has(existing) && typeof existing.timestamp === "number" && existing.timestamp > timestamp) break;
      at += 1;
    }
    nextMessages.splice(at, 0, output.message);
    // Past the tracked range the result stays untracked like the live tail around it.
    if (at <= nextEntryIds.length) nextEntryIds.splice(at, 0, output.entryId);
  }
  return { messages: nextMessages, entryIds: nextEntryIds };
}

export interface TranscriptPlanOptions {
  sessionBusy?: boolean;
  isStreaming?: boolean;
  /** omp's `hideThinkingBlock`: a hidden thinking block is not an entry either. */
  hideThinking?: boolean;
}

// A user message normally anchors a turn (user prompt → process → answer). When
// compaction fires mid-turn, omp drops the original user prompt and inserts a
// compaction summary (role "custom", customType "compaction") in its place; the
// agent then keeps producing tool calls and answers with no user message left to
// anchor them. Treat a compaction summary as an anchor too, otherwise every
// post-compaction message renders standalone and never folds.
export function isGroupAnchor(message: AgentMessage): boolean {
  if (message.role === "user") return true;
  return message.role === "custom" && (message as CustomMessage).customType === "compaction";
}

function hasAssistantMessage(messages: AgentMessage[], from: number, to: number): boolean {
  for (let idx = from; idx < to; idx++) {
    if (messages[idx]?.role === "assistant") return true;
  }
  return false;
}

// Assistant prose is the conclusion the reader came for, so every answer run
// renders standalone in transcript order while tool calls, thinking and
// process-only messages fold. A turn that concludes twice therefore shows both
// conclusions; folding by "last answer wins" used to hide the earlier one.
// Images a tool produced or inspected are part of what the reader came for too:
// they ride on the next answer, or close the turn on their own.
function planTurn(messages: AgentMessage[], anchorIdx: number, endIdx: number, options: DisplayOptions): TranscriptRenderItem[] {
  const items: TranscriptRenderItem[] = [];
  let entries: ProcessEntry[] = [];
  let toolCallCount = 0;
  let precedingBlocks: AssistantContentBlock[] = [];
  let runIndex = 0;
  let groupIndex = 0;
  const toolImages = createToolImageCollector(messages.slice(anchorIdx + 1, endIdx));

  const flushProcess = (): void => {
    if (entries.length === 0) return;
    items.push({
      kind: "process",
      anchorIdx,
      idx: entries[0].idx,
      groupIndex: groupIndex++,
      entries,
      messageCount: entries.length,
      toolCallCount,
      turnHasAnswer: false,
    });
    entries = [];
    toolCallCount = 0;
  };

  const pushAnswer = (idx: number, blocks: AssistantContentBlock[]): void => {
    flushProcess();
    items.push({ kind: "answer", anchorIdx, idx, runIndex: runIndex++, blocks: toolImages.attach(blocks), precedingBlocks });
    precedingBlocks = [];
  };

  for (let idx = anchorIdx + 1; idx < endIdx; idx++) {
    const message = messages[idx];
    if (message.role !== "assistant") {
      // The conversation is the user's turns, the agent's answers and the slash
      // command results the user asked for; every other settled message -
      // compaction notices and the shell commands the user ran - is work log.
      // A `toolResult` is not its own item: the renderer shows it with the
      // `toolCall` block it answers. User messages never reach here because
      // each one anchors its own turn.
      if (isUnlistedMessage(messages, idx)) continue;
      if (isConversationCustomMessage(message)) {
        flushProcess();
        items.push({ kind: "message", idx, anchorIdx });
        continue;
      }
      if (message.role !== "toolResult") entries.push({ idx });
      continue;
    }

    const assistant = message as AssistantMessage;
    const runs = splitAssistantBlockRuns(assistant, options);
    // An attempt the core retried within the same turn is work log as a whole,
    // including any text it got out before the stream died: the turn's answer
    // comes from the attempt that followed it.
    if (getAssistantErrorMessage(assistant, options) && isRecoveredAssistantError(messages, idx)) {
      const blocks = runs.flatMap((run) => run.blocks);
      entries.push({ idx });
      toolCallCount += countToolCallBlocks(blocks);
      toolImages.collect(idx, blocks);
      for (const run of runs) if (run.kind === "process") precedingBlocks.push(...run.blocks);
      continue;
    }
    const answerRuns = runs.reduce((count, run) => (run.kind === "answer" ? count + 1 : count), 0);
    for (const run of runs) {
      if (run.kind === "answer") {
        pushAnswer(idx, run.blocks);
        continue;
      }
      // A message that also answers keeps its usage footer on the answer bubble,
      // so only its process blocks fold and the entry carries them explicitly.
      entries.push(answerRuns > 0 ? { idx, blocks: run.blocks } : { idx });
      toolCallCount += countToolCallBlocks(run.blocks);
      toolImages.collect(idx, run.blocks);
      for (const block of run.blocks) precedingBlocks.push(block);
    }
    // A provider error is the outcome of the turn even with no answer content.
    if (answerRuns === 0 && getAssistantErrorMessage(assistant, options)) pushAnswer(idx, []);
  }
  flushProcess();
  // Images no later answer picked up still belong to this turn's conversation.
  // The trailing work's written-file summary is not moved onto them.
  const remaining = toolImages.takeRemaining();
  if (remaining) items.push({ kind: "answer", anchorIdx, idx: remaining.idx, runIndex: runIndex++, blocks: remaining.blocks, precedingBlocks: [] });

  const turnHasAnswer = items.some((item) => item.kind === "answer");
  for (const item of items) {
    if (item.kind === "process") item.turnHasAnswer = turnHasAnswer;
  }
  return items;
}

export function buildTranscriptRenderPlan(
  messages: AgentMessage[],
  options: TranscriptPlanOptions = {},
): TranscriptRenderItem[] {
  const rendered = nativeTranscript(messages, null, options, customRole);
  return rendered ? rendered.plan : hostPlan(messages, options);
}

function hostPlan(messages: AgentMessage[], options: TranscriptPlanOptions): TranscriptRenderItem[] {
  let lastAnchorIdx = -1;
  for (let idx = messages.length - 1; idx >= 0; idx--) {
    if (isGroupAnchor(messages[idx])) { lastAnchorIdx = idx; break; }
  }

  const plan: TranscriptRenderItem[] = [];
  for (let idx = 0; idx < messages.length;) {
    if (!isGroupAnchor(messages[idx])) {
      plan.push({ kind: "message", idx });
      idx += 1;
      continue;
    }

    const anchorIdx = idx;
    let endIdx = anchorIdx + 1;
    while (endIdx < messages.length && !isGroupAnchor(messages[endIdx])) endIdx += 1;

    // The live tail streams into place, so it stays flat until the turn settles.
    const isLiveTail = Boolean(options.sessionBusy || options.isStreaming)
      && endIdx === messages.length
      && anchorIdx === lastAnchorIdx;
    if (isLiveTail || !hasAssistantMessage(messages, anchorIdx + 1, endIdx)) {
      for (let renderIdx = anchorIdx; renderIdx < endIdx; renderIdx++) plan.push({ kind: "message", idx: renderIdx });
      idx = endIdx;
      continue;
    }

    plan.push({ kind: "message", idx: anchorIdx });
    for (const item of planTurn(messages, anchorIdx, endIdx, { hideThinking: options.hideThinking })) plan.push(item);
    idx = endIdx;
  }
  return plan;
}

export interface ProcessTurnGroup {
  /** Index of the user message that opened the turn; -1 before the first one. */
  anchorIdx: number;
  entries: ProcessEntry[];
  messageCount: number;
  toolCallCount: number;
}

export interface PartitionedTranscript {
  /** User turns and assistant answer runs only - no process items at all. */
  main: ConversationRenderItem[];
  /** Everything else, grouped by turn, in transcript order. */
  process: ProcessTurnGroup[];
}

/**
 * Both conversation surfaces need the final split, not an editable plan.
 * Project directly so no interim process items or entries cross the boundary.
 * Streaming keeps the last turn flat; partition still shows its errors and
 * suppresses empty thinking just as it does when called with hideThinking alone.
 */
export function renderTranscript(messages: AgentMessage[], options: TranscriptPlanOptions = {}): PartitionedTranscript {
  const rendered = nativeTranscript(messages, null, options, customRole, true);
  if (rendered) return { main: rendered.main, process: rendered.process };
  return hostPartition(messages, hostPlan(messages, options), { hideThinking: options.hideThinking });
}

/**
 * Splits a render plan into the conversation the reader asked for and the work
 * log behind it. Routing is structural - message role, assistant block kind and
 * the plan's own item kind - never a scan of the text, so a JSON or code answer
 * the agent actually wrote stays in `main`. Nothing is dropped: every plan item
 * lands in exactly one side.
 */
export function partitionTranscriptPlan(
  messages: AgentMessage[],
  plan: TranscriptRenderItem[],
  options: DisplayOptions = {},
): PartitionedTranscript {
  const rendered = nativeTranscript(messages, plan, options, customRole);
  return rendered ? { main: rendered.main, process: rendered.process } : hostPartition(messages, plan, options);
}

function hostPartition(messages: AgentMessage[], plan: TranscriptRenderItem[], options: DisplayOptions): PartitionedTranscript {
  const main: ConversationRenderItem[] = [];
  const process: ProcessTurnGroup[] = [];
  let anchorIdx = -1;
  let group: ProcessTurnGroup | null = null;

  const groupFor = (turnIdx: number): ProcessTurnGroup => {
    if (!group || group.anchorIdx !== turnIdx) {
      group = { anchorIdx: turnIdx, entries: [], messageCount: 0, toolCallCount: 0 };
      process.push(group);
    }
    return group;
  };

  const addEntries = (turnIdx: number, entries: ProcessEntry[], toolCalls: number): void => {
    if (entries.length === 0) return;
    const target = groupFor(turnIdx);
    const afterMainIndex = main.length - 1;
    for (const entry of entries) target.entries.push({ ...entry, afterMainIndex });
    target.messageCount += entries.length;
    target.toolCallCount += toolCalls;
  };

  // The live tail is flat, so its tool images are gathered here with the same
  // rule a settled turn uses; a settled turn's plan items already carry theirs.
  const toolImages = createToolImageCollector(messages);
  const nextRunIndex = new Map<number, number>();
  const pushAnswer = (idx: number, blocks: AssistantContentBlock[]): void => {
    const runIndex = nextRunIndex.get(idx) ?? 0;
    nextRunIndex.set(idx, runIndex + 1);
    main.push({ kind: "answer", anchorIdx, idx, runIndex, blocks: toolImages.attach(blocks), precedingBlocks: [] });
  };
  const flushToolImages = (): void => {
    const remaining = toolImages.takeRemaining();
    if (remaining) pushAnswer(remaining.idx, remaining.blocks);
  };

  for (const item of plan) {
    if (item.kind === "answer") {
      main.push(item);
      continue;
    }
    if (item.kind === "process") {
      addEntries(item.anchorIdx, item.entries, item.toolCallCount);
      continue;
    }

    const message = messages[item.idx];
    if (!message) continue;
    if (message.role === "user") {
      flushToolImages();
      anchorIdx = item.idx;
      main.push(item);
      continue;
    }
    if (isConversationCustomMessage(message)) {
      main.push(item.anchorIdx !== undefined || anchorIdx < 0 ? item : { ...item, anchorIdx });
      continue;
    }
    if (message.role !== "assistant") {
      // Compaction notices and shell command output are work log: the
      // conversation is the user's turns and the agent's answers. A
      // `toolResult` is rendered with the `toolCall` it answers, so it is never
      // an entry of its own here either.
      if (message.role !== "toolResult" && !isUnlistedMessage(messages, item.idx)) {
        addEntries(anchorIdx, [{ idx: item.idx }], 0);
      }
      continue;
    }

    // The live tail is still flat, so classify its runs the same way a settled
    // turn is classified instead of leaking tool calls into the conversation.
    const assistant = message as AssistantMessage;
    const runs = splitAssistantBlockRuns(assistant, options);
    // An attempt the core retried within the same turn is work log as a whole.
    if (getAssistantErrorMessage(assistant, options) && isRecoveredAssistantError(messages, item.idx)) {
      const blocks = runs.flatMap((run) => run.blocks);
      addEntries(anchorIdx, [{ idx: item.idx }], countToolCallBlocks(blocks));
      toolImages.collect(item.idx, blocks);
      continue;
    }
    let answered = false;
    for (const run of runs) {
      if (run.kind === "answer") {
        pushAnswer(item.idx, run.blocks);
        answered = true;
        continue;
      }
      addEntries(anchorIdx, [{ idx: item.idx, blocks: run.blocks }], countToolCallBlocks(run.blocks));
      toolImages.collect(item.idx, run.blocks);
    }
    // A provider error is the outcome of the turn; it must stay visible.
    if (!answered && getAssistantErrorMessage(assistant, options)) pushAnswer(item.idx, []);
  }
  flushToolImages();

  return { main, process };
}
