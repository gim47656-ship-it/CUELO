import { getToolIconKind } from "../components/message-view/ToolIcon";
import type { ConversationRenderItem, ProcessTurnGroup } from "./transcript-plan";
import type { AgentMessage, AssistantMessage, ToolCallContent, ToolResultMessage } from "./types";
import type { InterimNotesMode } from "./transcript-display";

/** What the summary line counts a tool call as. */
export type ToolRunKind = "fileSearch" | "codeSearch" | "fileRead" | "edit" | "command" | "web" | "delegation" | "other";

/** Order the kinds appear in on the summary line. */
export const TOOL_RUN_KINDS: readonly ToolRunKind[] = ["fileSearch", "codeSearch", "fileRead", "edit", "command", "web", "delegation", "other"];

export function toolRunKind(toolName: string): ToolRunKind {
  switch (getToolIconKind(toolName)) {
    case "glob": return "fileSearch";
    case "grep": return "codeSearch";
    case "read": return "fileRead";
    case "edit":
    case "write": return "edit";
    case "bash":
    case "eval": return "command";
    case "browser": return "web";
    case "task": return "delegation";
    default: return "other";
  }
}

export type ToolRunMember =
  /** Interim narration: the conversation item at `position`, folded into the group. */
  | { kind: "note"; position: number; header: boolean }
  /**
   * Tool calls of the assistant message `idx`. `pinned` is the subset that stays
   * visible while the group is collapsed: failed calls, and calls still waiting
   * for their result (a running tool or a question) in a running turn.
   */
  | { kind: "step"; idx: number; blocks: ToolCallContent[]; pinned: ToolCallContent[]; header: boolean };

export interface ToolRunGroupPlan {
  /** The turn's anchor (the user message index, as `ConversationRenderItem.anchorIdx`). */
  turn: number;
  /** Where the summary line sits: just before the conversation item at `position`, or right after it. */
  at: { position: number; place: "before" | "after" };
  members: ToolRunMember[];
  /** Conversation positions folded into the group (interim notes). */
  foldedPositions: number[];
  toolCount: number;
  kinds: { kind: ToolRunKind; count: number }[];
  noteCount: number;
  failedCount: number;
  /** From the turn's user message to the last tool result or step; null when a timestamp is missing. */
  elapsedMs: number | null;
  running: boolean;
  /** The line opens the turn's assistant output (or follows a model change), so the model header goes above it. */
  header: boolean;
  /** The message whose model the header names. */
  headerIdx: number;
}

export interface TurnFooter {
  elapsedMs: number;
  endedAt: number;
}

export interface TranscriptTurnLayout {
  groups: ToolRunGroupPlan[];
  /** Conversation position → the group drawn at it. */
  groupAt: Map<number, ToolRunGroupPlan>;
  /** Folded conversation position → its group. */
  folded: Map<number, ToolRunGroupPlan>;
  /** Answer positions that draw the model header. */
  headerAt: Set<number>;
  /** Answer positions that close a settled turn with a known duration. */
  footerAt: Map<number, TurnFooter>;
}

export interface TurnLayoutInput {
  messages: readonly AgentMessage[];
  main: readonly ConversationRenderItem[];
  process: readonly ProcessTurnGroup[];
  toolResults: ReadonlyMap<string, ToolResultMessage>;
  /** The session is still working on its last turn. */
  running: boolean;
  interimNotes: InterimNotesMode;
}

function turnOf(item: ConversationRenderItem): number {
  return item.kind === "message" ? item.anchorIdx ?? item.idx : item.anchorIdx;
}

function modelKey(message: AgentMessage | undefined): string {
  const assistant = message as AssistantMessage | undefined;
  return `${assistant?.provider ?? ""}:${assistant?.model ?? ""}`;
}

function timestampOf(message: AgentMessage | undefined): number | undefined {
  return (message as { timestamp?: number } | undefined)?.timestamp;
}

function endOf(message: AgentMessage | undefined): number | undefined {
  const assistant = message as AssistantMessage | undefined;
  return assistant?.completedAt ?? assistant?.timestamp;
}

interface Unit {
  first: string;
  last: string;
  /** Header slot: an answer position, or the group. */
  position?: number;
  group?: ToolRunGroupPlan;
}

/**
 * Lays out each turn of the conversation: the tool calls and interim narration
 * before the turn's answer fold into one summary group, the model header shows
 * once per turn (again only where the model changes), and a settled turn gets a
 * footer with its duration. Pure: the transcript renders from this.
 */
export function planTranscriptTurns(input: TurnLayoutInput): TranscriptTurnLayout {
  const { messages, main, process, toolResults, running, interimNotes } = input;
  const layout: TranscriptTurnLayout = { groups: [], groupAt: new Map(), folded: new Map(), headerAt: new Set(), footerAt: new Map() };

  const positionsByTurn = new Map<number, number[]>();
  for (let position = 0; position < main.length; position++) {
    const turn = turnOf(main[position]);
    let list = positionsByTurn.get(turn);
    if (!list) positionsByTurn.set(turn, list = []);
    list.push(position);
  }
  const lastTurn = main.length > 0 ? turnOf(main[main.length - 1]) : null;

  for (const [turn, positions] of positionsByTurn) {
    const turnRunning = running && turn === lastTurn;
    const answers = positions.filter((position) => main[position].kind === "answer");

    // Tool steps of this turn, in order, with the conversation position each one follows.
    const steps: { idx: number; after: number; blocks: ToolCallContent[] }[] = [];
    for (const group of process) {
      if (group.anchorIdx !== turn) continue;
      for (const entry of group.entries) {
        const message = messages[entry.idx];
        if (message?.role !== "assistant") continue;
        const blocks = (entry.blocks ?? (message as AssistantMessage).content ?? [])
          .filter((block): block is ToolCallContent => block.type === "toolCall");
        if (blocks.length > 0) steps.push({ idx: entry.idx, after: entry.afterMainIndex ?? -1, blocks });
      }
    }
    const lastStepAfter = steps.reduce((max, step) => Math.max(max, step.after), -1);

    let group: ToolRunGroupPlan | null = null;
    if (steps.length > 0) {
      // Narration followed later in the turn by more tool calls is interim; an
      // answer carrying images stays in the conversation where it is.
      const notes = interimNotes === "fold"
        ? answers.filter((position) => {
          const item = main[position];
          if (!turnRunning && position === answers[answers.length - 1]) return false;
          return position <= lastStepAfter && !(item.kind === "answer" && item.blocks.some((block) => block.type === "image"));
        })
        : [];
      const members: ToolRunMember[] = [];
      let noteAt = 0;
      const counts = new Map<ToolRunKind, number>();
      let toolCount = 0;
      let failedCount = 0;
      let end = -Infinity;
      for (const step of steps) {
        while (noteAt < notes.length && notes[noteAt] <= step.after) members.push({ kind: "note", position: notes[noteAt++], header: false });
        const pinned: ToolCallContent[] = [];
        for (const block of step.blocks) {
          toolCount += 1;
          const kind = toolRunKind(block.toolName);
          counts.set(kind, (counts.get(kind) ?? 0) + 1);
          const result = toolResults.get(block.toolCallId);
          if (result?.isError) failedCount += 1;
          if (result?.isError || (!result && turnRunning)) pinned.push(block);
          end = Math.max(end, result?.timestamp ?? -Infinity);
        }
        end = Math.max(end, endOf(messages[step.idx]) ?? -Infinity);
        members.push({ kind: "step", idx: step.idx, blocks: step.blocks, pinned, header: false });
      }
      while (noteAt < notes.length) members.push({ kind: "note", position: notes[noteAt++], header: false });

      const lastFolded = Math.max(lastStepAfter, notes[notes.length - 1] ?? -1);
      const nextPosition = positions.find((position) => position > lastFolded);
      const start = timestampOf(messages[turn]);
      group = {
        turn,
        at: nextPosition !== undefined
          ? { position: nextPosition, place: "before" }
          : { position: positions[positions.length - 1], place: "after" },
        members,
        foldedPositions: notes,
        toolCount,
        kinds: TOOL_RUN_KINDS.filter((kind) => counts.has(kind)).map((kind) => ({ kind, count: counts.get(kind)! })),
        noteCount: notes.length,
        failedCount,
        elapsedMs: start !== undefined && Number.isFinite(end) && end > start ? end - start : null,
        running: turnRunning,
        header: false,
        headerIdx: members[0].kind === "step" ? members[0].idx : main[members[0].position].idx,
      };
      layout.groups.push(group);
      layout.groupAt.set(group.at.position, group);
      for (const position of notes) layout.folded.set(position, group);
    }

    // The model header: once at the top of the turn's assistant output, again where the model changes.
    const units: Unit[] = [];
    const groupUnit = (): Unit => {
      const models = group!.members.map((member) => modelKey(messages[member.kind === "step" ? member.idx : main[member.position].idx]));
      let previous = models[0];
      group!.members.forEach((member, index) => {
        member.header = index > 0 && models[index] !== previous;
        previous = models[index];
      });
      return { first: models[0], last: models[models.length - 1], group: group! };
    };
    let groupPlaced = false;
    for (const position of positions) {
      if (group && !groupPlaced && group.at.place === "before" && group.at.position === position) {
        units.push(groupUnit());
        groupPlaced = true;
      }
      const item = main[position];
      if (item.kind === "answer" && !layout.folded.has(position)) {
        const key = modelKey(messages[item.idx]);
        units.push({ first: key, last: key, position });
      }
    }
    if (group && !groupPlaced) units.push(groupUnit());
    units.forEach((unit, index) => {
      if (index > 0 && unit.first === units[index - 1].last) return;
      if (unit.group) unit.group.header = true;
      else layout.headerAt.add(unit.position!);
    });

    // A settled turn closes with how long it took, under its last answer.
    if (!turnRunning && answers.length > 0) {
      const last = answers[answers.length - 1];
      const start = messages[turn]?.role === "user" ? timestampOf(messages[turn]) : undefined;
      const ended = endOf(messages[main[last].idx]);
      if (!layout.folded.has(last) && start !== undefined && ended !== undefined && ended > start) {
        layout.footerAt.set(last, { elapsedMs: ended - start, endedAt: ended });
      }
    }
  }
  return layout;
}

/** Opens the group holding a folded conversation item (a jump landed on it); dispatched on the group element. */
export const TOOL_RUN_REVEAL_EVENT = "cuelo:tool-run-reveal";
/** In-chat find opened (`detail: true`) or closed (`false`); open groups so their notes can match. */
export const TOOL_RUN_FIND_EVENT = "cuelo:tool-run-find";
/** Attribute on the group element listing its folded conversation positions, space-separated. */
export const TOOL_RUN_ITEMS_ATTRIBUTE = "data-tool-run-items";
