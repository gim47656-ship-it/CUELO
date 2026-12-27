import * as paging from "../chat-lazy-load";
import { isHiddenAssistantBlock, isRecoveredAssistantError, mayCarryToolImages, toolImageBlock, type DisplayOptions } from "../message-display";
import { isFailedAnswer } from "../run-outcome";
import type { ConversationRenderItem, LocalCommandOutput, PartitionedTranscript, ProcessEntry, TranscriptPlanOptions, TranscriptRenderItem } from "../transcript-plan";
import type { AgentMessage, AssistantContentBlock, CustomMessage, ToolCallContent, ToolResultMessage } from "../types";
import { disable, load } from "./render.wasm";

interface RenderKernel {
  prepare(words: number): number;
  plan(count: number, mode: Mode, live: number): number;
  replies(hashes: number, stamps: number): number;
  commands(count: number, tracked: number): number;
  output(): number;
  window(op: number, total: number, count: number, end: number, item: number, page: number): number;
  follow(distance: number, threshold: number, user: number, ignored: number): number;
  resize(top: number, max: number, previous: number, width: number, previousWidth: number, pinned: number): number;
}

// Keep in sync with native/kernels/render.rs. An offset in a row addresses a
// block reference, not a string, so UTF-16, deferred content and identity survive.
const MAX_WORDS = 400_000;
enum Mode { Plan, Partition, Timeline }
enum Role { User = 1, Compaction, Command, Unlisted, Work, Assistant, Error, Retry, Process, Answer, Translation }
enum Block { Work, Prose, Tool, ImageTool }
enum Op { Message = 1, Group, Entry, CopyEntries, Run, Image, Precede, ResetWork }
type CustomRole = (message: CustomMessage) => "compaction" | "command" | "hidden" | "work" | "translation";
const customRoles = { compaction: Role.Compaction, command: Role.Command, hidden: Role.Unlisted, work: Role.Work, translation: Role.Translation };

// Only integer tags and offsets live here. A call checks the buffer out until
// decoding completes, so an accessor that renders a nested turn uses its own.
let spare: Int32Array | undefined;

function encode(messages: AgentMessage[], plan: TranscriptRenderItem[] | null, options: TranscriptPlanOptions, customRole: CustomRole, mode: Mode) {
  const count = plan ? plan.length : messages.length;
  const base = count * 4;
  if (base > MAX_WORDS || messages.length >= MAX_WORDS) return null;
  const capacity = Math.min(MAX_WORDS, base + count + 16);
  let input = spare && spare.length >= capacity ? spare : new Int32Array(capacity);
  spare = undefined;
  const blocks: AssistantContentBlock[] = [];
  const live = !plan && Boolean(options.sessionBusy || options.isStreaming);
  // A settled turn uses only its own tool results. Flat calls use the complete
  // session, including results outside a partial or rearranged input plan.
  let results: Map<string, ToolResultMessage> | undefined;
  let single: ToolResultMessage | null | undefined;
  let anchor = -1;
  let firstUser: number | undefined;
  let foldedCalls = 0;
  let foldedEntries = 0;
  let tail = messages.length;
  if (live) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === "user" || (message.role === "custom" && customRole(message) === "compaction")) { tail = i; break; }
    }
  }
  const display: DisplayOptions = plan ? options : { hideThinking: options.hideThinking };
  for (let pos = 0; pos < count; pos++) {
    const at = pos * 4;
    const item = plan?.[pos];
    if (item?.kind === "answer") { input[at] = Role.Answer; continue; }
    if (item?.kind === "process") {
      if ((item.anchorIdx | 0) !== item.anchorIdx || (item.toolCallCount | 0) !== item.toolCallCount) return null;
      foldedCalls += Math.abs(item.toolCallCount);
      foldedEntries += item.entries.length;
      if (foldedCalls > 0x7fffffff - MAX_WORDS || foldedEntries > 0x7fffffff - MAX_WORDS) return null;
      input[at] = Role.Process;
      input[at + 1] = item.anchorIdx;
      input[at + 2] = item.entries.length;
      input[at + 3] = item.toolCallCount;
      continue;
    }
    const idx = item ? item.idx : pos;
    const message = messages[idx];
    input[at + 1] = idx;
    if (!message || message.role === "toolResult") { input[at] = Role.Unlisted; continue; }
    if (message.role !== "assistant") {
      const role = message.role === "user" ? Role.User : message.role === "custom" ? customRoles[customRole(message)] : Role.Work;
      if (role === Role.Translation) {
        // A partial plan may omit the original user message.
        firstUser ??= messages.findIndex((entry) => entry.role === "user");
        input[at + 2] = firstUser;
      }
      if (!plan && (role === Role.User || role === Role.Compaction)) {
        anchor = idx;
        results = undefined;
        single = undefined;
      }
      input[at] = role;
      continue;
    }
    input[at] = Role.Assistant;
    const flat = anchor < 0 || idx >= tail;
    if (mode === Mode.Plan && flat) continue;
    if (!display.isStreaming && isFailedAnswer(message)) {
      // A caller can partition just a subset of messages. The builder has all
      // rows, so only a flat error in a partition needs the host's lookahead.
      input[at] = plan && isRecoveredAssistantError(messages, idx) ? Role.Retry : Role.Error;
    }
    input[at + 2] = blocks.length;
    for (const block of message.content ?? []) {
      if (isHiddenAssistantBlock(block, display)) continue;
      let kind = Block.Work;
      if (block.type === "image" || (block.type === "text" && block.text.trim().length > 0)) {
        kind = Block.Prose;
      } else if (block.type === "toolCall") {
        // Most turns have one result. Do not allocate a hash table until a
        // second result appears. null records a completed scan with no match.
        if (single === undefined) {
          single = null;
          for (let i = flat ? 0 : anchor + 1; i < messages.length; i++) {
            const candidate = messages[i];
            if (!flat && (candidate.role === "user" || (candidate.role === "custom" && customRole(candidate) === "compaction"))) break;
            if (candidate.role !== "toolResult") continue;
            if (!single) single = candidate;
            else {
              results ??= new Map([[single.toolCallId, single]]);
              results.set(candidate.toolCallId, candidate);
            }
          }
        }
        const result = results ? results.get(block.toolCallId)
          : single && single.toolCallId === block.toolCallId ? single : undefined;
        kind = mayCarryToolImages(block, result) ? Block.ImageTool : Block.Tool;
      }
      const offset = base + blocks.length;
      if (offset >= MAX_WORDS) return null;
      if (offset >= input.length) {
        const next = new Int32Array(Math.min(MAX_WORDS, input.length * 2));
        next.set(input);
        input = next;
      }
      input[offset] = kind;
      blocks.push(block);
    }
    input[at + 3] = blocks.length;
  }
  return { input, size: base + blocks.length, count, live, blocks };
}

function decode(words: Int32Array, blocks: AssistantContentBlock[], source: TranscriptRenderItem[] | null, partition: boolean) {
  const plan: TranscriptRenderItem[] = [];
  const main: ConversationRenderItem[] = [];
  const process: PartitionedTranscript["process"] = [];
  const conversation = partition ? main : plan;
  let entries: ProcessEntry[] = [];
  let preceding: AssistantContentBlock[] = [];
  let images: AssistantContentBlock[] = [];
  let i = 0;
  while (i < words.length) {
    const op = words[i++];
    switch (op) {
      case Op.Message: {
        const pos = words[i++], anchorIdx = words[i++];
        const original = source?.[pos];
        if (original?.kind === "process") throw new Error("Unexpected process in conversation");
        const item = original ?? { kind: "message", idx: pos };
        conversation.push(anchorIdx < 0 || item.anchorIdx !== undefined ? item : { ...item, anchorIdx });
        if (!source && anchorIdx < 0 && preceding.length) preceding = [];
        break;
      }
      case Op.Group: {
        const anchorIdx = words[i++], idx = words[i++], groupIndex = words[i++], turnHasAnswer = !!words[i++];
        const messageCount = words[i++], toolCallCount = words[i++];
        entries = [];
        if (partition) process.push({ anchorIdx, entries, messageCount, toolCallCount });
        else plan.push({ kind: "process", anchorIdx, idx, groupIndex, entries, messageCount, toolCallCount, turnHasAnswer });
        break;
      }
      case Op.Entry: {
        const idx = words[i++], start = words[i++], end = words[i++], flags = words[i++], afterMainIndex = words[i++];
        const entry: ProcessEntry = flags & 1 ? { idx, blocks: blocks.slice(start, end) } : { idx };
        if (partition) entry.afterMainIndex = afterMainIndex;
        if (flags & 2) for (let j = start; j < end; j++) preceding.push(blocks[j]);
        entries.push(entry);
        break;
      }
      case Op.CopyEntries: {
        const group = source?.[words[i++]], afterMainIndex = words[i++];
        if (group?.kind !== "process") throw new Error("Missing source process");
        for (const entry of group.entries) entries.push({ ...entry, afterMainIndex });
        break;
      }
      case Op.Run: {
        const anchorIdx = words[i++], idx = words[i++], runIndex = words[i++], start = words[i++], end = words[i++], trailing = words[i++];
        const content = images.length ? images : blocks.slice(start, end);
        if (images.length) {
          for (let j = start; j < end; j++) content.push(blocks[j]);
          images = [];
        }
        conversation.push({ kind: "answer", anchorIdx, idx, runIndex, blocks: content, precedingBlocks: trailing ? [] : preceding });
        preceding = [];
        break;
      }
      case Op.Image:
        images.push(toolImageBlock((blocks[words[i++]] as ToolCallContent).toolCallId));
        break;
      case Op.Precede: {
        const start = words[i++], end = words[i++];
        for (let j = start; j < end; j++) preceding.push(blocks[j]);
        break;
      }
      case Op.ResetWork:
        if (preceding.length) preceding = [];
        break;
      default: throw new Error(`Unknown render operation ${op}`);
    }
  }
  return { plan, main, process };
}

export function nativeTranscript(messages: AgentMessage[], source: TranscriptRenderItem[] | null, options: TranscriptPlanOptions, customRole: CustomRole, timeline = false) {
  // Below five short tool turns, staging the rows costs more than planning
  // them. Partition has less work per row and crosses over later. A single
  // block-heavy reply or a split plan can still warrant the native pass.
  const minimum = source ? 48 : 20;
  if (messages.length < minimum && (!source || source.length < minimum)
    && !messages.some(message => message?.role === "assistant" && message.content?.length >= minimum)) return null;
  const kernel = load<RenderKernel>();
  if (!kernel) return null;
  // Materialize all host data before borrowing memory. Accessors on messages,
  // blocks and plan entries can reenter the renderer or grow another instance.
  const mode = source ? Mode.Partition : timeline ? Mode.Timeline : Mode.Plan;
  const data = encode(messages, source, options, customRole, mode);
  if (!data) return null;
  const words = project(kernel, data.input, data.size, () => kernel.plan(data.count, mode, Number(data.live)));
  if (!words) return null;
  const result = decode(words, data.blocks, source, mode !== Mode.Plan);
  if (words.buffer.byteLength <= MAX_WORDS * 4) spare = words.buffer === data.input.buffer ? data.input : words;
  return result;
}

function project(kernel: RenderKernel & { memory: WebAssembly.Memory }, buffer: Int32Array, size: number, run: () => number) {
  try {
    const input = kernel.prepare(size);
    if (!input) return null;
    new Int32Array(kernel.memory.buffer, input, size).set(buffer.subarray(0, size));
    const length = run();
    if (length < 0) return null;
    const ptr = kernel.output();
    // Input is consumed. Reuse its host storage for the output snapshot, never
    // a Wasm view: message accessors in decode can cause memory growth.
    if (buffer.length < length) buffer = new Int32Array(length);
    const words = buffer.subarray(0, length);
    words.set(new Int32Array(kernel.memory.buffer, ptr, length));
    return words;
  } catch {
    disable();
    return null;
  }
}

interface ReplyLink {
  idx: number;
  sourceTimestamp?: number;
  sourceHash?: string;
}

/** Only intern keys requested by notices. Preserve exact JS string and number
 * equality (including -0, excluding NaN), without copying any reply text. */
export function nativeReplySources(messages: AgentMessage[], links: ReplyLink[], sourceHash: (blocks: AssistantContentBlock[]) => string) {
  if (links.length < 2 || messages.length < 20 || links.length * 3 > MAX_WORDS) return null;
  const kernel = load<RenderKernel>();
  if (!kernel) return null;
  const hashes = new Map<string, number>();
  const stamps = new Map<number, number>();
  let lastHash = -1;
  for (const { idx, sourceHash: hash, sourceTimestamp: stamp } of links) {
    if (hash !== undefined) {
      if (!hashes.has(hash)) hashes.set(hash, hashes.size + 1);
      lastHash = idx;
    }
    if (stamp !== undefined && !Number.isNaN(stamp) && !stamps.has(stamp)) stamps.set(stamp, stamps.size + 1);
  }
  const rows = new Int32Array(Math.min(MAX_WORDS, (links[links.length - 1].idx + 1) * 3));
  let size = 0;
  for (let i = 0, idx = 0; i < links.length; idx++) {
    const link = links[i];
    let id: number, hash: string | undefined, stamp: number | undefined;
    if (link.idx === idx) {
      id = ~i++;
      hash = link.sourceHash;
      stamp = link.sourceTimestamp;
    } else {
      const message = messages[idx];
      if (message.role !== "assistant") continue;
      id = idx;
      if (idx < lastHash) hash = sourceHash(message.content ?? []);
      stamp = message.timestamp;
    }
    const key = hash === undefined ? 0 : hashes.get(hash) ?? 0;
    const time = stamp === undefined ? 0 : stamps.get(stamp) ?? 0;
    if (id >= 0 && !key && !time) continue;
    if (size + 3 > rows.length || id > 0x7fffffff) return null;
    rows[size++] = id;
    rows[size++] = key;
    rows[size++] = time;
  }
  return project(kernel, rows, size, () => kernel.replies(hashes.size, stamps.size));
}

/** Return references to messages or local results, never message bodies or entry IDs. */
export function nativeCommandTimeline(
  messages: readonly AgentMessage[], entryIds: readonly string[], outputs: readonly LocalCommandOutput[],
  local: ReadonlySet<AgentMessage>, isLocal: (id: string) => boolean,
) {
  const count = messages.length;
  const size = count + outputs.length;
  // For just a few commands, copying and indexing timestamps costs more
  // than sequential insertion. At 32 results the index wins on long reloads.
  if (outputs.length < 32 || size < 128 || 3 * size > MAX_WORDS) return null;
  const kernel = load<RenderKernel>();
  if (!kernel) return null;
  const bases = new Map<string, number>();
  for (const { baseEntryId } of outputs) {
    if (baseEntryId !== null && !bases.has(baseEntryId)) bases.set(baseEntryId, bases.size + 1);
  }
  // The tab anchors results to persisted entries. Preserve nonstandard chains
  // anchored to other synthetic results via the sequential public merge.
  if (outputs.some(output => bases.has(output.entryId))) return null;
  const input = new Int32Array(size * 3);
  const times = new Float64Array(input.buffer, 0, size);
  const keys = input.subarray(size * 2);
  const tracked = Math.min(count, entryIds.length);
  for (let i = 0; i < count; i++) {
    const message = messages[i];
    if (local.has(message) || (i < tracked && isLocal(entryIds[i]))) {
      keys[i] = -1;
      continue;
    }
    if (i < tracked) keys[i] = bases.get(entryIds[i]) ?? 0;
    const time = message.timestamp;
    times[i] = typeof time === "number" ? time : NaN;
  }
  for (let i = 0; i < outputs.length; i++) {
    const { message, baseEntryId } = outputs[i];
    times[count + i] = message.timestamp ?? 0;
    if (baseEntryId !== null) {
      const key = bases.get(baseEntryId);
      if (key === undefined) return null;
      keys[count + i] = key;
    }
  }
  const order = project(kernel, input, input.length, () => kernel.commands(count, tracked));
  if (!order) return null;
  const merged = new Array<AgentMessage>(order.length - 1);
  const ids = new Array<string>(order[0]);
  for (let i = 0; i < merged.length; i++) {
    const source = order[i + 1];
    merged[i] = source < 0 ? outputs[~source].message : messages[source];
    if (i < ids.length) ids[i] = source < 0 ? outputs[~source].entryId : entryIds[source];
  }
  return { messages: merged, entryIds: ids };
}

const STRIDE = 2 ** 26;
const valid = (n: number) => Number.isInteger(n) && n >= 0 && n < STRIDE - paging.VISIBLE_PAGE_SIZE;
function windowPair(op: number, total: number, state: paging.RenderWindow, item = 0) {
  const kernel = load<RenderKernel>();
  if (!kernel || !valid(total) || !valid(state.count) || (state.end !== null && !valid(state.end)) || !valid(item)) return null;
  try {
    return kernel.window(op, total, state.count, state.end ?? -1, item, paging.VISIBLE_PAGE_SIZE);
  } catch {
    disable();
    return null;
  }
}

export function visibleWindow(total: number, state: paging.RenderWindow) {
  const result = windowPair(0, total, state);
  if (result === null) return paging.getVisibleRenderWindow(total, state);
  const startIndex = Math.floor(result / STRIDE), endIndex = result % STRIDE;
  return { startIndex, endIndex, hasMore: startIndex > 0, hasLater: endIndex < total };
}

export function moveWindow(state: paging.RenderWindow, total: number, to: "earlier" | "later" | number): paging.RenderWindow {
  const result = typeof to === "number" && to >= total ? null
    : windowPair(to === "earlier" ? 1 : to === "later" ? 2 : 3, total, state, typeof to === "number" ? to : 0);
  if (result === null) {
    if (to === "earlier") return paging.loadEarlier(state);
    if (to === "later") return paging.loadLater(total, state);
    return paging.windowAround(total, to, state);
  }
  if (result < 0) return state;
  const end = result % STRIDE;
  return { count: Math.floor(result / STRIDE), end: end === 0 ? null : end - 1 };
}

/** 1: resume, -1: pause, 0: leave the user's current intent alone. */
export function scrollFollow(distance: number, threshold: number, user: boolean, ignored: boolean): number {
  const kernel = load<RenderKernel>();
  if (kernel) {
    try { return kernel.follow(distance, threshold, +user, +ignored); } catch { disable(); }
  }
  if (!user && ignored) return 0;
  return distance <= threshold ? 1 : user ? -1 : 0;
}

export function followResize(top: number, max: number, previous: number, width: number, oldWidth: number | null, pinned: boolean): boolean {
  const kernel = load<RenderKernel>();
  if (kernel) {
    try { return !!kernel.resize(top, max, previous, width, oldWidth ?? -1, +pinned); } catch { disable(); }
  }
  const moved = oldWidth !== null && (width !== oldWidth || top > previous);
  return (moved ? pinned : Math.abs(top - previous) <= 1) && Math.abs(top - max) > 1;
}
